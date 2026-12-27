// V2 task authorization on the existing start operation. Limits must come
// from a trusted host adapter, not the RPC payload.
//
// 07B adds an explicitly selected personal-light mode for single-chapter
// candidates. It caps plugin-issued requests and per-call output tokens; it
// never claims a RMB ceiling and never invents a balance or price.
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { workDir } from './paths.js'
import { NovelForgeError } from './errors.js'
import { writeS3Prose } from './s3-store.js'
import { assertWriteGuard } from './write-guard.js'
import { sanitizeRoutes } from './model-routes.js'
const fail = (code, message) => { throw new NovelForgeError(code, message) }

const SETTLED_FINISH = ['stop', 'max-tokens', 'error', 'aborted']
const LIGHT_USAGE_FIELDS = ['inputTokens', 'outputTokens']

export function taskModeOf(authorization) {
  if (authorization?.mode === 'amount') return 'amount'
  if (authorization?.mode === 'light' || authorization?.mode === 'personal') return 'light'
  // Old authorizations without a mode were amount authorizations. New
  // personal-budget authorizations always carry mode:'light' (or 'personal').
  return authorization && authorization.maxCost !== undefined && authorization.maxOutputTokens === undefined
    ? 'amount' : 'light'
}

export function trustedAmountLimits(limits) {
  return Boolean(limits && limits.maxHostAttempts === 1 &&
    Number.isFinite(limits.maxCostPerAttempt) && limits.maxCostPerAttempt > 0 &&
    Number.isFinite(limits.availableCost) && limits.availableCost >= 0 &&
    Number.isSafeInteger(limits.maxTokensPerAttempt) && limits.maxTokensPerAttempt >= 1 &&
    Array.isArray(limits.usageFields) && limits.usageFields.includes('inputTokens') &&
    limits.usageFields.includes('outputTokens'))
}

export function validateTaskAuthorization(a, state, selection, limits, options = {}) {
  const targetChapter = Number.isInteger(options.targetChapter) ? options.targetChapter : state?.plan?.nextChapterNumber
  const mode = taskModeOf(a)
  const baseValid = Boolean(a && a.confirmed === true && /^[a-z0-9][a-z0-9_-]{7,63}$/.test(a.id ?? '') &&
    state && a.workId === state.workId &&
    typeof a.provider === 'string' && a.provider.length > 0 &&
    typeof a.model === 'string' && a.model.length > 0 &&
    Number.isSafeInteger(a.startChapter) && Number.isSafeInteger(a.endChapter) &&
    a.startChapter === targetChapter && a.endChapter >= a.startChapter &&
    a.endChapter - a.startChapter < 20 && a.stateVersion === state.updatedAt &&
    a.contractSha256 === state.s4?.safety?.directionContract?.sha256 &&
    typeof a.contractSha256 === 'string' && Number.isFinite(Date.parse(a.deadline)) && Date.parse(a.deadline) > Date.now() &&
    Number.isSafeInteger(a.maxCalls) && a.maxCalls >= 1)
  const modeValid = mode === 'light'
    ? Number.isSafeInteger(a?.maxOutputTokens) && a.maxOutputTokens >= 1 &&
      Number.isSafeInteger(a?.maxRetries ?? 0) && (a?.maxRetries ?? 0) >= 0 && (a?.maxRetries ?? 0) <= 10
    : Number.isFinite(a?.maxCost) && a.maxCost > 0
  if (!baseValid || !modeValid) {
    fail('task-authorization-required', '明确任务确认、作品、当前版本、范围、模型、预算、重试次数及截止时点均为必填。')
  }
  const safety = state.s4?.safety
  if (options.trialRevision === true) {
    if (safety?.gate !== 'handoff-approved') {
      fail('task-trial-gate', '只有试读章候选可以提出局部修改。')
    }
    if (safety?.trial?.firstApproval && targetChapter === safety.trial.startChapter) {
      fail('task-trial-gate', '已认可的首章不再提出局部修改。')
    }
    if (a.endChapter !== targetChapter) {
      fail('task-single-chapter-only', '局部修改授权只能覆盖当前这一章。')
    }
  } else if (safety?.gate === 'handoff-approved') {
    const first = safety.trial?.startChapter
    const end = safety.trial?.endChapter
    if ((!safety.trial?.firstApproval && (a.startChapter !== first || a.endChapter !== first)) || a.endChapter > end) {
      fail('task-trial-gate', '首章独立试读，认可后仅可另行启动第二至第三章。')
    }
  } else if (safety?.gate !== 'trial-approved') {
    fail('task-trial-gate', '当前方向或试读未批准。')
  }
  if (state.status === 'waiting_author' || state.status === 'running') {
    fail('task-not-ready', '待作者决定或正在运行的状态不可启动。')
  }
  const unknownUsage = state.pauseReason === 'interrupted_unknown_usage' || state.pauseReason === 'unknown_usage'
  if (unknownUsage && a.acknowledgeUnknownUsage !== true) {
    fail('task-unknown-usage', '上一次调用结果未确认，需作者明确确认后开启新预算。')
  }
  if (mode === 'light') {
    // Personal budget mode needs no account balance and no per-call money
    // ceiling. Scope, version, direction, stop, model, retry and ledger checks
    // above remain in force; every plugin request still reserves a call.
    return { id: a.id, workId: a.workId, provider: a.provider, model: a.model, mode: 'light',
      startChapter: a.startChapter, endChapter: a.endChapter, stateVersion: a.stateVersion,
      contractSha256: a.contractSha256, deadline: a.deadline, maxCalls: a.maxCalls,
      maxOutputTokens: a.maxOutputTokens, maxRetries: a.maxRetries ?? 0,
      ...(a.routes !== undefined ? { routes: sanitizeRoutes(a.routes) } : {}),
      acknowledgeUnknownUsage: a.acknowledgeUnknownUsage === true,
      diagnostics: a.diagnostics === true, authorizedAt: new Date().toISOString() }
  }
  if (!trustedAmountLimits(limits)) {
    fail('task-budget-unverified', '宿主重试、费用上界或额度未证实，禁止模型请求。')
  }
  if (limits.maxCostPerAttempt > Math.min(a.maxCost, limits.availableCost)) fail('task-budget-exhausted', '可用预算小于一次保守预留。')
  return { id: a.id, workId: a.workId, provider: a.provider, model: a.model, mode: 'amount',
    startChapter: a.startChapter, endChapter: a.endChapter, stateVersion: a.stateVersion,
    contractSha256: a.contractSha256, deadline: a.deadline, maxCalls: a.maxCalls,
    maxCost: a.maxCost, diagnostics: a.diagnostics === true, authorizedAt: new Date().toISOString() }
}

