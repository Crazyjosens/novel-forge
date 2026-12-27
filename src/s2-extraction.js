/**
 * Resumable S2 extraction orchestration.
 *
 * Flow: immutable source chapters -> planned batches -> cached DSH model
 * extraction -> final synthesis (truth/voice/threads/brief) -> validation.
 * A completed batch is persisted before the next one starts; quota exhaustion
 * therefore leaves all already-extracted results on disk.
 */
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { buildProductionContext, readProductionInput, verifyImportedBook } from './import.js'
import {
  batchCacheFile, batchRawFile, createInitialState, addHistory, addUsage, nowIso,
  readJsonIfExists, readState, truthDir, writeModelText, writeState,
} from './s2-store.js'
import { buildExtractionMessages } from './s2-prompts.js'
import { callLlmJson } from './s2-llm.js'
import { normalizeBatchResult, sha256 } from './s2-schema.js'

export const S2_DEFAULT_BATCH_SIZE = 8
export const S2_DEFAULT_MAX_TOKENS = 8000

/**
 * Read the immutable imported source through the S1 whitelist only. Sealed
 * drafts are never loaded because `buildProductionContext` never exposes them.
 */
export async function loadS2Source(dataRoot, workId, options = {}) {
  if (options.skipVerify !== true) {
    const verification = await verifyImportedBook(dataRoot, workId)
    if (!verification.ok) {
      throw new NovelForgeError('s2-import-invalid', `S1 导入校验未通过，拒绝抽取：${workId}`, {
        issues: verification.issues?.slice(0, 10) ?? [],
      })
    }
  }
  const manifest = JSON.parse((await readProductionInput(dataRoot, workId, 'source/source-manifest.json')).toString('utf8'))
  const context = await buildProductionContext(dataRoot, workId)
  const chapters = context.chapters
  if (!Array.isArray(chapters) || chapters.length === 0) {
    throw new NovelForgeError('s2-empty-source', '没有可抽取的原书章节。')
  }
  const chapterIndex = new Map(chapters.map(chapter => [chapter.chapterId, chapter]))
  const last = chapters[chapters.length - 1]
  return {
    workId,
    context,
    manifest,
    chapters,
    chapterIndex,
    source: {
      chaptersSha256: manifest.chapters.sha256,
      chapterCount: chapters.length,
      firstChapterId: chapters[0].chapterId,
      lastChapterId: last.chapterId,
      lastSourceChapterNumber: last.sourceChapterNumber,
      nextWriterChapter: manifest.breakpoint?.expectedNextChapter ?? null,
      bookTitle: manifest.book?.title ?? null,
    },
  }
}

/**
 * Reuse an existing plan, or create the first plan. A later run refuses a
 * different source snapshot or model instead of silently mixing extractions.
 */
export async function ensureS2State(dataRoot, workId, source, options = {}) {
  const existing = await readState(dataRoot, workId)
  const provider = options.provider
  const model = options.model
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) {
    throw new NovelForgeError('llm-selection-unavailable', '无法读取 DSH 当前默认模型；不会自行选择或切换模型。')
  }
  if (existing) {
    if (existing.model?.provider !== provider || existing.model?.model !== model) {
      throw new NovelForgeError('s2-model-changed', 'S2 任务已绑定原模型；当前默认模型不同，不自动换模型。', {
        planned: existing.model, current: { provider, model },
      })
    }
    if (existing.plan.chapterCount !== source.source.chapterCount ||
        existing.plan.chaptersSha256 !== source.source.chaptersSha256 ||
        existing.plan.lastChapterId !== source.source.lastChapterId) {
      throw new NovelForgeError('s2-source-changed', 'S2 任务绑定的原书快照与当前导入不一致；拒绝混用缓存。')
    }
    if (Number.isInteger(options.maxTokens) && options.maxTokens !== existing.plan.maxTokens &&
        existing.status !== 'completed' && existing.synthesis?.status !== 'completed') {
      const previous = existing.plan.maxTokens
      existing.plan.maxTokens = Math.min(32000, Math.max(512, options.maxTokens))
      addHistory(existing, 'max-tokens-adjusted', { from: previous, to: existing.plan.maxTokens })
      await writeState(dataRoot, workId, existing)
    }
    return existing
  }
  const state = createInitialState({
    workId,
    provider,
    model,
    batchSize: options.batchSize ?? S2_DEFAULT_BATCH_SIZE,
    maxTokens: options.maxTokens ?? S2_DEFAULT_MAX_TOKENS,
    chapters: source.chapters,
    source: source.source,
  })
  await writeState(dataRoot, workId, state)
  return state
}

