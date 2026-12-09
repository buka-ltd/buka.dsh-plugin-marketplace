/**
 * 作业目录布局、工作流版本快照与路径安全。
 *
 * 元数据进 `ctx.storageDomain`；大文本（渲染后的 prompt、结果全文）与附件文件
 * 放插件数据目录下的作业目录：
 *
 * ```text
 * <dataDir>/jobs/<jobId>/
 *   prompts/<attemptId>.md
 *   results/<attemptId>.txt
 *   attachments/<attachmentId>-<name>
 *   events.jsonl
 * ```
 *
 * 工作流定义快照一版一个文件，创建后不可覆盖：
 *
 * ```text
 * <dataDir>/workflows/<workflowId>/versions/<version>.json
 * ```
 *
 * 记录里只存相对路径，避免宿主机迁移目录后引用失效。所有 id 先校验成单个路径
 * 段再拼路径，防止 `../` 越界。
 *
 * @module @buka/dsh-plugin-workflows/store/dirs
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { WorkflowVersionRecord } from '../domain/types.ts'

/** 单个 id 允许的字符；记录 id 都是 `[a-z]+-...`（启动任务也是 `start-task`）。 */
const SAFE_SEGMENT = /^[A-Za-z0-9$][A-Za-z0-9._-]*$/u

/** 作业目录内的相对路径。 */
export interface JobPaths {
  /** 作业根目录。 */
  readonly root: string
  /** 渲染后的 prompt。 */
  readonly prompts: string
  /** 结果全文。 */
  readonly results: string
  /** 附件文件。 */
  readonly attachments: string
  /** 事件时间线（JSON Lines）。 */
  readonly events: string
}

/**
 * 校验一个 id / 文件名是单个安全的路径段。
 *
 * @param value 待校验的 id
 * @param label 出错信息里用的名称
 * @returns 原值
 * @throws id 不合法时抛出
 */
export function assertSafeSegment(value: string, label = 'id'): string {
  if (!SAFE_SEGMENT.test(value) || value === '.' || value === '..') {
    throw new Error(`invalid ${label}: ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * 计算一个作业的目录布局。
 *
 * @param dataDir 插件数据目录
 * @param jobId 作业 id
 * @returns 目录布局
 */
export function jobPaths(dataDir: string, jobId: string): JobPaths {
  const root = path.join(dataDir, 'jobs', assertSafeSegment(jobId, 'job id'))
  return {
    root,
    prompts: path.join(root, 'prompts'),
    results: path.join(root, 'results'),
    attachments: path.join(root, 'attachments'),
    events: path.join(root, 'events.jsonl'),
  }
}

/**
 * 建好一个作业的目录。
 *
 * @param paths 目录布局
 * @returns 无返回值
 */
export async function ensureJobDirectories(paths: JobPaths): Promise<void> {
  await Promise.all([
    fs.mkdir(paths.prompts, { recursive: true }),
    fs.mkdir(paths.results, { recursive: true }),
    fs.mkdir(paths.attachments, { recursive: true }),
  ])
}

/**
 * 把作业目录内的相对路径解析成绝对路径，并确保仍在作业根目录内。
 *
 * @param paths 目录布局
 * @param relative 记录里的相对路径
 * @returns 绝对路径
 * @throws 越界时抛出
 */
export function resolveJobFile(paths: JobPaths, relative: string): string {
  const absolute = path.resolve(paths.root, relative)
  const rel = path.relative(paths.root, absolute)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes the job directory: ${relative}`)
  }
  return absolute
}

/**
 * 写一份大文本到作业目录，返回相对作业根目录的路径。
 *
 * @param paths 目录布局
 * @param kind `prompts` / `results`
 * @param name 文件名（单个安全段）
 * @param text 文本
 * @returns 相对作业根目录的路径
 */
