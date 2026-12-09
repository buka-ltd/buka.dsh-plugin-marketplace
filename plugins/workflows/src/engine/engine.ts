/**
 * 工作流引擎：作业创建、调度、执行、派发校验、结算、取消、重试与恢复。
 *
 * 设计要点（ADR 0006-0015）：
 *
 * - 任务是唯一执行单元；任务依赖纯显式，依赖图无环；
 * - 并发度属于任务类型（同一作业内按类型计数，默认 1），岗位只是定义的书写
 *   载体；人任务不占引擎额度，助理仍一次一条；机器人直接完成；
 * - 记状态变更全部串行化到 per-job 队列；长等待的会话 / 定时器在队列外执行，
 *   完成时再回队列提交状态；
 * - 一个任务一条新会话，不复用、不压缩；重启时只续接同一条会话。
 *
 * @module @buka/dsh-plugin-workflows/engine
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  clipUtf8,
  ingestAttachments,
  readInlineText,
  resolveAttachmentFile,
  searchAttachments,
  visibleTaskIds,
} from '../attachments/index.ts'
import { contentIssues, findTaskType, validateWorkflowDefinition } from '../definition/validate.ts'
import {
  definitionAvailability,
  definitionReferencesWorker,
  describeUnavailable,
  jobAvailability,
  jobReferencesWorker,
} from '../domain/availability.ts'
import { deliveryWorkerRef, storedExecutorRef } from '../domain/identity.ts'
import { newAttemptId, newJobId, nowIso, startTaskId } from '../domain/ids.ts'
import {
  assertJobTransition,
  assertTaskTransition,
  canTransitionTask,
  isOpenTaskStatus,
  isTerminalJobStatus,
} from '../domain/status.ts'
import { readJobTitle, taskSessionTitle } from '../domain/title.ts'
import type {
  AttachmentRecord,
  AttemptRecord,
  Claimant,
  CreatableTarget,
  CreationDefinition,
  DefinitionIssue,
  DeliveryRule,
  JobRecord,
  JobRestartMode,
  JsonValue,
  Starter,
  TaskAction,
  TaskRecord,
  TaskResult,
  TaskStatus,
  WorkerAvailability,
  WorkerInfo,
  WorkerUsage,
  WorkerUsageJob,
  WorkerUsageWorkflow,
  WorkflowDefinition,
  WorkflowRecord,
} from '../domain/types.ts'
import { DEFINITION_TEMPLATE_VERSION, DEFINITION_VERSION } from '../domain/types.ts'
import { schemaProblems } from '../json-schema.ts'
import type { ResolvedOptions } from '../options.ts'
import { programDriver } from '../program/clock.ts'
import { normalizeProgramId, programContentProblems } from '../program/contracts.ts'
import type { LoggerLike, WorkflowStore } from '../store/index.ts'
import { ENGINE_PROGRAM_ID, ENGINE_WORKER_ID } from '../workers/store/builtin.ts'
import {
  canRetryDelivery,
  deliveryView,
  jobDefinition,
  jobSummary,
  taskDetail,
  taskSummary,
  workflowGraph,
} from './board.ts'
import { appendJobEvent } from './events.ts'
import {
  buildAssistantPrompt,
  buildEndDeliveryText,
  buildExecutionPromptSections,
  positionLabel,
  taskTypeLabel,
} from './prompt.ts'
import { handleSessionId, handleStartSeq, poll, readHandleResult } from './session.ts'
import {
  buildCreatedTask,
  buildInitialTasks,
  renderCreation,
  resolveTargetTaskType,
} from './tasks.ts'
import type {
  AgentPresetsServiceLike,
  EngineDeps,
  JobModeTarget,
  SessionArchiveRegistryLike,
  TurnSnapshot,
  WorkerHandleLike,
  WorkersServiceLike,
} from './types.ts'
import { describeError, WorkflowError } from './types.ts'
import { worktreeToolAvailable } from './worktree.ts'

/** 任务结果文本在记录里的预览上限。 */
const RESULT_PREVIEW_BYTES = 4096

/** 执行者登记表缓存时间。 */
const WORKER_CACHE_MS = 5000

/**
 * 任务完成后再等多久释放会话句柄。
 *
 * `workflow_task_complete` 是在会话的当前轮里调用的：立即释放会把这一轮掐断，模型
 * 的收尾回复不会生成。任务结果已经记好，所以先等这一轮落定再释放；等待本身
 * 有上限，避免一直挂在会话上。正常模型的收尾回复远短于 5 分钟，这个上限只兜底
 * 「turn 永不结束」。
 */
const RETIRE_GRACE_MS = 5 * 60_000

/**
 * 作业快照仍可读的版本范围。
 *
 * v7 快照不迁移：主体 / 交回方式里的 `name` 按旧字段兜底；v9 是当前格式。
 */
function isSupportedJobDefinitionVersion(version: number): boolean {
  return version >= 7 && version <= DEFINITION_VERSION
}

/**
 * 判断错误是否是宿主「不认识这个会话」。
 *
 * 工作区注册表的 `WorkspaceUnknownSessionError` 表示会话既不在运行也不在持久化
 * 存储里；归档时视为已经不存在（skipped），不算失败。不 import 宿主的错误类，
 * 避免把插件绑死在某个 DSH 版本上。
 */
function isUnknownSessionError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : (error as { name?: unknown } | null)?.name
  return name === 'WorkspaceUnknownSessionError'
}

/** 一次等待中的执行。 */
interface ActiveExecution {
  readonly jobId: string
  readonly taskId: string
  readonly attemptId: string
  readonly kind: 'agent' | 'assistant' | 'program'
  sessionId: string | null
  handle: WorkerHandleLike | null
  stopPoll: (() => void) | null
  readonly controller: AbortController
  timeout: NodeJS.Timeout | null
}

/** 调度产生的启动任务：在队列外执行，完成后回队列提交状态。 */
type Launch =
  | {
      readonly kind: 'agent' | 'assistant'
      readonly jobId: string
      readonly taskId: string
      readonly attemptId: string
      readonly worker: string
      /** 新会话的标题：作业名 · 任务类型名。 */
      readonly title: string
      readonly prompt: string
      /**
       * 任务类型的定义：以用户身份提示投递。助理任务、plan 模式与没有定义的
       * agent 任务是 null（保持原样 / 退化成单条 followup）。
       */
      readonly userPrompt: string | null
      readonly planMode: boolean
      /** 任务类型指定的执行者预设；null 表示跟随执行者默认 / 插件选项。 */
      readonly agentPreset: string | null
    }
  | {
      readonly kind: 'program'
      readonly jobId: string
      readonly taskId: string
      readonly attemptId: string
      readonly programId: string
    }
  | {
      readonly kind: 'delivery'
      readonly jobId: string
      readonly taskId: string
      readonly attemptId: string
      readonly sessionId: string
    }

/** 引擎构造参数。 */
export interface WorkflowEngineOptions extends EngineDeps {}

/** 保存工作流的结果：工作流记录 + 本次校验的提示（不落盘）。 */
export type SavedWorkflow = WorkflowRecord & {
  readonly warnings: readonly DefinitionIssue[]
}

/** 归档一个作业引用过的会话的结果。 */
export interface JobArchiveOutcome {
  /** 已归档的会话 id。 */
  readonly archived: string[]
  /** 宿主已经不认识的会话（视为已经不存在）。 */
  readonly skipped: string[]
  /** 归档失败的会话与原因。 */
  readonly failed: { readonly sessionId: string; readonly message: string }[]
}

/** 重启一个失败作业的结果。 */
export interface JobRestartOutcome {
  /** 用了哪种重启方式。 */
  readonly mode: JobRestartMode
  /** 继续运行的作业：从失败位置是原作业，从头开始是新作业。 */
  readonly job: JobRecord
  /** 被重启的原作业；从头开始时它保持 `failed`。 */
  readonly source: JobRecord
}

/** 从 workers 服务读登记表，转成本插件关心的形状。 */
function parseWorkerCatalog(raw: unknown): Map<string, WorkerInfo> {
  const catalog = new Map<string, WorkerInfo>()
  const entries = Array.isArray(raw)
    ? raw
    : raw !== null &&
        typeof raw === 'object' &&
        Array.isArray((raw as { workers?: unknown }).workers)
      ? ((raw as { workers?: unknown[] }).workers ?? [])
      : []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    // v8 登记表按 id 引用；兼容旧服务形状：没有 id 时退回 name。
    const id = typeof record.id === 'string' && record.id.trim() !== '' ? record.id.trim() : name
    if (id === '') continue
    const displayName =
      typeof record.displayName === 'string' && record.displayName.trim() !== ''
        ? record.displayName.trim()
        : name !== ''
          ? name
          : id
    // 旧版 workers 服务把固定程序驱动写成 program；新版写成 robot。两者都按机器人处理。
    const driver = record.driver === 'robot' || record.driver === 'program' ? 'robot' : 'agent'
    catalog.set(id, {
      id,
      name,
      displayName,
      driver,
      ...(typeof record.program === 'string' && record.program !== ''
        ? { program: record.program }
        : {}),
      ...(typeof record.description === 'string' ? { description: record.description } : {}),
      ...(typeof record.avatar === 'string' ? { avatar: record.avatar } : {}),
      ...(typeof record.path === 'string' && record.path !== '' ? { path: record.path } : {}),
      ...(driver === 'agent' && typeof record.agentPreset === 'string' && record.agentPreset !== ''
        ? { agentPreset: record.agentPreset }
        : {}),
    })
  }
  return catalog
}

/** 输入摘要里优先取值的字段顺序。 */
const SUMMARY_KEYS = ['request', 'requirement', 'summary', 'description', 'name', 'title', 'note']

/** 取一个非空字符串（去首尾空白）；不是非空字符串时返回 null。 */
function nonEmptyText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/**
 * 一句话输入摘要。
 *
 * 只取用户能读懂的一段文字，不输出 JSON：对象优先 `request`，其次约定字段
 * （`request` / `requirement` / `summary` / `description` / `name` / `title` /
 * `note`），再次第一个顶层非空字符串字段；字符串直接截断；数组 / 数字 / 布尔 /
 * null 没有可读文本，返回空串。上限 240 字节。
 *
 * @param input 发起人填的任务内容
 * @returns 一句话摘要；没有可读文本时是空串
 */
export function summarizeInput(input: JsonValue): string {
  if (typeof input === 'string') return clipUtf8(input.trim(), 240)
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return ''
  const record = input as Record<string, JsonValue>
  for (const key of SUMMARY_KEYS) {
    const text = nonEmptyText(record[key])
    if (text !== null) return clipUtf8(text, 240)
  }
  for (const value of Object.values(record)) {
    const text = nonEmptyText(value)
    if (text !== null) return clipUtf8(text, 240)
  }
  return ''
}

/** 引擎。 */
export class WorkflowEngine {
  private readonly ctx: Context
  private readonly store: WorkflowStore
  private readonly options: ResolvedOptions
  private readonly logger: LoggerLike | undefined
  private readonly workersOf: () => WorkersServiceLike | null
  private readonly delivery: EngineDeps['delivery']
  private readonly worktreeAvailableOf: () => boolean
  /** 任务完成后等当前轮落定的最长时长；见 `EngineDeps.retireGraceMs`。 */
  private readonly retireGraceMs: number
  /** 归档会话的实现覆盖；省略时走宿主工作区注册表。 */
  private readonly archiveSessionsOf: ((sessionId: string) => Promise<void>) | undefined
  private readonly active = new Map<string, ActiveExecution>()
  /** 任务已完成、等当前轮落定后再释放的句柄。 */
  private readonly retiring = new Set<WorkerHandleLike>()
  private readonly sessionTasks = new Map<string, { jobId: string; taskId: string }>()
  private readonly busyAssistants = new Set<string>()
  private readonly deliveryBlocked = new Set<string>()
  private catalog = new Map<string, WorkerInfo>()
  private catalogAt = 0
  private started = false
  private disposed = false

  constructor(deps: EngineDeps) {
    this.ctx = deps.ctx
    this.store = deps.store
    this.options = deps.options
    this.logger = deps.logger
    this.workersOf = deps.workers
    this.delivery = deps.delivery
    this.worktreeAvailableOf = deps.worktreeAvailable ?? (() => worktreeToolAvailable(deps.ctx))
    this.retireGraceMs = deps.retireGraceMs ?? RETIRE_GRACE_MS
    this.archiveSessionsOf = deps.archiveSessions
  }

  // ---------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------

