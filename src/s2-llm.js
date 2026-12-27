/**
 * Thin DSH `ctx.llm.stream` adapter for S2. It only forwards the current
 * provider/model selection it is given; it never selects, changes, or retries
 * onto a different model.
 */
import { NovelForgeError } from './errors.js'
import { parseModelJson } from './s2-prompts.js'

function numericUsage(usage, calls = 1) {
  return {
    calls,
    inputTokens: Number.isFinite(usage?.inputTokens) ? usage.inputTokens : 0,
    outputTokens: Number.isFinite(usage?.outputTokens) ? usage.outputTokens : 0,
    cacheReadTokens: Number.isFinite(usage?.cacheReadTokens) ? usage.cacheReadTokens : 0,
    cacheWriteTokens: Number.isFinite(usage?.cacheWriteTokens) ? usage.cacheWriteTokens : 0,
    reasoningTokens: Number.isFinite(usage?.reasoningTokens) ? usage.reasoningTokens : 0,
  }
}

function normalizeLlmError(error) {
  const failure = error?.failure && typeof error.failure === 'object' ? error.failure : error
  const rawCode = String(failure?.code ?? error?.code ?? 'LLM_ERROR')
  const upper = rawCode.toUpperCase()
  let code = 'llm-error'
  if (upper.includes('QUOTA')) code = 'llm-quota'
  else if (upper.includes('RATE_LIMIT') || upper.includes('RATE-LIMIT')) code = 'llm-rate-limit'
  else if (upper.includes('ABORT')) code = 'llm-aborted'
  const retryAfter = Number.isFinite(failure?.providerRetryAfterMs)
    ? failure.providerRetryAfterMs
    : (Number.isFinite(error?.providerRetryAfterMs) ? error.providerRetryAfterMs : undefined)
  const wrapped = new NovelForgeError(code, String(failure?.message ?? error?.message ?? error ?? 'LLM call failed'), {
    llmCode: rawCode,
    ...(Number.isFinite(failure?.status) ? { status: failure.status } : {}),
    ...(retryAfter !== undefined ? { providerRetryAfterMs: retryAfter } : {}),
  })
  wrapped.llmCode = rawCode
  if (retryAfter !== undefined) wrapped.providerRetryAfterMs = retryAfter
  return wrapped
}

/**
 * One streamed DSH model call. The provider error/dead-letter chunk becomes a
 * typed NovelForgeError; no other provider is tried.
 */
export async function callLlm({ llm, provider, model, system, prompt, maxTokens, signal }) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new NovelForgeError('llm-unavailable', '当前 DSH 宿主没有可用的 llm 服务，S2 不能调用模型。')
  }
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) {
    throw new NovelForgeError('llm-selection-unavailable', '无法读取 DSH 当前默认模型；不会自行选择或切换模型。')
  }
  const options = {
    provider,
    model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
  }
  if (signal) options.signal = signal
  let text = ''
  let usage = null
  let finish = null
  const observedUsage = () => ({ ...numericUsage(usage), unknown: !usage || !Number.isFinite(usage.inputTokens) || !Number.isFinite(usage.outputTokens),
    rawUsage: usage ?? null })
  const failure = error => {
    error.llmUsage = observedUsage()
    error.finishKind = finish?.kind ?? 'unknown'
    // Keep text already received on cancel/error/truncation so the caller can
    // preserve it as a recoverable incomplete draft instead of losing it.
    if (text.length > 0) error.partialText = text
    return error
  }
  try {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' })
    const stream = llm.stream(options)
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta') text += chunk.text ?? ''
      else if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    throw failure(normalizeLlmError(error))
  }
  if (signal?.aborted || finish?.kind === 'aborted') {
    throw failure(normalizeLlmError({ code: 'ABORTED', message: '模型调用已取消。' }))
  }
  if (finish?.kind === 'error') {
    throw failure(normalizeLlmError(finish.failure ?? finish))
  }
  if (!finish) {
    throw failure(new NovelForgeError('llm-incomplete-stream', 'DSH 流缺少结束信号。'))
  }
  if (finish.kind !== 'stop') {
    // tool-calls/max-tokens cannot be trusted as a complete extraction JSON.
    return { text, usage: observedUsage(), finish, incomplete: true }
  }
  return { text, usage: observedUsage(), finish, incomplete: false }
}

/**
 * Call the same route until the reply parses as a JSON object. Invalid JSON is
 * a format retry only; quota/rate-limit failures propagate immediately.
 */
export async function callLlmJson({
  llm, provider, model, system, prompt, maxTokens = 8000, attempts = 2, signal,
}) {
  let lastError = null
  const usageTotal = numericUsage(null, 0)
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const retryNote = attempt === 1
      ? ''
      : '\n\n上一次回复没有形成合法 JSON。请严格只输出合法 JSON 对象，不要 Markdown 代码块，不要解释。'
    const call = await callLlm({
      llm, provider, model, system, prompt: `${prompt}${retryNote}`, maxTokens, signal,
    })
    usageTotal.calls += 1
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      usageTotal[key] += call.usage[key]
    }
    try {
      const parsed = parseModelJson(call.text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new NovelForgeError('s2-invalid-model-json', '模型回复的 JSON 不是对象。')
      }
      if (call.incomplete) {
        const truncated = new NovelForgeError('s2-output-truncated', `模型输出未正常结束（finish=${call.finish?.kind ?? 'unknown'}），不能入账。`)
        truncated.partialText = call.text
        truncated.llmUsage = usageTotal
        truncated.finishKind = call.finish?.kind ?? 'unknown'
        throw truncated
      }
      return {
        parsed, text: call.text, usage: usageTotal, finish: call.finish, attempts: attempt,
      }
    } catch (error) {
      lastError = error
      if (call.incomplete) {
        if (lastError.code !== 's2-output-truncated') {
          lastError = new NovelForgeError('s2-output-truncated', `模型输出未正常结束（finish=${call.finish?.kind ?? 'unknown'}），不能入账。`)
        }
        lastError.partialText = call.text
        lastError.llmUsage = usageTotal
        lastError.finishKind = call.finish?.kind ?? 'unknown'
      } else if (!lastError.partialText) {
        lastError.partialText = call.text
      }
      if (attempt >= attempts) break
    }
  }
  throw lastError ?? new NovelForgeError('s2-invalid-model-json', '模型回复不是合法 JSON。')
}
