/**
 * S2 truth/voice extraction shapes and evidence normalisation.
 *
 * Every stored item is anchored to a short, verbatim substring of a source
 * chapter. The extractor accepts quotes with cosmetic whitespace differences
 * (and a safe ellipsis split), but it never invents a quote and never rewrites
 * the source. Anything that cannot be located is returned as `rejected` and
 * is not admitted to the truth store.
 */
import { createHash } from 'node:crypto'
import { NovelForgeError } from './errors.js'

export const S2_SCHEMA_VERSION = 1

export const TRUTH_STATUS = Object.freeze({
  EXPLICIT: '明说',
  INFERRED: '推断',
  CONTRADICTION: '矛盾',
})

export const FACT_CATEGORIES = Object.freeze([
  'character',
  'relationship',
  'ability',
  'item',
  'location',
  'state',
  'knowledge',
  'obligation',
  'health_deadline',
])

export const FACT_STATUSES = Object.freeze([TRUTH_STATUS.EXPLICIT, TRUTH_STATUS.INFERRED])
export const THREAD_KINDS = Object.freeze(['伏笔', '承诺', '悬念'])
export const THREAD_STATES = Object.freeze(['open', 'resolved'])
export const VOICE_ASPECTS = Object.freeze([
  '叙述者口吻',
  '视角规则',
  '节奏',
  '术语',
  '笑点尺度',
  '残酷度',
  '感情线尺度',
])
export const VOICE_DIMENSIONS = Object.freeze([
  '说话长短',
  '用词',
  '回避方式',
  '压力下的变化',
  '禁用表达',
  '其他声线特征',
])
export const VOICE_DIMENSION_KEYS = Object.freeze([
  'speechLength',
  'diction',
  'avoidance',
  'underPressure',
  'forbiddenExpressions',
])

/**
 * Main-character roster from the deterministic S1 name frequencies. It is a
 * prompt hint only: a card is required only for a roster member with actual
 * voice evidence in this extraction.
 */
export const MAIN_CHARACTERS = Object.freeze([
  '沈轩', '苏颜倾', '安沐', '苏晴', '林嫣', '叶成', '沈月', '苏荭',
])

export const TRUTH_FACT_FIELDS = Object.freeze([
  'id', 'category', 'subject', 'predicate', 'object',
  'sourceChapter', 'sourceChapterNumber', 'quote', 'quoteOffset', 'status', 'evidence',
])

export const VOICE_FIELDS = Object.freeze([
  'narrator', 'tone', 'pov', 'rhythm', 'terms', 'humor', 'cruelty', 'romance',
  'characterVoices', 'quotes',
])

const WHITESPACE_RE = /[\s\u200b-\u200f\ufeff\u2060]/u
const ELLIPSIS_SPLIT_RE = /(?:……|…|\.{3,})/u
const SURROUNDING_QUOTES_RE = /^[“”"'‘’「」『』]+|[“”"'‘’「」『』]+$/gu

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function normalizeForCompare(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\s\u200b-\u200f\ufeff\u2060]/gu, '')
    .toLowerCase()
}

export function clipText(value, max = 500) {
  const text = String(value ?? '').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function compactQuote(quote) {
  return quote.replace(/[\s\u200b-\u200f\ufeff\u2060]/gu, '')
}

function findWithWhitespace(raw, quote) {
  const direct = raw.indexOf(quote)
  if (direct >= 0) return { quote, quoteOffset: direct, repaired: false }
  const compact = []
  const positions = []
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (!WHITESPACE_RE.test(char)) {
      compact.push(char)
      positions.push(index)
    }
  }
  const needle = compactQuote(quote)
  if (needle.length < 4) return null
  const found = compact.join('').indexOf(needle)
  if (found < 0) return null
  const start = positions[found]
  const end = positions[found + needle.length - 1] + 1
  return { quote: raw.slice(start, end), quoteOffset: start, repaired: true }
}

/**
 * Locate a short verbatim quote inside a chapter's raw text.
 * Returns the exact slice (with original whitespace/punctuation) and its
 * UTF-16 offset, or null when no faithful slice can be located.
 */
