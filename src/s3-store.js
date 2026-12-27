/**
 * Durable state and immutable chapter artifacts for the S3 continuation
 * engine. All paths stay under the independent novel-forge work directory.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertWriteGuard } from './write-guard.js'
import { readCommittedFile, commitFiles } from './transaction.js'
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { resolveInside, workDir } from './paths.js'
import { sha256, S3_SCHEMA_VERSION } from './s3-schema.js'

export const S3_DIR_NAME = 'continuation'
export const S3_STATE_FILE = 'state.json'
export const S3_LEDGER_FILE = 'ledger.json'
export const S3_ARC_DIR = 'arcs'
export const S3_CHAPTER_DIR = 'chapters'
export const S3_CHECKPOINT_DIR = 'checkpoints'
export const S3_CONTEXT_DIR = 'contexts'

export function nowIso() {
  return new Date().toISOString()
}

export function continuationDir(dataRoot, workId) {
  return join(workDir(dataRoot, workId), S3_DIR_NAME)
}

export function s3StateFile(dataRoot, workId) {
  return join(continuationDir(dataRoot, workId), S3_STATE_FILE)
}

export function s3LedgerFile(dataRoot, workId) {
  return join(continuationDir(dataRoot, workId), S3_LEDGER_FILE)
}

export function s3ArcRel(arcIndex) {
  return `${S3_DIR_NAME}/${S3_ARC_DIR}/arc-${String(arcIndex).padStart(3, '0')}.json`
}

export function s3ChapterRel(chapterId) {
  return `${S3_DIR_NAME}/${S3_CHAPTER_DIR}/${chapterId}`
}

export async function readJsonIfExists(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (error instanceof SyntaxError) throw new NovelForgeError('corrupt-s3-json', `S3 文件不是合法 JSON：${file}`)
    throw error
  }
}

export async function readS3State(dataRoot, workId) {
  const state = await readCommittedFile(dataRoot, `works/${workId}/continuation/state.json`).then(raw => JSON.parse(raw)).catch(e => { if (e.code === 'ENOENT') return null; throw e })
  if (!state) return null
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.schemaVersion !== S3_SCHEMA_VERSION) {
    throw new NovelForgeError('corrupt-s3-state', 'S3 续写状态版本或形状不合法。')
  }
  if (state.workId !== workId) throw new NovelForgeError('corrupt-s3-state', 'S3 状态 workId 不一致。')
  if (!state.plan || !Array.isArray(state.arcs) || !Array.isArray(state.batches) || !Array.isArray(state.chapters)) {
    throw new NovelForgeError('corrupt-s3-state', 'S3 续写状态缺少 plan/arcs/batches/chapters。')
  }
  return state
}

export async function writeS3State(dataRoot, workId, state) {
  if (state.schemaVersion !== S3_SCHEMA_VERSION || state.workId !== workId) throw new NovelForgeError('corrupt-s3-state', '续写状态版本/作品不一致。')
  const existing = await readS3State(dataRoot, workId)
  if (existing && existing.schemaVersion !== S3_SCHEMA_VERSION) throw new NovelForgeError('corrupt-s3-state', '拒绝覆盖未知版本。')
  state.updatedAt = nowIso()
  const file = s3StateFile(dataRoot, workId)
  await mkdir(dirname(file), { recursive: true })
  await writeJsonAtomic(file, state)
  return state
}

export function zeroUsage() {
  return {
    calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0,
  }
}

export function addUsage(target, usage) {
  if (!target || !usage) return target
  if (usage.unknown) target.unknown = true
  for (const key of ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (Number.isFinite(usage[key])) target[key] = (Number.isFinite(target[key]) ? target[key] : 0) + usage[key]
  }
  if (usage.byModel && typeof usage.byModel === 'object') {
    target.byModel ??= {}
    for (const [key, bucket] of Object.entries(usage.byModel)) {
      const into = target.byModel[key] ?? {
        provider: bucket.provider, model: bucket.model,
        calls: 0, inputTokens: 0, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      }
      into.calls = (Number.isFinite(into.calls) ? into.calls : 0) + (Number.isFinite(bucket.calls) ? bucket.calls : 0)
      for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
        if (Number.isFinite(bucket[field])) into[field] = (Number.isFinite(into[field]) ? into[field] : 0) + bucket[field]
      }
      target.byModel[key] = into
    }
  }
  return target
}

export function addHistory(state, type, detail = {}) {
  if (!Array.isArray(state.history)) state.history = []
  state.history.push({ at: nowIso(), type, ...detail })
  if (state.history.length > 300) state.history.splice(0, state.history.length - 300)
}

export function createInitialS3State(options = {}) {
  const now = nowIso()
  return {
    schemaVersion: S3_SCHEMA_VERSION,
    workId: options.workId,
    workType: 'private_continuation_no_publish',
    status: 'idle',
    pauseReason: null,
    lastError: null,
    model: {
      provider: options.provider,
      model: options.model,
      selection: 'DSH current default selection, read only (never auto-switched)',
    },
    plan: {
      nextChapterNumber: options.startChapter,
      arcLength: options.arcLength,
      checkpointEvery: options.checkpointEvery,
      arcIndex: 0,
      batchIndex: 0,
      sourceLastChapterId: options.sourceLastChapterId ?? null,
      sourceLastChapterNumber: options.sourceLastChapterNumber ?? null,
      truthFingerprint: options.truthFingerprint,
    },
    arcs: [],
    batches: [],
    chapters: [],
    currentArcId: null,
    currentBatchId: null,
    usage: zeroUsage(),
    runs: 0,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, type: 'created', nextChapterNumber: options.startChapter }],
  }
}

export async function readLedger(dataRoot, workId) {
  const ledger = await readCommittedFile(dataRoot, `works/${workId}/continuation/ledger.json`).then(raw => JSON.parse(raw)).catch(e => { if (e.code === 'ENOENT') return null; throw e })
  if (ledger && (ledger.workId !== workId || ledger.schemaVersion !== S3_SCHEMA_VERSION || !Array.isArray(ledger.facts))) throw new NovelForgeError('corrupt-s3-ledger', '事实账本来源/版本不一致。')
  return ledger ?? {
    schemaVersion: S3_SCHEMA_VERSION,
    workId,
    nextFactNumber: 1,
    facts: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
}

export async function writeLedger(dataRoot, workId, ledger) {
  ledger.workId = workId
  ledger.updatedAt = nowIso()
  const file = s3LedgerFile(dataRoot, workId)
  await mkdir(dirname(file), { recursive: true })
  await writeJsonAtomic(file, ledger)
  return ledger
}

/**
 * Create an immutable chapter artifact. Existing files with the same name are
 * never overwritten: a retry must advance the attempt or revision id.
 */
