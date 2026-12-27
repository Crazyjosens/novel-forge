/**
 * Chapter memory continuity for the R2 single-chapter flow.
 *
 * A chapter's existing fact-extraction output is turned into a deterministic
 * author proposal (summary, knowledge changes, relationship changes and thread
 * add/remove suggestions). No model call is made here. Facts stay pending and
 * out of retrieval until the author explicitly applies the proposal. A revoked,
 * rejected or superseded proposal keeps its facts inactive, so later context
 * assembly cannot reuse stale memories. Everything is stored in the existing
 * S3 state/ledger and committed with the existing transaction.
 */
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { clipText, sha256 } from './s2-schema.js'
import {
  addHistory, commitS3State, nowIso, readLedger, readS3State, readS3Text,
} from './s3-store.js'

export const CHAPTER_MEMORY_SCHEMA_VERSION = 1

const TERMINAL = new Set(['superseded', 'revoked'])

function bigrams(value) {
  const out = new Set()
  for (const run of String(value ?? '').match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let index = 0; index < run.length - 1; index += 1) out.add(run.slice(index, index + 2))
  }
  for (const word of String(value ?? '').toLowerCase().match(/[a-z0-9]{2,}/g) ?? []) out.add(word)
  return out
}

function overlapScore(left, right) {
  let score = 0
  for (const token of left) if (right.has(token)) score += 1
  return score
}

function statementOf(fact) {
  return [fact.subject, fact.predicate, fact.object].filter(Boolean).join(' ')
}

function factOwner(fact) {
  return fact.sourceAttemptId ?? fact.batchAttemptId ?? null
}

function threadMatchScore(thread, fact) {
  const haystack = bigrams([fact.subject, fact.predicate, fact.object, fact.quote].filter(Boolean).join(' '))
  const titleScore = overlapScore(bigrams(thread?.title), haystack)
  const descriptionScore = overlapScore(bigrams(thread?.description), haystack)
  // A title overlap is a strong signal. Description-only matches need at least
  // three shared bigrams so a shared character name alone cannot match every
  // thread that happens to mention the same cast.
  return titleScore > 0 || descriptionScore >= 3 ? titleScore * 2 + descriptionScore : 0
}

function normalizeStatus(status) {
  return ['draft', 'proposed', 'applied', 'skipped', 'revoked', 'superseded'].includes(status) ? status : 'draft'
}

/**
 * Pure proposal builder. It only uses facts already extracted for this chapter
 * and the open threads already present in the S2 archives.
 */
