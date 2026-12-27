/**
 * Bounded S3 context assembly from the S2 evidence archives and a single
 * breakpoint-tail chapter. It never reads the whole original book into one
 * prompt and never reads sealed legacy drafts.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveInside, workDir } from './paths.js'
import { NovelForgeError } from './errors.js'
import { buildProductionContext, DEFAULT_PRIVATE_WORK_ID } from './import.js'
import { clipText, sha256 } from './s2-schema.js'
import { truthDir } from './s2-store.js'
import { S3_MAX_CONTEXT_CHARS } from './s3-schema.js'
import { readLedger, readS3Text } from './s3-store.js'
import { threadsWithMemory } from './s3-memory.js'

const BRIEF_SECTIONS = Object.freeze([
  ['currentSituation', '当前局面'],
  ['characterGoals', '人物目标'],
  ['misunderstandings', '误解'],
  ['whoKnowsWhat', '谁知道什么'],
  ['whereabouts', '人物所在/去向'],
  ['relationships', '关系'],
  ['hardConstraints', '硬约束'],
  ['nextChapterMustNot', '下一章不能违背'],
])

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

async function readArchive(dir, name) {
  try {
    return JSON.parse(await readFile(resolveInside(dir, name), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('truth-not-extracted', `S2 档案缺失：truth/${name}`)
    if (error instanceof SyntaxError) throw new NovelForgeError('corrupt-s2-json', `S2 档案不是合法 JSON：truth/${name}`)
    throw error
  }
}

export async function loadS3Archives(dataRoot, workId) {
  const dir = resolveInside(workDir(dataRoot, workId), 'truth')
  const [manifest, truth, voice, threads, brief] = await Promise.all([
    readArchive(dir, 'manifest.json'),
    readArchive(dir, 'truth.json'),
    readArchive(dir, 'voice.json'),
    readArchive(dir, 'open_threads.json'),
    readArchive(dir, 'continuation_brief.json'),
  ])
  if (!Array.isArray(truth.facts) || !Array.isArray(voice.characterVoices) || !Array.isArray(threads.open)) {
    throw new NovelForgeError('corrupt-s2-archive', 'S2 真相/声线/线索档案结构不完整。')
  }
  if (!brief || typeof brief !== 'object') throw new NovelForgeError('corrupt-s2-archive', 'S2 接续简报结构不完整。')
  for (const doc of [manifest, truth, voice, threads, brief]) {
    if (doc.workId !== undefined && doc.workId !== workId) throw new NovelForgeError('s3-archive-changed', '档案属于另一作品。')
  }
  for (const output of Array.isArray(manifest.outputs) ? manifest.outputs : []) {
    const relative = String(output.file ?? '').replace(/^truth\//, '')
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(relative)) throw new NovelForgeError('s3-archive-changed', '档案路径不合法。')
    const raw = await readFile(resolveInside(dir, relative), 'utf8').catch(() => null)
    if (raw === null || sha256(raw) !== output.sha256) {
      throw new NovelForgeError('s3-archive-changed', `S2 档案哈希与 manifest 不一致：${output.file}`)
    }
  }
  const truthFingerprint = sha256(JSON.stringify([truth, voice, threads, brief]))
  const lastChapterId = brief.asOf?.lastSourceChapterId ?? manifest.source?.lastSourceChapterId ?? null
  const nextMatch = String(brief.asOf?.nextWriterChapter ?? manifest.source?.nextWriterChapter ?? '').match(/^ch_(\d+)$/)
  const startChapter = nextMatch ? Number(nextMatch[1]) : null
  return {
    manifest, truth, voice, threads, brief, truthFingerprint,
    lastSourceChapterId: lastChapterId,
    lastSourceChapterNumber: brief.asOf?.lastSourceChapterNumber ?? manifest.source?.lastSourceChapterNumber ?? null,
    nextWriterChapter: brief.asOf?.nextWriterChapter ?? manifest.source?.nextWriterChapter ?? null,
    startChapter,
  }
}

async function loadSourceBreakpoint(dataRoot, workId, archives) {
  const lastId = archives.lastSourceChapterId
  if (!lastId) return { chapterId: null, text: '', sourceChapterIds: [] }
  const context = await buildProductionContext(dataRoot, workId, { chapterIds: [lastId] })
  const chapter = context.chapters.find(item => item.chapterId === lastId)
  if (!chapter) throw new NovelForgeError('s3-breakpoint-missing', `找不到断点前原书章节：${lastId}`)
  return {
    chapterId: chapter.chapterId,
    sourceChapterNumber: chapter.sourceChapterNumber,
    chapterLabel: chapter.chapterLabel,
    title: chapter.title,
    raw: chapter.raw,
    text: chapter.raw.trim().slice(-1400),
    sourceChapterIds: [chapter.chapterId],
  }
}

function evidenceLine(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return ''
  const item = evidence[0]
  if (!item?.quote) return ''
  const source = item.chapterLabel || item.chapterId || '来源'
  return `${source}：“${clipText(item.quote, 140)}”`
}

function renderBrief(brief) {
  const lines = []
  for (const [key, label] of BRIEF_SECTIONS) {
    const items = Array.isArray(brief[key]) ? brief[key] : []
    if (items.length === 0) continue
    lines.push(`【${label}】`)
    for (const item of items) {
      const text = textOf(item.text) || textOf(item.goal) || [
        item.character, item.where, item.characters?.join('、'),
      ].filter(Boolean).join(' / ')
      const refs = Array.isArray(item.factIds) && item.factIds.length ? `（${item.factIds.join('、')}）` : ''
      const proof = evidenceLine(item.evidence)
      lines.push(`- ${clipText(text || JSON.stringify(item), 500)}${refs}${proof ? `；依据：${proof}` : ''}`)
    }
  }
  return lines.join('\n')
}

function focusTextOf(arc, outline, brief) {
  const pieces = []
  if (arc) {
    pieces.push(arc.title, arc.premise, arc.arcGoal)
    for (const chapter of arc.chapters ?? []) {
      if (!outline || chapter.number === outline.number) {
        pieces.push(chapter.title, chapter.goal, chapter.obstacle, chapter.turn, chapter.cost, chapter.endingBeat)
      }
    }
  }
  if (outline) pieces.push(outline.title, outline.goal, outline.obstacle, outline.turn, outline.cost, outline.endingBeat)
  if (brief) pieces.push(renderBrief(brief).slice(0, 1200))
  return pieces.filter(Boolean).join('\n')
}

function factScore(fact, focus, characterNames) {
  let score = 0
  const haystack = `${fact.subject ?? ''} ${fact.predicate ?? ''} ${fact.object ?? ''}`
  for (const character of characterNames) {
    if (focus.includes(character)) score += 2
    if (haystack.includes(character)) score += 2
  }
  if (fact.status === '明说') score += 1
  if (['state', 'knowledge', 'relationship', 'obligation', 'health_deadline'].includes(fact.category)) score += 1
  const sequence = fact.evidence?.[0]?.sequence ?? fact.sourceChapterNumber ?? 0
  return score + Math.min(2, Number(sequence) / 1000)
}

function pickFacts(truth, brief, focus, limit = 24) {
  const all = Array.isArray(truth.facts) ? truth.facts : []
  const characterNames = [...new Set(all.map(fact => fact.subject).filter(Boolean))]
  const hardIds = []
  for (const key of ['currentSituation', 'hardConstraints', 'nextChapterMustNot']) {
    for (const item of brief[key] ?? []) {
      for (const id of item.factIds ?? []) hardIds.push(id)
    }
  }
  const ranked = all
    .map((fact, index) => ({ fact, index, score: factScore(fact, focus, characterNames) }))
    .sort((a, b) => b.score - a.score || b.index - a.index)
  const selected = []
  const seen = new Set()
  for (const id of hardIds) {
    const found = all.find(fact => fact.id === id)
    if (found && !seen.has(found.id)) { selected.push(found); seen.add(found.id) }
  }
  for (const item of ranked) {
    if (selected.length >= limit) break
    if (!seen.has(item.fact.id)) { selected.push(item.fact); seen.add(item.fact.id) }
  }
  return selected.slice(0, limit)
}

function buildHardAnchors(brief, truth, limit = 14) {
  const byId = new Map((truth.facts ?? []).map(fact => [fact.id, fact]))
  const anchors = []
  const seen = new Set()
  for (const section of ['hardConstraints', 'nextChapterMustNot', 'whoKnowsWhat', 'relationships']) {
    for (const item of brief[section] ?? []) {
      for (const id of item.factIds ?? []) {
        if (seen.has(id) || !byId.has(id)) continue
        const fact = byId.get(id)
        seen.add(id)
        anchors.push({
          id,
          statement: `${fact.subject} ${fact.predicate} ${fact.object}`,
          status: fact.status,
          quote: clipText(fact.quote, 140),
        })
        if (anchors.length >= limit) return anchors
      }
    }
  }
  return anchors
}

function renderFacts(facts) {
  return facts.map(fact => {
    const source = fact.sourceChapterNumber
      ? `${fact.sourceChapter}（原书第 ${fact.sourceChapterNumber} 章）`
      : (fact.sourceChapter || '来源')
    const stmt = [fact.subject, fact.predicate, fact.object].filter(Boolean).join(' ')
    return `[${fact.id}] ${fact.category} / ${fact.status} / ${stmt}\n  证据：${source}：“${fact.quote}”`
  }).join('\n')
}

function pickContinuationFacts(ledger, focus, limit = 20, state, beforeNumber) {
  const facts = Array.isArray(ledger?.facts) ? ledger.facts.filter(fact => {
    if (fact.active !== true || fact.origin !== 'continuation' || fact.sourceChapterNumber >= beforeNumber) return false
    // R2 chapter memory: single-chapter facts stay out of retrieval until the
    // author explicitly applies the chapter proposal. Batch-flow facts without
    // this marker keep their existing behavior.
    if (fact.memoryStatus !== undefined && fact.memoryStatus !== 'applied') return false
    const c = state?.chapters?.find(ch => ch.id === fact.sourceChapter && ch.number === fact.sourceChapterNumber)
    return c?.attempts?.some(a => a.id === c.activeAttemptId && a.status === 'complete' && a.stage === 'complete' &&
      a.batchId === fact.batchId && a.id === fact.batchAttemptId && a.factIds?.includes(fact.id))
  }) : []
  return facts
    .map((fact, index) => {
      const statement = `${fact.subject ?? ''} ${fact.predicate ?? ''} ${fact.object ?? ''}`
      let score = 0
      if (focus.includes(fact.subject ?? '')) score += 3
      for (const token of statement.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
        if (token.length <= 8 && focus.includes(token)) score += 1
      }
      return { fact, index, score }
    })
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
    .map(item => item.fact)
}

function renderContinuationFacts(facts) {
  return facts.map(fact => {
    const statement = [fact.subject, fact.predicate, fact.object].filter(Boolean).join(' ')
    return `[${fact.id}] ${fact.sourceChapter} / ${fact.category} / ${fact.status} / ${statement}\n  证据：${fact.sourceChapter}：“${fact.quote}”`
  }).join('\n')
}

function pickVoices(voice, focus, limit = 4) {
  const cards = Array.isArray(voice.characterVoices) ? voice.characterVoices : []
  const scored = [...cards]
    .map((card, index) => ({
      card, index,
      score: focus.includes(card.character) ? 5 : 0,
    }))
  const relevant = scored.filter(item => item.score > 0)
  return (relevant.length > 0 ? relevant : scored)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(item => item.card)
}

function renderVoice(card) {
  const value = field => typeof card[field]?.text === 'string' ? card[field].text : ''
  const evidence = Array.isArray(card.summary?.evidence) ? card.summary.evidence.slice(0, 2)
    : Array.isArray(card.evidence) ? card.evidence.slice(0, 2) : []
  const lines = [
    `【${card.character}】${value('summary')}`,
    `说话长短：${value('speechLength')}；用词：${value('diction')}`,
    `回避方式：${value('avoidance')}；压力下：${value('underPressure')}`,
    `禁用/慎用表达（推断）：${card.forbiddenExpressions?.text ?? ''}`,
  ]
  for (const item of evidence) {
    if (item?.quote) lines.push(`  原书引句（${item.chapterLabel || item.chapterId}）：“${clipText(item.quote, 160)}”`)
  }
  return lines.join('\n')
}

function renderNarrator(voice) {
  const lines = []
  const narratorText = voice.narrator?.summary?.text ?? voice.narrator?.text ?? ''
  const narratorEvidence = Array.isArray(voice.narrator?.summary?.evidence)
    ? voice.narrator.summary.evidence
    : (Array.isArray(voice.narrator?.evidence) ? voice.narrator.evidence : [])
  if (narratorText) lines.push(`叙述者：${narratorText}`)
  for (const item of narratorEvidence.slice(0, 2)) {
    if (item?.quote) lines.push(`  原书引句（${item.chapterLabel || item.chapterId}）：“${clipText(item.quote, 160)}”`)
  }
  for (const [key, label] of [
    ['tone', '口吻'], ['pov', '视角'], ['rhythm', '节奏'], ['humor', '笑点'],
    ['cruelty', '残酷度'], ['romance', '感情线尺度'],
  ]) {
    const values = Array.isArray(voice[key]) ? voice[key].map(item => item.text).filter(Boolean) : []
    if (values.length) lines.push(`${label}：${values.join('；')}`)
  }
  if (Array.isArray(voice.terms) && voice.terms.length) {
    lines.push(`术语：${voice.terms.map(item => `${item.term}=${item.usage}`).join('；')}`)
  }
  return lines.join('\n')
}

const NARRATOR_ASPECTS = Object.freeze([
  ['tone', '口吻'], ['pov', '视角'], ['rhythm', '节奏'], ['humor', '笑点'],
  ['cruelty', '残酷度'], ['romance', '感情线尺度'],
])
const VOICE_CARD_FIELDS = Object.freeze([
  ['summary', '整体声线'], ['speechLength', '说话长短'], ['diction', '用词'],
  ['avoidance', '回避方式'], ['underPressure', '压力下'],
])

function fieldEvidence(value) {
  if (!value || typeof value !== 'object') return []
  if (Array.isArray(value.evidence)) {
    const found = value.evidence.filter(item => textOf(item?.quote) !== '')
    if (found.length) return found
  }
  return []
}

function cardEvidence(card) {
  const summary = Array.isArray(card?.summary?.evidence) ? card.summary.evidence : []
  const direct = Array.isArray(card?.evidence) ? card.evidence : []
  return [...summary, ...direct].filter(item => textOf(item?.quote) !== '')
}

function evidenceLocation(evidence) {
  const first = Array.isArray(evidence) ? evidence[0] : null
  const label = textOf(first?.chapterLabel) ||
    (Number.isInteger(first?.sourceChapterNumber) ? `第${first.sourceChapterNumber}章` : '') ||
    textOf(first?.chapterId)
  return label ? `原书${label}引句` : '原书引句'
}

function sceneOverlapScore(text, focus) {
  const seen = new Set()
  let score = 0
  for (const run of String(text).match(/\p{Script=Han}+/gu) ?? []) {
    for (let index = 0; index < run.length - 1; index += 1) {
      const gram = run.slice(index, index + 2)
      if (seen.has(gram)) continue
      seen.add(gram)
      if (focus.includes(gram)) score += 1
    }
  }
  return score
}

/**
 * Extract at most three scene-relevant writing techniques from the existing
 * S2 narrator/character evidence. No new model call and no invented evidence:
 * a technique is only included when its source observation carries a quote
 * (or a character card carries its evidence-backed fields).
 */
