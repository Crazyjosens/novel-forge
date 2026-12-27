/**
 * In-process S3 run control plus a loopback-only local route. The route is
 * needed for real smoke execution because `ctx.llm` only exists inside the
 * running DSH Host. It uses its own random token under `.control/`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { resolve } from 'node:path'
import { validateTaskAuthorization, inspectTaskHistory } from './task-guard.js'
import { trustedAmountLimits } from './task-guard.js'
import { acquireDataLock } from './lock.js'
import { recoverTransactions } from './transaction.js'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { NovelForgeError, toErrorPayload } from './errors.js'
import { getSettings } from './settings.js'
import { DEFAULT_PRIVATE_WORK_ID } from './import.js'
import { controlDir } from './paths.js'
import { decideS3Batch, getS3Checkpoint, preflightS3, proposeTrialRevision, runS3Production, verifyS3 } from './s3-engine.js'
import { S3_STEP_MAX_TOKENS } from './s3-prompts.js'
import { readLedger, readS3State, readS3Text, splitParagraphs, summarizeS3State, writeS3Prose } from './s3-store.js'
import { nowIso } from './s3-store.js'
import { readWorkRecord } from './store.js'
import { sha256 } from './s3-schema.js'
import { loadS3Archives } from './s3-context.js'
import { S4_PHASE, describeS4 } from './s4.js'
import {
  buildS4ContinuityReport, recordS4Acceptance, runS4FinalReview, s4Progress,
} from './s4-finalize.js'
import {
  decideS40Handoff, decideS40Trial, generateS40Handoff, rollbackS40, s40Status, writeTrialReading,
} from './s40.js'
import { latestMemoryForAttempt, latestMemoryForState } from './s3-memory.js'
import {
  beginContinuousJob, describeContinuousProgress, findContinuousJobForTask,
  settleContinuousJob, settleStaleContinuousJobs,
} from './s4-continuous.js'
import { settleJob } from './production-job.js'
import { formatRoute, listModelCatalog, resolveStageRoutes, routeForStage, sameRoute } from './model-routes.js'

const activeRuns = new Map()
const pendingJobSettles = new Map()
export const S3_ROUTE_PATH = '/novel-forge/s3'
export const S3_ROUTE_TOKEN_REL = 's3-route.token'

function runKey(dataRoot, workId) {
  const root = resolve(dataRoot)
  return `${process.platform === 'win32' ? root.toLowerCase() : root}\u0000${workId}`
}

export function s3RouteTokenFile(dataRoot) {
  return join(controlDir(dataRoot), S3_ROUTE_TOKEN_REL)
}

export async function ensureS3RouteToken(dataRoot) {
  const file = s3RouteTokenFile(dataRoot)
  try {
    const existing = (await readFile(file, 'utf8')).trim()
    if (existing.length >= 32) return existing
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await mkdir(controlDir(dataRoot), { recursive: true })
  const token = randomBytes(24).toString('hex')
  await writeFileAtomic(file, `${token}\n`, { encoding: 'utf8' })
  return token
}

async function readToken(dataRoot) {
  return (await readFile(s3RouteTokenFile(dataRoot), 'utf8')).trim()
}

export async function readS3RouteToken(dataRoot) {
  return readToken(dataRoot)
}

async function selectionOf(runtime) {
  if (!runtime || typeof runtime.getSelection !== 'function') {
    throw new NovelForgeError('llm-selection-unavailable', '无法读取 DSH 当前默认模型；不会自行选择或切换模型。')
  }
  let selection
  try {
    selection = await runtime.getSelection()
  } catch (error) {
    throw new NovelForgeError('llm-selection-unavailable', `读取 DSH 当前默认模型失败：${error.message}`)
  }
  if (!selection || typeof selection.provider !== 'string' || !selection.provider ||
      typeof selection.model !== 'string' || !selection.model) {
    throw new NovelForgeError('llm-selection-unavailable', 'DSH 当前没有可用的默认模型；不自行选择或切换模型。')
  }
  return { provider: selection.provider, model: selection.model }
}

function runtimeErrorRecord(error) {
  return {
    code: error?.code ?? 's3-error',
    message: error instanceof Error ? error.message : String(error),
    llmCode: error?.llmCode ?? null,
  }
}

export const LIGHT_LIMIT_DISCLAIMER = '限制插件发起的请求次数和每次输出 Token，不保证人民币上限，宿主内部重试可能另计'
export const LIGHT_MAX_CALLS_RANGE = Object.freeze([1, 100])
export const LIGHT_MAX_OUTPUT_TOKENS_RANGE = Object.freeze([1, 64000])
export const LIGHT_MAX_RETRIES_RANGE = Object.freeze([0, 5])
const PREVIEW_CONFIRM_TTL_MS = 15 * 60 * 1000
const PREVIEW_TASK_TTL_MS = 2 * 60 * 60 * 1000
const claimedPreviews = new Set()

function routeSnapshot(routes) {
  if (!routes || typeof routes !== 'object') return ''
  return ['default', 'plan', 'draft', 'review', 'fact', 'patch', 'fallback']
    .map(key => `${key}:${routes[key] ? formatRoute(routes[key]) : ''}`).join('|')
}

export function lightStepCaps() {
  return [
    { key: 'plan', stepMaxTokens: S3_STEP_MAX_TOKENS.plan },
    { key: 'draft', stepMaxTokens: S3_STEP_MAX_TOKENS.draft },
    { key: 'review', stepMaxTokens: S3_STEP_MAX_TOKENS.review },
    { key: 'patch', stepMaxTokens: S3_STEP_MAX_TOKENS.patch },
    { key: 'fact', stepMaxTokens: S3_STEP_MAX_TOKENS.fact },
  ]
}

function lightEffectiveCaps(maxOutputTokens) {
  return lightStepCaps().map(item => ({
    ...item, effectiveMaxTokens: Math.min(item.stepMaxTokens, maxOutputTokens),
  }))
}

/**
 * Read the real host-side amount limits. DSH 0.3.0-rc.5 exposes model
 * metadata, TokenUsage after a call and providerRetryPolicy, but no per-call
 * money ceiling or available-amount bound. The real runtime therefore returns
 * a strict-unavailable report; tests may inject a complete trusted limits
 * object through getTaskLimits.
 */
