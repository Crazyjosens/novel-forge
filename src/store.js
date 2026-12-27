/**
 * File-first work store with immutable versions.
 *
 * Layout: works/<workId>/work.json + works/<workId>/versions/vNNNNNN.md.
 * Saving and rolling back always append a new immutable version; no existing
 * version file or historical manifest entry is ever overwritten.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { validateMethodRefs } from './method-stub.js'
import {
  assertSafeId,
  resolveInside,
  versionFileName,
  versionRel,
  versionsDir,
  workDir,
  workFile,
  worksDir,
} from './paths.js'
import { assertWorkType } from './publication.js'
import { commitFiles, recoverTransactions, readCommittedFile } from './transaction.js'

export const WORK_FORMAT_VERSION = 1
export const MAX_TITLE_LENGTH = 200
export const MAX_CONTENT_BYTES = 8 * 1024 * 1024

function nowIso() {
  return new Date().toISOString()
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function normalizeTitle(title) {
  if (typeof title !== 'string') throw new NovelForgeError('invalid-title', '作品标题必须是字符串。')
  const trimmed = title.trim()
  if (trimmed === '' || trimmed.length > MAX_TITLE_LENGTH) {
    throw new NovelForgeError('invalid-title', `作品标题需为 1–${MAX_TITLE_LENGTH} 个字符。`)
  }
  return trimmed
}

function normalizeContent(content) {
  if (typeof content !== 'string') throw new NovelForgeError('invalid-content', '作品内容必须是字符串。')
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
    throw new NovelForgeError('content-too-large', '作品内容超过 8 MiB 上限。')
  }
  return content
}

function normalizeLabel(label) {
  if (label === undefined || label === null) return ''
  if (typeof label !== 'string') throw new NovelForgeError('invalid-label', '版本说明必须是字符串。')
  return label.trim().slice(0, 120)
}

export function validateWorkRecord(record, expectedId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new NovelForgeError('corrupt-work', '作品文件损坏：不是对象。')
  }
  if (record.schemaVersion !== WORK_FORMAT_VERSION) {
    throw new NovelForgeError('corrupt-work', `作品格式版本不受支持：${String(record.schemaVersion)}`)
  }
  if (record.id !== expectedId) throw new NovelForgeError('corrupt-work', '作品文件 id 与目录不一致。')
  if (typeof record.title !== 'string' || record.title.trim() === '') throw new NovelForgeError('corrupt-work', '作品标题缺失。')
  if (!['private_continuation_no_publish', 'original_uploadable'].includes(record.type)) {
    throw new NovelForgeError('corrupt-work', `作品类型不合法：${String(record.type)}`)
  }
  if (!Number.isInteger(record.currentVersion) || record.currentVersion < 1) {
    throw new NovelForgeError('corrupt-work', '作品 currentVersion 不合法。')
  }
  if (!Array.isArray(record.versions) || record.versions.length === 0) {
    throw new NovelForgeError('corrupt-work', '作品版本清单缺失。')
  }
  if (record.currentVersion > record.versions.length) {
    throw new NovelForgeError('corrupt-work', '作品 currentVersion 超出已登记版本。')
  }
  if (!Array.isArray(record.methodRefs) || record.methodRefs.length > 0) {
    throw new NovelForgeError('corrupt-work', 'S0 作品的 methodRefs 必须为空占位。')
  }
  for (let index = 0; index < record.versions.length; index += 1) {
    const entry = record.versions[index]
    const expectedVersion = index + 1
    if (!entry || typeof entry !== 'object' || entry.version !== expectedVersion) {
      throw new NovelForgeError('corrupt-work', `版本清单第 ${expectedVersion} 项不连续或损坏。`)
    }
    if (entry.file !== versionFileName(expectedVersion)) {
      throw new NovelForgeError('corrupt-work', `版本 ${expectedVersion} 文件名字段不合法。`)
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new NovelForgeError('corrupt-work', `版本 ${expectedVersion} 缺少有效 sha256。`)
    }
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) {
      throw new NovelForgeError('corrupt-work', `版本 ${expectedVersion} 字节数不合法。`)
    }
    if (typeof entry.createdAt !== 'string') throw new NovelForgeError('corrupt-work', `版本 ${expectedVersion} 缺少创建时间。`)
  }
  return record
}

export async function readWorkRecord(dataRoot, workId) {
  assertSafeId(workId, 'workId')
  let raw
  try {
    raw = await readCommittedFile(dataRoot, `works/${workId}/work.json`)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('work-not-found', `作品不存在：${workId}`)
    throw error
  }
  let record
  try {
    record = JSON.parse(raw)
  } catch {
    throw new NovelForgeError('corrupt-work', `作品文件不是合法 JSON：${workId}`)
  }
  const checked = validateWorkRecord(record, workId)
  if (checked.type === 'original_uploadable') {
    for (const name of ['source','sealed-drafts','continuation']) {
      const exists = await stat(join(workDir(dataRoot, workId), name)).then(() => true).catch(e => { if (e.code === 'ENOENT') return false; throw e })
      if (exists) throw new NovelForgeError('publication-forbidden', '原创元数据与私续数据域冲突。')
    }
  }
  return checked
}

function versionEntry(work, version) {
  const entry = work.versions[version - 1]
  if (!entry || entry.version !== version) throw new NovelForgeError('version-not-found', `版本不存在：v${version}`)
  return entry
}

async function readVersionContent(dataRoot, workId, entry) {
  const expectedRel = versionRel(entry.version)
  if (entry.file !== versionFileName(entry.version)) {
    throw new NovelForgeError('corrupt-version', `版本文件名不合法：${entry.file}`)
  }
  const file = resolveInside(workDir(dataRoot, workId), expectedRel)
  let data
  try {
    data = await readFile(file)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('corrupt-version', `版本文件缺失：v${entry.version}`)
    throw error
  }
  const actual = sha256(data)
  if (actual !== entry.sha256) {
    throw new NovelForgeError('corrupt-version', `版本 v${entry.version} 内容校验失败（sha256 不一致）。`, { expected: entry.sha256, actual })
  }
  if (data.byteLength !== entry.bytes) {
    throw new NovelForgeError('corrupt-version', `版本 v${entry.version} 字节数与清单不一致。`)
  }
  return data.toString('utf8')
}

export async function createWork(dataRoot, input = {}) {
  if (!input || typeof input !== 'object') throw new NovelForgeError('invalid-work', '创建作品参数必须是对象。')
  const title = normalizeTitle(input.title)
  const type = assertWorkType(input.type)
  const content = normalizeContent(input.content ?? '')
  const methodRefs = validateMethodRefs(input.methodRefs)
  const id = input.id ?? `w-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
  assertSafeId(id, 'workId')
  return withDataLock(dataRoot, { purpose: 'work create' }, async () => {
    await recoverTransactions(dataRoot)
    try {
      await stat(workDir(dataRoot, id))
      throw new NovelForgeError('work-exists', `作品已存在：${id}`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const now = nowIso()
    const contentBuffer = Buffer.from(content, 'utf8')
    const firstVersion = {
      version: 1,
      file: versionFileName(1),
      sha256: sha256(contentBuffer),
      bytes: contentBuffer.byteLength,
      createdAt: now,
      label: normalizeLabel(input.label ?? '初始版本'),
    }
    const work = {
      schemaVersion: WORK_FORMAT_VERSION,
      id,
      title,
      type,
      createdAt: now,
      updatedAt: now,
      currentVersion: 1,
      versions: [firstVersion],
      methodRefs,
    }
    const base = `works/${id}`
    await commitFiles(dataRoot, [
      { rel: `${base}/${versionRel(1)}`, content: content },
      { rel: `${base}/work.json`, content: `${JSON.stringify(work, null, 2)}\n` },
    ], { txId: `tx-${Date.now()}-${randomUUID().slice(0, 8)}` })
    return { work, content, version: 1 }
  })
}

export async function openWork(dataRoot, workId) {
  assertSafeId(workId, 'workId')
  const work = await readWorkRecord(dataRoot, workId)
  const entry = versionEntry(work, work.currentVersion)
  const content = await readVersionContent(dataRoot, workId, entry)
  return { work, content, version: entry.version, sha256: entry.sha256 }
}

export async function readVersion(dataRoot, workId, version) {
  assertSafeId(workId, 'workId')
  if (!Number.isInteger(version) || version < 1) throw new NovelForgeError('version-not-found', `版本号不合法：${String(version)}`)
  const work = await readWorkRecord(dataRoot, workId)
  const entry = versionEntry(work, version)
  const content = await readVersionContent(dataRoot, workId, entry)
  return { work, content, version, entry, sha256: entry.sha256 }
}

// Internal helper; caller holds the data-root lock. Never publish changes
// until the complete enclosing transaction commits.
export async function stageWorkVersion(dataRoot, workId, input) {
  const content = normalizeContent(input.content), label = normalizeLabel(input.label)
  const work = await readWorkRecord(dataRoot, workId)
  const nextVersion = work.versions.length + 1
  const contentBuffer = Buffer.from(content, 'utf8'), now = nowIso()
  const entry = { version: nextVersion, file: versionFileName(nextVersion), sha256: sha256(contentBuffer),
    bytes: contentBuffer.byteLength, createdAt: now, label: label || `保存 v${nextVersion}` }
  const nextWork = { ...work, updatedAt: now, currentVersion: nextVersion, versions: [...work.versions, entry] }
  const base = `works/${workId}`
  return { work: nextWork, content, version: nextVersion, entry, changes: [
    { rel: `${base}/${versionRel(nextVersion)}`, content },
    { rel: `${base}/work.json`, content: JSON.stringify(nextWork, null, 2) + '\n' },
  ] }
}
export async function saveWork(dataRoot, workId, input = {}) {
  assertSafeId(workId, 'workId')
  if (!input || typeof input !== 'object') throw new NovelForgeError('invalid-work', '保存参数必须是对象。')
  return withDataLock(dataRoot, { purpose: 'work save' }, async () => {
    await recoverTransactions(dataRoot)
    const staged = await stageWorkVersion(dataRoot, workId, input)
    await commitFiles(dataRoot, staged.changes)
    const { changes, ...result } = staged
    return result
  })
}

/**
 * Roll back by appending a new immutable version whose content equals the
 * chosen historical version. Existing versions and the audit trail stay intact.
 */
