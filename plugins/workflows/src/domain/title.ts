/**
 * 作业标题：可选的、给人读的一句话名称，以及执行者会话标题的组装。
 *
 * 作业标题只用于页面、列表与会话标题的识别，不参与调度，也不进执行提示词。
 * 留空表示没有标题，页面回退到作业输入摘要；有标题时最长
 * {@link JOB_TITLE_MAX_LENGTH} 个字符，避免把一长段输入直接塞进标题栏。
 *
 * @module @buka/dsh-plugin-workflows/domain/title
 */

import type { JobRecord, TaskRecord, TaskTypeDefinition } from './types.ts'

/** 作业标题的字符上限（按 Unicode 码点计，不按 UTF-8 字节）。 */
export const JOB_TITLE_MAX_LENGTH = 120

/** 读取标题的结果：合法时 `problem` 为 null。 */
export interface JobTitleReading {
  /** 去掉首尾空白后的标题；空串表示没有标题。 */
  readonly title: string | undefined
  /** 不合法时的说明；合法或缺省时是 null。 */
  readonly problem: string | null
}

/**
 * 读取一个作业标题输入。
 *
 * 非字符串、空串与全空白都视为「没有标题」；不在这里截断，超出上限要由
 * 调用方明确拒绝，避免静默改写用户输入。
 *
 * @param value 请求体或工具参数里的原始标题
 * @returns 规范化后的标题与校验说明
 */
export function readJobTitle(value: unknown): JobTitleReading {
  if (typeof value !== 'string') return { title: undefined, problem: null }
  // 标题是单行名称：把换行 / 连续空白折成一个空格，避免页头被撑成多行。
  const title = value.replace(/\s+/gu, ' ').trim()
  if (title === '') return { title: undefined, problem: null }
  if (Array.from(title).length > JOB_TITLE_MAX_LENGTH) {
    return {
      title,
      problem: `job title must be at most ${String(JOB_TITLE_MAX_LENGTH)} characters`,
    }
  }
  return { title, problem: null }
}

/**
 * 执行者会话标题：`<作业名> · <任务类型名>`。
 *
 * 作业名优先用人工填的标题；没有标题时退回「工作流名 + 作业编号」，因为作业
 * 编号只在所属工作流内唯一，跨工作流要靠工作流名区分。任务类型名缺失时退回
 * 任务类型 id，再退回任务 id。
 *
 * 执行者会话的第一条消息来源是 `workflow_worker`，DSH 的自动标题只看用户消息，
 * 所以这类会话必须由引擎显式命名，否则侧边栏一直显示「未命名」。
 *
 * @param job 作业
 * @param task 任务
 * @param taskType 任务类型；结束任务用内建契约
 * @returns 会话标题
 */
export function taskSessionTitle(
  job: JobRecord,
  task: TaskRecord,
  taskType: TaskTypeDefinition | undefined,
): string {
  const title = job.title?.trim() ?? ''
  const workflowName = job.workflowName.trim()
  const jobName =
    title !== ''
      ? title
      : workflowName !== ''
        ? `${workflowName} #${String(job.seq)}`
        : `作业 #${String(job.seq)}`
  const label = taskType?.label.trim() ?? ''
  const taskName = label !== '' ? label : task.type.trim() !== '' ? task.type : task.id
  return `${jobName} · ${taskName}`
}
