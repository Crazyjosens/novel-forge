/**
 * S3 B continuation engine state machine.
 *
 * runS3Production plans an arc, drafts chapters, runs deterministic checks and
 * model review, applies at most two targeted patch rounds, records new facts
 * with verbatim evidence, and stops at an author checkpoint. It never advances
 * beyond a waiting checkpoint. A rejection rewrites the same batch; a continue
 * opens the next batch. All model calls use the frozen DSH selection.
 */
import { randomUUID } from 'node:crypto'
import { readWorkRecord, stageWorkVersion } from './store.js'
import { dirname, resolve, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { isInside } from './paths.js'
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { withWriteGuard, assertWriteGuard } from './write-guard.js'
import { recoverTransactions, commitFiles } from './transaction.js'
import { createTaskGuard, inspectTaskHistory, validateTaskAuthorization } from './task-guard.js'
import { routeForStage, stageOfMessages } from './model-routes.js'
import { WORK_TYPES, assertExportAllowed, EXPORT_KINDS } from './publication.js'
import { getSettings } from './settings.js'
import { clipText } from './s2-schema.js'
import {
  buildS3ChapterContext, buildS3PlanningContext, contextReport, loadS3Archives,
} from './s3-context.js'
import {
  MAX_PATCH_ROUNDS, DEFAULT_ARC_LENGTH, DEFAULT_CHECKPOINT_EVERY,
  S3_SCHEMA_VERSION, applyTargetedPatches, checkDraftFormat, computeBatchRange,
  dedupeFindings, normalizeArcPlan, normalizeContinuationFacts, normalizeReviewResult,
  sha256, validateTargetedPatches,
} from './s3-schema.js'
import {
  addHistory, addUsage, createInitialS3State, nowIso, readLedger,
  readS3State, readS3Text, s3ArcRel, s3ChapterRel, writeLedger, writeS3Prose,
  writeS3State, commitS3State, activeContinuationText, splitParagraphs,
} from './s3-store.js'
import {
  ensureChapterMemoryProposal, invalidateChapterMemory, supersedeMemoryForAttempt,
} from './s3-memory.js'
import { callS3Json, callS3Text } from './s3-llm.js'
import { diagnoseCandidate } from './oh-diagnostic.js'
import {
  buildArcPlanningMessages, buildDraftMessages, buildFactUpdateMessages,
  buildPatchMessages, buildReviewMessages,
} from './s3-prompts.js'
import {
  S4_PHASE, addedCharCount, ensureS4State, finalArcChapterCount, isFinaleChapter, shouldPlanFinalArc,
} from './s4.js'
import {
  buildS40BatchCheckup, checkS40DeviationAfterChapter, directionContractPrompt, ensureS40State,
  evaluateS40Gate, readS40Contract,
} from './s40.js'

function errorRecord(error) {
  return {
    code: error?.code ?? 's3-error',
    message: error instanceof Error ? error.message : String(error),
    llmCode: error?.llmCode ?? null,
    ...(error?.finishKind ? { finishKind: error.finishKind } : {}),
    ...(error?.phase ? { phase: error.phase } : {}),
    ...(error?.failureFile ? { failureFile: error.failureFile } : {}),
  }
}

function phaseOf(messages) {
  return messages?.system?.match(/\[S3-[A-Z-]+\]/)?.[0] ?? null
}

function chapterId(number) {
  return `ch_${String(number).padStart(3, '0')}`
}

function attemptFile(chapterNumber, attemptId, name) {
  return `${s3ChapterRel(chapterId(chapterNumber))}/${attemptId}-${name}`
}

function checkPause(options) {
  if (options.signal?.aborted) {
    throw new NovelForgeError('s3-paused', 'S3 续写收到中止信号，已保留现场。')
  }
  return false
}

async function checkPauseAsync(options) {
  await assertWriteGuard()
  options.taskGuard?.check()
  checkPause(options)
  if (typeof options.pauseRequested === 'function' && await options.pauseRequested()) {
    throw new NovelForgeError('s3-paused', 'S3 续写收到手动暂停请求，已保留现场。')
  }
}

async function jsonCall(state, options, messages, validate) {
  const route = routeForStage(options.routes, stageOfMessages(messages), {
    provider: options.provider, model: options.model,
  })
  try {
    const result = await callS3Json({
      llm: options.llm,
      provider: route.primary.provider,
      model: route.primary.model,
      route: route.primary,
      fallback: route.fallback,
      stage: route.stage,
      system: messages.system,
      prompt: messages.prompt,
      maxTokens: messages.maxTokens,
      validate,
      signal: options.signal, guard: options.taskGuard,
    })
    addUsage(state.usage, result.usage)
    await checkPauseAsync(options)
    return result
  } catch (error) {
    if (error?.llmUsage) addUsage(state.usage, error.llmUsage)
    if (!error?.phase) error.phase = phaseOf(messages)
    if (typeof error?.partialText === 'string' && error.partialText.length > 0) {
      const rel = `continuation/failures/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`
      const written = await writeS3Prose(options.dataRoot, options.workId, rel, error.partialText).catch(() => null)
      if (written) error.failureFile = rel
    }
    throw error
  }
}

async function textCall(state, options, messages) {
  const route = routeForStage(options.routes, stageOfMessages(messages), {
    provider: options.provider, model: options.model,
  })
  try {
    const result = await callS3Text({
      llm: options.llm,
      provider: route.primary.provider,
      model: route.primary.model,
      route: route.primary,
      fallback: route.fallback,
      system: messages.system,
      prompt: messages.prompt,
      maxTokens: messages.maxTokens,
      signal: options.signal, guard: options.taskGuard,
    })
    addUsage(state.usage, { calls: 1, ...result.usage })
    await checkPauseAsync(options)
    return result
  } catch (error) {
    if (error?.llmUsage) addUsage(state.usage, error.llmUsage)
    if (!error?.phase) error.phase = phaseOf(messages)
    if (typeof error?.partialText === 'string' && error.partialText.length > 0) {
      const rel = `continuation/failures/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`
      const written = await writeS3Prose(options.dataRoot, options.workId, rel, error.partialText).catch(() => null)
      if (written) error.failureFile = rel
    }
    throw error
  }
}

export async function loadS3Base(dataRoot, workId) {
  const work = await readWorkRecord(dataRoot, workId)
  if (work.type !== WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH) {
    throw new NovelForgeError('s3-private-work-required', 'S3 的 B 续写引擎只处理 private_continuation_no_publish 作品。')
  }
  const archives = await loadS3Archives(dataRoot, workId)
  return { work, archives }
}

function normalizeOptions(options) {
  const checkpointEvery = Number.isInteger(options.checkpointEvery)
    ? Math.min(100, Math.max(1, options.checkpointEvery)) : null
  const arcLength = Number.isInteger(options.arcLength)
    ? Math.min(50, Math.max(1, options.arcLength)) : DEFAULT_ARC_LENGTH
  return { checkpointEvery, arcLength }
}

/**
 * Load or create S3 state. The first run binds the work to the current DSH
 * default provider/model (which must still match the S2 archive model).
 */
export async function ensureS3State(options) {
  const { dataRoot, workId, provider, model } = options
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) {
    throw new NovelForgeError('llm-selection-unavailable', '无法读取 DSH 当前默认模型；不会自行选择或切换模型。')
  }
  if (!options.llm) throw new NovelForgeError('llm-unavailable', '当前 DSH 宿主没有可用的 llm 服务，S3 不能调用模型。')
  const { work, archives } = await loadS3Base(dataRoot, workId)
  // V2.4: an S2 archive's model is a provenance record, not a continuation
  // binding. The archive content (truth fingerprint) is what must stay stable.
  const existing = await readS3State(dataRoot, workId)
  if (existing) {
    if (existing.plan?.truthFingerprint && existing.plan.truthFingerprint !== archives.truthFingerprint) {
      throw new NovelForgeError('s3-truth-changed', 'S2 档案在 S3 启动后发生变化；拒绝混用上下文。')
    }
    return { state: existing, work, archives }
  }
  if (!Number.isInteger(archives.startChapter) || archives.startChapter < 1) {
    throw new NovelForgeError('s3-breakpoint-missing', 'S2 接续简报缺少 nextWriterChapter（ch_NNN）。')
  }
  const normalized = normalizeOptions(options)
  const settings = await getSettings(dataRoot)
  const checkpointEvery = normalized.checkpointEvery ?? settings.checkEveryChapters ?? DEFAULT_CHECKPOINT_EVERY
  const state = createInitialS3State({
    workId, provider, model, startChapter: archives.startChapter,
    arcLength: normalized.arcLength, checkpointEvery,
    sourceLastChapterId: archives.lastSourceChapterId,
    sourceLastChapterNumber: archives.lastSourceChapterNumber,
    truthFingerprint: archives.truthFingerprint,
  })
  await writeS3State(dataRoot, workId, state)
  return { state, work, archives }
}

export async function preflightS3(options) {
  const loaded = await ensureS3State(options)
  return {
    ...loaded,
    waitingAuthor: loaded.state.status === 'waiting_author',
  }
}

function arcById(state, id) {
  return state.arcs.find(arc => arc.id === id) ?? null
}

function batchById(state, id) {
  return state.batches.find(batch => batch.id === id) ?? null
}

