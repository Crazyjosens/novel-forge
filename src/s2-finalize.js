/**
 * S2 final synthesis: deterministic fact aggregation + four cached DSH model
 * synthesis calls (consistency, threads, voice, continuation brief), followed
 * by on-disk validation. No continuation prose is generated here.
 */
import { readFile } from 'node:fs/promises'
import { writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import {
  MANIFEST_FILE, addHistory, addUsage, batchCacheFile, nowIso, readJsonIfExists,
  synthesisFile, synthesisRawFile, truthDir, writeModelText, writeState, zeroUsage,
} from './s2-store.js'
import {
  buildBriefMessages, buildConsistencyMessages, buildThreadSynthesisMessages,
  buildVoiceSynthesisMessages,
} from './s2-prompts.js'
import { callLlmJson } from './s2-llm.js'
import {
  FACT_CATEGORIES, MAIN_CHARACTERS, THREAD_KINDS, normalizeForCompare, sha256,
} from './s2-schema.js'
import { verifyS2 } from './s2-verify.js'

function dedupeEvidence(evidence) {
  const result = []
  const seen = new Set()
  for (const item of evidence) {
    if (!item || typeof item.chapterId !== 'string' || typeof item.quote !== 'string') continue
    const key = `${item.chapterId}|${item.quoteOffset ?? ''}|${item.quote}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || (a.quoteOffset ?? 0) - (b.quoteOffset ?? 0))
}

function aggregateFacts(caches) {
  const byKey = new Map()
  for (const cache of caches) {
    for (const item of cache.result.facts) {
      const key = [
        item.category, normalizeForCompare(item.subject), normalizeForCompare(item.predicate),
        normalizeForCompare(item.object),
      ].join('|')
      let fact = byKey.get(key)
      if (!fact) {
        fact = {
          category: item.category,
          subject: item.subject,
          predicate: item.predicate,
          object: item.object,
          status: item.status,
          evidence: [],
        }
        byKey.set(key, fact)
      }
      if (item.status === '明说') fact.status = '明说'
      fact.evidence = dedupeEvidence([...fact.evidence, item.evidence])
    }
  }
  const facts = [...byKey.values()].sort((a, b) => {
    const aSeq = a.evidence[0]?.sequence ?? 0
    const bSeq = b.evidence[0]?.sequence ?? 0
    return aSeq - bSeq || a.category.localeCompare(b.category) ||
      a.subject.localeCompare(b.subject, 'zh') || a.predicate.localeCompare(b.predicate, 'zh')
  })
  return facts.map((fact, index) => {
    const primary = fact.evidence[0]
    return {
      id: `tf-${String(index + 1).padStart(4, '0')}`,
      category: fact.category,
      subject: fact.subject,
      predicate: fact.predicate,
      object: fact.object,
      status: fact.status,
      sourceChapter: primary.chapterId,
      sourceChapterNumber: primary.sourceChapterNumber,
      quote: primary.quote,
      quoteOffset: primary.quoteOffset,
      evidence: fact.evidence,
    }
  })
}

function aggregateUncertainties(caches) {
  const seen = new Set()
  const items = []
  for (const cache of caches) {
    for (const item of cache.result.uncertainties) {
      const key = `${normalizeForCompare(item.description)}|${item.evidence.chapterId}|${item.evidence.quoteOffset}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ description: item.description, evidence: [item.evidence] })
    }
  }
  return items.map((item, index) => ({ id: `tu-${String(index + 1).padStart(4, '0')}`, ...item }))
}