export function buildChapterMemoryProposal(options = {}) {
  const {
    workId, chapter, attempt, text, facts = [], openThreads = [],
    status = 'draft', workVersion = null, now = nowIso(),
  } = options
  const sourceSha = attempt.textSha256 ?? sha256(String(text ?? ''))
  const sourceChapterId = chapter.id
  const sourceChapterNumber = chapter.number
  const chapterFacts = (Array.isArray(facts) ? facts : []).filter(fact => {
    if (!fact || fact.origin !== 'continuation') return false
    if (fact.sourceChapter !== sourceChapterId || fact.sourceChapterNumber !== sourceChapterNumber) return false
    if (fact.active === false) return false
    if (typeof fact.quote !== 'string' || fact.quote === '' || !String(text ?? '').includes(fact.quote)) return false
    const owner = factOwner(fact)
    return owner === null || owner === attempt.id
  })
  const outline = chapter.outline ?? {}
  const title = chapter.title ?? outline.title ?? ''
  const summaryParts = [`第${sourceChapterNumber}章《${title}》`]
  if (outline.goal) summaryParts.push(`目标：${outline.goal}`)
  if (outline.turn) summaryParts.push(`转折：${outline.turn}`)
  if (outline.endingBeat) summaryParts.push(`末拍：${outline.endingBeat}`)
  summaryParts.push(chapterFacts.length > 0 ? `可入账事实 ${chapterFacts.length} 条` : '本章无新增可入账事实')
  if (chapterFacts.length > 0) {
    summaryParts.push(`本章事实：${chapterFacts.slice(0, 6).map(statementOf).join('；')}`)
  }
  const summary = clipText(summaryParts.join('；'), 600)

  const pickFact = fact => ({
    factId: fact.id,
    category: fact.category,
    subject: fact.subject,
    predicate: fact.predicate,
    object: fact.object,
    statement: statementOf(fact),
    status: fact.status,
    quote: clipText(fact.quote, 160),
  })
  const characterCognition = chapterFacts.filter(fact => fact.category === 'knowledge').map(pickFact)
  const relationshipChanges = chapterFacts.filter(fact => fact.category === 'relationship').map(pickFact)

  const removeMap = new Map()
  for (const fact of chapterFacts) {
    if (!['knowledge', 'relationship', 'state'].includes(fact.category)) continue
    for (const thread of openThreads ?? []) {
      if (!thread?.id || removeMap.has(thread.id)) continue
      if (threadMatchScore(thread, fact) < 2) continue
      removeMap.set(thread.id, {
        threadId: thread.id,
        title: thread.title ?? '',
        kind: thread.kind ?? '伏笔',
        reason: `本章事实“${clipText(statementOf(fact), 80)}”触及该线索`,
        factId: fact.id,
        quote: clipText(fact.quote, 160),
      })
    }
  }
  const add = []
  for (const fact of chapterFacts) {
    if (!['obligation', 'health_deadline'].includes(fact.category)) continue
    if ((openThreads ?? []).some(thread => threadMatchScore(thread, fact) >= 2)) continue
    add.push({
      id: `cm-${sourceChapterNumber}-${fact.id}`,
      kind: fact.category === 'obligation' ? '承诺' : '伏笔',
      title: clipText(`${fact.predicate ?? ''}${fact.object ?? ''}`, 48),
      description: clipText(statementOf(fact), 200),
      factId: fact.id,
      quote: clipText(fact.quote, 160),
      sourceChapter: sourceChapterId,
      sourceChapterNumber,
    })
  }

  return {
    schemaVersion: CHAPTER_MEMORY_SCHEMA_VERSION,
    id: `mem-${sourceChapterId}-${attempt.id}-${sourceSha.slice(0, 10)}`,
    workId,
    status: normalizeStatus(status),
    createdAt: now,
    updatedAt: now,
    source: {
      chapterId: sourceChapterId,
      chapterNumber: sourceChapterNumber,
      chapterTitle: title,
      attemptId: attempt.id,
      batchId: attempt.batchId ?? null,
      textFile: attempt.textFile ?? null,
      sha256: sourceSha,
      workVersion: workVersion ?? null,
    },
    summary,
    characterCognition,
    relationshipChanges,
    threadChanges: { add, remove: [...removeMap.values()] },
    factIds: chapterFacts.map(fact => fact.id),
  }
}

/**
 * Create (or reuse) the proposal for the current version of one attempt. A
 * changed version supersedes the older proposal instead of mutating it.
 */
export function ensureChapterMemoryProposal(options = {}) {
  const {
    state, chapter, attempt, ledger, text, openThreads = [], workId = state?.workId,
    workVersion = null, status = 'draft',
  } = options
  if (!state || !chapter || !attempt || !ledger) {
    throw new NovelForgeError('s3-memory-invalid', '章节记忆建议缺少状态、章节或事实账本。')
  }
  attempt.memoryProposals ??= []
  const sourceSha = attempt.textSha256 ?? sha256(String(text ?? ''))
  const requested = normalizeStatus(status)
  const existing = attempt.memoryProposals.find(proposal =>
    proposal?.source?.attemptId === attempt.id && proposal?.source?.sha256 === sourceSha &&
    !TERMINAL.has(proposal.status))
  if (existing) {
    if (requested === 'proposed' && existing.status === 'draft') {
      existing.status = 'proposed'
      existing.presentedAt = nowIso()
      existing.updatedAt = nowIso()
    }
    attempt.memoryProposalId = existing.id
    return existing
  }
  const now = nowIso()
  for (const proposal of attempt.memoryProposals) {
    if (!proposal || TERMINAL.has(proposal.status)) continue
    const wasApplied = proposal.status === 'applied'
    proposal.status = 'superseded'
    proposal.supersededAt = now
    proposal.supersedeReason = 'chapter-version-replaced'
    proposal.updatedAt = now
    if (wasApplied) {
      for (const fact of ledger.facts ?? []) {
        if (fact.memoryProposalId !== proposal.id) continue
        fact.active = false
        fact.memoryStatus = 'superseded'
        fact.inactiveReason = 'chapter-version-replaced'
        fact.deactivatedAt = now
      }
    }
  }
  // Facts whose quote did not survive the new version must not leak into the
  // replacement proposal; surviving facts stay pending for the new proposal.
  for (const fact of ledger.facts ?? []) {
    if (!fact || fact.origin !== 'continuation') continue
    if (fact.sourceChapter !== chapter.id || fact.sourceChapterNumber !== chapter.number) continue
    if (factOwner(fact) !== attempt.id) continue
    if (fact.active === false || !String(text ?? '').includes(fact.quote)) {
      if (fact.active !== false) {
        fact.active = false
        fact.memoryStatus = 'superseded'
        fact.inactiveReason = 'chapter-version-replaced'
        fact.deactivatedAt = now
      }
      continue
    }
    fact.sourceAttemptId = attempt.id
    fact.sourceTextFile = attempt.textFile ?? fact.sourceTextFile ?? null
    fact.sourceSha256 = sourceSha
  }
  const proposal = buildChapterMemoryProposal({
    workId, chapter, attempt, text, facts: ledger.facts, openThreads,
    status: requested, workVersion, now,
  })
  attempt.memoryProposals.push(proposal)
  attempt.memoryProposalId = proposal.id
  return proposal
}

