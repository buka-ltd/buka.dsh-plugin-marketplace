/**
 * 业务存储：`ctx.storageDomain` 上的 workflows / jobs / tasks / attempts /
 * attachments 读写，以及 per-job 串行队列与作业目录。
 *
 * 记录全部是不可变数据：更新一律用表句柄的原子 `update`（传入纯函数），
 * 或构造新记录 `put`。读是同步内存读，写返回时已落盘。
 *
 * 本模块不 import 任何 DSH 服务类型；`openWorkflowStore`（`store/open.ts`）
 * 负责把真实宿主域接进来，单测直接传内存实现。
 *
 * @module @buka/dsh-plugin-workflows/store
 */

import { workerRef } from '../domain/identity.ts'
import { newWorkflowId, nowIso } from '../domain/ids.ts'
import type {
  AttachmentRecord,
  AttemptRecord,
  Claimant,
  JobRecord,
  StoredExecutor,
  TaskRecord,
  WorkflowDefinition,
  WorkflowRecord,
  WorkflowStatus,
  WorkflowVersionRecord,
} from '../domain/types.ts'
import {
  assertSafeSegment,
  ensureJobDirectories,
  type JobPaths,
  jobPaths,
  listWorkflowVersionFiles,
  readJobText,
  readWorkflowVersionFile,
  type WorkflowVersionFile,
  writeJobText,
  writeWorkflowVersionFile,
} from './dirs.ts'
import { KeyedQueue } from './queue.ts'
import { WORKFLOW_DOMAIN_VERSION } from './schema.ts'

/** 表句柄的最小形状；与 `@deepseek-ai/dsh-storage-domain` 的 `KvTable` 结构兼容。 */
export interface KvTableLike<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  keys(): IterableIterator<string>
  readonly size: number
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
  deleteMany(keys: readonly string[]): Promise<number>
  update(key: string, fn: (current: V) => V): Promise<V>
}

/** 打开的存储域的最小形状。 */
export interface WorkflowDomainLike {
  readonly name: string
  table(name: 'workflows'): KvTableLike<WorkflowRecord>
  table(name: 'jobs'): KvTableLike<JobRecord>
  table(name: 'tasks'): KvTableLike<TaskRecord>
  table(name: 'attempts'): KvTableLike<AttemptRecord>
  table(name: 'attachments'): KvTableLike<AttachmentRecord>
  close(): Promise<void>
}

/** 日志的最小形状（宿主 logger 的子集）。 */
export interface LoggerLike {
  warn?(message: string, ...args: readonly unknown[]): void
  info?(message: string, ...args: readonly unknown[]): void
}

/** 存储构造参数。 */
export interface WorkflowStoreOptions {
  /** 已打开的 `buka-workflow` 域。 */
  readonly domain: WorkflowDomainLike
  /** 插件数据目录；作业目录建在 `<dataDir>/jobs/<jobId>`。 */
  readonly dataDir: string
  readonly logger?: LoggerLike | undefined
}

/** 把术语改名前的 `kind: "robot"` 归一成 `worker`；其它记录原样返回。 */
function normalizeStoredExecutor(executor: StoredExecutor): StoredExecutor {
  if (executor === null || typeof executor !== 'object') return executor
  const legacy = executor as { kind?: string }
  if (legacy.kind !== 'robot') return executor
  const record = executor as unknown as {
    id?: string
    name?: string
    driver?: string
    program?: string
    avatar?: string
  }
  const driver = record.driver === 'robot' || record.driver === 'program' ? 'robot' : 'agent'
  const id = typeof record.id === 'string' && record.id !== '' ? record.id : undefined
  const name = typeof record.name === 'string' && record.name !== '' ? record.name : undefined
  return {
    kind: 'worker',
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    driver,
    ...(record.program === undefined ? {} : { program: record.program }),
    ...(record.avatar === undefined ? {} : { avatar: record.avatar }),
  }
}

/** 把术语改名前的承办者 `kind: "robot"` 归一成 `worker`。 */
function normalizeClaimant(claimant: Claimant | null): Claimant | null {
  if (claimant === null || (claimant as { kind?: string }).kind !== 'robot') return claimant
  return { ...claimant, kind: 'worker' }
}

/** 把定义快照里岗位主体的 `kind: "robot"` 归一成 `worker`（不改版本与引用字段）。 */
function normalizeDefinitionExecutors(definition: WorkflowDefinition): WorkflowDefinition {
  // 容错：单测和手工数据里可能有缺 definition / positions 的记录。
  if (
    definition === null ||
    typeof definition !== 'object' ||
    !Array.isArray((definition as { positions?: unknown }).positions)
  ) {
    return definition
  }
  let changed = false
  const positions = definition.positions.map((position) => {
    const executor = position.executor as { kind?: string; id?: string; name?: string }
    if (executor.kind !== 'robot') return position
    changed = true
    const id = typeof executor.id === 'string' && executor.id !== '' ? executor.id : undefined
    const name =
      typeof executor.name === 'string' && executor.name !== '' ? executor.name : undefined
    return {
      ...position,
      executor: {
        kind: 'worker' as const,
        ...(id === undefined ? {} : { id }),
        ...(name === undefined ? {} : { name }),
      },
    }
  })
  return changed ? { ...definition, positions } : definition
}