function activeArcFor(state, nextChapter) {
  const current = arcById(state, state.currentArcId)
  if (current && nextChapter >= current.startChapter && nextChapter <= current.endChapter) return current
  return state.arcs.find(arc => nextChapter >= arc.startChapter && nextChapter <= arc.endChapter) ?? null
}

async function ensureArcFor(state, dataRoot, workId, options) {
  const nextChapter = state.plan.nextChapterNumber
  let arc = activeArcFor(state, nextChapter)
  if (arc) {
    state.currentArcId = arc.id
    return arc
  }
  const startChapter = nextChapter
  const s4 = ensureS4State(state, options)
  const finale = shouldPlanFinalArc(state)
  const chapterCount = finale ? finalArcChapterCount(state) : (state.plan.arcLength ?? DEFAULT_ARC_LENGTH)
  const context = await buildS3PlanningContext({
    dataRoot, workId, state, archives: options.archives, finale,
    writingOptimization: options.writingOptimization !== false,
  })
  const messages = buildArcPlanningMessages({
    startChapter, chapterCount, contextText: context.text,
    previousArc: state.arcs.at(-1) ?? null,
    finale, addedChars: addedCharCount(state), targetMinChars: s4.targetMinChars,
    writingOptimization: options.writingOptimization !== false,
  })
  const result = await jsonCall(state, options, messages, raw => normalizeArcPlan(raw, { startChapter, chapterCount }))
  const index = state.arcs.length + 1
  arc = {
    schemaVersion: S3_SCHEMA_VERSION,
    id: `arc-${String(index).padStart(3, '0')}`,
    ...result.parsed,
    model: result.route ?? { provider: options.provider, model: options.model },
    contextReport: contextReport(context),
    createdAt: nowIso(),
  }
  if (finale) {
    arc.finale = true
    // The final arc is planned to end at its last chapter; keep the batch
    // boundary there so the author's final checkpoint covers the ending.
    arc.volumeEndChapter = arc.endChapter
    s4.finalArcId = arc.id
    s4.finalArcTitle = arc.title
    s4.finalArcChapterCount = arc.chapterCount ?? arc.chapters.length
    s4.finalArcStartedAt = nowIso()
    s4.phase = S4_PHASE.FINAL_ARC
    addHistory(state, 's4-finale-arc-planned', {
      arcId: arc.id, startChapter: arc.startChapter, endChapter: arc.endChapter,
      addedChars: addedCharCount(state), targetMinChars: s4.targetMinChars,
    })
  }
  const rel = s3ArcRel(index)
  await writeS3Prose(dataRoot, workId, rel, `${JSON.stringify(arc, null, 2)}\n`)
  state.arcs.push(arc)
  state.currentArcId = arc.id
  state.plan.arcIndex = index
  addHistory(state, 'arc-planned', {
    arcId: arc.id, startChapter: arc.startChapter, endChapter: arc.endChapter,
    volumeEndChapter: arc.volumeEndChapter, calls: result.usage.calls,
  })
  await writeS3State(dataRoot, workId, state)
  return arc
}

function beginBatchAttempt(state, batch) {
  if (batch.status === 'approved') {
    throw new NovelForgeError('s3-batch-state', `批次 ${batch.id} 已通过，不能追加attempt。`)
  }
  if (batch.status === 'rejected') {
    batch.status = 'drafting'
    batch.currentAttemptId = null
    batch.pendingSubmissionId = null
    batch.rejectionReasonUsed = true
  }
  let active = batch.attempts.find(item => item.id === batch.currentAttemptId && item.status === 'in_progress')
  if (active) return active
  const attemptId = `a${String(batch.attempts.length + 1).padStart(2, '0')}`
  active = {
    id: attemptId,
    status: 'in_progress',
    createdAt: nowIso(),
    authorRewriteReason: batch.lastRejectionReason ?? null,
  }
  batch.attempts.push(active)
  batch.currentAttemptId = attemptId
  addHistory(state, 'batch-attempt-started', { batchId: batch.id, attemptId })
  return active
}

async function ensureBatchFor(state, dataRoot, workId, options, arc) {
  const next = state.plan.nextChapterNumber
  let batch = batchById(state, state.currentBatchId)
  const covers = batch && next >= batch.startChapter && next <= batch.endChapter
  if (covers && batch.status !== 'approved') {
    if (batch.status === 'waiting_author') return batch
    if (batch.status === 'rejected') batch.status = 'drafting'
    beginBatchAttempt(state, batch)
    await writeS3State(dataRoot, workId, state)
    return batch
  }
  if (batch && covers && batch.status === 'approved') {
    throw new NovelForgeError('s3-batch-state', `批次 ${batch.id} 已通过但游标仍在批内。`)
  }
  const range = computeBatchRange(arc, next, state.plan.checkpointEvery)
  batch = {
    id: `b-${String(state.batches.length + 1).padStart(3, '0')}`,
    index: state.batches.length + 1,
    arcId: arc.id,
    ...range,
    status: 'drafting',
    attempts: [],
    submissions: [],
    currentAttemptId: null,
    pendingSubmissionId: null,
    decision: null,
    createdAt: nowIso(),
  }
  state.batches.push(batch)
  state.currentBatchId = batch.id
  state.plan.batchIndex = batch.index
  beginBatchAttempt(state, batch)
  addHistory(state, 'batch-created', {
    batchId: batch.id, arcId: arc.id, startChapter: batch.startChapter, endChapter: batch.endChapter,
  })
  await writeS3State(dataRoot, workId, state)
  return batch
}

