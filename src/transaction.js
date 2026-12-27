/**
 * Journaled multi-file transactions under one data root.
 *
 * beginTransaction() stages every new file plus a snapshot of every previous
 * file inside .control/journal/<txId>/, then writes a durable manifest.
 * applyTransaction() replaces targets with atomic renames. If the process stops
 * anywhere before the journal directory is removed, recoverTransactions()
 * restores the previous state (or removes newly created files). A commit is
 * therefore all-or-nothing from the perspective of a later reader.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { controlDir, journalDir, resolveInside } from './paths.js'

const TX_FORMAT_VERSION = 1
const CONTROL_PREFIX = '.control'

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function nowIso() {
  return new Date().toISOString()
}

function assertChangeTarget(dataRoot, rel) {
  const target = resolveInside(dataRoot, rel)
  const normalized = rel.replaceAll('\\', '/')
  if (normalized === CONTROL_PREFIX || normalized.startsWith(`${CONTROL_PREFIX}/`)) {
    throw new NovelForgeError('invalid-path', '事务不能直接写入控制目录。')
  }
  return target
}

function manifestPath(txDir) {
  return join(txDir, 'manifest.json')
}

async function readManifest(txDir) {
  const raw = await readFile(manifestPath(txDir), 'utf8')
  const manifest = JSON.parse(raw)
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('manifest is not an object')
  if (manifest.formatVersion !== TX_FORMAT_VERSION) throw new Error('unsupported transaction format')
  if (typeof manifest.txId !== 'string' || !Array.isArray(manifest.changes)) throw new Error('manifest shape is invalid')
  for (const change of manifest.changes) {
    if (typeof change.rel !== 'string' || typeof change.index !== 'number') throw new Error('manifest change is invalid')
  }
  return manifest
}

/**
 * Stage changes. Each change is { rel, content?, delete? } where content is
 * string | Buffer. Caller must hold the data lock around begin/apply/cleanup.
 */