export async function readTaskLimitInfo(runtime, selection) {
  if (runtime && typeof runtime.getTaskLimitReport === 'function') {
    try {
      const report = await runtime.getTaskLimitReport(selection)
      if (report && report.strict) {
        const strict = report.strict
        return {
          strict: {
            available: strict.available === true && trustedAmountLimits(strict.limits),
            missing: Array.isArray(strict.missing) ? strict.missing : [],
            ...(strict.limits ? { limits: strict.limits } : {}),
          },
          hostRetry: report.hostRetry ?? null,
        }
      }
    } catch (error) {
      return { strict: { available: false, missing: [`读取宿主限额报告失败：${error.message}`] }, hostRetry: null }
    }
  }
  if (runtime && typeof runtime.getTaskLimits === 'function') {
    let limits = null
    try { limits = await runtime.getTaskLimits(selection) } catch (error) {
      return { strict: { available: false, missing: [`读取可信限额失败：${error.message}`] }, hostRetry: null }
    }
    if (trustedAmountLimits(limits)) {
      return { strict: { available: true, missing: [], limits: { ...limits } }, hostRetry: null }
    }
    return {
      strict: {
        available: false,
        missing: ['宿主返回的可信限额不完整（需 maxHostAttempts=1、maxCostPerAttempt、availableCost、maxTokensPerAttempt、usageFields）'],
      },
      hostRetry: null,
    }
  }
  return {
    strict: { available: false, missing: ['宿主未提供可信限额 getTaskLimits；无法保证人民币上限'] },
    hostRetry: null,
  }
}

function normalizeModeLimits(mode, input, strictInfo, settings = {}) {
  if (mode !== 'amount') {
    // V2.4: personal budget mode is the default and the only normal creation
    // mode. Missing fields come from the author's saved settings.
    const maxCalls = input.maxCalls === undefined ? Number(settings.budgetMaxCalls ?? 8) : Number(input.maxCalls)
    const maxOutputTokens = input.maxOutputTokens === undefined
      ? Number(settings.budgetMaxOutputTokens ?? 16000) : Number(input.maxOutputTokens)
    const maxRetries = input.maxRetries === undefined
      ? Number(settings.budgetMaxRetries ?? 1) : Number(input.maxRetries)
    if (!Number.isSafeInteger(maxCalls) || maxCalls < LIGHT_MAX_CALLS_RANGE[0] || maxCalls > LIGHT_MAX_CALLS_RANGE[1]) {
      throw new NovelForgeError('task-limits-invalid', `插件请求次数上限必须是 ${LIGHT_MAX_CALLS_RANGE[0]}–${LIGHT_MAX_CALLS_RANGE[1]} 的整数。`)
    }
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < LIGHT_MAX_OUTPUT_TOKENS_RANGE[0] || maxOutputTokens > LIGHT_MAX_OUTPUT_TOKENS_RANGE[1]) {
      throw new NovelForgeError('task-limits-invalid', `每次最大输出 Token 必须是 ${LIGHT_MAX_OUTPUT_TOKENS_RANGE[0]}–${LIGHT_MAX_OUTPUT_TOKENS_RANGE[1]} 的整数。`)
    }
    if (!Number.isSafeInteger(maxRetries) || maxRetries < LIGHT_MAX_RETRIES_RANGE[0] || maxRetries > LIGHT_MAX_RETRIES_RANGE[1]) {
      throw new NovelForgeError('task-limits-invalid', `异常重试次数必须是 ${LIGHT_MAX_RETRIES_RANGE[0]}–${LIGHT_MAX_RETRIES_RANGE[1]} 的整数。`)
    }
    return {
      mode: 'light', maxCalls, maxOutputTokens, maxRetries,
      disclaimer: LIGHT_LIMIT_DISCLAIMER,
      effective: lightEffectiveCaps(maxOutputTokens),
    }
  }
  if (mode === 'amount') {
    if (!strictInfo.strict.available) {
      throw new NovelForgeError('task-budget-unverified',
        `严格金额模式不可用：${(strictInfo.strict.missing ?? []).join('；') || '宿主未提供可信限额'}`)
    }
    const maxCalls = Number(input.maxCalls)
    const maxCost = Number(input.maxCost)
    if (!Number.isSafeInteger(maxCalls) || maxCalls < LIGHT_MAX_CALLS_RANGE[0] || maxCalls > LIGHT_MAX_CALLS_RANGE[1]) {
      throw new NovelForgeError('task-limits-invalid', `插件请求次数上限必须是 ${LIGHT_MAX_CALLS_RANGE[0]}–${LIGHT_MAX_CALLS_RANGE[1]} 的整数。`)
    }
    if (!Number.isFinite(maxCost) || maxCost <= 0) {
      throw new NovelForgeError('task-limits-invalid', '严格金额模式需要大于 0 的金额上限。')
    }
    return { mode: 'amount', maxCalls, maxCost, hostLimits: strictInfo.strict.limits }
  }
  throw new NovelForgeError('task-mode-required', '未知的限额模式。')
}

function previewBlockers({ dataRoot, workId, state, history, acknowledgeUnknownUsage = false }) {
  const blockers = []
  if (!state) return [{ code: 's3-not-started', message: '续写状态尚未建立。' }]
  if (activeRuns.has(runKey(dataRoot, workId))) {
    blockers.push({ code: 's3-running', message: '当前作品已有运行中的任务。' })
  }
  const next = state.plan?.nextChapterNumber
  if (!Number.isSafeInteger(next) || next < 1) {
    blockers.push({ code: 's3-invalid-next-chapter', message: '当前没有合法的下一章。' })
  }
  const safety = state.s4?.safety
  if (!safety?.directionContract?.sha256) {
    blockers.push({ code: 'task-trial-gate', message: '缺少已冻结的方向校验值。' })
  }
  if (safety?.gate === 'handoff-approved') {
    const first = safety.trial?.startChapter
    const end = safety.trial?.endChapter
    if ((!safety.trial?.firstApproval && next !== first) || !Number.isSafeInteger(end) || next > end) {
      blockers.push({ code: 'task-trial-gate', message: '首章独立试读，认可后仅可另行启动第二至第三章。' })
    }
  } else if (safety?.gate !== 'trial-approved') {
    blockers.push({ code: 'task-trial-gate', message: '当前方向或试读未批准。' })
  }
  if (state.status === 'waiting_author' || state.status === 'running') {
    blockers.push({ code: 'task-not-ready', message: '待作者决定或正在运行的状态不可启动。' })
  }
  const unknownUsage = history.unknown || state.pauseReason === 'unknown_usage' ||
    state.pauseReason === 'interrupted_unknown_usage'
  if (unknownUsage && acknowledgeUnknownUsage !== true) {
    blockers.push({
      code: 'task-unknown-usage', requiresAcknowledgement: true,
      message: '既往调用存在未确认结果。确认原请求已停止后，可勾选“已确认停止，开启新预算”继续。',
    })
  }
  return blockers
}