export function promoteChapterMemoryProposal(options = {}) {
  return ensureChapterMemoryProposal({ ...options, status: 'proposed' })
}

export function latestMemoryForAttempt(attempt) {
  const proposals = Array.isArray(attempt?.memoryProposals) ? attempt.memoryProposals : []
  return proposals.length > 0 ? proposals[proposals.length - 1] : null
}

export function latestMemoryForState(state) {
  let best = null
  for (const chapter of state?.chapters ?? []) {
    for (const attempt of chapter.attempts ?? []) {
      for (const proposal of attempt.memoryProposals ?? []) {
        if (!proposal || proposal.status === 'draft') continue
        if (!best || (proposal.source?.chapterNumber ?? 0) > (best.source?.chapterNumber ?? 0) ||
            ((proposal.source?.chapterNumber ?? 0) === (best.source?.chapterNumber ?? 0) &&
             Date.parse(proposal.updatedAt ?? proposal.createdAt ?? 0) >= Date.parse(best.updatedAt ?? best.createdAt ?? 0))) {
          best = proposal
        }
      }
    }
  }
  return best
}

export function findMemoryProposal(state, proposalId) {
  for (const chapter of state?.chapters ?? []) {
    for (const attempt of chapter.attempts ?? []) {
      for (const proposal of attempt.memoryProposals ?? []) {
        if (proposal?.id === proposalId) return { chapter, attempt, proposal }
      }
    }
  }
  return null
}

/**
 * Overlay applied thread suggestions onto the S2 archives without editing the
 * archives. Only proposals still attached to the chapter's active attempt and
 * still marked applied participate.
 */
export function threadsWithMemory(threads, state) {
  const base = threads && typeof threads === 'object' ? threads : { open: [], resolved: [] }
  let open = Array.isArray(base.open) ? [...base.open] : []
  for (const chapter of state?.chapters ?? []) {
    const attempt = chapter.attempts?.find(item => item.id === chapter.activeAttemptId)
    if (!attempt) continue
    for (const proposal of attempt.memoryProposals ?? []) {
      if (proposal?.status !== 'applied') continue
      for (const item of proposal.threadChanges?.remove ?? []) {
        const id = typeof item === 'string' ? item : item?.threadId
        if (id) open = open.filter(thread => thread.id !== id)
      }
      for (const item of proposal.threadChanges?.add ?? []) {
        if (!item?.id || open.some(thread => thread.id === item.id)) continue
        open.push(item)
      }
    }
  }
  return { ...base, open }
}

/**
 * Mark memory proposals for a chapter invalid (chapter rejected or rolled
 * back) and keep all facts sourced from that chapter out of retrieval.
 */
export function invalidateChapterMemory(options = {}) {
  const { state, ledger, chapterNumber, status = 'revoked', reason = 'chapter-invalidated' } = options
  const now = nowIso()
  const proposalIds = new Set()
  let changed = 0
  for (const chapter of state?.chapters ?? []) {
    if (chapter.number !== chapterNumber) continue
    for (const attempt of chapter.attempts ?? []) {
      for (const proposal of attempt.memoryProposals ?? []) {
        if (!proposal || TERMINAL.has(proposal.status)) continue
        proposal.status = status === 'superseded' ? 'superseded' : 'revoked'
        proposal.updatedAt = now
        if (status === 'superseded') {
          proposal.supersededAt = now
          proposal.supersedeReason = reason
        } else {
          proposal.revokedAt = now
          proposal.revokeReason = reason
        }
        proposalIds.add(proposal.id)
        changed += 1
      }
    }
  }
  for (const fact of ledger?.facts ?? []) {
    if (!fact || fact.origin !== 'continuation') continue
    if (fact.sourceChapterNumber !== chapterNumber && !proposalIds.has(fact.memoryProposalId)) continue
    if (fact.active !== false || fact.memoryStatus === 'pending' || fact.memoryStatus === 'applied') {
      fact.active = false
      fact.memoryStatus = status === 'superseded' ? 'superseded' : 'revoked'
      fact.inactiveReason = reason
      fact.deactivatedAt = now
    }
  }
  return changed
}

