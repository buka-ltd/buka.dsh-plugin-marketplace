/**
 * 页面外壳：返回、标题、状态、工具栏、页签、内容区、Toast 与抽屉 / 对话框。
 */

import {
  Button,
  IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type React from 'react'

import { h } from '../element.ts'
import { fill } from '../i18n.ts'
import type { AppContext } from '../page-context.ts'
import { routeHash } from '../routing.ts'
import type { JobView, WorkflowTab } from '../types.ts'
import { renderAttachmentDrawer } from './attachments.ts'
import { renderDefinitionDrawer } from './definition-drawer.ts'
import { type DetailTab, DetailTabs } from './detail-tabs.ts'
import { renderJobDetail } from './job-detail.ts'
import { renderNewJobDialog } from './new-job-dialog.ts'
import { renderNodeTasksDrawer } from './node-tasks-drawer.ts'
import { ConfirmButton, renderAvailabilityNotice, renderStatusTag } from './parts.ts'
import { renderRestartDialog } from './restart-dialog.ts'
import { renderTaskDrawer } from './task-drawer.ts'
import { renderWorkflowDefinition } from './workflow-definition.ts'
import { renderWorkflowJobs } from './workflow-jobs.ts'
import { renderWorkflowList } from './workflow-list.ts'
import { renderWorkflowTypes } from './workflow-types.ts'

/** 页面标题与副标题。 */
function pageHeading(page: AppContext): { title: string; subtitle: string } {
  const { t, state } = page
  const route = state.route
  if (route.kind === 'workflows') return { title: '', subtitle: '' }
  if (route.kind === 'workflow') {
    return {
      title: state.workflow.data?.workflow?.name ?? route.workflowId,
      subtitle: '',
    }
  }
  const job = state.job.data?.job
  const version = typeof job?.workflowVersion === 'number' ? ` · v${job.workflowVersion}` : ''
  const seq = typeof job?.seq === 'number' ? fill(t, 'jobSeq', { seq: job.seq }) : ''
  const title = typeof job?.title === 'string' ? job.title.trim() : ''
  const workflow = `${job?.workflowName ?? ''}${version}`
  return {
    title: title !== '' ? title : seq !== '' ? seq : t('jobTitle'),
    subtitle: title === '' ? workflow : [seq, workflow].filter((part) => part !== '').join(' · '),
  }
}

/**
 * 页面外壳。
 *
 * @param page
 * @returns React 元素
 */
export function renderPage(page: AppContext): React.ReactElement {
  const { t, state, actions } = page
  const route = state.route
  const heading = pageHeading(page)
  const workflowStatus = state.workflow.data?.workflow?.status
  const jobStatus = state.job.data?.job?.status
  const live = jobStatus === 'running'
  const retired = route.kind === 'workflow' && workflowStatus === 'retired'
  const workflowAvailability = state.workflow.data?.workflow?.availability
  const jobAvailability = state.job.data?.availability
  const availability = route.kind === 'job' ? jobAvailability : workflowAvailability
  const unavailable = availability?.available === false
  const workflowAvailable =
    workflowStatus !== undefined && workflowStatus !== 'retired' && !unavailable

  const tabs: [DetailTab, ...DetailTab[]] | null =
    route.kind === 'workflow'
      ? [
          {
            value: 'jobs',
            label: t('jobsTab'),
            id: 'workflow-tab-jobs',
            panelId: 'workflow-panel-jobs',
          },
          {
            value: 'definition',
            label: t('definitionTab'),
            id: 'workflow-tab-definition',
            panelId: 'workflow-panel-definition',
          },
          {
            value: 'types',
            label: t('taskTypesTab'),
            id: 'workflow-tab-types',
            panelId: 'workflow-panel-types',
          },
        ]
      : route.kind === 'job'
        ? [
            {
              value: 'overview',
              label: t('overviewTab'),
              id: 'workflow-tab-overview',
              panelId: 'workflow-panel-overview',
            },
            {
              value: 'flow',
              label: t('flowTab'),
              id: 'workflow-tab-flow',
              panelId: 'workflow-panel-flow',
            },
            {
              value: 'board',
              label: t('boardTab'),
              id: 'workflow-tab-board',
              panelId: 'workflow-panel-board',
            },
            {
              value: 'outputs',
              label: t('outputsTab'),
              id: 'workflow-tab-outputs',
              panelId: 'workflow-panel-outputs',
            },
          ]
        : null
  const activeTab = route.kind === 'workflow' ? route.tab : route.kind === 'job' ? route.view : ''
  /** 结构图与实时流程是整块画布：画布撑满正文，图例固定在底部。 */
  const graphView =
    (route.kind === 'workflow' && route.tab === 'definition') ||
    (route.kind === 'job' && route.view === 'flow')
  /** 任务类型页是左右两栏：列表与详情各自滚动，不让整页跟着滚。 */
  const typesView = route.kind === 'workflow' && route.tab === 'types'

  const toolbar: React.ReactNode[] = []
  if (route.kind === 'workflow') {
    if (retired) {
      toolbar.push(
        h(
          Button,
          {
            key: 'enable',
            variant: 'primary',
            size: 'sm',
            className: 'buka-workflows-toolbarButton',
            onClick: () => void actions.setWorkflowEnabled(true),
            disabled: state.busy === 'workflow-status',
          },
          t('enableWorkflow'),
        ),
      )
    } else {
      toolbar.push(
        h(
          Button,
          {
            key: 'new-job',
            variant: 'primary',
            size: 'sm',
            className: 'buka-workflows-toolbarButton',
            onClick: actions.openNewJob,
            disabled: !workflowAvailable,
          },
          t('newJob'),
        ),
      )
    }
  }
  if (route.kind === 'job') {
    toolbar.push(
      h(ConfirmButton, {
        key: 'cancel-job',
        label: t('cancelJob'),
        confirmLabel: t('cancelJobConfirmAction'),
        cancelLabel: t('cancel'),
        confirmText: t('cancelJobConfirm'),
        onConfirm: () => void actions.cancelJob(),
        disabled: state.busy === 'cancel-job' || jobStatus !== 'running',
      }),
    )
    // 归档会把作业创建的全部会话收进归档区：跑着的作业不允许归档。
    toolbar.push(
      h(ConfirmButton, {
        key: 'archive-job',
        label: t('archiveJob'),
        confirmLabel: t('archiveJobConfirmAction'),
        cancelLabel: t('cancel'),
        confirmText: t('archiveJobConfirm'),
        onConfirm: () => void actions.archiveJob(),
        // 作业详情还没加载（状态未知）或还在跑时不提供归档。
        disabled:
          state.busy === 'archive-job' || jobStatus === undefined || jobStatus === 'running',
      }),
    )
  }
  toolbar.push(
    h(
      Button,
      {
        key: 'refresh',
        variant: 'outline',
        size: 'sm',
        className: 'buka-workflows-toolbarButton',
        icon: h(IconRefreshOutlineRegular, { size: 13 }),
        onClick: actions.refresh,
      },
      t('refresh'),
    ),
  )
  if (route.kind === 'workflow' && !retired && workflowStatus !== undefined) {
    toolbar.push(
      h(
        Button,
        {
          key: 'disable',
          variant: 'outline',
          size: 'sm',
          className: 'buka-workflows-toolbarButton',
          onClick: () => void actions.setWorkflowEnabled(false),
          disabled: state.busy === 'workflow-status',
        },
        t('disableWorkflow'),
      ),
    )
  }

  const body =
    route.kind === 'workflows'
      ? renderWorkflowList(page)
      : route.kind === 'workflow'
        ? route.tab === 'definition'
          ? renderWorkflowDefinition(page)
          : route.tab === 'types'
            ? renderWorkflowTypes(page)
            : renderWorkflowJobs(page)
        : renderJobDetail(page)

  const toolbarNode = h('div', { className: 'buka-workflows-toolbar' }, ...toolbar)
  const titleGroup = h(
    'div',
    { className: 'buka-workflows-titleGroup' },
    h(
      'button',
      {
        type: 'button',
        className: 'buka-workflows-back',
        title: t('back'),
        'aria-label': t('back'),
        onClick: route.kind === 'workflow' ? actions.backToWorkflows : actions.backToWorkflow,
      },
      h(IconChevronRightOutlineRegular, { size: 13 }),
    ),
    h('h1', { className: 'buka-workflows-title' }, heading.title),
    route.kind === 'workflow' && retired ? renderStatusTag(t, workflowStatus, 'workflow') : null,
    route.kind === 'workflow' && unavailable
      ? h(
          'span',
          { className: 'buka-workflows-titleMeta' },
          h('span', { className: 'buka-workflows-unavailableTag' }, t('workerUnavailable')),
        )
      : null,
    route.kind === 'job' && unavailable
      ? h(
          'span',
          { className: 'buka-workflows-titleMeta' },
          h('span', { className: 'buka-workflows-unavailableTag' }, t('workerUnavailable')),
        )
      : null,
    route.kind === 'job'
      ? h(
          'span',
          { className: 'buka-workflows-titleMeta' },
          h('span', { className: 'buka-workflows-titleSub' }, heading.subtitle),
          renderStatusTag(t, jobStatus, 'job'),
          live ? h(StateDot, { state: 'ongoing' }) : null,
        )
      : null,
  )
  const tabsNode =
    tabs === null
      ? null
      : h(DetailTabs, {
          label: route.kind === 'workflow' ? t('workflowTabsAria') : t('jobTabsAria'),
          value: activeTab,
          onChange: (value: string) => {
            if (route.kind === 'workflow') actions.setWorkflowTab(value as WorkflowTab)
            else if (route.kind === 'job') actions.setJobView(value as JobView)
          },
          items: tabs,
        })

  return h(
    'div',
    {
      className: `buka-workflows-page${graphView ? ' is-graph' : ''}${typesView ? ' is-types' : ''}`,
    },
    h(
      'header',
      { className: 'buka-workflows-head' },
      h(
        'div',
        { className: 'buka-workflows-headInner' },
        route.kind === 'workflows'
          ? // 列表页是首页：顶部两个页签就是这一屏的标题，操作按钮在页签带右侧。
            h(
              'div',
              { className: 'buka-workflows-bar' },
              h('div', { className: 'buka-workflows-barTabs' }, page.topTabs),
              toolbarNode,
            )
          : // 详情页独立页头：返回 / 标题 / 状态与操作同一行，页内页签单独一行；
            // 首页的「工作流 / 执行者」页签只留在列表页，不再压在详情页上方。
            h('div', { className: 'buka-workflows-titleRow' }, titleGroup, toolbarNode),
        tabsNode,
      ),
    ),
    h(
      'div',
      {
        key: routeHash(route),
        className: `buka-workflows-body${graphView ? ' is-graph' : ''}${typesView ? ' is-types' : ''}`,
      },
      renderAvailabilityNotice(page, availability),
      body,
    ),
    renderNewJobDialog(page),
    renderRestartDialog(page),
    renderDefinitionDrawer(page),
    renderNodeTasksDrawer(page),
    renderTaskDrawer(page),
    renderAttachmentDrawer(page),
    state.notice === null
      ? null
      : h(Toast, {
          key: state.notice.seq,
          text: state.notice.text,
          ...(state.notice.kind === 'success' ? { tone: 'success' as const } : {}),
          ...(state.notice.kind === 'success' ? {} : { icon: h(IconWarningOutlineRegular, {}) }),
          holdMs: 3200,
          onDone: actions.dismissNotice,
        }),
  )
}