function ensureChapterAttempt(state, batch, arc, outline) {
  let chapter = state.chapters.find(item => item.number === outline.number)
  if (!chapter) {
    chapter = {
      id: chapterId(outline.number),
      number: outline.number,
      title: outline.title,
      outline,
      activeAttemptId: null,
      attempts: [],
      createdAt: nowIso(),
    }
    state.chapters.push(chapter)
    state.chapters.sort((a, b) => a.number - b.number)
  }
  chapter.title = outline.title
  chapter.outline = outline
  let attempt = chapter.attempts.find(item => item.id === batch.currentAttemptId && item.batchId === batch.id)
  if (!attempt) {
    attempt = {
      id: batch.currentAttemptId,
      batchId: batch.id,
      batchAttemptId: batch.currentAttemptId,
      stage: 'draft',
      rewriteRound: 0,
      status: 'in_progress',
      versions: [],
      reviews: [],
      readerNotes: [],
      patchLogs: [],
      issues: [],
      factIds: [],
      authorRewriteReason: batch.attempts.find(item => item.id === batch.currentAttemptId)?.authorRewriteReason ?? null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    chapter.attempts.push(attempt)
    chapter.activeAttemptId = attempt.id
    addHistory(state, 'chapter-attempt-created', {
      chapterId: chapter.id, batchId: batch.id, attemptId: attempt.id,
      rewriteReason: attempt.authorRewriteReason ? clipText(attempt.authorRewriteReason, 80) : null,
    })
  }
  return { chapter, attempt }
}

async function produceChapter(options) {
  const { state, dataRoot, workId, arc, outline, chapter, attempt } = options
  let context = null
  const getContext = async () => {
    if (!context) {
      context = await buildS3ChapterContext({
        dataRoot, workId, state, arc, outline, archives: options.archives,
        writingOptimization: options.writingOptimization !== false,
      })
    }
    return context
  }
  for (;;) {
    await checkPauseAsync(options)
    attempt.updatedAt = nowIso()
    if (attempt.stage === 'draft') {
      const ctx = await getContext()
      // Rejected or superseded candidates are diagnostic-only, never generation context.
      const previousDraft = ''
      const messages = buildDraftMessages({
        contextText: ctx.text, outline,
        rewriteReason: attempt.authorRewriteReason, previousDraft,
        hardAnchors: ctx.hardAnchors,
        finaleChapter: isFinaleChapter(arc, outline.number),
        directionContractText: options.directionContractText ?? '',
        writingOptimization: options.writingOptimization !== false,
      })
      const result = await textCall(state, options, messages)
      const text = result.text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
      const rel = attemptFile(outline.number, attempt.id, 'draft-v1.md')
      const written = await writeS3Prose(dataRoot, workId, rel, text)
      attempt.textFile = rel
      attempt.textSha256 = written.sha256
      attempt.charCount = text.length
      attempt.draftModel = result.route ?? null
      attempt.contextReport = contextReport(ctx)
      attempt.versions.push({ round: 0, kind: 'draft', file: rel, sha256: written.sha256, charCount: text.length, createdAt: nowIso() })
      attempt.stage = 'review'
      addHistory(state, 'chapter-drafted', { chapterId: chapter.id, attemptId: attempt.id, charCount: text.length })
      await writeS3State(dataRoot, workId, state)
      continue
    }
    if (attempt.stage === 'review') {
      const text = await readS3Text(dataRoot, workId, attempt.textFile)
      const ctx = await getContext()
      const deterministic = checkDraftFormat(text)
      if (options.authorization?.diagnostics === true) {
        try {
          const report = await diagnoseCandidate(dataRoot, workId, attempt.textFile, attempt.textSha256)
          await checkPauseAsync(options)
          attempt.ohStory = report
          await writeS3State(dataRoot, workId, state)
          if (report.blocking) throw new NovelForgeError('oh-diagnostic-blocking', '本地诊断发现阻断项，需要人工核查。')
        } catch (error) {
          if (error.code !== 'oh-diagnostic-blocking') {
            attempt.ohStory = { status: 'incomplete', code: error.code ?? 'diagnostic-error' }
            await checkPauseAsync(options)
            await writeS3State(dataRoot, workId, state)
          }
          throw error
        }
      }
      if (attempt.rewriteRound >= MAX_PATCH_ROUNDS) {
        // Two review/patch rounds are the hard cap. Do not spend a third
        // model round here: keep the latest patched text, carry remaining
        // locatable findings onto the readable candidate, and let the author
        // accept/reject with those prompts visible. V2.4: remaining
        // non-blocking findings must not turn the draft into an unreadable
        // dead end.
        const carried = (attempt.issues ?? []).filter(item => item.quote && text.includes(item.quote))
        const issues = dedupeFindings([...carried, ...deterministic.issues])
        const finalRel = attemptFile(outline.number, attempt.id, 'post-patch-check.json')
        const finalDoc = {
          chapterId: chapter.id, attemptId: attempt.id, reviewNumber: attempt.rewriteRound + 1,
          createdAt: nowIso(), modelReviewSkippedAfterMaxRounds: true,
          deterministicIssues: deterministic.issues.length, carriedIssues: carried.length,
          issues, model: attempt.lastReviewModel ?? { provider: options.provider, model: options.model },
        }
        await writeS3Prose(dataRoot, workId, finalRel, `${JSON.stringify(finalDoc, null, 2)}\n`)
        attempt.issues = issues
        attempt.reviews.push({
          round: attempt.rewriteRound + 1, file: finalRel, at: nowIso(),
          issueCount: issues.length, deterministicIssueCount: deterministic.issues.length,
          modelReviewSkippedAfterMaxRounds: true,
        })
        attempt.stage = 'facts'
        addHistory(state, 'chapter-post-patch-check', {
          chapterId: chapter.id, attemptId: attempt.id,
          deterministicIssues: deterministic.issues.length,
          carriedIssues: carried.length, issueCount: issues.length,
        })
        await writeS3State(dataRoot, workId, state)
        continue
      }
      const messages = buildReviewMessages({
        contextText: ctx.text, outline, draftText: text, deterministicIssues: deterministic.issues,
        hardAnchors: ctx.hardAnchors,
        finaleChapter: isFinaleChapter(arc, outline.number),
        directionContractText: options.directionContractText ?? '',
        authorRewriteReason: attempt.authorRewriteReason ?? '',
        writingOptimization: options.writingOptimization !== false,
      })
      const result = await jsonCall(state, options, messages, raw => normalizeReviewResult(raw, text))
      const review = result.parsed
      if (options.taskGuard && review.rejected.length) throw new NovelForgeError('s3-review-evidence-invalid', '审查含无法验证的发现，暂停。')
      // A later review must not silently forget an earlier unresolved quote.
      // Only carry forward findings whose quoted passage still exists.
      const carried = (attempt.issues ?? []).filter(item => item.quote && text.includes(item.quote))
      const issues = dedupeFindings([...carried, ...deterministic.issues, ...review.findings])
      const round = attempt.rewriteRound + 1
      // Reader notes are optional side suggestions. They never join `issues`,
      // never trigger a patch, and stay bound to the exact draft they cite.
      const readerNotes = (options.writingOptimization === false || !Array.isArray(review.readerNotes)
        ? [] : review.readerNotes).slice(0, 2).map(note => ({
        ...note,
        textSha256: attempt.textSha256,
        reviewRound: round,
        chapterId: chapter.id,
        attemptId: attempt.id,
      }))
      const reviewRel = attemptFile(outline.number, attempt.id, `review-${round}.json`)
      const reviewDoc = {
        chapterId: chapter.id, attemptId: attempt.id, reviewNumber: round,
        createdAt: nowIso(), deterministicIssues: deterministic.issues.length,
        rejectedModelFindings: review.rejected.length, issues,
        readerNotes,
        model: result.route ?? { provider: options.provider, model: options.model },
      }
      await writeS3Prose(dataRoot, workId, reviewRel, `${JSON.stringify(reviewDoc, null, 2)}\n`)
      attempt.issues = issues
      attempt.readerNotes = readerNotes
      attempt.lastReviewModel = result.route ?? attempt.lastReviewModel ?? null
      attempt.reviews.push({ round, file: reviewRel, at: nowIso(), issueCount: issues.length, deterministicIssueCount: deterministic.issues.length })
      addHistory(state, 'chapter-reviewed', {
        chapterId: chapter.id, attemptId: attempt.id, round,
        issues: issues.length, deterministicIssues: deterministic.issues.length,
        readerNotes: readerNotes.length,
      })
      if (issues.length > 0 && attempt.rewriteRound < MAX_PATCH_ROUNDS) {
        attempt.stage = 'patch'
      } else {
        attempt.stage = 'facts'
      }
      await writeS3State(dataRoot, workId, state)
      continue
    }
    if (attempt.stage === 'patch') {
      const text = await readS3Text(dataRoot, workId, attempt.textFile)
      if (sha256(text) !== attempt.textSha256) throw new NovelForgeError('s3-stale-parent', '补丁底稿已变化。')
      const messages = buildPatchMessages({ draftText: text, findings: attempt.issues })
      const result = await jsonCall(state, options, messages, raw => validateTargetedPatches(raw, text))
      const current = await readS3Text(dataRoot, workId, attempt.textFile)
      if (sha256(current) !== attempt.textSha256) throw new NovelForgeError('s3-stale-parent', '补丁返回时底稿已变化。')
      const applied = applyTargetedPatches(result.parsed, text, { parentSha256: attempt.textSha256, protectedRanges: attempt.protectedRanges ?? [], round: attempt.rewriteRound })
      if (applied.text === text) {
        throw new NovelForgeError('s3-invalid-patch', '补丁没有改变正文。')
      }
      const round = attempt.rewriteRound + 1
      const rel = attemptFile(outline.number, attempt.id, `patch-v${round + 1}.md`)
      const written = await writeS3Prose(dataRoot, workId, rel, applied.text)
      attempt.versions.push({
        round, kind: 'patch', file: rel, sha256: written.sha256,
        charCount: applied.text.length, createdAt: nowIso(),
      })
      attempt.patchLogs.push({
        round, file: rel, at: nowIso(),
        model: result.route ?? null,
        patches: applied.patches.map(item => ({
          offset: item.offset, find: item.find, replace: item.replace,
          reason: item.reason, findingIds: item.findingIds,
        })),
      })
      if (Array.isArray(attempt.protectedRanges)) {
        attempt.protectedRanges = attempt.protectedRanges.map(r => {
          const delta = applied.patches.filter(p => p.end <= r.start).reduce((n,p) => n + p.replace.length - p.find.length, 0)
          return { ...r, start: r.start + delta, end: r.end + delta }
        })
      }
      attempt.textFile = rel
      attempt.textSha256 = written.sha256
      attempt.charCount = applied.text.length
      attempt.rewriteRound = round
      attempt.stage = 'review'
      addHistory(state, 'chapter-patched', {
        chapterId: chapter.id, attemptId: attempt.id, round, patches: applied.appliedCount,
      })
      await writeS3State(dataRoot, workId, state)
      continue
    }
    if (attempt.stage === 'facts') {
      const text = await readS3Text(dataRoot, workId, attempt.textFile)
      const ctx = await getContext()
      const ledger = await readLedger(dataRoot, workId)
      const messages = buildFactUpdateMessages({
        contextText: ctx.text, chapterId: chapter.id, chapterNumber: chapter.number,
        draftText: text, knownFactCount: ledger.facts.filter(fact => fact.active !== false).length,
      })
      const result = await jsonCall(state, options, messages, raw => normalizeContinuationFacts(raw, {
        text, chapterId: chapter.id, chapterNumber: chapter.number, idStart: ledger.nextFactNumber,
      }))
      const normalized = result.parsed
      if (normalized.rejected.length > 0 && normalized.facts.length === 0) {
        throw new NovelForgeError('s3-fact-evidence-invalid', '事实结果中的所有条目均无法核验，暂停而不是视作空事实通过。')
      }
      for (const fact of normalized.facts) {
        ledger.facts.push({
          ...fact,
          batchId: options.batch.id,
          batchAttemptId: options.batch.currentAttemptId,
          sourceAttemptId: attempt.id,
          sourceTextFile: attempt.textFile,
          sourceSha256: attempt.textSha256,
          ...(options.singleChapter === true ? { memoryStatus: 'pending' } : {}),
          createdAt: nowIso(),
        })
      }
      ledger.nextFactNumber = normalized.nextNumber
      await checkPauseAsync(options)
      if (sha256(await readS3Text(dataRoot, workId, attempt.textFile)) !== attempt.textSha256) {
        throw new NovelForgeError('s3-stale-parent', '提交前正文版本已变。')
      }
      attempt.factIds = normalized.facts.map(fact => fact.id)
      attempt.rejectedFactCount = normalized.rejected.length
      attempt.stage = 'complete'
      attempt.status = 'complete'
      attempt.completedAt = nowIso()
      chapter.activeAttemptId = attempt.id
      state.plan.nextChapterNumber = chapter.number + 1
      if (options.singleChapter === true) {
        // Reuse the existing fact-extraction output: no extra model call. The
        // proposal is stored as a draft and only shown after author recognition.
        ensureChapterMemoryProposal({
          state, chapter, attempt, ledger, text,
          openThreads: ctx.archives?.threads?.open ?? [],
          workId, workVersion: (await readWorkRecord(dataRoot, workId))?.currentVersion ?? null,
          status: 'draft',
        })
      }
      addHistory(state, 'chapter-completed', {
        chapterId: chapter.id, attemptId: attempt.id,
        rewriteRounds: attempt.rewriteRound, issuesRemaining: attempt.issues.length,
        newFacts: normalized.facts.length, rejectedFacts: normalized.rejected.length,
      })
      await checkPauseAsync(options)
      await commitS3State(dataRoot, workId, state, ledger, [], () => checkPauseAsync(options))
      return attempt
    }
    throw new NovelForgeError('s3-invalid-stage', `未知章节阶段：${String(attempt.stage)}`)
  }
}

function flattenIssues(batch, state) {
  const issues = []
  for (const ref of batch.submissions.at(-1)?.chapters ?? []) {
    const chapter = state.chapters.find(item => item.number === ref.number)
    const attempt = chapter?.attempts?.find(item => item.id === ref.attemptId)
    for (const finding of attempt?.issues ?? []) {
      issues.push({
        chapterNumber: ref.number, chapterTitle: ref.title, kind: finding.kind,
        severity: finding.severity, issue: finding.issue, quote: finding.quote,
        suggestion: finding.suggestion ?? '',
      })
    }
  }
  return issues
}

async function submitBatchForReview(state, dataRoot, workId, batch, options) {
  const chapters = []
  for (let number = batch.startChapter; number <= batch.endChapter; number += 1) {
    const chapter = state.chapters.find(item => item.number === number)
    // After an S4.0 partial rollback, unaffected chapters keep their earlier
    // complete attempt while only the affected tail uses the new attempt id.
    const attempt = chapter?.attempts?.find(item => item.id === chapter.activeAttemptId && item.batchId === batch.id)
    if (!chapter || !attempt || attempt.stage !== 'complete') {
      throw new NovelForgeError('s3-batch-incomplete', `第 ${number} 章尚未完成，不能提交检查点。`)
    }
    const text = await readS3Text(dataRoot, workId, attempt.textFile)
    chapters.push({
      number, title: chapter.title, chapterId: chapter.id, attemptId: attempt.id,
      textFile: attempt.textFile, sha256: attempt.textSha256, charCount: text.length,
      rewriteRounds: attempt.rewriteRound, issueCount: attempt.issues.length,
    })
  }
  const attemptRef = batch.attempts.find(item => item.id === batch.currentAttemptId)
  if (attemptRef) { attemptRef.status = 'submitted'; attemptRef.submittedAt = nowIso() }
  const submissionNumber = batch.submissions.length + 1
  const submissionId = `${batch.id}-s${String(submissionNumber).padStart(2, '0')}`
  const content = await activeContinuationText(state, dataRoot, workId, batch.endChapter)
  const saved = await stageWorkVersion(dataRoot, workId, {
    content, label: `S3 第${batch.index}批 ${batch.startChapter}–${batch.endChapter} 章候选（第${submissionNumber}次提交）`,
  })
  const submission = {
    id: submissionId, createdAt: nowIso(), workVersion: saved.version,
    attemptId: batch.currentAttemptId, chapters,
    issueCount: 0, chaptersWithIssues: 0, reviewRounds: Math.max(...chapters.map(item => item.rewriteRounds), 0),
    decision: null,
  }
  if (state.s4?.safety) {
    submission.checkup = await buildS40BatchCheckup({ state, dataRoot, workId, batch })
  }
  batch.submissions.push(submission)
  batch.pendingSubmissionId = submissionId
  batch.status = 'waiting_author'
  submission.issueCount = flattenIssues(batch, state).length
  submission.chaptersWithIssues = chapters.filter(item => item.issueCount > 0).length
  state.status = 'waiting_author'
  state.pauseReason = 'checkpoint'
  state.lastError = null
  const submissionPath = `${s3ChapterRel(batch.id)}/submission-s${String(submissionNumber).padStart(2, '0')}.json`
  submission.file = submissionPath
  addHistory(state, 'checkpoint-waiting-author', {
    batchId: batch.id, submissionId, startChapter: batch.startChapter, endChapter: batch.endChapter,
    issueCount: submission.issueCount, workVersion: saved.version,
  })
  await commitS3State(dataRoot, workId, state, null, [
    ...saved.changes,
    { rel: `works/${workId}/${submissionPath}`, content: JSON.stringify(submission, null, 2) + '\n' },
  ], () => checkPauseAsync(options))
  return submission
}

function pauseState(state, error) {
  state.status = 'paused'
  if (error?.code === 'llm-quota') state.pauseReason = 'quota'
  else if (error?.code === 'llm-rate-limit') state.pauseReason = 'rate_limit'
  else if (error?.code === 'task-unknown-usage') state.pauseReason = 'unknown_usage'
  else if (error?.code === 's3-paused' || error?.code === 'llm-aborted') state.pauseReason = 'manual'
  else state.pauseReason = 'error'
  state.lastError = error?.code === 's3-paused' ? null : errorRecord(error)
  return state
}

/**
 * Run/resume until the next author checkpoint, pause, error or explicit
 * chapterLimit (used only for the 1–2 chapter real smoke). A waiting
 * checkpoint is never bypassed; the author decision functions are required.
 */
export async function runS3Production(options) {
  const { dataRoot, workId } = options
  if (!options.authorization) {
    const testRoot = process.env.NOVEL_FORGE_ISOLATED_TEST_ROOT
    const permitted = testRoot && /^nf-r1b-replay-[a-f0-9]+$/.test(basename(testRoot)) &&
      resolve(testRoot) === dirname(resolve(tmpdir())) && isInside(testRoot, dataRoot) &&
      process.permission?.has('fs.write', resolve(testRoot)) &&
      !process.permission?.has('fs.write', dirname(resolve(testRoot)))
    if (!permitted) throw new NovelForgeError('task-authorization-required', '未授权的直接续写仅允许在受限合成测试根中执行。')
  }
  if (options.heldLock) {
    await options.heldLock.assertHeld()
    return withWriteGuard(options.heldLock, () => runLockedS3({ ...options, lock: options.heldLock }))
  }
  try {
    return await withDataLock(dataRoot, { purpose: 'S3 production', timeoutMs: 100 }, lock =>
      withWriteGuard(lock, async () => {
        const recovery = await recoverTransactions(dataRoot)
        if (recovery.quarantined.length) throw new NovelForgeError('transaction-recovery-required', '事务异常，暂停等待恢复。')
        return runLockedS3({ ...options, lock })
      }))
  } catch (error) {
    if (error?.code === 'workspace-busy') return readS3State(dataRoot, workId)
    throw error
  }
}
async function runLockedS3(options) {
  const { dataRoot, workId } = options
  const preflight = await preflightS3(options)
  let state = preflight.state
  options = { ...options, archives: preflight.archives }
  // A running checkpoint left by a dead process is never an instruction to
  // retry an unknown, potentially billed request.
  if (state.status === 'running') {
    state.status = 'paused'
    state.pauseReason = 'interrupted_unknown_usage'
    await writeS3State(dataRoot, workId, state)
    return state
  }
  if (state.pauseReason === 'interrupted_unknown_usage') return state
  if (options.authorization) {
    const task = validateTaskAuthorization(options.authorization, state, options, options.taskLimits, {
      singleChapter: options.singleChapter === true,
    })
    if (state.r1bTasks?.some(x => x.id === task.id)) return state
    state.r1bTasks ??= []
    state.r1bTasks.push(task)
    await writeS3Prose(dataRoot, workId, `continuation/call-attempts/${task.id}/task.json`, JSON.stringify(task))
    options = { ...options,
      provider: task.provider, model: task.model,
      ...(task.routes ? { routes: task.routes } : {}),
      maxChapters: task.endChapter - task.startChapter + 1,
      taskGuard: createTaskGuard(dataRoot, workId, task, options.taskLimits, options.signal) }
    await writeS3State(dataRoot, workId, state)
  }
  if (state.status === 'waiting_author') return state
  if (state.s4 && [
    S4_PHASE.ENDING_WRITTEN, S4_PHASE.FINAL_REVIEWED, S4_PHASE.ACCEPTED,
  ].includes(state.s4.phase)) {
    // The ending batch was approved. S4 final review/reporting owns the next
    // step; never plan a post-ending arc automatically.
    return state
  }
  // S4.0 safety gate. Legacy S3 unit runs do not set the state marker; the
  // real runtime (startS3Run) requires the gate explicitly. Once a safety
  // block exists it is always enforced.
  const gateRequired = options.s40Required === true || Boolean(state.s4?.safety)
  let directionContractText = ''
  if (gateRequired) {
    const safety = ensureS40State(state)
    const gate = evaluateS40Gate(state)
    if (!gate.allowed) {
      state.status = 'paused'
      state.pauseReason = gate.pauseReason
      state.lastError = null
      addHistory(state, 's40-gate-blocked', {
        gate: safety.gate, pauseReason: gate.pauseReason,
        nextChapterNumber: state.plan.nextChapterNumber,
      })
      await writeS3State(dataRoot, workId, state)
      return state
    }
    try {
      const contract = await readS40Contract(dataRoot, workId, state)
      directionContractText = directionContractPrompt(contract)
      options = { ...options, directionContractText }
    } catch (error) {
      pauseState(state, error)
      addHistory(state, 'run-paused', {
        code: state.lastError?.code ?? 'manual', pauseReason: state.pauseReason,
        nextChapterNumber: state.plan.nextChapterNumber,
      })
      await writeS3State(dataRoot, workId, state)
      return state
    }
  }
  state.status = 'running'
  state.pauseReason = null
  state.lastError = null
  state.runs = (state.runs ?? 0) + 1
  addHistory(state, 'run-started', { nextChapterNumber: state.plan.nextChapterNumber })
  await writeS3State(dataRoot, workId, state)
  const chapterLimit = Number.isInteger(options.maxChapters) && options.maxChapters > 0 ? options.maxChapters : null
  let producedThisRun = 0
  try {
    for (;;) {
      await checkPauseAsync(options)
      if (chapterLimit !== null && producedThisRun >= chapterLimit) {
        state.status = 'paused'
        state.pauseReason = 'pilot_limit'
        state.lastError = null
        addHistory(state, 'pilot-limit', {
          producedThisRun, nextChapterNumber: state.plan.nextChapterNumber,
        })
        await writeS3State(dataRoot, workId, state)
        return state
      }
      if (state.status === 'waiting_author') return state
      if (gateRequired) {
        const gateNow = evaluateS40Gate(state)
        if (!gateNow.allowed) {
          state.status = 'paused'
          state.pauseReason = gateNow.pauseReason
          state.lastError = null
          addHistory(state, 's40-gate-blocked', {
            gate: state.s4?.safety?.gate ?? null, pauseReason: gateNow.pauseReason,
            nextChapterNumber: state.plan.nextChapterNumber,
          })
          await writeS3State(dataRoot, workId, state)
          return state
        }
      }
      const arc = await ensureArcFor(state, dataRoot, workId, options)
      const nextChapter = state.plan.nextChapterNumber
      if (nextChapter > arc.endChapter) {
        state.currentArcId = null
        await writeS3State(dataRoot, workId, state)
        continue
      }
      const outline = arc.chapters.find(item => item.number === nextChapter)
      if (!outline) throw new NovelForgeError('s3-arc-gap', `续写弧缺少第 ${nextChapter} 章章纲。`)
      const batch = await ensureBatchFor(state, dataRoot, workId, options, arc)
      if (batch.status === 'waiting_author') return state
      const { chapter, attempt } = ensureChapterAttempt(state, batch, arc, outline)
      await writeS3State(dataRoot, workId, state)
      addHistory(state, 'chapter-started', {
        chapterId: chapter.id, attemptId: attempt.id, stage: attempt.stage,
      })
      await writeS3State(dataRoot, workId, state)
      await produceChapter({
        ...options, state, arc, outline, chapter, attempt, batch, dataRoot, workId,
      })
      producedThisRun += 1
      const deviation = checkS40DeviationAfterChapter(state, chapter)
      if (deviation) {
        state.status = 'paused'
        await writeS3State(dataRoot, workId, state)
        return state
      }
      if (gateRequired) {
        const gateAfter = evaluateS40Gate(state)
        if (!gateAfter.allowed) {
          state.status = 'paused'
          state.pauseReason = gateAfter.pauseReason
          state.lastError = null
          addHistory(state, 's40-gate-blocked', {
            gate: state.s4?.safety?.gate ?? null, pauseReason: gateAfter.pauseReason,
            nextChapterNumber: state.plan.nextChapterNumber,
          })
          await writeS3State(dataRoot, workId, state)
          return state
        }
      }
      // R2 single-chapter candidate: stop right after this one chapter, before
      // any batch submission. No work version is staged, the cursor still
      // points at the following chapter, and nothing continues automatically.
      if (options.singleChapter === true) {
        state.status = 'paused'
        state.pauseReason = 'single_chapter_candidate'
        state.lastError = null
        addHistory(state, 'single-chapter-candidate', {
          chapterId: chapter.id, chapterNumber: chapter.number,
          nextChapterNumber: state.plan.nextChapterNumber,
        })
        await writeS3State(dataRoot, workId, state)
        return state
      }
      if (state.plan.nextChapterNumber > batch.endChapter) {
        await submitBatchForReview(state, dataRoot, workId, batch, options)
        return state
      }
    }
  } catch (error) {
    await assertWriteGuard()
    // A transaction may have rolled back disk state. Never persist the
    // speculative in-memory cursor or facts from a failed commit.
    const persisted = await readS3State(dataRoot, workId)
    persisted.usage = state.usage
    state = persisted
    pauseState(state, error)
    addHistory(state, 'run-paused', {
      code: state.lastError?.code ?? 'manual', pauseReason: state.pauseReason,
      nextChapterNumber: state.plan.nextChapterNumber,
    })
    await writeS3State(dataRoot, workId, state)
    return state
  }
}

/**
 * Record the author's only two choices: continue, or reject with one short
 * reason. Reject rewinds the cursor to the same batch; continue opens the next
 * batch. Neither path auto-rewrites or advances beyond the next checkpoint.
 */
export async function decideS3Batch(dataRoot, workId, input = {}) {
  const decision = input.decision === 'continue' ? 'continue' : input.decision === 'reject' ? 'reject' : null
  if (!decision) throw new NovelForgeError('s3-invalid-decision', '作者决定只能是 continue 或 reject。')
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (decision === 'reject' && (reason === '' || reason.length > 500)) {
    throw new NovelForgeError('s3-reject-reason-required', '打回必须附带一句理由（1–500 字符）。')
  }
  return withDataLock(dataRoot, { purpose: 'S3 author checkpoint decision' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', 'S3 尚未开始，没有可决定的检查点。')
    if (state.status !== 'waiting_author') {
      throw new NovelForgeError('s3-no-pending-checkpoint', `当前没有待作者决定的检查点（状态：${state.status}）。`)
    }
    const batch = batchById(state, state.currentBatchId)
    const submission = batch?.submissions?.find(item => item.id === batch.pendingSubmissionId)
    if (!batch || !submission || batch.status !== 'waiting_author') {
      throw new NovelForgeError('s3-no-pending-checkpoint', '找不到待审批次或候选版本。')
    }
    const record = {
      decision, reason: decision === 'reject' ? reason : null, decidedAt: nowIso(), decidedBy: 'author',
    }
    submission.decision = record
    batch.decision = record
    batch.pendingSubmissionId = null
    const attempt = batch.attempts.find(item => item.id === batch.currentAttemptId)
    let ledgerToCommit = null, extra = []
    if (decision === 'continue') {
      batch.status = 'approved'
      if (attempt) { attempt.status = 'approved'; attempt.approvedAt = nowIso() }
      state.plan.nextChapterNumber = batch.endChapter + 1
      state.status = 'paused'
      state.pauseReason = 'author_continue'
      state.lastError = null
      addHistory(state, 'checkpoint-continued', {
        batchId: batch.id, submissionId: submission.id, nextChapterNumber: state.plan.nextChapterNumber,
      })
      const arc = arcById(state, batch.arcId)
      if (arc?.finale && state.plan.nextChapterNumber > arc.endChapter) {
        const s4 = ensureS4State(state)
        s4.phase = S4_PHASE.ENDING_WRITTEN
        s4.endingChapter = arc.endChapter
        s4.endingApprovedAt = nowIso()
        state.pauseReason = 'ending_review_pending'
        addHistory(state, 's4-ending-approved', {
          arcId: arc.id, endingChapter: arc.endChapter, batchId: batch.id,
          nextChapterNumber: state.plan.nextChapterNumber,
        })
      }
    } else {
      batch.status = 'rejected'
      batch.lastRejectionReason = reason
      if (attempt) { attempt.status = 'rejected'; attempt.rejectedAt = nowIso() }
      for (const chapter of state.chapters) {
        if (chapter.number < batch.startChapter || chapter.number > batch.endChapter) continue
        const active = chapter.attempts.find(item => item.id === chapter.activeAttemptId && item.batchId === batch.id)
        if (active) { active.status = 'rejected'; chapter.activeAttemptId = null }
      }
      state.plan.nextChapterNumber = batch.startChapter
      state.status = 'paused'
      state.pauseReason = 'author_reject'
      state.lastError = null
      const ledger = await readLedger(dataRoot, workId)
      let deactivated = 0
      for (const fact of ledger.facts) {
        if (fact.batchId === batch.id && fact.active !== false) {
          fact.active = false
          fact.deactivatedAt = nowIso()
          fact.inactiveReason = 'author-rejected-batch'
          deactivated += 1
        }
      }
      for (let number = batch.startChapter; number <= batch.endChapter; number += 1) {
        invalidateChapterMemory({ state, ledger, chapterNumber: number, status: 'revoked', reason: 'author-rejected-batch' })
      }
      ledgerToCommit = ledger
      const staged = await stageWorkVersion(dataRoot, workId, { content: await activeContinuationText(state, dataRoot, workId), label: '拒稿后活动视图' })
      extra = staged.changes
      addHistory(state, 'checkpoint-rejected', {
        batchId: batch.id, submissionId: submission.id, reason: clipText(reason, 200),
        nextChapterNumber: batch.startChapter, deactivatedFacts: deactivated,
      })
    }
    await commitS3State(dataRoot, workId, state, ledgerToCommit, extra)
    return { state, record: { ...record, batchId: batch.id, submissionId: submission.id } }
  })
}

export async function getS3Checkpoint(dataRoot, workId) {
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', 'S3 尚未开始。')
  if (state.status !== 'waiting_author') return { pending: false, workId, status: state.status }
  const batch = batchById(state, state.currentBatchId)
  const submission = batch?.submissions?.find(item => item.id === batch.pendingSubmissionId)
  if (!batch || !submission) throw new NovelForgeError('corrupt-s3-checkpoint', '待审批次缺少提交记录。')
  const chapters = []
  for (const ref of submission.chapters) {
    const content = await readS3Text(dataRoot, workId, ref.textFile)
    chapters.push({
      chapterId: ref.chapterId, number: ref.number, title: ref.title,
      content, charCount: ref.charCount, rewriteRounds: ref.rewriteRounds,
      sha256: ref.sha256, textFile: ref.textFile,
    })
  }
  const issues = flattenIssues(batch, state)
  return {
    pending: true, workId, batchId: batch.id, arcId: batch.arcId,
    startChapter: batch.startChapter, endChapter: batch.endChapter,
    submissionId: submission.id, submissionNumber: batch.submissions.length,
    workVersion: submission.workVersion, createdAt: submission.createdAt,
    chapters, issues, issueCount: issues.length, checkup: submission.checkup ?? null,
    prompt: '只请作者选择“继续”或“打回 + 一句理由”；系统负责定位和改写。',
  }
}

/**
 * Verification for S3 deliverables. It checks immutable chapter files,
 * evidence-backed ledger facts and the hard private-export guard without any
 * model call or old seal read.
 */
export async function verifyS3(dataRoot, workId, options = {}) {
  const report = {
    schemaVersion: 1, stage: 'S3', workId, checkedAt: nowIso(), ok: false, issues: [],
  }
  try {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', 'S3 尚未开始。')
    const { work } = await loadS3Base(dataRoot, workId)
    if (work.type !== WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH) report.issues.push('work type is not private')
    try {
      assertExportAllowed(work, EXPORT_KINDS.FANQIE_PACKAGE)
      report.issues.push('B public export guard did not reject')
    } catch (error) {
      if (error?.code !== 'publication-forbidden') report.issues.push(`unexpected export error: ${error?.code}`)
    }
    const ledger = await readLedger(dataRoot, workId)
    const texts = new Map()
    let chaptersChecked = 0
    for (const chapter of state.chapters) {
      const attempt = chapter.attempts.find(item => item.id === chapter.activeAttemptId)
      if (!attempt?.textFile) continue
      const text = await readS3Text(dataRoot, workId, attempt.textFile)
      if (sha256(text) !== attempt.textSha256) {
        report.issues.push(`${chapter.id} active text hash mismatch`)
      }
      if (!attempt.contextReport || attempt.contextReport.sealedDraftsIncluded !== false) {
        report.issues.push(`${chapter.id} context boundary marker missing`)
      }
      if (attempt.contextReport && attempt.contextReport.charCount > attempt.contextReport.budget) {
        report.issues.push(`${chapter.id} context exceeded budget`)
      }
      texts.set(chapter.id, text)
      chaptersChecked += 1
    }
    let factsChecked = 0
    for (const fact of ledger.facts) {
      if (fact.origin !== 'continuation') {
        report.issues.push(`ledger fact ${fact.id} has invalid origin`)
        continue
      }
      const chapter = state.chapters.find(item => item.id === fact.sourceChapter)
      const ownerAttempt = chapter?.attempts?.find(item => item.id === fact.batchAttemptId && item.batchId === fact.batchId)
      const ownerText = ownerAttempt?.textFile
        ? await readS3Text(dataRoot, workId, ownerAttempt.textFile) : texts.get(fact.sourceChapter)
      if (!ownerText || ownerText.slice(fact.quoteOffset, fact.quoteOffset + fact.quote.length) !== fact.quote) {
        report.issues.push(`ledger fact ${fact.id} evidence does not locate in its generated chapter`)
      }
      factsChecked += 1
    }
    const waiting = state.status === 'waiting_author' ? batchById(state, state.currentBatchId) : null
    if (waiting) {
      const submission = waiting.submissions.find(item => item.id === waiting.pendingSubmissionId)
      if (!submission || waiting.status !== 'waiting_author') report.issues.push('waiting batch has no pending submission')
      if (state.plan.nextChapterNumber !== waiting.endChapter + 1) report.issues.push('waiting batch cursor is not at next batch')
    }
    for (const batch of state.batches) {
      if (!Array.isArray(batch.submissions)) report.issues.push(`${batch.id} lacks submission history`)
      if (batch.status === 'approved' && state.plan.nextChapterNumber <= batch.endChapter) {
        // approved batch should have advanced even if later rewrites moved the cursor back
        if (!state.batches.some(item => item.index === batch.index + 1)) report.issues.push(`${batch.id} approved but no later cursor/batch`)
      }
    }
    report.chaptersChecked = chaptersChecked
    report.factsChecked = factsChecked
    report.activeChapters = state.chapters
      .filter(chapter => chapter.attempts.some(item => item.id === chapter.activeAttemptId && item.stage === 'complete'))
      .map(chapter => chapter.number)
    report.currentStatus = state.status
    report.pendingBatch = waiting ? {
      id: waiting.id, startChapter: waiting.startChapter, endChapter: waiting.endChapter,
      submissionId: waiting.pendingSubmissionId,
    } : null
    report.workTypePrivate = work.type === WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH
    report.ok = report.issues.length === 0
  } catch (error) {
    report.issues.push(error instanceof Error ? error.message : String(error))
    report.ok = false
  }
  if (options.writeReport !== false) {
    const rel = `${s3ChapterRel('verification')}/validation-report.json`
    await writeS3Prose(dataRoot, workId, rel, `${JSON.stringify(report, null, 2)}\n`).catch(() => undefined)
    report.reportFile = rel
  }
  return report
}

async function loadTrialCandidate(dataRoot, workId, state) {
  const completed = (state.chapters ?? [])
    .filter(chapter => chapter.attempts?.some(item => item.id === chapter.activeAttemptId && item.stage === 'complete' && item.textFile))
    .sort((a, b) => a.number - b.number)
  const chapter = completed.at(-1)
  if (!chapter) throw new NovelForgeError('s3-trial-candidate-missing', '没有可审读的单章候选。')
  const attempt = chapter.attempts.find(item => item.id === chapter.activeAttemptId)
  if (!attempt) throw new NovelForgeError('s3-trial-candidate-missing', '候选版本缺失。')
  const text = await readS3Text(dataRoot, workId, attempt.textFile)
  if (sha256(text) !== attempt.textSha256) throw new NovelForgeError('s3-stale-parent', '候选正文摘要不符，拒绝读取。')
  return { chapter, attempt, text }
}

function assertTrialEditable(state, chapterNumber) {
  const safety = state?.s4?.safety
  if (!safety || safety.gate !== 'handoff-approved') {
    throw new NovelForgeError('s40-handoff-not-approved', '当前试读章不可修改：交接单未批准或试读已决定。')
  }
  if (safety.trial?.firstApproval && safety.trial.startChapter === chapterNumber) {
    throw new NovelForgeError('s40-trial-already-decided', '首章已经认可，不再修改。')
  }
}

function trialDiff(before, after) {
  const left = Array.from(before)
  const right = Array.from(after)
  let prefix = 0
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
  let suffix = 0
  while (suffix < left.length - prefix && suffix < right.length - prefix &&
         left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1
  return {
    before, after,
    prefix: left.slice(0, prefix).join(''),
    removed: left.slice(prefix, left.length - suffix).join(''),
    added: right.slice(prefix, right.length - suffix).join(''),
    suffix: left.slice(left.length - suffix).join(''),
  }
}

/**
 * R2 trial reading: propose exactly one local find/replace patch from one
 * author sentence. The model is called once (attempts: 1) and the patch must
 * stay inside the selected paragraph. The proposal is immutable but does not
 * become the active candidate until the author accepts it.
 */
export async function proposeTrialRevision(options) {
  const { dataRoot, workId, llm, provider, model, route, fallback, taskLimits, authorization,
    expectedSha256, paragraphIndex, feedback } = options
  const cleanFeedback = typeof feedback === 'string' ? feedback.trim() : ''
  if (cleanFeedback === '' || cleanFeedback.length > 500) {
    throw new NovelForgeError('s3-trial-feedback-invalid', '请给一句 1–500 字的反馈。')
  }
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    throw new NovelForgeError('s3-trial-paragraph-invalid', '请选择要修改的段落。')
  }
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new NovelForgeError('s3-stale-parent', '缺少当前候选正文摘要。')
  }
  if (!llm) throw new NovelForgeError('llm-unavailable', '没有模型服务。')
  return withDataLock(dataRoot, { purpose: 'R2 single-chapter local revision' }, async () => {
    const recovery = await recoverTransactions(dataRoot)
    if (recovery.quarantined.length) throw new NovelForgeError('transaction-recovery-required', '事务需人工核查。')
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
    if (state.status === 'running') throw new NovelForgeError('s3-running', '正在生成，不能同时提出局部修改。')
    const candidate = await loadTrialCandidate(dataRoot, workId, state)
    const prior = await inspectTaskHistory(dataRoot, workId)
    const replay = (candidate.attempt.trialRevisions ?? []).find(item => item.taskId === authorization?.id)
    if (replay) return { replayed: true, revision: replay }
    if (prior.unknown) throw new NovelForgeError('task-unknown-usage', '既往调用存在未确认结果，不再调用模型。')
    if (prior.ids.includes(authorization?.id)) throw new NovelForgeError('task-replay', '该任务账本已存在，不重发。')
    assertTrialEditable(state, candidate.chapter.number)
    if ((candidate.attempt.trialRevisions ?? []).some(item => item.status === 'proposed')) {
      throw new NovelForgeError('s3-trial-revision-pending', '已有一处待决定的局部修改，请先认可或退回。')
    }
    if (candidate.attempt.textSha256 !== expectedSha256 || sha256(candidate.text) !== expectedSha256) {
      throw new NovelForgeError('s3-stale-parent', '原稿已变，未提出局部修改。')
    }
    const paragraphs = splitParagraphs(candidate.text, candidate.attempt.protectedRanges ?? [])
    const paragraph = paragraphs[paragraphIndex]
    if (!paragraph) throw new NovelForgeError('s3-trial-paragraph-invalid', '所选段落不存在。')
    if (paragraph.locked) throw new NovelForgeError('s3-paragraph-locked', '所选段落已锁定，不修改。')

    const adjustedLimits = taskLimits
      ? { ...taskLimits, availableCost: taskLimits.availableCost - prior.reserved }
      : null
    const task = validateTaskAuthorization(
      authorization, state, { provider, model }, adjustedLimits,
      { targetChapter: candidate.chapter.number, trialRevision: true },
    )
    const guard = createTaskGuard(dataRoot, workId, task, adjustedLimits, options.signal)
    await writeS3Prose(
      dataRoot, workId, `continuation/call-attempts/${task.id}/task.json`,
      JSON.stringify(task),
    )

    const protectedRanges = [
      ...(candidate.attempt.protectedRanges ?? []),
      { start: 0, end: paragraph.start },
      { start: paragraph.end, end: candidate.text.length },
    ].filter(range => range.end > range.start)
    const messages = buildPatchMessages({
      draftText: candidate.text,
      findings: [{
        id: 'author-local-1', kind: 'author_feedback', severity: 'important',
        quote: paragraph.text, issue: cleanFeedback, suggestion: cleanFeedback,
      }],
    })

    let seq, revision
    try {
      const result = await callS3Json({
        llm, provider, model, route, fallback,
        system: messages.system, prompt: messages.prompt, maxTokens: messages.maxTokens,
        attempts: 1, guard, signal: options.signal,
        validate: raw => {
          const checked = validateTargetedPatches(raw, candidate.text, {
            parentSha256: expectedSha256, protectedRanges,
          })
          if (checked.length !== 1) {
            throw new NovelForgeError('s3-trial-single-patch-required', '一次只接受一处局部修改。')
          }
          const patch = checked[0]
          if (patch.offset < paragraph.start || patch.end > paragraph.end) {
            throw new NovelForgeError('s3-trial-patch-outside-selection', '补丁超出所选段落，未应用。')
          }
          return checked
        },
      })
      addUsage(state.usage, result.usage)
      const applied = applyTargetedPatches(result.parsed, candidate.text, {
        parentSha256: expectedSha256, protectedRanges,
      })
      if (applied.appliedCount !== 1 || applied.text === candidate.text) {
        throw new NovelForgeError('s3-trial-single-patch-required', '没有形成一处有效的局部修改。')
      }
      const patch = applied.patches[0]
      if (patch.offset < paragraph.start || patch.end > paragraph.end) {
        throw new NovelForgeError('s3-trial-patch-outside-selection', '补丁超出所选段落，未应用。')
      }
      const current = await readS3Text(dataRoot, workId, candidate.attempt.textFile)
      if (sha256(current) !== expectedSha256) {
        throw new NovelForgeError('s3-stale-parent', '原稿已变，未保存局部修改。')
      }
      const delta = patch.replace.length - patch.find.length
      const afterParagraph = applied.text.slice(paragraph.start, paragraph.end + delta)
      seq = (candidate.attempt.trialRevisionSeq ?? 0) + 1
      const rel = attemptFile(candidate.chapter.number, candidate.attempt.id, `trial-local-v${seq}.md`)
      const written = await writeS3Prose(dataRoot, workId, rel, applied.text)
      revision = {
        id: randomUUID(), createdAt: nowIso(), status: 'proposed',
        taskId: task.id, feedback: cleanFeedback, paragraphIndex,
        parentFile: candidate.attempt.textFile, parentSha256: expectedSha256,
        file: rel, sha256: written.sha256, charCount: applied.text.length,
        patch: {
          offset: patch.offset, end: patch.end, find: patch.find, replace: patch.replace,
          reason: patch.reason || cleanFeedback,
        },
        diff: trialDiff(paragraph.text, afterParagraph),
      }
    } catch (error) {
      if (error?.llmUsage) addUsage(state.usage, error.llmUsage)
      state.status = 'paused'
      state.lastError = errorRecord(error)
      addHistory(state, 'trial-revision-failed', {
        chapterId: candidate.chapter.id, attemptId: candidate.attempt.id,
        code: error?.code ?? 'trial-revision-error',
      })
      await writeS3State(dataRoot, workId, state)
      throw error
    }
    candidate.attempt.trialRevisionSeq = seq
    candidate.attempt.trialRevisions ??= []
    candidate.attempt.trialRevisions.push(revision)
    state.status = 'paused'
    state.pauseReason = 'single_chapter_candidate'
    state.lastError = null
    addHistory(state, 'trial-revision-proposed', {
      chapterId: candidate.chapter.id, attemptId: candidate.attempt.id,
      revisionId: revision.id, paragraphIndex,
    })
    await commitS3State(dataRoot, workId, state, null, [], async () => {
      const again = await readS3Text(dataRoot, workId, candidate.attempt.textFile)
      if (sha256(again) !== expectedSha256) {
        throw new NovelForgeError('s3-stale-parent', '原稿在提交前已变化，未保存局部修改。')
      }
    })
    return { replayed: false, revision }
  })
}