  /** 启动引擎：刷新执行者登记表并恢复未完成的作业。 */
  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    await this.refreshWorkers(true)
    await this.recover()
  }

  /** 停掉所有等待中的执行与定时器。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const execution of this.active.values()) {
      execution.stopPoll?.()
      if (execution.timeout !== null) clearTimeout(execution.timeout)
      execution.controller.abort()
      try {
        if (execution.handle !== null && typeof execution.handle.cancel === 'function') {
          void execution.handle.cancel('host is shutting down')
        }
      } catch {
        // 已释放：忽略。
      }
      this.disposeHandle(execution.handle)
    }
    this.active.clear()
    for (const handle of this.retiring) this.disposeHandle(handle)
    this.retiring.clear()
    this.sessionTasks.clear()
  }

  /**
   * 任务完成后的延迟释放：先等当前轮落定，再释放会话句柄。
   *
   * 等待有上限（`RETIRE_GRACE_MS`）；引擎停用 / 宿主退出时 `dispose()` 会立即
   * 释放仍在等待的句柄。
   *
   */
  private retireHandle(handle: WorkerHandleLike): void {
    this.retiring.add(handle)
    const settle =
      typeof handle.whenIdle === 'function'
        ? Promise.resolve().then(() => handle.whenIdle?.())
        : Promise.resolve()
    let timer: NodeJS.Timeout | undefined
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.retireGraceMs)
      timer.unref?.()
    })
    void Promise.race([settle, grace])
      .catch(() => undefined)
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer)
        this.retiring.delete(handle)
        this.disposeHandle(handle)
      })
  }

  /** 释放一个 workers 句柄。 */
  private disposeHandle(handle: WorkerHandleLike | null): void {
    if (handle === null) return
    try {
      if (typeof handle.dispose === 'function') void handle.dispose()
    } catch {
      // 已释放：忽略。
    }
  }

  /**
   * 刷新执行者登记表（默认 5s 缓存）。
   *
   * 空表不缓存：workers 插件可能晚于本插件注册服务，缓存空表会让定义图 / 作业页
   * 一直拿不到头像，直到某个写操作恰好触发下一次刷新。
   */
  private async refreshWorkers(force = false): Promise<Map<string, WorkerInfo>> {
    if (!force && this.catalog.size > 0 && Date.now() - this.catalogAt < WORKER_CACHE_MS) {
      return this.catalog
    }
    const workers = this.workersOf()
    if (workers === null) {
      this.catalog = new Map()
      this.catalogAt = Date.now()
      return this.catalog
    }
    try {
      const listed = typeof workers.list === 'function' ? await workers.list() : undefined
      this.catalog = parseWorkerCatalog(listed ?? workers)
    } catch (error) {
      this.logger?.warn?.(`workflow: could not read the workers registry: ${describeError(error)}`)
      this.catalog = new Map()
    }
    this.catalogAt = Date.now()
    return this.catalog
  }

  /** 取执行者登记表（按标识符）。 */
  private async workers(): Promise<Map<string, WorkerInfo>> {
    return await this.refreshWorkers()
  }

  /**
   * 宿主有没有工作树能力（`ctx.worktrees` 服务 + `create_worktree` 工具）。
   *
   * 探测放在执行时而不是保存定义时：插件可能后装 / 卸载，同一份定义在不同
   * 组合里应当按实际能力执行。探测抛错按「没有启用」处理。
   */
  private worktreeAvailable(): boolean {
    try {
      return this.worktreeAvailableOf() === true
    } catch (error) {
      this.logger?.warn?.(`workflow: could not detect the worktree plugin: ${describeError(error)}`)
      return false
    }
  }

  // ---------------------------------------------------------------------
  // 工作流
  // ---------------------------------------------------------------------

  /**
   * 校验并保存工作流定义：没有 id 时新建（默认启用），有 id 时追加一个版本。
   *
   * @param input 定义与可选工作流 id
   * @returns 保存后的工作流记录
   */
  async saveWorkflow(input: {
    readonly definition: unknown
    readonly workflowId?: string | undefined
  }): Promise<SavedWorkflow> {
    const workers = await this.workers()
    const presets = await this.availablePresetIds()
    const validated = validateWorkflowDefinition(input.definition, { workers, presets })
    if (!validated.ok) {
      throw new WorkflowError(
        'invalid-definition',
        validated.issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n'),
      )
    }
    const definition = validated.definition
    const saved =
      input.workflowId !== undefined && input.workflowId !== ''
        ? await this.saveExistingVersion(input.workflowId, definition)
        : await this.store.createWorkflow({
            name: definition.name,
            description: definition.description ?? '',
            definition,
            status: 'active',
          })
    // 提示不落盘：它只属于这一次保存，用来告诉编排者哪些并行任务没有目录隔离。
    return { ...saved, warnings: validated.warnings }
  }

  /** 追加一个工作流版本；工作流不存在时报错。 */
  private async saveExistingVersion(
    workflowId: string,
    definition: WorkflowDefinition,
  ): Promise<WorkflowRecord> {
    const existing = this.store.getWorkflow(workflowId)
    if (existing === undefined) {
      throw new WorkflowError('not-found', `workflow not found: ${workflowId}`)
    }
    return await this.store.saveWorkflowVersion(workflowId, definition)
  }

  /**
   * 当前可用的执行者预设 id；composition 里没有 `agentPresets` 服务时返回
   * `undefined`（无法判定，保存时只校验字段形状）。
   */
  private async availablePresetIds(): Promise<ReadonlySet<string> | undefined> {
    let service: AgentPresetsServiceLike | undefined
    try {
      service = this.ctx?.get?.('agentPresets') as AgentPresetsServiceLike | undefined
    } catch {
      service = undefined
    }
    if (service === null || service === undefined || typeof service.list !== 'function') {
      return undefined
    }
    try {
      const rows = await service.list()
      if (!Array.isArray(rows)) return undefined
      const ids: string[] = []
      for (const row of rows) {
        if (row === null || typeof row !== 'object') continue
        const id = (row as { id?: unknown }).id
        if (typeof id === 'string' && id.trim() !== '') ids.push(id.trim())
      }
      return new Set(ids)
    } catch (error) {
      this.logger?.warn?.(
        `workflow: could not read the agent preset roster: ${describeError(error)}`,
      )
      return undefined
    }
  }

  /**
   * 工作流列表投影。
   *
   * 读时现取执行者登记表，给每条工作流算派生的可用性：引用了已不存在的
   * 执行者时标不可用并列出缺失的标识符（不落盘）。
   *
   * @returns 工作流摘要
   */
  async listWorkflowSummaries(): Promise<Record<string, unknown>[]> {
    const workers = await this.workers()
    return this.store.listWorkflows().map((workflow) => {
      const latest = this.store.readWorkflowVersion(workflow.id)
      const availability: WorkerAvailability =
        latest === null
          ? { available: true, missingWorkers: [] }
          : definitionAvailability(latest.versionRecord.definition, workers)
      return {
        id: workflow.id,
        name: workflow.name,
        description: workflow.description,
        version: workflow.latestVersion,
        definitionVersion: latest?.versionRecord.definition.version,
        status: workflow.status,
        jobCount: this.store.countJobs(workflow.id),
        updatedAt: workflow.updatedAt,
        availability,
      }
    })
  }

  /**
   * 读工作流详情（含某个版本的完整定义）。
   *
   * 展示投影要在读取时刷新执行者登记表：图上岗位头像来自 workers 服务，而服务
   * 可能晚于本插件就绪。
   *
   * @param workflowId 工作流 id
   * @param version 版本；省略取最新
   * @returns 工作流详情；不存在时 null
   */
  async readWorkflowDetail(
    workflowId: string,
    version?: number,
  ): Promise<Record<string, unknown> | null> {
    const found = this.store.readWorkflowVersion(workflowId, version)
    if (found === null) return null
    const workers = await this.workers()
    const jobs = this.store
      .listJobs(workflowId)
      .map((job) =>
        jobSummary(job, this.store.listTasks(job.id), jobAvailability(job, workers), workers),
      )
    return {
      workflow: {
        id: found.record.id,
        name: found.versionRecord.definition.name,
        description: found.versionRecord.definition.description ?? '',
        version: found.version,
        status: found.record.status,
        definition: found.versionRecord.definition,
        availability: definitionAvailability(found.versionRecord.definition, workers),
      },
      graph: workflowGraph(found.versionRecord.definition, workers),
      // 新建作业的「交给助理代收」候选：全部智能体（助理是点名，不是标记）。
      assistants: [...workers.values()]
        .filter((worker) => worker.driver === 'agent')
        .map((worker) => ({
          id: worker.id,
          name: worker.displayName,
          ...(worker.description === undefined ? {} : { description: worker.description }),
          ...(worker.avatar === undefined ? {} : { avatar: worker.avatar }),
        })),
      jobs,
    }
  }

  /**
   * 停用 / 重新启用工作流。
   *
   * @param workflowId 工作流 id
   * @param active 是否可用
   * @returns 更新后的记录
   */
  async setWorkflowActive(workflowId: string, active: boolean): Promise<WorkflowRecord> {
    const existing = this.store.getWorkflow(workflowId)
    if (existing === undefined)
      throw new WorkflowError('not-found', `workflow not found: ${workflowId}`)
    return await this.store.activateWorkflow(workflowId, active)
  }

  // ---------------------------------------------------------------------
  // 作业创建
  // ---------------------------------------------------------------------

  /**
   * 页面人启动作业：发起人填的任务内容就是启动任务的内容，启动任务即刻完成。
   *
   * @param input 工作流、任务内容、可选标题与交回方式
   * @returns 新作业
   */
  async createJobFromHuman(input: {
    readonly workflowId: string
    readonly content: JsonValue
    readonly title?: unknown
    readonly delivery?: DeliveryRule | undefined
  }): Promise<JobRecord> {
    const { workflow, definition } = this.requireStartableWorkflow(input.workflowId)
    // 启动前强制刷新登记表：刚被删除的执行者不能靠缓存再启动一个作业。
    const workers = await this.refreshWorkers(true)
    this.assertDefinitionAvailable(definition, workers, workflow.name)
    return await this.startJob({
      workflow,
      definition,
      workers,
      starter: { kind: 'human' },
      content: input.content,
      title: this.resolveJobTitle(input.title),
      delivery: this.resolveDelivery(definition, input.delivery, { kind: 'human' }, workers),
    })
  }

  /**
   * 会话启动作业：发起人会话给出任务内容，启动任务即刻完成。
   *
   * @param input 工作流、任务内容、发起人会话、可选标题与交回方式
   * @returns 新作业
   */
  async createJobFromSession(input: {
    readonly workflowId: string
    readonly content: JsonValue
    readonly sessionId: string
    readonly title?: unknown
    readonly delivery?: DeliveryRule | undefined
  }): Promise<JobRecord> {
    const { workflow, definition } = this.requireStartableWorkflow(input.workflowId)
    // 启动前强制刷新登记表：刚被删除的执行者不能靠缓存再启动一个作业。
    const workers = await this.refreshWorkers(true)
    this.assertDefinitionAvailable(definition, workers, workflow.name)
    const starter: Starter = { kind: 'session', sessionId: input.sessionId }
    return await this.startJob({
      workflow,
      definition,
      workers,
      starter,
      content: input.content,
      title: this.resolveJobTitle(input.title),
      delivery: this.resolveDelivery(definition, input.delivery, starter, workers),
    })
  }

  /**
   * 作业模式里可见的全部工作流目标，供 `workflow_job_options` 列给 agent 挑选。
   *
   * 只列已启用的工作流；定义版本过旧或引用的执行者缺失时也列出来，但带上
   * `error` 说明原因——让 agent 能告诉用户先修哪里，而不是只看到空列表。
   * 登记表只刷新一次，不会为每个工作流各读一遍。
   *
   * @returns 目标列表（含暂时不可启动的工作流）
   */
  async jobModeTargets(): Promise<JobModeTarget[]> {
    // 与建单一致：刚被删除的执行者不能靠缓存进入作业模式。
    const workers = await this.refreshWorkers(true)
    const targets: JobModeTarget[] = []
    for (const workflow of this.store.listWorkflows()) {
      if (workflow.status !== 'active') continue
      const found = this.store.readWorkflowVersion(workflow.id)
      if (found === null) continue
      const { definition } = found.versionRecord
      if (definition.version !== DEFINITION_VERSION) {
        targets.push({
          workflowId: workflow.id,
          name: workflow.name,
          description: workflow.description,
          error:
            'this workflow is not on the current definition version; ask the orchestrator to rewrite it before starting',
        })
        continue
      }
      const availability = definitionAvailability(definition, workers)
      if (!availability.available) {
        targets.push({
          workflowId: workflow.id,
          name: workflow.name,
          description: workflow.description,
          error: `it references missing worker identifiers (${describeUnavailable(availability)}); rebind those positions or task types first`,
        })
        continue
      }
      targets.push({
        workflowId: workflow.id,
        name: workflow.name,
        description: workflow.description,
        ...(definition.start.content === undefined
          ? {}
          : { startContent: definition.start.content }),
      })
    }
    return targets
  }

  /**
   * 建作业 + 启动任务 + 初始任务。
   *
   * 作业与启动任务都由引擎程序创建（ADR 0030）：作业先落盘，随后引擎程序按
   * 开始任务类型的参数 schema 校验输入；失败时保留 `failed` 作业与 `failed`
   * 启动任务，调用方拿到带 job id 的错误。
   */
  private async startJob(input: {
    readonly workflow: WorkflowRecord
    readonly definition: WorkflowDefinition
    readonly workers: ReadonlyMap<string, WorkerInfo>
    readonly starter: Starter
    readonly content: JsonValue
    readonly title?: string | undefined
    readonly delivery: DeliveryRule
    /** 从头开始重启时指向来源作业。 */
    readonly restartedFrom?: string | undefined
  }): Promise<JobRecord> {
    const { definition, workers, starter } = input
    const job = await this.insertJob({
      workflow: input.workflow,
      definition,
      starter,
      content: input.content,
      title: input.title,
      delivery: input.delivery,
      ...(input.restartedFrom === undefined ? {} : { restartedFrom: input.restartedFrom }),
    })
    try {
      await this.store.runExclusive(job.id, async () => {
        const now = nowIso()
        await this.appendEvent(job.id, 'job/created', { seq: job.seq, starter: starter.kind })
        try {
          this.checkStartContent(definition, input.content)
          const startTask = this.startTaskRecord(job, input.content, now)
          const initial = buildInitialTasks({ job, startTask, tasks: [startTask], workers })
          await this.store.insertTask(startTask)
          await this.appendEvent(job.id, 'task/created', {
            taskId: startTask.id,
            position: 'start',
            type: 'start',
            channel: null,
            deps: [],
          })
          await this.appendEvent(job.id, 'task/completed', {
            taskId: startTask.id,
            type: 'start',
          })
          for (const task of initial) {
            await this.store.insertTask(task)
            await this.appendEvent(job.id, 'task/created', {
              taskId: task.id,
              position: task.position,
              type: task.type,
              channel: task.channel,
              deps: task.deps,
            })
          }
          await this.recomputeLocked(job.id)
        } catch (error) {
          const reason = describeError(error)
          const failed = this.startTaskRecord(job, input.content, now, reason)
          // 校验或构造初始任务失败时启动任务还没落盘；构造完之后才失败的情况
          // 不覆盖已有记录，只把作业置为失败。
          if (this.store.getTask(failed.id) === undefined) {
            await this.store.insertTask(failed)
            await this.appendEvent(job.id, 'task/created', {
              taskId: failed.id,
              position: 'start',
              type: 'start',
              channel: null,
              deps: [],
            })
            await this.appendEvent(job.id, 'task/failed', {
              taskId: failed.id,
              error: reason,
            })
          }
          const current = this.store.getJob(job.id)
          if (current !== undefined && current.status === 'running') {
            await this.failJobLocked(current, reason, 'job/start-failed', {
              taskId: failed.id,
            })
          }
          throw this.startFailure(error, job.id)
        }
      })
    } catch (error) {
      // 兜底：锁内失败已把作业置为 failed；这里只处理锁本身或写在锁外的错误。
      const current = this.store.getJob(job.id)
      if (current !== undefined && current.status === 'running') {
        await this.store
          .updateJob(job.id, (record) => ({
            ...record,
            status: 'failed',
            error: describeError(error),
            finishedAt: nowIso(),
            updatedAt: nowIso(),
          }))
          .catch(() => undefined)
      }
      throw error
    }
    return this.store.getJob(job.id) ?? job
  }

  /** 启动任务记录：引擎是主体与承办者；成功时已完成，失败时带错误。 */
  private startTaskRecord(
    job: JobRecord,
    content: JsonValue,
    now: string,
    error: string | null = null,
  ): TaskRecord {
    const failed = error !== null
    return {
      id: startTaskId(job.id),
      jobId: job.id,
      position: 'start',
      type: 'start',
      channel: null,
      content,
      deps: [],
      status: failed ? 'failed' : 'completed',
      createdBy: null,
      assignee: {
        kind: 'worker',
        id: ENGINE_WORKER_ID,
        driver: 'robot',
        program: ENGINE_PROGRAM_ID,
      },
      claimant: { kind: 'worker', name: ENGINE_WORKER_ID, sessionId: null },
      attemptIds: [],
      result: failed ? null : { text: '', textBytes: 0, textFile: null, attachmentIds: [] },
      error,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      updatedAt: now,
    }
  }

  /** 把启动失败包装成带 job id 的稳定错误（Q16：留痕 + 抛错）。 */
  private startFailure(error: unknown, jobId: string): WorkflowError {
    if (error instanceof WorkflowError) {
      return new WorkflowError(error.code, `${error.message} (job ${jobId})`)
    }
    return new WorkflowError(
      'start-failed',
      `job ${jobId} could not be initialized: ${describeError(error)}`,
    )
  }

  /** 校验发起人给的任务内容。 */
  private checkStartContent(definition: WorkflowDefinition, content: JsonValue): void {
    const schema = definition.start.content
    if (schema === undefined) return
    const problems = contentIssues(schema, content)
    if (problems.length > 0) {
      throw new WorkflowError(
        'invalid-input',
        `content does not match the workflow input: ${problems
          .map((issue) => `${issue.path} ${issue.message}`)
          .join('; ')}`,
      )
    }
  }

  /**
   * 读取并校验可选的作业标题。
   *
   * @param value 请求体或工具参数里的原始标题
   * @returns 规范化后的标题；留空时是 undefined
   */
  private resolveJobTitle(value: unknown): string | undefined {
    const { title, problem } = readJobTitle(value)
    if (problem !== null) throw new WorkflowError('invalid-title', problem)
    return title
  }

  /** 校验交回方式：被点名的助理必须存在且是智能体（不看任何标记）。 */
  private resolveDelivery(
    _definition: WorkflowDefinition,
    delivery: DeliveryRule | undefined,
    _starter: Starter,
    workers: ReadonlyMap<string, WorkerInfo>,
  ): DeliveryRule {
    if (delivery === undefined || delivery.kind === 'starter') return { kind: 'starter' }
    const id = deliveryWorkerRef(delivery)
    const worker = id === null ? undefined : workers.get(id)
    if (worker === undefined) {
      throw new WorkflowError('invalid-delivery', `unknown assistant identifier "${id ?? ''}"`)
    }
    if (worker.driver !== 'agent') {
      throw new WorkflowError(
        'invalid-delivery',
        `assistant identifier "${worker.id}" must be an agent`,
      )
    }
    return { kind: 'assistant', id: worker.id }
  }

  /**
   * 启动作业前检查派生可用性：引用了已不存在的执行者时拒绝启动，并列出
   * 缺哪个标识符。读取既有定义本身不校验，只在真正要跑的时候收紧。
   *
   */
  private assertDefinitionAvailable(
    definition: WorkflowDefinition,
    workers: ReadonlyMap<string, WorkerInfo>,
    workflowName: string,
  ): void {
    const availability = definitionAvailability(definition, workers)
    if (availability.available) return
    throw new WorkflowError(
      'workflow-unavailable',
      `workflow "${workflowName}" cannot start: it references missing worker identifiers (${describeUnavailable(availability)}); rebind those positions or task types to registered workers first`,
    )
  }

  /** 取一个可启动的工作流：必须存在、未停用、且定义是当前版本。 */
  private requireStartableWorkflow(workflowId: string): {
    workflow: WorkflowRecord
    definition: WorkflowDefinition
  } {
    const found = this.store.readWorkflowVersion(workflowId)
    if (found === null) throw new WorkflowError('not-found', `workflow not found: ${workflowId}`)
    if (found.record.status !== 'active') {
      throw new WorkflowError(
        'workflow-retired',
        `workflow "${found.record.name}" is not enabled; enable it before starting a job`,
      )
    }
    if (found.versionRecord.definition.version !== DEFINITION_VERSION) {
      throw new WorkflowError(
        'definition-outdated',
        `workflow "${found.record.name}" is not on the current definition version; ask the orchestrator to rewrite it before starting a job`,
      )
    }
    return { workflow: found.record, definition: found.versionRecord.definition }
  }

  /** 插入作业记录。 */
  private async insertJob(input: {
    readonly workflow: WorkflowRecord
    readonly definition: WorkflowDefinition
    readonly starter: Starter
    readonly content: JsonValue
    readonly title?: string | undefined
    readonly delivery: DeliveryRule
    readonly restartedFrom?: string | undefined
  }): Promise<JobRecord> {
    const seq = await this.store.allocateJobSeq(input.workflow.id)
    const now = nowIso()
    const found = this.store.readWorkflowVersion(input.workflow.id)
    const version = found?.version ?? input.workflow.latestVersion
    const job: JobRecord = {
      id: newJobId(),
      seq,
      workflowId: input.workflow.id,
      workflowVersion: version,
      workflowName: input.definition.name,
      workflowDescription: input.definition.description ?? '',
      ...(input.title === undefined ? {} : { title: input.title }),
      definition: input.definition,
      status: 'running',
      starter: input.starter,
      input: input.content,
      delivery: input.delivery,
      inputSummary: summarizeInput(input.content),
      error: null,
      restartCount: 0,
      budgetStartedAt: now,
      ...(input.restartedFrom === undefined ? {} : { restartedFrom: input.restartedFrom }),
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    }
    await this.store.ensureJobDirectories(job.id)
    await this.store.insertJob(job)
    return job
  }

  // ---------------------------------------------------------------------
  // 只读投影
  // ---------------------------------------------------------------------

  /**
   * 作业详情（契约形状）。
   *
   * 与工作流详情一样，展示投影在读取时刷新执行者登记表，让岗位头像保持最新。
   *
   * @param jobId 作业 id
   * @returns 作业详情；不存在时 null
   */
  async jobDetail(jobId: string): Promise<Record<string, unknown> | null> {
    const job = this.store.getJob(jobId)
    if (job === undefined) return null
    // v7 快照继续可读、可推进；更早的版本只留在列表里。
    if (!isSupportedJobDefinitionVersion(job.definition.version)) return null
    const workers = await this.workers()
    const tasks = this.store.listTasks(jobId)
    return {
      job: {
        id: job.id,
        seq: job.seq,
        status: job.status,
        workflowId: job.workflowId,
        workflowName: job.workflowName,
        workflowVersion: job.workflowVersion,
        ...(job.title === undefined ? {} : { title: job.title }),
        starter: job.starter,
        input: job.input,
        delivery: deliveryView(job.delivery, workers),
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        error: job.error,
        restartCount: job.restartCount ?? 0,
        restartedFrom: job.restartedFrom ?? null,
      },
      definition: jobDefinition(job.definition, workers),
      tasks: tasks.map((task) => taskSummary(task, job.definition)),
      canRetryDelivery: canRetryDelivery(tasks),
      // 重启入口完全由服务端判定：客户端只按 available / reason 渲染。
      restart: this.restartView(job, tasks),
      availability: jobAvailability(job, workers),
    }
  }

  /**
   * 重启选项的可用性投影。
   *
   * 只有 `failed` 作业能重启；没有失败任务时只能从头开始；工作流不能按当前
   * 定义启动时（不存在 / 停用 / 不是当前格式）只能从失败位置继续。
   *
   * @param job 作业
   * @param tasks 作业任务
   * @returns 两个选项的可用性与不可用原因代码
   */
  private restartView(
    job: JobRecord,
    tasks: readonly TaskRecord[],
  ): Record<string, Record<string, unknown>> {
    if (job.status !== 'failed') {
      return {
        failed: { available: false, reason: 'job-not-failed' },
        scratch: { available: false, reason: 'job-not-failed' },
      }
    }
    // 启动任务失败是终态：输入不可变，重试只会重复失败（Q17）。
    if (tasks.some((task) => task.position === 'start' && task.status === 'failed')) {
      return {
        failed: { available: false, reason: 'start-task-failed' },
        scratch: { available: false, reason: 'start-task-failed' },
      }
    }
    const scratchProblem = this.scratchRestartProblem(job)
    return {
      failed: tasks.some((task) => task.status === 'failed')
        ? { available: true }
        : { available: false, reason: 'no-failed-tasks' },
      scratch:
        scratchProblem === null
          ? { available: true }
          : { available: false, reason: scratchProblem },
    }
  }

  /** 当前工作流能否作为「从头开始」的定义来源；返回原因代码，可用时为 null。 */
  private scratchRestartProblem(job: JobRecord): string | null {
    const found = this.store.readWorkflowVersion(job.workflowId)
    if (found === null) return 'workflow-not-found'
    if (found.record.status !== 'active') return 'workflow-retired'
    if (found.versionRecord.definition.version !== DEFINITION_VERSION) return 'definition-outdated'
    return null
  }

  /**
   * 作业列表（某个工作流下）。
   *
   * 每条作业都带派生的可用性：钉住的定义或交回方式引用了已不存在的执行者时，
   * 页面据此标注「不可用」。
   *
   * @param workflowId 工作流 id
   * @returns 作业摘要
   */
  async listJobSummaries(workflowId: string): Promise<Record<string, unknown>[]> {
    const workers = await this.workers()
    return this.store
      .listJobs(workflowId)
      .map((job) =>
        jobSummary(job, this.store.listTasks(job.id), jobAvailability(job, workers), workers),
      )
  }

  /**
   * 一个执行者标识符的引用面：给 Workers 插件删除前算阻塞与影响面。
   *
   * 引用 = 工作流任一版本定义、或作业钉住的定义里出现该标识符（岗位主体、
   * 任务类型助理），或作业的交回方式点名了它。运行中的作业阻塞删除；已结束
   * 的作业只计数；工作流（含停用）全部列出但不阻塞。
   *
   * @param id 执行者标识符
   * @returns 引用摘要
   */
  async workerUsage(id: string): Promise<WorkerUsage> {
    const target = typeof id === 'string' ? id.trim() : ''
    if (target === '') return { runningJobs: [], workflows: [], finishedJobs: 0 }

    const workflows: WorkerUsageWorkflow[] = []
    for (const record of this.store.listWorkflows()) {
      const referenced = this.store
        .listWorkflowVersions(record.id)
        .some((snapshot) => definitionReferencesWorker(snapshot.definition, target))
      if (referenced) {
        workflows.push({ workflowId: record.id, name: record.name, status: record.status })
      }
    }

    const runningJobs: WorkerUsageJob[] = []
    let finishedJobs = 0
    for (const job of this.store.allJobs()) {
      if (!jobReferencesWorker(job, target)) continue
      if (job.status === 'running') {
        runningJobs.push({
          jobId: job.id,
          jobSeq: job.seq,
          workflowId: job.workflowId,
          workflowName: job.workflowName,
          jobName: job.title ?? job.workflowName,
        })
      } else {
        finishedJobs += 1
      }
    }
    return { runningJobs, workflows, finishedJobs }
  }

  /**
   * 任务详情（契约形状）。
   *
   * @param jobId 作业 id
   * @param taskId 任务 id
   * @returns 任务详情；不存在时 null
   */
  taskDetail(jobId: string, taskId: string): Record<string, unknown> | null {
    const job = this.store.getJob(jobId)
    if (job === undefined) return null
    const task = this.store.getTask(taskId)
    if (task === undefined || task.jobId !== jobId) return null
    return taskDetail({
      job,
      task,
      tasks: this.store.listTasks(jobId),
      attempts: this.store.listAttempts(taskId),
      attachments: this.store.listAttachments(jobId),
    })
  }

  /**
   * 作业附件库（页面展示全部附件与来源任务）。
   *
   * @param jobId 作业 id
   * @returns 附件元数据
   */
  listJobAttachments(jobId: string): AttachmentRecord[] {
    return this.store.listAttachments(jobId)
  }

  /**
   * 取附件元数据（路由下载 / 预览用）。
   *
   * @param jobId 作业 id
   * @param attachmentId 附件 id
   * @returns 附件文件与元数据；不存在时 null
   */
  openAttachment(
    jobId: string,
    attachmentId: string,
  ): { readonly record: AttachmentRecord; readonly file: string } | null {
    const record = this.store.getAttachment(attachmentId)
    if (record === undefined || record.jobId !== jobId) return null
    try {
      return {
        record,
        file: resolveAttachmentFile(this.store.paths(jobId).root, record.path),
      }
    } catch {
      return null
    }
  }

  /**
   * 执行会话可见的附件检索结果。
   *
   * @param sessionId 会话 id
   * @param query 关键词
   * @returns 可见附件
   */
  searchAttachmentsForSession(sessionId: string, query: string): AttachmentRecord[] {
    const reference = this.sessionTasks.get(sessionId)
    if (reference === undefined) return []
    const tasks = this.store.listTasks(reference.jobId)
    const visible = visibleTaskIds(tasks, reference.taskId)
    const attachments = this.store.listAttachments(reference.jobId)
    return searchAttachments(
      attachments,
      new Set(attachments.map((item) => item.id)),
      query,
    ).filter((attachment) => visible.has(attachment.sourceTaskId))
  }

  /**
   * 执行会话按 id 读取一个可见附件（元数据 + 有界文本）。
   *
   * @param sessionId 会话 id
   * @param attachmentId 附件 id
   * @returns 附件信息；不可见 / 不存在时 null
   */
  async readAttachmentForSession(
    sessionId: string,
    attachmentId: string,
  ): Promise<Record<string, unknown> | null> {
    const reference = this.sessionTasks.get(sessionId)
    if (reference === undefined) return null
    const tasks = this.store.listTasks(reference.jobId)
    const visible = visibleTaskIds(tasks, reference.taskId)
    const record = this.store.getAttachment(attachmentId)
    if (record === undefined || record.jobId !== reference.jobId) return null
    if (!visible.has(record.sourceTaskId)) return null
    const base = {
      id: record.id,
      name: record.name,
      bytes: record.bytes,
      mime: record.mime,
      description: record.description,
      sourceTaskId: record.sourceTaskId,
      sourcePositionId: record.sourcePositionId,
      createdAt: record.createdAt,
    }
    try {
      const file = resolveAttachmentFile(this.store.paths(record.jobId).root, record.path)
      const inline = await readInlineText(file, this.options.maxInlineAttachmentBytes)
      return {
        ...base,
        ...(inline.available ? { text: inline.text } : { reason: inline.reason ?? 'binary' }),
      }
    } catch {
      return { ...base, reason: 'unreadable' }
    }
  }

  /**
   * 一个会话正在执行的任务（工具可见性 / 结果收口用）。
   *
   * @param sessionId 会话 id
   * @returns 作业与任务 id；没有时 null
   */
  taskForSession(sessionId: string): { jobId: string; taskId: string } | null {
    return this.sessionTasks.get(sessionId) ?? null
  }

  /**
   * 某个会话作为发起人的作业 id（最近创建的优先）。
   *
   * @param sessionId 会话 id
   * @returns 作业 id；没有时 null
   */
  jobIdForSession(sessionId: string): string | null {
    let found: JobRecord | null = null
    for (const job of this.store.allJobs()) {
      if (job.starter.kind !== 'session' || job.starter.sessionId !== sessionId) continue
      if (found === null || job.createdAt > found.createdAt) found = job
    }
    return found?.id ?? null
  }

  /**
   * 会话能否查看某个作业（发起人或执行中的任务会话）。
   *
   * @param sessionId 会话 id
   * @param jobId 作业 id
   * @returns 可以查看时为 true
   */
  canViewJob(sessionId: string, jobId: string): boolean {
    const reference = this.sessionTasks.get(sessionId)
    if (reference !== undefined) return reference.jobId === jobId
    return this.jobIdForSession(sessionId) === jobId
  }

  // ---------------------------------------------------------------------
  // 任务动作
  // ---------------------------------------------------------------------

  /**
   * 执行中的任务沿一条通道创建派生任务。
   *
   * @param input 会话、通道、类型、任务内容与依赖
   * @returns 新任务
   */
  async createTaskFromSession(input: {
    readonly sessionId: string
    readonly channel: string
    readonly type: string
    readonly content: JsonValue
    readonly deps: readonly string[]
  }): Promise<TaskRecord> {
    const reference = this.sessionTasks.get(input.sessionId)
    if (reference === undefined) {
      throw new WorkflowError(
        'no-task',
        'this session is not executing a workflow task; only an executing task can create tasks',
      )
    }
    const workers = await this.workers()
    return await this.store.runExclusive(reference.jobId, async () => {
      const job = this.store.getJob(reference.jobId)
      if (job === undefined) throw new WorkflowError('not-found', 'job not found')
      const tasks = this.store.listTasks(job.id)
      const creator = tasks.find((task) => task.id === reference.taskId)
      if (creator === undefined) throw new WorkflowError('not-found', 'task not found')
      const created = buildCreatedTask({
        job,
        creator,
        channel: input.channel,
        type: input.type,
        content: input.content,
        deps: input.deps,
        tasks,
        workers,
      })
      await this.store.insertTask(created.task)
      await this.appendEvent(job.id, 'task/created', {
        taskId: created.task.id,
        position: created.task.position,
        type: created.task.type,
        channel: created.task.channel,
        deps: created.task.deps,
        createdBy: creator.id,
      })
      await this.recomputeLocked(job.id)
      return this.store.getTask(created.task.id) ?? created.task
    })
  }

  /**
   * 当前任务可以创建的下游目标：只给任务类型与任务内容格式，不暴露岗位 / 通道。
   *
   * @param sessionId 任务会话
   * @returns 目标列表；没有可创建目标时为空
   */
  creatableTargetsForSession(sessionId: string): CreatableTarget[] {
    const reference = this.sessionTasks.get(sessionId)
    if (reference === undefined) return []
    const job = this.store.getJob(reference.jobId)
    const task = this.store.getTask(reference.taskId)
    if (job === undefined || task === undefined) return []
    const definition = job.definition
    const targets = new Map<string, CreatableTarget>()
    for (const channel of definition.channels) {
      if (channel.from !== task.position) continue
      if (channel.to === 'end') {
        targets.set('end', {
          target: 'end',
          label: '结束任务',
          ...(definition.end.content === undefined ? {} : { content: definition.end.content }),
        })
        continue
      }
      const types =
        channel.types !== undefined && channel.types.length > 0
          ? channel.types
          : (definition.positions
              .find((position) => position.id === channel.to)
              ?.taskTypes.map((taskType) => taskType.id) ?? [])
      for (const typeId of types) {
        if (targets.has(typeId)) continue
        const taskType = findTaskType(definition, typeId)
        if (taskType === undefined) continue
        targets.set(typeId, {
          target: typeId,
          label: taskType.label,
          ...(taskType.content === undefined ? {} : { content: taskType.content }),
        })
      }
    }
    return [...targets.values()]
  }

  /**
   * 当前任务可以点的动作（人任务）；助理代人处理时用。
   *
   * @param sessionId 任务会话
   * @returns 动作列表与表单 schema；非人任务为空
   */
  taskActionsForSession(sessionId: string): TaskAction[] {
    const reference = this.sessionTasks.get(sessionId)
    if (reference === undefined) return []
    const job = this.store.getJob(reference.jobId)
    const task = this.store.getTask(reference.taskId)
    if (job === undefined || task === undefined) return []
    const taskType = this.taskTypeOf(job.definition, task.type)
    return (taskType?.actions ?? []).map((action) => ({
      id: action.id,
      label: action.label,
      ...(action.input === undefined ? {} : { input: action.input }),
    }))
  }

  /**
   * 执行中的任务按目标创建派生任务：通道由引擎解析，调用方不需要知道通道。
   *
   * @param input 会话、目标、任务内容与依赖
   * @returns 新任务
   */
  async createTaskFromTarget(input: {
    readonly sessionId: string
    readonly target: string
    readonly content: JsonValue
    readonly deps: readonly string[]
  }): Promise<TaskRecord> {
    const reference = this.sessionTasks.get(input.sessionId)
    if (reference === undefined) {
      throw new WorkflowError(
        'no-task',
        'this session is not executing a workflow task; only an executing task can create tasks',
      )
    }
    const job = this.store.getJob(reference.jobId)
    const creator = this.store.getTask(reference.taskId)
    if (job === undefined || creator === undefined) {
      throw new WorkflowError('not-found', 'task not found')
    }
    const channel = this.resolveTaskRoute(job.definition, creator.position, input.target)
    return await this.createTaskFromSession({
      sessionId: input.sessionId,
      channel,
      type: input.target,
      content: input.content,
      // 不给依赖时默认依赖创建者：执行者不必知道自己的任务 id。
      deps: input.deps.length > 0 ? input.deps : [creator.id],
    })
  }

  /** 把一个可创建目标解析成从当前节点出发的通道。 */
  private resolveTaskRoute(definition: WorkflowDefinition, from: string, target: string): string {
    const owner =
      target === 'end'
        ? undefined
        : definition.positions.find((position) =>
            position.taskTypes.some((taskType) => taskType.id === target),
          )
    if (target !== 'end' && owner === undefined) {
      throw new WorkflowError('invalid-target', `task "${target}" is not declared by this workflow`)
    }
    const channels = definition.channels.filter((channel) => {
      if (channel.from !== from) return false
      if (target === 'end') return channel.to === 'end'
      if (channel.to !== owner?.id) return false
      return (
        channel.types === undefined || channel.types.length === 0 || channel.types.includes(target)
      )
    })
    const [channel] = channels
    if (channel === undefined) {
      throw new WorkflowError('invalid-target', `task "${target}" cannot be created from this task`)
    }
    if (channels.length > 1) {
      throw new WorkflowError(
        'invalid-target',
        `task "${target}" has more than one route from this task; ask the orchestrator to disambiguate`,
      )
    }
    return channel.id
  }

  /**
   * 执行中的任务 / 助理提交结果。
   *
   * @param input 会话、文本与附件
   * @returns 任务与作业的最新状态
   */
  async completeTaskFromSession(input: {
    readonly sessionId: string
    readonly text: string
    readonly action?: string | undefined
    readonly input?: JsonValue | undefined
    readonly attachments: unknown
  }): Promise<{ task: TaskRecord; job: JobRecord }> {
    const reference = this.sessionTasks.get(input.sessionId)
    if (reference === undefined) {
      throw new WorkflowError('no-task', 'this session is not executing a workflow task')
    }
    return await this.store.runExclusive(reference.jobId, async () => {
      const job = this.store.getJob(reference.jobId)
      if (job === undefined) throw new WorkflowError('not-found', 'job not found')
      const task = this.store.getTask(reference.taskId)
      if (task === undefined) throw new WorkflowError('not-found', 'task not found')
      if (task.status !== 'running') {
        throw new WorkflowError(
          'task-not-running',
          `task ${task.id} is ${task.status}; it cannot be completed again`,
        )
      }
      const claimant = task.claimant
      const createdBy =
        claimant === null || claimant.kind === 'human'
          ? (claimant?.name ?? '工作人员')
          : this.workerDisplayName(claimant.name)
      const updated =
        task.assignee.kind === 'human'
          ? await this.completeHumanTaskLocked(job, task, {
              action: input.action,
              input: input.input,
              text: input.text,
              attachments: input.attachments,
              createdBy,
            })
          : await this.completeTaskLocked(job, task, {
              text: input.text,
              attachments: input.attachments,
              workspace: this.workspaceFor(task),
              createdBy,
            })
      this.sessionTasks.delete(input.sessionId)
      await this.recomputeLocked(job.id)
      return { task: updated, job: this.store.getJob(job.id) ?? job }
    })
  }

  /**
   * 页面：人认领一条待认领任务。
   *
   * @param jobId 作业 id
   * @param taskId 任务 id
   * @returns 更新后的任务
   */
  async claimTaskAsHuman(jobId: string, taskId: string): Promise<TaskRecord> {
    return await this.store.runExclusive(jobId, async () => {
      const job = this.requireRunningJob(jobId)
      const task = this.requireTask(jobId, taskId)
      if (task.assignee.kind !== 'human') {
        throw new WorkflowError('not-human-task', `task ${taskId} is not a human task`)
      }
      if (task.status !== 'ready') {
        throw new WorkflowError(
          'not-ready',
          `task ${taskId} is ${task.status}; only ready tasks can be claimed`,
        )
      }
      assertTaskTransition(taskId, task.status, 'running')
      const now = nowIso()
      const attemptId = newAttemptId()
      const attempt: AttemptRecord = {
        id: attemptId,
        jobId,
        taskId,
        sessionId: null,
        startSeq: null,
        status: 'running',
        stopReason: null,
        error: null,
        promptFile: null,
        startedAt: now,
        finishedAt: null,
      }
      await this.store.insertAttempt(attempt)
      const updated = await this.store.updateTask(taskId, (current) => ({
        ...current,
        status: 'running',
        claimant: { kind: 'human', name: '本地用户', sessionId: null },
        attemptIds: [...current.attemptIds, attemptId],
        startedAt: current.startedAt ?? now,
        updatedAt: now,
      }))
      await this.appendEvent(jobId, 'task/claimed', { taskId, claimant: 'human' })
      await this.recomputeLocked(job.id)
      return updated
    })
  }

  /**
   * 页面：人点一个动作提交一条人任务。
   *
   * 动作可以省略——那就是「只留结果、不创建任务」的提交。
   *
   * @param input 作业、任务、动作、表单、文本与附件
   * @returns 更新后的任务
   */
  async completeTaskAsHuman(input: {
    readonly jobId: string
    readonly taskId: string
    readonly action?: string | undefined
    readonly input?: JsonValue | undefined
    readonly text: string
    readonly attachments: unknown
  }): Promise<TaskRecord> {
    return await this.store.runExclusive(input.jobId, async () => {
      const job = this.requireRunningJob(input.jobId)
      const task = this.requireTask(input.jobId, input.taskId)
      if (task.assignee.kind !== 'human') {
        throw new WorkflowError('not-human-task', `task ${input.taskId} is not a human task`)
      }
      if (task.status !== 'running' && task.status !== 'ready') {
        throw new WorkflowError(
          'invalid-status',
          `task ${input.taskId} is ${task.status}; a human task can only be completed from ready/running`,
        )
      }
      const updated = await this.completeHumanTaskLocked(job, task, {
        action: input.action,
        input: input.input,
        text: input.text,
        attachments: input.attachments,
        createdBy: '本地用户',
      })
      await this.recomputeLocked(job.id)
      return updated
    })
  }

  /**
   * 人任务的提交：校验动作与表单、创建动作声明的任务、写入结果。
   *
   * 先渲染并校验全部创建，任何一条不合法都不落盘、也不完成任务。
   */
  private async completeHumanTaskLocked(
    job: JobRecord,
    task: TaskRecord,
    input: {
      readonly action?: string | undefined
      readonly input?: JsonValue | undefined
      readonly text: string
      readonly attachments: unknown
      readonly createdBy: string
    },
  ): Promise<TaskRecord> {
    const taskType = this.taskTypeOf(job.definition, task.type)
    const actionId = typeof input.action === 'string' ? input.action.trim() : ''
    const action =
      actionId === ''
        ? undefined
        : taskType?.actions?.find((candidate) => candidate.id === actionId)
    if (actionId !== '' && action === undefined) {
      throw new WorkflowError(
        'invalid-action',
        `task type "${task.type}" has no action "${actionId}"`,
      )
    }
    const form = input.input ?? {}
    if (action?.input !== undefined) {
      const problems = schemaProblems(action.input, form)
      if (problems.length > 0) {
        throw new WorkflowError(
          'invalid-input',
          `input does not match the action contract: ${problems.join('; ')}`,
        )
      }
    }
    const workers = await this.workers()
    // 先渲染、校验动作声明的全部创建；任何一条不合法都不改任务状态。
    const rendered = this.renderDeclaredLocked({
      definition: job.definition,
      from: task.position,
      creations: action?.creates ?? [],
      content: task.content,
      input: form,
    })
    let prepared = task
    if (task.status === 'ready') {
      const now = nowIso()
      const attempt: AttemptRecord = {
        id: newAttemptId(),
        jobId: job.id,
        taskId: task.id,
        sessionId: null,
        startSeq: null,
        status: 'running',
        stopReason: null,
        error: null,
        promptFile: null,
        startedAt: now,
        finishedAt: null,
      }
      await this.store.insertAttempt(attempt)
      prepared = await this.store.updateTask(task.id, (current) => ({
        ...current,
        status: 'running',
        claimant: { kind: 'human', name: '本地用户', sessionId: null },
        attemptIds: [...current.attemptIds, attempt.id],
        startedAt: current.startedAt ?? now,
        updatedAt: now,
      }))
    }
    await this.insertDeclaredLocked({ job, creator: prepared, rendered, workers })
    return await this.completeTaskLocked(job, prepared, {
      text: input.text,
      attachments: input.attachments,
      workspace: undefined,
      createdBy: input.createdBy,
      ...(action === undefined ? {} : { action: { id: action.id, label: action.label } }),
      ...(action?.input === undefined ? {} : { input: form }),
    })
  }

  /**
   * 渲染一组创建声明（不落盘）。
   *
   * 人任务动作与机器人任务完成后共用：先一次性渲染、校验全部声明，任何一条
   * 不合法都不落盘，调用方可以据此保持任务状态不变。
   */
  private renderDeclaredLocked(input: {
    readonly definition: WorkflowDefinition
    readonly from: string
    readonly creations: readonly CreationDefinition[]
    readonly content: JsonValue
    readonly input?: JsonValue | undefined
  }): Array<ReturnType<typeof renderCreation>> {
    return input.creations.map((creation) =>
      renderCreation(input.definition, input.from, creation, {
        content: input.content,
        ...(input.input === undefined ? {} : { input: input.input }),
      }),
    )
  }

  /**
   * 落盘一组已经渲染好的创建，并写入创建事件。
   *
   * 创建的任务依赖 `creator`。
   */
  private async insertDeclaredLocked(input: {
    readonly job: JobRecord
    readonly creator: TaskRecord
    readonly rendered: ReadonlyArray<ReturnType<typeof renderCreation>>
    readonly workers: ReadonlyMap<string, WorkerInfo>
  }): Promise<TaskRecord[]> {
    let known = this.store.listTasks(input.job.id)
    const created: TaskRecord[] = []
    for (const parsed of input.rendered) {
      const built = buildCreatedTask({
        job: input.job,
        creator: input.creator,
        channel: parsed.channel.id,
        type: parsed.taskType.id,
        content: parsed.content,
        deps: [input.creator.id],
        tasks: known,
        workers: input.workers,
      })
      await this.store.insertTask(built.task)
      known = [...known, built.task]
      created.push(built.task)
      await this.appendEvent(input.job.id, 'task/created', {
        taskId: built.task.id,
        position: built.task.position,
        type: built.task.type,
        channel: built.task.channel,
        deps: built.task.deps,
        createdBy: input.creator.id,
      })
    }
    return created
  }

  /**
   * 取消一条任务。
   *
   * @param jobId 作业 id
   * @param taskId 任务 id
   * @returns 更新后的任务
   */
  async cancelTask(jobId: string, taskId: string): Promise<TaskRecord> {
    return await this.store.runExclusive(jobId, async () => {
      const job = this.requireRunningJob(jobId, true)
      const task = this.requireTask(jobId, taskId)
      if (task.status === 'completed' || task.status === 'cancelled') {
        throw new WorkflowError('invalid-status', `task ${taskId} is already ${task.status}`)
      }
      assertTaskTransition(taskId, task.status, 'cancelled')
      const now = nowIso()
      this.cancelActive(taskId, 'task was cancelled')
      const updated = await this.store.updateTask(taskId, (current) => ({
        ...current,
        status: 'cancelled',
        // 人主动取消：错误置空，重启时据此与「因作业终止被取消」的任务区分。
        error: null,
        finishedAt: now,
        updatedAt: now,
      }))
      await this.closeRunningAttempts(taskId, 'cancelled', 'task was cancelled')
      this.dropSessionTask(taskId)
      await this.appendEvent(jobId, 'task/cancelled', { taskId })
      await this.recomputeLocked(job.id)
      return updated
    })
  }

  /**
   * 重试一条技术失败的任务：新增一次执行记录。
   *
   * @param jobId 作业 id
   * @param taskId 任务 id
   * @returns 更新后的任务
   */
  async retryTask(jobId: string, taskId: string): Promise<TaskRecord> {
    return await this.store.runExclusive(jobId, async () => {
      const job = this.requireRunningJob(jobId)
      const task = this.requireTask(jobId, taskId)
      if (task.status !== 'failed') {
        throw new WorkflowError(
          'not-failed',
          `task ${taskId} is ${task.status}; only failed tasks can be retried`,
        )
      }
      assertTaskTransition(taskId, 'failed', 'ready')
      const updated = await this.store.updateTask(taskId, (current) => ({
        ...current,
        status: 'ready',
        error: null,
        claimant: null,
        finishedAt: null,
        updatedAt: nowIso(),
      }))
      await this.appendEvent(jobId, 'task/retried', { taskId })
      await this.recomputeLocked(job.id)
      return updated
    })
  }

  /**
   * 取消作业：取消全部非终态任务。
   *
   * @param jobId 作业 id
   * @returns 更新后的作业
   */
  async cancelJob(jobId: string): Promise<JobRecord> {
    return await this.store.runExclusive(jobId, async () => {
      const job = this.store.getJob(jobId)
      if (job === undefined) throw new WorkflowError('not-found', `job not found: ${jobId}`)
      if (isTerminalJobStatus(job.status)) return job
      assertJobTransition(jobId, job.status, 'cancelled')
      const now = nowIso()
      for (const task of this.store.listTasks(jobId)) {
        if (!isOpenTaskStatus(task.status)) continue
        this.cancelActive(task.id, 'job was cancelled')
        if (task.claimant?.kind === 'assistant') this.busyAssistants.delete(task.claimant.name)
        await this.store.updateTask(task.id, (current) => ({
          ...current,
          status: 'cancelled',
          // 人主动取消整个作业：同样把错误置空。
          error: null,
          finishedAt: now,
          updatedAt: now,
        }))
        await this.closeRunningAttempts(task.id, 'cancelled', 'job was cancelled')
        this.dropSessionTask(task.id)
      }
      const updated = await this.store.updateJob(jobId, (current) => ({
        ...current,
        status: 'cancelled',
        error: null,
        finishedAt: now,
        updatedAt: now,
      }))
      await this.appendEvent(jobId, 'job/cancelled', {})
      return updated
    })
  }

  /**
   * 页面：重试结束任务投递。
   *
   * @param jobId 作业 id
   * @returns 更新后的作业
   */
  async retryDelivery(jobId: string): Promise<JobRecord> {
    return await this.store.runExclusive(jobId, async () => {
      const job = this.requireRunningJob(jobId)
      const tasks = this.store.listTasks(jobId)
      const endTasks = tasks.filter((task) => task.position === 'end' && task.status === 'ready')
      if (endTasks.length === 0) {
        throw new WorkflowError(
          'no-pending-delivery',
          'this job has no end task waiting for delivery',
        )
      }
      for (const task of endTasks) this.deliveryBlocked.delete(task.id)
      await this.appendEvent(jobId, 'delivery/retry', { taskIds: endTasks.map((task) => task.id) })
      await this.recomputeLocked(job.id)
      return this.store.getJob(job.id) ?? job
    })
  }

  /**
   * 归档一个作业引用过的全部会话。
   *
   * 只归档已结束的作业：运行中的作业归档会掐断正在执行的会话。会话收集自
   * 作业的全部执行记录并按出现顺序去重；结果分三类：
   *
   * - `archived`：归档成功；
   * - `skipped`：宿主已经不认识这个会话（`WorkspaceUnknownSessionError`），
   *   视为已经不存在，不算失败；
   * - `failed`：其它错误，逐条记录原因，不中断其余会话的归档。
   *
   * 作业没有引用任何会话时返回空数组，不要求宿主提供归档服务。
   *
   * @param jobId 作业 id
   * @returns 归档结果
   * @throws 作业不存在（`not-found`）、仍在运行（`job-not-archivable`）或宿主
   *   没有工作区服务（`archive-unavailable`）时抛出 `WorkflowError`
   */
  async archiveJob(jobId: string): Promise<JobArchiveOutcome> {
    const job = this.store.getJob(jobId)
    if (job === undefined) throw new WorkflowError('not-found', `job not found: ${jobId}`)
    if (job.status === 'running') {
      throw new WorkflowError(
        'job-not-archivable',
        `job ${jobId} is still running; cancel or finish it before archiving its sessions`,
      )
    }
    const sessions: string[] = []
    const seen = new Set<string>()
    for (const attempt of this.store.listJobAttempts(jobId)) {
      const sessionId = attempt.sessionId
      if (sessionId === null || sessionId === '') continue
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      sessions.push(sessionId)
    }
    if (sessions.length === 0) return { archived: [], skipped: [], failed: [] }
    const archive = this.resolveSessionArchiver()
    if (archive === null) {
      throw new WorkflowError(
        'archive-unavailable',
        'the host workspace registry is unavailable in this composition; update DeepSeek Harness or archive the sessions manually',
      )
    }
    const archived: string[] = []
    const skipped: string[] = []
    const failed: { sessionId: string; message: string }[] = []
    for (const sessionId of sessions) {
      try {
        await archive(sessionId)
        archived.push(sessionId)
      } catch (error) {
        if (isUnknownSessionError(error)) {
          skipped.push(sessionId)
          continue
        }
        failed.push({ sessionId, message: describeError(error) })
      }
    }
    return { archived, skipped, failed }
  }

  /**
   * 取归档会话的实现：优先构造参数覆盖，否则读宿主工作区注册表。
   *
   * 注册表不在 `inject` 里，必须用 `ctx.get()` 并兜住 isolate 等情况下抛出的
   * 异常；取不到时返回 null。
   */
  private resolveSessionArchiver(): ((sessionId: string) => Promise<void>) | null {
    if (this.archiveSessionsOf !== undefined) return this.archiveSessionsOf
    let registry: SessionArchiveRegistryLike | undefined
    try {
      registry = this.ctx?.get?.('workspaceRegistry') as SessionArchiveRegistryLike | undefined
    } catch {
      registry = undefined
    }
    if (registry === undefined || registry === null) return null
    if (typeof registry.archiveSession !== 'function') return null
    const archiveSession = registry.archiveSession.bind(registry)
    return async (sessionId: string) => {
      await archiveSession(sessionId, { stopActivity: true })
    }
  }

  // ---------------------------------------------------------------------
  // 失败作业重启（ADR 0023）
  // ---------------------------------------------------------------------

  /**
   * 重启一个失败作业。
   *
   * - `failed`：同一作业就地恢复——失败任务回 `ready`，因作业终止被取消的任务
   *   回 `pending`，被阻塞的任务等依赖恢复后回 `pending`；人主动取消的任务与
   *   已完成的任务不动；作业回 `running`，预算从重启时刻重新计时。
   * - `scratch`：按原作业输入、用工作流当前启用版本新建一个作业；原作业留在
   *   `failed` 作为现场，新作业记录来源作业 id 与人的发起人。
   *
   * 只有 `failed` 作业能重启；其它状态抛稳定错误码 `job-not-failed`。
   *
   * @param jobId 原作业 id
   * @param mode 重启方式
   * @returns 继续运行的作业与被重启的原作业
   */
  async restartJob(jobId: string, mode: JobRestartMode): Promise<JobRestartOutcome> {
    const job = this.store.getJob(jobId)
    if (job === undefined) throw new WorkflowError('not-found', `job not found: ${jobId}`)
    if (job.status !== 'failed') {
      throw new WorkflowError(
        'job-not-failed',
        `job ${jobId} is ${job.status}; only failed jobs can be restarted`,
      )
    }
    if (
      this.store
        .listTasks(jobId)
        .some((task) => task.position === 'start' && task.status === 'failed')
    ) {
      throw new WorkflowError(
        'start-task-failed',
        `job ${jobId} failed on its start task; the input cannot be retried — start a new job with corrected input instead`,
      )
    }
    if (mode === 'scratch') return await this.restartJobFromScratch(job)
    return await this.restartJobInPlace(job)
  }

  /** 从失败位置恢复：同一个作业回到 running。 */
  private async restartJobInPlace(source: JobRecord): Promise<JobRestartOutcome> {
    return await this.store.runExclusive(source.id, async () => {
      const job = this.store.getJob(source.id)
      if (job === undefined) throw new WorkflowError('not-found', `job not found: ${source.id}`)
      if (job.status !== 'failed') {
        throw new WorkflowError(
          'job-not-failed',
          `job ${job.id} is ${job.status}; only failed jobs can be restarted`,
        )
      }
      const tasks = this.store.listTasks(job.id)
      if (!tasks.some((task) => task.status === 'failed')) {
        throw new WorkflowError(
          'no-failed-tasks',
          `job ${job.id} has no failed task to resume; start a new job from scratch instead`,
        )
      }
      const now = nowIso()
      // 交付失败留下的阻塞标记属于上一次运行：重启后重新尝试投递。
      for (const task of tasks) this.deliveryBlocked.delete(task.id)
      let ready = 0
      let queued = 0
      for (const task of tasks) {
        if (task.status === 'failed') {
          assertTaskTransition(task.id, 'failed', 'ready')
          await this.store.updateTask(task.id, (current) => ({
            ...current,
            status: 'ready',
            error: null,
            claimant: null,
            finishedAt: null,
            updatedAt: now,
          }))
          await this.appendEvent(job.id, 'task/restarted', {
            taskId: task.id,
            from: 'failed',
            to: 'ready',
          })
          ready += 1
          continue
        }
        // 因作业终止被取消的任务：failJobLocked 把终止原因写进 error；人主动
        // 取消的 error 为 null，重启时不复活。
        if (task.status === 'cancelled' && task.error !== null) {
          assertTaskTransition(task.id, 'cancelled', 'pending')
          await this.store.updateTask(task.id, (current) => ({
            ...current,
            status: 'pending',
            error: null,
            claimant: null,
            finishedAt: null,
            updatedAt: now,
          }))
          await this.appendEvent(job.id, 'task/restarted', {
            taskId: task.id,
            from: 'cancelled',
            to: 'pending',
          })
          queued += 1
        }
      }
      // blocked：依赖里不再有 failed / blocked / 人主动取消的 cancelled 时回
      // pending；依赖图可以成链，按迭代推进到不动点。
      let unblocked = 0
      let changed = true
      while (changed) {
        changed = false
        const byId = new Map(this.store.listTasks(job.id).map((task) => [task.id, task]))
        for (const task of byId.values()) {
          if (task.status !== 'blocked') continue
          const stillBlocked = task.deps.some((dependencyId) => {
            const dependency = byId.get(dependencyId)
            if (dependency === undefined) return false
            if (dependency.status === 'failed' || dependency.status === 'blocked') return true
            // 人主动取消的任务不复活，依赖它的任务继续 blocked。
            return dependency.status === 'cancelled' && dependency.error === null
          })
          if (stillBlocked) continue
          assertTaskTransition(task.id, 'blocked', 'pending')
          await this.store.updateTask(task.id, (current) => ({
            ...current,
            status: 'pending',
            error: null,
            claimant: null,
            finishedAt: null,
            updatedAt: now,
          }))
          await this.appendEvent(job.id, 'task/restarted', {
            taskId: task.id,
            from: 'blocked',
            to: 'pending',
          })
          unblocked += 1
          changed = true
          break
        }
      }
      assertJobTransition(job.id, job.status, 'running')
      const updated = await this.store.updateJob(job.id, (current) => ({
        ...current,
        status: 'running',
        error: null,
        finishedAt: null,
        restartCount: (current.restartCount ?? 0) + 1,
        budgetStartedAt: now,
        updatedAt: now,
      }))
      await this.appendEvent(job.id, 'job/restarted', {
        mode: 'failed',
        restartCount: updated.restartCount ?? 1,
        readyTasks: ready,
        queuedTasks: queued,
        unblockedTasks: unblocked,
      })
      // 重新调度：失败任务重新派给原主体（新的执行记录），终止时被取消的
      // 任务按依赖重新排队；已完成任务与其执行记录保持原样。
      await this.recomputeLocked(job.id)
      return { mode: 'failed', job: this.store.getJob(job.id) ?? updated, source: job }
    })
  }

  /** 从头开始：按原作业输入、用当前启用版本新建一个作业，原作业留在 failed。 */
  private async restartJobFromScratch(source: JobRecord): Promise<JobRestartOutcome> {
    // 与页面启动作业同一套语义：工作流必须存在、未停用、且是当前定义格式。
    const { workflow, definition } = this.requireStartableWorkflow(source.workflowId)
    const workers = await this.refreshWorkers(true)
    this.assertDefinitionAvailable(definition, workers, workflow.name)
    // 交回方式沿用原作业；交给助理的用标识符重新校验，交回发起人的改为新发起人。
    const delivery = this.resolveDelivery(definition, source.delivery, { kind: 'human' }, workers)
    const job = await this.startJob({
      workflow,
      definition,
      workers,
      starter: { kind: 'human' },
      content: source.input,
      title: source.title,
      delivery,
      restartedFrom: source.id,
    })
    await this.store.runExclusive(source.id, async () => {
      await this.appendEvent(source.id, 'job/restarted', {
        mode: 'scratch',
        newJobId: job.id,
        newJobSeq: job.seq,
      })
    })
    return { mode: 'scratch', job, source: this.store.getJob(source.id) ?? source }
  }

  // ---------------------------------------------------------------------
  // 恢复
  // ---------------------------------------------------------------------

  /** 重启恢复：重建调度、续接 running 任务、补算 clock、重试交付。 */
  private async recover(): Promise<void> {
    // 更早版本定义的作业不参与恢复；v7 快照继续恢复与推进。
    const jobs = this.store
      .allJobs()
      .filter(
        (job) =>
          job.status === 'running' && isSupportedJobDefinitionVersion(job.definition.version),
      )
    for (const job of jobs) {
      try {
        await this.store.runExclusive(job.id, async () => {
          await this.recoverJobLocked(job.id)
        })
      } catch (error) {
        this.logger?.warn?.(`workflow: could not recover job ${job.id}: ${describeError(error)}`)
      }
    }
  }

  /** 恢复一个作业：running 任务续接 / 失败，然后重新调度。 */
  private async recoverJobLocked(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId)
    if (job === undefined || job.status !== 'running') return
    for (const task of this.store.listTasks(jobId)) {
      // 代办失败会立刻让作业失败并取消其余任务：后续的旧快照任务不再恢复。
      const currentJob = this.store.getJob(jobId)
      if (currentJob === undefined || currentJob.status !== 'running') break
      if (task.status !== 'running') continue
      const assistant = task.claimant?.kind === 'assistant' ? task.claimant.name : null
      const attempt = this.store.listAttempts(task.id).find((entry) => entry.status === 'running')
      if (attempt !== undefined) {
        await this.store.updateAttempt(attempt.id, (current) => ({
          ...current,
          status: 'failed',
          error: 'host restarted while this attempt was running',
          finishedAt: nowIso(),
        }))
      }
      if (task.position === 'end') {
        // 结束任务不占用 running：正常不会走到这里。
        continue
      }
      const executor = task.assignee
      if (executor.kind === 'worker' && executor.driver === 'robot') {
        if (attempt !== undefined)
          void this.launchProgram(jobId, task.id, attempt.id, executor.program ?? '')
        continue
      }
      if (attempt === undefined) {
        if (assistant === null) {
          await this.failTaskLocked(
            jobId,
            task.id,
            'host restarted and the execution attempt was lost',
          )
        } else {
          this.busyAssistants.delete(assistant)
          await this.failAssistantLocked(
            jobId,
            task,
            assistant,
            'host restarted and the execution attempt was lost',
          )
        }
        continue
      }
      const sessionId = attempt.sessionId
      if (sessionId === null || (executor.kind !== 'worker' && assistant === null)) {
        if (assistant === null) {
          await this.failTaskLocked(
            jobId,
            task.id,
            'host restarted and the execution session was lost',
          )
        } else {
          this.busyAssistants.delete(assistant)
          await this.failAssistantLocked(
            jobId,
            task,
            assistant,
            'host restarted and the execution session was lost',
          )
        }
        continue
      }
      const executorId = storedExecutorRef(executor) ?? ''
      const resumed = await this.resumeAgentAttempt(
        jobId,
        task,
        attempt,
        assistant ?? executorId,
        sessionId,
      )
      if (!resumed) {
        if (assistant === null) {
          await this.failTaskLocked(
            jobId,
            task.id,
            'host restarted and the execution session could not be resumed',
          )
        } else {
          this.busyAssistants.delete(assistant)
          await this.failAssistantLocked(
            jobId,
            task,
            assistant,
            'host restarted and the assistant session could not be resumed',
          )
        }
      }
    }
    const tasks = this.store.listTasks(jobId)
    const startTask = tasks.find((task) => task.position === 'start')
    if (
      startTask !== undefined &&
      startTask.status === 'completed' &&
      tasks.length === 1 &&
      job.definition.start.next.length > 0
    ) {
      try {
        await this.spawnInitialTasksLocked(job, startTask)
      } catch (error) {
        this.logger?.warn?.(
          `workflow: could not rebuild initial tasks for job ${jobId}: ${describeError(error)}`,
        )
      }
    }
    await this.recomputeLocked(jobId)
  }

  /** 续接一个 agent / 助理任务会话。 */
  private async resumeAgentAttempt(
    jobId: string,
    task: TaskRecord,
    attempt: AttemptRecord,
    worker: string,
    sessionId: string,
  ): Promise<boolean> {
    const workers = this.workersOf()
    if (workers === null || typeof workers.openSession !== 'function') return false
    // 先绑定会话 → 任务，再 resume：host 的 `agent/created` 监听在这里按会话注册
    // 带本任务说明的执行工具，第一轮组装工具清单时必须已经查得到任务。
    this.sessionTasks.set(sessionId, { jobId, taskId: task.id })
    let handle: WorkerHandleLike
    try {
      handle = (await workers.openSession({ worker, sessionId })) as WorkerHandleLike
    } catch (error) {
      this.unbindSessionTask(sessionId, task.id)
      this.logger?.warn?.(
        `workflow: could not resume session ${sessionId}: ${describeError(error)}`,
      )
      return false
    }
    const startSeq = handleStartSeq(handle) ?? attempt.startSeq ?? 0
    await this.store.updateAttempt(attempt.id, (current) => ({
      ...current,
      status: 'running',
      error: null,
      finishedAt: null,
      startSeq,
    }))
    this.trackExecution({
      jobId,
      taskId: task.id,
      attemptId: attempt.id,
      kind: task.claimant?.kind === 'assistant' ? 'assistant' : 'agent',
      sessionId,
      handle,
      startSeq,
      worker,
    })
    return true
  }

  // ---------------------------------------------------------------------
  // 调度与结算（调用方必须已持有 per-job 队列）
  // ---------------------------------------------------------------------

  /** 重算就绪、调度可执行任务、检查预算与结算。 */
  private async recomputeLocked(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId)
    if (job === undefined || job.status !== 'running') return

    // 1. 预算：最长时长
    if (this.overDurationBudget(job)) {
      await this.failJobForBudget(job)
      return
    }

    // 2. 传播 blocked、提升 ready
    const tasks = this.store.listTasks(jobId)
    const byId = new Map(tasks.map((task) => [task.id, task]))
    const now = nowIso()
    for (const task of tasks) {
      if (task.status !== 'pending') continue
      let blocked = false
      let allCompleted = true
      for (const dependency of task.deps) {
        const dep = byId.get(dependency)
        if (dep === undefined) continue
        if (dep.status === 'blocked' || dep.status === 'cancelled') blocked = true
        if (dep.status !== 'completed') allCompleted = false
      }
      if (blocked) {
        if (!canTransitionTask(task.status, 'blocked')) continue
        await this.store.updateTask(task.id, (current) => ({
          ...current,
          status: 'blocked',
          finishedAt: now,
          updatedAt: now,
        }))
        await this.appendEvent(jobId, 'task/blocked', { taskId: task.id })
        continue
      }
      if (!allCompleted) continue
      await this.store.updateTask(task.id, (current) => ({
        ...current,
        status: 'ready',
        updatedAt: now,
      }))
      await this.appendEvent(jobId, 'task/ready', { taskId: task.id })
    }

    // 3. 调度
    const launches = await this.scheduleReadyLocked(jobId)

    // 4. 结算
    await this.settleLocked(jobId)

    // 5. 在队列外真正启动执行
    for (const launch of launches) this.launch(launch)
  }

  /** 生成可执行任务：结束任务投递、启动任务、agent / robot / 助理任务。 */
  private async scheduleReadyLocked(jobId: string): Promise<Launch[]> {
    const job = this.store.getJob(jobId)
    if (job === undefined || job.status !== 'running') return []
    const tasks = this.store.listTasks(jobId)
    const ready = tasks.filter((task) => task.status === 'ready')
    if (ready.length === 0) return []
    // 调度前现取执行者登记表：执行者标识符查不到时任务直接失败并写明原因，
    // 而不是等到开会话时才报一个笼统的「unknown worker」。
    const workers = await this.refreshWorkers()
    const launches: Launch[] = []
    // 并发度按任务类型计数（ADR 0031）：岗位只是定义的书写载体，不再当互斥资源。
    // 人任务不占引擎额度；结束任务天然只有一条。
    const runningByType = new Map<string, number>()
    for (const task of tasks) {
      if (task.status === 'running') {
        runningByType.set(task.type, (runningByType.get(task.type) ?? 0) + 1)
      }
    }
    const concurrencyOf = (task: TaskRecord): number =>
      task.type === 'end' ? 1 : (findTaskType(job.definition, task.type)?.concurrency ?? 1)
    const hasCapacity = (task: TaskRecord): boolean =>
      (runningByType.get(task.type) ?? 0) < concurrencyOf(task)
    const takeCapacity = (task: TaskRecord): void => {
      runningByType.set(task.type, (runningByType.get(task.type) ?? 0) + 1)
    }
    const sorted = [...ready].sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.id.localeCompare(right.id)
        : left.createdAt.localeCompare(right.createdAt),
    )
    for (const task of sorted) {
      if (task.position === 'end') {
        // 人发起：结束任务就是看板上的一条待办，等人点「已收到」。
        if (task.assignee.kind === 'human') continue
        // 会话发起：把最终报告投进那个会话，等它确认。
        if (task.assignee.kind === 'session') {
          if (this.deliveryBlocked.has(task.id)) continue
          const launch = await this.claimForDelivery(job, task)
          if (launch !== null) launches.push(launch)
          continue
        }
        // 交给助理：按普通智能体任务派发，由它代收。
        if (!hasCapacity(task)) continue
        const missing = this.missingWorkerOf(task, workers)
        if (missing !== null) {
          await this.failMissingWorkerTask(job, task, missing)
          continue
        }
        const launch = await this.claimAgentTask(job, task, tasks)
        if (launch !== null) {
          takeCapacity(task)
          launches.push(launch)
        }
        continue
      }
      const executor = task.assignee
      if (executor.kind === 'human') {
        const assistantName = this.assistantFor(job.definition, task.type)
        if (assistantName === null) continue
        // 助理已不存在时不再自动派发：任务留在「待认领」，由人兜底完成；
        // 作业页按派生不可用标注，重新绑定助理后恢复自动承办。
        if (!workers.has(assistantName)) continue
        if (this.busyAssistants.has(assistantName)) continue
        const launch = await this.claimAssistantTask(job, task, assistantName)
        if (launch !== null) {
          this.busyAssistants.add(assistantName)
          launches.push(launch)
        }
        continue
      }
      if (executor.kind !== 'worker') continue
      if (executor.driver === 'robot') {
        if (!hasCapacity(task)) continue
        const programId = executor.program ?? ''
        const launch = await this.claimProgramTask(job, task, programId)
        if (launch !== null) {
          takeCapacity(task)
          launches.push(launch)
        }
        continue
      }
      const missing = this.missingWorkerOf(task, workers)
      if (missing !== null) {
        await this.failMissingWorkerTask(job, task, missing)
        continue
      }
      if (!hasCapacity(task)) continue
      const launch = await this.claimAgentTask(job, task, tasks)
      if (launch !== null) {
        takeCapacity(task)
        launches.push(launch)
      }
    }
    return launches
  }

  /**
   * 任务主体是否已不在登记表里：机器人不走登记表（由 `program` 驱动），
   * 只检查智能体执行者。返回缺失的标识符，没有缺失时返回 null。
   *
   */
  private missingWorkerOf(
    task: TaskRecord,
    workers: ReadonlyMap<string, WorkerInfo>,
  ): string | null {
    if (task.assignee.kind !== 'worker') return null
    if (task.assignee.driver !== 'agent') return null
    const id = storedExecutorRef(task.assignee) ?? ''
    if (id === '') return ''
    return workers.has(id) ? null : id
  }

  /**
   * 缺失执行者的任务派发失败：写明是哪条任务、哪个岗位、缺哪个标识符；
   * 任务进入可重试的失败状态，其它分支照常推进。
   *
   */
  private async failMissingWorkerTask(
    job: JobRecord,
    task: TaskRecord,
    identifier: string,
  ): Promise<void> {
    const position = positionLabel(job.definition, task.position)
    const type = taskTypeLabel(job.definition, task.type)
    const id = identifier === '' ? '(unknown)' : identifier
    // ready 任务不能直接进 failed（状态机只允许 pending/ready -> … -> running
    // -> failed）；派发失败也是一次尝试：先认领、记一条执行记录，再判失败。
    if (task.status === 'ready') {
      const attempt = await this.createAttempt({ jobId: job.id, taskId: task.id, promptFile: null })
      await this.claimTaskRecord(
        job,
        task,
        { kind: 'worker', name: id, sessionId: null },
        attempt.id,
      )
    }
    await this.failTaskLocked(
      job.id,
      task.id,
      `task "${task.id}" (position "${position}" / ${task.position}, type "${type}" / ${task.type}) cannot be dispatched: worker identifier "${id}" is not registered in the Buka Workers registry; rebind the workflow to an existing worker and retry the task`,
    )
  }

  /** 取人任务类型点名的助理。 */
  private assistantFor(definition: WorkflowDefinition, typeId: string): string | null {
    for (const position of definition.positions) {
      for (const taskType of position.taskTypes) {
        if (taskType.id === typeId) {
          return typeof taskType.assistant === 'string' && taskType.assistant !== ''
            ? taskType.assistant
            : null
        }
      }
    }
    return null
  }

  /** 为一次执行准备 attempt 记录。 */
  private async createAttempt(input: {
    readonly jobId: string
    readonly taskId: string
    readonly promptFile: string | null
  }): Promise<AttemptRecord> {
    const attempt: AttemptRecord = {
      id: newAttemptId(),
      jobId: input.jobId,
      taskId: input.taskId,
      sessionId: null,
      startSeq: null,
      status: 'running',
      stopReason: null,
      error: null,
      promptFile: input.promptFile,
      startedAt: nowIso(),
      finishedAt: null,
    }
    await this.store.insertAttempt(attempt)
    return attempt
  }

  /** 认领任务为 running（写 attempt id 与认领者）。 */
  private async claimTaskRecord(
    job: JobRecord,
    task: TaskRecord,
    claimant: Claimant,
    attemptId: string,
  ): Promise<TaskRecord> {
    assertTaskTransition(task.id, task.status, 'running')
    const now = nowIso()
    const updated = await this.store.updateTask(task.id, (current) => ({
      ...current,
      status: 'running',
      claimant,
      attemptIds: [...current.attemptIds, attemptId],
      startedAt: current.startedAt ?? now,
      updatedAt: now,
    }))
    await this.appendEvent(job.id, 'task/claimed', {
      taskId: task.id,
      claimant: claimant.kind,
      name: claimant.name,
    })
    return updated
  }

  /** 认领 agent 任务并写 prompt。 */
  private async claimAgentTask(
    job: JobRecord,
    task: TaskRecord,
    _tasks: readonly TaskRecord[],
  ): Promise<Launch | null> {
    if (task.assignee.kind !== 'worker') return null
    const taskType =
      task.position === 'end'
        ? resolveTargetTaskType(job.definition, 'end', '')
        : this.taskTypeOf(job.definition, task.type)
    if (taskType === undefined) {
      await this.failTaskLocked(
        job.id,
        task.id,
        `task type "${task.type}" is not declared in the workflow`,
      )
      return null
    }
    const planMode = taskType.plan === true
    const agentPreset =
      typeof taskType.agentPreset === 'string' && taskType.agentPreset !== ''
        ? taskType.agentPreset
        : null
    // `create` 只在宿主真的有工作树能力时生效；能力缺失时降级为 `guard`。
    // `guard` 是显式选择，不依赖插件；`none` / 省略不注入任何工作树提示词。
    const worktree =
      taskType.worktree === 'create'
        ? this.worktreeAvailable()
          ? 'create'
          : 'guard'
        : taskType.worktree === 'guard'
          ? 'guard'
          : undefined
    const attempt = await this.createAttempt({ jobId: job.id, taskId: task.id, promptFile: null })
    await this.claimTaskRecord(
      job,
      task,
      { kind: 'worker', name: storedExecutorRef(task.assignee) ?? '', sessionId: null },
      attempt.id,
    )
    let sections: ReturnType<typeof buildExecutionPromptSections>
    try {
      sections = buildExecutionPromptSections({
        task,
        taskType,
        ...(worktree === undefined ? {} : { worktree }),
        definitionVersion: job.definition.version,
      })
    } catch (error) {
      // 模板路径在保存时校验过；这里兜住存量数据或手改内容，按任务失败并写清路径。
      // 先认领再渲染：状态机只允许 running → failed。
      await this.failTaskLocked(
        job.id,
        task.id,
        `could not render the task type definition: ${describeError(error)}`,
      )
      return null
    }
    const prompt = sections.prompt
    const promptFile = await this.store
      .writeText(job.id, 'prompts', attempt.id, prompt)
      .catch(() => null)
    if (promptFile !== null) {
      await this.store.updateAttempt(attempt.id, (current) => ({ ...current, promptFile }))
    }
    return {
      kind: 'agent',
      jobId: job.id,
      taskId: task.id,
      attemptId: attempt.id,
      worker: storedExecutorRef(task.assignee) ?? '',
      title: taskSessionTitle(job, task, taskType),
      prompt,
      // v9 起定义（或整份任务内容）作为用户消息投递，plan 模式也只是会话模式。
      // v8 及更早的 plan 快照沿用旧投递：完整提示词一条 followup，不拆用户消息。
      userPrompt:
        job.definition.version < DEFINITION_TEMPLATE_VERSION && planMode
          ? null
          : sections.userPrompt,
      planMode,
      agentPreset,
    }
  }

  /** 认领助理承办的人任务。 */
  private async claimAssistantTask(
    job: JobRecord,
    task: TaskRecord,
    assistantName: string,
  ): Promise<Launch | null> {
    const taskType = this.taskTypeOf(job.definition, task.type)
    if (taskType === undefined) return null
    const prompt = buildAssistantPrompt({ task, taskType })
    const attempt = await this.createAttempt({ jobId: job.id, taskId: task.id, promptFile: null })
    const promptFile = await this.store
      .writeText(job.id, 'prompts', attempt.id, prompt)
      .catch(() => null)
    if (promptFile !== null) {
      await this.store.updateAttempt(attempt.id, (current) => ({ ...current, promptFile }))
    }
    await this.claimTaskRecord(
      job,
      task,
      { kind: 'assistant', name: assistantName, sessionId: null },
      attempt.id,
    )
    return {
      kind: 'assistant',
      jobId: job.id,
      taskId: task.id,
      attemptId: attempt.id,
      worker: assistantName,
      title: taskSessionTitle(job, task, taskType),
      prompt,
      // 助理任务保持原样：一条完整提示词，不拆用户消息。
      userPrompt: null,
      planMode: false,
      // 任务类型的 agentPreset 不参与助理会话：助理用自己的默认预设。
      agentPreset: null,
    }
  }

  /** 认领 program 任务。 */
  private async claimProgramTask(
    job: JobRecord,
    task: TaskRecord,
    programId: string,
  ): Promise<Launch | null> {
    const attempt = await this.createAttempt({ jobId: job.id, taskId: task.id, promptFile: null })
    await this.claimTaskRecord(
      job,
      task,
      {
        kind: 'worker',
        name: storedExecutorRef(task.assignee) ?? programId,
        sessionId: null,
      },
      attempt.id,
    )
    return { kind: 'program', jobId: job.id, taskId: task.id, attemptId: attempt.id, programId }
  }

  /** 为结束任务准备一次投递：认领任务，投递后等发起人确认。 */
  private async claimForDelivery(job: JobRecord, task: TaskRecord): Promise<Launch | null> {
    if (job.starter.kind !== 'session') return null
    const attempt = await this.createAttempt({ jobId: job.id, taskId: task.id, promptFile: null })
    await this.appendEvent(job.id, 'delivery/attempt', { taskId: task.id, attemptId: attempt.id })
    await this.claimTaskRecord(
      job,
      task,
      { kind: 'worker', name: 'starter', sessionId: job.starter.sessionId },
      attempt.id,
    )
    return {
      kind: 'delivery',
      jobId: job.id,
      taskId: task.id,
      attemptId: attempt.id,
      sessionId: job.starter.sessionId,
    }
  }

  /** 在队列外启动一次执行。 */
  private launch(launch: Launch): void {
    if (this.disposed) return
    switch (launch.kind) {
      case 'agent':
      case 'assistant':
        void this.launchAgent(launch)
        return
      case 'program':
        void this.launchProgram(launch.jobId, launch.taskId, launch.attemptId, launch.programId)
        return
      case 'delivery':
        void this.runDelivery(launch.jobId, launch.taskId, launch.attemptId, launch.sessionId)
    }
  }

  /** 启动一个 agent / 助理会话。 */
  private async launchAgent(
    launch: Extract<Launch, { kind: 'agent' | 'assistant' }>,
  ): Promise<void> {
    const workers = this.workersOf()
    if (workers === null || typeof workers.dispatchSession !== 'function') {
      await this.failOutside(
        launch.jobId,
        launch.taskId,
        'the workers service (ctx.workflowWorkers) with dispatchSession() is unavailable in this composition; update the plugin or check the composition',
      )
      return
    }
    const task = this.store.getTask(launch.taskId)
    if (task === undefined || task.status !== 'running') return
    // 先绑定会话 → 任务，再投递提示词：dispatchSession 返回前就已经在会话里开了
    // 第一轮，首步组装工具清单时按 taskForSession() 计算（workflow_task_complete 等）。
    // 会话 id 由调用方先生成并交给 workers 服务，所以绑定与投递看到的是同一条会话。
    const newSessionId = randomUUID()
    this.sessionTasks.set(newSessionId, { jobId: launch.jobId, taskId: launch.taskId })
    // 优先级：任务类型 > 执行者登记的默认 > 插件选项。任务类型的值随定义快照
    // 钉住；执行者的值在派发时从刚刷新的登记表读（与 model 一致）。
    const workerPreset = this.catalog.get(launch.worker)?.agentPreset
    const agentPreset =
      launch.agentPreset ??
      (typeof workerPreset === 'string' && workerPreset !== ''
        ? workerPreset
        : this.options.workerPreset)
    let handle: WorkerHandleLike
    try {
      handle = (await workers.dispatchSession({
        worker: launch.worker,
        prompt: launch.prompt,
        // 用户消息（渲染后的定义或整份任务内容）；v8 快照没有定义时省略，
        // workers 退化成单条 followup。
        ...(launch.userPrompt === null ? {} : { userPrompt: launch.userPrompt }),
        // 会话标题在认领任务时算好：作业名（标题，没有时工作流名 + 序号）加
        // 任务类型名，侧边栏里能直接认出这条会话属于哪个作业的哪类任务。
        title: launch.title,
        agentPreset,
        approval: 'ask',
        planMode: launch.planMode,
        newSessionId,
      })) as WorkerHandleLike
    } catch (error) {
      this.unbindSessionTask(newSessionId, launch.taskId)
      await this.failOutside(
        launch.jobId,
        launch.taskId,
        `could not start the task session: ${describeError(error)}`,
      )
      return
    }
    const sessionId = handleSessionId(handle)
    const startSeq = handleStartSeq(handle) ?? 0
    await this.store.runExclusive(launch.jobId, async () => {
      const current = this.store.getTask(launch.taskId)
      if (current === undefined || current.status !== 'running') {
        this.unbindSessionTask(newSessionId, launch.taskId)
        if (sessionId !== null) this.unbindSessionTask(sessionId, launch.taskId)
        this.disposeHandle(handle)
        return
      }
      await this.store.updateAttempt(launch.attemptId, (attempt) => ({
        ...attempt,
        sessionId,
        startSeq,
      }))
      if (sessionId !== null) {
        // 宿主允许观察者预先生成会话 id；句柄回报的 id 与它不一致时（旧版服务 /
        // 嵌入方），把绑定挪到真实 id 上，避免留下指向不存在会话的条目。
        if (sessionId !== newSessionId) {
          this.unbindSessionTask(newSessionId, launch.taskId)
          this.sessionTasks.set(sessionId, { jobId: launch.jobId, taskId: launch.taskId })
        }
        await this.store.updateTask(launch.taskId, (record) => ({
          ...record,
          claimant: record.claimant === null ? record.claimant : { ...record.claimant, sessionId },
          updatedAt: nowIso(),
        }))
      } else {
        this.unbindSessionTask(newSessionId, launch.taskId)
      }
    })
    this.trackExecution({
      jobId: launch.jobId,
      taskId: launch.taskId,
      attemptId: launch.attemptId,
      kind: launch.kind,
      sessionId,
      handle,
      startSeq,
      worker: launch.worker,
    })
  }

  /** 注册一个等待中的执行（轮询会话轮次、硬超时）。 */
  private trackExecution(input: {
    readonly jobId: string
    readonly taskId: string
    readonly attemptId: string
    readonly kind: ActiveExecution['kind']
    readonly sessionId: string | null
    readonly handle: WorkerHandleLike
    readonly startSeq: number
    readonly worker: string
  }): void {
    const controller = new AbortController()
    const execution: ActiveExecution = {
      jobId: input.jobId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      kind: input.kind,
      sessionId: input.sessionId,
      handle: input.handle,
      stopPoll: null,
      controller,
      timeout: null,
    }
    const finish = (status: TaskStatus | undefined) => {
      execution.stopPoll?.()
      if (execution.timeout !== null) clearTimeout(execution.timeout)
      this.active.delete(input.taskId)
      if (status === 'completed') this.retireHandle(input.handle)
      else this.disposeHandle(input.handle)
      if (input.sessionId !== null) this.unbindSessionTask(input.sessionId, input.taskId)
    }
    let waiting = false
    execution.stopPoll = poll(this.options.pollIntervalMs, async () => {
      const task = this.store.getTask(input.taskId)
      if (task === undefined || task.status !== 'running') {
        finish(task?.status)
        return true
      }
      const snapshot = readHandleResult(input.handle, input.startSeq)
      if (!snapshot.turnEnded) return false
      // 回合正常结束只说明这一轮把话说完（常见于 agent 提问后等用户回复），
      // 任务仍在 running：保留句柄继续轮询，由 workflow_task_complete、取消或
      // taskTimeoutMs 收口。其它结束原因（error / aborted / max-tokens 等）
      // 仍按失败处理。助理任务规则不变。
      if (input.kind !== 'assistant' && snapshot.stopReason === 'completed') {
        if (!waiting) {
          waiting = true
          this.logger?.info?.(
            `workflow: task ${input.taskId} is waiting for the session to continue after the turn completed`,
          )
        }
        return false
      }
      finish(task.status)
      if (input.kind === 'assistant') {
        await this.failAssistantOutside(input.jobId, input.taskId, snapshot, input.worker)
      } else {
        await this.failOutside(
          input.jobId,
          input.taskId,
          `the task session ended without calling workflow_task_complete (stopReason: ${snapshot.stopReason ?? 'unknown'})`,
        )
      }
      return true
    })
    this.active.set(input.taskId, execution)
    if (this.options.taskTimeoutMs > 0) {
      execution.timeout = setTimeout(() => {
        void this.timeoutOutside(input.jobId, input.taskId, input.worker)
      }, this.options.taskTimeoutMs)
      execution.timeout.unref?.()
    }
  }

  /** 启动 program 任务。 */
  private async launchProgram(
    jobId: string,
    taskId: string,
    attemptId: string,
    programId: string,
  ): Promise<void> {
    const task = this.store.getTask(taskId)
    if (task === undefined || task.status !== 'running') return
    const program = normalizeProgramId(programId)
    const driver = programDriver(program)
    if (driver === undefined) {
      await this.failOutside(jobId, taskId, `unknown robot driver "${program}"`)
      return
    }
    // 旧作业或手改数据可能绕过创建时的校验，执行前再按程序契约检查一次。
    const problems = programContentProblems(program, task.content)
    if (problems.length > 0) {
      await this.failOutside(
        jobId,
        taskId,
        `robot program "${program}" cannot run this task: ${problems.join('; ')}`,
      )
      return
    }
    const job = this.store.getJob(jobId)
    if (job === undefined) return
    const controller = new AbortController()
    this.active.set(taskId, {
      jobId,
      taskId,
      attemptId,
      kind: 'program',
      sessionId: null,
      handle: null,
      stopPoll: null,
      controller,
      timeout: null,
    })
    try {
      const result = await driver.run({ content: task.content, signal: controller.signal })
      await this.store.runExclusive(jobId, async () => {
        this.active.delete(taskId)
        const currentJob = this.store.getJob(jobId)
        const current = this.store.getTask(taskId)
        if (currentJob === undefined || current === undefined || current.status !== 'running')
          return
        // 机器人的静态后继：先渲染、再创建（依赖这张任务），最后完成任务并调度。
        const workers = await this.workers()
        const taskType = this.taskTypeOf(currentJob.definition, current.type)
        const rendered = this.renderDeclaredLocked({
          definition: currentJob.definition,
          from: current.position,
          creations: taskType?.creates ?? [],
          content: current.content,
        })
        await this.insertDeclaredLocked({ job: currentJob, creator: current, rendered, workers })
        await this.completeTaskLocked(currentJob, current, {
          text: result.text,
          attachments: [],
          workspace: undefined,
          createdBy:
            current.claimant === null ? programId : this.workerDisplayName(current.claimant.name),
        })
        await this.recomputeLocked(jobId)
      })
    } catch (error) {
      await this.failOutside(jobId, taskId, `program task failed: ${describeError(error)}`)
    }
  }

  /** 结束任务投递：把最终报告送到发起人会话，等它确认。 */
  private async runDelivery(
    jobId: string,
    taskId: string,
    attemptId: string,
    sessionId: string,
  ): Promise<void> {
    const job = this.store.getJob(jobId)
    const task = this.store.getTask(taskId)
    if (job === undefined || task === undefined || task.status !== 'running') {
      await this.finishAttemptOutside(attemptId, 'cancelled', 'cancelled before delivery')
      return
    }
    // 先写会话 → 任务句柄，再投递：投递会立刻在发起人会话开启新回合，
    // 该回合的工具清单按 taskForSession() 计算（workflow_task_complete 等）。
    // 会话原来绑着别的任务时记下来：投递失败要还回去。
    const displaced = this.sessionTasks.get(sessionId)
    this.sessionTasks.set(sessionId, { jobId, taskId })
    let delivered = true
    let error: string | null = null
    let startSeq: number | null = null
    try {
      startSeq = await this.delivery.deliver(sessionId, buildEndDeliveryText(job, task))
    } catch (caught) {
      delivered = false
      error = describeError(caught)
    }
    try {
      await this.store.runExclusive(jobId, async () => {
        const current = this.store.getTask(taskId)
        if (current === undefined) {
          this.restoreSessionTask(sessionId, taskId, displaced)
          return
        }
        if (!delivered) {
          this.deliveryBlocked.add(taskId)
          this.restoreSessionTask(sessionId, taskId, displaced)
          await this.store.updateAttempt(attemptId, (attempt) => ({
            ...attempt,
            status: 'failed',
            error,
            finishedAt: nowIso(),
          }))
          await this.store.updateTask(taskId, (record) => ({
            ...record,
            status: 'ready',
            claimant: null,
            updatedAt: nowIso(),
          }))
          await this.appendEvent(jobId, 'delivery/failed', { taskId, error })
          return
        }
        await this.store.updateAttempt(attemptId, (attempt) => ({
          ...attempt,
          sessionId,
          ...(startSeq === null ? {} : { startSeq }),
        }))
        await this.appendEvent(jobId, 'delivery/delivered', { taskId })
      })
    } catch (caught) {
      // 记账失败：不要把发起人会话留在「拿着结束任务」的状态，再抛给上层。
      this.restoreSessionTask(sessionId, taskId, displaced)
      throw caught
    }
  }

  /** 解绑会话 → 任务句柄，只在它仍指向这个任务时执行（避免误删更新的绑定）。 */
  private unbindSessionTask(sessionId: string, taskId: string): void {
    if (this.sessionTasks.get(sessionId)?.taskId !== taskId) return
    this.sessionTasks.delete(sessionId)
  }

  /** 结束投递没有落地：解绑当前绑定，并把投递前那条仍在跑的任务还回去。 */
  private restoreSessionTask(
    sessionId: string,
    taskId: string,
    displaced: { jobId: string; taskId: string } | undefined,
  ): void {
    if (displaced !== undefined) {
      const task = this.store.getTask(displaced.taskId)
      if (task !== undefined && task.status === 'running') {
        if (this.sessionTasks.get(sessionId)?.taskId !== taskId) return
        this.sessionTasks.set(sessionId, displaced)
        return
      }
    }
    this.unbindSessionTask(sessionId, taskId)
  }

  /** 尝试结束任务之外的其它任务在超时后失败。 */
  private async timeoutOutside(jobId: string, taskId: string, worker: string): Promise<void> {
    await this.store.runExclusive(jobId, async () => {
      const task = this.store.getTask(taskId)
      if (task === undefined || task.status !== 'running') return
      const execution = this.active.get(taskId)
      execution?.controller.abort()
      if (execution?.handle != null && typeof execution.handle.cancel === 'function') {
        try {
          void execution.handle.cancel('task timed out')
        } catch {
          // 已释放：忽略。
        }
      }
      this.active.delete(taskId)
      if (execution?.stopPoll != null) execution.stopPoll()
      const assistant = task.claimant?.kind === 'assistant' ? task.claimant.name : null
      if (assistant === null) {
        await this.failTaskLocked(
          jobId,
          taskId,
          `task timed out after ${this.options.taskTimeoutMs}ms (worker: ${worker})`,
        )
      } else {
        this.busyAssistants.delete(assistant)
        await this.failAssistantLocked(
          jobId,
          task,
          assistant,
          `the task timed out after ${this.options.taskTimeoutMs}ms`,
        )
      }
      await this.recomputeLocked(jobId)
    })
  }

  // ---------------------------------------------------------------------
  // 状态提交
  // ---------------------------------------------------------------------

  /** 队列外失败：重新进队列提交。 */
  private async failOutside(jobId: string, taskId: string, reason: string): Promise<void> {
    try {
      await this.store.runExclusive(jobId, async () => {
        await this.failTaskLocked(jobId, taskId, reason)
        await this.recomputeLocked(jobId)
      })
    } catch (error) {
      this.logger?.warn?.(`workflow: could not mark task ${taskId} failed: ${describeError(error)}`)
    }
  }

  /** 代办失败（会话结束未提交）：任务与整个作业一起失败。 */
  private async failAssistantOutside(
    jobId: string,
    taskId: string,
    snapshot: TurnSnapshot,
    assistant: string,
  ): Promise<void> {
    try {
      await this.store.runExclusive(jobId, async () => {
        this.busyAssistants.delete(assistant)
        await this.failAssistantLocked(
          jobId,
          this.requireTask(jobId, taskId),
          assistant,
          `assistant session ended without completing the task (stopReason: ${snapshot.stopReason ?? 'unknown'})`,
        )
        await this.recomputeLocked(jobId)
      })
    } catch (error) {
      this.logger?.warn?.(
        `workflow: could not fail the job for assistant task ${taskId}: ${describeError(error)}`,
      )
    }
  }

  /** 代办失败的作业错误：写明是哪条任务、哪个代办者、什么原因。 */
  private assistantFailureReason(
    job: JobRecord,
    task: TaskRecord,
    assistant: string,
    cause: string,
  ): string {
    const position = positionLabel(job.definition, task.position)
    const type = taskTypeLabel(job.definition, task.type)
    const worker =
      assistant === '' ? '(unknown)' : `${this.workerDisplayName(assistant)} (${assistant})`
    return (
      `delegated task "${task.id}" (position "${position}" / ${task.position}, ` +
      `type "${type}" / ${task.type}) failed: assistant ${worker} did not hand back a result: ${cause}`
    )
  }

  /**
   * 代办失败：任务标失败，整个作业进 `failed`，其余非终态任务取消。
   *
   * 被点名的智能体代办代表人的决策；没交出结果说明这个作业的结果不可信，
   * 不再退回「待认领」让人接手（ADR 0022，取代 ADR 0010 第 6 条）。
   */
  private async failAssistantLocked(
    jobId: string,
    task: TaskRecord,
    assistant: string,
    cause: string,
  ): Promise<void> {
    const job = this.store.getJob(jobId)
    if (job === undefined || job.status !== 'running') return
    const reason = this.assistantFailureReason(job, task, assistant, cause)
    await this.failTaskLocked(jobId, task.id, reason)
    await this.failJobLocked(job, reason, 'job/assistant-failed', {
      taskId: task.id,
      assistant,
    })
  }

  /** 标记任务技术失败。 */
  private async failTaskLocked(jobId: string, taskId: string, reason: string): Promise<void> {
    const task = this.store.getTask(taskId)
    if (task === undefined) return
    if (task.status !== 'running' && task.status !== 'ready') return
    const now = nowIso()
    this.dropSessionTask(taskId)
    this.active.delete(taskId)
    if (task.claimant?.kind === 'assistant') this.busyAssistants.delete(task.claimant.name)
    const nextStatus: TaskStatus = 'failed'
    if (canTransitionTask(task.status, nextStatus)) {
      await this.store.updateTask(taskId, (current) => ({
        ...current,
        status: nextStatus,
        error: reason,
        finishedAt: now,
        updatedAt: now,
      }))
    }
    await this.closeRunningAttempts(taskId, 'failed', reason)
    await this.appendEvent(jobId, 'task/failed', { taskId, error: reason })
  }

  /** 关闭任务下所有 running 执行记录。 */
  private async closeRunningAttempts(
    taskId: string,
    status: 'failed' | 'cancelled',
    error: string,
  ): Promise<void> {
    for (const attempt of this.store.listAttempts(taskId)) {
      if (attempt.status !== 'running') continue
      await this.store.updateAttempt(attempt.id, (current) => ({
        ...current,
        status,
        error,
        finishedAt: nowIso(),
      }))
    }
  }

  /** 完成一条任务并写入结果 / 附件。 */
  private async completeTaskLocked(
    job: JobRecord,
    task: TaskRecord,
    input: {
      readonly text: string
      readonly attachments: unknown
      readonly workspace: string | undefined
      readonly createdBy: string
      readonly action?: { readonly id: string; readonly label: string } | undefined
      readonly input?: JsonValue | undefined
    },
  ): Promise<TaskRecord> {
    const jobDirectory = this.store.paths(job.id).root
    const attachmentRecords = await ingestAttachments({
      raw: input.attachments,
      jobId: job.id,
      jobDirectory,
      taskId: task.id,
      position: task.position,
      createdBy: input.createdBy,
      workspace: input.workspace,
      limits: {
        maxBytes: this.options.maxAttachmentBytes,
        maxTotalBytes: this.options.maxTaskAttachmentsBytes,
        maxCount: this.options.maxAttachmentsPerTask,
      },
    })
    for (const attachment of attachmentRecords) await this.store.insertAttachment(attachment)
    const attemptId = task.attemptIds.at(-1) ?? newAttemptId()
    const text = clipUtf8(input.text, this.options.maxResultTextBytes)
    const textFile =
      text.trim() === ''
        ? null
        : await this.store.writeText(job.id, 'results', attemptId, text).catch(() => null)
    const result: TaskResult = {
      text: clipUtf8(text, RESULT_PREVIEW_BYTES),
      textBytes: Buffer.byteLength(text, 'utf8'),
      textFile,
      attachmentIds: attachmentRecords.map((attachment) => attachment.id),
      ...(input.action === undefined ? {} : { action: input.action }),
      ...(input.input === undefined ? {} : { input: input.input }),
    }
    if (task.claimant?.kind === 'assistant') this.busyAssistants.delete(task.claimant.name)
    const now = nowIso()
    if (!canTransitionTask(task.status, 'completed')) {
      throw new WorkflowError(
        'invalid-status',
        `task ${task.id} is ${task.status}, cannot complete`,
      )
    }
    const updated = await this.store.updateTask(task.id, (current) => ({
      ...current,
      status: 'completed',
      result,
      error: null,
      finishedAt: now,
      updatedAt: now,
    }))
    if (this.store.getAttempt(attemptId) !== undefined) {
      await this.store.updateAttempt(attemptId, (current) => ({
        ...current,
        status: current.status === 'running' ? 'completed' : current.status,
        stopReason: current.status === 'running' ? 'completed' : current.stopReason,
        finishedAt: current.finishedAt ?? now,
      }))
    }
    this.active.delete(task.id)
    this.dropSessionTask(task.id)
    await this.appendEvent(job.id, 'task/completed', { taskId: task.id, type: task.type })
    return updated
  }

  /** 启动任务完成后创建初始任务（崩溃恢复时补建）。 */
  private async spawnInitialTasksLocked(job: JobRecord, startTask: TaskRecord): Promise<void> {
    const workers = await this.workers()
    const initial = buildInitialTasks({
      job,
      startTask,
      tasks: this.store.listTasks(job.id),
      workers,
    })
    for (const task of initial) {
      await this.store.insertTask(task)
      await this.appendEvent(job.id, 'task/created', {
        taskId: task.id,
        position: task.position,
        type: task.type,
        channel: task.channel,
        deps: task.deps,
      })
    }
  }

  /** 结算：没有非终态任务时决定作业最终状态。 */
  private async settleLocked(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId)
    if (job === undefined || job.status !== 'running') return
    if (this.overDurationBudget(job)) {
      await this.failJobForBudget(job)
      return
    }
    const tasks = this.store.listTasks(jobId)
    // 失败任务在人工决定重试 / 放弃前保持作业 running（spec §7.8）。
    if (tasks.some((task) => task.status === 'failed')) return
    if (tasks.some((task) => isOpenTaskStatus(task.status))) return
    const hasEndCompleted = tasks.some(
      (task) => task.position === 'end' && task.status === 'completed',
    )
    // 放弃（failed -> cancelled）也是失败分支：人主动取消会把任务的 error 置空，
    // 但执行记录里仍留着失败的那次尝试。
    const hasFailure = tasks.some(
      (task) =>
        task.status === 'blocked' ||
        task.status === 'failed' ||
        (task.status === 'cancelled' &&
          (task.error !== null ||
            this.store.listAttempts(task.id).some((attempt) => attempt.status === 'failed'))),
    )
    const now = nowIso()
    if (hasEndCompleted && !hasFailure) {
      assertJobTransition(jobId, job.status, 'completed')
      await this.store.updateJob(jobId, (current) => ({
        ...current,
        status: 'completed',
        error: null,
        finishedAt: now,
        updatedAt: now,
      }))
      await this.appendEvent(jobId, 'job/completed', {})
      return
    }
    const reason = hasEndCompleted
      ? 'a task failed or was blocked, so the job ended as failed'
      : 'no end task was completed, so the job ended as failed'
    assertJobTransition(jobId, job.status, 'failed')
    await this.store.updateJob(jobId, (current) => ({
      ...current,
      status: 'failed',
      error: reason,
      finishedAt: now,
      updatedAt: now,
    }))
    await this.appendEvent(jobId, 'job/failed', { error: reason })
  }

  /** 是否超过最长时长预算；计时起点缺省按作业创建时间（重启后重置）。 */
  private overDurationBudget(job: JobRecord): boolean {
    const startedAt = job.budgetStartedAt ?? job.createdAt
    const elapsedMs = Date.now() - Date.parse(startedAt)
    return elapsedMs > job.definition.budgets.maxDurationHours * 3600 * 1000
  }

  /** 超预算：取消非终态任务，作业 failed。 */
  private async failJobForBudget(job: JobRecord): Promise<void> {
    const reason = `workflow exceeded its maxDurationHours budget (${job.definition.budgets.maxDurationHours}h)`
    await this.failJobLocked(job, reason, 'job/budget-exceeded')
  }

  /**
   * 失败整个作业：取消所有非终态任务（写清终止原因），作业进 `failed`，
   * 追加作业事件。代办失败与超预算共用这一条路径。
   */
  private async failJobLocked(
    job: JobRecord,
    reason: string,
    event: string,
    data: Record<string, unknown> = {},
  ): Promise<void> {
    const now = nowIso()
    for (const task of this.store.listTasks(job.id)) {
      if (!isOpenTaskStatus(task.status)) continue
      if (task.claimant?.kind === 'assistant') this.busyAssistants.delete(task.claimant.name)
      this.cancelActive(task.id, reason)
      await this.store.updateTask(task.id, (current) => ({
        ...current,
        status: 'cancelled',
        error: reason,
        finishedAt: now,
        updatedAt: now,
      }))
      await this.closeRunningAttempts(task.id, 'cancelled', reason)
      this.dropSessionTask(task.id)
      await this.appendEvent(job.id, 'task/cancelled', { taskId: task.id, error: reason })
    }
    await this.store.updateJob(job.id, (current) => ({
      ...current,
      status: 'failed',
      error: reason,
      finishedAt: now,
      updatedAt: now,
    }))
    await this.appendEvent(job.id, event, { error: reason, ...data })
  }

  // ---------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------

  /** 取一个运行中的作业，否则抛错。 */
  private requireRunningJob(jobId: string, allowTerminal = false): JobRecord {
    const job = this.store.getJob(jobId)
    if (job === undefined) throw new WorkflowError('not-found', `job not found: ${jobId}`)
    if (!allowTerminal && job.status !== 'running') {
      throw new WorkflowError('job-not-running', `job ${jobId} is ${job.status}`)
    }
    return job
  }

  /** 取一条属于该作业的任务。 */
  private requireTask(jobId: string, taskId: string): TaskRecord {
    const task = this.store.getTask(taskId)
    if (task === undefined || task.jobId !== jobId) {
      throw new WorkflowError('not-found', `task not found: ${taskId}`)
    }
    return task
  }

  /** 按 id 取任务类型。 */
  private taskTypeOf(definition: WorkflowDefinition, typeId: string) {
    for (const position of definition.positions) {
      for (const taskType of position.taskTypes) {
        if (taskType.id === typeId) return taskType
      }
    }
    return undefined
  }

  /** 执行者标识符 → 展示名（登记表查不到时退回标识符）。 */
  private workerDisplayName(id: string): string {
    const worker = this.catalog.get(id)
    return worker === undefined ? id : worker.displayName
  }

  /** 任务主体的工作区（执行者目录）。 */
  private workspaceFor(task: TaskRecord): string | undefined {
    if (task.assignee.kind === 'worker') {
      const id = storedExecutorRef(task.assignee)
      return id === null ? undefined : this.catalog.get(id)?.path
    }
    if (task.claimant !== null && task.claimant.kind === 'assistant') {
      return this.catalog.get(task.claimant.name)?.path
    }
    return undefined
  }

  /** 取消一条任务的等待中执行。 */
  private cancelActive(taskId: string, reason: string): void {
    const execution = this.active.get(taskId)
    if (execution === undefined) return
    execution.stopPoll?.()
    if (execution.timeout !== null) clearTimeout(execution.timeout)
    execution.controller.abort()
    try {
      if (execution.handle !== null && typeof execution.handle.cancel === 'function') {
        void execution.handle.cancel(reason)
      }
    } catch {
      // 已释放：忽略。
    }
    this.disposeHandle(execution.handle)
    this.active.delete(taskId)
    if (execution.sessionId !== null) this.unbindSessionTask(execution.sessionId, taskId)
  }

  /** 从 session→task 索引里删掉某条任务。 */
  private dropSessionTask(taskId: string): void {
    for (const [sessionId, reference] of this.sessionTasks) {
      if (reference.taskId === taskId) this.sessionTasks.delete(sessionId)
    }
  }

  /** 关闭 attempt（投递取消等）。 */
  private async finishAttemptOutside(
    attemptId: string,
    status: 'failed' | 'cancelled',
    error: string,
  ): Promise<void> {
    try {
      await this.store.updateAttempt(attemptId, (current) => ({
        ...current,
        status,
        error,
        finishedAt: nowIso(),
      }))
    } catch {
      // 记录已不存在：忽略。
    }
  }

  /** 追加作业事件。 */
  private async appendEvent(
    jobId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await appendJobEvent(this.store, this.logger, jobId, type, data)
  }
}

/**
 * 判断一次任务状态转换是否合法（给内部断言用）。
 *
 * @param from 当前状态
 * @param to 目标状态
 * @returns 合法时为 true
 */
/** 取任务类型展示名（工具输出用）。 */
export function describeTaskType(job: JobRecord, typeId: string): string {
  return taskTypeLabel(job.definition, typeId)
}