/**
 * 把 v7 工作流定义升到 v8：岗位主体的 `name` 改名为 `id`，值不变。
 *
 * 老执行者的标识符就是它当时登记的名字，所以这里只是字段改名；任务类型
 * `assistant` 的值与交回方式本来就是引用键，不需要转换。迁移幂等：v8 定义
 * 原样返回，不产生写入。
 */
function migrateWorkflowDefinitionToV8(definition: WorkflowDefinition): WorkflowDefinition {
  if (definition === null || typeof definition !== 'object') return definition
  if ((definition as { version?: unknown }).version !== 7) return definition
  const record = definition as unknown as {
    version: number
    positions?: Array<{
      executor?: { kind?: string; id?: string; name?: string }
      [key: string]: unknown
    }>
    [key: string]: unknown
  }
  if (!Array.isArray(record.positions)) {
    return { ...definition, version: 8 } as WorkflowDefinition
  }
  const positions = record.positions.map((position) => {
    const executor = position.executor
    if (
      executor === null ||
      executor === undefined ||
      (executor.kind !== 'worker' && executor.kind !== 'robot')
    ) {
      return position
    }
    const id = workerRef(executor)
    return {
      ...position,
      executor: {
        kind: 'worker' as const,
        ...(id === null ? {} : { id }),
      },
    }
  })
  return { ...record, version: 8, positions } as unknown as WorkflowDefinition
}

/** 保存新版本时允许的重试次数（并发保存撞上同一个版本号时换号重试）。 */
const SAVE_VERSION_ATTEMPTS = 5

/** 把任意错误转成一个可读的句子（store 不依赖 engine 的 `describeError`）。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 判断文件系统错误是否是「目标已存在」（版本文件锁被并发保存抢先占用）。 */
function isAlreadyExistsError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null | undefined)?.code === 'EEXIST'
}

/**
 * 取一条旧的 workflows 记录里内嵌的版本快照。
 *
 * v4 之前的记录把 `versions` 放在记录里；这里返回的就是要迁成文件的快照。
 * 记录里没有 `versions` 时返回 undefined（已经是新形状）。
 */
function embeddedVersionsOf(record: WorkflowRecord): WorkflowVersionRecord[] | undefined {
  const versions = (record as unknown as { versions?: unknown }).versions
  if (versions === null || versions === undefined || typeof versions !== 'object') return undefined
  const snapshots: WorkflowVersionRecord[] = []
  for (const [key, value] of Object.entries(versions as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') {
      throw new Error(`workflows: record ${record.id} has an invalid version snapshot "${key}"`)
    }
    const snapshot = value as WorkflowVersionRecord
    if (!Number.isInteger(snapshot.version) || snapshot.version < 1) {
      throw new Error(`workflows: record ${record.id} has an invalid version number "${key}"`)
    }
    snapshots.push(snapshot)
  }
  return snapshots
}

/** 取一条作业记录里内嵌的定义（旧记录或手工数据）；没有时返回 undefined。 */
function embeddedJobDefinition(record: unknown): WorkflowDefinition | undefined {
  if (record === null || typeof record !== 'object') return undefined
  const definition = (record as { definition?: unknown }).definition
  return definition !== null && typeof definition === 'object'
    ? (definition as WorkflowDefinition)
    : undefined
}

/**
 * 去掉作业记录里的定义，得到要落盘的形状。
 *
 * 新作业只落 `(workflowId, workflowVersion)`；定义由锁定版本的快照补水。
 */
function withoutJobDefinition(job: JobRecord): JobRecord {
  const stored: Record<string, unknown> = { ...job }
  delete stored.definition
  return stored as unknown as JobRecord
}

/** 创建一条工作流记录的入参。 */
export interface CreateWorkflowInput {
  readonly name: string
  readonly description: string
  readonly definition: WorkflowDefinition
  readonly status?: WorkflowStatus | undefined
}

/** 一条工作流 + 某个版本。 */
export interface WorkflowWithVersion {
  readonly record: WorkflowRecord
  readonly version: number
  readonly versionRecord: WorkflowVersionRecord
}

