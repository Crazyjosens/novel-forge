/**
 * S3 schemas and deterministic text checks.
 *
 * The model proposes arcs, reviews, patches and new facts. This module keeps
 * those proposals narrow: chapter identity is assigned by the engine, findings
 * must quote the draft, patches must match one exact passage, and facts must
 * point at an exact slice of the generated chapter.
 */
import { createHash } from 'node:crypto'
import { NovelForgeError } from './errors.js'
import { FACT_CATEGORIES, locateQuote } from './s2-schema.js'

export const S3_SCHEMA_VERSION = 1
export const DEFAULT_ARC_LENGTH = 20
export const DEFAULT_CHECKPOINT_EVERY = 20
export const MAX_PATCH_ROUNDS = 2
export const MIN_DRAFT_CHARS = 800
export const S3_MAX_CONTEXT_CHARS = 36000
export const S3_ARC_FIELDS = Object.freeze([
  'id', 'title', 'premise', 'arcGoal', 'startChapter', 'endChapter',
  'volumeEndChapter', 'chapters',
])
export const S3_CHAPTER_FIELDS = Object.freeze([
  'number', 'title', 'goal', 'obstacle', 'turn', 'cost', 'endingBeat', 'readerPlan',
])
export const S3_REVIEW_KINDS = Object.freeze([
  'bad_draft', 'continuity', 'narrative', 'human_touch',
])
export const S3_REVIEW_SEVERITIES = Object.freeze(['blocking', 'important', 'minor'])
export const S3_PATCH_FIELDS = Object.freeze(['find', 'replace', 'reason', 'findingIds'])