export async function writeJobText(
  paths: JobPaths,
  kind: 'prompts' | 'results',
  name: string,
  text: string,
): Promise<string> {
  const directory = kind === 'prompts' ? paths.prompts : paths.results
  const file = path.join(directory, `${assertSafeSegment(name, 'file name')}.txt`)
  await fs.writeFile(file, text, 'utf8')
  return path.relative(paths.root, file)
}

/**
 * 读一份作业目录里的大文本。
 *
 * @param paths 目录布局
 * @param relative 相对路径
 * @returns 文本；文件不存在时是 null
 */
export async function readJobText(paths: JobPaths, relative: string): Promise<string | null> {
  try {
    return await fs.readFile(resolveJobFile(paths, relative), 'utf8')
  } catch {
    return null
  }
}

/**
 * 一个工作流的版本快照目录。
 *
 * @param dataDir 插件数据目录
 * @param workflowId 工作流 id
 * @returns 版本目录的绝对路径
 */
export function workflowVersionsDir(dataDir: string, workflowId: string): string {
  return path.join(dataDir, 'workflows', assertSafeSegment(workflowId, 'workflow id'), 'versions')
}

/**
 * 一个工作流某个版本快照的文件路径。
 *
 * @param dataDir 插件数据目录
 * @param workflowId 工作流 id
 * @param version 版本号（正整数）
 * @returns 版本文件的绝对路径
 * @throws 版本号不是正整数时抛出
 */
export function workflowVersionFile(dataDir: string, workflowId: string, version: number): string {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`invalid workflow version: ${String(version)}`)
  }
  return path.join(workflowVersionsDir(dataDir, workflowId), `${String(version)}.json`)
}

/** 一个已落盘的版本快照文件。 */
export interface WorkflowVersionFile {
  /** 版本号（取自文件名）。 */
  readonly version: number
  /** 版本文件的绝对路径。 */
  readonly file: string
}

/**
 * 列出一个工作流已落盘的版本快照文件（按版本升序）。
 *
 * 目录不存在时返回空数组；目录里的文件名必须严格是 `<正整数>.json`，其它
 * 文件忽略，避免把临时文件当成版本。
 *
 * @param dataDir 插件数据目录
 * @param workflowId 工作流 id
 * @returns 版本文件列表
 */
export async function listWorkflowVersionFiles(
  dataDir: string,
  workflowId: string,
): Promise<WorkflowVersionFile[]> {
  const directory = workflowVersionsDir(dataDir, workflowId)
  let names: string[]
  try {
    names = await fs.readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: WorkflowVersionFile[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const version = Number.parseInt(name.slice(0, -'.json'.length), 10)
    if (!Number.isInteger(version) || version < 1) continue
    if (`${String(version)}.json` !== name) continue
    files.push({ version, file: path.join(directory, name) })
  }
  return files.sort((left, right) => left.version - right.version)
}

/**
 * 写一个版本快照文件。
 *
 * 默认用 `flag: 'wx'` 独占创建：版本一落盘就锁定，已存在即报错（不会覆盖）。
 * 只有迁移旧内嵌快照时允许 `overwrite: true` 写回同一文件。
 *
 * @param dataDir 插件数据目录
 * @param workflowId 工作流 id
 * @param record 版本快照
 * @param options 是否允许覆盖已有文件
 * @returns 无返回值
 * @throws 文件已存在且不允许覆盖时抛出
 */
export async function writeWorkflowVersionFile(
  dataDir: string,
  workflowId: string,
  record: WorkflowVersionRecord,
  options: { readonly overwrite?: boolean } = {},
): Promise<void> {
  const file = workflowVersionFile(dataDir, workflowId, record.version)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const text = `${JSON.stringify(record, null, 2)}\n`
  if (options.overwrite === true) {
    await fs.writeFile(file, text, 'utf8')
    return
  }
  await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' })
}

/**
 * 读一个版本快照文件。
 *
 * @param file 版本文件路径
 * @returns 解析出的版本快照
 * @throws 文件不可读或内容不是合法 JSON 时抛出
 */
export async function readWorkflowVersionFile(file: string): Promise<WorkflowVersionRecord> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as WorkflowVersionRecord
}