export function locateQuote(raw, value, options = {}) {
  if (typeof raw !== 'string' || typeof value !== 'string') return null
  const min = Number.isInteger(options.min) ? options.min : 4
  const max = Number.isInteger(options.max) ? options.max : 160
  let candidate = value.replace(/\r\n/g, '\n').trim()
  if (!candidate) return null
  const attempts = [candidate]
  const stripped = candidate.replace(SURROUNDING_QUOTES_RE, '').trim()
  if (stripped && stripped !== candidate) attempts.push(stripped)
  for (const attempt of attempts) {
    if (compactQuote(attempt).length < min || compactQuote(attempt).length > max) continue
    const found = findWithWhitespace(raw, attempt)
    if (found) return found
  }
  // A model sometimes writes "前半句……后半句" as one quote. An ellipsis is
  // not verbatim evidence, so try each contiguous fragment separately; only
  // the exact fragment is ever stored.
  const fragments = candidate.split(ELLIPSIS_SPLIT_RE).map(part => part.trim()).filter(Boolean)
  for (const fragment of fragments.sort((a, b) => b.length - a.length)) {
    const cleaned = fragment.replace(SURROUNDING_QUOTES_RE, '').trim()
    if (compactQuote(cleaned).length < Math.max(min, 6) || compactQuote(cleaned).length > max) continue
    const found = findWithWhitespace(raw, cleaned)
    if (found) return { ...found, repaired: 'ellipsis' }
  }
  return null
}

/**
 * Resolve one quote against one chapter row. The chapter object uses the
 * shape returned by `buildProductionContext`.
 */
export function evidenceFromQuote(chapter, quote) {
  if (!chapter || typeof chapter !== 'object') return null
  const found = locateQuote(chapter.raw, quote)
  if (!found) return null
  return {
    chapterId: chapter.chapterId,
    sequence: chapter.sequence,
    sourceChapterNumber: chapter.sourceChapterNumber,
    chapterLabel: chapter.chapterLabel,
    quote: found.quote,
    quoteOffset: found.quoteOffset,
  }
}

function isBatchArrayShape(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    ['facts', 'threads', 'voiceObservations', 'characterVoiceQuotes', 'contradictions', 'uncertainties']
      .some(key => Array.isArray(value[key]))
}

function unwrapBatchResult(raw) {
  if (isBatchArrayShape(raw)) return raw
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of ['result', 'data', 'extraction']) {
      if (isBatchArrayShape(raw[key])) return raw[key]
    }
    // An empty object can be a legitimate "nothing new in this batch" answer.
    if (Object.keys(raw).length === 0) return raw
  }
  throw new NovelForgeError('invalid-s2-batch-result', '模型输出不是 S2 批次结果对象。')
}

function arrayField(source, key) {
  const value = source[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new NovelForgeError('invalid-s2-batch-result', `模型输出字段 ${key} 不是数组。`)
  }
  return value
}

function textField(value, max = 500) {
  if (typeof value !== 'string') return ''
  return clipText(value, max)
}

/**
 * Validate and normalise one raw model batch result against the chapters in
 * that batch. Items with missing/unlocatable evidence are returned separately
 * and never enter the truth store.
 */