/**
 * Supersede proposals for an attempt whose chapter text is being replaced.
 * Facts of an applied proposal are deactivated immediately; facts of a draft
 * proposal stay pending so surviving quotes can enter the replacement
 * proposal, while missing quotes are dropped by ensureChapterMemoryProposal.
 */
export function supersedeMemoryForAttempt(options = {}) {
  const { ledger, attempt, reason = 'chapter-version-replaced' } = options
  const now = nowIso()
  let changed = 0
  for (const proposal of attempt?.memoryProposals ?? []) {
    if (!proposal || TERMINAL.has(proposal.status)) continue
    const wasApplied = proposal.status === 'applied'
    proposal.status = 'superseded'
    proposal.supersededAt = now
    proposal.supersedeReason = reason
    proposal.updatedAt = now
    changed += 1
    if (wasApplied) {
      for (const fact of ledger?.facts ?? []) {
        if (fact.memoryProposalId !== proposal.id) continue
        fact.active = false
        fact.memoryStatus = 'superseded'
        fact.inactiveReason = reason
        fact.deactivatedAt = now
      }
    }
  }
  return changed
}

function assertSameWork(proposal, workId) {
  if (proposal?.workId && proposal.workId !== workId) {
    throw new NovelForgeError('s3-memory-work-mismatch', '记忆建议属于另一作品，拒绝跨书应用。')
  }
}

/**
 * Explicit author decision on a presented proposal. `apply` activates only the
 * proposal's facts and thread overlay; `skip` leaves them pending.
 */
export async function decideChapterMemory(options = {}) {
  const { dataRoot, workId, proposalId, decision } = options
  if (decision !== 'apply' && decision !== 'skip') {
    throw new NovelForgeError('s3-memory-decision-invalid', '章节记忆决定只能是 apply 或 skip。')
  }
  if (typeof proposalId !== 'string' || proposalId === '') {
    throw new NovelForgeError('s3-memory-proposal-missing', '缺少章节记忆建议编号。')
  }
  return withDataLock(dataRoot, { purpose: 'chapter memory author decision' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
    const found = findMemoryProposal(state, proposalId)
    if (!found) throw new NovelForgeError('s3-memory-proposal-missing', '找不到这版章节记忆建议。')
    const { chapter, attempt, proposal } = found
    assertSameWork(proposal, workId)
    if (decision === 'apply' && proposal.status === 'applied') return { proposal, replayed: true }
    if (decision === 'skip' && proposal.status === 'skipped') return { proposal, replayed: true }
    if (!['proposed', 'skipped'].includes(proposal.status)) {
      throw new NovelForgeError('s3-memory-not-proposed', `当前记忆建议状态为 ${proposal.status}，不能确认应用。`)
    }
    if (chapter.activeAttemptId !== attempt.id || attempt.status !== 'complete' || attempt.stage !== 'complete') {
      throw new NovelForgeError('s3-memory-stale', '本章已不是当前活动版本，记忆建议已失效。')
    }
    const text = await readS3Text(dataRoot, workId, attempt.textFile)
    if (sha256(text) !== attempt.textSha256 || sha256(text) !== proposal.source?.sha256) {
      throw new NovelForgeError('s3-memory-stale', '本章正文版本已变化，请重新认可后再确认记忆。')
    }
    const now = nowIso()
    if (decision === 'skip') {
      proposal.status = 'skipped'
      proposal.decidedAt = now
      proposal.updatedAt = now
      proposal.decision = { action: 'skip', by: 'author', at: now }
      addHistory(state, 'chapter-memory-skipped', { chapterId: chapter.id, proposalId: proposal.id })
      await commitS3State(dataRoot, workId, state)
      return { proposal, replayed: false }
    }
    const ledger = await readLedger(dataRoot, workId)
    for (const factId of proposal.factIds ?? []) {
      const fact = ledger.facts.find(item => item.id === factId)
      if (!fact || fact.origin !== 'continuation' || fact.sourceChapter !== chapter.id ||
          fact.sourceChapterNumber !== chapter.number || fact.active === false ||
          typeof fact.quote !== 'string' || !text.includes(fact.quote)) {
        throw new NovelForgeError('s3-memory-stale', `记忆事实 ${factId} 已失效，请重新认可本章后再确认。`)
      }
    }
    for (const other of attempt.memoryProposals ?? []) {
      if (other.id === proposal.id) continue
      if (['applied', 'proposed', 'skipped'].includes(other.status)) {
        other.status = 'superseded'
        other.supersededAt = now
        other.supersedeReason = 'memory-replaced'
        other.updatedAt = now
      }
    }
    const wanted = new Set(proposal.factIds ?? [])
    for (const fact of ledger.facts) {
      if (fact.origin !== 'continuation') continue
      if (fact.sourceChapter !== chapter.id || fact.sourceChapterNumber !== chapter.number) continue
      if (!wanted.has(fact.id)) {
        if (fact.active !== false || fact.memoryStatus === 'pending' || fact.memoryStatus === 'applied') {
          fact.active = false
          fact.memoryStatus = 'superseded'
          fact.inactiveReason = 'memory-replaced'
          fact.deactivatedAt = now
        }
        continue
      }
      fact.active = true
      fact.memoryStatus = 'applied'
      fact.memoryProposalId = proposal.id
      fact.memoryAppliedAt = now
      fact.memoryAppliedBy = 'author'
      fact.sourceAttemptId = attempt.id
      fact.sourceTextFile = attempt.textFile
      fact.sourceSha256 = attempt.textSha256
    }
    proposal.status = 'applied'
    proposal.decidedAt = now
    proposal.appliedAt = now
    proposal.updatedAt = now
    proposal.decision = { action: 'apply', by: 'author', at: now }
    addHistory(state, 'chapter-memory-applied', {
      chapterId: chapter.id, chapterNumber: chapter.number, proposalId: proposal.id,
      factIds: [...wanted],
    })
    await commitS3State(dataRoot, workId, state, ledger)
    return { proposal, replayed: false }
  })
}