/**
 * Resolve source + read/create the plan without starting a model call. Used by
 * the control route so a caller gets a deterministic validation error before a
 * background extraction is accepted.
 */
export async function preflightS2(options) {
  const source = await loadS2Source(options.dataRoot, options.workId, options)
  const state = await ensureS2State(options.dataRoot, options.workId, source, options)
  return { source, state }
}

function errorRecord(error) {
  return {
    code: error?.code ?? 's2-error',
    message: error instanceof Error ? error.message : String(error),
    llmCode: error?.llmCode ?? null,
    ...(error?.finishKind ? { finishKind: error.finishKind } : {}),
    ...(error?.llmUsage ? { usage: error.llmUsage } : {}),
  }
}

async function cacheIsUsable(file, state, batch, provider, model) {
  try {
    await access(file)
  } catch {
    return false
  }
  try {
    const cache = await readJsonIfExists(file)
    return Boolean(
      cache &&
      cache.workId === state.workId &&
      cache.batchId === batch.id &&
      cache.model?.provider === provider &&
      cache.model?.model === model &&
      cache.result &&
      Array.isArray(cache.result.facts),
    )
  } catch {
    return false
  }
}

async function extractOneBatch({ dataRoot, workId, batch, chapters, llm, provider, model, maxTokens, signal }) {
  const messages = buildExtractionMessages(chapters)
  let loaded
  try {
    loaded = await callLlmJson({
      llm, provider, model, system: messages.system, prompt: messages.prompt,
      maxTokens, attempts: 2, signal,
    })
  } catch (error) {
    if (typeof error?.partialText === 'string' && error.partialText.length > 0) {
      // Keep an audit/debug copy only; it is never admitted as evidence.
      await writeModelText(
        join(truthDir(dataRoot, workId), 'batches', `${batch.id}.failed.raw.txt`),
        error.partialText,
      ).catch(() => undefined)
    }
    throw error
  }
  const normalized = normalizeBatchResult(loaded.parsed, { batchChapters: chapters })
  const cache = {
    schemaVersion: 1,
    workId,
    batchId: batch.id,
    model: { provider, model },
    inputSha256: batch.inputSha256,
    createdAt: nowIso(),
    usage: loaded.usage,
    textAttempts: loaded.attempts,
    rawSha256: sha256(loaded.text),
    finish: loaded.finish,
    result: normalized.result,
    rejected: normalized.rejected,
  }
  await writeModelText(batchRawFile(dataRoot, workId, batch.id), loaded.text)
  await writeJsonAtomic(batchCacheFile(dataRoot, workId, batch.id), cache)
  return { cache, loaded, normalized }
}

/**
 * Run or resume extraction. Returns the persisted state; quota/error pauses
 * are represented in that state rather than thrown away.
 */