function aggregateBatchContradictions(caches) {
  const seen = new Set()
  const items = []
  for (const cache of caches) {
    for (const item of cache.result.contradictions) {
      const evidence = dedupeEvidence(item.evidence)
      if (evidence.length < 2) continue
      const key = `${normalizeForCompare(item.description)}|${evidence.map(e => `${e.chapterId}:${e.quoteOffset}`).join(',')}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ description: item.description, evidence })
    }
  }
  return items
}

function finalContradictions(batchContradictions, consistency, facts) {
  const byId = new Map(facts.map(fact => [fact.id, fact]))
  const all = [...batchContradictions]
  if (Array.isArray(consistency?.contradictions)) {
    for (const item of consistency.contradictions) {
      if (!item || typeof item.description !== 'string' || !Array.isArray(item.evidenceFactIds)) continue
      const uniqueIds = [...new Set(item.evidenceFactIds)]
      const evidence = []
      const seen = new Set()
      for (const id of uniqueIds) {
        const fact = byId.get(id)
        if (!fact) continue
        const key = `${fact.sourceChapter}:${fact.quoteOffset}`
        if (seen.has(key)) continue
        seen.add(key)
        evidence.push(fact.evidence[0])
      }
      if (evidence.length >= 2) {
        all.push({ description: item.description.trim(), evidence: dedupeEvidence(evidence) })
      }
    }
  }
  const deduped = []
  const seen = new Set()
  for (const item of all) {
    if (!item.description) continue
    const key = `${normalizeForCompare(item.description)}|${item.evidence.map(e => `${e.chapterId}:${e.quoteOffset}`).join(',')}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }
  return deduped.map((item, index) => ({
    id: `tc-${String(index + 1).padStart(4, '0')}`,
    description: item.description,
    status: '矛盾',
    evidence: item.evidence,
  }))
}

function buildVoiceCandidates(caches) {
  const candidates = []
  const seen = new Set()
  let observationIndex = 0
  let quoteIndex = 0
  for (const cache of caches) {
    for (const item of cache.result.voiceObservations) {
      const key = `vo|${item.aspect}|${normalizeForCompare(item.observation)}|${item.evidence.chapterId}|${item.evidence.quoteOffset}`
      if (seen.has(key)) continue
      seen.add(key)
      observationIndex += 1
      candidates.push({
        id: `vo-${String(observationIndex).padStart(4, '0')}`,
        kind: 'voiceObservation', aspect: item.aspect, observation: item.observation, evidence: item.evidence,
      })
    }
    for (const item of cache.result.characterVoiceQuotes) {
      const key = `cv|${item.character}|${item.aspect}|${normalizeForCompare(item.observation)}|${item.evidence.chapterId}|${item.evidence.quoteOffset}`
      if (seen.has(key)) continue
      seen.add(key)
      quoteIndex += 1
      candidates.push({
        id: `cv-${String(quoteIndex).padStart(4, '0')}`,
        kind: 'characterVoiceQuote', character: item.character, aspect: item.aspect,
        observation: item.observation, evidence: item.evidence,
      })
    }
  }
  return { candidates, byId: new Map(candidates.map(candidate => [candidate.id, candidate])) }
}

function buildThreadCandidates(caches) {
  const candidates = []
  const seen = new Set()
  let index = 0
  for (const cache of caches) {
    for (const item of cache.result.threads) {
      const key = `${item.kind}|${item.state}|${normalizeForCompare(item.description)}|${item.evidence.chapterId}|${item.evidence.quoteOffset}`
      if (seen.has(key)) continue
      seen.add(key)
      index += 1
      candidates.push({
        id: `th-${String(index).padStart(4, '0')}`,
        kind: item.kind, state: item.state, description: item.description, evidence: item.evidence,
      })
    }
  }
  return { candidates, byId: new Map(candidates.map(candidate => [candidate.id, candidate])) }
}

function conflictGroups(facts, maxGroups = 30, maxFactsPerGroup = 5) {
  const groups = new Map()
  for (const fact of facts) {
    const key = `${normalizeForCompare(fact.subject)}|${normalizeForCompare(fact.predicate)}`
    const list = groups.get(key) ?? []
    list.push(fact)
    groups.set(key, list)
  }
  const candidates = []
  for (const list of groups.values()) {
    const objects = new Set(list.map(fact => normalizeForCompare(fact.object)))
    if (objects.size < 2) continue
    const sorted = [...list].sort((a, b) => a.evidence[0].sequence - b.evidence[0].sequence)
    const chosen = sorted.slice(0, maxFactsPerGroup)
    if (new Set(chosen.map(fact => normalizeForCompare(fact.object))).size < 2) continue
    candidates.push(chosen)
  }
  return candidates
    .sort((a, b) => {
      const az = new Set(a.map(f => normalizeForCompare(f.object))).size
      const bz = new Set(b.map(f => normalizeForCompare(f.object))).size
      return bz - az || a[0].evidence[0].sequence - b[0].evidence[0].sequence
    })
    .slice(0, maxGroups)
}

function resolveCandidateIds(ids, candidatesById, label) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new NovelForgeError('s2-synthesis-invalid', `${label} 缺少 evidenceIds。`)
  }
  const result = []
  const seen = new Set()
  for (const id of ids) {
    if (typeof id !== 'string' || seen.has(id)) continue
    const candidate = candidatesById.get(id)
    if (!candidate) {
      throw new NovelForgeError('s2-synthesis-invalid', `${label} 引用了未提供的候选：${String(id)}`)
    }
    seen.add(id)
    result.push(candidate)
  }
  if (result.length === 0) {
    throw new NovelForgeError('s2-synthesis-invalid', `${label} 没有合法的 evidenceIds。`)
  }
  return result
}

