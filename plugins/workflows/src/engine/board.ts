/**
 * 页面 / 工具用的只读投影：任务摘要、任务详情、作业摘要、定义摘要与看板计数。
 *
 * 形状以 ADR 0015 为准；`GET /job` 的 `definition` 带完整
 * positions[].taskTypes，客户端不需要再拉工作流兜底。
 *
 * @module @buka/dsh-plugin-workflows/engine/board
 */

import { clipUtf8 } from '../attachments/index.ts'
import { findChannel, findTaskType } from '../definition/validate.ts'
import { deliveryWorkerRef, executorRef } from '../domain/identity.ts'
import { isOpenTaskStatus, TASK_STATUSES } from '../domain/status.ts'
import type {
  AttachmentRecord,
  AttemptRecord,
  DeliveryRule,
  JobRecord,
  PositionDefinition,
  TaskRecord,
  TaskStatus,
  WorkerAvailability,
  WorkerInfo,
  WorkflowDefinition,
  WorkflowRecord,
} from '../domain/types.ts'
import { positionLabel, taskTypeLabel } from './prompt.ts'

/** 摘要文本上限。 */
const SUMMARY_BYTES = 240

/**
 * 把执行者登记里的展示名 / driver / avatar 补到主体上（只用于展示）。
 *
 * 旧作业快照只有 `name`（当时的标识符）；这里统一投影出 `id`，并优先用登记
 * 表里算好的展示名覆盖 `name`。登记表查不到时保留快照里的值并标记
 * `missing: true`，交给页面显示占位头像与「已删除」。
 */
function executorView(
  executor: PositionDefinition['executor'],
  workers: ReadonlyMap<string, WorkerInfo> | undefined,
): Record<string, unknown> {
  if (executor.kind === 'human') return executor
  const id = executorRef(executor)
  const worker = id === null ? undefined : workers?.get(id)
  if (worker === undefined) {
    return {
      ...executor,
      ...(id === null ? {} : { id }),
      ...(workers === undefined ? {} : { missing: true }),
    }
  }
  return {
    ...executor,
    ...(id === null ? {} : { id }),
    name: worker.displayName,
    driver: worker.driver,
    ...(worker.avatar === undefined ? {} : { avatar: worker.avatar }),
  }
}

/**
 * 交回方式的展示投影：助理用展示名覆盖 `name`，保留 `id` 供页面消歧；
 * 助理已不在登记表里时标 `missing: true`。
 *
 * @param delivery 钉住的交回方式
 * @param workers 执行者登记表
 * @returns 契约形状的交回方式
 */
export function deliveryView(
  delivery: DeliveryRule,
  workers?: ReadonlyMap<string, WorkerInfo>,
): Record<string, unknown> {
  if (delivery.kind !== 'assistant') return delivery
  const id = deliveryWorkerRef(delivery)
  const worker = id === null ? undefined : workers?.get(id)
  if (worker === undefined) {
    return {
      kind: 'assistant',
      ...(id === null ? {} : { id }),
      ...(delivery.name === undefined ? {} : { name: delivery.name }),
      ...(workers === undefined ? {} : { missing: true }),
    }
  }
  return {
    kind: 'assistant',
    ...(id === null ? {} : { id }),
    name: worker.displayName,
  }
}

/** 任务计数。 */
export function countTasks(tasks: readonly TaskRecord[]): Record<TaskStatus, number> {
  const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<
    TaskStatus,
    number
  >
  for (const task of tasks) counts[task.status] += 1
  return counts
}

/**
 * 任务摘要（看板 / 列表用）。
 *
 * @param task 任务
 * @param definition 作业定义
 * @returns 契约形状的任务摘要
 */