function publicStartOptions(strictInfo, settings = {}) {
  const budget = {
    mode: 'light',
    maxCalls: settings.budgetMaxCalls ?? 8,
    maxOutputTokens: settings.budgetMaxOutputTokens ?? 16000,
    maxRetries: settings.budgetMaxRetries ?? 1,
    ranges: {
      maxCalls: [...LIGHT_MAX_CALLS_RANGE],
      maxOutputTokens: [...LIGHT_MAX_OUTPUT_TOKENS_RANGE],
      maxRetries: [...LIGHT_MAX_RETRIES_RANGE],
    },
    disclaimer: LIGHT_LIMIT_DISCLAIMER,
    steps: lightStepCaps(),
  }
  return {
    strict: {
      available: strictInfo.strict.available,
      missing: strictInfo.strict.missing ?? [],
      ...(strictInfo.strict.available ? { limits: strictInfo.strict.limits } : {}),
    },
    light: {
      available: true,
      disclaimer: LIGHT_LIMIT_DISCLAIMER,
      maxCallsRange: [...LIGHT_MAX_CALLS_RANGE],
      maxOutputTokensRange: [...LIGHT_MAX_OUTPUT_TOKENS_RANGE],
      maxRetriesRange: [...LIGHT_MAX_RETRIES_RANGE],
      suggestedMaxCalls: budget.maxCalls,
      suggestedMaxOutputTokens: budget.maxOutputTokens,
      suggestedMaxRetries: budget.maxRetries,
      steps: lightStepCaps(),
    },
    budget,
    hostRetry: strictInfo.hostRetry ?? null,
  }
}

/**
 * Build a read-only, state-bound single-chapter preview. It never calls a
 * model and never changes S3 state. The only write is the preview record the
 * confirmation later claims exactly once.
 */
export async function previewSingleChapter(options) {
  const { dataRoot, workId, runtime } = options
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立，不能预览单章生成。')
  const work = await readWorkRecord(dataRoot, workId)
  const settings = await getSettings(dataRoot)
  const selection = await selectionOf(runtime)
  const strictInfo = await readTaskLimitInfo(runtime, selection)
  const routes = resolveStageRoutes(settings, selection)
  const limits = normalizeModeLimits(options.mode, options, strictInfo, settings)
  const history = await inspectTaskHistory(dataRoot, workId)
  const acknowledgeUnknownUsage = options.acknowledgeUnknownUsage === true
  const blockers = previewBlockers({ dataRoot, workId, state, history, acknowledgeUnknownUsage })
  const next = state.plan?.nextChapterNumber
  const pendingChapter = state.chapters?.find(item => item.number === next) ?? null
  const pendingAttempt = pendingChapter?.attempts?.find(item => item.id === pendingChapter.activeAttemptId) ?? null
  const resume = pendingAttempt && pendingAttempt.stage !== 'complete' && pendingAttempt.textFile
    ? { stage: pendingAttempt.stage, attemptId: pendingAttempt.id, textFile: pendingAttempt.textFile,
        reviewIncomplete: pendingAttempt.stage === 'review' }
    : null
  const chapterId = Number.isSafeInteger(next) ? `ch_${String(next).padStart(3, '0')}` : null
  const arc = (state.arcs ?? []).find(item => next >= item.startChapter && next <= item.endChapter) ?? null
  const outline = arc?.chapters?.find(item => item.number === next) ?? null
  const now = Date.now()
  const preview = {
    schemaVersion: 1,
    previewId: `pv-${randomBytes(12).toString('hex')}`,
    taskId: `task-${randomBytes(10).toString('hex')}`,
    workId,
    mode: limits.mode,
    status: 'pending',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PREVIEW_CONFIRM_TTL_MS).toISOString(),
    deadline: new Date(now + PREVIEW_TASK_TTL_MS).toISOString(),
    work: { id: work.id, title: work.title, currentVersion: work.currentVersion },
    chapter: { number: next, id: chapterId, title: outline?.title ?? null, planned: Boolean(outline) },
    scope: { startChapter: next, endChapter: next },
    stateVersion: state.updatedAt,
    directionSha256: state.s4?.safety?.directionContract?.sha256 ?? null,
    model: routes.default,
    routes,
    resume,
    acknowledgeUnknownUsage,
    writingOptimization: settings.writingOptimization !== false,
    strict: {
      available: strictInfo.strict.available,
      missing: strictInfo.strict.missing ?? [],
      ...(strictInfo.strict.available ? { limits: strictInfo.strict.limits } : {}),
    },
    hostRetry: strictInfo.hostRetry ?? null,
    limits,
    ready: blockers.length === 0,
    blockers,
  }
  await writeS3Prose(dataRoot, workId, `continuation/previews/${preview.previewId}.json`, `${JSON.stringify(preview, null, 2)}\n`)
  return preview
}

/**
 * One explicit confirmation consumes the preview exactly once. The backend
 * re-checks state/version/direction/model, builds the authorization itself and
 * reuses startNextChapterRun. Double-click, replay, expiry or state change can
 * never start a second generation.
 */
export async function confirmSingleChapter(options) {
  const { dataRoot, workId, runtime, previewId } = options
  if (typeof previewId !== 'string' || !/^pv-[a-f0-9]{16,32}$/.test(previewId)) {
    throw new NovelForgeError('task-preview-invalid', '预览标识无效，请重新预览。')
  }
  if (claimedPreviews.has(previewId)) {
    throw new NovelForgeError('task-preview-replayed', '该预览已确认过，不会重复生成。')
  }
  // Claim synchronously before any await: two clicks cannot both pass.
  claimedPreviews.add(previewId)
  const rel = `continuation/previews/${previewId}.json`
  let preview
  try {
    preview = JSON.parse(await readS3Text(dataRoot, workId, rel))
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('task-preview-missing', '预览不存在或已失效，请重新预览。')
    throw error
  }
  if (preview.workId !== workId) throw new NovelForgeError('task-preview-invalid', '预览与当前作品不一致。')
  if (preview.status !== 'pending') throw new NovelForgeError('task-preview-replayed', '该预览已确认过，不会重复生成。')
  const now = Date.now()
  if (!Number.isFinite(Date.parse(preview.expiresAt)) || now > Date.parse(preview.expiresAt)) {
    throw new NovelForgeError('task-preview-expired', '预览已过期，请重新预览。')
  }
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立，不能生成单章候选。')
  if (state.updatedAt !== preview.stateVersion) {
    throw new NovelForgeError('task-preview-stale', '续写状态已变化，请重新预览后再确认。')
  }
  const selection = await selectionOf(runtime)
  const settings = await getSettings(dataRoot)
  if (preview.routes && typeof preview.routes === 'object') {
    const currentRoutes = resolveStageRoutes(settings, selection)
    if (routeSnapshot(currentRoutes) !== routeSnapshot(preview.routes)) {
      throw new NovelForgeError('task-preview-stale', '模型设置或 DSH 当前模型已变化，请重新预览。')
    }
  } else if (selection.provider !== preview.model.provider || selection.model !== preview.model.model) {
    throw new NovelForgeError('task-preview-stale', '当前默认模型已变化，请重新预览。')
  }
  if (state.plan?.nextChapterNumber !== preview.chapter.number) {
    throw new NovelForgeError('task-preview-stale', '下一章已变化，请重新预览。')
  }
  if ((settings.writingOptimization !== false) !== (preview.writingOptimization !== false)) {
    throw new NovelForgeError('task-preview-stale', '写作优化设置已变化，请重新预览。')
  }
  if ((state.s4?.safety?.directionContract?.sha256 ?? null) !== preview.directionSha256) {
    throw new NovelForgeError('task-preview-stale', '方向校验值已变化，请重新预览。')
  }
  if (preview.ready !== true) {
    const first = Array.isArray(preview.blockers) && preview.blockers.length ? preview.blockers[0] : null
    throw new NovelForgeError(first?.code ?? 'task-not-ready', first?.message ?? '预览时已不可确认。')
  }
  const consumed = { ...preview, status: 'confirmed', confirmedAt: new Date(now).toISOString() }
  await writeS3Prose(dataRoot, workId, rel, `${JSON.stringify(consumed, null, 2)}\n`)
  const authorization = {
    confirmed: true, id: preview.taskId, workId,
    provider: (preview.routes?.draft ?? preview.model).provider,
    model: (preview.routes?.draft ?? preview.model).model,
    ...(preview.routes ? { routes: preview.routes } : {}),
    startChapter: preview.chapter.number, endChapter: preview.chapter.number,
    stateVersion: preview.stateVersion, contractSha256: preview.directionSha256,
    deadline: preview.deadline, maxCalls: preview.limits.maxCalls,
    acknowledgeUnknownUsage: preview.acknowledgeUnknownUsage === true,
    ...(preview.mode === 'light'
      ? { mode: 'light', maxOutputTokens: preview.limits.maxOutputTokens, maxRetries: preview.limits.maxRetries ?? 0 }
      : { maxCost: preview.limits.maxCost }),
  }
  const result = await startNextChapterRun({
    dataRoot, workId, runtime, authorization,
    writingOptimization: preview.writingOptimization !== false,
  })
  return { ...result, previewId, taskId: preview.taskId, mode: preview.mode }
}

