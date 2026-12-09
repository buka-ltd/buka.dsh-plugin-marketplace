/**
 * workflows 领域层单测：状态机、v4 定义校验、storageDomain 存储与 per-job 队列。
 *
 * 直接 import TS 源码（Node 24 原样跑 TS）；存储用内存版 domain 实现，
 * 不依赖宿主。运行：
 *
 *   node --test test/workflows-core.test.mjs
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  channelAllowsType,
  findChannel,
  findPosition,
  findTaskType,
  validateWorkflowDefinition,
} from '../plugins/workflows/src/definition/index.ts'
import { START_TASK_ID } from '../plugins/workflows/src/domain/ids.ts'
import {
  assertJobTransition,
  assertTaskTransition,
  canTransitionJob,
  canTransitionTask,
  isOpenTaskStatus,
  isTerminalJobStatus,
  isTerminalTaskStatus,
  JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  TERMINAL_TASK_STATUSES,
} from '../plugins/workflows/src/domain/status.ts'
import { assertRobotContent, buildInitialTasks } from '../plugins/workflows/src/engine/tasks.ts'
import { worktreeToolAvailable } from '../plugins/workflows/src/engine/worktree.ts'
import { writeWorkflowVersionFile } from '../plugins/workflows/src/store/dirs.ts'
import { WorkflowStore } from '../plugins/workflows/src/store/index.ts'
import { toV7, toV9 } from './workflows-fixture-v7.mjs'

// ---------------------------------------------------------------------------
// fixture：spec §5.7 的「研发交付」工作流与 workers 登记
// ---------------------------------------------------------------------------

/** workers 目录：四个 agent、一个助理、一个 program（clock）；键是标识符。 */
function sampleWorkers() {
  return new Map(
    [
      { id: '产品经理', name: '', driver: 'agent' },
      { id: '软件工程师', name: '', driver: 'agent' },
      { id: '质量保障工程师', name: '', driver: 'agent' },
      { id: '发布工程师', name: '', driver: 'agent' },
      // 助理不是执行者身上的标记：这里不给它任何额外字段。
      { id: '沟通助理', name: '', driver: 'agent' },
      { id: 'clock', name: '', driver: 'robot', program: 'clock' },
      { id: 'engine', name: '引擎', driver: 'robot', program: 'engine' },
    ].map((worker) => [worker.id, worker]),
  )
}