/** 存储根对象。 */
export class WorkflowStore {
  private readonly domain: WorkflowDomainLike
  private readonly dataDir: string
  private readonly logger: LoggerLike | undefined
  private readonly queue = new KeyedQueue()
  /** 版本快照缓存：workflowId → (version → 快照)；打开时从文件加载，保存时同步更新。 */
  private readonly versions = new Map<string, Map<number, WorkflowVersionRecord>>()

  constructor(options: WorkflowStoreOptions) {
    this.domain = options.domain
    this.dataDir = options.dataDir
    this.logger = options.logger
  }

  /** 存储域版本；迁移入口在 `init` 里按它检查。 */
  get domainVersion(): number {
    return WORKFLOW_DOMAIN_VERSION
  }

  /** 往版本缓存里放一条快照。 */
  private cacheVersion(workflowId: string, record: WorkflowVersionRecord): void {
    const cached = this.versions.get(workflowId) ?? new Map<number, WorkflowVersionRecord>()
    cached.set(record.version, record)
    this.versions.set(workflowId, cached)
  }

  /** 从版本缓存里取一条快照。 */
  private findVersion(workflowId: string, version: number): WorkflowVersionRecord | undefined {
    return this.versions.get(workflowId)?.get(version)
  }

  /**
   * 把术语改名前的旧记录（主体 / 承办者 `kind: "robot"`、driver `"program"`）
   * 归一成当前取值。只改标记为旧值的记录，幂等；迁移后字段与新建记录一致。
   */
  private async normalizeLegacyWorkerKinds(): Promise<void> {
    let tasks = 0
    for (const [id, record] of this.domain.table('tasks').entries()) {
      const assignee = normalizeStoredExecutor(record.assignee)
      const claimant = normalizeClaimant(record.claimant)
      if (assignee === record.assignee && claimant === record.claimant) continue
      await this.domain.table('tasks').update(id, (current) => ({ ...current, assignee, claimant }))
      tasks += 1
    }

    // 新作业不再落盘 definition；只有带内嵌定义的旧记录需要归一。
    let jobs = 0
    for (const [id, record] of this.domain.table('jobs').entries()) {
      const embedded = embeddedJobDefinition(record)
      if (embedded === undefined) continue
      const definition = normalizeDefinitionExecutors(embedded)
      if (definition === embedded) continue
      await this.domain.table('jobs').update(id, (current) => ({ ...current, definition }))
      jobs += 1
    }

    if (tasks > 0 || jobs > 0) {
      this.logger?.info?.(
        `workflow: normalized legacy worker fields (${tasks} task(s), ${jobs} job(s))`,
      )
    }
  }

