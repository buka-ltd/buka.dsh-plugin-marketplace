/**
 * 引擎依赖的宿主服务形状与公共类型。
 *
 * 跨插件只走服务：workers 服务按 `.tmp/workflow-v4-api.md` 最后一节的契约收窄成
 * 结构类型；发起人会话投递用宿主 `sessionController` / `agents` 的「解析 live
 * agent + followup」能力（与官方 schedule 插件同一机制）。
 *
 * @module @buka/dsh-plugin-workflows/engine/types
 */

import type { Context } from '@deepseek-ai/cordis'

import type { JsonValue } from '../domain/types.ts'
import type { JsonSchema } from '../json-schema.ts'
import type { ResolvedOptions } from '../options.ts'
import type { LoggerLike, WorkflowStore } from '../store/index.ts'

/** workers 列表里的一行（本插件只关心主体契约）。 */
export interface WorkerListEntryLike {
  readonly name?: unknown
  readonly driver?: unknown
  readonly program?: unknown
  readonly description?: unknown
  readonly avatar?: unknown
  readonly path?: unknown
}

/** workers 服务句柄（契约见 API 文档）。 */
export interface WorkerHandleLike {
  readonly sessionId?: unknown
  readonly startSeq?: unknown
  readonly resumed?: unknown
  readResult?(options?: { readonly sinceSeq?: number }): unknown
  send?(text: string, options?: unknown): unknown
  cancel?(reason?: string): unknown
  dispose?(): unknown
  /** 等这一轮结束（不含等待用户继续的下一轮）；释放句柄前用来避免打断收尾。 */
  whenIdle?(): unknown
  getPlanMode?(): unknown
  setPlanMode?(active: boolean): unknown
}

/** workers 服务里本插件用到的部分。 */
export interface WorkersServiceLike {
  list?(): unknown
  avatarMap?(): unknown
  dispatchSession?(request: Record<string, unknown>): unknown
  openSession?(request: Record<string, unknown>): unknown
}

/**
 * 工作区注册表里本插件归档作业时用到的部分。
 *
 * 只声明 `archiveSession`：工作区注册表不在 `inject` 里，引擎用 `ctx.get()` 取
 * 服务并按这个最小形状收窄，避免把插件绑死在完整注册表 API 上。
 */
export interface SessionArchiveRegistryLike {
  /**
   * 归档一个会话。
   *
   * @param sessionId 会话 id
   * @param options `stopActivity` 表示先停掉正在跑的工作
   * @returns 归档并派发停止请求之后 resolve
   */
  archiveSession?(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
}

/** `agentPresets` 服务里本插件用到的部分。 */
export interface AgentPresetsServiceLike {
  /** 当前声明的预设（含激活失败的 broken 行）；服务缺失时取不到。 */
  list?(): Promise<unknown>
}

/** 读一次会话观测结果。 */
export interface TurnSnapshot {
  readonly text: string
  readonly stopReason: string | null
  readonly turnEnded: boolean
  readonly startSeq: number | null
}

/** 宿主会话投递：把一段文本作为消息投进发起人会话。 */
export interface SessionDelivery {
  /**
   * 投递一条用户消息；必要时先 resume 同一个会话。
   *
   * @param sessionId 发起人会话 id
   * @param text 消息正文
   * @returns 投递时该会话的起点 seq（用于观察这一轮是否结束）；未知时是 null
   */
  deliver(sessionId: string, text: string): Promise<number | null>
}

/** 引擎依赖。 */
export interface EngineDeps {
  readonly ctx: Context
  readonly store: WorkflowStore
  readonly options: ResolvedOptions
  readonly logger: LoggerLike | undefined
  /** 每次调用时现取 workers 服务（插件可能后装 / 卸载）。 */
  readonly workers: () => WorkersServiceLike | null
  readonly delivery: SessionDelivery
  /**
   * 宿主是否提供工作树能力（工作树服务 + `create_worktree` 工具）。
   *
   * 默认按 `ctx` 探测；测试或嵌入方可以覆盖。
   */
  readonly worktreeAvailable?: (() => boolean) | undefined
  /**
   * 任务完成后等当前轮落定的最长时长（毫秒），超过即强制释放句柄。
   *
   * 默认 5 分钟；测试可以传一个很短的值来验证兜底路径。
   */
  readonly retireGraceMs?: number | undefined
  /**
   * 归档一个会话的实现；省略时读宿主 `ctx.workspaceRegistry.archiveSession()`。
   *
   * 测试或嵌入方可以覆盖，避免依赖真实宿主服务；无论哪种来源，未知会话都必须
   * 抛 `name: 'WorkspaceUnknownSessionError'` 的错误，引擎据此记为 `skipped`。
   */
  readonly archiveSessions?: ((sessionId: string) => Promise<void>) | undefined
}

/**
 * 作业模式里一个可启动（或暂时不可启动）的工作流。
 *
 * `workflow_job_options` 一次返回全部目标，agent 按用户描述挑选；开始节点的
 * 输入契约随目标一起给出，选中后不用再查一次定义。
 */
export interface JobModeTarget {
  readonly workflowId: string
  readonly name: string
  readonly description: string
  /** 开始节点的输入 schema；没有输入字段时缺省。 */
  readonly startContent?: JsonSchema | undefined
  /** 目标当前不可启动的原因；正常目标不出现。 */
  readonly error?: string
}

/** 引擎对外抛出的输入 / 状态错误。 */
export class WorkflowError extends Error {
  /** 稳定错误码，路由与工具会原样透传。 */
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkflowError'
    this.code = code
  }
}

/** 把任意错误转成一句话。 */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把 JSON 值安全地转成记录对象。 */
export function asJsonRecord(value: JsonValue | undefined): Record<string, JsonValue> | null {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : null
}