export async function writeS3Artifact(dataRoot, workId, relativeFile, content) {
  if (typeof relativeFile !== 'string' || relativeFile === '') {
    throw new NovelForgeError('invalid-s3-artifact', 'S3 产物路径不能为空。')
  }
  const root = workDir(dataRoot, workId)
  const file = resolveInside(root, relativeFile)
  const data = typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n'
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(file, data, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new NovelForgeError('s3-artifact-exists', `S3 不可变产物已存在：${relativeFile}`)
    }
    throw error
  }
  return { rel: relativeFile.replaceAll('\\', '/'), sha256: sha256(data), bytes: Buffer.byteLength(data, 'utf8') }
}

export async function readS3Text(dataRoot, workId, relativeFile) {
  if (String(relativeFile).replaceAll('\\', '/').split('/').includes('sealed-drafts')) throw new NovelForgeError('sealed-draft-forbidden', '封存稿不属于 S3 生产域。')
  const file = resolveInside(workDir(dataRoot, workId), relativeFile)
  return readFile(file, 'utf8')
}

/**
 * Write a new named chapter revision. Callers allocate a fresh revision id
 * before committing it to state; old revision ids are never reused.
 */
export async function writeS3Prose(dataRoot, workId, relativeFile, text) {
  const file = resolveInside(workDir(dataRoot, workId), relativeFile)
  await mkdir(dirname(file), { recursive: true })
  await assertWriteGuard()
  if (/\/(?:a\d+-)(?:draft-v|patch-v|trial-local-v)\d+\.md$/.test(relativeFile)) {
    try { await readFile(file); throw new NovelForgeError('s3-artifact-exists', `不可覆盖正文版本：${relativeFile}`) }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
  await writeFileAtomic(file, text, { encoding: 'utf8' })
  return { rel: relativeFile.replaceAll('\\', '/'), sha256: sha256(text), bytes: Buffer.byteLength(text, 'utf8') }
}

export async function writeS3JsonArtifact(dataRoot, workId, relativeFile, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  const written = await writeS3Artifact(dataRoot, workId, relativeFile, text)
  return { ...written, value }
}

export function summarizeS3State(state) {
  if (!state) return null
  const currentArc = state.arcs.find(arc => arc.id === state.currentArcId) ?? null
  const currentBatch = state.batches.find(batch => batch.id === state.currentBatchId) ?? null
  const pending = currentBatch?.submissions?.find(item => item.id === currentBatch.pendingSubmissionId) ?? null
  const activeChapters = state.chapters
    .filter(chapter => chapter.attempts?.some(item => item.id === chapter.activeAttemptId && item.stage === 'complete'))
    .map(chapter => chapter.number)
    .sort((a, b) => a - b)
  return {
    workId: state.workId,
    status: state.status,
    pauseReason: state.pauseReason,
    lastError: state.lastError,
    model: state.model,
    plan: state.plan,
    currentArc: currentArc ? {
      id: currentArc.id, title: currentArc.title, startChapter: currentArc.startChapter,
      endChapter: currentArc.endChapter, volumeEndChapter: currentArc.volumeEndChapter,
      chapterCount: currentArc.chapters.length,
    } : null,
    currentBatch: currentBatch ? {
      id: currentBatch.id, startChapter: currentBatch.startChapter, endChapter: currentBatch.endChapter,
      status: currentBatch.status, attemptCount: currentBatch.attempts.length,
      submissionCount: currentBatch.submissions.length,
      pendingSubmissionId: currentBatch.pendingSubmissionId ?? null,
      decision: currentBatch.decision ?? null,
    } : null,
    pendingReview: pending ? {
      submissionId: pending.id,
      workVersion: pending.workVersion ?? null,
      issueCount: pending.issueCount ?? 0,
      createdAt: pending.createdAt,
    } : null,
    chapterCount: activeChapters.length,
    activeChapterNumbers: activeChapters,
    ledgerFactCount: null,
    usage: state.usage,
    runs: state.runs,
    updatedAt: state.updatedAt,
  }
}

export async function commitS3State(dataRoot, workId, state, ledger = null, extra = [], assertBeforeCommit = undefined) {
  await assertWriteGuard()
  const base = `works/${workId}/continuation`
  state.updatedAt = nowIso()
  const changes = [...extra]
  if (ledger) {
    ledger.updatedAt = nowIso()
    changes.push({ rel: `${base}/ledger.json`, content: JSON.stringify(ledger, null, 2) + '\n' })
  }
  changes.push({ rel: `${base}/state.json`, content: JSON.stringify(state, null, 2) + '\n' })
  await commitFiles(dataRoot, changes, { assertBeforeCommit })
}
export async function activeContinuationText(state, dataRoot, workId, upToChapter = Number.MAX_SAFE_INTEGER) {
  const parts = []
  for (const chapter of [...state.chapters].sort((a,b) => a.number - b.number)) {
    if (chapter.number > upToChapter) continue
    const a = chapter.attempts.find(x => x.id === chapter.activeAttemptId)
    if (!a?.textFile || a.status !== 'complete' || a.stage !== 'complete') continue
    const text = await readS3Text(dataRoot, workId, a.textFile)
    if (sha256(text) !== a.textSha256) throw new NovelForgeError('s3-stale-parent', '活动正文摘要不符。')
    parts.push(`第${chapter.number}章 ${chapter.title}\n\n${text.trim()}`)
  }
  return parts.join('\n\n') + '\n'
}

/**
 * Split a candidate into author-selectable paragraphs while keeping exact
 * source offsets. Non-empty lines are paragraphs (blank lines are skipped), so
 * both blank-line and single-newline drafts stay selectable. Any overlap with
 * an existing protected range marks it locked.
 */
export function splitParagraphs(text, protectedRanges = []) {
  const source = String(text ?? '')
  const ranges = Array.isArray(protectedRanges) ? protectedRanges : []
  const paragraphs = []
  const push = (start, end) => {
    if (end <= start) return
    const locked = ranges.some(range => range.start < end && range.end > start)
    paragraphs.push({
      index: paragraphs.length,
      start, end,
      text: source.slice(start, end),
      locked,
    })
  }
  const separator = /\r?\n/g
  let start = 0
  for (const match of source.matchAll(separator)) {
    if (source.slice(start, match.index).trim() !== '') push(start, match.index)
    start = match.index + match[0].length
  }
  if (source.slice(start).trim() !== '') push(start, source.length)
  return paragraphs
}
