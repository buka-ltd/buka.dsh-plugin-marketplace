/**
 * 页面动作：导航、页签、筛选、定义选中、工作流停用、作业启停、任务动作、
 * 会话与附件。
 *
 * 所有异步动作都走函数式 `setState`；动作失败只写页面错误 / Toast，不抛出去。
 */

import { messageOf } from '../format.ts'
import { fill } from '../i18n.ts'
import { actionOf, currentDefinition, jobTasks, taskTypeOf } from '../model.ts'
import { postJson } from '../request.ts'
import { writeRouteHash } from '../routing.ts'
import { parseJson, parseSchemaValues, schemaFields } from '../schema.ts'
import type {
  AttachmentMeta,
  DefinitionSelection,
  JobDetail,
  JobFilter,
  JobRestartMode,
  JobView,
  Loadable,
  PageState,
  Route,
  TaskDetail,
  Translate,
  WorkflowDetail,
  WorkflowTab,
} from '../types.ts'
import {
  isRecord,
  JOB_ACTION_ROUTE,
  JOB_ARCHIVE_ROUTE,
  JOB_RESTART_ROUTE,
  JOB_START_ROUTE,
  TASK_ACTION_ROUTE,
  WORKFLOW_ACTIVATE_ROUTE,
} from '../types.ts'
import type { PageStore } from './use-page-state.ts'

/** 动作依赖。 */
export interface ActionDeps {
  t: Translate
  getService: (name: string) => unknown
}

/** 空的可加载状态。 */
function idle<T>(): Loadable<T> {
  return { status: 'idle', data: null, error: null }
}

/** 页面动作。 */
export interface AppActions extends ActionDeps {
  openWorkflow: (workflowId: string) => void
  backToWorkflows: () => void
  setWorkflowTab: (tab: WorkflowTab) => void
  openJob: (workflowId: string, jobId: string) => void
  backToWorkflow: () => void
  setJobView: (view: JobView) => void
  setJobFilter: (filter: JobFilter) => void
  selectDefinition: (selection: DefinitionSelection) => void
  selectTaskType: (selection: string | null) => void
  openPositionTasks: (positionId: string, label: string) => void
  closeNodeTasks: () => void
  refresh: () => void
  flash: (kind: 'success' | 'error', text: string) => void
  dismissNotice: () => void
  setWorkflowEnabled: (active: boolean) => Promise<void>
  openNewJob: () => void
  closeNewJob: () => void
  setNewJobTitle: (value: string) => void
  setNewJobContent: (name: string, value: string) => void
  setNewJobDelivery: (value: string) => void
  submitNewJob: () => Promise<void>
  cancelJob: () => Promise<void>
  archiveJob: () => Promise<void>
  retryDelivery: () => Promise<void>
  openRestart: () => void
  closeRestart: () => void
  restartJob: (mode: JobRestartMode) => Promise<void>
  openTask: (taskId: string) => void
  openJobTask: (jobId: string, taskId: string) => void
  closeTask: () => void
  setTaskField: (name: string, value: string) => void
  setTaskText: (text: string) => void
  selectTaskAction: (actionId: string) => void
  runTaskAction: (action: 'claim' | 'complete' | 'cancel' | 'retry') => Promise<void>
  openSession: (sessionId: unknown) => Promise<void>
  openAttachment: (attachmentId: string, name: string) => void
  closeAttachment: () => void
}

/**
 * 创建页面动作。
 *
 * @param store 状态与 setter
 * @param deps 词典与 Service 取值器
 * @returns 动作集合
 */
