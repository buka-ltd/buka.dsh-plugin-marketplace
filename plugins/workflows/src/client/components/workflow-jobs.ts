/**
 * 工作流页的「作业」Tab：筛选、作业列表与新建作业入口。
 */

import type React from 'react'

import { h } from '../element.ts'
import { formatTime, statusLabel } from '../format.ts'
import { fill } from '../i18n.ts'
import { currentDefinition, filterJobs, positionLabel, sortJobs } from '../model.ts'
import type { AppContext } from '../page-context.ts'
import {
  DEFINITION_VERSION,
  type JobActiveTask,
  type JobFilter,
  type JobSummary,
} from '../types.ts'
import { renderEmptyAction, renderFailure, renderLoading, renderStatusTag } from './parts.ts'

/** 筛选定义。 */
const FILTERS: Array<{ value: JobFilter; labelKey: string }> = [
  { value: 'all', labelKey: 'jobsFilterAll' },
  { value: 'running', labelKey: 'jobsFilterRunning' },
  { value: 'completed', labelKey: 'jobsFilterCompleted' },
  { value: 'problem', labelKey: 'jobsFilterProblem' },
]

/** 作业列表视图。 */
export function renderWorkflowJobs(page: AppContext): React.ReactElement {
  const { t, state, actions } = page
  const loaded = state.workflow
  if (loaded.error !== null && loaded.data === null) {
    return renderFailure(page, loaded.error, actions.refresh)
  }
  if (loaded.data === null) return renderLoading(page)

  const workflow = loaded.data.workflow
  const workflowId = workflow?.id ?? ''
  const retired = workflow?.status === 'retired'
  const unavailable = workflow?.availability?.available === false
  const jobs = Array.isArray(loaded.data.jobs) ? loaded.data.jobs : []
  const counts = {
    all: jobs.length,
    running: jobs.filter((job) => job.status === 'running').length,
    completed: jobs.filter((job) => job.status === 'completed').length,
    problem: jobs.filter((job) => job.status === 'failed' || job.status === 'cancelled').length,
  }
  const visible = sortJobs(filterJobs(jobs, state.jobFilter))

  const outdated =
    typeof state.workflow.data?.workflow?.definition?.version === 'number' &&
    state.workflow.data?.workflow?.definition?.version !== DEFINITION_VERSION
  const newJobAction =
    retired || outdated || unavailable || workflowId === ''
      ? null
      : h(
          'button',
          {
            key: 'new-job-empty',
            type: 'button',
            className: 'buka-workflows-textButton',
            onClick: actions.openNewJob,
          },
          t('newJob'),
        )

  if (jobs.length === 0) {
    return renderEmptyAction(
      t('jobsEmpty'),
      outdated ? t('jobsEmptyOutdated') : retired ? t('jobsEmptyRetired') : t('jobsEmptyHint'),
      newJobAction,
    )
  }

  return h(
    'div',
    { className: 'buka-workflows-jobsPane' },
    h(
      'div',
      { className: 'buka-workflows-filters', role: 'group', 'aria-label': t('jobsFilterAria') },
      ...FILTERS.map((filter) =>
        h(
          'button',
          {
            key: filter.value,
            type: 'button',
            className: `buka-workflows-filter${state.jobFilter === filter.value ? ' is-active' : ''}`,
            'aria-pressed': state.jobFilter === filter.value,
            onClick: () => actions.setJobFilter(filter.value),
          },
          t(filter.labelKey),
          h('span', { className: 'buka-workflows-filterCount' }, String(counts[filter.value])),
        ),
      ),
    ),
    visible.length === 0
      ? renderEmptyAction(t('jobsFilterEmpty'), null, [
          h(
            'button',
            {
              key: 'reset-filter',
              type: 'button',
              className: 'buka-workflows-textButton',
              onClick: () => actions.setJobFilter('all'),
            },
            t('jobsFilterReset'),
          ),
        ])
      : h(
          'ul',
          { className: 'buka-workflows-cards' },
          ...visible.map((job) => renderJobCard(page, workflowId, job)),
        ),
  )
}