function normalizeThreadSynthesis(parsed, candidatesById) {
  const rawOpen = Array.isArray(parsed?.openThreads) ? parsed.openThreads : []
  const rawResolved = Array.isArray(parsed?.resolvedThreads) ? parsed.resolvedThreads : []
  const open = []
  const resolved = []
  const build = (raw, label, output, idPrefix) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NovelForgeError('s2-synthesis-invalid', `${label} 不是对象。`)
    if (!THREAD_KINDS.includes(raw.kind)) throw new NovelForgeError('s2-synthesis-invalid', `${label} kind 不合法。`)
    const title = typeof raw.title === 'string' ? raw.title.trim() : ''
    const description = typeof raw.description === 'string' ? raw.description.trim() : ''
    if (!title || !description) throw new NovelForgeError('s2-synthesis-invalid', `${label} 缺 title/description。`)
    const picked = resolveCandidateIds(raw.evidenceIds, candidatesById, label)
    const evidence = dedupeEvidence(picked.map(candidate => candidate.evidence))
    output.push({
      id: null, kind: raw.kind, title, description,
      status: idPrefix === 'ot' ? 'open' : 'resolved', evidence,
      evidenceIds: picked.map(candidate => candidate.id),
    })
  }
  rawOpen.forEach((raw, index) => build(raw, `openThreads[${index}]`, open, 'ot'))
  rawResolved.forEach((raw, index) => build(raw, `resolvedThreads[${index}]`, resolved, 'tr'))
  open.sort((a, b) => a.evidence[0].sequence - b.evidence[0].sequence)
  resolved.sort((a, b) => a.evidence[0].sequence - b.evidence[0].sequence)
  open.forEach((thread, index) => {
    thread.id = `ot-${String(index + 1).padStart(4, '0')}`
    thread.openedChapter = thread.evidence[0].chapterId
    thread.lastSeenChapter = thread.evidence[thread.evidence.length - 1].chapterId
  })
  resolved.forEach((thread, index) => { thread.id = `tr-${String(index + 1).padStart(4, '0')}` })
  return { open, resolved }
}

function claimFromCandidateIds(raw, label, candidatesById) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NovelForgeError('s2-synthesis-invalid', `${label} 不是 {text,evidenceIds} 对象。`)
  }
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (!text) throw new NovelForgeError('s2-synthesis-invalid', `${label} 缺少 text。`)
  const picked = resolveCandidateIds(raw.evidenceIds, candidatesById, label)
  return {
    text,
    evidenceIds: picked.map(candidate => candidate.id),
    evidence: dedupeEvidence(picked.map(candidate => candidate.evidence)),
  }
}