export function createActions(store: PageStore, deps: ActionDeps): AppActions {
  const { t, getService } = deps
  const { state, setState } = store

  /** 当前作业 id（作业详情路由或已加载的作业详情）。 */
  function jobIdOf(current: PageState = state): string {
    if (current.route.kind === 'job') return current.route.jobId
    return current.job.data?.job?.id ?? ''
  }

  /** 当前工作流 id。 */
  function workflowIdOf(current: PageState = state): string {
    if (current.route.kind === 'workflow') return current.route.workflowId
    if (current.route.kind === 'job') return current.route.workflowId
    return current.workflow.data?.workflow?.id ?? ''
  }

  /** 用 Toast 显示一次操作结果。 */
  function flash(kind: 'success' | 'error', text: string): void {
    setState((current) => ({
      ...current,
      notice: { kind, text, seq: Date.now() + Math.random() },
    }))
  }

  /** 手动刷新：递增 tick 触发所有数据 effect。 */
  function refresh(): void {
    setState((current) => ({ ...current, tick: current.tick + 1 }))
  }

  return {
    t,
    getService,
    flash,
    refresh,
    dismissNotice: () => setState((current) => ({ ...current, notice: null })),

    openWorkflow(workflowId) {
      const route: Route = { kind: 'workflow', workflowId, tab: 'jobs' }
      writeRouteHash(route)
      setState((current) => {
        const keep =
          current.route.kind !== 'workflows' &&
          current.route.workflowId === workflowId &&
          current.workflow.data !== null
        return {
          ...current,
          route,
          ...(keep ? {} : { workflow: idle<WorkflowDetail>() }),
          jobFilter: 'all',
          job: idle<JobDetail>(),
          finalTask: idle<TaskDetail>(),
          attachments: idle<AttachmentMeta[]>(),
          definitionSelection: null,
          taskTypeSelection: null,
          nodeTasks: null,
          taskId: null,
          taskJobId: null,
          task: idle<TaskDetail>(),
          attachment: null,
          tick: current.tick + 1,
        }
      })
    },

    backToWorkflows() {
      const route: Route = { kind: 'workflows' }
      writeRouteHash(route)
      setState((current) => ({
        ...current,
        route,
        workflow: idle<WorkflowDetail>(),
        job: idle<JobDetail>(),
        finalTask: idle<TaskDetail>(),
        attachments: idle<AttachmentMeta[]>(),
        definitionSelection: null,
        taskTypeSelection: null,
        nodeTasks: null,
        taskId: null,
        taskJobId: null,
        task: idle<TaskDetail>(),
        attachment: null,
        tick: current.tick + 1,
      }))
    },

    setWorkflowTab(tab) {
      if (state.route.kind !== 'workflow') return
      const route: Route = { ...state.route, tab }
      writeRouteHash(route)
      setState((current) => ({
        ...current,
        route,
        ...(tab === 'definition' ? {} : { definitionSelection: null }),
        ...(tab === 'types' ? {} : { taskTypeSelection: null }),
      }))
    },

    openJob(workflowId, jobId) {
      const route: Route = { kind: 'job', workflowId, jobId, view: 'overview' }
      writeRouteHash(route)
      setState((current) => ({
        ...current,
        route,
        job: { status: 'loading', data: null, error: null },
        finalTask: idle<TaskDetail>(),
        attachments: idle<AttachmentMeta[]>(),
        definitionSelection: null,
        taskTypeSelection: null,
        nodeTasks: null,
        taskId: null,
        taskJobId: null,
        task: idle<TaskDetail>(),
        attachment: null,
        tick: current.tick + 1,
      }))
    },

    backToWorkflow() {
      const workflowId = workflowIdOf()
      if (workflowId === '') {
        const route: Route = { kind: 'workflows' }
        writeRouteHash(route)
        setState((current) => ({
          ...current,
          route,
          workflow: idle<WorkflowDetail>(),
          job: idle<JobDetail>(),
          finalTask: idle<TaskDetail>(),
          attachments: idle<AttachmentMeta[]>(),
          definitionSelection: null,
          taskTypeSelection: null,
          taskId: null,
          taskJobId: null,
          task: idle<TaskDetail>(),
          attachment: null,
        }))
        return
      }
      const route: Route = { kind: 'workflow', workflowId, tab: 'jobs' }
      writeRouteHash(route)
      setState((current) => ({
        ...current,
        route,
        job: idle<JobDetail>(),
        finalTask: idle<TaskDetail>(),
        attachments: idle<AttachmentMeta[]>(),
        definitionSelection: null,
        taskTypeSelection: null,
        nodeTasks: null,
        taskId: null,
        taskJobId: null,
        task: idle<TaskDetail>(),
        attachment: null,
        tick: current.tick + 1,
      }))
    },

    setJobView(view) {
      if (state.route.kind !== 'job') return
      const route: Route = { ...state.route, view }
      writeRouteHash(route)
      setState((current) => ({ ...current, route, nodeTasks: null }))
    },

    setJobFilter(filter) {
      setState((current) => ({ ...current, jobFilter: filter }))
    },

    selectDefinition(selection) {
      setState((current) => ({ ...current, definitionSelection: selection }))
    },

    selectTaskType(selection) {
      setState((current) => ({ ...current, taskTypeSelection: selection }))
    },

    openPositionTasks(positionId, label) {
      const list = jobTasks(state).filter((task) => task.position === positionId)
      if (list.length === 1 && typeof list[0]?.id === 'string') {
        setState((current) => ({
          ...current,
          nodeTasks: null,
          taskJobId: jobIdOf(current) || null,
          taskId: list[0]?.id ?? null,
          task: { status: 'loading', data: null, error: null },
          taskForm: { action: null, values: {}, text: '', error: null, submitting: false },
        }))
        return
      }
      setState((current) => ({ ...current, nodeTasks: { positionId, label } }))
    },

    closeNodeTasks() {
      setState((current) => ({ ...current, nodeTasks: null }))
    },

    async setWorkflowEnabled(active) {
      const workflowId = workflowIdOf()
      if (workflowId === '') return
      setState((current) => ({ ...current, busy: 'workflow-status' }))
      try {
        await postJson(WORKFLOW_ACTIVATE_ROUTE, { id: workflowId, active })
        const status = active ? 'active' : 'retired'
        setState((current) => {
          const detail = current.workflow.data
          const nextDetail =
            detail === null || detail.workflow === undefined
              ? current.workflow
              : {
                  ...current.workflow,
                  data: { ...detail, workflow: { ...detail.workflow, status } },
                }
          const nextWorkflows =
            current.workflows.data === null
              ? current.workflows
              : {
                  ...current.workflows,
                  data: current.workflows.data.map((item) =>
                    item.id === workflowId ? { ...item, status } : item,
                  ),
                }
          return {
            ...current,
            busy: null,
            tick: current.tick + 1,
            workflow: nextDetail,
            workflows: nextWorkflows,
          }
        })
        flash('success', t(active ? 'workflowEnabled' : 'workflowDisabled'))
      } catch (failure) {
        setState((current) => ({ ...current, busy: null }))
        flash('error', `${t('workflowStatusFailed')} ${messageOf(failure)}`)
      }
    },

    openNewJob() {
      setState((current) => ({
        ...current,
        newJob: {
          open: true,
          title: '',
          content: {},
          delivery: 'starter',
          error: null,
          submitting: false,
        },
      }))
    },

    closeNewJob() {
      setState((current) => ({
        ...current,
        newJob: {
          open: false,
          title: '',
          content: {},
          delivery: 'starter',
          error: null,
          submitting: false,
        },
      }))
    },

    setNewJobTitle(value) {
      setState((current) => ({
        ...current,
        newJob: { ...current.newJob, title: value, error: null },
      }))
    },

    setNewJobContent(name, value) {
      setState((current) => ({
        ...current,
        newJob: {
          ...current.newJob,
          content: { ...current.newJob.content, [name]: value },
          error: null,
        },
      }))
    },

    setNewJobDelivery(value) {
      setState((current) => ({
        ...current,
        newJob: { ...current.newJob, delivery: value, error: null },
      }))
    },

    async submitNewJob() {
      const current = state
      const workflowId = workflowIdOf(current)
      if (workflowId === '') return
      const definition = currentDefinition(current)
      const start = definition?.start
      const contentSchema = isRecord(start?.content) ? start.content : null
      const draft = current.newJob

      let content: Record<string, unknown>
      if (schemaFields(contentSchema).length > 0) {
        const parsed = parseSchemaValues(contentSchema, draft.content, t)
        if ('error' in parsed) {
          setState((now) => ({ ...now, newJob: { ...now.newJob, error: parsed.error } }))
          return
        }
        content = parsed.value
      } else {
        const json = (draft.content.__json ?? '').trim()
        if (json === '') {
          content = {}
        } else {
          const parsed = parseJson(json)
          if (!isRecord(parsed)) {
            setState((now) => ({
              ...now,
              newJob: {
                ...now.newJob,
                error: `${t('newJobJsonInvalid')} ${json.slice(0, 120)}`,
              },
            }))
            return
          }
          content = parsed
        }
      }

      const delivery =
        draft.delivery.startsWith('assistant:') && draft.delivery.length > 'assistant:'.length
          ? { kind: 'assistant', id: draft.delivery.slice('assistant:'.length) }
          : { kind: 'starter' }

      setState((now) => ({
        ...now,
        newJob: { ...now.newJob, submitting: true, error: null },
      }))
      try {
        const body = await postJson<{ jobId?: string }>(JOB_START_ROUTE, {
          workflowId,
          title: draft.title.trim(),
          content,
          delivery,
        })
        const jobId = typeof body.jobId === 'string' ? body.jobId : ''
        if (jobId !== '') {
          writeRouteHash({ kind: 'job', workflowId, jobId, view: 'overview' })
        }
        setState((now) => {
          const next = {
            ...now,
            newJob: {
              open: false,
              title: '',
              content: {},
              delivery: 'starter',
              error: null,
              submitting: false,
            },
            job: { status: 'loading' as const, data: null, error: null },
            finalTask: idle<TaskDetail>(),
            attachments: idle<AttachmentMeta[]>(),
            taskId: null,
            taskJobId: null,
            task: idle<TaskDetail>(),
            attachment: null,
            tick: now.tick + 1,
          }
          return jobId === ''
            ? next
            : { ...next, route: { kind: 'job', workflowId, jobId, view: 'overview' } }
        })
        flash('success', t('newJobStarted'))
      } catch (failure) {
        setState((now) => ({
          ...now,
          newJob: {
            ...now.newJob,
            submitting: false,
            error: `${t('newJobFailed')} ${messageOf(failure)}`,
          },
          // 启动失败会留下一条 failed 作业（Q13/Q16）：刷新列表让留痕可见。
          tick: now.tick + 1,
        }))
      }
    },

    async cancelJob() {
      const jobId = jobIdOf()
      if (jobId === '') return
      setState((current) => ({ ...current, busy: 'cancel-job' }))
      try {
        await postJson(JOB_ACTION_ROUTE, { jobId, action: 'cancel' })
        setState((current) => ({ ...current, busy: null, tick: current.tick + 1 }))
      } catch (failure) {
        setState((current) => ({ ...current, busy: null }))
        flash('error', `${t('taskActionFailed')} ${messageOf(failure)}`)
      }
    },

    async archiveJob() {
      const jobId = jobIdOf()
      if (jobId === '') return
      setState((current) => ({ ...current, busy: 'archive-job' }))
      try {
        const body = await postJson<{ archived?: unknown }>(JOB_ARCHIVE_ROUTE, { jobId })
        const archived = Array.isArray(body.archived) ? body.archived : []
        setState((current) => ({ ...current, busy: null, tick: current.tick + 1 }))
        flash(
          'success',
          archived.length === 0
            ? t('archiveJobNone')
            : fill(t, 'archiveJobDone', { n: archived.length }),
        )
      } catch (failure) {
        setState((current) => ({ ...current, busy: null }))
        flash('error', `${t('archiveJobFailed')} ${messageOf(failure)}`)
      }
    },

    async retryDelivery() {
      const jobId = jobIdOf()
      if (jobId === '') return
      setState((current) => ({ ...current, busy: 'retry-delivery' }))
      try {
        await postJson(JOB_ACTION_ROUTE, { jobId, action: 'retry-delivery' })
        setState((current) => ({ ...current, busy: null, tick: current.tick + 1 }))
        flash('success', t('deliveryRetryStarted'))
      } catch (failure) {
        setState((current) => ({ ...current, busy: null }))
        flash('error', `${t('taskActionFailed')} ${messageOf(failure)}`)
      }
    },

    openRestart() {
      setState((current) => ({
        ...current,
        restart: { open: true, submitting: false, error: null },
      }))
    },

    closeRestart() {
      setState((current) => ({
        ...current,
        restart: { open: false, submitting: false, error: null },
      }))
    },

    async restartJob(mode) {
      const current = state
      const jobId = jobIdOf(current)
      if (jobId === '') return
      const workflowId = workflowIdOf(current)
      setState((now) => ({ ...now, restart: { ...now.restart, submitting: mode, error: null } }))
      try {
        const body = await postJson<{ jobId?: string }>(JOB_RESTART_ROUTE, { jobId, mode })
        const nextJobId = typeof body.jobId === 'string' && body.jobId !== '' ? body.jobId : jobId
        if (mode === 'scratch') {
          writeRouteHash({ kind: 'job', workflowId, jobId: nextJobId, view: 'overview' })
        }
        setState((now) => {
          const base: PageState = {
            ...now,
            restart: { open: false, submitting: false, error: null },
            job:
              mode === 'scratch'
                ? { status: 'loading', data: null, error: null }
                : { ...now.job, status: 'loading' },
            finalTask: idle<TaskDetail>(),
            attachments: idle<AttachmentMeta[]>(),
            taskId: null,
            taskJobId: null,
            task: idle<TaskDetail>(),
            attachment: null,
            tick: now.tick + 1,
          }
          return mode === 'scratch'
            ? {
                ...base,
                route: { kind: 'job', workflowId, jobId: nextJobId, view: 'overview' },
              }
            : base
        })
        flash(
          'success',
          t(mode === 'scratch' ? 'restartScratchStarted' : 'restartFromFailedStarted'),
        )
      } catch (failure) {
        setState((now) => ({
          ...now,
          restart: {
            ...now.restart,
            submitting: false,
            error: `${t('restartFailed')} ${messageOf(failure)}`,
          },
        }))
      }
    },

    openTask(taskId) {
      setState((current) => ({
        ...current,
        nodeTasks: null,
        taskJobId: jobIdOf(current) || null,
        taskId,
        task: { status: 'loading', data: null, error: null },
        taskForm: { action: null, values: {}, text: '', error: null, submitting: false },
      }))
    },

    openJobTask(jobId, taskId) {
      // 作业列表页的任务 chip：只开任务抽屉，不切路由。
      setState((current) => ({
        ...current,
        nodeTasks: null,
        taskJobId: jobId,
        taskId,
        // 已加载的正是这个作业时保留详情；否则清空，让取数 effect 按 JOB_ROUTE 拉一次。
        job: current.job.data?.job?.id === jobId ? current.job : idle<JobDetail>(),
        task: { status: 'loading', data: null, error: null },
        taskForm: { action: null, values: {}, text: '', error: null, submitting: false },
        tick: current.tick + 1,
      }))
    },

    closeTask() {
      setState((current) => ({
        ...current,
        taskId: null,
        taskJobId: null,
        // 从列表打开的作业详情只为抽屉服务：关掉后不再占着页面状态。
        ...(current.route.kind === 'job' ? {} : { job: idle<JobDetail>() }),
        task: idle<TaskDetail>(),
        taskForm: { action: null, values: {}, text: '', error: null, submitting: false },
      }))
    },

    setTaskField(name, value) {
      setState((current) => ({
        ...current,
        taskForm: {
          ...current.taskForm,
          values: { ...current.taskForm.values, [name]: value },
          error: null,
        },
      }))
    },

    selectTaskAction(actionId) {
      setState((current) => ({
        ...current,
        taskForm: { ...current.taskForm, action: actionId === '' ? null : actionId, error: null },
      }))
    },

    setTaskText(text) {
      setState((current) => ({
        ...current,
        taskForm: { ...current.taskForm, text, error: null },
      }))
    },

    async runTaskAction(action) {
      const current = state
      const task = current.task.data
      if (task === null) return
      const jobId = typeof task.jobId === 'string' ? task.jobId : jobIdOf(current)
      if (jobId === '') return
      const taskId = task.id

      let input: Record<string, unknown> | null = null
      let selectedAction: string | null = null
      if (action === 'complete') {
        const form = current.taskForm
        const selected = actionOf(taskTypeOf(current, task), form.action)
        selectedAction = typeof selected?.id === 'string' && selected.id !== '' ? selected.id : null
        if (selectedAction !== null && isRecord(selected?.input)) {
          const parsed = parseSchemaValues(selected.input, form.values, t)
          if ('error' in parsed) {
            setState((now) => ({ ...now, taskForm: { ...now.taskForm, error: parsed.error } }))
            return
          }
          input = parsed.value
        }
      }

      setState((now) => ({ ...now, taskForm: { ...now.taskForm, submitting: true, error: null } }))
      try {
        const body: Record<string, unknown> = { jobId, taskId, action }
        if (selectedAction !== null) body.selectedAction = selectedAction
        if (input !== null) body.input = input
        if (action === 'complete' && current.taskForm.text.trim() !== '') {
          body.text = current.taskForm.text.trim()
        }
        await postJson(TASK_ACTION_ROUTE, body)
        setState((now) => ({
          ...now,
          taskForm: { ...now.taskForm, submitting: false, error: null },
          task: { ...now.task, status: 'loading' },
          tick: now.tick + 1,
        }))
        flash('success', t('taskActionDone'))
      } catch (failure) {
        setState((now) => ({
          ...now,
          taskForm: {
            ...now.taskForm,
            submitting: false,
            error: `${t('taskActionFailed')} ${messageOf(failure)}`,
          },
        }))
      }
    },

    async openSession(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return
      const uiWorkspace = service(getService, 'uiWorkspace')
      if (uiWorkspace === null || typeof uiWorkspace.openSession !== 'function') {
        flash('error', t('noUiWorkspace'))
        return
      }
      try {
        await refreshSessionsIfUnknown(getService, id)
        ;(uiWorkspace.openSession as (session: string) => void)(id)
      } catch (failure) {
        flash('error', `${t('openSessionFailed')} ${messageOf(failure)}`)
      }
    },

    openAttachment(attachmentId, name) {
      setState((current) => ({
        ...current,
        attachment: { id: attachmentId, name, status: 'loading', data: null, error: null },
      }))
    },

    closeAttachment() {
      setState((current) => ({ ...current, attachment: null }))
    },
  }
}