export function taskSummary(
  task: TaskRecord,
  definition: WorkflowDefinition,
): Record<string, unknown> {
  return {
    id: task.id,
    position: task.position,
    type: task.type,
    typeLabel: taskTypeLabel(definition, task.type),
    channel: task.channel,
    status: task.status,
    deps: [...task.deps],
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    claimant: task.claimant,
    attemptCount: task.attemptIds.length,
    attachmentCount: task.result?.attachmentIds.length ?? 0,
    resultSummary:
      task.result === null ? null : clipUtf8(task.result.text.trim(), SUMMARY_BYTES) || null,
  }
}

/**
 * 一次执行记录投影。
 *
 * @param attempt 执行记录
 * @returns 契约形状
 */
export function attemptSummary(attempt: AttemptRecord): Record<string, unknown> {
  return {
    id: attempt.id,
    sessionId: attempt.sessionId,
    status: attempt.status,
    stopReason: attempt.stopReason,
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt,
    error: attempt.error,
  }
}

/**
 * 判断一条任务在当前作业状态下允许哪些操作。
 *
 * @param job 作业
 * @param task 任务
 * @returns `cancel | retry | claim | complete` 的子集
 */
export function allowedTaskActions(job: JobRecord, task: TaskRecord): string[] {
  if (job.status !== 'running') return []
  switch (task.status) {
    case 'pending':
      return ['cancel']
    case 'ready':
      // 人任务不需要先认领：提交动作时就地认领（页面上不再提供「认领」这一步）。
      return task.assignee.kind === 'human' ? ['claim', 'complete', 'cancel'] : ['cancel']
    case 'running':
      return task.assignee.kind === 'human' ? ['complete', 'cancel'] : ['cancel']
    case 'failed':
      return ['retry', 'cancel']
    case 'blocked':
      return ['cancel']
    default:
      return []
  }
}

/** 任务详情入参。 */
export interface TaskDetailInput {
  readonly job: JobRecord
  readonly task: TaskRecord
  readonly tasks: readonly TaskRecord[]
  readonly attempts: readonly AttemptRecord[]
  readonly attachments: readonly AttachmentRecord[]
}

/**
 * 任务详情投影。
 *
 * @param input 作业、任务、执行记录与附件
 * @returns 契约形状
 */
export function taskDetail(input: TaskDetailInput): Record<string, unknown> {
  const { job, task } = input
  const definition = job.definition
  const channel = task.channel === null ? undefined : findChannel(definition, task.channel)
  const dependencyTasks = task.deps
    .map((dependencyId) => input.tasks.find((candidate) => candidate.id === dependencyId))
    .filter((candidate): candidate is TaskRecord => candidate !== undefined)
  const attachments = input.attachments.filter((attachment) =>
    task.result?.attachmentIds.includes(attachment.id),
  )
  return {
    id: task.id,
    jobId: task.jobId,
    position: task.position,
    positionLabel: positionLabel(definition, task.position),
    type: task.type,
    typeLabel: taskTypeLabel(definition, task.type),
    channel: task.channel,
    channelLabel: channel?.label ?? '',
    status: task.status,
    content: task.content,
    deps: dependencyTasks.map((dependency) => taskSummary(dependency, definition)),
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    claimant: task.claimant,
    attempts: input.attempts.map(attemptSummary),
    result:
      task.result === null
        ? null
        : {
            text: task.result.text,
            ...(task.result.action === undefined ? {} : { action: task.result.action }),
            ...(task.result.input === undefined ? {} : { input: task.result.input }),
            attachments: attachments.map((attachment) => ({
              id: attachment.id,
              name: attachment.name,
              bytes: attachment.bytes,
              mime: attachment.mime,
              sha256: attachment.sha256,
              description: attachment.description,
              sourceTaskId: attachment.sourceTaskId,
              sourcePositionId: attachment.sourcePositionId,
              createdBy: attachment.createdBy,
              createdAt: attachment.createdAt,
            })),
          },
    allowedActions: allowedTaskActions(job, task),
  }
}

