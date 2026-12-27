/**
 * R4 continuous-run control layered on the existing S3 engine.
 *
 * One explicit task authorization that names a start and end chapter maps to
 * one durable ProductionJob record. The record freezes the authorized range
 * and its call/cost caps; it never starts, resumes or retries a model call by
 * itself. This module only persists that record, settles it from the final S3
 * state, and projects read-only progress for restart/status views.
 */
import { createHash } from 'node:crypto'
import {
  createJob, getJob, listJobs, resumeJob, settleJob, startJob,
} from './production-job.js'
import { inspectTaskHistory } from './task-guard.js'
import { activeAttemptOf } from './s4.js'

export const CONTINUOUS_PHASE = 's4-continuous'

const TRIAL_STOPS = new Set([
  's40_trial_required', 's40_trial_rejected', 'first_trial_approved', 's40_trial_approved',
  's40_handoff_required', 's40_handoff_rejected',
])

export function continuousJobId(authorizationId) {
  return `cont-${createHash('sha256').update(String(authorizationId)).digest('hex').slice(0, 32)}`
}

function frozenRun(authorization) {
  return {
    authorizationId: authorization.id,
    provider: authorization.provider,
    model: authorization.model,
    mode: authorization.mode ?? null,
    maxOutputTokens: authorization.maxOutputTokens,
    maxRetries: authorization.maxRetries,
    ...(authorization.routes ? { routes: authorization.routes } : {}),
    startChapter: authorization.startChapter,
    endChapter: authorization.endChapter,
    maxCalls: authorization.maxCalls,
    maxCost: authorization.maxCost,
    deadline: authorization.deadline,
    stateVersion: authorization.stateVersion,
    contractSha256: authorization.contractSha256,
  }
}

export async function findContinuousJobForTask(dataRoot, workId, authorizationId) {
  const jobs = await listJobs(dataRoot)
  return jobs.find(job => job.workId === workId && job.phase === CONTINUOUS_PHASE &&
    job.run?.authorizationId === authorizationId) ?? null
}

/**
 * Reserve the durable job for this explicit authorization before the engine
 * run begins. An existing paused/idle record with the same authorization id is
 * reused (the previous start was refused before any task was recorded).
 */
export async function beginContinuousJob(dataRoot, authorization) {
  const existing = await findContinuousJobForTask(dataRoot, authorization.workId, authorization.id)
  if (existing) {
    if (existing.status === 'idle') return startJob(dataRoot, existing.id)
    if (existing.status === 'paused') return resumeJob(dataRoot, existing.id)
    return existing
  }
  const created = await createJob(dataRoot, {
    id: continuousJobId(authorization.id),
    mode: 'private_continuation',
    workId: authorization.workId,
    phase: CONTINUOUS_PHASE,
    run: frozenRun(authorization),
  })
  return startJob(dataRoot, created.id)
}

/**
 * Map the final S3 state of an authorized range run to a job outcome.
 * Range end (pilot_limit) and manual trial points are terminal for this job;
 * cancel, error, unknown usage and exhausted budget stay paused.
 */
export function continuousOutcome(state, run) {
  const next = state?.plan?.nextChapterNumber
  const rangeDone = Number.isInteger(next) && next > run.endChapter
  const pauseReason = state?.pauseReason ?? null
  if (state?.status === 'paused' && rangeDone && pauseReason === 'pilot_limit') {
    return { status: 'completed', stopReason: 'range_end', note: `已写完授权范围第${run.startChapter}–${run.endChapter}章，到界即停。` }
  }
  if (state?.status === 'paused' && rangeDone && TRIAL_STOPS.has(pauseReason)) {
    return { status: 'completed', stopReason: pauseReason, note: '授权范围已写完，停在人工试读/认可点，未自动续写。' }
  }
  if (state?.status === 'waiting_author') {
    return { status: 'paused', reason: 'checkpoint', stopReason: 'checkpoint', note: '到达作者检查点，等待作者决定。' }
  }
  let reason = pauseReason ?? 'paused'
  if (pauseReason === 'manual') reason = 'cancelled'
  else if (pauseReason === 'error') {
    const code = state?.lastError?.code
    reason = code === 'task-budget-exhausted' ? 'budget_exhausted'
      : code === 'task-deadline' ? 'deadline' : 'error'
  } else if (pauseReason === 'unknown_usage' || pauseReason === 'interrupted_unknown_usage') reason = 'unknown_usage'
  return {
    status: 'paused', reason, stopReason: reason,
    note: state?.lastError?.message ? `停在${reason}：${state.lastError.message}`.slice(0, 200) : `停在${reason}，未自动续写。`,
  }
}