/**
 * 取一个 DSH Client Service；不存在时返回 null。
 *
 * @param getService
 * @param name
 * @returns
 */
function service(
  getService: (name: string) => unknown,
  name: string,
): Record<string, unknown> | null {
  try {
    const found = getService(name)
    return isRecord(found) ? found : null
  } catch {
    return null
  }
}

/**
 * 客户端会话列表里还没有这个会话时，先做一次全量刷新（与旧页面一致）。
 *
 * @param getService
 * @param sessionId
 * @returns
 */
async function refreshSessionsIfUnknown(
  getService: (name: string) => unknown,
  sessionId: string,
): Promise<void> {
  const sessions = service(getService, 'sessions')
  if (sessions === null || typeof sessions.refresh !== 'function') return
  let known = false
  try {
    const list = sessions.list
    const getSnapshot = isRecord(list) ? list.getSnapshot : undefined
    const snapshot = typeof getSnapshot === 'function' ? (getSnapshot as () => unknown)() : null
    const byId = isRecord(snapshot) && isRecord(snapshot.byId) ? snapshot.byId : null
    known = byId !== null && byId[sessionId] !== undefined
  } catch {
    known = false
  }
  if (known) return
  try {
    await (sessions.refresh as () => Promise<unknown>)()
  } catch (failure) {
    console.warn('workflow: refreshing the session list failed:', failure)
  }
}