export async function runS2Extraction(options) {
  const { dataRoot, workId, llm, provider, model, signal, pauseRequested } = options
  const source = await loadS2Source(dataRoot, workId, options)
  let state = await ensureS2State(dataRoot, workId, source, options)
  if (state.status === 'completed') {
    const manifestFile = join(truthDir(dataRoot, workId), 'manifest.json')
    try {
      await access(manifestFile)
      return state
    } catch {
      // All batches may be complete while synthesis was interrupted; continue.
    }
  }
  state.status = 'running'
  state.pauseReason = null
  state.lastError = null
  state.runs = (state.runs || 0) + 1
  addHistory(state, 'run-started', { batches: state.batches.length })
  for (const batch of state.batches) {
    if (batch.status === 'running') batch.status = 'pending'
  }
  await writeState(dataRoot, workId, state)

  for (const batch of state.batches) {
    if (signal?.aborted) {
      state.status = 'paused'; state.pauseReason = 'manual'
      addHistory(state, 'paused', { reason: 'manual' })
      await writeState(dataRoot, workId, state)
      return state
    }
    if (typeof pauseRequested === 'function' && await pauseRequested()) {
      state.status = 'paused'; state.pauseReason = 'manual'
      addHistory(state, 'paused', { reason: 'manual', atBatch: batch.id })
      await writeState(dataRoot, workId, state)
      return state
    }
    if (batch.status === 'completed') {
      if (await cacheIsUsable(batchCacheFile(dataRoot, workId, batch.id), state, batch, provider, model)) {
        continue
      }
      batch.status = 'pending'
    }
    const chapters = batch.chapterIds.map(chapterId => source.chapterIndex.get(chapterId))
    if (chapters.some(chapter => !chapter)) {
      throw new NovelForgeError('s2-plan-corrupt', `批次 ${batch.id} 含未知章节。`)
    }
    batch.status = 'running'
    batch.attempts += 1
    batch.lastError = null
    addHistory(state, 'batch-started', { batchId: batch.id, attempt: batch.attempts })
    await writeState(dataRoot, workId, state)
    try {
      const { cache, loaded, normalized } = await extractOneBatch({
        dataRoot, workId, batch, chapters, llm, provider, model,
        maxTokens: state.plan.maxTokens, signal,
      })
      batch.status = 'completed'
      batch.completedAt = cache.createdAt
      batch.usage = cache.usage
      batch.rejectedCount = normalized.rejected.length
      batch.cacheSha256 = sha256(JSON.stringify(cache))
      batch.lastError = null
      addUsage(state.totals, loaded.usage)
      addHistory(state, 'batch-completed', {
        batchId: batch.id, rejected: normalized.rejected.length,
        facts: normalized.result.facts.length,
        inputTokens: loaded.usage.inputTokens, outputTokens: loaded.usage.outputTokens,
      })
      await writeState(dataRoot, workId, state)
    } catch (error) {
      batch.status = 'pending'
      batch.lastError = errorRecord(error)
      if (error?.llmUsage) addUsage(state.totals, error.llmUsage)
      const aborted = signal?.aborted || error?.code === 'llm-aborted'
      state.lastError = errorRecord(error)
      if (aborted) {
        state.status = 'paused'; state.pauseReason = 'manual'
      } else if (error?.code === 'llm-quota') {
        state.status = 'paused'; state.pauseReason = 'quota'
      } else if (error?.code === 'llm-rate-limit') {
        state.status = 'paused'; state.pauseReason = 'rate_limit'
      } else {
        state.status = 'paused'; state.pauseReason = 'error'
      }
      addHistory(state, 'batch-failed', {
        batchId: batch.id, code: error?.code ?? 's2-error', pauseReason: state.pauseReason,
      })
      await writeState(dataRoot, workId, state)
      return state
    }
  }

  // All batch results are on disk. Dynamic import keeps the batch runner and
  // final synthesis independently testable.
  const { finalizeS2 } = await import('./s2-finalize.js')
  return finalizeS2({
    dataRoot, workId, llm, provider, model, state, source, signal,
  })
}

export async function readS2State(dataRoot, workId) {
  return readState(dataRoot, workId)
}

export async function readBatchCache(dataRoot, workId, batchId) {
  const file = batchCacheFile(dataRoot, workId, batchId)
  const cache = await readJsonIfExists(file)
  if (!cache) throw new NovelForgeError('s2-batch-cache-missing', `批次缓存不存在：${batchId}`)
  return cache
}