export function buildBookWritingGuide({ voice, voices = [], focus = '', scopeLabel = '' }) {
  const candidates = []
  const seen = new Set()
  const add = ({ kind, character = '', text, evidence, source, priority = 0 }) => {
    const clean = textOf(text)
    if (!clean || !Array.isArray(evidence) || evidence.length === 0) return
    const key = `${kind}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    let score = sceneOverlapScore(clean, focus) + priority
    if (character && focus.includes(character)) score += 5
    candidates.push({
      kind,
      ...(character ? { character } : {}),
      technique: clipText(clean, 240),
      source: `${source}（${evidenceLocation(evidence)}）`,
      score,
      order: candidates.length,
    })
  }
  const narrator = voice?.narrator ?? {}
  const summary = narrator.summary && typeof narrator.summary === 'object' ? narrator.summary : narrator
  for (const [key, label] of NARRATOR_ASPECTS) {
    for (const item of Array.isArray(voice?.[key]) ? voice[key] : []) {
      add({
        kind: 'narration', text: item?.text, evidence: fieldEvidence(item),
        source: `voice.${key}「${label}」`,
      })
    }
  }
  // A broad narrator summary is the fallback, not the default: prefer the
  // shorter evidence-backed rhythm/POV/voice observations when available so
  // the compact guide does not repeat the full narrator section.
  if (!candidates.some(item => item.kind === 'narration')) {
    add({
      kind: 'narration', text: summary?.text, evidence: fieldEvidence(summary),
      source: 'voice.narrator.summary',
    })
  }
  for (const card of Array.isArray(voices) ? voices : []) {
    const character = textOf(card?.character)
    const fallbackEvidence = cardEvidence(card)
    for (const [key, label] of VOICE_CARD_FIELDS) {
      const field = card?.[key]
      if (!field || typeof field !== 'object') continue
      const evidence = fieldEvidence(field)
      add({
        kind: 'dialogue', character, text: field.text,
        evidence: evidence.length ? evidence : fallbackEvidence,
        source: `voice.characterVoices「${character}」.${key}（${label}）`,
      })
    }
  }
  // Dialogue advice is only useful when that character is in the current
  // scene. The caller passes the current chapter's focus, not the whole book.
  const ranked = candidates
    .filter(item => item.kind !== 'dialogue' || focus.includes(item.character))
    .sort((a, b) => b.score - a.score || a.order - b.order)
  const picked = []
  const pick = item => {
    if (item && picked.length < 3 && !picked.includes(item)) picked.push(item)
  }
  // Keep narration and character dialogue as separate, explicitly labelled
  // techniques; then fill with the next most scene-relevant evidence.
  pick(ranked.find(item => item.kind === 'narration'))
  pick(ranked.find(item => item.kind === 'dialogue'))
  for (const item of ranked) pick(item)
  const base = textOf(scopeLabel) || '当前续写场景'
  return picked.map(item => ({
    kind: item.kind,
    ...(item.character ? { character: item.character } : {}),
    scene: item.kind === 'dialogue'
      ? `${base} · ${item.character}在场的对白/反应`
      : `${base} · 旁白叙述`,
    technique: item.technique,
    source: item.source,
  }))
}

function renderWritingGuide(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const lines = [
    '本书写法（只取 1–3 条与当前场景相关、已有原书证据的做法；旁白与人物对白分开，不重复粘贴原句）：',
  ]
  items.forEach((item, index) => {
    const scope = item.kind === 'dialogue' ? `人物对白·${item.character}` : '旁白'
    lines.push(`${index + 1}. [${scope}] 适用场景：${item.scene}；做法：${item.technique}；来源位置：${item.source}`)
  })
  return lines.join('\n')
}

function hasVoiceEvidence(card) {
  const summaryEvidence = Array.isArray(card?.summary?.evidence) ? card.summary.evidence : []
  const directEvidence = Array.isArray(card?.evidence) ? card.evidence : []
  return [...summaryEvidence, ...directEvidence].some(item => textOf(item?.quote) !== '')
}

function keyCharacterNames(brief, facts) {
  const names = new Set()
  const add = name => {
    if (typeof name === 'string' && name.trim()) names.add(name.trim())
  }
  for (const item of brief?.relationships ?? []) {
    for (const name of item.characters ?? []) add(name)
  }
  for (const key of ['characterGoals', 'misunderstandings', 'whoKnowsWhat', 'whereabouts']) {
    for (const item of brief?.[key] ?? []) add(item.character)
  }
  for (const fact of facts ?? []) {
    if (fact?.category === 'relationship' || fact?.category === 'character') add(fact.subject)
  }
  return [...names]
}

function renderEvidenceGaps({
  outline, brief, selectedFacts, selectedVoices, allVoices, openThreads, previous, source,
}) {
  const relationshipItems = Array.isArray(brief.relationships) ? brief.relationships : []
  const relationshipFacts = selectedFacts.filter(fact => fact.category === 'relationship')
  const relationshipIds = [...new Set([
    ...relationshipItems.flatMap(item => item.factIds ?? []),
    ...relationshipFacts.map(fact => fact.id),
  ])]
  const voiceNames = selectedVoices.map(card => card.character).filter(Boolean)
  const allVoiceNames = new Set((allVoices ?? []).map(card => card.character).filter(Boolean))
  const missingVoiceNames = keyCharacterNames(brief, selectedFacts)
    .filter(name => !allVoiceNames.has(name))
  const outlineMissing = ['title', 'goal', 'obstacle', 'turn', 'cost', 'endingBeat']
    .filter(key => !textOf(outline[key]))
  const prior = previous?.text
    ? `第${previous.number}章结尾片段`
    : (source?.text ? `原书${source.chapterLabel ?? source.chapterId}断点结尾` : '')
  const styleSample = source?.text
    ? `原书${source.chapterLabel ?? source.chapterId}结尾`
    : (selectedVoices.some(hasVoiceEvidence) ? '人物声线卡原书引句' : '')
  const missing = []
  if (outlineMissing.length) missing.push(`章纲字段（${outlineMissing.join('、')}）`)
  if (relationshipItems.length === 0 && relationshipFacts.length === 0) missing.push('人物关系')
  if ((allVoices ?? []).length === 0) missing.push('角色口吻卡')
  else if (missingVoiceNames.length) missing.push(`角色口吻卡（缺：${missingVoiceNames.slice(0, 6).join('、')}）`)
  if (!prior) missing.push('近期有效前情')
  if ((openThreads ?? []).length === 0) missing.push('未解伏笔')
  if (!styleSample) missing.push('文风样本')
  const lines = [
    '关键依据与缺口（只列索引，不重复粘贴全文；缺失项不得自行补成已确认事实）：',
    `缺失项（不得自行补成已确认事实）：${missing.length ? missing.join('；') : '无'}`,
    `本章目标：${textOf(outline.goal) ? '已给（见章纲）' : '缺失'}${outlineMissing.length ? `；章纲缺字段：${outlineMissing.join('、')}` : ''}`,
    `人物关系：简报 ${relationshipItems.length} 条；相关原书事实 ${relationshipFacts.length} 条${relationshipIds.length ? `；依据：${relationshipIds.slice(0, 8).join('、')}` : ''}`,
    `角色口吻：${voiceNames.length ? voiceNames.join('、') : '未入上下文'}${missingVoiceNames.length ? `；缺卡：${missingVoiceNames.slice(0, 6).join('、')}` : ''}`,
    `近期有效前情：${prior || '缺失'}${previous?.text && source?.text ? '；原书断点结尾另作文风样本' : ''}`,
    `未解伏笔：${(openThreads ?? []).length} 条${(openThreads ?? []).length ? `；依据：${(openThreads ?? []).slice(0, 8).map(thread => thread.id).filter(Boolean).join('、')}` : ''}`,
    `文风样本：${styleSample || '缺失'}`,
  ]
  return {
    text: lines.join('\n'),
    missing,
  }
}

function pickThreads(threads, focus, limit = 8) {
  const open = Array.isArray(threads.open) ? threads.open : []
  const scored = open.map((thread, index) => {
    const text = `${thread.title ?? ''} ${thread.description ?? ''}`
    let score = 0
    for (const token of focus.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
      if (token.length <= 8 && text.includes(token)) score += 1
    }
    return { thread, index, score }
  }).sort((a, b) => b.score - a.score || a.index - b.index)
  const selected = scored.slice(0, limit).map(item => item.thread)
  const rest = scored.slice(limit).map(item => item.thread.title).filter(Boolean)
  const lines = selected.map(thread => {
    const proof = evidenceLine(thread.evidence)
    return `[${thread.id}] ${thread.kind ?? '线索'}《${thread.title ?? ''}》：${clipText(thread.description ?? '', 260)}${proof ? `；${proof}` : ''}`
  })
  if (rest.length) lines.push(`其余未展开线索标题：${rest.join('；')}`)
  return lines.join('\n')
}

function summarizeArchive(brief, threads, voice) {
  const open = Array.isArray(threads.open) ? threads.open : []
  return [
    `接续位置：${brief.asOf?.nextWriterChapter ?? '未知'}；上章 ${brief.asOf?.lastSourceChapterId ?? '未知'}`,
    `未回收线索 ${open.length} 条；人物声线卡 ${voice.characterVoices?.length ?? 0} 张。`,
  ].join('\n')
}

function clipSection(text, max) {
  if (!text) return ''
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function clampText(text) {
  if (text.length <= S3_MAX_CONTEXT_CHARS) return text
  return `${text.slice(0, S3_MAX_CONTEXT_CHARS - 24)}\n…（上下文已按预算截短）`
}

async function buildBase(options) {
  const { dataRoot, workId, state } = options
  const archives = options.archives ?? await loadS3Archives(dataRoot, workId)
  for (const doc of [archives?.manifest, archives?.truth, archives?.voice, archives?.threads, archives?.brief]) {
    if (doc?.workId !== undefined && doc.workId !== workId) {
      throw new NovelForgeError('s3-archive-changed', '档案属于另一作品。')
    }
  }
  const source = options.sourceBreakpoint ?? await loadSourceBreakpoint(dataRoot, workId, archives)
  const ledger = options.ledger ?? await readLedger(dataRoot, workId)
  if (state?.workId !== undefined && state.workId !== workId) {
    throw new NovelForgeError('s3-archive-changed', '续写状态属于另一作品。')
  }
  if (ledger?.workId !== undefined && ledger.workId !== workId) {
    throw new NovelForgeError('s3-archive-changed', '事实账本属于另一作品。')
  }
  return { archives, source, ledger }
}

async function previousChapterTail(options, chapterNumber) {
  const state = options.state
  if (!state) return { text: '', chapterId: null }
  const previous = state.chapters.find(chapter => chapter.number === chapterNumber - 1)
  const attempt = previous?.attempts?.find(item => item.id === previous.activeAttemptId)
  if (!previous || !attempt?.textFile || attempt.status !== 'complete' || attempt.stage !== 'complete') return { text: '', chapterId: null }
  const raw = await readS3Text(options.dataRoot, options.workId, attempt.textFile)
  return { text: raw.trim().slice(-1400), chapterId: previous.id, number: previous.number }
}

function recentBeats(state, beforeNumber, limit = 3) {
  return state.chapters
    .filter(chapter => chapter.number < beforeNumber && chapter.attempts.some(a => a.id === chapter.activeAttemptId && a.status === 'complete' && a.stage === 'complete'))
    .sort((a, b) => b.number - a.number)
    .slice(0, limit)
    .reverse()
    .map(chapter => `第${chapter.number}章《${chapter.outline?.title ?? chapter.title ?? ''}》：目标=${chapter.outline?.goal ?? ''}；末拍=${chapter.outline?.endingBeat ?? ''}`)
    .join('\n')
}

/**
 * S4 endgame planning needs the decisions already taken in earlier arcs, not
 * only the last three beats. This compact digest is only added for the final
 * arc and stays inside the same 36k context budget.
 */
function arcDigest(state) {
  const arcs = Array.isArray(state?.arcs) ? state.arcs : []
  if (arcs.length === 0) return ''
  return arcs.map(arc => {
    const chapters = (arc.chapters ?? []).map(chapter =>
      `${chapter.number}《${clipText(chapter.title ?? '', 18)}》目标:${clipText(chapter.goal ?? '', 46)}｜末拍:${clipText(chapter.endingBeat ?? '', 46)}`)
      .join('\n')
    return `[${arc.id}] ${clipText(arc.title ?? '', 60)}｜弧目标:${clipText(arc.arcGoal ?? '', 160)}${chapters ? `\n${chapters}` : ''}`
  }).join('\n')
}

/**
 * Context for the arc planner: no chapter outline yet, so it uses the
 * breakpoint brief, selected facts, threads, voice rules and bounded prior
 * generated beats (if any).
 */
export async function buildS3PlanningContext(options) {
  const { state, finale = false } = options
  const writingOptimization = options.writingOptimization !== false
  const { archives, source, ledger } = await buildBase(options)
  const brief = archives.brief
  const threads = threadsWithMemory(archives.threads, state)
  const focus = `${renderBrief(brief)}\n${(threads.open ?? []).map(item => `${item.title} ${item.description}`).join('\n')}`
  const facts = pickFacts(archives.truth, brief, focus, 22)
  const hardAnchors = buildHardAnchors(brief, archives.truth)
  const continuationFacts = pickContinuationFacts(ledger, focus, 20, state, state?.plan?.nextChapterNumber)
  const voices = pickVoices(archives.voice, focus, 4)
  const writingGuide = writingOptimization ? buildBookWritingGuide({
    voice: archives.voice, voices, focus,
    scopeLabel: `续写弧起点第${state?.plan?.nextChapterNumber ?? '—'}章`,
  }) : []
  const previous = await previousChapterTail(options, state?.plan?.nextChapterNumber ?? Number.MAX_SAFE_INTEGER)
  const sections = [
    ['archive-summary', '档案边界', summarizeArchive(brief, threads, archives.voice), 700],
    ['breakpoint-brief', '断点前情（含事实编号与原书依据）', renderBrief(brief), 6500],
    ['selected-facts', '与当前续写弧相关的原书事实（只选相关条目）', renderFacts(facts), 9000],
    ['continuation-facts', '前文章节新增的续写事实（只供连续性核对，不改写原书事实）', renderContinuationFacts(continuationFacts), 2500],
    ['voices', '人物声线卡（带原书引句）', voices.map(renderVoice).join('\n'), 4500],
    ...(finale ? [['arc-history', '已续写弧与逐章节拍（终弧收束专用）', arcDigest(state), 10000]] : []),
    ['narrator', writingGuide.length ? '原书叙述规则与本书写法（只取相关证据，复用既有声线）' : '原书叙述规则',
      [renderWritingGuide(writingGuide), renderNarrator(archives.voice)].filter(Boolean).join('\n'), 2800],
    ['open-threads', finale ? '未回收线索（终弧需要交代）' : '未回收线索',
      pickThreads(threads, focus, finale ? 40 : 8), finale ? 7000 : 3800],
    ['recent-beats', '已续写章节的节拍（不重贴全文）', recentBeats(state, state?.plan?.nextChapterNumber ?? 0), 2600],
    ['original-tail', '断点前原书最后一章的结尾片段（只允许这一段）', source.chapterId
      ? `【${source.chapterLabel ?? source.chapterId}《${source.title ?? ''}》末尾】\n${source.text}`
      : '', 1400],
  ]
  const chunks = sections.map(([key, title, text, max]) => {
    const clipped = clipSection(text, max)
    return clipped ? `<<<${key}>>>\n[${title}]\n${clipped}` : ''
  }).filter(Boolean)
  const text = clampText(chunks.join('\n\n'))
  return {
    text,
    charCount: text.length,
    budget: S3_MAX_CONTEXT_CHARS,
    factIds: facts.map(fact => fact.id),
    hardAnchors,
    continuationFactIds: continuationFacts.map(fact => fact.id),
    voiceCharacters: voices.map(card => card.character),
    openThreadIds: (threads.open ?? []).map(item => item.id),
    finaleContext: Boolean(finale),
    arcDigestIncluded: Boolean(finale && state?.arcs?.length),
    sourceChapterIds: source.sourceChapterIds,
    previousChapterId: previous.chapterId,
    sealedDraftsIncluded: false,
    writingOptimization,
    writingGuide,
    archives,
    source,
  }
}

/**
 * Context for one chapter draft/review. It includes one original breakpoint
 * tail and a generated previous-chapter tail, never a whole original book or
 * another continuation chapter in full.
 */
export async function buildS3ChapterContext(options) {
  const { state, arc, outline } = options
  const writingOptimization = options.writingOptimization !== false
  if (!arc || !outline) throw new NovelForgeError('s3-context-invalid', '章节上下文需要当前弧与章纲。')
  const { archives, source, ledger } = await buildBase(options)
  const brief = archives.brief
  const threads = threadsWithMemory(archives.threads, state)
  const focus = focusTextOf(arc, outline, brief)
  const facts = pickFacts(archives.truth, brief, focus, 24)
  const sourceAnchors = buildHardAnchors(brief, archives.truth)
  const continuationFacts = pickContinuationFacts(ledger, focus, 20, state, outline.number)
  const continuationAnchors = continuationFacts.slice(-10).map(fact => ({
    id: fact.id,
    statement: `${fact.subject} ${fact.predicate} ${fact.object}`,
    status: fact.status,
    quote: clipText(fact.quote, 140),
  }))
  const hardAnchors = [...sourceAnchors, ...continuationAnchors].slice(0, 24)
  const voices = pickVoices(archives.voice, focus, 4)
  const previous = await previousChapterTail(options, outline.number)
  const sceneFocus = [
    arc.title, arc.premise, arc.arcGoal,
    outline.title, outline.goal, outline.obstacle, outline.turn, outline.cost, outline.endingBeat,
    outline.readerPlan?.visible, outline.readerPlan?.deferred, outline.readerPlan?.feeling,
    previous.text,
  ].filter(Boolean).join('\n')
  const writingGuide = writingOptimization ? buildBookWritingGuide({
    voice: archives.voice, voices, focus: sceneFocus,
    scopeLabel: `第${outline.number}章《${clipText(outline.title ?? '', 20)}》`,
  }) : []
  const evidenceGaps = renderEvidenceGaps({
    outline, brief, selectedFacts: facts, selectedVoices: voices,
    allVoices: archives.voice.characterVoices ?? [],
    openThreads: threads.open ?? [], previous, source,
  })
  const arcLines = [
    `续写弧《${arc.title}》第${arc.startChapter}–${arc.endChapter}章：${arc.premise}`,
    `弧目标：${arc.arcGoal}`,
    Number.isInteger(arc.volumeEndChapter) ? `本弧内卷末检查点：第${arc.volumeEndChapter}章` : '本弧不内嵌卷末检查点',
  ]
  const outlineLines = [
    `第${outline.number}章《${outline.title}》`,
    `目标：${outline.goal}`,
    `阻碍：${outline.obstacle}`,
    `转折：${outline.turn}`,
    `代价：${outline.cost}`,
    `末拍：${outline.endingBeat}`,
  ]
  if (writingOptimization && outline.readerPlan && typeof outline.readerPlan === 'object') {
    const plan = outline.readerPlan
    if (textOf(plan.visible)) outlineLines.push(`读者可见（只写可见行为与信息）：${plan.visible}`)
    if (textOf(plan.deferred)) outlineLines.push(`暂缓揭晓（只作不泄底的边界，不用旁白或对白直说）：${plan.deferred}`)
    if (textOf(plan.feeling)) outlineLines.push(`希望读者读完的感受：${plan.feeling}`)
  }
  const previousTail = previous.text && previous.text !== source.text
    ? `【紧邻前情：第${previous.number}章结尾片段（只取结尾，不取全章）】\n${previous.text}`
    : ''
  const sourceTail = source.chapterId && source.text
    ? `【文风样本：${source.chapterLabel ?? source.chapterId}《${source.title ?? ''}》末尾（只学叙述方式，不抄情节）】\n${source.text}`
    : ''
  const sections = [
    ['arc', '当前续写弧', arcLines.join('\n'), 1800],
    ['outline', '本章章纲', outlineLines.join('\n'), 2200],
    ['evidence-gaps', '本章依据与缺口（只列索引，不重复粘贴全文）', evidenceGaps.text, 1800],
    ['breakpoint-brief', '断点前情（含事实编号与原书依据）', renderBrief(brief), 4800],
    ['selected-facts', '相关原书事实（带证据）', renderFacts(facts), 8500],
    ['continuation-facts', '前文章节新增的续写事实（只供连续性核对，不改写原书事实）', renderContinuationFacts(continuationFacts), 2500],
    ['voices', '相关人物声线卡（带原书引句）', voices.map(renderVoice).join('\n'), 4500],
    ['narrator', writingGuide.length ? '原书叙述规则与本书写法（只取相关证据，复用既有声线）' : '原书叙述规则',
      [renderWritingGuide(writingGuide), renderNarrator(archives.voice)].filter(Boolean).join('\n'), 2600],
    ['open-threads', '未回收线索（带原书引句）', pickThreads(threads, focus, 8), 3000],
    ['recent-beats', '最近已写章节的节拍', recentBeats(state, outline.number, 3), 2000],
    ['previous-tail', '紧邻前情（只取上一章结尾，不取全章）', previousTail, 1400],
    ['style-sample', '文风样本（原书断点前最后一章结尾，只学叙述方式）', sourceTail, 1200],
  ]
  const chunks = sections.map(([key, title, text, max]) => {
    const clipped = clipSection(text, max)
    return clipped ? `<<<${key}>>>\n[${title}]\n${clipped}` : ''
  }).filter(Boolean)
  const text = clampText(chunks.join('\n\n'))
  return {
    text,
    charCount: text.length,
    budget: S3_MAX_CONTEXT_CHARS,
    factIds: facts.map(fact => fact.id),
    hardAnchors,
    continuationFactIds: continuationFacts.map(fact => fact.id),
    voiceCharacters: voices.map(card => card.character),
    openThreadIds: (threads.open ?? []).map(item => item.id),
    missingItems: evidenceGaps.missing,
    sourceChapterIds: source.sourceChapterIds,
    previousChapterId: previous.chapterId,
    sealedDraftsIncluded: false,
    writingOptimization,
    writingGuide,
    archives,
    source,
  }
}

export function contextReport(context) {
  return {
    charCount: context.charCount,
    budget: context.budget,
    factIds: context.factIds,
    continuationFactIds: context.continuationFactIds ?? [],
    hardAnchorCount: context.hardAnchors?.length ?? 0,
    voiceCharacters: context.voiceCharacters,
    openThreadCount: context.openThreadIds.length,
    sourceChapterIds: context.sourceChapterIds,
    previousChapterId: context.previousChapterId,
    finaleContext: context.finaleContext === true,
    arcDigestIncluded: context.arcDigestIncluded === true,
    missingItems: context.missingItems ?? [],
    sealedDraftsIncluded: context.sealedDraftsIncluded,
    writingOptimization: context.writingOptimization === true,
    writingGuideCount: Array.isArray(context.writingGuide) ? context.writingGuide.length : 0,
  }
}