export function createTaskGuard(dataRoot, workId, task, limits, signal) {
  const mode = taskModeOf(task)
  const light = mode === 'light'
  const maxOutputTokens = light ? task.maxOutputTokens : limits?.maxTokensPerAttempt
  const usageFields = light ? LIGHT_USAGE_FIELDS : limits.usageFields
  const retryLimit = light
    ? (Number.isSafeInteger(task.maxRetries) ? task.maxRetries : 0)
    : 1
  let calls = 0, reserved = 0, unknown = false
  const dir = `continuation/call-attempts/${task.id}`
  const check = () => {
    if (signal?.aborted) fail('s3-paused', '任务已取消。')
    if (unknown) fail('task-unknown-usage', '上一调用未结算，禁止重试。')
    if (Date.now() >= Date.parse(task.deadline)) fail('task-deadline', '任务已达到截止时间。')
  }
  return {
    mode,
    // Personal budget mode uses the author's retry count; legacy amount mode
    // keeps its original one automatic format retry.
    autoRetry: retryLimit > 0,
    retryLimit,
    maxOutputTokens,
    capMaxTokens(requested) {
      if (!light) return requested
      return Math.min(requested, maxOutputTokens)
    },
    check,
    async reserve(request) {
      await assertWriteGuard(); check()
      if (calls >= task.maxCalls) {
        fail('task-budget-exhausted', '本次授权的插件请求次数上限已达到，不再调用。')
      }
      if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1 || request.maxTokens > maxOutputTokens) {
        fail('task-budget-exhausted', '本次请求的输出 Token 超过已授权上限，不再调用。')
      }
      if (!light && reserved + limits.maxCostPerAttempt > Math.min(task.maxCost, limits.availableCost)) {
        fail('task-budget-exhausted', '本次授权上限已达到，不再调用。')
      }
      const id = randomUUID()
      calls += 1
      if (!light) reserved += limits.maxCostPerAttempt
      await writeS3Prose(dataRoot, workId, `${dir}/${id}-reserved.json`, JSON.stringify({
        id, taskId: task.id, mode,
        provider: typeof request.provider === 'string' && request.provider ? request.provider : task.provider,
        model: typeof request.model === 'string' && request.model ? request.model : task.model,
        phase: request.system?.match(/\[S3-[A-Z-]+\]/)?.[0] ?? 'unknown',
        requestedMaxTokens: request.maxTokens,
        // A light reservation has no trustworthy money amount: keep it null
        // instead of recording an invented zero.
        reservedCost: light ? null : limits.maxCostPerAttempt,
        costKnown: !light,
        startedAt: new Date().toISOString(),
      }))
      return id
    },
    async settle(id, result) {
      await assertWriteGuard()
      const usage = result.usage
      unknown = !usage || !SETTLED_FINISH.includes(result.finish) ||
        usageFields.some(k => !Number.isFinite(usage[k]) || usage[k] < 0)
      await writeS3Prose(dataRoot, workId, `${dir}/${id}-ended.json`, JSON.stringify({
        id, taskId: task.id, mode,
        provider: typeof result.provider === 'string' && result.provider ? result.provider : task.provider,
        model: typeof result.model === 'string' && result.model ? result.model : task.model,
        usage: usage ?? null, finish: result.finish ?? null,
        error: result.error ?? null, unknown,
        reservedCost: light ? null : limits.maxCostPerAttempt,
        endedAt: new Date().toISOString(),
        actualCost: null, // no host settlement
        costKnown: false,
      }))
      if (unknown) fail('task-unknown-usage', '用量未结算，保留预留并暂停。')
    },
  }
}