const META_PATTERNS = [
  { re: /作为(?:一个)?(?:AI|人工智能|语言模型)/i, issue: '出现模型身份/元文本。' },
  { re: /以下是(?:第[^\n]{0,20}章|本章|续写|完整章节|正文)/u, issue: '出现“以下是正文”式元文本。' },
  { re: /^\s*```/mu, issue: '出现 Markdown 代码围栏。' },
  { re: /^\s*#{1,6}\s+/mu, issue: '出现 Markdown 标题。' },
  { re: /(?:TODO|TBD|PLACEHOLDER|待补充|待续写|此处省略|此处略过)/iu, issue: '出现占位符或待补标记。' },
  { re: /\{\{[^{}\n]+\}\}/u, issue: '出现模板占位符。' },
  { re: /<<<[^>\n]+>>>/u, issue: '出现提示词分隔标记。' },
  { re: /^\s*(?:本章目标|写作要求|审读意见|修改说明|注[:：])\s*/mu, issue: '出现写作说明/审读意见等非正文内容。' },
]
const KIND_ALIASES = new Map([
  ['bad_draft', 'bad_draft'], ['format', 'bad_draft'], ['格式', 'bad_draft'], ['坏稿', 'bad_draft'],
  ['continuity', 'continuity'], ['coherence', 'continuity'], ['连贯性', 'continuity'], ['连贯', 'continuity'],
  ['narrative', 'narrative'], ['story', 'narrative'], ['叙事', 'narrative'],
  ['human_touch', 'human_touch'], ['human', 'human_touch'], ['人味', 'human_touch'],
  ['deviation', 'deviation'], ['major_deviation', 'deviation'], ['direction', 'deviation'],
  ['偏离', 'deviation'], ['重大偏离', 'deviation'], ['方向偏离', 'deviation'],
])
const SEVERITY_ALIASES = new Map([
  ['blocking', 'blocking'], ['critical', 'blocking'], ['严重', 'blocking'], ['阻断', 'blocking'],
  ['important', 'important'], ['major', 'important'], ['重要', 'important'],
  ['minor', 'minor'], ['low', 'minor'], ['轻微', 'minor'], ['建议', 'minor'],
])

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function requiredText(value, label, max = 2000) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new NovelForgeError('s3-invalid-model-output', `${label} 不能为空。`)
  }
  const text = value.trim()
  if (text.length > max) {
    throw new NovelForgeError('s3-invalid-model-output', `${label} 过长（上限 ${max} 字符）。`)
  }
  return text
}

function optionalText(value, max = 2000) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function optionalReaderPlanText(value, max = 500) {
  if (typeof value === 'string') return value.trim().slice(0, max)
  if (Array.isArray(value)) {
    return value
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.trim())
      .join('；')
      .slice(0, max)
  }
  return ''
}

/**
 * readerPlan is optional. A malformed optional field is ignored so old arc
 * plans (and models that omit it) keep the original planning path without a
 * retry or a hard failure.
 */
function normalizeReaderPlan(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const plan = {
    visible: optionalReaderPlanText(value.visible ?? value.whatReadersSee),
    deferred: optionalReaderPlanText(value.deferred ?? value.heldBack),
    feeling: optionalReaderPlanText(value.feeling ?? value.desiredFeeling),
  }
  const result = {}
  for (const key of ['visible', 'deferred', 'feeling']) {
    if (plan[key]) result[key] = plan[key]
  }
  return Object.keys(result).length ? result : null
}

/**
 * Normalize a planner response. The engine owns the chapter numbers so a
 * planner typo cannot create a gap or overlap at the checkpoint boundary.
 */
export function normalizeArcPlan(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NovelForgeError('s3-invalid-arc', '续写弧规划必须是 JSON 对象。')
  }
  const startChapter = Number.isInteger(options.startChapter) ? options.startChapter : null
  const chapterCount = Number.isInteger(options.chapterCount) ? options.chapterCount : DEFAULT_ARC_LENGTH
  if (!Number.isInteger(startChapter) || startChapter < 1 || chapterCount < 1 || chapterCount > 100) {
    throw new NovelForgeError('s3-invalid-arc', '续写弧规划缺少合法的起章或长度。')
  }
  const items = Array.isArray(raw.chapters) ? raw.chapters : []
  if (items.length !== chapterCount) {
    throw new NovelForgeError('s3-invalid-arc', `续写弧必须恰好规划 ${chapterCount} 章。`, { actual: items.length })
  }
  const chapters = items.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new NovelForgeError('s3-invalid-arc', `第 ${index + 1} 个章纲不是对象。`)
    }
    const outline = {
      number: startChapter + index,
      title: requiredText(item.title, `第 ${startChapter + index} 章标题`, 120),
      goal: requiredText(item.goal, `第 ${startChapter + index} 章目标`, 1000),
      obstacle: requiredText(item.obstacle, `第 ${startChapter + index} 章阻碍`, 1000),
      turn: requiredText(item.turn, `第 ${startChapter + index} 章转折`, 1000),
      cost: requiredText(item.cost, `第 ${startChapter + index} 章代价`, 1000),
      endingBeat: requiredText(item.endingBeat, `第 ${startChapter + index} 章末拍`, 1000),
    }
    const readerPlan = normalizeReaderPlan(item.readerPlan)
    if (readerPlan) outline.readerPlan = readerPlan
    return outline
  })
  const endChapter = startChapter + chapterCount - 1
  let volumeEndChapter = null
  if (Number.isInteger(raw.volumeEndChapter)) {
    if (raw.volumeEndChapter >= startChapter && raw.volumeEndChapter <= endChapter) volumeEndChapter = raw.volumeEndChapter
  }
  return {
    title: requiredText(raw.title, '续写弧标题', 200),
    premise: requiredText(raw.premise, '续写弧前提', 2000),
    arcGoal: requiredText(raw.arcGoal, '续写弧目标', 2000),
    startChapter,
    endChapter,
    volumeEndChapter,
    chapters,
  }
}

function firstMatchIssue(text, re, issue, index) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  const match = new RegExp(re.source, flags).exec(text)
  if (!match) return null
  const offset = match.index
  return {
    id: `det-${index}`,
    kind: 'bad_draft',
    severity: 'blocking',
    quote: text.slice(offset, Math.min(text.length, offset + Math.max(1, match[0].length))).slice(0, 160),
    quoteOffset: offset,
    issue,
    suggestion: '删除或改写这一处非正文/格式残留后保持其余正文不动。',
  }
}

/**
 * Deterministic bad-draft checks. These do not judge literary quality and do
 * not use a score; every issue points to an exact slice of the draft.
 */
export function checkDraftFormat(text) {
  const raw = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : ''
  const trimmed = raw.trim()
  const issues = []
  const add = (kind, issue, quote, offset, suggestion, severity = 'blocking') => {
    issues.push({
      id: `det-${issues.length + 1}`,
      kind: 'bad_draft',
      severity,
      quote: quote || trimmed.slice(-80),
      quoteOffset: Math.max(0, Number.isInteger(offset) ? offset : Math.max(0, raw.length - (quote || trimmed.slice(-80)).length)),
      issue,
      suggestion,
    })
  }
  if (trimmed === '') {
    add('empty', '正文为空。', '', 0, '重新生成完整章节。')
    return { ok: false, issues, stats: { charCount: 0, paragraphCount: 0 } }
  }
  if (trimmed.length < MIN_DRAFT_CHARS) {
    add('too-short', `正文只有 ${trimmed.length} 字符，疑似截断或未写完。`, trimmed.slice(-80),
      Math.max(0, raw.indexOf(trimmed.slice(-80))), `补全章节至至少 ${MIN_DRAFT_CHARS} 字符。`)
  }
  if (!/[。！？…?!.”’」』）】]$/u.test(trimmed) || /[，、：；“‘「『(（]$/u.test(trimmed)) {
    const quote = trimmed.slice(-80)
    add('truncated', '章节末尾停在未完成的句子/引语中，疑似截断。', quote,
      Math.max(0, raw.lastIndexOf(quote)), '补完结尾动作或对白，不留悬空句子。')
  }
  const unresolvedQuotes = [
    ['“', '”', '中文双引号'],
    ['「', '」', '直角引号'],
    ['『', '』', '双直角引号'],
  ]
  for (const [left, right, label] of unresolvedQuotes) {
    if ((raw.split(left).length - 1) !== (raw.split(right).length - 1)) {
      const quote = trimmed.slice(-80)
      add('dialogue-unclosed', `${label}数量不配对，疑似引语损坏。`, quote, Math.max(0, raw.lastIndexOf(quote)),
        '补齐或调整引号，保持原意不变。')
    }
  }
  for (const pattern of META_PATTERNS) {
    const found = firstMatchIssue(raw, pattern.re, pattern.issue, issues.length + 1)
    if (found) issues.push(found)
  }
  const seen = new Map()
  const paragraphRe = /\S(?:[\s\S]*?\S)?(?=\n{2,}|$)/gu
  for (const match of raw.matchAll(paragraphRe)) {
    const paragraph = match[0].trim()
    if (paragraph.length < 30) continue
    const key = paragraph.replace(/\s+/gu, '')
    if (seen.has(key)) {
      add('repeated-paragraph', '出现重复段落。', paragraph.slice(0, 120), match.index,
        '删除重复段落，只保留必要的一次，或改写成推进情节的新内容。')
    } else {
      seen.set(key, match.index)
    }
  }
  return {
    ok: issues.length === 0,
    issues,
    stats: {
      charCount: trimmed.length,
      paragraphCount: raw.split(/\n+/u).map(part => part.trim()).filter(Boolean).length,
    },
  }
}

function normalizeKind(value) {
  const key = String(value ?? '').trim().toLowerCase()
  return KIND_ALIASES.get(key) ?? KIND_ALIASES.get(String(value ?? '').trim()) ?? null
}

function normalizeSeverity(value) {
  const key = String(value ?? '').trim().toLowerCase()
  return SEVERITY_ALIASES.get(key) ?? SEVERITY_ALIASES.get(String(value ?? '').trim()) ?? 'important'
}

/**
 * Keep only review findings that point at text actually present in the draft.
 * Numeric scores are deliberately ignored: reviews list locatable problems,
 * never a score.
 */
export function normalizeReviewResult(raw, text) {
  if (!raw || Array.isArray(raw) || !Array.isArray(raw.findings) || raw.findings.length > 40)
    throw new NovelForgeError('s3-invalid-model-json', '审查结果缺少合法 findings 数组。')
  const items = raw.findings
  const findings = []
  const rejected = []
  for (const item of items.slice(0, 40)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      rejected.push({ reason: 'not-object' })
      continue
    }
    const kind = normalizeKind(item.kind ?? item.type)
    const quote = typeof item.quote === 'string' ? item.quote.trim() : ''
    const issue = optionalText(item.issue ?? item.problem ?? item.description, 1000)
    const offset = quote ? text.indexOf(quote) : -1
    if (!kind) { rejected.push({ reason: 'unknown-kind', quote: quote.slice(0, 80) }); continue }
    if (quote.length < 2 || offset < 0) { rejected.push({ reason: 'quote-not-found', quote: quote.slice(0, 80) }); continue }
    if (!issue) { rejected.push({ reason: 'missing-issue', quote: quote.slice(0, 80) }); continue }
    findings.push({
      id: optionalText(item.id, 80) || `rev-${findings.length + 1}`,
      kind,
      severity: normalizeSeverity(item.severity),
      quote,
      quoteOffset: offset,
      issue,
      suggestion: optionalText(item.suggestion ?? item.fix, 1000),
    })
  }
  // Reader notes are optional suggestions, separate from findings and from
  // rejected findings. Invalid/missing readerNotes never fail the review and
  // never trigger a retry or a patch.
  const readerNotes = []
  if (Array.isArray(raw.readerNotes)) {
    for (const item of raw.readerNotes.slice(0, 10)) {
      if (readerNotes.length >= 2) break
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const quote = typeof item.quote === 'string' ? item.quote.trim() : ''
      const offset = quote ? text.indexOf(quote) : -1
      const impact = optionalText(item.impact ?? item.readingImpact ?? item.effect, 600)
      const suggestion = optionalText(item.suggestion ?? item.fix, 600)
      if (quote.length < 2 || offset < 0 || !impact || !suggestion) continue
      readerNotes.push({
        id: optionalText(item.id, 80) || `rn-${readerNotes.length + 1}`,
        quote,
        quoteOffset: offset,
        impact,
        suggestion,
      })
    }
  }
  return { findings, rejected, readerNotes }
}

export function dedupeFindings(findings) {
  const seen = new Set()
  const result = []
  for (const finding of findings) {
    const key = `${finding.kind}\u0000${finding.quote}\u0000${finding.issue}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...finding, id: `f-${result.length + 1}` })
  }
  return result
}