export async function decideTrialRevision(options) {
  const { dataRoot, workId, revisionId, decision, expectedSha256 } = options
  if (decision !== 'accept' && decision !== 'reject') {
    throw new NovelForgeError('s3-trial-revision-decision', '局部修改决定只能是 accept 或 reject。')
  }
  if (typeof revisionId !== 'string' || revisionId === '') {
    throw new NovelForgeError('s3-trial-revision-missing', '缺少局部修改编号。')
  }
  return withDataLock(dataRoot, { purpose: 'R2 single-chapter local revision decision' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
    const candidate = await loadTrialCandidate(dataRoot, workId, state)
    assertTrialEditable(state, candidate.chapter.number)
    const revision = (candidate.attempt.trialRevisions ?? []).find(item => item.id === revisionId)
    if (!revision) throw new NovelForgeError('s3-trial-revision-missing', '找不到这处局部修改。')
    if (revision.status !== 'proposed') {
      throw new NovelForgeError('s3-trial-revision-already-decided', '这处局部修改已有决定。')
    }
    if (decision === 'reject') {
      revision.status = 'rejected'
      revision.decidedAt = nowIso()
      state.status = 'paused'
      state.pauseReason = 'single_chapter_candidate'
      addHistory(state, 'trial-revision-rejected', {
        chapterId: candidate.chapter.id, attemptId: candidate.attempt.id, revisionId,
      })
      await commitS3State(dataRoot, workId, state)
      return { revision }
    }
    if (typeof expectedSha256 !== 'string' || sha256(candidate.text) !== expectedSha256 ||
        candidate.attempt.textSha256 !== expectedSha256 || revision.parentSha256 !== candidate.attempt.textSha256) {
      throw new NovelForgeError('s3-stale-parent', '原稿已变，未采用这处修改。')
    }
    const paragraphs = splitParagraphs(candidate.text, candidate.attempt.protectedRanges ?? [])
    const paragraph = paragraphs[revision.paragraphIndex]
    if (!paragraph) throw new NovelForgeError('s3-trial-paragraph-invalid', '所选段落不存在。')
    if (paragraph.locked) {
      throw new NovelForgeError('s3-paragraph-locked', '所选段落已锁定，未采用这处修改。')
    }
    if (revision.patch.offset < paragraph.start || revision.patch.end > paragraph.end) {
      throw new NovelForgeError('s3-stale-parent', '局部修改位置与原稿段落不一致，未采用。')
    }
    const nextText = await readS3Text(dataRoot, workId, revision.file)
    if (sha256(nextText) !== revision.sha256) {
      throw new NovelForgeError('s3-stale-parent', '局部修改文件摘要不符，未采用。')
    }
    const ledger = await readLedger(dataRoot, workId)
    supersedeMemoryForAttempt({ ledger, attempt: candidate.attempt, reason: 'chapter-version-replaced' })
    const delta = revision.patch.replace.length - revision.patch.find.length
    candidate.attempt.protectedRanges = (candidate.attempt.protectedRanges ?? []).map(range => {
      if (revision.patch.end <= range.start) {
        return { ...range, start: range.start + delta, end: range.end + delta }
      }
      return range
    })
    candidate.attempt.issues = (candidate.attempt.issues ?? [])
      .filter(item => item.quote && nextText.includes(item.quote))
    candidate.attempt.versions ??= []
    candidate.attempt.versions.push({
      round: candidate.attempt.rewriteRound ?? 0, kind: 'trial-local',
      file: revision.file, sha256: revision.sha256, charCount: revision.charCount,
      createdAt: revision.createdAt, acceptedAt: nowIso(), revisionId: revision.id,
    })
    candidate.attempt.patchLogs ??= []
    candidate.attempt.patchLogs.push({
      round: candidate.attempt.rewriteRound ?? 0, kind: 'trial-local',
      file: revision.file, at: nowIso(), feedback: revision.feedback,
      patches: [{
        offset: revision.patch.offset, find: revision.patch.find,
        replace: revision.patch.replace, reason: revision.patch.reason,
        findingIds: [],
      }],
    })
    candidate.attempt.textFile = revision.file
    candidate.attempt.textSha256 = revision.sha256
    candidate.attempt.charCount = revision.charCount
    for (const fact of ledger.facts) {
      if (fact.sourceChapter !== candidate.chapter.id || fact.sourceChapterNumber !== candidate.chapter.number) continue
      if (!fact.quote || !nextText.includes(fact.quote)) {
        if (fact.active !== false) {
          fact.active = false
          fact.inactiveReason = 'trial-local-revision-quote-missing'
          fact.deactivatedAt = nowIso()
        }
        if (fact.memoryStatus !== undefined && fact.memoryStatus !== 'applied') fact.memoryStatus = 'superseded'
        continue
      }
      const offset = nextText.indexOf(fact.quote)
      fact.quoteOffset = offset
      fact.sourceAttemptId = candidate.attempt.id
      fact.sourceTextFile = revision.file
      fact.sourceSha256 = revision.sha256
      for (const evidence of fact.evidence ?? []) {
        if (evidence?.sourceType === 'generated_chapter') evidence.quoteOffset = offset
      }
    }
    if (state.s4?.safety?.trial) {
      // The revised chapter version needs a fresh proposal; the old proposal
      // and any fact whose quote vanished stay out of retrieval.
      const archives = await loadS3Archives(dataRoot, workId)
      ensureChapterMemoryProposal({
        state, chapter: candidate.chapter, attempt: candidate.attempt, ledger, text: nextText,
        openThreads: archives.threads?.open ?? [],
        workId, workVersion: (await readWorkRecord(dataRoot, workId))?.currentVersion ?? null,
        status: 'draft',
      })
    }
    revision.status = 'accepted'
    revision.decidedAt = nowIso()
    state.status = 'paused'
    state.pauseReason = 'single_chapter_candidate'
    state.lastError = null
    addHistory(state, 'trial-revision-accepted', {
      chapterId: candidate.chapter.id, attemptId: candidate.attempt.id,
      revisionId, paragraphIndex: revision.paragraphIndex,
    })
    await commitS3State(dataRoot, workId, state, ledger)
    return { revision }
  })
}