function normalizeVoiceSynthesis(parsed, candidatesById, requiredCharacters) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NovelForgeError('s2-synthesis-invalid', 'voice 归纳结果不是对象。')
  }
  const narrator = { summary: claimFromCandidateIds(parsed.narrator?.summary, 'narrator.summary', candidatesById) }
  const dimensionNames = ['tone', 'pov', 'rhythm', 'humor', 'cruelty', 'romance']
  const dimensions = {}
  for (const dimension of dimensionNames) {
    const raw = parsed[dimension]
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new NovelForgeError('s2-synthesis-invalid', `voice.${dimension} 必须是非空数组。`)
    }
    dimensions[dimension] = raw.map((item, index) => claimFromCandidateIds(item, `voice.${dimension}[${index}]`, candidatesById))
  }
  if (!Array.isArray(parsed.terms) || parsed.terms.length === 0) {
    throw new NovelForgeError('s2-synthesis-invalid', 'voice.terms 必须是非空数组。')
  }
  const terms = parsed.terms.map((raw, index) => {
    const term = typeof raw?.term === 'string' ? raw.term.trim() : ''
    const usage = typeof raw?.usage === 'string' ? raw.usage.trim() : ''
    if (!term || !usage) throw new NovelForgeError('s2-synthesis-invalid', `voice.terms[${index}] 缺 term/usage。`)
    const picked = resolveCandidateIds(raw.evidenceIds, candidatesById, `voice.terms[${index}]`)
    return { term, usage, evidenceIds: picked.map(candidate => candidate.id), evidence: dedupeEvidence(picked.map(candidate => candidate.evidence)) }
  })
  const rawCards = Array.isArray(parsed.characterVoices) ? parsed.characterVoices : []
  const cardsByCharacter = new Map()
  for (const [index, raw] of rawCards.entries()) {
    if (!raw || typeof raw !== 'object' || typeof raw.character !== 'string') continue
    const character = raw.character.trim()
    if (!requiredCharacters.includes(character) || cardsByCharacter.has(character)) continue
    const card = {
      character,
      summary: claimFromCandidateIds(raw.summary, `characterVoices[${index}].summary`, candidatesById),
    }
    for (const key of ['speechLength', 'diction', 'avoidance', 'underPressure']) {
      card[key] = claimFromCandidateIds(raw[key], `characterVoices[${index}].${key}`, candidatesById)
    }
    const forbidden = claimFromCandidateIds(raw.forbiddenExpressions, `characterVoices[${index}].forbiddenExpressions`, candidatesById)
    card.forbiddenExpressions = { ...forbidden, basis: '推断' }
    cardsByCharacter.set(character, card)
  }
  const missing = requiredCharacters.filter(character => !cardsByCharacter.has(character))
  if (missing.length > 0) {
    throw new NovelForgeError('s2-synthesis-invalid', `主要人物声线卡缺失：${missing.join('、')}`)
  }
  const characterVoices = requiredCharacters.map(character => cardsByCharacter.get(character))
  const quotes = dedupeEvidence([
    ...narrator.summary.evidence,
    ...dimensionNames.flatMap(name => dimensions[name].flatMap(claim => claim.evidence)),
    ...terms.flatMap(term => term.evidence),
    ...characterVoices.flatMap(card => [
      card.summary, card.speechLength, card.diction, card.avoidance, card.underPressure, card.forbiddenExpressions,
    ].flatMap(claim => claim.evidence)),
  ])
  return {
    narrator,
    ...dimensions,
    terms,
    characterVoices,
    quotes,
  }
}

