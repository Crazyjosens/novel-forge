/**
 * Full local backups for the novel-forge data root.
 *
 * A backup copies every data file (works/, jobs/, settings.json) into
 * .control/backups/<backupId>/payload and records a sha256 manifest. Restore
 * verifies the backup, takes an automatic pre-restore safety backup, then
 * applies all writes/deletions as one journaled transaction.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { backupsDir, resolveInside } from './paths.js'
import { commitFiles, recoverTransactions } from './transaction.js'

export const BACKUP_FORMAT_VERSION = 1
export const BACKUP_KINDS = Object.freeze(['manual', 'auto', 'daily', 'pre-restore'])
const BACKUP_ID_PATTERN = /^bk-[a-z0-9-]{4,80}$/

function nowIso() {
  return new Date().toISOString()
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function assertBackupId(backupId) {
  if (typeof backupId !== 'string' || !BACKUP_ID_PATTERN.test(backupId)) {
    throw new NovelForgeError('invalid-backup-id', `备份 id 不合法：${String(backupId)}`)
  }
  return backupId
}

function backupDir(dataRoot, backupId) {
  assertBackupId(backupId)
  return join(backupsDir(dataRoot), backupId)
}

function toPosix(value) {
  return value.split(sep).join('/')
}

function isBackupDataRel(rel) {
  const normalized = toPosix(rel)
  if (normalized === '' || normalized.startsWith('/') || normalized.includes('\\')) return false
  const parts = normalized.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return false
  if (parts[0] === '.control') return false
  return true
}

async function walkDataFiles(dataRoot, relativeDir = '') {
  const absoluteDir = relativeDir === '' ? dataRoot : join(dataRoot, ...relativeDir.split('/'))
  let entries
  try {
    entries = await readdir(absoluteDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const files = []
  for (const entry of entries) {
    if (relativeDir === '' && entry.name === '.control') continue
    const rel = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
    const full = join(absoluteDir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      files.push(...await walkDataFiles(dataRoot, rel))
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.tmp')) continue
      files.push(rel)
    }
  }
  return files.sort()
}

function validateManifestShape(manifest, expectedId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new NovelForgeError('backup-corrupt', '备份清单损坏：不是对象。')
  }
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new NovelForgeError('backup-corrupt', '备份格式版本不受支持。')
  }
  if (manifest.id !== expectedId) throw new NovelForgeError('backup-corrupt', '备份清单 id 与目录不一致。')
  if (!Array.isArray(manifest.files)) throw new NovelForgeError('backup-corrupt', '备份清单缺少文件列表。')
  const seen = new Set()
  for (const file of manifest.files) {
    if (!file || typeof file !== 'object' || !isBackupDataRel(file.rel)) {
      throw new NovelForgeError('backup-corrupt', `备份清单包含非法路径：${String(file?.rel)}`)
    }
    const key = file.rel.toLowerCase()
    if (seen.has(key)) throw new NovelForgeError('backup-corrupt', '备份清单存在重复路径。')
    seen.add(key)
    if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new NovelForgeError('backup-corrupt', `备份清单缺少有效 sha256：${file.rel}`)
    }
    if (!Number.isInteger(file.bytes) || file.bytes < 0) {
      throw new NovelForgeError('backup-corrupt', `备份清单字节数不合法：${file.rel}`)
    }
  }
  return manifest
}

async function readManifest(dataRoot, backupId) {
  const dir = backupDir(dataRoot, backupId)
  let raw
  try {
    raw = await readFile(join(dir, 'manifest.json'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('backup-not-found', `备份不存在：${backupId}`)
    throw error
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch {
    throw new NovelForgeError('backup-corrupt', `备份清单不是合法 JSON：${backupId}`)
  }
  return validateManifestShape(manifest, backupId)
}

async function createBackupLocked(dataRoot, options = {}) {
  const kind = options.kind ?? 'manual'
  if (!BACKUP_KINDS.includes(kind)) throw new NovelForgeError('invalid-backup-kind', `未知备份类型：${String(kind)}`)
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  const id = `bk-${stamp}-${randomUUID().slice(0, 8)}`
  const finalDir = join(backupsDir(dataRoot), id)
  await mkdir(backupsDir(dataRoot), { recursive: true })
  const staging = join(backupsDir(dataRoot), `.staging-${id}`)
  await mkdir(staging, { recursive: true })
  const files = await walkDataFiles(dataRoot)
  const entries = []
  try {
    for (const rel of files) {
      const source = resolveInside(dataRoot, rel)
      const info = await lstat(source)
      const data = await readFile(source)
      if (data.byteLength !== info.size) {
        throw new NovelForgeError('backup-inconsistent', `备份期间文件发生变化：${rel}`)
      }
      const target = join(staging, 'payload', ...rel.split('/'))
      await writeFileAtomic(target, data)
      entries.push({ rel, sha256: sha256(data), bytes: data.byteLength })
    }
    const manifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      id,
      kind,
      createdAt: nowIso(),
      label: typeof options.label === 'string' ? options.label.slice(0, 120) : '',
      excluded: ['.control'],
      fileCount: entries.length,
      files: entries,
    }
    await writeJsonAtomic(join(staging, 'manifest.json'), manifest)
    await rename(staging, finalDir)
    return { id, kind, createdAt: manifest.createdAt, fileCount: entries.length, manifest }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

export async function createBackup(dataRoot, options = {}) {
  return withDataLock(dataRoot, { purpose: 'backup create' }, async () => {
    await recoverTransactions(dataRoot)
    return createBackupLocked(dataRoot, options)
  })
}

export async function listBackups(dataRoot) {
  let entries
  try {
    entries = await readdir(backupsDir(dataRoot), { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const backups = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !BACKUP_ID_PATTERN.test(entry.name)) continue
    try {
      const manifest = await readManifest(dataRoot, entry.name)
      backups.push({ id: manifest.id, kind: manifest.kind, createdAt: manifest.createdAt, label: manifest.label ?? '', fileCount: manifest.files.length, corrupt: false })
    } catch (error) {
      backups.push({ id: entry.name, corrupt: true, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return backups.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
}

export async function verifyBackup(dataRoot, backupId) {
  assertBackupId(backupId)
  let manifest
  try {
    manifest = await readManifest(dataRoot, backupId)
  } catch (error) {
    return { ok: false, backupId, fileCount: 0, issues: [{ code: error?.code ?? 'error', message: error instanceof Error ? error.message : String(error) }] }
  }
  const dir = backupDir(dataRoot, backupId)
  const issues = []
  let checked = 0
  for (const file of manifest.files) {
    try {
      const payload = resolveInside(dir, 'payload/' + file.rel)
      const data = await readFile(payload)
      if (data.byteLength !== file.bytes) {
        issues.push({ code: 'size-mismatch', rel: file.rel, expected: file.bytes, actual: data.byteLength })
      } else if (sha256(data) !== file.sha256) {
        issues.push({ code: 'sha256-mismatch', rel: file.rel })
      } else {
        checked += 1
      }
    } catch (error) {
      issues.push({ code: error?.code === 'ENOENT' ? 'missing' : 'read-error', rel: file.rel, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: issues.length === 0, backupId, fileCount: manifest.files.length, checked, issues }
}

async function currentFileMap(dataRoot) {
  const files = await walkDataFiles(dataRoot)
  const map = new Map()
  for (const rel of files) {
    map.set(rel, sha256(await readFile(resolveInside(dataRoot, rel))))
  }
  return map
}

export async function previewRestore(dataRoot, backupId) {
  assertBackupId(backupId)
  await readManifest(dataRoot, backupId)
  const verification = await verifyBackup(dataRoot, backupId)
  if (!verification.ok) {
    throw new NovelForgeError('backup-invalid', `备份校验失败，不能恢复：${backupId}`, { issues: verification.issues })
  }
  const manifest = await readManifest(dataRoot, backupId)
  const current = await currentFileMap(dataRoot)
  const backupMap = new Map(manifest.files.map(file => [file.rel, file.sha256]))
  const added = []
  const modified = []
  const deleted = []
  let unchanged = 0
  for (const [rel, hash] of backupMap) {
    if (!current.has(rel)) added.push(rel)
    else if (current.get(rel) !== hash) modified.push(rel)
    else unchanged += 1
  }
  for (const rel of current.keys()) {
    if (!backupMap.has(rel)) deleted.push(rel)
  }
  return { backupId, ok: true, canApply: true, added: added.sort(), modified: modified.sort(), deleted: deleted.sort(), unchanged, safetyBackup: 'applyRestore creates an automatic pre-restore backup first' }
}

async function pruneEmptyWorkDirs(dataRoot) {
  const root = join(dataRoot, 'works')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    let remaining
    try {
      remaining = await readdir(dir)
    } catch {
      continue
    }
    if (remaining.length === 0) {
      await rm(dir, { recursive: true, force: true })
      continue
    }
    if (!remaining.includes('work.json')) {
      let versions = []
      try {
        versions = await readdir(join(dir, 'versions'))
      } catch {
        versions = []
      }
      if (remaining.every(name => name === 'versions') && versions.length === 0) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  }
}

export async function applyRestore(dataRoot, backupId) {
  assertBackupId(backupId)
  return withDataLock(dataRoot, { purpose: 'backup restore' }, async () => {
    await recoverTransactions(dataRoot)
    await readManifest(dataRoot, backupId)
    const verification = await verifyBackup(dataRoot, backupId)
    if (!verification.ok) {
      throw new NovelForgeError('backup-invalid', `备份校验失败，不能恢复：${backupId}`, { issues: verification.issues })
    }
    const manifest = await readManifest(dataRoot, backupId)
    const preview = await previewRestore(dataRoot, backupId)
    const safety = await createBackupLocked(dataRoot, { kind: 'pre-restore', label: `before restoring ${backupId}` })
    const dir = backupDir(dataRoot, backupId)
    const changes = []
    const backupPaths = new Set(manifest.files.map(x => x.rel))
    for (const file of manifest.files) {
      const data = await readFile(resolveInside(dir, 'payload/' + file.rel))
      if (sha256(data) !== file.sha256) {
        throw new NovelForgeError('backup-corrupt', `恢复期间备份 payload 校验失败：${file.rel}`)
      }
      const protectedFile = /\/(?:sealed-drafts|source|call-attempts)\//.test(file.rel)
      if (protectedFile && preview.modified.includes(file.rel)) throw new NovelForgeError('backup-protected-conflict', '源文、封存稿或调用账本冲突；请恢复到空目录。')
      if (/^works\/[^/]+\/work\.json$/.test(file.rel)) {
        const next = JSON.parse(data.toString('utf8'))
        const id = file.rel.split('/')[1]
        const prior = await readFile(resolveInside(dataRoot, file.rel), 'utf8').then(JSON.parse).catch(e => { if (e.code === 'ENOENT' || e instanceof SyntaxError) return null; throw e })
        if (next.id !== id || (next.type === 'original_uploadable' &&
            (prior?.type === 'private_continuation_no_publish' || [...backupPaths, ...preview.deleted, ...preview.modified].some(x => x.startsWith(`works/${id}/source/`) || x.startsWith(`works/${id}/sealed-drafts/`))))) {
          throw new NovelForgeError('backup-rights-conflict', '作品来源权限不可降级。')
        }
      }
      let content = data
      if (/^works\/[^/]+\/continuation\/state\.json$/.test(file.rel)) {
        const state = JSON.parse(data.toString('utf8'))
        if (state.schemaVersion !== 1) throw new NovelForgeError('backup-version-incompatible', '未知续写状态版本。')
        const reason = state.status === 'running' ? 'interrupted_unknown_usage' :
          ['unknown_usage','interrupted_unknown_usage'].includes(state.pauseReason) ? state.pauseReason : 'manual'
        if (state.status !== 'paused' || state.pauseReason !== reason) {
          state.status = 'paused'; state.pauseReason = reason
          content = Buffer.from(JSON.stringify(state, null, 2) + '\n')
        }
      }
      if (preview.added.includes(file.rel) || preview.modified.includes(file.rel) || !content.equals(data)) {
        changes.push({ rel: file.rel, content })
      }
    }
    for (const rel of preview.deleted) {
      if (/\/call-attempts\//.test(rel)) continue // expenses are never rolled back
      if (/\/(?:sealed-drafts|source)\//.test(rel)) throw new NovelForgeError('backup-protected-conflict', '不能删除源文或封存稿；请恢复到空目录。')
      changes.push({ rel, delete: true })
    }
    if (changes.length > 0) {
      await commitFiles(dataRoot, changes, { txId: `tx-restore-${Date.now()}-${randomUUID().slice(0, 8)}` })
    }
    for (const rel of preview.added.filter(r => /\/(?:source|sealed-drafts)\//.test(r))) {
      await chmod(resolveInside(dataRoot, rel), 0o444)
    }
    await pruneEmptyWorkDirs(dataRoot)
    await recoverTransactions(dataRoot)
    return { restored: true, backupId, safetyBackupId: safety.id, written: manifest.files.length, deleted: preview.deleted.length }
  })
}

export async function pruneBackups(dataRoot, keep = 10) {
  if (!Number.isInteger(keep) || keep < 1) throw new NovelForgeError('invalid-argument', 'keep 必须是正整数。')
  const list = await listBackups(dataRoot)
  const removable = list.filter(entry => !entry.corrupt && entry.kind !== 'pre-restore').slice(keep)
  const removed = []
  for (const entry of removable) {
    await rm(backupDir(dataRoot, entry.id), { recursive: true, force: true })
    removed.push(entry.id)
  }
  return { removed }
}