function patchError(message, details = {}) {
  return new NovelForgeError('s3-invalid-patch', message, details)
}

/**
 * Validate targeted find/replace patches against the original chapter.
 * Patches must identify one exact, non-overlapping passage each; the whole
 * chapter can never be replaced through this path.
 */
export function validateTargetedPatches(raw, originalText, options = {}) {
  if (options.parentSha256 && sha256(String(originalText)) !== options.parentSha256) throw patchError('底稿摘要已变化。')
  if (Number.isInteger(options.round) && options.round >= MAX_PATCH_ROUNDS) throw patchError('达到两轮上限。')
  const protectedRanges = options.protectedRanges ?? []
  if (!Array.isArray(protectedRanges) || protectedRanges.some(r => !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.end <= r.start || r.end > String(originalText).length)) throw patchError('作者保护范围无效。')
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.patches) ? raw.patches : null)
  if (!Array.isArray(list) || list.length === 0) throw patchError('补丁回复没有非空 patches。')
  if (list.length > 12) throw patchError('单轮补丁数量过多（上限 12）。')
  const text = String(originalText ?? '')
  if (!text.trim()) throw patchError('不能对空稿应用补丁。')
  const range = []
  for (const [index, item] of list.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw patchError(`第 ${index + 1} 个补丁不是对象。`)
    const find = typeof item.find === 'string' ? item.find : ''
    const replace = typeof item.replace === 'string' ? item.replace : ''
    const reason = optionalText(item.reason, 800)
    if (!find || find === replace) throw patchError(`第 ${index + 1} 个补丁的 find/replace 无效。`)
    if (find.length > 1600) throw patchError(`第 ${index + 1} 个补丁的定位片段过长。`)
    const first = text.indexOf(find)
    if (first < 0) throw patchError(`第 ${index + 1} 个补丁的 find 不在当前正文中。`, { find: find.slice(0, 80) })
    if (text.indexOf(find, first + 1) >= 0) throw patchError(`第 ${index + 1} 个补丁的 find 不唯一。`, { find: find.slice(0, 80) })
    const end = first + find.length
    if (end > text.length || first < 0) throw patchError(`第 ${index + 1} 个补丁位置非法。`)
    if (replace.length > Math.max(800, find.length * 4 + 300)) throw patchError(`第 ${index + 1} 个补丁的替换内容过大，不是定向补丁。`)
    if (protectedRanges.some(r => first < r.end && end > r.start)) throw patchError('补丁触及作者保护范围。')
    if (range.some(other => first < other.end && end > other.offset)) throw patchError(`第 ${index + 1} 个补丁与其它补丁重叠。`)
    range.push({
      find, replace, reason,
      findingIds: Array.isArray(item.findingIds) ? item.findingIds.map(String).slice(0, 8) : [],
      offset: first, end,
    })
  }
  const totalFind = range.reduce((sum, item) => sum + item.find.length, 0)
  const maxTargeted = Math.max(300, Math.floor(text.length * 0.35))
  if (totalFind >= text.length || totalFind > maxTargeted) {
    throw patchError('补丁覆盖原文比例过大；必须改为更小的定向修改。', { totalFind, maxTargeted })
  }
  return range.sort((a, b) => a.offset - b.offset)
}

