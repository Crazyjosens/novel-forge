/**
 * Durable S2 work state and per-batch cache under `<work>/truth/`.
 * The state is intentionally a plain JSON file so an interrupted extraction can
 * be resumed by another process without replaying completed model calls.
 */
import { readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { assertSafeId, workDir } from './paths.js'
import { S2_SCHEMA_VERSION, sha256 } from './s2-schema.js'

export const TRUTH_DIR_NAME = 'truth'
export const STATE_FILE = 'extraction-state.json'
export const VALIDATION_FILE = 'validation-report.json'
export const MANIFEST_FILE = 'manifest.json'
export const BATCHES_DIR = 'batches'
export const SYNTHESIS_DIR = 'synthesis'
export const HISTORY_LIMIT = 200

export function nowIso() {
  return new Date().toISOString()
}

export function truthDir(dataRoot, workId) {
  assertSafeId(workId, 'workId')
  return join(workDir(dataRoot, workId), TRUTH_DIR_NAME)
}

export function stateFile(dataRoot, workId) {
  return join(truthDir(dataRoot, workId), STATE_FILE)
}

export function batchCacheFile(dataRoot, workId, batchId) {
  assertSafeId(batchId, 'batchId')
  return join(truthDir(dataRoot, workId), BATCHES_DIR, `${batchId}.json`)
}

export function batchRawFile(dataRoot, workId, batchId) {
  assertSafeId(batchId, 'batchId')
  return join(truthDir(dataRoot, workId), BATCHES_DIR, `${batchId}.raw.txt`)
}

export function synthesisFile(dataRoot, workId, step) {
  assertSafeId(step, 'synthesisStep')
  return join(truthDir(dataRoot, workId), SYNTHESIS_DIR, `${step}.json`)
}

export function synthesisRawFile(dataRoot, workId, step) {
  assertSafeId(step, 'synthesisStep')
  return join(truthDir(dataRoot, workId), SYNTHESIS_DIR, `${step}.raw.txt`)
}

export async function readJsonIfExists(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (error instanceof SyntaxError) throw new NovelForgeError('corrupt-s2-json', `S2 JSON 无法解析：${file}`)
    throw error
  }
}

export async function readState(dataRoot, workId) {
  const state = await readJsonIfExists(stateFile(dataRoot, workId))
  if (state === null) return null
  if (!state || typeof state !== 'object' || state.schemaVersion !== S2_SCHEMA_VERSION ||
      state.workId !== workId || !Array.isArray(state.batches) || !state.plan) {
    throw new NovelForgeError('corrupt-s2-state', 'S2 抽取状态文件损坏或版本不受支持。')
  }
  return state
}

export async function writeState(dataRoot, workId, state) {
  state.schemaVersion = S2_SCHEMA_VERSION
  state.workId = workId
  state.updatedAt = nowIso()
  await writeJsonAtomic(stateFile(dataRoot, workId), state)
  return state
}

export function addHistory(state, type, detail = {}) {
  if (!Array.isArray(state.history)) state.history = []
  state.history.push({ at: nowIso(), type, ...detail })
  if (state.history.length > HISTORY_LIMIT) {
    state.history.splice(0, state.history.length - HISTORY_LIMIT)
  }
}

export function zeroUsage() {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
}

export function addUsage(target, usage) {
  if (!usage || typeof usage !== 'object') return target
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (Number.isFinite(usage[key])) target[key] = (target[key] || 0) + usage[key]
  }
  target.calls = (target.calls || 0) + (Number.isFinite(usage.calls) ? usage.calls : 1)
  return target
}

export function createInitialState(options) {
  const chapters = options.chapters
  const batchSize = clampInt(options.batchSize, 8, 1, 16)
  const maxTokens = clampInt(options.maxTokens, 8000, 512, 32000)
  const batches = []
  for (let start = 0, index = 1; start < chapters.length; start += batchSize, index += 1) {
    const slice = chapters.slice(start, start + batchSize)
    const inputSha256 = sha256(slice.map(chapter => `${chapter.chapterId}\n${chapter.sha256}\n${chapter.raw}`).join('\n'))
    batches.push({
      id: `batch-${String(index).padStart(4, '0')}`,
      index,
      chapterIds: slice.map(chapter => chapter.chapterId),
      firstSequence: slice[0].sequence,
      lastSequence: slice[slice.length - 1].sequence,
      inputSha256,
      status: 'pending',
      attempts: 0,
      usage: zeroUsage(),
      lastError: null,
      completedAt: null,
      cacheSha256: null,
      rejectedCount: 0,
    })
  }
  const now = nowIso()
  return {
    schemaVersion: S2_SCHEMA_VERSION,
    workId: options.workId,
    status: 'idle',
    pauseReason: null,
    lastError: null,
    model: {
      provider: options.provider,
      model: options.model,
      selection: 'DSH current default selection, read only (never auto-switched)',
    },
    plan: {
      batchSize,
      maxTokens,
      chapterCount: chapters.length,
      batchCount: batches.length,
      chaptersSha256: options.source?.chaptersSha256 ?? null,
      firstChapterId: chapters[0]?.chapterId ?? null,
      lastChapterId: chapters[chapters.length - 1]?.chapterId ?? null,
      lastSourceChapterNumber: chapters[chapters.length - 1]?.sourceChapterNumber ?? null,
      nextWriterChapter: options.source?.nextWriterChapter ?? null,
      bookTitle: options.source?.bookTitle ?? null,
    },
    batches,
    totals: zeroUsage(),
    synthesis: {
      status: 'pending',
      steps: {},
    },
    runs: 0,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, type: 'planned', batchCount: batches.length, chapterCount: chapters.length }],
  }
}

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isInteger(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export async function clearBatchCache(dataRoot, workId) {
  const dir = join(truthDir(dataRoot, workId), BATCHES_DIR)
  await rm(dir, { recursive: true, force: true })
}

export async function listBatchCache(dataRoot, workId) {
  try {
    return (await readdir(join(truthDir(dataRoot, workId), BATCHES_DIR)))
      .filter(name => /^batch-\d+\.json$/.test(name))
      .sort()
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

export async function writeModelText(file, text) {
  await writeFileAtomic(file, text, { encoding: 'utf8' })
  return sha256(text)
}

export function summarizeState(state) {
  if (!state) return null
  const completed = state.batches.filter(batch => batch.status === 'completed')
  const completedChapterIds = completed.flatMap(batch => batch.chapterIds)
  return {
    schemaVersion: state.schemaVersion,
    workId: state.workId,
    status: state.status,
    pauseReason: state.pauseReason,
    lastError: state.lastError,
    model: state.model,
    plan: state.plan,
    batches: {
      total: state.batches.length,
      completed: completed.length,
      failed: state.batches.filter(batch => batch.status === 'failed').length,
      pending: state.batches.filter(batch => batch.status === 'pending').length,
      lastCompleted: completed.at(-1)?.id ?? null,
      nextPending: state.batches.find(batch => batch.status !== 'completed')?.id ?? null,
    },
    coverage: {
      chaptersCompleted: new Set(completedChapterIds).size,
      chaptersPlanned: state.plan.chapterCount,
    },
    totals: state.totals,
    synthesis: {
      status: state.synthesis?.status ?? 'pending',
      steps: Object.fromEntries(Object.entries(state.synthesis?.steps ?? {}).map(([name, step]) => [name, {
        status: step.status, attempts: step.attempts ?? 0, completedAt: step.completedAt ?? null, usage: step.usage ?? null,
      }])),
    },
    runs: state.runs,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  }
}