export async function rollbackWork(dataRoot, workId, targetVersion, options = {}) {
  assertSafeId(workId, 'workId')
  return withDataLock(dataRoot, { purpose: 'work rollback' }, async () => {
    await recoverTransactions(dataRoot)
    const work = await readWorkRecord(dataRoot, workId)
    const targetEntry = versionEntry(work, targetVersion)
    const content = await readVersionContent(dataRoot, workId, targetEntry)
    const nextVersion = work.versions.length + 1
    const contentBuffer = Buffer.from(content, 'utf8')
    const now = nowIso()
    const entry = {
      version: nextVersion,
      file: versionFileName(nextVersion),
      sha256: sha256(contentBuffer),
      bytes: contentBuffer.byteLength,
      createdAt: now,
      label: normalizeLabel(options.label ?? `回退至 v${targetVersion}`),
      restoredFrom: targetVersion,
    }
    const nextWork = {
      ...work,
      updatedAt: now,
      currentVersion: nextVersion,
      versions: [...work.versions, entry],
    }
    const base = `works/${workId}`
    await commitFiles(dataRoot, [
      { rel: `${base}/${versionRel(nextVersion)}`, content },
      { rel: `${base}/work.json`, content: `${JSON.stringify(nextWork, null, 2)}\n` },
    ])
    return { work: nextWork, content, version: nextVersion, entry }
  })
}

