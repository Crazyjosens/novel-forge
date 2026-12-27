/**
 * S3 wrapper around the same DSH `ctx.llm.stream` adapter used by S2.
 *
 * V2.4: a task snapshots per-stage routes (settings/default/DSH selection).
 * The primary route is used for every call; the explicitly configured backup
 * route is tried at most once after a provider-level failure (no adapter,
 * quota, rate limit). JSON/format retries stay on the same primary route and
 * never switch models. Every actual call records its own provider/model.
 */
import { NovelForgeError } from './errors.js'
import { callLlm } from './s2-llm.js'
import { parseModelJson } from './s2-prompts.js'

function emptyUsage() {
  return {
    calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0, byModel: {},
  }
}

function addRouteUsage(target, route, usage) {
  if (!route || !route.provider || !route.model) return
  const key = `${route.provider}/${route.model}`
  const bucket = target.byModel[key] ?? {
    provider: route.provider, model: route.model,
    calls: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  }
  bucket.calls += 1
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (Number.isFinite(usage?.[field])) bucket[field] += usage[field]
  }
  target.byModel[key] = bucket
}

function addUsage(target, usage) {
  target.calls += 1
  target.unknown = Boolean(target.unknown || usage?.unknown)
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (Number.isFinite(usage?.[key])) target[key] += usage[key]
  }
  if (usage?.byModel && typeof usage.byModel === 'object') {
    target.byModel ??= {}
    for (const [key, bucket] of Object.entries(usage.byModel)) {
      const into = target.byModel[key] ?? {
        ...bucket, calls: 0, inputTokens: 0, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      }
      into.calls += Number.isFinite(bucket.calls) ? bucket.calls : 0
      for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
        if (Number.isFinite(bucket[field])) into[field] += bucket[field]
      }
      target.byModel[key] = into
    }
  }
}

function sameRoute(left, right) {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model)
}

function actualRoute(route, legacy = {}) {
  const source = route ?? legacy
  if (!source || typeof source.provider !== 'string' || typeof source.model !== 'string' ||
      !source.provider || !source.model) {
    throw new NovelForgeError('llm-selection-unavailable', '没有可用的模型路由。')
  }
  return { provider: source.provider, model: source.model }
}

// Only provider-level failures may trigger the explicitly configured backup
// route. Validation, truncation and malformed-JSON errors never do.
function fallbackEligible(error) {
  const code = String(error?.code ?? '')
  if (code === 'llm-aborted' || code === 's3-paused' || code === 'task-budget-exhausted') return false
  return code === 'llm-quota' || code === 'llm-rate-limit' || code === 'llm-unavailable' || code === 'llm-error'
}

async function guardedCall(request, guard) {
  // Personal budget mode clamps every request to min(step cap, author cap)
  // before the request reaches the DSH adapter.
  if (typeof guard?.capMaxTokens === 'function') {
    request = { ...request, maxTokens: guard.capMaxTokens(request.maxTokens) }
  }
  const id = await guard?.reserve(request)
  const meta = { provider: request.provider, model: request.model }
  let call
  try { call = await callLlm(request) }
  catch (error) {
    try { await guard?.settle(id, { usage: error.llmUsage?.rawUsage, finish: error.finishKind, error: error.code, ...meta }) }
    catch (guardError) {
      guardError.llmUsage = error.llmUsage
      if (error.partialText && !guardError.partialText) guardError.partialText = error.partialText
      throw guardError
    }
    throw error
  }
  try { await guard?.settle(id, { usage: call.usage.rawUsage, finish: call.finish?.kind, ...meta }) }
  catch (error) {
    error.llmUsage = call.usage
    if (call.text && !error.partialText) error.partialText = call.text
    throw error
  }
  return call
}

export async function callS3Text({ llm, provider, model, route, fallback, system, prompt, maxTokens = 6000, signal, guard }) {
  const usage = emptyUsage()
  const primary = actualRoute(route, { provider, model })
  const routes = [primary]
  if (fallback && !sameRoute(fallback, primary)) routes.push(actualRoute(fallback))
  let lastError = null
  for (const current of routes) {
    let call
    try {
      call = await guardedCall({ llm, provider: current.provider, model: current.model, system, prompt, maxTokens, signal }, guard)
      if (!call.text || !call.text.trim()) {
        const error = new NovelForgeError('s3-empty-model-text', '模型没有返回正文。')
        error.llmUsage = call.usage
        throw error
      }
      if (call.incomplete) {
        const error = new NovelForgeError('s3-output-truncated', `模型输出未正常结束（finish=${call.finish?.kind ?? 'unknown'}），不能当作完整章节。`, {
          finishKind: call.finish?.kind ?? 'unknown',
        })
        error.partialText = call.text
        error.llmUsage = call.usage
        throw error
      }
      if (call.usage.unknown) {
        call.usage = { ...call.usage, inputTokens: null, outputTokens: null, cacheReadTokens: null,
          cacheWriteTokens: null, reasoningTokens: null }
      }
      addUsage(usage, call.usage)
      addRouteUsage(usage, current, call.usage.rawUsage ?? call.usage)
      if (usage.unknown) {
        usage.inputTokens = null; usage.outputTokens = null; usage.cacheReadTokens = null
        usage.cacheWriteTokens = null; usage.reasoningTokens = null
      }
      return { ...call, usage: { ...usage, byModel: { ...usage.byModel } }, route: { ...current } }
    } catch (error) {
      lastError = error
      error.route = { ...current }
      if (error?.llmUsage) {
        addUsage(usage, error.llmUsage)
        addRouteUsage(usage, current, error.llmUsage.rawUsage ?? error.llmUsage)
        error.llmUsage = { ...usage, byModel: { ...usage.byModel } }
      }
      if (current !== routes.at(-1) && fallbackEligible(error)) continue
      throw error
    }
  }
  throw lastError ?? new NovelForgeError('llm-unavailable', '没有模型调用成功。')
}