/** 研发交付定义（v6；approve 补了一条到 deploy 的通道，满足「每个岗位都能到达 end」）。 */
function sampleSource() {
  return {
    version: 6,
    name: '研发交付',
    description: '需求 → 研发 / 测试准备 → 验证 → 审批 → 发布',
    budgets: { maxTasks: 200, maxDurationHours: 72 },
    start: {
      task: {
        payload: {
          type: 'object',
          properties: { request: { type: 'string' } },
          required: ['request'],
          additionalProperties: false,
        },
        output: {
          type: 'object',
          properties: { requirement: { type: 'string' }, acceptance: { type: 'string' } },
          required: ['requirement'],
          additionalProperties: false,
        },
      },
      next: [
        {
          channel: 'start.need',
          type: 'need.analyze',
          payload: { focus: '{{start.output.requirement}}' },
          dependsOn: ['$start'],
        },
      ],
    },
    end: {
      task: {
        payload: {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
      },
    },
    positions: [
      {
        id: 'need',
        label: '需求',
        executor: { kind: 'worker', id: '产品经理' },
        taskTypes: [
          {
            id: 'need.analyze',
            label: '需求拆解',
            payload: {
              type: 'object',
              properties: { focus: { type: 'string' } },
              required: ['focus'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: { requirement: { type: 'string' } },
              required: ['requirement'],
              additionalProperties: false,
            },
          },
        ],
      },
      {
        id: 'dev',
        label: '研发',
        executor: { kind: 'worker', name: '软件工程师' },
        taskTypes: [
          {
            id: 'dev.implement',
            label: '开发',
            payload: {
              type: 'object',
              properties: { requirement: { type: 'string' } },
              required: ['requirement'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: { summary: { type: 'string' } },
              required: ['summary'],
              additionalProperties: false,
            },
          },
          {
            id: 'dev.rework',
            label: '返工',
            payload: {
              type: 'object',
              properties: { summary: { type: 'string' } },
              required: ['summary'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: { summary: { type: 'string' } },
              required: ['summary'],
              additionalProperties: false,
            },
          },
        ],
      },
      {
        id: 'qa',
        label: '测试',
        executor: { kind: 'worker', name: '质量保障工程师' },
        taskTypes: [
          {
            id: 'qa.prepare',
            label: '测试准备',
            payload: { type: 'object' },
            output: { type: 'object' },
          },
          {
            id: 'qa.verify',
            label: '验证',
            payload: {
              type: 'object',
              properties: { focus: { type: 'string' } },
              required: ['focus'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: {
                result: { type: 'string', enum: ['pass', 'fail'] },
                summary: { type: 'string' },
              },
              required: ['result', 'summary'],
              additionalProperties: false,
            },
          },
        ],
      },
      {
        id: 'approve',
        label: '发布审批',
        executor: { kind: 'human' },
        taskTypes: [
          {
            id: 'approve.release',
            label: '批准发布',
            assistant: '沟通助理',
            payload: {
              type: 'object',
              properties: { summary: { type: 'string' } },
              required: ['summary'],
              additionalProperties: false,
            },
            output: {
              type: 'object',
              properties: {
                approved: { type: 'string', enum: ['yes', 'no'] },
                note: { type: 'string' },
              },
              required: ['approved'],
              additionalProperties: false,
            },
          },
        ],
      },
      {
        id: 'deploy',
        label: '发布',
        executor: { kind: 'worker', name: '发布工程师' },
        taskTypes: [
          {
            id: 'deploy.run',
            label: '发布',
            payload: {
              type: 'object',
              properties: { summary: { type: 'string' } },
              required: ['summary'],
              additionalProperties: false,
            },
            output: { type: 'object' },
          },
        ],
      },
    ],
    channels: [
      { id: 'start.need', label: '受理', from: 'start', to: 'need' },
      { id: 'need.dev', label: '排期开发', from: 'need', to: 'dev' },
      { id: 'need.qa.prepare', label: '测试准备', from: 'need', to: 'qa', types: ['qa.prepare'] },
      { id: 'dev.qa.verify', label: '提测', from: 'dev', to: 'qa', types: ['qa.verify'] },
      {
        id: 'qa.dev.rework',
        label: '返工',
        from: 'qa',
        to: 'dev',
        types: ['dev.rework'],
        back: true,
      },
      { id: 'qa.approve', label: '送审', from: 'qa', to: 'approve', types: ['approve.release'] },
      { id: 'qa.deploy', label: '直达发布', from: 'qa', to: 'deploy', types: ['deploy.run'] },
      {
        id: 'approve.deploy',
        label: '批准发布',
        from: 'approve',
        to: 'deploy',
        types: ['deploy.run'],
      },
      { id: 'deploy.end', label: '交付', from: 'deploy', to: 'end' },
    ],
  }
}

/** 研发交付 v9 定义（当前格式）。 */
function sampleDefinition() {
  return toV9(sampleSource())
}

/** 研发交付 v7 旧定义（作业快照兼容测试用）。 */
function legacyDefinition() {
  return toV7(sampleSource())
}

// ---------------------------------------------------------------------------
// 内存版 storageDomain：与真实 KvTable 的读 / 写 / 原子 update 语义一致
// ---------------------------------------------------------------------------

/** 一张内存表。 */
class FakeTable {
  constructor() {
    this.map = new Map()
    /** 每次写递增，测试用来观察写入顺序。 */
    this.writeCount = 0
  }

  get(key) {
    return this.map.get(key)
  }

  entries() {
    return this.map.entries()
  }

  keys() {
    return this.map.keys()
  }

  get size() {
    return this.map.size
  }

  async put(key, value) {
    this.writeCount += 1
    this.map.set(key, value)
  }

  async delete(key) {
    this.writeCount += 1
    return this.map.delete(key)
  }

  async deleteMany(keys) {
    let removed = 0
    for (const key of keys) {
      if (this.map.delete(key)) removed += 1
    }
    this.writeCount += 1
    return removed
  }

  async update(key, fn) {
    if (!this.map.has(key)) throw new Error(`missing-key: ${key}`)
    const next = fn(this.map.get(key))
    this.writeCount += 1
    this.map.set(key, next)
    return next
  }
}

/** 域的内存实现。 */
class FakeDomain {
  constructor() {
    this.name = 'buka_workflow'
    this.tables = {
      workflows: new FakeTable(),
      jobs: new FakeTable(),
      tasks: new FakeTable(),
      attempts: new FakeTable(),
      attachments: new FakeTable(),
    }
    this.closed = false
  }

  table(name) {
    const table = this.tables[name]
    if (table === undefined) throw new Error(`no table ${name}`)
    return table
  }

  async close() {
    this.closed = true
  }
}

/** 建一个临时数据目录。 */
async function makeDataDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'buka-workflows-store-'))
}

/** 建一个接好内存域的 store。 */
async function makeStore() {
  const dataDir = await makeDataDir()
  const domain = new FakeDomain()
  const store = new WorkflowStore({ domain, dataDir })
  await store.init()
  return { store, domain, dataDir }
}

/** 深拷贝（JSON 化，测试 fixture 都是 JSON）。 */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/** 一条作业记录的最小形状；定义可选（落盘时由 store 剥离）。 */
function jobFixture(overrides = {}) {
  return {
    id: 'job-1',
    seq: 1,
    workflowId: 'wf-1',
    workflowVersion: 1,
    workflowName: '研发交付',
    workflowDescription: '',
    status: 'running',
    starter: { kind: 'human' },
    input: {},
    delivery: { kind: 'starter' },
    inputSummary: '',
    error: null,
    createdAt: 't',
    updatedAt: 't',
    finishedAt: null,
    ...overrides,
  }
}

/** 在 fixture 上做一次修改，返回新定义。 */
function mutate(change) {
  const definition = sampleDefinition()
  change(definition)
  return definition
}

/** 断言某条校验错误存在。 */
function expectIssue(result, pathPattern, messagePattern) {
  assert.equal(result.ok, false, 'definition should be rejected')
  const matched = result.issues.some(
    (issue) => pathPattern.test(issue.path) && messagePattern.test(issue.message),
  )
  assert.ok(
    matched,
    `expected an issue matching ${pathPattern} / ${messagePattern}, got:\n${JSON.stringify(result.issues, null, 2)}`,
  )
}

/** 断言定义被接受。 */
function expectOk(result) {
  assert.equal(
    result.ok,
    true,
    `expected a valid definition, got:\n${JSON.stringify(result.issues ?? [], null, 2)}`,
  )
  return result.definition
}

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

const EXPECTED_TASK_TRANSITIONS = {
  pending: ['ready', 'blocked', 'cancelled'],
  ready: ['running', 'completed', 'blocked', 'cancelled'],
  running: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: ['ready', 'cancelled'],
  // 引擎重启失败作业时用 blocked / cancelled -> pending；人主动取消的
  // 任务在重启时保持 cancelled（靠终止时写入的 error 区分）。
  blocked: ['cancelled', 'pending'],
  cancelled: ['pending'],
}

test('engine: worktree capability needs both the service and the model tool', () => {
  const context = (tools, worktrees) => ({
    get(name) {
      if (name === 'tools') return tools
      if (name === 'worktrees') return worktrees
      return undefined
    },
  })
  const registeredTool = { get: () => ({ name: 'create_worktree' }) }
  const service = { create() {} }

  assert.equal(worktreeToolAvailable(context(registeredTool, service)), true)
  assert.equal(
    worktreeToolAvailable(context({ get: () => undefined }, service)),
    false,
    'the service alone cannot be called by the executor',
  )
  assert.equal(
    worktreeToolAvailable(context(registeredTool, undefined)),
    false,
    'the tool alone has no worktree runtime behind it',
  )
  assert.equal(worktreeToolAvailable({}), false)
  assert.equal(worktreeToolAvailable(undefined), false)
  assert.equal(
    worktreeToolAvailable({
      get() {
        throw new Error('boom')
      },
    }),
    false,
    'a broken probe degrades to unavailable',
  )
})

test('domain: task status transitions match the state machine', () => {
  for (const [from, allowed] of Object.entries(EXPECTED_TASK_TRANSITIONS)) {
    for (const to of Object.keys(EXPECTED_TASK_TRANSITIONS)) {
      assert.equal(
        canTransitionTask(from, to),
        allowed.includes(to),
        `${from} -> ${to} should be ${allowed.includes(to) ? 'legal' : 'illegal'}`,
      )
    }
  }
  assert.doesNotThrow(() => assertTaskTransition('task-1', 'ready', 'running'))
  assert.throws(
    () => assertTaskTransition('task-1', 'completed', 'running'),
    /illegal status transition/,
  )
  assert.throws(
    () => assertTaskTransition('task-1', 'pending', 'running'),
    /illegal status transition/,
  )
})

test('domain: terminal helpers', () => {
  for (const status of TERMINAL_TASK_STATUSES) assert.equal(isTerminalTaskStatus(status), true)
  assert.equal(isTerminalTaskStatus('running'), false)
  assert.equal(isOpenTaskStatus('ready'), true)
  assert.equal(isOpenTaskStatus('completed'), false)
  for (const status of TERMINAL_JOB_STATUSES) assert.equal(isTerminalJobStatus(status), true)
  assert.equal(isTerminalJobStatus('running'), false)
  for (const from of JOB_STATUSES) {
    for (const to of JOB_STATUSES) {
      // 唯一新增的转换：失败作业由人显式重启（ADR 0023）。
      const expected =
        (from === 'running' && to !== 'running') || (from === 'failed' && to === 'running')
      assert.equal(canTransitionJob(from, to), expected)
    }
  }
  assert.doesNotThrow(() => assertJobTransition('job-1', 'running', 'completed'))
  assert.doesNotThrow(() => assertJobTransition('job-1', 'failed', 'running'))
  assert.throws(() => assertJobTransition('job-1', 'completed', 'running'))
})

// ---------------------------------------------------------------------------
// 定义校验
// ---------------------------------------------------------------------------

test('definition: accepts the v9 研发交付 reference workflow', () => {
  const result = validateWorkflowDefinition(sampleDefinition(), { workers: sampleWorkers() })
  const definition = expectOk(result)
  assert.equal(definition.version, 9)
  assert.equal(definition.name, '研发交付')
  assert.equal(definition.positions.length, 5)
  assert.equal(definition.channels.length, 9)
  assert.equal(definition.budgets.maxTasks, 200)
  assert.equal(definition.start.next.length, 1)
  assert.equal(definition.start.next[0].channel, 'start.need')
  assert.deepEqual(definition.start.next[0].content, { focus: '{{content.requirement}}' })
  assert.equal(findPosition(definition, 'dev')?.executor.id, '软件工程师')
  assert.equal(findTaskType(definition, 'qa.verify')?.label, '验证')
  assert.equal(findChannel(definition, 'qa.dev.rework')?.back, true)
  assert.equal(findChannel(definition, 'qa.dev.rework')?.label, '返工')
  assert.equal(channelAllowsType(findChannel(definition, 'qa.dev.rework'), 'dev.rework'), true)
  assert.equal(channelAllowsType(findChannel(definition, 'qa.dev.rework'), 'qa.verify'), false)
  const approve = findPosition(definition, 'approve')
  assert.equal(approve?.executor.kind, 'human')
  assert.equal(approve?.taskTypes[0].assistant, '沟通助理')
})

test('definition: a v9 task type definition may reference declared task content', () => {
  const result = validateWorkflowDefinition(
    mutate((d) => {
      const dev = d.positions.find((position) => position.id === 'dev')
      dev.taskTypes[0].definition = '需求：{{content.requirement}}\n\n{{content}}'
    }),
    { workers: sampleWorkers() },
  )
  const definition = expectOk(result)
  assert.equal(
    findTaskType(definition, 'dev.implement')?.definition,
    '需求：{{content.requirement}}\n\n{{content}}',
  )
})

test('definition: optional paths must be marked with ?', () => {
  const withOptional = (change) =>
    mutate((d) => {
      const dev = d.positions.find((position) => position.id === 'dev')
      dev.taskTypes[0].content.properties.remark = { type: 'string' }
      dev.taskTypes[0].content.properties.detail = {
        type: 'object',
        properties: { note: { type: 'string' } },
      }
      change(dev.taskTypes[0])
    })
  const workers = sampleWorkers()

  expectOk(
    validateWorkflowDefinition(
      withOptional((taskType) => {
        taskType.definition = '备注：{{content.remark?}}'
      }),
      { workers },
    ),
  )
  expectOk(
    validateWorkflowDefinition(
      withOptional((taskType) => {
        taskType.definition = '细节：{{content.detail.note?}}'
      }),
      { workers },
    ),
  )
  // 必填路径写 ? 不报错：作者显式选择缺失时渲染空串。
  expectOk(
    validateWorkflowDefinition(
      withOptional((taskType) => {
        taskType.definition = '需求：{{content.requirement?}}'
      }),
      { workers },
    ),
  )

  expectIssue(
    validateWorkflowDefinition(
      withOptional((taskType) => {
        taskType.definition = '备注：{{content.remark}}'
      }),
      { workers },
    ),
    /positions\[1\]\.taskTypes\[0\]\.definition/u,
    /passes through optional fields.*\{\{content\.remark\?\}\}/u,
  )
  expectIssue(
    validateWorkflowDefinition(
      withOptional((taskType) => {
        taskType.definition = '细节：{{content.detail.note}}'
      }),
      { workers },
    ),
    /positions\[1\]\.taskTypes\[0\]\.definition/u,
    /passes through optional fields.*\{\{content\.detail\.note\?\}\}/u,
  )
})

test('definition: rejects undeclared and non-content template paths', () => {
  const workers = sampleWorkers()
  const withDefinition = (text) =>
    mutate((d) => {
      d.positions.find((position) => position.id === 'dev').taskTypes[0].definition = text
    })

  expectIssue(
    validateWorkflowDefinition(withDefinition('{{content.nope}}'), { workers }),
    /positions\[1\]\.taskTypes\[0\]\.definition/u,
    /is not declared in the task type content schema/u,
  )
  for (const text of ['{{input.reason}}', '{{nodes.dev.text}}', '{{goal}}']) {
    expectIssue(
      validateWorkflowDefinition(withDefinition(text), { workers }),
      /positions\[1\]\.taskTypes\[0\]\.definition/u,
      /must reference content or content\.<path>/u,
    )
  }
  expectIssue(
    validateWorkflowDefinition(withDefinition('{{content.}}'), { workers }),
    /positions\[1\]\.taskTypes\[0\]\.definition/u,
    /invalid template path/u,
  )
})

test('definition: a task type without a content schema cannot reference content fields', () => {
  const result = validateWorkflowDefinition(
    mutate((d) => {
      const dev = d.positions.find((position) => position.id === 'dev')
      delete dev.taskTypes[0].content
      dev.taskTypes[0].definition = '{{content.requirement}}'
    }),
    { workers: sampleWorkers() },
  )
  expectIssue(result, /positions\[1\]\.taskTypes\[0\]\.definition/u, /declares no content schema/u)
})

test('definition: v8 is no longer accepted and is reported as outdated', () => {
  expectIssue(
    validateWorkflowDefinition(
      mutate((d) => {
        d.version = 8
      }),
      { workers: sampleWorkers() },
    ),
    /^version$/u,
    /must be 9/u,
  )
})

test('definition: allows parallel channels between the same pair and overlapping types', () => {
  const result = validateWorkflowDefinition(
    mutate((d) => {
      d.channels.push({
        id: 'dev.qa.urgent',
        label: '加急提测',
        from: 'dev',
        to: 'qa',
        types: ['qa.verify'],
      })
    }),
    { workers: sampleWorkers() },
  )
  const definition = expectOk(result)
  assert.equal(definition.channels.length, 10)
  assert.equal(findChannel(definition, 'dev.qa.urgent')?.label, '加急提测')
})

test('definition: rejects structural and identity errors', () => {
  const workers = sampleWorkers()
  const cases = [
    [mutate((d) => (d.version = 7)), /^version$/, /must be 9/],
    [mutate((d) => (d.positions = [])), /^positions$/, /non-empty array/],
    [
      mutate((d) => d.positions.push(clone(d.positions[0]))),
      /positions\[5\]\.id/,
      /duplicate position id/,
    ],
    [
      mutate((d) => {
        d.positions[0].id = 'start'
      }),
      /positions\[0\]\.id/,
      /reserved/,
    ],
    [
      mutate((d) => {
        d.positions[0].executor = { kind: 'worker', id: '不存在' }
      }),
      /positions\[0\]\.executor\.id/,
      /unknown worker identifier/,
    ],
    [
      mutate((d) => {
        d.positions[1].taskTypes[0].id = 'qa.verify'
      }),
      /positions\[[0-9]+\]\.taskTypes\[[0-9]+\]\.id/,
      /duplicate task type id/,
    ],
    [
      mutate((d) => {
        d.positions[1].taskTypes[0].content.type = 'object'
        d.positions[1].taskTypes[0].content.unknownKeyword = true
      }),
      /positions\[1\]\.taskTypes\[0\]\.content\.unknownKeyword/,
      /not a supported JSON Schema keyword/,
    ],
    [
      mutate((d) => {
        d.positions[1].taskTypes[0].actions = []
      }),
      /positions\[1\]\.taskTypes\[0\]\.actions/,
      /only valid on human positions/,
    ],
    [
      mutate((d) => {
        d.positions[1].taskTypes[0].assistant = '沟通助理'
      }),
      /positions\[1\]\.taskTypes\[0\]\.assistant/,
      /only valid on human positions/,
    ],
    [
      mutate((d) => {
        d.positions[3].taskTypes[0].assistant = '不存在'
      }),
      /positions\[3\]\.taskTypes\[0\]\.assistant/,
      /unknown assistant worker identifier/,
    ],
    [
      mutate((d) => {
        d.positions[3].taskTypes[0].plan = true
      }),
      /positions\[3\]\.taskTypes\[0\]\.plan/,
      /only valid for agent positions/,
    ],
    [
      mutate((d) => (d.start.content = { type: 'string' })),
      /start\.content\.type/,
      /must be "object"/,
    ],
  ]
  for (const [definition, pathPattern, messagePattern] of cases) {
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

test('definition: rejects unknown fields, reserved type ids and the engine executor', () => {
  const workers = sampleWorkers()
  const cases = [
    [
      mutate((d) => {
        d.extra = true
      }),
      /^extra$/u,
      /unexpected field/u,
    ],
    [
      mutate((d) => {
        d.start.actions = []
      }),
      /^start\.actions$/u,
      /unexpected field/u,
    ],
    [
      mutate((d) => {
        d.end.worktree = 'create'
      }),
      /^end\.worktree$/u,
      /unexpected field/u,
    ],
    [
      mutate((d) => {
        d.positions[0].taskTypes[0].workTree = 'guard'
      }),
      /positions\[0\]\.taskTypes\[0\]\.workTree/u,
      /unexpected field/u,
    ],
    [
      mutate((d) => {
        d.positions[0].taskTypes[0].id = 'start'
      }),
      /positions\[0\]\.taskTypes\[0\]\.id/u,
      /reserved/u,
    ],
    [
      mutate((d) => {
        d.positions[0].executor = { kind: 'worker', id: 'engine' }
      }),
      /positions\[0\]\.executor\.id/u,
      /start node/u,
    ],
  ]
  for (const [definition, pathPattern, messagePattern] of cases) {
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

test('definition: task content may be a string, a form must stay an object', () => {
  const workers = sampleWorkers()
  const definition = mutate((d) => {
    d.positions[1].taskTypes[0].content = { type: 'string' }
    d.end.content = { type: 'string' }
  })
  const ok = validateWorkflowDefinition(definition, { workers })
  assert.equal(ok.ok, true)
  assert.equal(ok.definition.positions[1].taskTypes[0].content?.type, 'string')

  const badForm = mutate((d) => {
    d.positions[3].taskTypes[0].actions = [
      { id: 'go', label: '走', input: { type: 'string' }, creates: [] },
    ]
  })
  expectIssue(
    validateWorkflowDefinition(badForm, { workers }),
    /actions\[0\]\.input\.type/,
    /must be "object"/,
  )
})

test('definition: rejects channel, cycle and reachability errors', () => {
  const workers = sampleWorkers()
  const cases = [
    [
      mutate((d) =>
        d.channels.push({ id: 'dev.nobody', label: '未知', from: 'dev', to: 'nobody' }),
      ),
      /channels\[9\]\.to/,
      /unknown node/,
    ],
    [
      mutate((d) => d.channels.push({ id: 'end.dev', label: '反向', from: 'end', to: 'dev' })),
      /channels\[9\]\.from/,
      /end node cannot dispatch/,
    ],
    [
      mutate((d) =>
        d.channels.push({ id: 'dev.start', label: '回到开始', from: 'dev', to: 'start' }),
      ),
      /channels\[9\]\.to/,
      /start node cannot receive/,
    ],
    [
      mutate((d) => d.channels.push({ id: 'qa.dev.rework', label: '重复', from: 'dev', to: 'qa' })),
      /channels\[9\]\.id/,
      /duplicate channel id/,
    ],
    [
      mutate((d) => d.channels.push({ id: 'Bad Id', label: '坏 id', from: 'dev', to: 'qa' })),
      /channels\[9\]\.id/,
      /lowercase identifier/,
    ],
    [
      mutate((d) => d.channels.push({ id: 'dev.qa.blank', label: ' ', from: 'dev', to: 'qa' })),
      /channels\[9\]\.label/,
      /non-empty display label/,
    ],
    [
      mutate((d) =>
        d.channels.push({
          id: 'approve.qa',
          label: '退回',
          from: 'approve',
          to: 'qa',
          types: ['nope.type'],
        }),
      ),
      /channels\[9\]\.types\[0\]/,
      /not a task type of position "qa"/,
    ],
    [
      mutate((d) =>
        d.channels.push({ id: 'qa.end.extra', label: '交付', from: 'qa', to: 'end', types: ['x'] }),
      ),
      /channels\[9\]\.types/,
      /cannot whitelist types/,
    ],
    [
      mutate((d) => {
        delete d.channels[4].back
      }),
      /channels\[3\]\.back/,
      /no explicit back channel/,
    ],
    [
      mutate((d) => {
        d.channels[1].back = true
      }),
      /channels\[1\]\.back/,
      /does not close a cycle/,
    ],
    [
      mutate((d) => {
        d.channels.push({ id: 'qa.dev.rework.2', label: '返工二', from: 'qa', to: 'dev' })
      }),
      /channels\[9\]\.back/,
      /must agree on "back"/,
    ],
    [
      mutate((d) => {
        d.positions.push({
          id: 'orphan',
          label: '孤儿',
          executor: { kind: 'worker', id: '产品经理' },
          taskTypes: [{ id: 'orphan.task', label: '孤儿任务' }],
        })
        d.channels.push({ id: 'orphan.end', label: '孤儿交付', from: 'orphan', to: 'end' })
      }),
      /positions\.orphan/,
      /unreachable from the built-in start/,
    ],
    [
      mutate((d) => {
        d.channels = d.channels.filter((channel) => channel.from !== 'deploy')
      }),
      /positions\.deploy/,
      /cannot reach the built-in end node/,
    ],
    [
      mutate((d) => {
        d.channels = d.channels.filter((channel) => channel.to !== 'end')
      }),
      /^channels$/,
      /at least one position must have a channel into the built-in end node/,
    ],
  ]
  for (const [definition, pathPattern, messagePattern] of cases) {
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

test('definition: rejects start.next dependency and template errors', () => {
  const workers = sampleWorkers()
  const cases = [
    [
      mutate((d) => (d.start.next[0].channel = 'nope')),
      /start\.next\[0\]\.channel/,
      /unknown channel/,
    ],
    [
      mutate((d) => (d.start.next[0].channel = 'need.dev')),
      /start\.next\[0\]\.channel/,
      /starts at "need", not at "start"/,
    ],
    [
      mutate((d) => {
        d.channels.push({ id: 'start.end', label: '直接结束', from: 'start', to: 'end' })
        d.start.next[0].channel = 'start.end'
      }),
      /channels\[9\]\.from/,
      /cannot dispatch the end task/,
    ],
    [
      mutate((d) => (d.start.next[0].content = { focus: '{{task.abc.output.focus}}' })),
      /start\.next\[0\]\.content/,
      /must reference content.<path> or input.<path>/,
    ],
    [
      mutate((d) => (d.start.next[0].content = { focus: '{{content.missing}}' })),
      /start\.next\[0\]\.content/,
      /is not declared/,
    ],
    [
      mutate((d) => (d.start.next[0].content = {})),
      /start\.next\[0\]\.content\.focus/,
      /missing required field/,
    ],
  ]
  for (const [definition, pathPattern, messagePattern] of cases) {
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

test('definition: rejects budget and end contract errors', () => {
  const workers = sampleWorkers()
  const cases = [
    [mutate((d) => delete d.budgets), /^budgets$/, /must declare maxTasks/],
    [mutate((d) => (d.budgets.maxTasks = 0)), /budgets\.maxTasks/, /positive integer/],
    [
      mutate((d) => (d.budgets.maxDurationHours = -1)),
      /budgets\.maxDurationHours/,
      /positive number/,
    ],
    [mutate((d) => delete d.end), /^end$/, /built-in end node/],
    [
      mutate((d) => {
        d.end.content = { type: 'object', required: ['nope'] }
      }),
      /end\.content\.required\[0\]/,
      /not declared in properties/,
    ],
  ]
  for (const [definition, pathPattern, messagePattern] of cases) {
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

/** clock 机器人工作流：开始 → 等待（clock）→ 结束；任务内容带 `until`。 */
function sampleClockDefinition() {
  return {
    version: 9,
    name: '定时等待',
    budgets: { maxTasks: 10, maxDurationHours: 1 },
    start: {
      content: { type: 'object', properties: { request: { type: 'string' } } },
      next: [
        {
          channel: 'start.wait',
          type: 'wait.until',
          content: { until: '{{content.request}}' },
        },
      ],
    },
    end: { content: { type: 'object' } },
    positions: [
      {
        id: 'wait',
        label: '等待',
        executor: { kind: 'worker', id: 'clock' },
        taskTypes: [
          {
            id: 'wait.until',
            label: '等待到点',
            content: {
              type: 'object',
              properties: { until: { type: 'string' } },
              required: ['until'],
            },
          },
        ],
      },
    ],
    channels: [
      { id: 'start.wait', label: '开始等待', from: 'start', to: 'wait' },
      { id: 'wait.end', label: '等待结束', from: 'wait', to: 'end' },
    ],
  }
}

/** 机器人完成后创建：开始 → 等待（clock）→ 执行（人）→ 结束。 */
function robotCreatesDefinition() {
  return {
    version: 9,
    name: '到点执行',
    budgets: { maxTasks: 10, maxDurationHours: 24 },
    start: {
      content: {
        type: 'object',
        properties: { until: { type: 'string' } },
        required: ['until'],
      },
      next: [
        { channel: 'start.wait', type: 'wait.until', content: { until: '{{content.until}}' } },
      ],
    },
    end: { content: { type: 'object' } },
    positions: [
      {
        id: 'wait',
        label: '等待',
        executor: { kind: 'worker', id: 'clock' },
        taskTypes: [
          {
            id: 'wait.until',
            label: '等待到点',
            content: {
              type: 'object',
              properties: { until: { type: 'string' } },
              required: ['until'],
            },
            creates: [
              { channel: 'wait.run', type: 'run.task', content: { note: '{{content.until}}' } },
            ],
          },
        ],
      },
      {
        id: 'run',
        label: '执行',
        executor: { kind: 'human' },
        taskTypes: [
          {
            id: 'run.task',
            label: '执行',
            content: {
              type: 'object',
              properties: { note: { type: 'string' } },
              required: ['note'],
            },
          },
          { id: 'run.other', label: '另一个任务', content: { type: 'object' } },
        ],
      },
    ],
    channels: [
      { id: 'start.wait', label: '开始等待', from: 'start', to: 'wait' },
      { id: 'wait.run', label: '到点执行', from: 'wait', to: 'run' },
      { id: 'run.end', label: '完成', from: 'run', to: 'end' },
    ],
  }
}

test('definition: workers are valid executors', () => {
  expectOk(validateWorkflowDefinition(sampleClockDefinition(), { workers: sampleWorkers() }))
})

test('definition: robot positions must cover the program content contract', () => {
  const workers = sampleWorkers()
  const cases = [
    [
      (d) => delete d.positions[0].taskTypes[0].content,
      /positions\[0\]\.taskTypes\[0\]\.content$/,
      /robot "clock" \(program "clock"\) needs task content.*"until"/,
    ],
    [
      (d) => {
        d.positions[0].taskTypes[0].content = {
          type: 'object',
          properties: { until: { type: 'string' } },
        }
      },
      /positions\[0\]\.taskTypes\[0\]\.content\.required/,
      /must include "until"/,
    ],
    [
      (d) => {
        d.positions[0].taskTypes[0].content = { type: 'string' }
      },
      /positions\[0\]\.taskTypes\[0\]\.content\.type/,
      /must be "object"/,
    ],
  ]
  for (const [change, pathPattern, messagePattern] of cases) {
    const definition = sampleClockDefinition()
    change(definition)
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

test('definition: worktree is a three-value mode on agent task types', () => {
  const workers = sampleWorkers()
  for (const mode of ['guard', 'create']) {
    const definition = sampleDefinition()
    definition.positions[1].taskTypes[0].worktree = mode
    const validated = expectOk(validateWorkflowDefinition(definition, { workers }))
    assert.equal(
      findTaskType(validated, 'dev.implement')?.worktree,
      mode,
      `${mode} is kept on the normalized definition`,
    )
  }

  // none 与省略等价：不写入规范化定义。
  for (const raw of ['none', undefined, null]) {
    const definition = sampleDefinition()
    definition.positions[1].taskTypes[0].worktree = raw
    const normalized = expectOk(validateWorkflowDefinition(definition, { workers }))
    assert.equal(findTaskType(normalized, 'dev.implement')?.worktree, undefined)
  }

  // 布尔值、未知字符串、人岗位、机器人岗位都拒绝。
  const cases = [
    [
      (d) => (d.positions[1].taskTypes[0].worktree = true),
      /positions\[1\]\.taskTypes\[0\]\.worktree/,
      /must be "none", "guard", or "create"/,
    ],
    [
      (d) => (d.positions[1].taskTypes[0].worktree = 'yes'),
      /positions\[1\]\.taskTypes\[0\]\.worktree/,
      /must be "none", "guard", or "create"/,
    ],
    [
      (d) => (d.positions[3].taskTypes[0].worktree = 'guard'),
      /positions\[3\]\.taskTypes\[0\]\.worktree/,
      /only valid on agent positions/,
    ],
  ]
  for (const [change, pathPattern, messagePattern] of cases) {
    const candidate = sampleDefinition()
    change(candidate)
    expectIssue(validateWorkflowDefinition(candidate, { workers }), pathPattern, messagePattern)
  }

  const robot = sampleClockDefinition()
  robot.positions[0].taskTypes[0].worktree = 'create'
  expectIssue(
    validateWorkflowDefinition(robot, { workers }),
    /positions\[0\]\.taskTypes\[0\]\.executor/,
    /worktree requires an agent executor/,
  )
})

test('definition: concurrency is a positive integer on agent / robot task types', () => {
  const workers = sampleWorkers()
  const definition = sampleDefinition()
  definition.positions[1].taskTypes[0].concurrency = 2
  const normalized = expectOk(validateWorkflowDefinition(definition, { workers }))
  assert.equal(findTaskType(normalized, 'dev.implement')?.concurrency, 2)
  // 省略即 1：规范化定义里不补字段。
  assert.equal(findTaskType(normalized, 'dev.rework')?.concurrency, undefined)

  const clock = sampleClockDefinition()
  clock.positions[0].taskTypes[0].concurrency = 10
  assert.equal(
    findTaskType(expectOk(validateWorkflowDefinition(clock, { workers })), 'wait.until')
      ?.concurrency,
    10,
  )

  for (const value of [0, -1, 1.5, '2']) {
    const candidate = sampleDefinition()
    candidate.positions[1].taskTypes[0].concurrency = value
    expectIssue(
      validateWorkflowDefinition(candidate, { workers }),
      /positions\[1\]\.taskTypes\[0\]\.concurrency/,
      /positive integer/,
    )
  }

  // 人任务不占引擎额度：声明即错，避免作者以为它改变了人工任务的排队。
  const human = sampleDefinition()
  human.positions[3].taskTypes[0].concurrency = 2
  expectIssue(
    validateWorkflowDefinition(human, { workers }),
    /positions\[3\]\.taskTypes\[0\]\.concurrency/,
    /only valid for agent or robot positions/,
  )
})

test('definition: plan is a boolean switch and the old mode field is rejected', () => {
  const workers = sampleWorkers()
  const definition = sampleDefinition()
  definition.positions[1].taskTypes[0].plan = true
  assert.equal(
    findTaskType(expectOk(validateWorkflowDefinition(definition, { workers })), 'dev.implement')
      ?.plan,
    true,
  )

  for (const value of [false, null]) {
    const candidate = sampleDefinition()
    candidate.positions[1].taskTypes[0].plan = value
    assert.equal(
      findTaskType(expectOk(validateWorkflowDefinition(candidate, { workers })), 'dev.implement')
        ?.plan,
      undefined,
    )
  }

  const typed = sampleDefinition()
  typed.positions[1].taskTypes[0].plan = 'plan'
  expectIssue(
    validateWorkflowDefinition(typed, { workers }),
    /positions\[1\]\.taskTypes\[0\]\.plan/,
    /must be true or false/,
  )

  // ADR 0032：mode 改名为 plan，不保留别名；旧定义重新保存时报未知字段。
  const legacy = sampleDefinition()
  legacy.positions[1].taskTypes[0].mode = 'plan'
  expectIssue(
    validateWorkflowDefinition(legacy, { workers }),
    /positions\[1\]\.taskTypes\[0\]\.mode/,
    /unexpected field/,
  )

  const robot = sampleClockDefinition()
  robot.positions[0].taskTypes[0].plan = true
  expectIssue(
    validateWorkflowDefinition(robot, { workers }),
    /positions\[0\]\.taskTypes\[0\]\.executor/,
    /plan requires an agent executor/,
  )
})

test('definition: agentPreset is validated against the available presets', () => {
  const workers = sampleWorkers()
  const definition = sampleDefinition()
  definition.positions[1].taskTypes[0].agentPreset = 'ptc'
  const normalized = expectOk(
    validateWorkflowDefinition(definition, { workers, presets: new Set(['standard', 'ptc']) }),
  )
  assert.equal(findTaskType(normalized, 'dev.implement')?.agentPreset, 'ptc')

  // 没有预设目录时只校验形状（composition 里没有 agentPresets 服务）。
  expectOk(validateWorkflowDefinition(definition, { workers }))

  const unknown = sampleDefinition()
  unknown.positions[1].taskTypes[0].agentPreset = 'nope'
  expectIssue(
    validateWorkflowDefinition(unknown, { workers, presets: new Set(['standard', 'ptc']) }),
    /positions\[1\]\.taskTypes\[0\]\.agentPreset/,
    /unknown agent preset "nope"/,
  )

  const empty = sampleDefinition()
  empty.positions[1].taskTypes[0].agentPreset = '  '
  expectIssue(
    validateWorkflowDefinition(empty, { workers }),
    /positions\[1\]\.taskTypes\[0\]\.agentPreset/,
    /must be an agent preset id/,
  )

  const human = sampleDefinition()
  human.positions[3].taskTypes[0].agentPreset = 'ptc'
  expectIssue(
    validateWorkflowDefinition(human, { workers }),
    /positions\[3\]\.taskTypes\[0\]\.agentPreset/,
    /only valid for agent positions/,
  )

  const robot = sampleClockDefinition()
  robot.positions[0].taskTypes[0].agentPreset = 'ptc'
  expectIssue(
    validateWorkflowDefinition(robot, { workers }),
    /positions\[0\]\.taskTypes\[0\]\.executor/,
    /agentPreset requires an agent executor/,
  )
})

test('definition: parallel agent task types without worktree isolation only warn', () => {
  const workers = sampleWorkers()
  const parallel = sampleDefinition()
  parallel.positions[1].taskTypes[0].concurrency = 2
  const warned = validateWorkflowDefinition(parallel, { workers })
  assert.equal(warned.ok, true)
  assert.ok(
    warned.warnings.some((warning) => warning.path === 'positions.dev'),
    JSON.stringify(warned.warnings),
  )
  assert.match(
    warned.warnings.find((warning) => warning.path === 'positions.dev').message,
    /worktree "create"/u,
  )
  // 提示不进入错误列表，保存不会被拦下。
  assert.deepEqual(warned.issues ?? [], [])

  // 所有智能体任务类型都声明工作树隔离后不再提示。
  const isolated = sampleDefinition()
  isolated.positions[1].taskTypes[0].concurrency = 2
  for (const position of isolated.positions) {
    if (position.executor.kind !== 'worker') continue
    for (const taskType of position.taskTypes) taskType.worktree = 'create'
  }
  assert.deepEqual(validateWorkflowDefinition(isolated, { workers }).warnings, [])

  // 机器人并行不涉及同一个会话的工作目录。
  const clock = sampleClockDefinition()
  clock.positions[0].taskTypes[0].concurrency = 10
  assert.deepEqual(validateWorkflowDefinition(clock, { workers }).warnings, [])
})

test('definition: robot executors must use a known program', () => {
  const workers = new Map([
    ...sampleWorkers(),
    ['brokenbot', { id: 'brokenbot', name: '', driver: 'robot', program: 'nope' }],
  ])
  const definition = sampleClockDefinition()
  definition.positions[0].executor = { kind: 'worker', id: 'brokenbot' }
  expectIssue(
    validateWorkflowDefinition(definition, { workers }),
    /positions\[0\]\.executor\.id/,
    /program "nope"/,
  )
})

test('definition: robot task types may declare creates', () => {
  const definition = expectOk(
    validateWorkflowDefinition(robotCreatesDefinition(), { workers: sampleWorkers() }),
  )
  const wait = findPosition(definition, 'wait')
  assert.equal(wait?.taskTypes[0].creates?.[0]?.channel, 'wait.run')
  assert.equal(wait?.taskTypes[0].creates?.[0]?.type, 'run.task')
})

test('definition: creates are only valid on robot positions', () => {
  const definition = robotCreatesDefinition()
  definition.positions[1].taskTypes[0].creates = [{ channel: 'run.end', content: {} }]
  expectIssue(
    validateWorkflowDefinition(definition, { workers: sampleWorkers() }),
    /positions\[1\]\.taskTypes\[0\]\.creates$/,
    /only valid on robot positions/,
  )
})

test('definition: rejects invalid robot creates', () => {
  const workers = sampleWorkers()
  const cases = [
    [
      (d) => (d.positions[0].taskTypes[0].creates[0].channel = 'nope'),
      /positions\.wait\.taskTypes\.wait\.until\.creates\[0\]\.channel/,
      /unknown channel/,
    ],
    [
      (d) => (d.positions[0].taskTypes[0].creates[0].channel = 'run.end'),
      /positions\.wait\.taskTypes\.wait\.until\.creates\[0\]\.channel/,
      /starts at "run"/,
    ],
    [
      (d) => (d.positions[0].taskTypes[0].creates[0].type = 'nope'),
      /positions\.wait\.taskTypes\.wait\.until\.creates\[0\]\.type/,
      /not a task type of position "run"/,
    ],
    [
      (d) => {
        d.channels.find((channel) => channel.id === 'wait.run').types = ['run.other']
      },
      /positions\.wait\.taskTypes\.wait\.until\.creates\[0\]\.type/,
      /does not allow task type/,
    ],
    [
      (d) => {
        d.positions[0].taskTypes[0].creates[0].content = { note: '{{input.note}}' }
      },
      /positions\.wait\.taskTypes\.wait\.until\.creates\[0\]\.content/,
      /cannot be resolved/,
    ],
    [
      (d) => {
        d.positions[0].taskTypes[0].creates[0].content = {}
      },
      /positions\.wait\.taskTypes\.wait\.until\.creates\[0\]\.content\.note/,
      /missing required field/,
    ],
  ]
  for (const [change, pathPattern, messagePattern] of cases) {
    const definition = robotCreatesDefinition()
    change(definition)
    expectIssue(validateWorkflowDefinition(definition, { workers }), pathPattern, messagePattern)
  }
})

test('definition: robot creates may target the end node', () => {
  const definition = robotCreatesDefinition()
  definition.positions[0].taskTypes[0].creates = [{ channel: 'wait.end', content: {} }]
  definition.channels.push({ id: 'wait.end', label: '到点结束', from: 'wait', to: 'end' })
  expectOk(validateWorkflowDefinition(definition, { workers: sampleWorkers() }))
})

test('engine: robot content contract validates content directly', () => {
  const clock = { kind: 'worker', id: 'clock', driver: 'robot', program: 'clock' }
  assert.doesNotThrow(() => assertRobotContent(clock, { until: '2030-01-01T00:00:00Z' }))
  assert.throws(() => assertRobotContent(clock, {}), /missing required field/)
  assert.throws(() => assertRobotContent(clock, 'tomorrow'), /expected object/)
  assert.doesNotThrow(() =>
    assertRobotContent({ kind: 'worker', id: '软件工程师', driver: 'agent' }, {}),
  )
})

test('engine: robot tasks are checked against the program content contract', () => {
  const workers = sampleWorkers()
  const definition = sampleClockDefinition()
  // 手改数据 / 旧作业可能绕过保存校验：任务类型没要求 until 时创建任务必须被拒。
  definition.positions[0].taskTypes[0].content = {
    type: 'object',
    properties: { until: { type: 'string' } },
  }
  definition.start.next = [{ channel: 'start.wait', type: 'wait.until', content: {} }]
  const startTask = {
    id: START_TASK_ID,
    jobId: 'job-clock',
    position: 'start',
    type: 'start',
    channel: null,
    content: {},
    deps: [],
    status: 'completed',
    createdBy: null,
    assignee: { kind: 'human' },
    claimant: null,
    attemptIds: [],
    result: null,
    error: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const job = {
    id: 'job-clock',
    seq: 1,
    workflowId: 'wf-clock',
    workflowVersion: 1,
    workflowName: '定时等待',
    workflowDescription: '',
    definition,
    status: 'running',
    starter: { kind: 'human' },
    input: {},
    delivery: { kind: 'starter' },
    inputSummary: '',
    error: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
  }
  assert.throws(
    () => buildInitialTasks({ job, startTask, tasks: [startTask], workers }),
    /robot identifier "clock".*until/,
  )
  definition.start.next = [
    { channel: 'start.wait', type: 'wait.until', content: { until: '2030-01-01T00:00:00Z' } },
  ]
  const [task] = buildInitialTasks({ job, startTask, tasks: [startTask], workers })
  assert.equal(task.assignee.program, 'clock')
  assert.deepEqual(task.content, { until: '2030-01-01T00:00:00Z' })
})

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

test('store: workflow versions, status and job sequence', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const created = await store.createWorkflow({
      name: '研发交付',
      description: '需求到发布',
      definition: sampleDefinition(),
    })
    assert.match(created.id, /^wf-[a-z0-9]+-[a-z0-9]{8}$/)
    assert.equal(created.status, 'active')
    assert.equal(created.latestVersion, 1)
    assert.equal(store.listWorkflows().length, 1)

    const second = await store.saveWorkflowVersion(created.id, {
      ...sampleDefinition(),
      name: '研发交付 v2',
    })
    assert.equal(second.latestVersion, 2)
    assert.equal(second.name, '研发交付 v2')
    assert.equal(second.versions, undefined, '版本快照不再内嵌在记录里')

    assert.equal(store.readWorkflowVersion(created.id)?.version, 2)
    assert.equal(
      store.readWorkflowVersion(created.id, 1)?.versionRecord.definition.name,
      '研发交付',
    )
    assert.equal(store.readWorkflowVersion(created.id, 99), null)
    assert.deepEqual(
      store.listWorkflowVersions(created.id).map((record) => record.version),
      [1, 2],
    )

    // 一版一个文件：路径、内容与记录一致。
    const versionDir = path.join(dataDir, 'workflows', created.id, 'versions')
    assert.deepEqual((await fs.readdir(versionDir)).sort(), ['1.json', '2.json'])
    const storedV1 = JSON.parse(await fs.readFile(path.join(versionDir, '1.json'), 'utf8'))
    assert.equal(storedV1.version, 1)
    assert.equal(storedV1.definition.name, '研发交付')
    assert.equal(typeof storedV1.createdAt, 'string')

    const activated = await store.activateWorkflow(created.id, true)
    assert.equal(activated.status, 'active')
    const retired = await store.activateWorkflow(created.id, false)
    assert.equal(retired.status, 'retired')

    assert.equal(await store.allocateJobSeq(created.id), 1)
    assert.equal(await store.allocateJobSeq(created.id), 2)
    assert.equal(store.getWorkflow(created.id)?.jobSeq, 2)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: a saved version file is locked and each save bumps the version', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const workflow = await store.createWorkflow({
      name: '研发交付',
      description: '',
      definition: sampleDefinition(),
    })
    const versionDir = path.join(dataDir, 'workflows', workflow.id, 'versions')
    // 版本文件以独占方式创建：同一版本号不能再次写，已保存的快照被锁住。
    await assert.rejects(
      () =>
        writeWorkflowVersionFile(dataDir, workflow.id, {
          version: 1,
          definition: { ...sampleDefinition(), name: '别人写的' },
          createdAt: 't',
        }),
      /EEXIST/u,
    )
    const locked = JSON.parse(await fs.readFile(path.join(versionDir, '1.json'), 'utf8'))
    assert.equal(locked.definition.name, '研发交付', '已保存的版本文件不被覆盖')

    // 每次保存升一版，一版一个文件。
    const second = await store.saveWorkflowVersion(workflow.id, {
      ...sampleDefinition(),
      name: '研发交付 v2',
    })
    assert.equal(second.latestVersion, 2)
    const third = await store.saveWorkflowVersion(workflow.id, {
      ...sampleDefinition(),
      name: '研发交付 v3',
    })
    assert.equal(third.latestVersion, 3)
    assert.deepEqual((await fs.readdir(versionDir)).sort(), ['1.json', '2.json', '3.json'])
    assert.deepEqual(
      store.listWorkflowVersions(workflow.id).map((record) => record.version),
      [1, 2, 3],
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: concurrent saves allocate distinct version files', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const workflow = await store.createWorkflow({
      name: '研发交付',
      description: '',
      definition: sampleDefinition(),
    })
    const [first, second] = await Promise.all([
      store.saveWorkflowVersion(workflow.id, { ...sampleDefinition(), name: '并发保存 A' }),
      store.saveWorkflowVersion(workflow.id, { ...sampleDefinition(), name: '并发保存 B' }),
    ])
    // 两个调用都成功，且各自落到不同的版本号。
    assert.deepEqual(
      [first.latestVersion, second.latestVersion].sort((left, right) => left - right),
      [2, 3],
    )
    assert.equal(store.getWorkflow(workflow.id)?.latestVersion, 3)
    const versionDir = path.join(dataDir, 'workflows', workflow.id, 'versions')
    assert.deepEqual((await fs.readdir(versionDir)).sort(), ['1.json', '2.json', '3.json'])
    assert.deepEqual(
      store.listWorkflowVersions(workflow.id).map((record) => record.version),
      [1, 2, 3],
    )
    const names = [2, 3]
      .map(
        (version) => store.readWorkflowVersion(workflow.id, version)?.versionRecord.definition.name,
      )
      .sort()
    assert.deepEqual(names, ['并发保存 A', '并发保存 B'])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: save retries past a version file written by a concurrent writer', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const workflow = await store.createWorkflow({
      name: '研发交付',
      description: '',
      definition: sampleDefinition(),
    })
    // 另一个保存已经抢到 2.json，但记录还没追上（模拟写文件与更新记录之间的延迟）。
    await writeWorkflowVersionFile(dataDir, workflow.id, {
      version: 2,
      definition: { ...sampleDefinition(), name: '抢先的保存' },
      createdAt: 't2',
    })
    const saved = await store.saveWorkflowVersion(workflow.id, {
      ...sampleDefinition(),
      name: '重试的保存',
    })
    assert.equal(saved.latestVersion, 3, 'EEXIST 后换下一个版本号重试')
    const versionDir = path.join(dataDir, 'workflows', workflow.id, 'versions')
    assert.deepEqual((await fs.readdir(versionDir)).sort(), ['1.json', '2.json', '3.json'])
    const untouched = JSON.parse(await fs.readFile(path.join(versionDir, '2.json'), 'utf8'))
    assert.equal(untouched.definition.name, '抢先的保存', '已有版本文件不被覆盖')
    assert.equal(
      store.readWorkflowVersion(workflow.id, 3)?.versionRecord.definition.name,
      '重试的保存',
    )
    assert.equal(store.getWorkflow(workflow.id)?.latestVersion, 3)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: job / task / attempt / attachment records filter by job', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const workflow = await store.createWorkflow({
      name: '研发交付',
      description: '',
      definition: sampleDefinition(),
    })
    const seq = await store.allocateJobSeq(workflow.id)
    const jobBase = {
      id: 'job-test-1',
      seq,
      workflowId: workflow.id,
      workflowVersion: 1,
      workflowName: '研发交付',
      workflowDescription: '',
      definition: sampleDefinition(),
      status: 'running',
      starter: { kind: 'human' },
      input: { raw: { request: 'demo' } },
      inputSummary: 'demo',
      error: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
    }
    await store.insertJob(jobBase)
    assert.equal(store.getJob('job-test-1')?.seq, 1)
    assert.equal(store.countJobs(workflow.id), 1)
    assert.deepEqual(
      store.listJobs(workflow.id).map((job) => job.id),
      ['job-test-1'],
    )

    const updated = await store.updateJob('job-test-1', (current) => ({
      ...current,
      status: 'completed',
      finishedAt: '2026-01-01T01:00:00.000Z',
    }))
    assert.equal(updated.status, 'completed')

    const task = {
      id: START_TASK_ID,
      jobId: 'job-test-1',
      position: 'start',
      type: 'start',
      payload: { request: 'demo' },
      deps: [],
      status: 'completed',
      createdBy: null,
      assignee: { kind: 'human' },
      claimant: { kind: 'human', name: '本地用户', sessionId: null },
      attemptIds: ['att-1'],
      result: null,
      error: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    }
    await store.insertTask(task)
    await store.insertTask({
      ...task,
      id: 'task-2',
      position: 'need',
      type: 'need.analyze',
      deps: [START_TASK_ID],
    })
    await store.insertTask({ ...task, id: 'task-3', jobId: 'other-job' })
    assert.deepEqual(
      store.listTasks('job-test-1').map((entry) => entry.id),
      [START_TASK_ID, 'task-2'],
    )
    const claimed = await store.updateTask('task-2', (current) => ({
      ...current,
      status: 'running',
      claimant: { kind: 'worker', name: '产品经理', sessionId: 'session-1' },
    }))
    assert.equal(claimed.status, 'running')

    const attempt = {
      id: 'att-1',
      jobId: 'job-test-1',
      taskId: 'task-2',
      sessionId: 'session-1',
      startSeq: 3,
      status: 'running',
      stopReason: null,
      error: null,
      promptFile: 'prompts/att-1.txt',
      startedAt: '2026-01-01T00:00:02.000Z',
      finishedAt: null,
    }
    await store.insertAttempt(attempt)
    assert.equal(store.listAttempts('task-2').length, 1)
    await store.updateAttempt('att-1', (current) => ({
      ...current,
      status: 'failed',
      error: 'boom',
      finishedAt: '2026-01-01T00:00:03.000Z',
    }))
    assert.equal(store.getAttempt('att-1')?.error, 'boom')

    const attachment = {
      id: 'att-file-1',
      jobId: 'job-test-1',
      name: 'trace.zip',
      bytes: 1234,
      mime: 'application/zip',
      sha256: 'abc',
      description: '失败用例 trace',
      sourceTaskId: 'task-2',
      sourcePositionId: 'need',
      createdBy: '产品经理',
      createdAt: '2026-01-01T00:00:04.000Z',
      path: 'att-file-1-trace.zip',
    }
    await store.insertAttachment(attachment)
    assert.equal(store.listAttachments('job-test-1').length, 1)
    assert.equal(store.getAttachment('att-file-1')?.sha256, 'abc')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: init rejects mismatched keys and backfills the job sequence', async () => {
  const dataDir = await makeDataDir()
  try {
    const domain = new FakeDomain()
    const workflow = {
      id: 'wf-1',
      name: '研发交付',
      description: '',
      status: 'draft',
      latestVersion: 1,
      versions: { 1: { version: 1, definition: sampleDefinition(), createdAt: 't' } },
      jobSeq: 0,
      createdAt: 't',
      updatedAt: 't',
    }
    await domain.table('workflows').put('wf-1', workflow)
    await domain.table('jobs').put('job-5', {
      id: 'job-5',
      seq: 5,
      workflowId: 'wf-1',
      status: 'completed',
    })
    const store = new WorkflowStore({ domain, dataDir })
    await store.init()
    assert.equal(store.getWorkflow('wf-1')?.jobSeq, 5)
    assert.equal(store.getWorkflow('wf-1')?.status, 'active', 'legacy drafts are enabled')

    const broken = new FakeDomain()
    await broken.table('workflows').put('not-the-id', workflow)
    await assert.rejects(
      () => new WorkflowStore({ domain: broken, dataDir }).init(),
      /differs from record id/,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: init migrates v7 workflow definitions to v8 and normalizes legacy kinds', async () => {
  const dataDir = await makeDataDir()
  try {
    const domain = new FakeDomain()
    const definition = legacyDefinition()
    // 术语改名前的作业快照：岗位主体写成 kind "robot"，承办者也一样。
    definition.positions[0].executor = { kind: 'robot', name: '产品经理' }
    await domain.table('workflows').put('wf-1', {
      id: 'wf-1',
      name: '研发交付',
      description: '',
      status: 'active',
      latestVersion: 2,
      versions: {
        1: { version: 1, definition, createdAt: 't' },
        2: { version: 2, definition: clone(definition), createdAt: 't2' },
      },
      jobSeq: 0,
      createdAt: 't',
      updatedAt: 't',
    })
    await domain.table('jobs').put('job-1', {
      id: 'job-1',
      seq: 1,
      workflowId: 'wf-1',
      workflowVersion: 1,
      workflowName: '研发交付',
      workflowDescription: '',
      definition,
      status: 'running',
      starter: { kind: 'human' },
      input: { raw: 'x' },
      inputSummary: 'x',
      error: null,
      createdAt: 't',
      updatedAt: 't',
      finishedAt: null,
    })
    await domain.table('tasks').put('task-1', {
      id: 'task-1',
      jobId: 'job-1',
      position: 'need',
      type: 'need.analyze',
      payload: {},
      deps: [],
      status: 'ready',
      createdBy: null,
      assignee: { kind: 'robot', name: '产品经理', driver: 'program' },
      claimant: { kind: 'robot', name: '产品经理', sessionId: null },
      attemptIds: [],
      result: null,
      error: null,
      createdAt: 't',
      startedAt: null,
      finishedAt: null,
      updatedAt: 't',
    })

    const logged = []
    await new WorkflowStore({
      domain,
      dataDir,
      logger: { info: (message) => logged.push(message) },
    }).init()

    // 旧内嵌快照迁成版本文件，记录本身改写成不含 versions 的新形状。
    const migrated = domain.table('workflows').get('wf-1')
    assert.equal(migrated.versions, undefined, '记录不应再内嵌版本快照')
    const versionDir = path.join(dataDir, 'workflows', 'wf-1', 'versions')
    assert.deepEqual((await fs.readdir(versionDir)).sort(), ['1.json', '2.json'])

    // 工作流定义：name 改名为 id，值不变；assistant 值原样保留。
    for (const version of ['1', '2']) {
      const stored = JSON.parse(await fs.readFile(path.join(versionDir, `${version}.json`), 'utf8'))
      assert.equal(stored.definition.version, 8)
      assert.deepEqual(stored.definition.positions[0].executor, { kind: 'worker', id: '产品经理' })
      assert.equal(stored.definition.positions[3].taskTypes[0].assistant, '沟通助理')
    }
    assert.ok(
      logged.some((message) =>
        /migrated 2 workflow definition\(s\) to v8 \(1 workflow\(s\)\)/u.test(message),
      ),
      `migration count should be logged, got: ${logged.join('\n')}`,
    )

    // 作业快照不迁移：仍是 v7，主体保留 name（术语归一后 kind 为 worker）。
    const jobDefinition = domain.table('jobs').get('job-1').definition
    assert.equal(jobDefinition.version, 7)
    assert.deepEqual(jobDefinition.positions[0].executor, { kind: 'worker', name: '产品经理' })

    assert.deepEqual(domain.table('tasks').get('task-1').assignee, {
      kind: 'worker',
      name: '产品经理',
      driver: 'robot',
    })
    assert.deepEqual(domain.table('tasks').get('task-1').claimant, {
      kind: 'worker',
      name: '产品经理',
      sessionId: null,
    })

    // 幂等：再次打开不写回、不再汇报条数。
    const writes = domain.table('workflows').writeCount
    const secondLog = []
    await new WorkflowStore({
      domain,
      dataDir,
      logger: { info: (message) => secondLog.push(message) },
    }).init()
    assert.equal(domain.table('workflows').writeCount, writes)
    assert.equal(
      secondLog.some((message) => message.includes('to v8')),
      false,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: init migrates legacy embedded versions into files exactly once', async () => {
  const dataDir = await makeDataDir()
  try {
    const domain = new FakeDomain()
    const definition = legacyDefinition()
    await domain.table('workflows').put('wf-legacy', {
      id: 'wf-legacy',
      name: '研发交付',
      description: '',
      status: 'active',
      latestVersion: 2,
      versions: {
        1: { version: 1, definition, createdAt: 't' },
        2: { version: 2, definition: clone(definition), createdAt: 't2' },
      },
      jobSeq: 0,
      createdAt: 't',
      updatedAt: 't',
    })
    const first = new WorkflowStore({ domain, dataDir })
    await first.init()

    const versionDir = path.join(dataDir, 'workflows', 'wf-legacy', 'versions')
    assert.deepEqual((await fs.readdir(versionDir)).sort(), ['1.json', '2.json'])
    assert.equal(domain.table('workflows').get('wf-legacy').versions, undefined)
    assert.equal(
      first.readWorkflowVersion('wf-legacy')?.versionRecord.definition.version,
      8,
      'v7 快照在迁移时升到 v8',
    )
    const snapshot = await fs.readFile(path.join(versionDir, '1.json'), 'utf8')

    // 幂等：第二次打开不再写记录，也不再改写版本文件。
    const writes = domain.table('workflows').writeCount
    const second = new WorkflowStore({ domain, dataDir })
    await second.init()
    assert.equal(domain.table('workflows').writeCount, writes)
    assert.equal(await fs.readFile(path.join(versionDir, '1.json'), 'utf8'), snapshot)
    assert.deepEqual(
      second.listWorkflowVersions('wf-legacy').map((record) => record.version),
      [1, 2],
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: init recovers latestVersion from version files newer than the record', async () => {
  const dataDir = await makeDataDir()
  try {
    const domain = new FakeDomain()
    // 模拟「版本文件已写、记录没来得及更新」的崩溃中间态：latestVersion=1，磁盘上已有 1、2。
    await domain.table('workflows').put('wf-1', {
      id: 'wf-1',
      name: '研发交付',
      description: '',
      status: 'active',
      latestVersion: 1,
      jobSeq: 0,
      createdAt: 't',
      updatedAt: 't',
    })
    await writeWorkflowVersionFile(dataDir, 'wf-1', {
      version: 1,
      definition: sampleDefinition(),
      createdAt: 't',
    })
    await writeWorkflowVersionFile(dataDir, 'wf-1', {
      version: 2,
      definition: { ...sampleDefinition(), name: '研发交付 v2' },
      createdAt: 't2',
    })

    const first = new WorkflowStore({ domain, dataDir })
    await first.init()
    assert.equal(first.getWorkflow('wf-1')?.latestVersion, 2, '记录追平磁盘上的最大版本')
    assert.equal(first.getWorkflow('wf-1')?.updatedAt, 't', '自愈不算编辑，不改 updatedAt')

    // 自愈后可以继续升版；否则会永久撞在已存在的 2.json 上。
    const saved = await first.saveWorkflowVersion('wf-1', {
      ...sampleDefinition(),
      name: '研发交付 v3',
    })
    assert.equal(saved.latestVersion, 3)
    assert.equal(first.readWorkflowVersion('wf-1', 3)?.versionRecord.definition.name, '研发交付 v3')

    // 幂等：第二次打开不再写 workflows 表。
    const writes = domain.table('workflows').writeCount
    const second = new WorkflowStore({ domain, dataDir })
    await second.init()
    assert.equal(domain.table('workflows').writeCount, writes)
    assert.equal(second.getWorkflow('wf-1')?.latestVersion, 3)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: a failed version migration keeps the record and throws', async () => {
  const dataDir = await makeDataDir()
  try {
    // 让 <dataDir>/workflows 是一个普通文件：建版本目录必然失败。
    await fs.writeFile(path.join(dataDir, 'workflows'), 'not a directory', 'utf8')
    const domain = new FakeDomain()
    await domain.table('workflows').put('wf-1', {
      id: 'wf-1',
      name: '研发交付',
      description: '',
      status: 'active',
      latestVersion: 1,
      versions: { 1: { version: 1, definition: sampleDefinition(), createdAt: 't' } },
      jobSeq: 0,
      createdAt: 't',
      updatedAt: 't',
    })
    await assert.rejects(
      () => new WorkflowStore({ domain, dataDir }).init(),
      /could not migrate version 1 of wf-1/u,
    )
    assert.ok(domain.table('workflows').get('wf-1').versions, '写文件失败时记录保持原样')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: new job records omit the definition and hydrate it from the locked version', async () => {
  const { store, domain, dataDir } = await makeStore()
  try {
    const workflow = await store.createWorkflow({
      name: '研发交付',
      description: '',
      definition: sampleDefinition(),
    })
    await store.insertJob(
      jobFixture({
        id: 'job-hydrate',
        workflowId: workflow.id,
        workflowVersion: 1,
        definition: sampleDefinition(),
      }),
    )
    // 落盘记录不带 definition：只留 workflowId + workflowVersion。
    assert.equal('definition' in domain.table('jobs').get('job-hydrate'), false)

    const read = store.getJob('job-hydrate')
    assert.ok(read, '定义按锁定版本补水')
    assert.deepEqual(read.definition, sampleDefinition())
    assert.deepEqual(
      store.listJobs(workflow.id).map((job) => job.id),
      ['job-hydrate'],
    )
    assert.deepEqual(
      store.allJobs().map((job) => job.id),
      ['job-hydrate'],
    )

    const updated = await store.updateJob('job-hydrate', (current) => {
      assert.deepEqual(current.definition, sampleDefinition(), '更新函数拿到补水后的定义')
      return { ...current, status: 'completed', finishedAt: 't' }
    })
    assert.equal(updated.status, 'completed')
    assert.deepEqual(updated.definition, sampleDefinition())
    assert.equal('definition' in domain.table('jobs').get('job-hydrate'), false)

    // 工作流升版后，旧作业仍读它锁定的那个版本。
    await store.saveWorkflowVersion(workflow.id, { ...sampleDefinition(), name: '研发交付 v2' })
    assert.equal(store.getJob('job-hydrate')?.definition.name, '研发交付')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: an embedded legacy job definition wins over the locked version', async () => {
  const { store, domain, dataDir } = await makeStore()
  try {
    const workflow = await store.createWorkflow({
      name: '研发交付',
      description: '',
      definition: sampleDefinition(),
    })
    const legacy = legacyDefinition()
    // 旧记录直接落表（新写入会剥离 definition）。
    await domain.table('jobs').put(
      'job-legacy',
      jobFixture({
        id: 'job-legacy',
        workflowId: workflow.id,
        workflowVersion: 1,
        definition: legacy,
      }),
    )
    assert.equal(store.getJob('job-legacy')?.definition.version, 7, '内嵌定义优先')
    const updated = await store.updateJob('job-legacy', (current) => ({
      ...current,
      status: 'completed',
    }))
    assert.equal(updated.definition.version, 7)
    // 更新旧记录时不丢掉它的内嵌快照。
    assert.equal(domain.table('jobs').get('job-legacy').definition.version, 7)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: init warns and skips a job whose workflow version is missing', async () => {
  const dataDir = await makeDataDir()
  try {
    const domain = new FakeDomain()
    await domain.table('workflows').put('wf-1', {
      id: 'wf-1',
      name: '研发交付',
      description: '',
      status: 'active',
      latestVersion: 1,
      jobSeq: 0,
      createdAt: 't',
      updatedAt: 't',
    })
    await domain.table('jobs').put(
      'job-lost',
      jobFixture({
        id: 'job-lost',
        workflowId: 'wf-1',
        workflowVersion: 1,
        definition: undefined,
      }),
    )
    const warnings = []
    const store = new WorkflowStore({
      domain,
      dataDir,
      logger: { warn: (message) => warnings.push(message) },
    })
    await store.init()
    assert.ok(
      warnings.some((message) =>
        /job job-lost points to a missing workflow version/u.test(message),
      ),
      `should warn about the missing version, got: ${warnings.join('\n')}`,
    )
    assert.equal(store.getJob('job-lost'), undefined)
    assert.deepEqual(store.allJobs(), [])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: per-job queue serializes and survives failures', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const order = []
    const first = store.runExclusive('job-a', async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('a1')
      throw new Error('boom')
    })
    const second = store.runExclusive('job-a', async () => {
      order.push('a2')
      return 'done'
    })
    const other = store.runExclusive('job-b', async () => {
      order.push('b1')
      return 'other'
    })
    await assert.rejects(() => first, /boom/)
    assert.equal(await second, 'done')
    assert.equal(await other, 'other')
    assert.deepEqual(order, ['b1', 'a1', 'a2'])
    // 队列在 settle 后释放，不会永久保留 key。
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(store.queueSize, 0)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: concurrent task updates are atomic', async () => {
  const { store, domain, dataDir } = await makeStore()
  try {
    await store.insertTask({
      id: 'task-counter',
      jobId: 'job-1',
      position: 'dev',
      type: 'dev.implement',
      payload: {},
      deps: [],
      status: 'pending',
      createdBy: null,
      assignee: { kind: 'human' },
      claimant: null,
      attemptIds: [],
      result: null,
      error: null,
      createdAt: 't',
      startedAt: null,
      finishedAt: null,
      updatedAt: 't',
    })
    await Promise.all(
      Array.from({ length: 20 }, () => store.updateTask('task-counter', (current) => current)),
    )
    assert.equal(domain.table('tasks').writeCount, 21)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('store: job directories and large text round-trip', async () => {
  const { store, dataDir } = await makeStore()
  try {
    const paths = await store.ensureJobDirectories('job-dir-1')
    assert.equal(await fs.stat(paths.root).then((stat) => stat.isDirectory()), true)
    assert.equal(await fs.stat(paths.attachments).then((stat) => stat.isDirectory()), true)
    const relative = await store.writeText('job-dir-1', 'prompts', 'att-1', 'hello')
    assert.equal(relative, path.join('prompts', 'att-1.txt'))
    assert.equal(await store.readText('job-dir-1', relative), 'hello')
    assert.equal(await store.readText('job-dir-1', 'prompts/nope.txt'), null)
    assert.throws(() => store.paths('../escape'), /invalid job id/)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