/**
 * Shared authorization/budget precheck for an explicit S3 start. It is
 * read-only: replay, prior unknown usage, frozen task fields, trial gates,
 * trusted host limits and remaining budget are all verified before any job
 * record or model request is created.
 */
async function checkAuthorizedTask({ dataRoot, workId, selection, rawLimits, authorization, maxChapters, singleChapter }) {
  const state = await readS3State(dataRoot, workId)
  if (state?.r1bTasks?.some(x => x.id === authorization.id)) return { state, replay: true }
  const prior = await inspectTaskHistory(dataRoot, workId)
  if (prior.ids.includes(authorization.id)) throw new NovelForgeError('task-replay', '该任务账本已存在，不重发。')
  if (prior.unknown && authorization.acknowledgeUnknownUsage !== true) {
    throw new NovelForgeError('task-unknown-usage', '既往调用存在未确认结果；确认原请求已停止后可显式开启新预算。')
  }
  const taskLimits = rawLimits ? { ...rawLimits, availableCost: rawLimits.availableCost - prior.reserved } : null
  const task = validateTaskAuthorization(authorization, state, selection, taskLimits, {
    singleChapter: singleChapter === true,
  })
  if (maxChapters !== undefined && maxChapters !== task.endChapter - task.startChapter + 1)
    throw new NovelForgeError('task-range-mismatch', '请求章数超出明确授权。')
  return { state, taskLimits, task }
}

export async function startS3Run(options) {
  const { dataRoot, workId, runtime, checkpointEvery, arcLength, maxChapters, authorization, singleChapter } = options
  const key = runKey(dataRoot, workId)
  if (activeRuns.has(key)) return { started: false, alreadyRunning: true }
  if (!authorization || authorization.confirmed !== true) throw new NovelForgeError('task-authorization-required', '需要独立的任务授权。')
  const pause = { requested: false }
  const abort = new AbortController()
  const entry = { key, dataRoot, workId, startedAt: nowIso(), pause, abort, promise: null, error: null }
  // Reserve synchronously before any await: two UI windows cannot both enter.
  activeRuns.set(key, entry)
  let lock
  try {
    const selection = await selectionOf(runtime)
    const settings = await getSettings(dataRoot)
    const writingOptimization = typeof options.writingOptimization === 'boolean'
      ? options.writingOptimization : settings.writingOptimization !== false
    const rawLimits = typeof runtime?.getTaskLimits === 'function' ? await runtime.getTaskLimits(selection) : null
    const check = () => checkAuthorizedTask({
      dataRoot, workId, selection, rawLimits, authorization, maxChapters,
      singleChapter: singleChapter === true,
    })
    const initial = await check()
    if (initial.replay) {
      activeRuns.delete(key)
      return { started: false, replay: true, state: summarizeS3State(initial.state) }
    }
    lock = await acquireDataLock(dataRoot, { purpose: 'authorized S3 production', timeoutMs: 100 })
    const recovery = await recoverTransactions(dataRoot)
    if (recovery.quarantined.length) throw new NovelForgeError('transaction-recovery-required', '事务需人工核查。')
    const { state, taskLimits, task, replay } = await check()
    if (replay) {
      activeRuns.delete(key)
      await lock.release()
      return { started: false, replay: true, state: summarizeS3State(state) }
    }
    if (abort.signal.aborted) throw new NovelForgeError('s3-paused', '启动已取消。')
    const llm = runtime?.getLlm?.()
    if (!llm) throw new NovelForgeError('llm-unavailable', '没有模型服务。')
    await preflightS3({ dataRoot, workId, llm, ...selection, checkpointEvery, arcLength })
    entry.promise = (async () => {
      const timer = setTimeout(() => abort.abort(), Math.min(2147483647, Math.max(0, Date.parse(task.deadline) - Date.now())))
      timer.unref?.()
      try {
        return await runS3Production({ dataRoot, workId, llm, ...selection, checkpointEvery, arcLength,
          maxChapters, authorization, taskLimits, heldLock: lock, signal: abort.signal, pauseRequested: () => pause.requested,
          s40Required: true, singleChapter: singleChapter === true, writingOptimization })
      } catch (error) { entry.error = runtimeErrorRecord(error); return null }
      finally { clearTimeout(timer); await lock.release(); if (activeRuns.get(key) === entry) activeRuns.delete(key) }
    })()
    return { started: true, alreadyRunning: false, waitingAuthor: false, state: summarizeS3State(state) }
  } catch (error) {
    await lock?.release()
    if (activeRuns.get(key) === entry) activeRuns.delete(key)
    throw error
  }
}

/**
 * R2 single-chapter entry. Reuses startS3Run unchanged: the caller must still
 * present a complete R1b task authorization, the host limits are still read
 * from runtime.getTaskLimits, and the authorization must cover exactly the
 * current next chapter. The engine stops after that chapter; no next chapter
 * is queued and no work version is staged.
 */
