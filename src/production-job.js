/**
 * Minimal durable ProductionJob state for S0: checkpoint, pause, resume, and
 * quota/rate-limit interruption without any model call. Later stages drive the
 * actual batch production through these transitions.
 */
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { assertSafeId, jobDir, jobsDir } from './paths.js'
import { recoverTransactions } from './transaction.js'

const JOB_FORMAT_VERSION = 1
const MODES = new Set(['private_continuation', 'original_new_book'])
const STATUSES = new Set(['idle', 'running', 'paused', 'completed', 'failed'])
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA'])
const RATE_LIMIT_CODES = new Set(['RATE_LIMIT'])
const HISTORY_LIMIT = 50

function nowIso() {
  return new Date().toISOString()
}

function jobPath(dataRoot, jobId) {
  return join(jobDir(dataRoot, jobId), 'job.json')
}

function validateJob(job, expectedId) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw new NovelForgeError('corrupt-job', '任务文件损坏：不是对象。')
  if (job.schemaVersion !== JOB_FORMAT_VERSION) throw new NovelForgeError('corrupt-job', '任务文件版本不受支持。')
  if (job.id !== expectedId) throw new NovelForgeError('corrupt-job', '任务文件与目录 id 不一致。')
  if (!MODES.has(job.mode)) throw new NovelForgeError('corrupt-job', '任务 mode 不合法。')
  if (!STATUSES.has(job.status)) throw new NovelForgeError('corrupt-job', '任务 status 不合法。')
  if (!job.checkpoint || typeof job.checkpoint !== 'object') throw new NovelForgeError('corrupt-job', '任务 checkpoint 缺失。')
  if (!Array.isArray(job.history)) throw new NovelForgeError('corrupt-job', '任务 history 缺失。')
  return job
}

export async function getJob(dataRoot, jobId) {
  assertSafeId(jobId, 'jobId')
  let raw
  try {
    raw = await readFile(jobPath(dataRoot, jobId), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('job-not-found', `任务不存在：${jobId}`)
    throw error
  }
  let job
  try {
    job = JSON.parse(raw)
  } catch {
    throw new NovelForgeError('corrupt-job', `任务文件不是合法 JSON：${jobId}`)
  }
  return validateJob(job, jobId)
}

async function writeJob(dataRoot, job) {
  job.updatedAt = nowIso()
  await writeJsonAtomic(jobPath(dataRoot, job.id), job)
  return job
}

function log(job, type, detail = {}) {
  job.history.push({ at: nowIso(), type, ...detail })
  if (job.history.length > HISTORY_LIMIT) job.history.splice(0, job.history.length - HISTORY_LIMIT)
}

export async function createJob(dataRoot, input = {}) {
  const mode = input.mode
  if (!MODES.has(mode)) throw new NovelForgeError('invalid-job', `未知任务模式：${String(mode)}`)
  const id = input.id ?? `job-${Date.now()}-${randomUUID().slice(0, 8)}`
  assertSafeId(id, 'jobId')
  const workId = input.workId === undefined || input.workId === null ? null : assertSafeId(input.workId, 'workId')
  return withDataLock(dataRoot, { purpose: 'production job create' }, async () => {
    await recoverTransactions(dataRoot)
    try {
      await getJob(dataRoot, id)
      throw new NovelForgeError('job-exists', `任务已存在：${id}`)
    } catch (error) {
      if (error?.code !== 'job-not-found') throw error
    }
    const now = nowIso()
    const job = {
      schemaVersion: JOB_FORMAT_VERSION,
      id,
      workId,
      mode,
      status: 'idle',
      phase: typeof input.phase === 'string' && input.phase.trim() !== '' ? input.phase.trim().slice(0, 60) : 's0-placeholder',
      ...(input.run && typeof input.run === 'object' && !Array.isArray(input.run)
        ? { run: JSON.parse(JSON.stringify(input.run)) } : {}),
      checkpoint: { chapter: null, batchIndex: 0, note: '' },
      pauseReason: null,
      lastSignal: null,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      history: [{ at: now, type: 'created', mode }],
    }
    await writeJob(dataRoot, job)
    return job
  })
}

export async function listJobs(dataRoot) {
  let entries
  try {
    entries = await readdir(jobsDir(dataRoot), { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const jobs = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      jobs.push(await getJob(dataRoot, entry.name))
    } catch {
      // A corrupt job is reported by getJob; listing skips it.
    }
  }
  return jobs.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

async function mutateJob(dataRoot, jobId, purpose, mutate) {
  assertSafeId(jobId, 'jobId')
  return withDataLock(dataRoot, { purpose }, async () => {
    await recoverTransactions(dataRoot)
    const job = await getJob(dataRoot, jobId)
    const next = await mutate(job)
    return writeJob(dataRoot, next)
  })
}

export async function startJob(dataRoot, jobId) {
  return mutateJob(dataRoot, jobId, 'production job start', job => {
    if (job.status === 'completed' || job.status === 'failed') {
      throw new NovelForgeError('invalid-job-state', `任务已结束（${job.status}），不能启动。`)
    }
    job.attempts += 1
    job.status = 'running'
    job.pauseReason = null
    log(job, 'started')
    return job
  })
}

export async function saveCheckpoint(dataRoot, jobId, checkpoint = {}) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    throw new NovelForgeError('invalid-checkpoint', 'checkpoint 必须是对象。')
  }
  const patch = {}
  if (checkpoint.chapter !== undefined) {
    if (checkpoint.chapter !== null && (!Number.isInteger(checkpoint.chapter) || checkpoint.chapter < 0)) {
      throw new NovelForgeError('invalid-checkpoint', 'checkpoint.chapter 必须是非负整数或 null。')
    }
    patch.chapter = checkpoint.chapter
  }
  if (checkpoint.batchIndex !== undefined) {
    if (!Number.isInteger(checkpoint.batchIndex) || checkpoint.batchIndex < 0) {
      throw new NovelForgeError('invalid-checkpoint', 'checkpoint.batchIndex 必须是非负整数。')
    }
    patch.batchIndex = checkpoint.batchIndex
  }
  if (checkpoint.note !== undefined) patch.note = String(checkpoint.note).slice(0, 500)
  return mutateJob(dataRoot, jobId, 'production job checkpoint', job => {
    if (job.status === 'completed' || job.status === 'failed') {
      throw new NovelForgeError('invalid-job-state', `任务已结束（${job.status}），不能保存检查点。`)
    }
    job.checkpoint = { ...job.checkpoint, ...patch }
    log(job, 'checkpoint', { chapter: job.checkpoint.chapter, batchIndex: job.checkpoint.batchIndex })
    return job
  })
}

export async function pauseJob(dataRoot, jobId, reason = 'manual') {
  if (!['manual', 'author', 'quota', 'rate_limit'].includes(reason)) {
    throw new NovelForgeError('invalid-pause-reason', `未知暂停原因：${String(reason)}`)
  }
  return mutateJob(dataRoot, jobId, 'production job pause', job => {
    if (job.status === 'completed' || job.status === 'failed') {
      throw new NovelForgeError('invalid-job-state', `任务已结束（${job.status}），不能暂停。`)
    }
    job.status = 'paused'
    job.pauseReason = reason
    log(job, 'paused', { reason })
    return job
  })
}

/**
 * Record the outcome of a job driven by an external bounded run (for example
 * the continuous continuation controller). This only persists an observed
 * outcome; it never starts, resumes or retries anything.
 */
export async function settleJob(dataRoot, jobId, outcome = {}) {
  const status = outcome.status === 'completed' ? 'completed' : 'paused'
  const reason = status === 'paused' ? String(outcome.reason ?? 'paused').slice(0, 80) : null
  const stopReason = typeof outcome.stopReason === 'string' ? outcome.stopReason.slice(0, 80) : reason
  return mutateJob(dataRoot, jobId, 'production job settle', job => {
    if (job.status === 'completed' || job.status === 'failed') return job
    job.status = status
    job.pauseReason = reason
    job.stopReason = stopReason
    const patch = outcome.checkpoint
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      if (Number.isInteger(patch.chapter) && patch.chapter >= 0) job.checkpoint.chapter = patch.chapter
      if (Number.isInteger(patch.batchIndex) && patch.batchIndex >= 0) job.checkpoint.batchIndex = patch.batchIndex
      if (patch.note !== undefined) job.checkpoint.note = String(patch.note).slice(0, 500)
    }
    log(job, status === 'completed' ? 'completed' : 'paused', {
      reason: job.pauseReason, stopReason, chapter: job.checkpoint.chapter,
    })
    return job
  })
}