function normalizeBriefSynthesis(parsed, factsById, openThreads) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NovelForgeError('s2-synthesis-invalid', 'continuation brief 结果不是对象。')
  }
  const sections = {
    currentSituation: ['text'],
    characterGoals: ['character', 'goal'],
    misunderstandings: ['character', 'text'],
    whoKnowsWhat: ['character', 'text'],
    whereabouts: ['character', 'where'],
    relationships: ['characters', 'text'],
    hardConstraints: ['text'],
    nextChapterMustNot: ['text'],
  }
  const result = {}
  for (const [section, fields] of Object.entries(sections)) {
    const rawItems = parsed[section]
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new NovelForgeError('s2-synthesis-invalid', `brief.${section} 必须是非空数组。`)
    }
    result[section] = rawItems.map((raw, index) => {
      const label = `brief.${section}[${index}]`
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new NovelForgeError('s2-synthesis-invalid', `${label} 不是对象。`)
      const item = {}
      for (const field of fields) {
        if (field === 'characters') {
          if (!Array.isArray(raw.characters) || raw.characters.length < 2 || raw.characters.some(value => typeof value !== 'string' || !value.trim())) {
            throw new NovelForgeError('s2-synthesis-invalid', `${label}.characters 至少需要两个人物名。`)
          }
          item.characters = raw.characters.map(value => value.trim())
        } else {
          const value = typeof raw[field] === 'string' ? raw[field].trim() : ''
          if (!value) throw new NovelForgeError('s2-synthesis-invalid', `${label}.${field} 缺失。`)
          item[field] = value
        }
      }
      if (!Array.isArray(raw.factIds) || raw.factIds.length === 0) {
        throw new NovelForgeError('s2-synthesis-invalid', `${label} 缺少 factIds。`)
      }
      const factIds = []
      const evidence = []
      for (const factId of raw.factIds) {
        if (typeof factId !== 'string' || factIds.includes(factId)) continue
        const fact = factsById.get(factId)
        if (!fact) throw new NovelForgeError('s2-synthesis-invalid', `${label} 引用了未提供的事实：${String(factId)}`)
        factIds.push(factId)
        evidence.push({ sourceType: 'fact', sourceId: factId, ...fact.evidence[0] })
      }
      if (factIds.length === 0) throw new NovelForgeError('s2-synthesis-invalid', `${label} 没有合法 factIds。`)
      item.factIds = factIds
      item.evidence = dedupeEvidence(evidence.map(({ sourceType, sourceId, ...ev }) => ev))
      // Keep the producer id alongside each evidence item for simple reopening.
      item.evidence = evidence
      return item
    })
  }
  return {
    ...result,
    openThreadIds: openThreads.map(thread => thread.id),
    openThreads,
  }
}

function resolveRequiredCharacters(candidates) {
  const available = new Set(candidates
    .filter(candidate => candidate.kind === 'characterVoiceQuote')
    .map(candidate => candidate.character))
  return MAIN_CHARACTERS.filter(character => available.has(character))
}