export async function startNextChapterRun(options) {
  const { dataRoot, workId, runtime, authorization, writingOptimization } = options
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立，不能生成单章候选。')
  if (!authorization || typeof authorization !== 'object' || authorization.confirmed !== true) {
    throw new NovelForgeError('task-authorization-required', '需要独立的任务授权。')
  }
  const next = state.plan.nextChapterNumber
  const replay = state.r1bTasks?.some(item => item.id === authorization.id) === true
  if (!replay && (authorization.startChapter !== next || authorization.endChapter !== next)) {
    throw new NovelForgeError('task-single-chapter-only', `“只写下一章”只接受恰好覆盖第 ${next} 章的授权范围。`)
  }
  return startS3Run({
    dataRoot, workId, runtime, authorization, maxChapters: 1, singleChapter: true,
    ...(typeof writingOptimization === 'boolean' ? { writingOptimization } : {}),
  })
}

/**
 * R4 continuous-range entry. One explicit task authorization that names both
 * start and end chapters maps to one durable ProductionJob record and one
 * bounded S3 run. It reuses startS3Run unchanged (authorization, trial gates,
 * task-guard call/cost caps and existing budget records). A paused range is
 * never resumed here: only an explicit new authorization can start the
 * remaining chapters, and a replayed task id answers replay:true with no
 * model call. The single-chapter entry above stays available unchanged.
 */
export async function startRangeRun(options) {
  const { dataRoot, workId, runtime, authorization, checkpointEvery, arcLength } = options
  const key = runKey(dataRoot, workId)
  if (activeRuns.has(key)) return { started: false, alreadyRunning: true }
  if (!authorization || typeof authorization !== 'object' || authorization.confirmed !== true) {
    throw new NovelForgeError('task-authorization-required', '需要独立的任务授权。')
  }
  if (authorization.workId !== workId) {
    throw new NovelForgeError('task-authorization-required', '任务授权与当前作品不一致。')
  }
  if (!Number.isSafeInteger(authorization.startChapter) || !Number.isSafeInteger(authorization.endChapter) ||
      authorization.endChapter < authorization.startChapter) {
    throw new NovelForgeError('task-authorization-required', '连续范围必须显式给出起止章。')
  }
  const selection = await selectionOf(runtime)
  const rawLimits = typeof runtime?.getTaskLimits === 'function' ? await runtime.getTaskLimits(selection) : null
  const maxChapters = authorization.endChapter - authorization.startChapter + 1
  const pre = await checkAuthorizedTask({ dataRoot, workId, selection, rawLimits, authorization, maxChapters })
  if (pre.replay) {
    const job = await findContinuousJobForTask(dataRoot, workId, authorization.id)
    return { started: false, replay: true, jobId: job?.id ?? null, state: summarizeS3State(pre.state) }
  }
  // There is no active run for this work here, so any job still marked
  // running belongs to an earlier process. Settle it from persisted state;
  // never treat it as an instruction to continue.
  await settleStaleContinuousJobs(dataRoot, workId, pre.state)
  const job = await beginContinuousJob(dataRoot, authorization)
  const checkpointChapter = pre.state?.plan?.nextChapterNumber ?? job.checkpoint.chapter
  let result
  try {
    result = await startS3Run({ dataRoot, workId, runtime, authorization, maxChapters, checkpointEvery, arcLength })
  } catch (error) {
    await settleJob(dataRoot, job.id, {
      status: 'paused', reason: 'refused', stopReason: error?.code ?? 'refused',
      checkpoint: { chapter: checkpointChapter, note: `未启动：${error?.code ?? 'error'}` },
    }).catch(() => null)
    throw error
  }
  if (!result.started) {
    if (!result.replay) {
      await settleJob(dataRoot, job.id, {
        status: 'paused', reason: 'not_started', stopReason: 'already_running',
        checkpoint: { chapter: checkpointChapter, note: '另一运行已占用；本次未启动。' },
      }).catch(() => null)
    }
    return { ...result, jobId: job.id }
  }
  const entry = activeRuns.get(key)
  if (entry?.promise) {
    const settled = entry.promise.then(async finalState => {
      try {
        if (finalState) await settleContinuousJob(dataRoot, workId, job.id, finalState)
        else await settleJob(dataRoot, job.id, {
          status: 'paused', reason: 'error', stopReason: 'runtime_error',
          checkpoint: { chapter: checkpointChapter, note: '运行异常结束。' },
        })
      } catch { /* progress record is auxiliary; never mask the run outcome */ }
      return finalState
    })
    entry.promise = settled
    const tracked = settled.then(() => null, () => null).then(() => {
      if (pendingJobSettles.get(key) === tracked) pendingJobSettles.delete(key)
    })
    pendingJobSettles.set(key, tracked)
  } else {
    // Extremely short runs may already have released the in-process entry.
    const current = await readS3State(dataRoot, workId).catch(() => null)
    if (current && current.status !== 'running') {
      await settleContinuousJob(dataRoot, workId, job.id, current).catch(() => null)
    }
  }
  return { started: true, alreadyRunning: false, jobId: job.id, state: result.state }
}

export async function proposeTrialRevisionRun(options) {
  const { dataRoot, workId, runtime, authorization, expectedSha256, paragraphIndex, feedback } = options
  if (activeRuns.has(runKey(dataRoot, workId))) {
    throw new NovelForgeError('s3-running', '本章正在生成，不能同时提出局部修改。')
  }
  if (!runtime || typeof runtime.getLlm !== 'function' || typeof runtime.getSelection !== 'function') {
    throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH llm/model 服务，不能提出局部修改。')
  }
  const selection = await selectionOf(runtime)
  const settings = await getSettings(dataRoot)
  const routes = resolveStageRoutes(settings, selection)
  const revisionRoute = routeForStage(routes, 'patch', selection)
  const rawLimits = typeof runtime?.getTaskLimits === 'function' ? await runtime.getTaskLimits(selection) : null
  const llm = runtime.getLlm()
  if (!llm) throw new NovelForgeError('llm-unavailable', '没有模型服务。')
  return proposeTrialRevision({
    dataRoot, workId, llm, ...selection,
    route: revisionRoute.primary, fallback: revisionRoute.fallback,
    authorization, taskLimits: rawLimits, expectedSha256, paragraphIndex, feedback,
  })
}

/**
 * Read-only view for the single-chapter panel: current book, recognized
 * source boundary, next chapter outline, latest readable candidate and pause
 * state. It never calls a model and never writes.
 */
