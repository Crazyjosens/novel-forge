/**
 * Cross-process data-root lock.
 *
 * Atomic mkdir is the mutual-exclusion primitive. A lock is reclaimed only when
 * its owner process is provably gone on this host, or when the owner metadata
 * was never written and the creation grace period expired. A live but stalled
 * process is never preempted.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { hostname as osHostname } from 'node:os'
import { join } from 'node:path'
import { sleep, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { controlDir, lockDir } from './paths.js'

function ownerFile(lockDirPath) {
  return join(lockDirPath, 'owner.json')
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function readOwner(lockDirPath) {
  try {
    const raw = await readFile(ownerFile(lockDirPath), 'utf8')
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

async function tryReclaim(dataRoot, lockDirPath, owner, options) {
  const host = options.hostname || osHostname()
  let reclaimable = false
  if (owner === null) {
    try {
      const info = await stat(lockDirPath)
      reclaimable = Date.now() - info.mtimeMs > options.ownerGraceMs
    } catch (error) {
      if (error?.code === 'ENOENT') return true
      throw error
    }
  } else if (owner.hostname === host) {
    reclaimable = !isProcessAlive(Number(owner.pid))
  }
  if (!reclaimable) return false
  const quarantine = join(controlDir(dataRoot), `stale-${randomUUID()}`)
  try {
    await rename(lockDirPath, quarantine)
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) return false
    throw error
  }
  await rm(quarantine, { recursive: true, force: true }).catch(() => undefined)
  return true
}

export async function acquireDataLock(dataRoot, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(5, options.pollMs) : 18
  const heartbeatMs = Number.isFinite(options.heartbeatMs) ? Math.max(100, options.heartbeatMs) : 1500
  const ownerGraceMs = Number.isFinite(options.ownerGraceMs) ? Math.max(50, options.ownerGraceMs) : 5000
  const host = options.hostname || osHostname()
  const lockDirPath = lockDir(dataRoot)
  const token = randomUUID()
  const started = Date.now()
  let waitedForLiveOwner = null
  await mkdir(controlDir(dataRoot), { recursive: true })

  while (true) {
    try {
      await mkdir(lockDirPath)
      const owner = {
        token,
        pid: process.pid,
        hostname: host,
        acquiredAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        purpose: String(options.purpose || 'data transaction').slice(0, 160),
      }
      await writeJsonAtomic(ownerFile(lockDirPath), owner)
      let released = false
      let lastHeartbeatError = null
      let heartbeatBusy = false
      const heartbeat = setInterval(() => {
        if (released || heartbeatBusy) return
        heartbeatBusy = true
        readOwner(lockDirPath).then(current => {
          if (released || !current || current.token !== token) return
          return writeJsonAtomic(ownerFile(lockDirPath), { ...current, heartbeatAt: new Date().toISOString() })
        }).catch(error => {
          lastHeartbeatError = error
        }).finally(() => {
          heartbeatBusy = false
        })
      }, heartbeatMs)
      heartbeat.unref?.()
      return {
        token,
        owner,
        lockDir: lockDirPath,
        get heartbeatError() { return lastHeartbeatError },
        async assertHeld() {
          const current = await readOwner(lockDirPath)
          if (!current || current.token !== token) {
            throw new NovelForgeError('lock-lost', '数据写入锁已丢失，本次操作已停止；请重新尝试。')
          }
          if (lastHeartbeatError) {
            throw new NovelForgeError('lock-heartbeat-failed', `写入锁心跳失败：${lastHeartbeatError.message || lastHeartbeatError}`)
          }
        },
        async release() {
          if (released) return
          released = true
          clearInterval(heartbeat)
          try {
            const current = await readOwner(lockDirPath)
            if (current && current.token === token) await rm(lockDirPath, { recursive: true, force: true })
          } catch {
            // A lock whose owner metadata cannot be read is recovered later.
          }
        },
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }

    const owner = await readOwner(lockDirPath)
    if (await tryReclaim(dataRoot, lockDirPath, owner, { ...options, hostname: host, ownerGraceMs })) continue
    if (owner && owner.hostname === host && isProcessAlive(Number(owner.pid))) waitedForLiveOwner = owner
    if (Date.now() - started >= timeoutMs) {
      const detail = waitedForLiveOwner
        ? `进程 ${waitedForLiveOwner.pid} 正持有锁（${waitedForLiveOwner.purpose || '写入'}）`
        : '另一个进程正持有锁'
      throw new NovelForgeError('workspace-busy', `数据目录暂时被占用：${detail}。本次未写入，请稍后重试。`)
    }
    await sleep(pollMs + Math.floor(Math.random() * pollMs))
  }
}

export async function withDataLock(dataRoot, options, operation) {
  const lock = await acquireDataLock(dataRoot, options)
  try {
    return await operation(lock)
  } finally {
    await lock.release()
  }
}

export async function inspectDataLock(dataRoot) {
  const owner = await readOwner(lockDir(dataRoot))
  if (!owner) return null
  return { ...owner, alive: owner.hostname === osHostname() ? isProcessAlive(Number(owner.pid)) : null }
}

/** Explicit operator-only recovery for a live but abandoned lock. */
export async function forceReleaseDataLock(dataRoot) {
  const lockDirPath = lockDir(dataRoot)
  const owner = await readOwner(lockDirPath)
  if (owner && (owner.hostname !== osHostname() || isProcessAlive(Number(owner.pid)))) {
    throw new NovelForgeError('workspace-busy', '拒绝强制移除仍可能写入的生产锁。先停止原写者。')
  }
  const quarantine = join(controlDir(dataRoot), `forced-stale-${randomUUID()}`)
  try {
    await rename(lockDirPath, quarantine)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  await rm(quarantine, { recursive: true, force: true })
  return true
}