/**
 * 作业摘要（工作流详情里的作业列表）。
 *
 * `activeTasks` 是非终态任务（`pending` / `ready` / `running`）的轻量投影，
 * 让列表页不必为每条作业再拉一次任务详情；顺序与 `listTasks` 一致。每条带
 * 处理人（`assignee`）与承办会话 id（`sessionId`），列表 chip 据此展示「谁在办」
 * 并在会话等用户处理时亮小红点。
 *
 * @param job 作业
 * @param tasks 作业任务
 * @param availability 派生的可用性（缺引用时页面标不可用）
 * @param workers 执行者登记表（解析处理人展示名）
 * @returns 契约形状
 */
export function jobSummary(
  job: JobRecord,
  tasks: readonly TaskRecord[],
  availability?: WorkerAvailability,
  workers?: ReadonlyMap<string, WorkerInfo>,
): Record<string, unknown> {
  return {
    id: job.id,
    seq: job.seq,
    status: job.status,
    ...(job.title === undefined ? {} : { title: job.title }),
    inputSummary: job.inputSummary,
    definitionVersion: job.definition.version,
    delivery: job.delivery,
    taskCounts: countTasks(tasks),
    activeTasks: tasks
      .filter((task) => isOpenTaskStatus(task.status))
      .map((task) => ({
        id: task.id,
        position: task.position,
        type: task.type,
        typeLabel: taskTypeLabel(job.definition, task.type),
        status: task.status,
        createdAt: task.createdAt,
        assignee: activeTaskAssignee(job.definition, task, workers),
        sessionId: task.claimant?.sessionId ?? null,
      })),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(availability === undefined ? {} : { availability }),
  }
}

/** 活动任务的处理人投影：作业列表 chip 只读这几个字段。 */
export interface ActiveTaskAssignee {
  /** worker：执行者；human：本人；assistant：点名的代办助理；engine / starter：内建节点。 */
  readonly kind: 'worker' | 'human' | 'assistant' | 'engine' | 'starter'
  /** 展示名；human / engine / starter 为空串。 */
  readonly name: string
}

/**
 * 执行者标识符 → 展示名。
 *
 * @param id 标识符
 * @param fallback 快照里的旧展示名（登记表查不到时用）
 * @param workers 执行者登记表
 * @returns 展示名；都没有时退回标识符
 */
function workerNameOf(
  id: string,
  fallback: string,
  workers?: ReadonlyMap<string, WorkerInfo>,
): string {
  const display = workers?.get(id)?.displayName
  if (typeof display === 'string' && display !== '') return display
  return fallback !== '' ? fallback : id
}

/**
 * 活动任务的处理人。
 *
 * 优先看点名的代办助理，再看任务创建时钉住的主体（执行者被删除后仍能显示当时的
 * 名字），最后按作业定义里的岗位主体兜底；开始 / 结束任务分别指向引擎与发起人。
 *
 * @param definition 作业钉住的定义
 * @param task 任务
 * @param workers 执行者登记表
 * @returns 处理人投影
 */
function activeTaskAssignee(
  definition: WorkflowDefinition,
  task: TaskRecord,
  workers?: ReadonlyMap<string, WorkerInfo>,
): ActiveTaskAssignee {
  if (task.position === 'start') return { kind: 'engine', name: '' }
  const assistant = findTaskType(definition, task.type)?.assistant
  if (typeof assistant === 'string' && assistant.trim() !== '') {
    const id = assistant.trim()
    return { kind: 'assistant', name: workerNameOf(id, '', workers) }
  }
  const assignee = task.assignee
  if (assignee.kind === 'worker') {
    const id = executorRef(assignee)
    const name = id === null ? '' : workerNameOf(id, assignee.name ?? '', workers)
    if (name !== '') return { kind: 'worker', name }
  } else if (assignee.kind === 'session') {
    return { kind: 'starter', name: '' }
  } else if (assignee.kind === 'human' && task.position !== 'end') {
    return { kind: 'human', name: '' }
  }
  // 主体没有可读名字（执行者已删除 / 旧快照）：按定义里的岗位主体兜底。
  const executor = definition.positions.find((position) => position.id === task.position)?.executor
  if (executor?.kind === 'human') return { kind: 'human', name: '' }
  if (executor?.kind === 'worker') {
    const id = executorRef(executor)
    return { kind: 'worker', name: id === null ? '' : workerNameOf(id, '', workers) }
  }
  return { kind: 'human', name: '' }
}