export async function getNextChapterCandidate(dataRoot, workId, runtime = null) {
  const work = await readWorkRecord(dataRoot, workId)
  const settings = await getSettings(dataRoot)
  const workView = {
    id: work.id, title: work.title, type: work.type,
    currentVersion: work.currentVersion, versionCount: work.versions.length,
  }
  const state = await readS3State(dataRoot, workId)
  if (!state) {
    return {
      workId, work: workView,
      source: { workId, workTitle: work.title, sourceLastChapterNumber: null, sourceLastChapterId: null, activeChapterNumbers: [], recentSituation: '' },
      next: null, candidate: null,
      status: { status: 'not_started', pauseReason: null, lastError: null, runningInProcess: false,
        waitingAuthor: false, gate: null, firstChapterApproved: false, nextChapterNumber: null },
      memory: null, ledgerFactCount: 0, authorizationRequired: true,
      stateVersion: null, lastTask: null, recoverableOutput: null,
      startOptions: publicStartOptions({ strict: { available: false, missing: ['续写状态尚未建立'] } }, settings),
    }
  }
  const nextNumber = state.plan.nextChapterNumber
  const arc = (state.arcs ?? []).find(item => nextNumber >= item.startChapter && nextNumber <= item.endChapter) ?? null
  const outline = arc?.chapters?.find(item => item.number === nextNumber) ?? null
  const completed = state.chapters
    .filter(chapter => chapter.attempts?.some(item => item.id === chapter.activeAttemptId && item.stage === 'complete' && item.textFile))
    .sort((a, b) => a.number - b.number)
  const activeChapterNumbers = completed.map(chapter => chapter.number)
  let candidate = null
  const latest = completed.at(-1) ?? null
  if (latest) {
    const attempt = latest.attempts.find(item => item.id === latest.activeAttemptId)
    const content = await readS3Text(dataRoot, workId, attempt.textFile)
    if (sha256(content) !== attempt.textSha256) throw new NovelForgeError('s3-stale-parent', '候选正文摘要不符，拒绝展示。')
    const revisions = Array.isArray(attempt.trialRevisions) ? attempt.trialRevisions : []
    const pending = revisions.find(item => item.status === 'proposed') ?? null
    candidate = {
      chapterNumber: latest.number, chapterId: latest.id,
      title: latest.title ?? latest.outline?.title ?? '', goal: latest.outline?.goal ?? '',
      content, charCount: content.length, sha256: attempt.textSha256, attemptId: attempt.id,
      textFile: attempt.textFile, completedAt: attempt.completedAt ?? null,
      issueCount: Array.isArray(attempt.issues) ? attempt.issues.length : 0,
      rewriteRounds: attempt.rewriteRound ?? 0,
      paragraphs: splitParagraphs(content, attempt.protectedRanges ?? []),
      pendingRevision: pending ? {
        id: pending.id, status: pending.status, feedback: pending.feedback,
        paragraphIndex: pending.paragraphIndex, createdAt: pending.createdAt,
        file: pending.file, parentFile: pending.parentFile,
        sha256: pending.sha256, parentSha256: pending.parentSha256,
        patch: pending.patch, diff: pending.diff,
      } : null,
      revisions: revisions.map(item => ({
        id: item.id, status: item.status, feedback: item.feedback,
        paragraphIndex: item.paragraphIndex, createdAt: item.createdAt,
        decidedAt: item.decidedAt ?? null, file: item.file, parentFile: item.parentFile,
        sha256: item.sha256, parentSha256: item.parentSha256,
        patch: item.patch, diff: item.diff,
      })),
      versions: (attempt.versions ?? []).map(item => ({
        round: item.round, kind: item.kind, file: item.file,
        sha256: item.sha256, charCount: item.charCount,
        createdAt: item.createdAt, acceptedAt: item.acceptedAt ?? null,
      })),
      // A reader note is readable only while it still cites this exact text
      // version. Any patch or accepted local revision changes the hash and
      // therefore hides old suggestions instead of showing stale advice.
      readerNotes: (Array.isArray(attempt.readerNotes) ? attempt.readerNotes : [])
        .filter(note => note && note.textSha256 === attempt.textSha256 &&
          typeof note.quote === 'string' && content.includes(note.quote) &&
          typeof note.impact === 'string' && note.impact.trim() !== '' &&
          typeof note.suggestion === 'string' && note.suggestion.trim() !== '')
        .slice(0, 2)
        .map(note => ({
          id: note.id ?? null,
          quote: note.quote,
          quoteOffset: typeof note.quoteOffset === 'number'
            ? note.quoteOffset : content.indexOf(note.quote),
          impact: note.impact,
          suggestion: note.suggestion,
        })),
      memory: latestMemoryForAttempt(attempt),
    }
  }
  let recentSituation = ''
  try {
    const archives = await loadS3Archives(dataRoot, workId)
    recentSituation = (archives.brief?.currentSituation ?? [])
      .map(item => typeof item?.text === 'string' ? item.text : '').filter(Boolean).join('；').slice(0, 300)
  } catch { recentSituation = '' }
  const safety = state.s4?.safety ?? null
  const ledger = await readLedger(dataRoot, workId)
  const history = await inspectTaskHistory(dataRoot, workId)
  const lastTaskRecord = Array.isArray(state.r1bTasks) && state.r1bTasks.length ? state.r1bTasks.at(-1) : null
  const lastTaskLedger = lastTaskRecord ? history.tasks.find(item => item.id === lastTaskRecord.id) ?? null : null
  const lastTask = lastTaskRecord ? {
    id: lastTaskRecord.id,
    mode: lastTaskRecord.mode === 'light' ? 'light' : 'amount',
    maxCalls: lastTaskRecord.maxCalls ?? null,
    maxOutputTokens: lastTaskRecord.maxOutputTokens ?? null,
    maxRetries: lastTaskRecord.maxRetries ?? null,
    calls: lastTaskLedger?.calls ?? 0,
    settled: lastTaskLedger?.settled ?? 0,
    unknown: lastTaskLedger?.unknown ?? false,
    costKnown: lastTaskLedger?.costKnown ?? false,
    usage: lastTaskLedger?.usage ?? null,
    lastFinish: lastTaskLedger?.lastFinish ?? null,
    lastError: lastTaskLedger?.lastError ?? null,
  } : null
  let recoverableOutput = null
  // A paused/incomplete attempt may already have a saved draft version (for
  // example budget exhausted at review). That text is recoverable but is not
  // a completed candidate and never advances approved progress.
  const pendingChapter = state.chapters.find(chapter => chapter.number === nextNumber) ?? null
  const pendingAttempt = pendingChapter?.attempts?.find(item => item.id === pendingChapter.activeAttemptId) ?? null
  if (pendingAttempt && pendingAttempt.stage !== 'complete' && pendingAttempt.textFile) {
    try {
      const content = await readS3Text(dataRoot, workId, pendingAttempt.textFile)
      if (typeof content === 'string' && content.length > 0 &&
          (!pendingAttempt.textSha256 || sha256(content) === pendingAttempt.textSha256)) {
        recoverableOutput = {
          file: pendingAttempt.textFile,
          phase: pendingAttempt.stage === 'review' ? '[S3-REVIEW]'
            : pendingAttempt.stage === 'draft' ? '[S3-DRAFT]' : `[S3-${String(pendingAttempt.stage ?? '').toUpperCase()}]`,
          errorCode: state.lastError?.code ?? state.pauseReason ?? null,
          charCount: content.length,
          content,
          kind: 'in-progress-draft',
          stage: pendingAttempt.stage,
          attemptId: pendingAttempt.id,
          textFile: pendingAttempt.textFile,
          textSha256: pendingAttempt.textSha256 ?? null,
          rewriteRound: pendingAttempt.rewriteRound ?? 0,
          // V2.4: a saved draft whose review round is still unfinished must be
          // readable immediately and must be labelled 审读未完成 — never as a
          // passed candidate.
          reviewIncomplete: pendingAttempt.stage === 'review' ||
            (Array.isArray(pendingAttempt.reviews) && pendingAttempt.reviews.length === 0 && pendingAttempt.stage !== 'complete'),
          issues: Array.isArray(pendingAttempt.issues) ? pendingAttempt.issues : [],
          paragraphs: splitParagraphs(content, pendingAttempt.protectedRanges ?? []),
          protectedRanges: pendingAttempt.protectedRanges ?? [],
          versions: (pendingAttempt.versions ?? []).map(item => ({
            round: item.round, kind: item.kind, file: item.file,
            sha256: item.sha256, charCount: item.charCount, createdAt: item.createdAt,
          })),
          readerNotes: (Array.isArray(pendingAttempt.readerNotes) ? pendingAttempt.readerNotes : [])
            .filter(note => note && note.textSha256 === pendingAttempt.textSha256 &&
              typeof note.quote === 'string' && content.includes(note.quote) &&
              typeof note.impact === 'string' && typeof note.suggestion === 'string')
            .slice(0, 2),
        }
      }
    } catch { recoverableOutput = null }
  }
  if (!recoverableOutput && state.lastError?.failureFile) {
    try {
      const content = await readS3Text(dataRoot, workId, state.lastError.failureFile)
      if (typeof content === 'string' && content.length > 0) {
        recoverableOutput = {
          file: state.lastError.failureFile,
          phase: state.lastError.phase ?? null,
          errorCode: state.lastError.code ?? null,
          charCount: content.length,
          content,
          kind: 'partial-output',
          reviewIncomplete: state.lastError.phase === '[S3-REVIEW]',
        }
      }
    } catch { recoverableOutput = null }
  }
  let strictInfo = { strict: { available: false, missing: ['宿主未提供模型选择与可信限额'] }, hostRetry: null }
  let selection = null
  let routes = null
  if (runtime && typeof runtime.getSelection === 'function') {
    try {
      selection = await selectionOf(runtime)
      strictInfo = await readTaskLimitInfo(runtime, selection)
      routes = resolveStageRoutes(settings, selection)
    } catch { /* keep unavailable */ }
  }
  return {
    workId, work: workView,
    source: {
      workId, workTitle: work.title,
      sourceLastChapterNumber: state.plan.sourceLastChapterNumber ?? null,
      sourceLastChapterId: state.plan.sourceLastChapterId ?? null,
      activeChapterNumbers, recentSituation,
    },
    next: {
      chapterNumber: nextNumber, chapterId: `ch_${String(nextNumber).padStart(3, '0')}`,
      title: outline?.title ?? null, goal: outline?.goal ?? null,
      obstacle: outline?.obstacle ?? null, turn: outline?.turn ?? null,
      endingBeat: outline?.endingBeat ?? null, planned: Boolean(outline),
    },
    candidate,
    status: {
      status: state.status, pauseReason: state.pauseReason, lastError: state.lastError,
      runningInProcess: Boolean(activeRuns.get(runKey(dataRoot, workId))),
      waitingAuthor: state.status === 'waiting_author',
      gate: safety?.gate ?? null,
      firstChapterApproved: Boolean(safety?.trial?.firstApproval),
      nextChapterNumber: nextNumber,
      stateVersion: state.updatedAt,
    },
    memory: latestMemoryForState(state),
    ledgerFactCount: ledger.facts.filter(fact => fact.active !== false).length,
    authorizationRequired: true,
    lastTask, recoverableOutput,
    routes,
    selection,
    startOptions: publicStartOptions(strictInfo, settings),
  }
}