export async function resumeJob(dataRoot, jobId) {
  return mutateJob(dataRoot, jobId, 'production job resume', job => {
    if (job.status !== 'paused' && job.status !== 'idle') {
      throw new NovelForgeError('invalid-job-state', `只有暂停或未开始的任务可以恢复（当前：${job.status}）。`)
    }
    job.status = 'running'
    job.pauseReason = null
    job.lastSignal = null
    job.attempts += 1
    log(job, 'resumed', { chapter: job.checkpoint.chapter, batchIndex: job.checkpoint.batchIndex })
    return job
  })
}

/**
 * Record a provider signal. QUOTA / ACCOUNT_QUOTA and RATE_LIMIT pause the job
 * in place; the persisted checkpoint is never advanced or lost.
 */
export async function recordProviderSignal(dataRoot, jobId, signal = {}) {
  const code = typeof signal === 'string' ? signal : signal?.code
  if (!QUOTA_CODES.has(code) && !RATE_LIMIT_CODES.has(code)) {
    throw new NovelForgeError('unsupported-provider-signal', `不支持的额度/限流信号：${String(code)}`)
  }
  return mutateJob(dataRoot, jobId, 'production job provider signal', job => {
    if (job.status === 'completed' || job.status === 'failed') {
      throw new NovelForgeError('invalid-job-state', `任务已结束（${job.status}），不能记录信号。`)
    }
    job.status = 'paused'
    job.pauseReason = QUOTA_CODES.has(code) ? 'quota' : 'rate_limit'
    job.lastSignal = {
      code,
      at: nowIso(),
      providerRetryAfterMs: Number.isFinite(signal?.providerRetryAfterMs) ? signal.providerRetryAfterMs : null,
    }
    log(job, 'provider-signal', { code, pauseReason: job.pauseReason })
    return job
  })
}

export const PRODUCTION_JOB_STATUSES = Object.freeze([...STATUSES])
export const PRODUCTION_JOB_MODES = Object.freeze([...MODES])