export async function finalizeS2({ dataRoot, workId, llm, provider, model, state, source, signal }) {
  const caches = []
  for (const batch of state.batches) {
    const cache = batch.status === 'completed'
      ? await readJsonIfExists(batchCacheFile(dataRoot, workId, batch.id))
      : null
    if (!cache || !cache.result) {
      batch.status = 'pending'
      batch.lastError = { code: 's2-batch-cache-missing', message: `缺少 ${batch.id} 缓存，回到待抽取状态。` }
      state.status = 'paused'
      state.pauseReason = 'error'
      state.lastError = batch.lastError
      addHistory(state, 'batch-cache-missing', { batchId: batch.id })
      await writeState(dataRoot, workId, state)
      return state
    }
    caches.push(cache)
  }
  state.synthesis = state.synthesis && typeof state.synthesis === 'object'
    ? state.synthesis : { status: 'pending', steps: {} }
  if (!state.synthesis.steps || typeof state.synthesis.steps !== 'object') state.synthesis.steps = {}
  state.synthesis.status = 'running'
  state.status = 'running'
  state.pauseReason = null
  state.lastError = null
  await writeState(dataRoot, workId, state)

  const save = async () => writeState(dataRoot, workId, state)
  const facts = aggregateFacts(caches)
  const factsById = new Map(facts.map(fact => [fact.id, fact]))
  const voiceCandidates = buildVoiceCandidates(caches)
  const threadCandidates = buildThreadCandidates(caches)
  const requiredCharacters = resolveRequiredCharacters(voiceCandidates.candidates)
  const batchContradictions = aggregateBatchContradictions(caches)
  const uncertainties = aggregateUncertainties(caches)

  const messagesHash = messages => sha256(`${messages.system}\n\u0000\n${messages.prompt}`)
  const cachedStep = async (name, inputSha256) => {
    const step = state.synthesis.steps[name]
    if (!step || step.status !== 'completed') return null
    const payload = await readJsonIfExists(synthesisFile(dataRoot, workId, name))
    if (!payload || payload.inputSha256 !== inputSha256 || !('value' in payload)) return null
    return payload.value
  }
  const invalidateStep = async (name, reason) => {
    state.synthesis.steps[name] = { ...(state.synthesis.steps[name] ?? {}), status: 'invalidated', reason }
    await save()
  }
  const modelStep = async (name, messages, validate, options = {}) => {
    const inputSha256 = messagesHash(messages)
    const cached = await cachedStep(name, inputSha256)
    if (cached !== null) return cached
    const previous = state.synthesis.steps[name]
    state.synthesis.steps[name] = {
      ...(previous ?? {}), status: 'running', startedAt: nowIso(),
      attempts: (previous?.attempts ?? 0) + 1, inputSha256,
    }
    await save()
    const usageTotal = zeroUsage()
    let lastError = null
    try {
      for (let outer = 1; outer <= 2; outer += 1) {
        const loaded = await callLlmJson({
          llm, provider, model, system: messages.system, prompt: messages.prompt,
          maxTokens: options.maxTokens ?? 8000, attempts: 2, signal,
        })
        addUsage(usageTotal, loaded.usage)
        addUsage(state.totals, loaded.usage)
        try {
          const value = validate(loaded.parsed)
          const created = nowIso()
          const payload = {
            schemaVersion: 1, workId, step: name, createdAt: created, model: { provider, model },
            inputSha256, usage: usageTotal, textAttempts: loaded.attempts, value,
          }
          await writeModelText(synthesisRawFile(dataRoot, workId, name), loaded.text)
          await writeJsonAtomic(synthesisFile(dataRoot, workId, name), payload)
          state.synthesis.steps[name] = {
            status: 'completed', attempts: (previous?.attempts ?? 0) + 1, usage: usageTotal,
            completedAt: created, inputSha256, cacheSha256: sha256(JSON.stringify(payload)),
          }
          await save()
          return value
        } catch (error) {
          lastError = error
          addHistory(state, 'synthesis-invalid', { step: name, attempt: outer, message: error.message.slice(0, 400) })
          await save()
          if (outer >= 2) throw error
        }
      }
    } catch (error) {
      state.synthesis.steps[name] = {
        ...(state.synthesis.steps[name] ?? {}), status: 'failed', lastError: {
          code: error?.code ?? 's2-error', message: error instanceof Error ? error.message : String(error),
          ...(error?.finishKind ? { finishKind: error.finishKind } : {}),
          ...(error?.llmUsage ? { usage: error.llmUsage } : {}),
        },
      }
      await save()
      throw error
    }
    throw lastError ?? new NovelForgeError('s2-synthesis-invalid', `归纳步骤 ${name} 失败。`)
  }

  try {
    // 1. Optional cross-chapter contradiction review. This only re-judges
    // already-extracted conflicting facts; it never rewrites the source.
    const groups = conflictGroups(facts, 30, 5)
    let consistency = { contradictions: [] }
    if (groups.length > 0) {
      const messages = buildConsistencyMessages(groups)
      consistency = await modelStep('consistency', messages, parsed => {
        const raw = Array.isArray(parsed?.contradictions) ? parsed.contradictions : []
        return {
          contradictions: raw.map((item, index) => {
            if (!item || typeof item !== 'object' || typeof item.description !== 'string' || !item.description.trim()) {
              throw new NovelForgeError('s2-synthesis-invalid', `consistency.contradictions[${index}] 缺 description。`)
            }
            if (!Array.isArray(item.evidenceFactIds)) {
              throw new NovelForgeError('s2-synthesis-invalid', `consistency.contradictions[${index}] 缺 evidenceFactIds。`)
            }
            const ids = [...new Set(item.evidenceFactIds)]
            if (ids.length < 2) throw new NovelForgeError('s2-synthesis-invalid', `consistency.contradictions[${index}] 证据不足。`)
            return { description: item.description.trim(), evidenceFactIds: ids }
          }),
        }
      }, { maxTokens: 6000 })
    } else {
      await invalidateStep('consistency', 'no-conflict-groups')
    }
    const contradictions = finalContradictions(batchContradictions, consistency, facts)

    // 2. Open-thread reconciliation.
    let threadsValue
    if (threadCandidates.candidates.length === 0) {
      await invalidateStep('threads', 'no-thread-candidates')
      threadsValue = { open: [], resolved: [] }
    } else {
      threadsValue = await modelStep('threads', buildThreadSynthesisMessages(threadCandidates.candidates), parsed =>
        normalizeThreadSynthesis(parsed, threadCandidates.byId), { maxTokens: 12000 })
    }

    // 3. Narrator + main-character voice archive.
    if (voiceCandidates.candidates.length === 0) {
      throw new NovelForgeError('s2-synthesis-invalid', '没有任何声线候选，无法生成 voice 档案。')
    }
    const voiceValue = await modelStep(
      'voice',
      buildVoiceSynthesisMessages(voiceCandidates.candidates, { requiredCharacters }),
      parsed => normalizeVoiceSynthesis(parsed, voiceCandidates.byId, requiredCharacters),
      { maxTokens: 12000 },
    )

    // 4. Continuation brief from facts near the endpoint + open threads.
    const lastSequence = source.chapters[source.chapters.length - 1].sequence
    const recent = facts.filter(fact => fact.evidence[fact.evidence.length - 1].sequence >= lastSequence - 79)
    const recentTrimmed = recent.length > 280 ? recent.slice(-280) : recent
    const seen = new Set(recentTrimmed.map(fact => fact.id))
    const important = new Set(['relationship', 'knowledge', 'state', 'location', 'obligation', 'health_deadline'])
    const extra = facts
      .filter(fact => !seen.has(fact.id) && important.has(fact.category))
      .sort((a, b) => b.evidence[b.evidence.length - 1].sequence - a.evidence[a.evidence.length - 1].sequence)
      .slice(0, 50)
    const briefFacts = [...recentTrimmed, ...extra]
      .sort((a, b) => a.evidence[0].sequence - b.evidence[0].sequence)
    const briefValue = await modelStep(
      'brief',
      buildBriefMessages(briefFacts, threadsValue.open, {
        nextWriterChapter: source.source.nextWriterChapter,
        lastSourceChapterId: source.source.lastChapterId,
        lastSourceChapterNumber: source.source.lastSourceChapterNumber,
      }),
      parsed => normalizeBriefSynthesis(parsed, new Map(facts.map(fact => [fact.id, fact])), threadsValue.open),
      { maxTokens: 12000 },
    )

    const generatedAt = nowIso()
    const sourceMeta = {
      book: source.manifest.book,
      workType: source.manifest.workType,
      chapterCount: source.chapters.length,
      chaptersSha256: source.source.chaptersSha256,
      lastSourceChapterId: source.source.lastChapterId,
      lastSourceChapterNumber: source.source.lastSourceChapterNumber,
      nextWriterChapter: source.source.nextWriterChapter,
    }
    const modelMeta = {
      provider, model,
      selection: 'DSH current default selection, read only (never auto-switched)',
    }
    const truthDoc = {
      schemaVersion: 1,
      workId,
      generatedAt,
      model: modelMeta,
      source: {
        chapterCount: sourceMeta.chapterCount,
        chaptersSha256: sourceMeta.chaptersSha256,
        lastSourceChapterId: sourceMeta.lastSourceChapterId,
        lastSourceChapterNumber: sourceMeta.lastSourceChapterNumber,
      },
      facts,
      contradictions,
      uncertainties,
      stats: {
        factCount: facts.length,
        contradictionCount: contradictions.length,
        uncertaintyCount: uncertainties.length,
        byCategory: Object.fromEntries(FACT_CATEGORIES.map(category => [category, facts.filter(fact => fact.category === category).length])),
        requiredMainCharacters: requiredCharacters,
        conflictGroupsReviewed: groups.length,
      },
    }
    const voiceDoc = {
      schemaVersion: 1, workId, generatedAt, model: modelMeta, source: sourceMeta, ...voiceValue,
    }
    const threadsDoc = {
      schemaVersion: 1, workId, generatedAt, model: modelMeta, source: sourceMeta,
      open: threadsValue.open, resolved: threadsValue.resolved,
    }
    const briefDoc = {
      schemaVersion: 1, workId, generatedAt, model: modelMeta,
      asOf: {
        nextWriterChapter: sourceMeta.nextWriterChapter,
        lastSourceChapterId: sourceMeta.lastSourceChapterId,
        lastSourceChapterNumber: sourceMeta.lastSourceChapterNumber,
        nextWriterSourceSequence: source.manifest.breakpoint?.writerChapterToSourceSequence?.[sourceMeta.nextWriterChapter] ?? null,
      },
      ...briefValue,
    }
    const outputs = [
      ['truth', 'truth.json', truthDoc],
      ['voice', 'voice.json', voiceDoc],
      ['open_threads', 'open_threads.json', threadsDoc],
      ['continuation_brief', 'continuation_brief.json', briefDoc],
    ]
    for (const [, file, document] of outputs) {
      await writeJsonAtomic(`${truthDir(dataRoot, workId)}\\${file}`, document)
    }
    const outputEntries = []
    for (const [, file] of outputs) {
      const text = await readFile(`${truthDir(dataRoot, workId)}\\${file}`, 'utf8')
      outputEntries.push({ file: `truth/${file}`, sha256: sha256(text), bytes: Buffer.byteLength(text) })
    }
    const manifest = {
      schemaVersion: 1,
      stage: 'S2',
      workId,
      generatedAt,
      scope: { name: '原书真相库与声线档案', continuationProseGenerated: false, publicExportAllowed: false },
      rights: source.manifest.rights,
      source: { ...sourceMeta, originalSha256: source.manifest.source?.originalSha256 ?? null },
      model: modelMeta,
      batches: {
        planned: state.plan.batchCount,
        completed: state.batches.filter(batch => batch.status === 'completed').length,
        chaptersPlanned: state.plan.chapterCount,
        chaptersCompleted: new Set(state.batches.filter(batch => batch.status === 'completed').flatMap(batch => batch.chapterIds)).size,
      },
      totals: state.totals,
      counts: {
        facts: facts.length,
        contradictions: contradictions.length,
        uncertainties: uncertainties.length,
        openThreads: threadsValue.open.length,
        resolvedThreads: threadsValue.resolved.length,
        characterVoiceCards: voiceValue.characterVoices.length,
        narratorVoiceClaims: voiceDoc.tone.length + voiceDoc.pov.length + voiceDoc.rhythm.length +
          voiceDoc.humor.length + voiceDoc.cruelty.length + voiceDoc.romance.length + voiceDoc.terms.length + 1,
        briefSections: Object.keys(briefValue).filter(key => Array.isArray(briefValue[key])).length,
      },
      outputs: outputEntries,
      validation: { report: `truth/${'validation-report.json'}` },
    }
    await writeJsonAtomic(`${truthDir(dataRoot, workId)}\\${MANIFEST_FILE}`, manifest)
    const report = await verifyS2(dataRoot, workId, { writeReport: true })
    if (!report.ok) {
      state.status = 'paused'
      state.pauseReason = 'validation_failed'
      state.lastError = { code: 's2-validation-failed', message: 'S2 产物校验未通过，详见 truth/validation-report.json。', issues: report.issues.slice(0, 20) }
      state.synthesis.status = 'paused'
      addHistory(state, 'validation-failed', { issueCount: report.issues.length })
      await save()
      return state
    }
    state.status = 'completed'
    state.pauseReason = null
    state.lastError = null
    state.synthesis.status = 'completed'
    state.synthesis.completedAt = nowIso()
    state.validation = { ok: true, checkedAt: report.checkedAt, report: 'truth/validation-report.json' }
    addHistory(state, 'completed', { facts: facts.length, contradictions: contradictions.length, openThreads: threadsValue.open.length })
    await save()
    return state
  } catch (error) {
    state.lastError = {
      code: error?.code ?? 's2-error',
      message: error instanceof Error ? error.message : String(error),
      llmCode: error?.llmCode ?? null,
      ...(error?.finishKind ? { finishKind: error.finishKind } : {}),
      ...(error?.llmUsage ? { usage: error.llmUsage } : {}),
    }
    if (error?.code === 'llm-quota') {
      state.status = 'paused'; state.pauseReason = 'quota'
    } else if (error?.code === 'llm-rate-limit') {
      state.status = 'paused'; state.pauseReason = 'rate_limit'
    } else if (error?.code === 'llm-aborted' || signal?.aborted) {
      state.status = 'paused'; state.pauseReason = 'manual'
    } else {
      state.status = 'paused'; state.pauseReason = 'error'
    }
    state.synthesis.status = 'paused'
    addHistory(state, 'synthesis-failed', { code: error?.code ?? 's2-error', pauseReason: state.pauseReason })
    await save()
    return state
  }
}