export function pauseS3Run(dataRoot, workId) {
  const entry = activeRuns.get(runKey(dataRoot, workId))
  if (!entry) return false
  entry.pause.requested = true
  try { entry.abort.abort() } catch { /* noop */ }
  return true
}

export async function s3RunStatus(dataRoot, workId, runtime = null) {
  const state = await readS3State(dataRoot, workId)
  const entry = activeRuns.get(runKey(dataRoot, workId))
  const summary = summarizeS3State(state)
  if (summary && state) {
    summary.s4 = describeS4(state) ?? {}
    summary.s4.s40 = s40Status(state)
    const ledger = await readLedger(dataRoot, workId)
    summary.ledgerFactCount = ledger.facts.filter(fact => fact.active !== false).length
  }
  let selection = null
  let modelInfo = null
  if (runtime && typeof runtime.getSelection === 'function') {
    try { selection = await runtime.getSelection() } catch { selection = null }
    // Passive refresh never calls a model service or remote quota lookup.
    modelInfo = null
  }
  return {
    plugin: 'novel-forge',
    revision: 'v2.4-p0',
    workId,
    runningInProcess: Boolean(entry),
    runtimeError: entry?.error ?? null,
    state: summary,
    continuous: await describeContinuousProgress(dataRoot, workId, state, Boolean(entry)),
    selection,
    modelInfo,
  }
}

export async function waitForS3Run(dataRoot, workId) {
  const key = runKey(dataRoot, workId)
  const entry = activeRuns.get(key)
  if (entry) return entry.promise
  const pending = pendingJobSettles.get(key)
  if (pending) { await pending; return null }
  return null
}

/**
 * Record the author's decision, then start the only permitted follow-up:
 * rewrite the rejected batch, or draft the next batch after continue. The
 * background run still stops at the next checkpoint.
 */
export async function decideS3Run(options) {
  const decided = await decideS3Batch(options.dataRoot, options.workId, {
    decision: options.decision, reason: options.reason,
  })
  const run = { started: false, authorizationRequired: true }
  return {
    decision: decided.record,
    run,
    status: await s3RunStatus(options.dataRoot, options.workId, options.runtime),
  }
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res, status, value) {
  const body = `${JSON.stringify(value, null, 2)}\n`
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw new NovelForgeError('request-too-large', 'S3 控制请求体过大。')
    chunks.push(chunk)
  }
  if (bytes === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not-object')
    return value
  } catch {
    throw new NovelForgeError('invalid-json-body', 'S3 控制请求体不是 JSON 对象。')
  }
}