export async function revokeChapterMemory(options = {}) {
  const { dataRoot, workId, proposalId, chapterId, reason } = options
  return withDataLock(dataRoot, { purpose: 'chapter memory author revoke' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', '续写状态尚未建立。')
    let found = typeof proposalId === 'string' && proposalId !== ''
      ? findMemoryProposal(state, proposalId) : null
    if (!found && typeof chapterId === 'string' && chapterId !== '') {
      for (const chapter of state.chapters ?? []) {
        if (chapter.id !== chapterId) continue
        for (const attempt of chapter.attempts ?? []) {
          for (const proposal of attempt.memoryProposals ?? []) {
            if (proposal?.status === 'applied') found = { chapter, attempt, proposal }
          }
        }
      }
    }
    if (!found) throw new NovelForgeError('s3-memory-proposal-missing', '找不到可撤销的章节记忆。')
    const { chapter, proposal } = found
    assertSameWork(proposal, workId)
    if (proposal.status === 'revoked') return { proposal, replayed: true, deactivatedFacts: 0 }
    if (proposal.status !== 'applied') {
      throw new NovelForgeError('s3-memory-not-applied', '只能撤销已应用的章节记忆。')
    }
    const now = nowIso()
    proposal.status = 'revoked'
    proposal.revokedAt = now
    proposal.revokeReason = typeof reason === 'string' && reason.trim() !== ''
      ? clipText(reason.trim(), 200) : 'author-revoked'
    proposal.updatedAt = now
    const ledger = await readLedger(dataRoot, workId)
    let deactivated = 0
    for (const fact of ledger.facts) {
      if (fact.origin !== 'continuation') continue
      const sameProposal = fact.memoryProposalId === proposal.id
      const legacySameChapter = !fact.memoryProposalId && fact.sourceChapter === chapter.id &&
        fact.sourceChapterNumber === chapter.number && fact.memoryStatus === 'applied'
      if (!sameProposal && !legacySameChapter) continue
      if (fact.active !== false) deactivated += 1
      fact.active = false
      fact.memoryStatus = 'revoked'
      fact.inactiveReason = 'author-revoked-memory'
      fact.deactivatedAt = now
    }
    addHistory(state, 'chapter-memory-revoked', {
      chapterId: chapter.id, chapterNumber: chapter.number, proposalId: proposal.id,
      deactivatedFacts: deactivated,
    })
    await commitS3State(dataRoot, workId, state, ledger)
    return { proposal, replayed: false, deactivatedFacts: deactivated }
  })
}