/**
 * Read-only ledger scan. Strict (amount) reservations keep their old shape and
 * conservative charging. Light reservations carry null cost: they are counted
 * and checked for real usage, never treated as zero-cost money or corrupt.
 */
export async function inspectTaskHistory(root, workId) {
  const base = join(workDir(root, workId), 'continuation', 'call-attempts')
  const entries = await readdir(base, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e })
  let reserved = 0, unknown = false, anyLight = false
  const ids = []
  const tasks = []
  for (const e of entries) {
    if (!e.isDirectory() || !/^[a-z0-9][a-z0-9_-]{7,63}$/.test(e.name)) fail('task-ledger-corrupt', '任务账本目录无效。')
    ids.push(e.name)
    const dir = join(base, e.name), files = await readdir(dir)
    let taskReserved = 0, taskUnknown = false, taskCalls = 0, taskSettled = 0, taskLight = false
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
    let lastFinish = null, lastError = null
    for (const file of files.filter(x => x.endsWith('-reserved.json'))) {
      const row = JSON.parse(await readFile(join(dir, file), 'utf8'))
      if (row.taskId !== e.name) fail('task-ledger-corrupt', '预留记录无效。')
      const lightRow = row.mode === 'light' || row.mode === 'personal' || row.reservedCost === null
      if (lightRow) {
        taskLight = true; anyLight = true
        if (!Number.isSafeInteger(row.requestedMaxTokens) || row.requestedMaxTokens < 1) {
          fail('task-ledger-corrupt', '轻量预留记录无效。')
        }
      } else {
        if (!Number.isFinite(row.reservedCost) || row.reservedCost <= 0) fail('task-ledger-corrupt', '预留记录无效。')
        reserved += row.reservedCost
        taskReserved += row.reservedCost
      }
      taskCalls += 1
      const endFile = file.replace('-reserved.json', '-ended.json')
      if (!files.includes(endFile)) { unknown = true; taskUnknown = true; continue }
      const end = JSON.parse(await readFile(join(dir, endFile), 'utf8'))
      if (end.id !== row.id || end.taskId !== row.taskId) { unknown = true; taskUnknown = true }
      if (end.unknown !== false) { unknown = true; taskUnknown = true }
      else taskSettled += 1
      lastFinish = end.finish ?? null
      lastError = end.error ?? null
      if (end.usage && typeof end.usage === 'object') {
        for (const key of Object.keys(usage)) {
          if (Number.isFinite(end.usage[key])) usage[key] += end.usage[key]
        }
      }
    }
    tasks.push({
      id: e.name, calls: taskCalls, settled: taskSettled, reserved: taskReserved,
      unknown: taskUnknown, mode: taskLight ? 'light' : 'amount',
      costKnown: !taskLight, usage, lastFinish, lastError,
    })
  }
  return { reserved, unknown, ids, tasks, costKnown: !anyLight }
}