export async function listWorks(dataRoot) {
  let entries
  try {
    entries = await readdir(worksDir(dataRoot), { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const works = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const work = await readWorkRecord(dataRoot, entry.name)
      works.push({
        id: work.id,
        title: work.title,
        type: work.type,
        currentVersion: work.currentVersion,
        versionCount: work.versions.length,
        updatedAt: work.updatedAt,
        createdAt: work.createdAt,
        corrupt: false,
      })
    } catch (error) {
      // Empty/staging directories left by a rollback or deleted work are not works.
      if (error?.code === 'work-not-found') continue
      works.push({
        id: entry.name,
        title: entry.name,
        type: null,
        corrupt: true,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return works.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
}

export async function verifyWork(dataRoot, workId) {
  assertSafeId(workId, 'workId')
  let work
  try {
    work = await readWorkRecord(dataRoot, workId)
  } catch (error) {
    return { ok: false, workId, checked: 0, issues: [{ code: error?.code ?? 'error', message: error instanceof Error ? error.message : String(error) }] }
  }
  const issues = []
  let checked = 0
  for (const entry of work.versions) {
    try {
      await readVersionContent(dataRoot, workId, entry)
      checked += 1
    } catch (error) {
      issues.push({ code: error?.code ?? 'error', version: entry.version, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: issues.length === 0, workId, checked, expected: work.versions.length, currentVersion: work.currentVersion, issues }
}

export { writeFileAtomic, writeJsonAtomic }