export function normalizeBatchResult(raw, options = {}) {
  const data = unwrapBatchResult(raw)
  const chapters = Array.isArray(options.batchChapters) ? options.batchChapters : []
  const chapterMap = new Map(chapters.map(chapter => [chapter.chapterId, chapter]))
  const result = {
    facts: [],
    threads: [],
    voiceObservations: [],
    characterVoiceQuotes: [],
    contradictions: [],
    uncertainties: [],
  }
  const rejected = []
  const reject = (kind, index, reason, item) => {
    rejected.push({
      kind,
      index,
      reason,
      chapterId: typeof item?.chapterId === 'string' ? item.chapterId : undefined,
      quote: typeof item?.quote === 'string' ? clipText(item.quote, 240) : undefined,
    })
  }
  const resolve = (item, fieldChapter = 'chapterId', fieldQuote = 'quote') => {
    const chapter = chapterMap.get(item[fieldChapter])
    if (!chapter) return null
    const evidence = evidenceFromQuote(chapter, item[fieldQuote])
    return evidence
  }

  arrayField(data, 'facts').forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('fact', index, 'not-object', item); return
    }
    const category = textField(item.category, 40)
    const subject = textField(item.subject, 120)
    const predicate = textField(item.predicate, 120)
    const object = textField(item.object, 600)
    const status = textField(item.status, 10)
    const evidence = resolve(item)
    if (!FACT_CATEGORIES.includes(category)) { reject('fact', index, 'bad-category', item); return }
    if (!subject || !predicate || !object) { reject('fact', index, 'missing-fields', item); return }
    if (!FACT_STATUSES.includes(status)) { reject('fact', index, 'bad-status', item); return }
    if (!evidence) { reject('fact', index, 'quote-not-found', item); return }
    result.facts.push({ category, subject, predicate, object, status, evidence })
  })

  arrayField(data, 'threads').forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('thread', index, 'not-object', item); return
    }
    const kind = textField(item.kind, 20)
    const state = textField(item.state ?? item.status, 20) || 'open'
    const description = textField(item.description, 600)
    const evidence = resolve(item)
    if (!THREAD_KINDS.includes(kind)) { reject('thread', index, 'bad-kind', item); return }
    if (!THREAD_STATES.includes(state)) { reject('thread', index, 'bad-state', item); return }
    if (!description) { reject('thread', index, 'missing-description', item); return }
    if (!evidence) { reject('thread', index, 'quote-not-found', item); return }
    result.threads.push({ kind, state, description, evidence })
  })

  arrayField(data, 'voiceObservations').forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('voiceObservation', index, 'not-object', item); return
    }
    const aspect = textField(item.aspect, 40)
    const observation = textField(item.observation, 700)
    const evidence = resolve(item)
    if (!VOICE_ASPECTS.includes(aspect)) { reject('voiceObservation', index, 'bad-aspect', item); return }
    if (!observation) { reject('voiceObservation', index, 'missing-observation', item); return }
    if (!evidence) { reject('voiceObservation', index, 'quote-not-found', item); return }
    result.voiceObservations.push({ aspect, observation, evidence })
  })

  arrayField(data, 'characterVoiceQuotes').forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('characterVoiceQuote', index, 'not-object', item); return
    }
    const character = textField(item.character, 80)
    const aspect = textField(item.aspect, 40) || '其他声线特征'
    const observation = textField(item.observation, 700)
    const evidence = resolve(item)
    if (!character) { reject('characterVoiceQuote', index, 'missing-character', item); return }
    if (!VOICE_DIMENSIONS.includes(aspect)) { reject('characterVoiceQuote', index, 'bad-aspect', item); return }
    if (!observation) { reject('characterVoiceQuote', index, 'missing-observation', item); return }
    if (!evidence) { reject('characterVoiceQuote', index, 'quote-not-found', item); return }
    result.characterVoiceQuotes.push({ character, aspect, observation, evidence })
  })

  arrayField(data, 'contradictions').forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('contradiction', index, 'not-object', item); return
    }
    const description = textField(item.description, 700)
    const rawEvidence = Array.isArray(item.evidence) ? item.evidence : []
    const evidence = []
    for (const entry of rawEvidence) {
      if (!entry || typeof entry !== 'object') continue
      const resolved = resolve(entry)
      if (resolved) evidence.push(resolved)
    }
    if (!description) { reject('contradiction', index, 'missing-description', item); return }
    if (evidence.length < 2) { reject('contradiction', index, 'insufficient-evidence', item); return }
    result.contradictions.push({ description, evidence })
  })

  arrayField(data, 'uncertainties').forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('uncertainty', index, 'not-object', item); return
    }
    const description = textField(item.description, 700)
    const evidence = resolve(item)
    if (!description) { reject('uncertainty', index, 'missing-description', item); return }
    if (!evidence) { reject('uncertainty', index, 'quote-not-found', item); return }
    result.uncertainties.push({ description, evidence })
  })

  return { result, rejected }
}