function actionOf(req, url) {
  if (url.pathname === S3_ROUTE_PATH || url.pathname === `${S3_ROUTE_PATH}/`) {
    return req.method === 'GET' ? 'status' : null
  }
  if (url.pathname === `${S3_ROUTE_PATH}/start`) return 'start'
  if (url.pathname === `${S3_ROUTE_PATH}/pause`) return 'pause'
  if (url.pathname === `${S3_ROUTE_PATH}/verify`) return 'verify'
  if (url.pathname === `${S3_ROUTE_PATH}/checkpoint`) return 'checkpoint'
  if (url.pathname === `${S3_ROUTE_PATH}/decide`) return 'decide'
  if (url.pathname === `${S3_ROUTE_PATH}/status` && req.method === 'GET') return 'status'
  if (url.pathname === `${S3_ROUTE_PATH}/s4-progress`) return 's4-progress'
  if (url.pathname === `${S3_ROUTE_PATH}/s4-report`) return 's4-report'
  if (url.pathname === `${S3_ROUTE_PATH}/s4-review`) return 's4-review'
  if (url.pathname === `${S3_ROUTE_PATH}/s4-accept`) return 's4-accept'
  if (url.pathname === `${S3_ROUTE_PATH}/s40-status`) return 's40-status'
  if (url.pathname === `${S3_ROUTE_PATH}/s40-handoff`) return 's40-handoff'
  if (url.pathname === `${S3_ROUTE_PATH}/s40-handoff-decide`) return 's40-handoff-decide'
  if (url.pathname === `${S3_ROUTE_PATH}/s40-trial-decide`) return 's40-trial-decide'
  if (url.pathname === `${S3_ROUTE_PATH}/s40-trial-reading`) return 's40-trial-reading'
  if (url.pathname === `${S3_ROUTE_PATH}/s40-rollback`) return 's40-rollback'
  return null
}

export async function handleS3Route(req, res, runtime) {
  try {
    if (!isLoopback(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: { code: 'novel-forge/local-only', message: '仅允许本机回环地址调用 S3 控制路由。' } })
      return
    }
    const dataRoot = runtime.getDataRoot()
    const expected = await ensureS3RouteToken(dataRoot)
    const auth = typeof req.headers?.authorization === 'string' ? req.headers.authorization : ''
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    const supplied = (typeof req.headers?.['x-novel-forge-token'] === 'string' ? req.headers['x-novel-forge-token'] : '') || bearer
    if (!safeEqual(supplied, expected)) {
      sendJson(res, 401, { ok: false, error: { code: 'novel-forge/unauthorized', message: '缺少正确的 S3 本地控制令牌。' } })
      return
    }
    const url = new URL(req.url ?? S3_ROUTE_PATH, 'http://127.0.0.1')
    const action = actionOf(req, url)
    if (action === null) {
      sendJson(res, 405, { ok: false, error: { code: 'novel-forge/method-not-allowed', message: '不支持的 S3 控制动作/方法。' } })
      return
    }
    if (action !== 'status' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'novel-forge/method-not-allowed', message: '该 S3 动作只接受 POST。' } })
      return
    }
    const body = action === 'status' ? {} : await readJsonBody(req)
    const workId = typeof url.searchParams.get('workId') === 'string'
      ? url.searchParams.get('workId') : (typeof body.workId === 'string' ? body.workId : DEFAULT_PRIVATE_WORK_ID)
    if (action === 'status') {
      sendJson(res, 200, { ok: true, value: await s3RunStatus(dataRoot, workId, runtime) })
      return
    }
    if (action === 's4-progress') {
      sendJson(res, 200, { ok: true, value: await s4Progress(dataRoot, workId) })
      return
    }
    if (action === 's4-report') {
      sendJson(res, 200, { ok: true, value: await buildS4ContinuityReport(dataRoot, workId) })
      return
    }
    if (action === 's4-review') {
      const state = await readS3State(dataRoot, workId)
      if (!state) throw new NovelForgeError('s3-not-started', 'S4 尚未开始，找不到续写状态。')
      throw new NovelForgeError('task-authorization-required', 'S4 终审暂时停用：尚无 V2 预算授权。')
    }
    if (action === 's4-accept') {
      if (body.authorConfirmed !== true) {
        throw new NovelForgeError('s4-author-confirmation-required', '最终验收只能记录作者明确确认的结果。')
      }
      sendJson(res, 200, { ok: true, value: await recordS4Acceptance({
        dataRoot, workId, accepted: true, note: body.note,
      }) })
      return
    }
    if (action === 's40-status') {
      const state = await readS3State(dataRoot, workId)
      sendJson(res, 200, { ok: true, value: {
        state: state ? {
          status: state.status, pauseReason: state.pauseReason,
          nextChapterNumber: state.plan?.nextChapterNumber ?? null,
        } : null,
        s40: s40Status(state),
      } })
      return
    }
    if (action === 's40-handoff') {
      sendJson(res, 200, { ok: true, value: await generateS40Handoff(dataRoot, workId) })
      return
    }
    if (action === 's40-handoff-decide') {
      sendJson(res, 200, { ok: true, value: await decideS40Handoff(dataRoot, workId, {
        decision: body.decision, reason: body.reason,
      }) })
      return
    }
    if (action === 's40-trial-decide') {
      sendJson(res, 200, { ok: true, value: await decideS40Trial(dataRoot, workId, {
        decision: body.decision, reason: body.reason, firstChapter: body.firstChapter === true,
      }) })
      return
    }
    if (action === 's40-trial-reading') {
      sendJson(res, 200, { ok: true, value: await writeTrialReading(dataRoot, workId) })
      return
    }
    if (action === 's40-rollback') {
      sendJson(res, 200, { ok: true, value: await rollbackS40({
        dataRoot, workId,
        fromChapter: Number.isInteger(body.fromChapter) ? body.fromChapter : undefined,
        reason: body.reason,
      }) })
      return
    }
    if (action === 'start') {
      const result = await startS3Run({
        dataRoot, workId, runtime,
        checkpointEvery: Number.isInteger(body.checkpointEvery) ? body.checkpointEvery : undefined,
        arcLength: Number.isInteger(body.arcLength) ? body.arcLength : undefined,
        maxChapters: Number.isInteger(body.maxChapters) ? body.maxChapters : undefined,
        authorization: body.authorization,
      })
      sendJson(res, 200, { ok: true, value: { ...result, status: await s3RunStatus(dataRoot, workId) } })
      return
    }
    if (action === 'pause') {
      const requested = pauseS3Run(dataRoot, workId)
      sendJson(res, 200, { ok: true, value: { pauseRequested: requested, status: await s3RunStatus(dataRoot, workId, runtime) } })
      return
    }
    if (action === 'checkpoint') {
      sendJson(res, 200, { ok: true, value: await getS3Checkpoint(dataRoot, workId) })
      return
    }
    if (action === 'verify') {
      sendJson(res, 200, { ok: true, value: await verifyS3(dataRoot, workId, { writeReport: true }) })
      return
    }
    if (action === 'decide') {
      sendJson(res, 200, {
        ok: true,
        value: await decideS3Run({
          dataRoot, workId, runtime, decision: body.decision, reason: body.reason,
        }),
      })
      return
    }
  } catch (error) {
    sendJson(res, error instanceof NovelForgeError ? 400 : 500, { ok: false, error: toErrorPayload(error) })
  }
}

export function createS3Route(runtime) {
  return {
    kind: 'prefix',
    path: S3_ROUTE_PATH,
    auth: 'anonymous',
    handler: (req, res) => handleS3Route(req, res, runtime),
  }
}