/**
 * Parse and validate a JSON response. `validate(raw)` may throw; a validation
 * failure receives the author-authorized number of same-route format retries.
 * Review truncation never auto-retries: the UI asks the author to continue.
 */
export async function callS3Json({
  llm, provider, model, route, fallback, system, prompt, maxTokens = 6000, attempts = 2,
  validate, signal, guard, stage,
}) {
  const usage = emptyUsage()
  const primary = actualRoute(route, { provider, model })
  const backup = fallback && !sameRoute(fallback, primary) ? actualRoute(fallback) : null
  const stageKey = stage ?? (String(system ?? '').match(/\[S3-[A-Z-]+\]/)?.[0] === '[S3-REVIEW]' ? 'review' : null)
  const retryLimit = Number.isInteger(guard?.retryLimit)
    ? (guard?.mode === 'light'
      ? guard.retryLimit
      : Math.max(0, (Number.isInteger(attempts) ? attempts : 2) - 1))
    : (guard?.autoRetry === false ? 0 : Math.max(0, (Number.isInteger(attempts) ? attempts : 2) - 1))
  const maxPrimaryAttempts = 1 + retryLimit
  let primaryAttempts = 0
  let backupAttempts = 0
  let useBackup = false
  let budget = maxTokens
  let lastError = null

  for (;;) {
    let current
    if (useBackup) {
      if (!backup || backupAttempts >= 1) break
      backupAttempts += 1
      current = backup
    } else {
      if (primaryAttempts >= maxPrimaryAttempts) break
      primaryAttempts += 1
      current = primary
    }
    let call
    try {
      call = await guardedCall({
        llm, provider: current.provider, model: current.model, system, prompt, maxTokens: budget, signal,
      }, guard)
    } catch (error) {
      if (error.llmUsage) {
        addUsage(usage, error.llmUsage)
        if (error.llmUsage.rawUsage) addRouteUsage(usage, current, error.llmUsage.rawUsage)
      }
      error.llmUsage = { ...usage, byModel: { ...usage.byModel } }
      lastError = error
      if (!useBackup && backup && fallbackEligible(error)) { useBackup = true; continue }
      if (!useBackup && primaryAttempts < maxPrimaryAttempts) continue
      throw error
    }
    addUsage(usage, call.usage)
    addRouteUsage(usage, current, call.usage.rawUsage ?? call.usage)
    try {
      if (call.incomplete) {
        const truncated = new NovelForgeError('s3-output-truncated', `模型输出未正常结束（finish=${call.finish?.kind ?? 'unknown'}），不能入账。`)
        truncated.llmUsage = { ...usage, byModel: { ...usage.byModel } }
        truncated.partialText = call.text
        truncated.finishKind = call.finish?.kind ?? 'unknown'
        throw truncated
      }
      const raw = parseModelJson(call.text)
      if (!raw || typeof raw !== 'object') {
        throw new NovelForgeError('s3-invalid-model-json', '模型回复的 JSON 不是对象。')
      }
      const parsed = validate ? await validate(raw) : raw
      return {
        parsed, text: call.text, usage: { ...usage, byModel: { ...usage.byModel } },
        finish: call.finish, attempts: primaryAttempts + backupAttempts,
        route: { ...current },
      }
    } catch (error) {
      lastError = error
      if (!lastError.partialText) lastError.partialText = call.text
      lastError.llmUsage = { ...usage, byModel: { ...usage.byModel } }
      if (useBackup) break
      // "截断审读默认不自动重发": keep the draft and let the author continue.
      if (error?.code === 's3-output-truncated' && stageKey === 'review') break
      if (primaryAttempts >= maxPrimaryAttempts) break
      if (call.usage.unknown || signal?.aborted) break
      if (call.incomplete) budget = Math.min(Math.max(budget * 2, 16000), 64000)
    }
  }
  throw lastError ?? new NovelForgeError('s3-invalid-model-json', '模型回复不是合法 JSON。')
}