export async function beginTransaction(dataRoot, changes, options = {}) {
  if (!Array.isArray(changes) || changes.length === 0) {
    throw new NovelForgeError('invalid-transaction', '事务至少需要一个文件变更。')
  }
  const txId = options.txId ?? `tx-${Date.now()}-${randomUUID().slice(0, 8)}`
  if (!/^[a-z0-9][a-z0-9-]{1,80}$/.test(txId)) throw new NovelForgeError('invalid-transaction', '事务 id 不合法。')
  const txDir = join(journalDir(dataRoot), txId)
  const oldDir = join(txDir, 'old')
  const newDir = join(txDir, 'new')
  await mkdir(oldDir, { recursive: true })
  await mkdir(newDir, { recursive: true })
  const manifest = {
    formatVersion: TX_FORMAT_VERSION,
    txId,
    createdAt: nowIso(),
    state: 'prepared',
    changes: [],
  }
  try {
    for (let index = 0; index < changes.length; index += 1) {
      const change = changes[index]
      if (!change || typeof change !== 'object') throw new NovelForgeError('invalid-transaction', '事务变更格式不合法。')
      const target = assertChangeTarget(dataRoot, change.rel)
      const rel = change.rel.replaceAll('\\', '/')
      const entry = { index, rel, existed: false, beforeSha256: null, afterSha256: null, delete: change.delete === true }
      let info = null
      try {
        info = await stat(target)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (info) {
        if (!info.isFile()) throw new NovelForgeError('invalid-transaction', `目标不是普通文件：${rel}`)
        const before = await readFile(target)
        entry.existed = true
        entry.beforeSha256 = sha256(before)
        await writeFileAtomic(join(oldDir, String(index)), before)
      }
      if (!entry.delete) {
        if (change.content === undefined || change.content === null) {
          throw new NovelForgeError('invalid-transaction', `缺少新内容：${rel}`)
        }
        const after = Buffer.isBuffer(change.content) ? change.content : Buffer.from(String(change.content), 'utf8')
        entry.afterSha256 = sha256(after)
        await writeFileAtomic(join(newDir, String(index)), after)
      }
      manifest.changes.push(entry)
    }
    manifest.state = 'prepared'
    await writeJsonAtomic(manifestPath(txDir), manifest)
    return { txId, txDir, dataRoot, manifest }
  } catch (error) {
    await rm(txDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function removeIfExists(file) {
  try {
    await unlink(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

/**
 * Apply a staged transaction. On failure the journal is left in place so the
 * caller (or next startup) can roll it back. `options.writeFile` is injectable
 * for deterministic failure tests; production uses writeFileAtomic.
 */
export async function applyTransaction(dataRoot, transaction, options = {}) {
  const txDir = typeof transaction === 'string'
    ? join(journalDir(dataRoot), transaction)
    : transaction?.txDir
  if (!txDir) throw new NovelForgeError('invalid-transaction', '缺少事务目录。')
  const manifest = await readManifest(txDir)
  const writeFile = options.writeFile || ((file, data) => writeFileAtomic(file, data))
  manifest.state = 'applying'
  await writeJsonAtomic(manifestPath(txDir), manifest)
  for (const change of manifest.changes) {
    await options.assertBeforeCommit?.()
    await writeJsonAtomic(manifestPath(txDir), manifest)
    const target = assertChangeTarget(dataRoot, change.rel)
    await mkdir(dirname(target), { recursive: true })
    if (change.delete) {
      await removeIfExists(target)
      continue
    }
    const staged = join(txDir, 'new', String(change.index))
    const data = await readFile(staged)
    if (change.afterSha256 && sha256(data) !== change.afterSha256) {
      throw new NovelForgeError('transaction-corrupt', `暂存文件校验失败：${change.rel}`)
    }
    await writeFile(target, data)
  }
  await options.assertBeforeCommit?.()
  manifest.state = 'committed'
  await writeJsonAtomic(manifestPath(txDir), manifest)
  await rm(txDir, { recursive: true, force: true }).catch(() => undefined)
  return { txId: manifest.txId, applied: manifest.changes.length }
}

export async function rollbackTransaction(dataRoot, txIdOrDir, options = {}) {
  const txDir = typeof txIdOrDir === 'string'
    ? (isAbsolute(txIdOrDir) ? txIdOrDir : join(journalDir(dataRoot), txIdOrDir))
    : txIdOrDir
  const writeFile = options.writeFile || ((file, data) => writeFileAtomic(file, data))
  let manifest
  try {
    manifest = await readManifest(txDir)
  } catch (error) {
    if (error?.code === 'ENOENT') return { rolledBack: false, missing: true }
    throw error
  }
  const errors = []
  for (const change of [...manifest.changes].reverse()) {
    try {
      const target = assertChangeTarget(dataRoot, change.rel)
      if (change.existed) {
        const before = await readFile(join(txDir, 'old', String(change.index)))
        if (change.beforeSha256 && sha256(before) !== change.beforeSha256) {
          throw new NovelForgeError('rollback-corrupt', `旧文件快照校验失败：${change.rel}`)
        }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, before)
      } else {
        await removeIfExists(target)
      }
    } catch (error) {
      errors.push({ rel: change.rel, message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (errors.length > 0) {
    throw new NovelForgeError('rollback-incomplete', '事务回滚未完成，日志已保留以便重试。', { txId: manifest.txId, errors })
  }
  await rm(txDir, { recursive: true, force: true })
  return { rolledBack: true, txId: manifest.txId }
}

/**
 * Recover every journal directory: valid journals roll back to their prior
 * state; unreadable/corrupt journals are quarantined without touching targets.
 */
export async function recoverTransactions(dataRoot) {
  const root = journalDir(dataRoot)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { recovered: [], quarantined: [] }
    throw error
  }
  const recovered = []
  const quarantined = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const txDir = join(root, entry.name)
    try {
      const manifest = await readManifest(txDir)
      if (manifest.state === 'committed') await rm(txDir, { recursive: true, force: true })
      else await rollbackTransaction(dataRoot, txDir)
      // Committed journals only need cleanup; never undo a completed commit.
      recovered.push(manifest.txId)
    } catch (error) {
      const quarantineRoot = join(controlDir(dataRoot), 'quarantine')
      await mkdir(quarantineRoot, { recursive: true })
      const destination = join(quarantineRoot, `${entry.name}-${randomUUID().slice(0, 8)}`)
      await rename(txDir, destination).catch(() => undefined)
      quarantined.push({ name: entry.name, reason: error instanceof Error ? error.message : String(error), destination })
    }
  }
  return { recovered, quarantined }
}

/**
 * Convenience all-or-nothing multi-file commit. Caller must hold the data lock.
 */
export async function commitFiles(dataRoot, changes, options = {}) {
  const tx = await beginTransaction(dataRoot, changes, options)
  try {
    return await applyTransaction(dataRoot, tx, options)
  } catch (error) {
    try {
      await rollbackTransaction(dataRoot, tx.txDir, options)
    } catch {
      // Leave the journal for recoverTransactions(); surface the original failure.
    }
    throw error
  }
}

export async function readTransactionManifest(dataRoot, txId) {
  const txDir = join(journalDir(dataRoot), txId)
  return readManifest(txDir)
}

// Readers of active chapter state and ledger must not see prepared/applying
// changes. A committed manifest is the visibility point; cleanup is secondary.
export async function readCommittedFile(dataRoot, rel) {
  const normalized = rel.replaceAll('\\', '/')
  for (let retry = 0; retry < 3; retry++) {
    let entries
    try { entries = await readdir(journalDir(dataRoot), { withFileTypes: true }) }
    catch (error) { if (error.code === 'ENOENT') return readFile(assertChangeTarget(dataRoot, rel), 'utf8'); throw error }
    let restart = false
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(journalDir(dataRoot), entry.name)
      let m
      try { m = await readManifest(dir) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
      if (m.state === 'committed') continue
      const change = m.changes.find(x => x.rel === normalized)
      if (!change) continue
      if (!change.existed) throw Object.assign(new Error('No committed file'), { code: 'ENOENT' })
      try { return await readFile(join(dir, 'old', String(change.index)), 'utf8') }
      catch (error) { if (error.code === 'ENOENT') { restart = true; break }; throw error }
    }
    if (!restart) return readFile(assertChangeTarget(dataRoot, rel), 'utf8')
  }
  throw new NovelForgeError('transaction-read-busy', '事务正在切换，请刷新。')
}