export function applyTargetedPatches(raw, originalText, options = {}) {
  const patches = validateTargetedPatches(raw, originalText, options)
  const text = String(originalText)
  let updated = text
  for (const patch of [...patches].sort((a, b) => b.offset - a.offset)) {
    updated = updated.slice(0, patch.offset) + patch.replace + updated.slice(patch.end)
  }
  return {
    text: updated,
    patches,
    appliedCount: patches.length,
    changedChars: patches.reduce((sum, item) => sum + Math.abs(item.replace.length - item.find.length), 0),
  }
}

/**
 * Normalize facts extracted from a generated chapter. Every admitted fact
 * stores a verbatim quote and offset from that chapter, and is explicitly
 * marked as continuation-origin (never as an S2 original-book fact).
 */
export function normalizeContinuationFacts(raw, options = {}) {
  if (!raw || Array.isArray(raw) || !Array.isArray(raw.facts) || raw.facts.length > 20)
    throw new NovelForgeError('s3-invalid-model-json', '事实结果缺少合法 facts 数组。')
  const list = raw.facts
  const text = String(options.text ?? '')
  const chapterId = requiredText(options.chapterId, 'chapterId', 64)
  const chapterNumber = Number.isInteger(options.chapterNumber) ? options.chapterNumber : null
  let number = Number.isInteger(options.idStart) ? options.idStart : 1
  const facts = []
  const rejected = []
  for (const item of list.slice(0, 20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { rejected.push({ reason: 'not-object' }); continue }
    const category = FACT_CATEGORIES.includes(item.category) ? item.category : null
    const subject = optionalText(item.subject, 120)
    const predicate = optionalText(item.predicate, 200)
    const object = optionalText(item.object, 1200)
    const status = item.status === '明说' || item.status === '推断' ? item.status : null
    const quote = typeof item.quote === 'string' ? item.quote.trim() : ''
    if (!category || !subject || !predicate || !object || !status || !quote) {
      rejected.push({ reason: 'missing-field', subject, quote: quote.slice(0, 80) })
      continue
    }
    const found = locateQuote(text, quote, { max: 300 })
    if (!found) { rejected.push({ reason: 'quote-not-found', subject, quote: quote.slice(0, 80) }); continue }
    facts.push({
      id: `cf-${String(number).padStart(4, '0')}`,
      origin: 'continuation',
      category, subject, predicate, object, status,
      sourceChapter: chapterId,
      sourceChapterNumber: chapterNumber,
      quote: found.quote,
      quoteOffset: found.quoteOffset,
      evidence: [{
        chapterId,
        chapterNumber,
        quote: found.quote,
        quoteOffset: found.quoteOffset,
        sourceType: 'generated_chapter',
      }],
      active: true,
    })
    number += 1
  }
  return { facts, rejected, nextNumber: number }
}

export function computeBatchRange(arc, startChapter, checkpointEvery = DEFAULT_CHECKPOINT_EVERY) {
  if (!arc || !Number.isInteger(arc.endChapter)) throw new NovelForgeError('s3-invalid-batch', '缺少续写弧信息。')
  const start = Number.isInteger(startChapter) ? startChapter : arc.startChapter
  if (!Number.isInteger(start) || start < arc.startChapter || start > arc.endChapter) {
    throw new NovelForgeError('s3-invalid-batch', '批次起章不在当前续写弧内。')
  }
  const every = Number.isInteger(checkpointEvery) && checkpointEvery >= 1 ? checkpointEvery : DEFAULT_CHECKPOINT_EVERY
  let end = Math.min(arc.endChapter, start + every - 1)
  if (Number.isInteger(arc.volumeEndChapter) && arc.volumeEndChapter >= start) {
    end = Math.min(end, arc.volumeEndChapter)
  }
  return { startChapter: start, endChapter: end, chapterCount: end - start + 1 }
}