  /**
   * 把旧 workflows 记录里内嵌的 `versions` 迁成独立文件。
   *
   * 一个版本写一个 `<workflowId>/versions/<version>.json`；文件已存在时直接沿用
   * （不算失败），全部版本落盘成功后才把记录改写成不含 `versions` 的新形状。
   * 写文件失败时保持记录原样并抛出，下次打开可以重试。幂等：第二次打开不再写。
   */
  private async migrateEmbeddedVersions(): Promise<void> {
    let migrated = 0
    for (const [id, record] of this.domain.table('workflows').entries()) {
      const snapshots = embeddedVersionsOf(record)
      if (snapshots === undefined) continue
      for (const snapshot of snapshots) {
        try {
          await writeWorkflowVersionFile(this.dataDir, id, snapshot)
          migrated += 1
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw new Error(
              `workflow: could not migrate version ${String(snapshot.version)} of ${id}: ${errorMessage(error)}`,
            )
          }
          // 文件已存在：直接读，不算失败。
        }
      }
      await this.domain.table('workflows').update(id, (current) => {
        const next: Record<string, unknown> = { ...current }
        delete next.versions
        return next as unknown as WorkflowRecord
      })
    }
    if (migrated > 0) {
      this.logger?.info?.(`workflow: migrated ${migrated} embedded workflow version file(s)`)
    }
  }

  /**
   * 从版本文件加载同步缓存。
   *
   * 单个文件损坏只记 warn 并跳过，不让一个坏文件卡住整个插件；缺失版本会让
   * 引用它的作业在下面的补水校验里被标记。
   */
  private async loadVersionFiles(): Promise<void> {
    this.versions.clear()
    for (const [id] of this.domain.table('workflows').entries()) {
      const cached = new Map<number, WorkflowVersionRecord>()
      this.versions.set(id, cached)
      let files: WorkflowVersionFile[]
      try {
        files = await listWorkflowVersionFiles(this.dataDir, id)
      } catch (error) {
        this.logger?.warn?.(
          `workflow: could not list version snapshots of ${id}: ${errorMessage(error)}`,
        )
        continue
      }
      for (const entry of files) {
        try {
          const snapshot = await readWorkflowVersionFile(entry.file)
          if (
            snapshot === null ||
            typeof snapshot !== 'object' ||
            typeof snapshot.createdAt !== 'string' ||
            snapshot.definition === null ||
            typeof snapshot.definition !== 'object'
          ) {
            throw new Error('invalid shape')
          }
          cached.set(entry.version, {
            version: entry.version,
            definition: snapshot.definition,
            createdAt: snapshot.createdAt,
          })
        } catch (error) {
          this.logger?.warn?.(
            `workflow: could not load version ${String(entry.version)} of ${id}: ${errorMessage(error)}`,
          )
        }
      }
    }
  }

  /**
   * 自愈 `latestVersion`：记录落后于磁盘上已有的版本文件时把记录追平。
   *
   * `saveWorkflowVersion` 先写版本文件、再更新记录；进程在两步之间崩溃会留下
   * 「文件版本号大于 `latestVersion`」的中间态，之后每次保存都会用同一个版本号
   * 撞上已存在的文件（EEXIST），工作流再也存不了新版。这里以文件为准追平记录，
   * 且不改 `updatedAt`（自愈不是用户编辑）。幂等：已经追平时不产生写入。
   */
  private async recoverLatestVersions(): Promise<void> {
    let recovered = 0
    for (const [id, record] of this.domain.table('workflows').entries()) {
      const cached = this.versions.get(id)
      if (cached === undefined || cached.size === 0) continue
      let latest = 0
      for (const version of cached.keys()) latest = Math.max(latest, version)
      if (latest <= record.latestVersion) continue
      await this.domain.table('workflows').update(id, (current) => ({
        ...current,
        latestVersion: Math.max(current.latestVersion, latest),
      }))
      recovered += 1
    }
    if (recovered > 0) {
      this.logger?.info?.(`workflow: recovered latestVersion of ${recovered} workflow(s)`)
    }
  }

  /**
   * 把版本文件里 v7 的定义快照升到 v8：主体的 `name` 改名成 `id`。
   *
   * 作业快照（旧记录内嵌的 `definition`）保持 v7 形状，读取时按旧字段兜底；
   * 这里只动工作流版本文件。迁移是唯一允许覆盖已有版本文件的场景；v8 定义
   * 不产生写入，重复打开不再汇报条数。
   */
  private async migrateWorkflowDefinitionsToV8(): Promise<void> {
    let workflows = 0
    let definitions = 0
    for (const [id, cached] of this.versions) {
      let changed = false
      for (const [version, snapshot] of cached) {
        const definition = migrateWorkflowDefinitionToV8(snapshot.definition)
        if (definition === snapshot.definition) continue
        const migrated: WorkflowVersionRecord = { ...snapshot, definition }
        await writeWorkflowVersionFile(this.dataDir, id, migrated, { overwrite: true })
        cached.set(version, migrated)
        changed = true
        definitions += 1
      }
      if (changed) workflows += 1
    }
    if (definitions > 0) {
      this.logger?.info?.(
        `workflow: migrated ${definitions} workflow definition(s) to v8 (${workflows} workflow(s))`,
      )
    }
  }

  /**
   * 作业定义补水校验：作业指向 `(workflowId, workflowVersion)`，定义要么内嵌在
   * 旧记录里，要么由版本缓存补水。两者都没有说明数据损坏，只 warn 跳过，不
   * 抛错卡死插件（这类作业在读取时按不存在处理）。
   */
  private warnUnhydratableJobs(): void {
    for (const [id, record] of this.domain.table('jobs').entries()) {
      if (embeddedJobDefinition(record) !== undefined) continue
      const workflowId = typeof record.workflowId === 'string' ? record.workflowId : ''
      const workflowVersion =
        typeof record.workflowVersion === 'number' ? record.workflowVersion : 0
      if (workflowId !== '' && this.findVersion(workflowId, workflowVersion) !== undefined) continue
      this.logger?.warn?.(
        `workflow: job ${id} points to a missing workflow version (${workflowId || 'unknown'} v${String(workflowVersion)}); skipping it`,
      )
    }
  }

  /** 打开域之后的初始化：键唯一性、版本快照迁移、旧草稿启用、作业编号回填。 */
  async init(): Promise<void> {
    for (const [key, record] of this.domain.table('workflows').entries()) {
      if (key !== record.id)
        throw new Error(`workflows: stored key "${key}" differs from record id`)
    }
    for (const [key, record] of this.domain.table('jobs').entries()) {
      if (key !== record.id) throw new Error(`jobs: stored key "${key}" differs from record id`)
    }
    for (const [key, record] of this.domain.table('tasks').entries()) {
      if (key !== record.id) throw new Error(`tasks: stored key "${key}" differs from record id`)
    }
    for (const [key, record] of this.domain.table('attempts').entries()) {
      if (key !== record.id) throw new Error(`attempts: stored key "${key}" differs from record id`)
    }
    for (const [key, record] of this.domain.table('attachments').entries()) {
      if (key !== record.id) {
        throw new Error(`attachments: stored key "${key}" differs from record id`)
      }
    }
    await this.migrateEmbeddedVersions()
    await this.loadVersionFiles()
    await this.recoverLatestVersions()
    await this.normalizeLegacyWorkerKinds()
    await this.migrateWorkflowDefinitionsToV8()
    // 旧版本把新建工作流保存为 draft，要求人工激活；现在新建即启用。
    // 这里把遗留草稿一次性归一为启用，且只做一次幂等更新。
    let promoted = 0
    for (const [id, record] of this.domain.table('workflows').entries()) {
      if (record.status !== 'draft') continue
      await this.domain.table('workflows').update(id, (current) => ({
        ...current,
        status: 'active',
      }))
      promoted += 1
    }
    if (promoted > 0) {
      this.logger?.info?.(`workflow: enabled ${promoted} legacy draft workflow(s)`)
    }
    // 作业编号在所属工作流内递增；记录损坏或迁移丢字段时按已有作业回填。
    const maxSeq = new Map<string, number>()
    for (const [, job] of this.domain.table('jobs').entries()) {
      maxSeq.set(job.workflowId, Math.max(maxSeq.get(job.workflowId) ?? 0, job.seq))
    }
    for (const [workflowId, seq] of maxSeq) {
      const workflow = this.domain.table('workflows').get(workflowId)
      if (workflow === undefined) {
        this.logger?.warn?.(`workflow: job ${workflowId} has no workflow record`)
        continue
      }
      if (workflow.jobSeq >= seq) continue
      await this.domain.table('workflows').update(workflowId, (current) => ({
        ...current,
        jobSeq: seq,
        updatedAt: nowIso(),
      }))
    }
    this.warnUnhydratableJobs()
  }

  /**
   * 关闭存储域。
   *
   * @returns 无返回值
   */
  async close(): Promise<void> {
    await this.domain.close()
  }

  // ---------------------------------------------------------------------
  // 工作流
  // ---------------------------------------------------------------------

  /**
   * 新建一条工作流（版本 1，默认启用）。
   *
   * @param input 名称、描述与定义
   * @returns 新建的记录
   */
  async createWorkflow(input: CreateWorkflowInput): Promise<WorkflowRecord> {
    const createdAt = nowIso()
    const record: WorkflowRecord = {
      id: newWorkflowId(),
      name: input.name,
      description: input.description,
      status: input.status ?? 'active',
      latestVersion: 1,
      jobSeq: 0,
      createdAt,
      updatedAt: createdAt,
    }
    const versionRecord: WorkflowVersionRecord = {
      version: 1,
      definition: input.definition,
      createdAt,
    }
    // 先落版本文件再落记录：记录一出现就必须能读到它锁定的版本。
    await writeWorkflowVersionFile(this.dataDir, record.id, versionRecord)
    await this.domain.table('workflows').put(record.id, record)
    this.cacheVersion(record.id, versionRecord)
    return record
  }

  /**
   * 取一条工作流记录。
   *
   * @param workflowId 工作流 id
   * @returns 记录；不存在时是 undefined
   */
  getWorkflow(workflowId: string): WorkflowRecord | undefined {
    return this.domain.table('workflows').get(workflowId)
  }

  /**
   * 全部工作流记录（按更新时间倒序）。
   *
   * @returns 工作流记录
   */
  listWorkflows(): WorkflowRecord[] {
    const records = [...this.domain.table('workflows').entries()].map(([, record]) => record)
    return records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  }

  /**
   * 保存一个工作流新版本；名称 / 描述同步为最新定义里的值。
   *
   * 新版本号是 `latestVersion + 1`，先以独占方式写新文件（`flag: 'wx'`），
   * 成功后更新记录。版本文件一旦落盘就锁定，不会覆盖。
   *
   * 并发保存同一工作流时两个调用可能算出同一个版本号：写文件撞上 `EEXIST`
   * 的一个重读记录后换下一个版本号重试（最多 {@link SAVE_VERSION_ATTEMPTS} 次），
   * 因此不会有一个调用被并发写失败。记录已被别的保存推进时用 `Math.max` 保留
   * 较大值，避免把 `latestVersion` 写回小值。
   *
   * @param workflowId 工作流 id
   * @param definition 已校验的定义
   * @returns 更新后的记录
   * @throws 工作流不存在或重试耗尽时抛出
   */
  async saveWorkflowVersion(
    workflowId: string,
    definition: WorkflowDefinition,
  ): Promise<WorkflowRecord> {
    // 重试时跳过已知被占用的版本号：该版本的记录可能还没追上文件。
    let nextVersion = 0
    for (let attempt = 0; attempt < SAVE_VERSION_ATTEMPTS; attempt += 1) {
      const current = this.getWorkflow(workflowId)
      if (current === undefined) {
        throw new Error(`workflows: workflow not found: ${workflowId}`)
      }
      const updatedAt = nowIso()
      const version = Math.max(current.latestVersion + 1, nextVersion)
      const versionRecord: WorkflowVersionRecord = { version, definition, createdAt: updatedAt }
      try {
        await writeWorkflowVersionFile(this.dataDir, workflowId, versionRecord)
      } catch (error) {
        if (!isAlreadyExistsError(error)) throw error
        // 另一个保存抢先占了这个版本号：重读记录后换下一个版本号重试。
        nextVersion = version + 1
        continue
      }
      const record = await this.domain.table('workflows').update(workflowId, (latest) => ({
        ...latest,
        latestVersion: Math.max(latest.latestVersion, version),
        name: definition.name,
        description: definition.description ?? '',
        updatedAt,
      }))
      this.cacheVersion(workflowId, versionRecord)
      return record
    }
    throw new Error(
      `workflows: could not save a new version of ${workflowId} after ${String(SAVE_VERSION_ATTEMPTS)} attempts`,
    )
  }

  /**
   * 改工作流状态；`retired` 表示停用，`active` 表示可用。
   *
   * @param workflowId 工作流 id
   * @param status 新状态
   * @returns 更新后的记录
   */
  async setWorkflowStatus(workflowId: string, status: WorkflowStatus): Promise<WorkflowRecord> {
    return await this.domain.table('workflows').update(workflowId, (current) => ({
      ...current,
      status,
      updatedAt: nowIso(),
    }))
  }

  /**
   * 停用 / 重新启用；停用后状态是 `retired`。
   *
   * @param workflowId 工作流 id
   * @param active 是否可用
   * @returns 更新后的记录
   */
  async activateWorkflow(workflowId: string, active: boolean): Promise<WorkflowRecord> {
    return await this.setWorkflowStatus(workflowId, active ? 'active' : 'retired')
  }

  /**
   * 取工作流的某个版本（默认最新）。
   *
   * @param workflowId 工作流 id
   * @param version 版本号；省略取最新
   * @returns 工作流与版本记录；不存在时是 null
   */
  readWorkflowVersion(workflowId: string, version?: number): WorkflowWithVersion | null {
    const record = this.getWorkflow(workflowId)
    if (record === undefined) return null
    const target = version ?? record.latestVersion
    const versionRecord = this.findVersion(workflowId, target)
    if (versionRecord === undefined) return null
    return { record, version: target, versionRecord }
  }

  /**
   * 取一个工作流的全部版本快照（按版本升序）。
   *
   * 同步读内存缓存；执行者引用面统计、版本历史这类需要遍历全部定义的场景用。
   *
   * @param workflowId 工作流 id
   * @returns 版本快照；工作流不存在时是空数组
   */
  listWorkflowVersions(workflowId: string): WorkflowVersionRecord[] {
    const cached = this.versions.get(workflowId)
    if (cached === undefined) return []
    return [...cached.values()].sort((left, right) => left.version - right.version)
  }

  /**
   * 在当前工作流内分配下一个作业编号（原子递增）。
   *
   * @param workflowId 工作流 id
   * @returns 递增后的作业编号
   */
  async allocateJobSeq(workflowId: string): Promise<number> {
    const updated = await this.domain.table('workflows').update(workflowId, (current) => ({
      ...current,
      jobSeq: current.jobSeq + 1,
      updatedAt: nowIso(),
    }))
    return updated.jobSeq
  }

  /**
   * 统计工作流下的作业数。
   *
   * @param workflowId 工作流 id
   * @returns 作业数
   */
  countJobs(workflowId: string): number {
    let count = 0
    for (const [, job] of this.domain.table('jobs').entries()) {
      if (job.workflowId === workflowId) count += 1
    }
    return count
  }

  // ---------------------------------------------------------------------
  // 作业
  // ---------------------------------------------------------------------

  /**
   * 补水一条作业记录的定义。
   *
   * 旧记录内嵌的 `definition` 优先原样使用；新记录只落 `(workflowId,
   * workflowVersion)`，用锁定版本的快照补齐。两者都拿不到时返回 undefined
   * （数据损坏，按作业不存在处理）。
   */
  private hydrateJob(record: JobRecord | undefined): JobRecord | undefined {
    if (record === undefined) return undefined
    const embedded = embeddedJobDefinition(record)
    if (embedded !== undefined) return record
    if (typeof record.workflowId !== 'string' || typeof record.workflowVersion !== 'number') {
      return undefined
    }
    const version = this.findVersion(record.workflowId, record.workflowVersion)
    if (version === undefined) return undefined
    return { ...record, definition: version.definition }
  }

  /**
   * 插入一条作业记录。
   *
   * 定义不落盘：作业用 `(workflowId, workflowVersion)` 指向锁定的版本快照。
   *
   * @param job 作业记录
   * @returns 无返回值
   */
  async insertJob(job: JobRecord): Promise<void> {
    await this.domain.table('jobs').put(job.id, withoutJobDefinition(job))
  }

  /**
   * 取作业记录（定义按锁定版本补水）。
   *
   * @param jobId 作业 id
   * @returns 作业；不存在（或定义无法补水）时是 undefined
   */
  getJob(jobId: string): JobRecord | undefined {
    return this.hydrateJob(this.domain.table('jobs').get(jobId))
  }

  /**
   * 列出某个工作流下的作业（按编号倒序）。
   *
   * @param workflowId 工作流 id
   * @returns 作业记录
   */
  listJobs(workflowId: string): JobRecord[] {
    const jobs: JobRecord[] = []
    for (const [, record] of this.domain.table('jobs').entries()) {
      if (record.workflowId !== workflowId) continue
      const job = this.hydrateJob(record)
      if (job !== undefined) jobs.push(job)
    }
    return jobs.sort((left, right) => right.seq - left.seq)
  }

  /**
   * 全部作业（恢复时用）。
   *
   * @returns 作业记录
   */
  allJobs(): JobRecord[] {
    const jobs: JobRecord[] = []
    for (const [, record] of this.domain.table('jobs').entries()) {
      const job = this.hydrateJob(record)
      if (job !== undefined) jobs.push(job)
    }
    return jobs
  }

  /**
   * 原子更新作业记录。
   *
   * 更新函数拿到的是补水后的记录（带 definition）；新记录落盘时仍然剥离定义，
   * 旧记录内嵌的定义保持原样，避免更新后丢失旧快照。
   *
   * @param jobId 作业 id
   * @param update 纯函数：当前记录 → 新记录
   * @returns 新记录（带 definition）
   * @throws 作业没有可用的定义快照时抛出
   */
  async updateJob(jobId: string, update: (current: JobRecord) => JobRecord): Promise<JobRecord> {
    let next: JobRecord | undefined
    const stored = await this.domain.table('jobs').update(jobId, (current) => {
      const hydrated = this.hydrateJob(current)
      if (hydrated === undefined) {
        throw new Error(`workflows: job ${jobId} has no workflow version to hydrate its definition`)
      }
      next = update(hydrated)
      return embeddedJobDefinition(current) === undefined ? withoutJobDefinition(next) : next
    })
    const result = this.hydrateJob(stored) ?? next
    if (result === undefined) {
      throw new Error(`workflows: job ${jobId} has no workflow version to hydrate its definition`)
    }
    return result
  }

  // ---------------------------------------------------------------------
  // 任务
  // ---------------------------------------------------------------------

  /**
   * 插入一条任务记录。
   *
   * @param task 任务记录
   * @returns 无返回值
   */
  async insertTask(task: TaskRecord): Promise<void> {
    await this.domain.table('tasks').put(task.id, task)
  }

  /**
   * 取任务记录。
   *
   * @param taskId 任务 id
   * @returns 任务；不存在时是 undefined
   */
  getTask(taskId: string): TaskRecord | undefined {
    return this.domain.table('tasks').get(taskId)
  }

  /**
   * 列出某个作业的全部任务（按创建时间升序）。
   *
   * @param jobId 作业 id
   * @returns 任务记录
   */
  listTasks(jobId: string): TaskRecord[] {
    const tasks: TaskRecord[] = []
    for (const [, task] of this.domain.table('tasks').entries()) {
      if (task.jobId === jobId) tasks.push(task)
    }
    return tasks.sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.id.localeCompare(right.id)
        : left.createdAt.localeCompare(right.createdAt),
    )
  }

  /**
   * 原子更新一条任务记录。
   *
   * @param taskId 任务 id
   * @param update 纯函数：当前记录 → 新记录
   * @returns 新记录
   */
  async updateTask(
    taskId: string,
    update: (current: TaskRecord) => TaskRecord,
  ): Promise<TaskRecord> {
    return await this.domain.table('tasks').update(taskId, update)
  }

  // ---------------------------------------------------------------------
  // 执行记录
  // ---------------------------------------------------------------------

  /**
   * 插入一条执行记录。
   *
   * @param attempt 执行记录
   * @returns 无返回值
   */
  async insertAttempt(attempt: AttemptRecord): Promise<void> {
    await this.domain.table('attempts').put(attempt.id, attempt)
  }

  /**
   * 取执行记录。
   *
   * @param attemptId 执行记录 id
   * @returns 执行记录；不存在时是 undefined
   */
  getAttempt(attemptId: string): AttemptRecord | undefined {
    return this.domain.table('attempts').get(attemptId)
  }

  /**
   * 按 id 顺序列出某个任务的执行记录。
   *
   * @param taskId 任务 id
   * @returns 执行记录
   */
  listAttempts(taskId: string): AttemptRecord[] {
    const attempts: AttemptRecord[] = []
    for (const [, attempt] of this.domain.table('attempts').entries()) {
      if (attempt.taskId === taskId) attempts.push(attempt)
    }
    return attempts.sort((left, right) => left.startedAt.localeCompare(right.startedAt))
  }

  /**
   * 列出某个作业的全部执行记录（按开始时间升序）。
   *
   * 归档作业时用它收集作业引用过的全部会话。
   *
   * @param jobId 作业 id
   * @returns 执行记录
   */
  listJobAttempts(jobId: string): AttemptRecord[] {
    const attempts: AttemptRecord[] = []
    for (const [, attempt] of this.domain.table('attempts').entries()) {
      if (attempt.jobId === jobId) attempts.push(attempt)
    }
    return attempts.sort((left, right) => left.startedAt.localeCompare(right.startedAt))
  }

  /**
   * 原子更新一条执行记录。
   *
   * @param attemptId 执行记录 id
   * @param update 纯函数：当前记录 → 新记录
   * @returns 新记录
   */
  async updateAttempt(
    attemptId: string,
    update: (current: AttemptRecord) => AttemptRecord,
  ): Promise<AttemptRecord> {
    return await this.domain.table('attempts').update(attemptId, update)
  }

  // ---------------------------------------------------------------------
  // 附件
  // ---------------------------------------------------------------------

  /**
   * 插入一条附件元数据。
   *
   * @param attachment 附件记录
   * @returns 无返回值
   */
  async insertAttachment(attachment: AttachmentRecord): Promise<void> {
    await this.domain.table('attachments').put(attachment.id, attachment)
  }

  /**
   * 取附件元数据。
   *
   * @param attachmentId 附件 id
   * @returns 附件；不存在时是 undefined
   */
  getAttachment(attachmentId: string): AttachmentRecord | undefined {
    return this.domain.table('attachments').get(attachmentId)
  }

  /**
   * 列出某个作业的附件库（按创建时间升序）。
   *
   * @param jobId 作业 id
   * @returns 附件记录
   */
  listAttachments(jobId: string): AttachmentRecord[] {
    const attachments: AttachmentRecord[] = []
    for (const [, attachment] of this.domain.table('attachments').entries()) {
      if (attachment.jobId === jobId) attachments.push(attachment)
    }
    return attachments.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  // ---------------------------------------------------------------------
  // 作业队列与目录
  // ---------------------------------------------------------------------

  /**
   * 串行执行一个作业的状态变更。
   *
   * @param jobId 作业 id
   * @param task 异步任务
   * @returns 任务结果
   */
  runExclusive<T>(jobId: string, task: () => Promise<T>): Promise<T> {
    return this.queue.run(jobId, task)
  }

  /**
   * 当前有排队任务的作业数（诊断 / 测试用）。
   *
   * @returns 队列数量
   */
  get queueSize(): number {
    return this.queue.size
  }

  /**
   * 计算作业目录布局。
   *
   * @param jobId 作业 id
   * @returns 目录布局
   */
  paths(jobId: string): JobPaths {
    return jobPaths(this.dataDir, jobId)
  }

  /**
   * 建好作业目录。
   *
   * @param jobId 作业 id
   * @returns 目录布局
   */
  async ensureJobDirectories(jobId: string): Promise<JobPaths> {
    const paths = this.paths(jobId)
    await ensureJobDirectories(paths)
    return paths
  }

  /**
   * 写一份大文本到作业目录。
   *
   * @param jobId 作业 id
   * @param kind prompt / 结果
   * @param name 文件名
   * @param text 文本
   * @returns 相对作业根目录的路径
   */
  async writeText(
    jobId: string,
    kind: 'prompts' | 'results',
    name: string,
    text: string,
  ): Promise<string> {
    return await writeJobText(this.paths(jobId), kind, name, text)
  }

  /**
   * 读一份作业目录里的大文本。
   *
   * @param jobId 作业 id
   * @param relative 相对路径
   * @returns 文本；不存在时是 null
   */
  async readText(jobId: string, relative: string): Promise<string | null> {
    return await readJobText(this.paths(jobId), relative)
  }

  /**
   * 校验并返回一个安全的作业 id（路由参数用）。
   *
   * @param jobId 作业 id
   * @returns 原值
   */
  assertJobId(jobId: string): string {
    return assertSafeSegment(jobId, 'job id')
  }
}