export async function setTrialParagraphLock(options) {
  const { dataRoot, workId, expectedSha256, paragraphIndex, locked } = options
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    throw new NovelForgeError('s3-trial-paragraph-invalid', '请选择要锁定的段落。')
  }
  return withDataLock(dataRoot, { purpose: 'R2 single-chapter paragraph lock' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
    const candidate = await loadTrialCandidate(dataRoot, workId, state)
    assertTrialEditable(state, candidate.chapter.number)
    if (typeof expectedSha256 !== 'string' || candidate.attempt.textSha256 !== expectedSha256 ||
        sha256(candidate.text) !== expectedSha256) {
      throw new NovelForgeError('s3-stale-parent', '原稿已变，未改变段落锁定。')
    }
    const paragraphs = splitParagraphs(candidate.text, candidate.attempt.protectedRanges ?? [])
    const paragraph = paragraphs[paragraphIndex]
    if (!paragraph) throw new NovelForgeError('s3-trial-paragraph-invalid', '所选段落不存在。')
    const ranges = (candidate.attempt.protectedRanges ?? [])
      .filter(range => !(range.start < paragraph.end && range.end > paragraph.start))
    if (locked === true) ranges.push({ start: paragraph.start, end: paragraph.end })
    ranges.sort((a, b) => a.start - b.start || a.end - b.end)
    candidate.attempt.protectedRanges = ranges
    addHistory(state, locked === true ? 'trial-paragraph-locked' : 'trial-paragraph-unlocked', {
      chapterId: candidate.chapter.id, attemptId: candidate.attempt.id,
      paragraphIndex, start: paragraph.start, end: paragraph.end,
    })
    await commitS3State(dataRoot, workId, state)
    return { paragraphIndex, locked: locked === true }
  })
}