/** 卡片标题回退用的输入摘要：原始配置 JSON 不当作人话展示。 */
function inputSummaryText(job: JobSummary): string {
  const raw = typeof job.inputSummary === 'string' ? job.inputSummary.trim() : ''
  if (raw === '') return ''
  // 旧记录把整段配置原样存成摘要：以 { / [ / " 开头的一律视为 JSON。
  return /^[{["]/u.test(raw) ? '' : raw
}

/**
 * 活动任务的处理人文案。
 *
 * worker / assistant 显示名字；human 按状态区分「待你办理 / 你在办理」；开始 /
 * 结束任务分别显示引擎与发起人。旧 Host 没有 assignee 时返回空串。
 */
function activeTaskActorText(page: AppContext, task: JobActiveTask): string {
  const { t } = page
  const kind = task.assignee?.kind ?? ''
  const name = typeof task.assignee?.name === 'string' ? task.assignee.name.trim() : ''
  switch (kind) {
    case 'engine':
      return t('boardEngine')
    case 'starter':
      return t('boardStarter')
    case 'assistant':
      return name === '' ? t('actorAssistant') : `${t('taskDelegatedTo')}: ${name}`
    case 'human':
      return task.status === 'running' ? t('taskYouAreHandling') : t('taskWaitingForYou')
    case 'worker':
      return name
    default:
      return ''
  }
}

/**
 * 任务的会话是否在等用户：有未处理的交互（审批 / plan 审阅 / 提问），或回合已
 * 结束、会话空闲。与实时流程节点的小红点同一口径。
 */
function activeTaskAwaitsUser(page: AppContext, task: JobActiveTask): boolean {
  if (task.status !== 'running') return false
  const sessionId = task.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const status = page.sessionStatus.get(sessionId)
  if (status === undefined) return false
  return (
    (status.pendingInteraction !== undefined && status.pendingInteraction !== null) ||
    status.running === false
  )
}

/** 活动任务 chip 的悬浮说明：岗位 · 状态 · 处理人，等用户时补一句。 */
function activeTaskTitle(page: AppContext, task: JobActiveTask): string {
  const { t, state } = page
  const position = positionLabel(currentDefinition(state), task.position, {
    start: t('boardStart'),
    end: t('boardEnd'),
  })
  const parts = [position, statusLabel(t, task.status), activeTaskActorText(page, task)]
  if (activeTaskAwaitsUser(page, task)) parts.push(t('flowWaitingUser'))
  return parts.filter((part) => part !== '').join(' · ')
}

/** 分段进度：每个任务一个小正方形，完成点亮主色，进行中用淡一点的主色。 */
function progressSegments(total: number, done: number, running: number): React.ReactElement[] {
  const doneCount = Math.min(done, total)
  const runningCount = Math.min(running, total - doneCount)
  const segments: React.ReactElement[] = []
  for (let index = 0; index < total; index += 1) {
    const tone =
      index < doneCount ? 'done' : index < doneCount + runningCount ? 'running' : 'pending'
    segments.push(
      h('span', {
        key: `segment-${index}`,
        className: `buka-workflows-progressSegment is-${tone}`,
        'aria-hidden': true,
      }),
    )
  }
  return segments
}

/** 一张作业卡片。 */
function renderJobCard(page: AppContext, workflowId: string, job: JobSummary): React.ReactElement {
  const { t, actions } = page
  // v7 快照仍是受支持的旧格式：带「旧版本」标记，但可以打开、推进。
  const oldVersion =
    typeof job.definitionVersion === 'number' && job.definitionVersion !== DEFINITION_VERSION
  const legacy = typeof job.definitionVersion === 'number' && job.definitionVersion < 7
  const total = Object.values(job.taskCounts ?? {}).reduce(
    (sum, value) => sum + (typeof value === 'number' ? value : 0),
    0,
  )
  const unavailable = job.availability?.available === false
  const title = typeof job.title === 'string' ? job.title.trim() : ''
  const summary = inputSummaryText(job)
  const done = typeof job.taskCounts?.completed === 'number' ? job.taskCounts.completed : 0
  const ready = typeof job.taskCounts?.ready === 'number' ? job.taskCounts.ready : 0
  const running = typeof job.taskCounts?.running === 'number' ? job.taskCounts.running : 0
  const problem =
    (job.taskCounts?.failed ?? 0) +
    (job.taskCounts?.blocked ?? 0) +
    (job.taskCounts?.cancelled ?? 0)
  const activeTasks = Array.isArray(job.activeTasks)
    ? job.activeTasks.filter((task) => typeof task?.id === 'string' && task.id !== '')
    : []
  const parts = [
    total > 0 ? fill(t, 'jobTaskProgress', { done, total }) : t('jobNoTasks'),
    running > 0 ? `${t('statusRunning')} ${running}` : '',
    ready > 0 ? `${t('statusReady')} ${ready}` : '',
    problem > 0 ? `${t('jobsFilterProblem')} ${problem}` : '',
    typeof job.updatedAt === 'string' && job.updatedAt !== ''
      ? `${t('updatedAt')} ${formatTime(job.updatedAt)}`
      : typeof job.createdAt === 'string' && job.createdAt !== ''
        ? `${t('jobCreatedAt')} ${formatTime(job.createdAt)}`
        : '',
  ].filter((part) => part !== '')

  return h(
    'li',
    { key: job.id, className: 'buka-workflows-cardItem' },
    h(
      'button',
      {
        type: 'button',
        className: `buka-workflows-card${legacy ? ' is-disabled' : ''}`,
        disabled: legacy,
        title: legacy ? t('jobLegacyHint') : undefined,
        onClick: legacy ? undefined : () => actions.openJob(workflowId, job.id),
      },
      h(
        'span',
        { className: 'buka-workflows-cardHead' },
        h(
          'span',
          { className: 'buka-workflows-cardTitleGroup' },
          h('span', { className: 'buka-workflows-seq' }, fill(t, 'jobSeq', { seq: job.seq ?? 0 })),
          h(
            'span',
            { className: 'buka-workflows-cardTitle' },
            title !== '' ? title : summary !== '' ? summary : job.id,
          ),
        ),
        h(
          'span',
          { className: 'buka-workflows-cardTags' },
          oldVersion ? h('span', { className: 'buka-workflows-tag' }, t('jobLegacy')) : null,
          unavailable
            ? h('span', { className: 'buka-workflows-tag' }, t('workerUnavailable'))
            : null,
          renderStatusTag(t, job.status, 'job'),
        ),
      ),
      title !== '' && summary !== ''
        ? h('span', { className: 'buka-workflows-cardDesc' }, summary)
        : null,
      // 进度放在脚注右侧，和状态标签分开：小正方形一行放不下就换行。
      h(
        'span',
        { className: 'buka-workflows-cardFoot' },
        h('span', { className: 'buka-workflows-meta' }, parts.join(' · ')),
        total > 0
          ? h(
              'span',
              { className: 'buka-workflows-cardProgress', 'aria-hidden': true },
              ...progressSegments(total, done, running),
            )
          : null,
      ),
    ),
    // chip 行放在卡片按钮外：按钮不能嵌套按钮；点 chip 只开任务抽屉，不离开列表页。
    activeTasks.length === 0
      ? null
      : h(
          'div',
          { className: 'buka-workflows-cardChips' },
          ...activeTasks.map((task) => {
            const actor = activeTaskActorText(page, task)
            const awaiting = activeTaskAwaitsUser(page, task)
            return h(
              'button',
              {
                key: task.id,
                type: 'button',
                className: `buka-workflows-chip${awaiting ? ' is-awaiting' : ''}`,
                title: activeTaskTitle(page, task),
                onClick: () => actions.openJobTask(job.id, task.id),
              },
              awaiting
                ? h('span', {
                    className: 'buka-workflows-chipDot',
                    'aria-hidden': true,
                  })
                : null,
              h(
                'span',
                { className: 'buka-workflows-chipLabel' },
                task.typeLabel ?? task.type ?? task.id,
              ),
              actor === '' ? null : h('span', { className: 'buka-workflows-chipActor' }, actor),
            )
          }),
        ),
  )
}