export async function settleContinuousJob(dataRoot, workId, jobId, state) {
  let job
  try { job = await getJob(dataRoot, jobId) } catch { return null }
  if (!job || job.workId !== workId || job.phase !== CONTINUOUS_PHASE) return null
  if (job.status === 'completed' || job.status === 'failed') return job
  const outcome = continuousOutcome(state, job.run)
  return settleJob(dataRoot, jobId, {
    ...outcome,
    checkpoint: { chapter: state?.plan?.nextChapterNumber ?? job.checkpoint.chapter, note: outcome.note },
  })
}

/**
 * Called only from an explicit new start: any job still marked running for
 * this work belongs to an earlier process (there is no active run here), so
 * settle it from the persisted S3 state instead of treating it as running.
 */
export async function settleStaleContinuousJobs(dataRoot, workId, state) {
  const jobs = (await listJobs(dataRoot)).filter(job => job.workId === workId &&
    job.phase === CONTINUOUS_PHASE && job.status === 'running')
  for (const job of jobs) {
    const chapter = state?.plan?.nextChapterNumber ?? job.checkpoint.chapter
    if (state?.status === 'running') {
      await settleJob(dataRoot, job.id, {
        status: 'paused', reason: 'interrupted_unknown_usage', stopReason: 'interrupted',
        checkpoint: { chapter, note: '上次运行中断，费用未知；不自动续跑。' },
      })
      continue
    }
    const outcome = continuousOutcome(state, job.run)
    await settleJob(dataRoot, job.id, { ...outcome, checkpoint: { chapter, note: outcome.note } })
  }
}

export function completedChaptersInRange(state, run) {
  const numbers = []
  for (const chapter of state?.chapters ?? []) {
    if (chapter.number < run.startChapter || chapter.number > run.endChapter) continue
    const attempt = activeAttemptOf(chapter)
    if (attempt?.stage === 'complete' && attempt.textFile) numbers.push(chapter.number)
  }
  return numbers.sort((a, b) => a - b)
}

/**
 * Read-only progress projection. Never writes, never calls a model and never
 * resumes anything: a job still marked running without an in-process run is
 * shown as interrupted/paused so a restart only displays progress.
 */
export async function describeContinuousProgress(dataRoot, workId, state, runningInProcess) {
  let jobs
  try { jobs = await listJobs(dataRoot) } catch { return null }
  const list = jobs.filter(job => job.workId === workId && job.phase === CONTINUOUS_PHASE)
  if (list.length === 0) return null
  list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  const latest = list.at(-1)
  const history = await inspectTaskHistory(dataRoot, workId)
  const taskUsage = history.tasks?.find(item => item.id === latest.run?.authorizationId) ?? null
  const completed = completedChaptersInRange(state, latest.run)
  const remaining = []
  for (let number = latest.run.startChapter; number <= latest.run.endChapter; number += 1) {
    if (!completed.includes(number)) remaining.push(number)
  }
  let status = latest.status
  let pauseReason = latest.pauseReason ?? null
  let staleRunning = false
  if (status === 'running' && !runningInProcess) {
    staleRunning = true
    status = 'paused'
    pauseReason = state?.status === 'running' ? 'interrupted_unknown_usage' : (state?.pauseReason ?? 'interrupted')
  }
  return {
    jobId: latest.id,
    authorizationId: latest.run?.authorizationId ?? null,
    phase: latest.phase,
    status,
    pauseReason,
    stopReason: latest.stopReason ?? pauseReason,
    staleRunning,
    range: { startChapter: latest.run.startChapter, endChapter: latest.run.endChapter },
    checkpoint: { chapter: latest.checkpoint?.chapter ?? null, note: latest.checkpoint?.note ?? '' },
    completedChapters: completed,
    remainingChapters: remaining,
    nextChapterNumber: state?.plan?.nextChapterNumber ?? null,
    usage: {
      calls: taskUsage?.calls ?? 0,
      settledCalls: taskUsage?.settled ?? 0,
      maxCalls: latest.run.maxCalls,
      maxOutputTokens: latest.run.maxOutputTokens ?? null,
      maxRetries: latest.run.maxRetries ?? null,
      reservedCost: taskUsage?.reserved ?? 0,
      maxCost: latest.run.maxCost,
      costKnown: Number.isFinite(latest.run.maxCost),
      unknown: Boolean(taskUsage?.unknown || history.unknown),
    },
    budget: { reservedTotal: history.reserved, unknown: Boolean(history.unknown) },
    updatedAt: latest.updatedAt,
    runCount: list.length,
  }
}