/**
 * 作业定义摘要：图 + 完整岗位 / 任务类型契约（客户端按钉住版本渲染表单）。
 *
 * @param definition 定义
 * @returns 契约形状
 */
export function jobDefinition(
  definition: WorkflowDefinition,
  workers?: ReadonlyMap<string, WorkerInfo>,
): Record<string, unknown> {
  return {
    version: definition.version,
    name: definition.name,
    ...(definition.description === undefined ? {} : { description: definition.description }),
    positions: definition.positions.map((position) => ({
      id: position.id,
      label: position.label,
      ...(position.note === undefined ? {} : { note: position.note }),
      executor: executorView(position.executor, workers),
      taskTypes: position.taskTypes.map((taskType) => ({
        id: taskType.id,
        label: taskType.label,
        ...(taskType.definition === undefined ? {} : { definition: taskType.definition }),
        ...(taskType.content === undefined ? {} : { content: taskType.content }),
        ...(taskType.actions === undefined ? {} : { actions: taskType.actions }),
        ...(taskType.creates === undefined ? {} : { creates: taskType.creates }),
        ...(taskType.assistant === undefined ? {} : { assistant: taskType.assistant }),
        ...(taskType.plan === undefined ? {} : { plan: taskType.plan }),
        ...(taskType.agentPreset === undefined ? {} : { agentPreset: taskType.agentPreset }),
        ...(taskType.concurrency === undefined ? {} : { concurrency: taskType.concurrency }),
        ...(taskType.worktree === undefined ? {} : { worktree: taskType.worktree }),
      })),
    })),
    channels: definition.channels,
    start: {
      label: '开始',
      ...(definition.start.content === undefined ? {} : { content: definition.start.content }),
    },
    end: {
      label: '结束',
      ...(definition.end.content === undefined ? {} : { content: definition.end.content }),
    },
  }
}

/**
 * 工作流详情里的图（positions / channels / start / end）。
 *
 * @param definition 定义
 * @returns 契约形状
 */
export function workflowGraph(
  definition: WorkflowDefinition,
  workers?: ReadonlyMap<string, WorkerInfo>,
): Record<string, unknown> {
  const summary = jobDefinition(definition, workers)
  return {
    positions: (summary.positions as PositionDefinition[]).map((position) => ({
      id: position.id,
      label: position.label,
      executor: position.executor,
    })),
    channels: definition.channels.map((channel) => ({
      id: channel.id,
      label: channel.label,
      from: channel.from,
      to: channel.to,
      types: channel.types ?? [],
      back: channel.back === true,
    })),
    start: { label: '开始' },
    end: { label: '结束' },
  }
}

/**
 * 工作流列表里的一条。
 *
 * @param workflow 工作流记录
 * @param jobCount 作业数
 * @returns 契约形状
 */
export function workflowSummary(
  workflow: WorkflowRecord,
  jobCount: number,
): Record<string, unknown> {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    version: workflow.latestVersion,
    status: workflow.status,
    jobCount,
    updatedAt: workflow.updatedAt,
  }
}

/**
 * 是否还存在待投递的结束任务（页面「重试交付」的判定条件）。
 *
 * @param tasks 作业任务
 * @returns 有待投递结束任务时为 true
 */
export function canRetryDelivery(tasks: readonly TaskRecord[]): boolean {
  return tasks.some(
    (task) => task.position === 'end' && (task.status === 'ready' || task.status === 'failed'),
  )
}