export async function readTrialVersion(options) {
  const { dataRoot, workId, file } = options
  if (typeof file !== 'string' || file === '') {
    throw new NovelForgeError('s3-trial-version-missing', '缺少要查看的版本。')
  }
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
  const candidate = await loadTrialCandidate(dataRoot, workId, state)
  const allowed = new Set([
    candidate.attempt.textFile,
    ...(candidate.attempt.versions ?? []).map(item => item.file),
    ...(candidate.attempt.trialRevisions ?? []).flatMap(item => [item.file, item.parentFile]),
  ])
  if (!allowed.has(file)) throw new NovelForgeError('s3-trial-version-missing', '该版本不属于当前候选。')
  const content = await readS3Text(dataRoot, workId, file)
  return { file, content, sha256: sha256(content), charCount: content.length }
}

/**
 * V2.4 「手动查看/局部修改」 for a saved draft whose review is not complete.
 * Replaces exactly one paragraph with author-written text, writes a new
 * immutable version, keeps the stage at review (never pretends the review
 * passed), and makes no model call.
 */
export async function manualEditDraft(options) {
  const { dataRoot, workId, expectedSha256, paragraphIndex, text } = options
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    throw new NovelForgeError('s3-trial-paragraph-invalid', '所选段落不存在。')
  }
  if (typeof text !== 'string' || text.trim() === '' || text.length > 30000) {
    throw new NovelForgeError('s3-manual-edit-invalid', '手动修改后的段落不能为空且不能超过 30000 字。')
  }
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new NovelForgeError('s3-stale-parent', '缺少当前草稿正文摘要。')
  }
  return withDataLock(dataRoot, { purpose: 'manual local draft edit' }, async () => {
    const recovery = await recoverTransactions(dataRoot)
    if (recovery.quarantined.length) throw new NovelForgeError('transaction-recovery-required', '事务需人工核查。')
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
    if (state.status === 'running') throw new NovelForgeError('s3-running', '正在生成，不能同时手动修改。')
    const next = state.plan.nextChapterNumber
    const chapter = state.chapters.find(item => item.number === next) ?? null
    const attempt = chapter?.attempts?.find(item => item.id === chapter.activeAttemptId) ?? null
    if (!chapter || !attempt || !attempt.textFile || attempt.stage === 'complete') {
      throw new NovelForgeError('s3-manual-edit-unavailable', '当前没有可手动修改的未完成草稿。')
    }
    const before = await readS3Text(dataRoot, workId, attempt.textFile)
    if (attempt.textSha256 !== expectedSha256 || sha256(before) !== expectedSha256) {
      throw new NovelForgeError('s3-stale-parent', '草稿已变化，未保存手动修改。')
    }
    const paragraphs = splitParagraphs(before, attempt.protectedRanges ?? [])
    const paragraph = paragraphs[paragraphIndex]
    if (!paragraph) throw new NovelForgeError('s3-trial-paragraph-invalid', '所选段落不存在。')
    if (paragraph.locked) throw new NovelForgeError('s3-paragraph-locked', '所选段落已锁定，不修改。')
    const nextText = before.slice(0, paragraph.start) + text + before.slice(paragraph.end)
    if (nextText === before) throw new NovelForgeError('s3-manual-edit-invalid', '手动修改没有改变正文。')
    const seq = (attempt.manualRevisionSeq ?? 0) + 1
    const rel = attemptFile(chapter.number, attempt.id, `manual-v${seq}.md`)
    const written = await writeS3Prose(dataRoot, workId, rel, nextText)
    attempt.manualRevisionSeq = seq
    attempt.versions ??= []
    attempt.versions.push({
      round: attempt.rewriteRound ?? 0, kind: 'manual', file: rel,
      sha256: written.sha256, charCount: nextText.length, createdAt: nowIso(),
    })
    attempt.textFile = rel
    attempt.textSha256 = written.sha256
    attempt.charCount = nextText.length
    // Keep only findings whose quoted passage still exists. Reader notes stay
    // bound to the old sha and are therefore hidden by the read view.
    attempt.issues = (attempt.issues ?? []).filter(item => item.quote && nextText.includes(item.quote))
    state.status = 'paused'
    if (attempt.stage === 'review') {
      state.pauseReason = 'review_incomplete'
      state.lastError = {
        code: 's3-review-incomplete',
        message: '审读未完成；草稿已保存，可继续审读或再手动修改。',
      }
    }
    addHistory(state, 'manual-draft-edited', {
      chapterId: chapter.id, attemptId: attempt.id, paragraphIndex,
      file: rel, charCount: nextText.length,
    })
    await commitS3State(dataRoot, workId, state)
    return { file: rel, sha256: written.sha256, charCount: nextText.length, stage: attempt.stage }
  })
}

export { checkDraftFormat }
