/**
 * S1 private-book import, immutable chapter table, deterministic stats and
 * sealed legacy drafts.
 *
 * This module never calls a model or the network. It only reads the supplied
 * source/draft paths and writes inside the independent novel-forge data root.
 */
import { createHash } from 'node:crypto'
import { chmod, readFile, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import {
  assertSafeId,
  resolveInside,
  versionFileName,
  versionRel,
  workDir,
} from './paths.js'
import { WORK_TYPES, assertWorkType } from './publication.js'
import { WORK_FORMAT_VERSION, readWorkRecord, validateWorkRecord } from './store.js'
import { commitFiles, recoverTransactions } from './transaction.js'

export const SOURCE_FORMAT_VERSION = 1
export const SEALED_DRAFT_FORMAT_VERSION = 1
export const DEFAULT_PRIVATE_WORK_ID = 'w-nvzun-private'
export const DEFAULT_NEXT_CHAPTER = 473
export const DEFAULT_SEALED_DRAFT_COUNT = 10

export const DEFAULT_CHARACTER_TERMS = Object.freeze([
  '沈轩', '苏颜倾', '颜倾', '苏荭', '安沐', '丁丽', '林嫣', '苏晴',
  '沈月', '周钰文', '叶成', '沈国英', '郑慧',
])
export const DEFAULT_ADDRESS_TERMS = Object.freeze([
  '姐', '妈', '爸', '母父', '伯母', '老婆', '老公', '主人', '老板',
  '苏总', '沈总', '老师', '学姐', '师妹',
])

export const PRODUCTION_INPUT_WHITELIST = Object.freeze([
  'source/source-manifest.json',
  'source/001.txt',
  'source/chapters.jsonl',
  'source/stats.json',
])

const HEADING_RE = /^第([零〇一二三四五六七八九十百千万两0-9]+)章[ \t\u3000]*(.*)$/
const CHAPTER_PREFIX_RE = /^第[零〇一二三四五六七八九十百千万两0-9]+章/
const VISIBLE_IGNORE_RE = /[\s\u200b-\u200f\ufeff\u2060]/gu
const QUOTE_PAIRS = Object.freeze({
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
})
const CLOSING_QUOTES = new Map(Object.entries(QUOTE_PAIRS).map(([open, close]) => [close, open]))
const CHINESE_DIGITS = Object.freeze({
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
})

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function nowIso() {
  return new Date().toISOString()
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function fail(code, message, details = {}) {
  throw new NovelForgeError(code, message, details)
}

export function parseChineseChapterNumber(value) {
  const text = String(value)
  if (/^[0-9]+$/.test(text)) return Number(text)
  let total = 0
  let section = 0
  let current = 0
  for (const char of text) {
    if (Object.prototype.hasOwnProperty.call(CHINESE_DIGITS, char)) {
      current = CHINESE_DIGITS[char]
    } else if (char === '十') {
      section += (current || 1) * 10
      current = 0
    } else if (char === '百') {
      section += (current || 1) * 100
      current = 0
    } else if (char === '千') {
      section += (current || 1) * 1000
      current = 0
    } else if (char === '万') {
      total += (section + current) * 10000
      section = 0
      current = 0
    } else {
      fail('source-number-invalid', `无法解析章节号：${text}`)
    }
  }
  return total + section + current
}

function sourceBookMetadata(text) {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''))
  const titleLine = lines.find(line => line.trim() !== '')
  const title = (titleLine ?? '').replace(/^\ufeff/, '').trim()
  const authorLine = lines.find(line => /^\s*作者\s*[:：]/.test(line))
  const author = authorLine ? authorLine.replace(/^\s*作者\s*[:：]\s*/, '').trim() : ''
  if (title === '' || author === '') {
    fail('source-metadata-missing', '原书开头缺少可解析的书名或作者行（作者：...）。')
  }
  return { title, author }
}

function lineRanges(text) {
  const ranges = []
  let start = 0
  let lineNumber = 1
  let bytePosition = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const rawEnd = newline === -1 ? text.length : newline
    const nextStart = newline === -1 ? text.length : newline + 1
    let contentEnd = rawEnd
    if (contentEnd > start && text[contentEnd - 1] === '\r') contentEnd -= 1
    const segment = text.slice(start, nextStart)
    const segmentBytes = Buffer.byteLength(segment, 'utf8')
    ranges.push({
      start,
      nextStart,
      line: text.slice(start, contentEnd),
      lineNumber,
      byteStart: bytePosition,
      byteEnd: bytePosition + segmentBytes,
    })
    bytePosition += segmentBytes
    if (newline === -1) break
    start = nextStart
    lineNumber += 1
  }
  return ranges
}

function detectLineEndings(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const withoutCrlf = text.replace(/\r\n/g, '')
  const lf = (withoutCrlf.match(/\n/g) ?? []).length
  const cr = (withoutCrlf.match(/\r/g) ?? []).length
  const kinds = [crlf > 0 ? 'CRLF' : null, lf > 0 ? 'LF' : null, cr > 0 ? 'CR' : null].filter(Boolean)
  return kinds.length === 0 ? 'none' : (kinds.length === 1 ? kinds[0] : 'mixed')
}

export function splitSourceChapters(text) {
  const ranges = lineRanges(text)
  const headings = []
  for (const range of ranges) {
    const match = range.line.match(HEADING_RE)
    if (!match) continue
    const prefix = range.line.match(CHAPTER_PREFIX_RE)?.[0] ?? ''
    headings.push({ range, rawNumber: match[1], title: match[2].trim(), prefix })
  }
  if (headings.length === 0) fail('source-no-chapters', '原书中没有识别到“第…章”标题行。')

  const chapters = headings.map((heading, index) => {
    const next = headings[index + 1]
    const sequence = index + 1
    const endChar = next ? next.range.start : text.length
    const endByte = next ? next.range.byteStart : Buffer.byteLength(text, 'utf8')
    const endLine = next ? next.range.lineNumber - 1 : ranges.length
    const raw = text.slice(heading.range.start, endChar)
    const rawBytes = Buffer.from(raw, 'utf8')
    const charCount = Array.from(raw.slice(heading.range.line.length).replace(VISIBLE_IGNORE_RE, '')).length
    return {
      chapterId: `src_${String(sequence).padStart(4, '0')}`,
      sequence,
      sourceChapterNumber: parseChineseChapterNumber(heading.rawNumber),
      chapterLabel: heading.prefix,
      title: heading.title,
      headingLine: heading.range.line,
      raw,
      sha256: sha256(rawBytes),
      charCount,
      source: {
        file: 'source/001.txt',
        lineStart: heading.range.lineNumber,
        lineEnd: endLine,
        charStart: heading.range.start,
        charEnd: endChar,
        byteStart: heading.range.byteStart,
        byteEnd: endByte,
      },
    }
  })

  const frontMatter = text.slice(0, headings[0].range.start)
  return {
    frontMatter,
    frontMatterBytes: Buffer.byteLength(frontMatter, 'utf8'),
    frontMatterSha256: sha256(Buffer.from(frontMatter, 'utf8')),
    chapters,
    lineEndings: detectLineEndings(text),
  }
}

function visibleChars(text) {
  return Array.from(text.replace(VISIBLE_IGNORE_RE, ''))
}

function isInvisible(char) {
  return /[\s\u200b-\u200f\ufeff\u2060]/u.test(char)
}

function dialogueStats(text) {
  const chars = Array.from(text)
  const stack = []
  const spans = []
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]
    if (Object.prototype.hasOwnProperty.call(QUOTE_PAIRS, char)) {
      stack.push({ close: QUOTE_PAIRS[char], index })
      continue
    }
    if (CLOSING_QUOTES.has(char)) {
      let matchedIndex = -1
      for (let cursor = stack.length - 1; cursor >= 0; cursor -= 1) {
        if (stack[cursor].close === char) {
          matchedIndex = cursor
          break
        }
      }
      if (matchedIndex >= 0) {
        const opening = stack[matchedIndex]
        stack.splice(matchedIndex, 1)
        spans.push([opening.index + 1, index])
      }
    }
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const span of spans) {
    if (span[1] <= span[0]) continue
    const last = merged.at(-1)
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
    else merged.push([span[0], span[1]])
  }
  let dialogueChars = 0
  for (const [start, end] of merged) {
    for (const char of chars.slice(start, end)) {
      if (!isInvisible(char)) dialogueChars += 1
    }
  }
  return { dialogueChars, unclosedQuoteOpenings: stack.length }
}

function countOccurrences(text, term) {
  let count = 0
  let position = 0
  while (position <= text.length - term.length) {
    const found = text.indexOf(term, position)
    if (found === -1) break
    count += 1
    position = found + term.length
  }
  return count
}

function normalizeTerms(value, fallback, label) {
  const list = value ?? fallback
  if (!Array.isArray(list)) fail('invalid-stats-terms', `${label} 必须是字符串数组。`)
  const terms = list.map(term => String(term).trim()).filter(Boolean)
  if (terms.length === 0) fail('invalid-stats-terms', `${label} 不能为空。`)
  return [...new Set(terms)]
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

export function computeDeterministicStats(chapters, options = {}) {
  if (!Array.isArray(chapters) || chapters.length === 0) fail('invalid-chapters', '统计至少需要一章。')
  const characterTerms = normalizeTerms(options.characterTerms, DEFAULT_CHARACTER_TERMS, '人物词表')
  const addressTerms = normalizeTerms(options.addressTerms, DEFAULT_ADDRESS_TERMS, '称呼词表')
  const bodies = chapters.map(chapter => {
    const headingLength = chapter.headingLine ? chapter.headingLine.length : 0
    // raw starts with headingLine; removing exactly that prefix leaves the body,
    // retaining all original spacing/newlines after the heading line.
    return chapter.raw.slice(headingLength)
  })
  const chapterLengths = chapters.map(chapter => visibleChars(chapter.raw.slice(chapter.headingLine.length)).length)
  const totalVisibleChars = chapterLengths.reduce((sum, value) => sum + value, 0)
  const sortedLengths = [...chapterLengths].sort((a, b) => a - b)
  const bands = [
    { id: 'lt1500', label: '<1500', min: 0, max: 1499 },
    { id: '1500-1999', label: '1500-1999', min: 1500, max: 1999 },
    { id: '2000-2499', label: '2000-2499', min: 2000, max: 2499 },
    { id: '2500-2999', label: '2500-2999', min: 2500, max: 2999 },
    { id: '3000-3999', label: '3000-3999', min: 3000, max: 3999 },
    { id: 'gte4000', label: '>=4000', min: 4000, max: Number.POSITIVE_INFINITY },
  ].map(band => ({
    id: band.id,
    label: band.label,
    count: chapterLengths.filter(length => length >= band.min && length <= band.max).length,
  }))

  let dialogueChars = 0
  let unclosedQuoteOpenings = 0
  for (const body of bodies) {
    const result = dialogueStats(body)
    dialogueChars += result.dialogueChars
    unclosedQuoteOpenings += result.unclosedQuoteOpenings
  }
  const bodyText = bodies.join('\n')
  const characterTotals = Object.fromEntries(characterTerms.map(term => [term, countOccurrences(bodyText, term)]))
  const addressTotals = Object.fromEntries(addressTerms.map(term => [term, countOccurrences(bodyText, term)]))

  return {
    schemaVersion: 1,
    deterministic: true,
    modelCalls: 0,
    chapterCount: chapters.length,
    definitions: {
      charCount: '章节正文中去除全部空白、零宽与不可见格式字符后的 Unicode 码点数；不含标题行。',
      lengthPercentiles: '按章字数升序排列后取最近秩（nearest-rank）；p50 为中位数。',
      dialogueRatio: '仅统计成对闭合中文引号（“”「」『』‘’）内部的可见字符数 ÷ 全文章节正文可见字符数；嵌套引号按并集只计一次；未闭合引号不计入比例，单列计数。',
      addressFrequencies: '章节正文内的字面非重叠出现次数；不同词条分别计数，互不排斥；不做代词消歧，也不代表人物关系推断。',
    },
    visibleChars: totalVisibleChars,
    chapterLength: {
      min: sortedLengths[0],
      max: sortedLengths.at(-1),
      median: percentile(sortedLengths, 50),
      p90: percentile(sortedLengths, 90),
      mean: Number((totalVisibleChars / chapterLengths.length).toFixed(2)),
      distribution: bands,
    },
    dialogue: {
      charCount: dialogueChars,
      visibleCharCount: totalVisibleChars,
      ratio: totalVisibleChars === 0 ? 0 : Number((dialogueChars / totalVisibleChars).toFixed(6)),
      unclosedQuoteOpenings,
    },
    characterAddressFrequencies: {
      scope: 'chapter-body-only',
      matching: 'literal-non-overlapping; overlapping terms are counted independently',
      groups: {
        characters: characterTerms,
        addressTerms,
      },
      totals: {
        characters: characterTotals,
        addressTerms: addressTotals,
      },
    },
  }
}

function chapterSummary(chapter) {
  return {
    chapterId: chapter.chapterId,
    sequence: chapter.sequence,
    sourceChapterNumber: chapter.sourceChapterNumber,
    chapterLabel: chapter.chapterLabel,
    title: chapter.title,
    sha256: chapter.sha256,
    charCount: chapter.charCount,
  }
}

function numberingAudit(chapters) {
  const byNumber = new Map()
  const decreases = []
  for (const chapter of chapters) {
    if (!byNumber.has(chapter.sourceChapterNumber)) byNumber.set(chapter.sourceChapterNumber, [])
    byNumber.get(chapter.sourceChapterNumber).push(chapter)
    const previous = chapters[chapter.sequence - 2]
    if (previous && chapter.sourceChapterNumber < previous.sourceChapterNumber) {
      decreases.push({ sequence: chapter.sequence, from: previous.sourceChapterNumber, to: chapter.sourceChapterNumber })
    }
  }
  const duplicates = [...byNumber.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([number, list]) => ({
      number,
      occurrences: list.map(chapter => ({
        sequence: chapter.sequence,
        chapterId: chapter.chapterId,
        title: chapter.title,
      })),
    }))
  const lastNumber = chapters.at(-1).sourceChapterNumber
  const missing = []
  for (let number = 1; number <= lastNumber; number += 1) {
    if (!byNumber.has(number)) missing.push(number)
  }
  return {
    policy: '保留原书标题编号；不补号、不改号；额外提供按出现顺序的 sequence 与 src_NNNN 标识。',
    sequenceContiguous: chapters.every((chapter, index) => chapter.sequence === index + 1),
    firstSourceChapterNumber: chapters[0].sourceChapterNumber,
    lastSourceChapterNumber: lastNumber,
    duplicateSourceChapterNumbers: duplicates,
    missingSourceChapterNumbers: missing,
    decreasingSourceChapterNumbers: decreases,
  }
}

async function readDraftSet(draftsDir, options) {
  let entries
  try {
    entries = await readdir(draftsDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') fail('drafts-not-found', `旧稿目录不存在：${draftsDir}`)
    throw error
  }
  const chapterDirs = entries
    .filter(entry => entry.isDirectory() && /^ch_\d+$/.test(entry.name))
    .map(entry => {
      const number = Number(entry.name.slice(3))
      const expectedName = `ch_${String(number).padStart(3, '0')}`
      if (entry.name !== expectedName) {
        fail('invalid-draft-dir-name', `旧稿目录名必须规范为三位章号：${entry.name}`)
      }
      return { name: entry.name, number, path: join(draftsDir, entry.name) }
    })
    .sort((a, b) => a.number - b.number)

  const expectedCount = options.expectedDraftCount
  if (chapterDirs.length !== expectedCount) {
    fail('breakpoint-mismatch', `旧稿应为 ${expectedCount} 章，实际发现 ${chapterDirs.length} 章。`, {
      expectedDraftCount: expectedCount,
      found: chapterDirs.map(entry => entry.name),
    })
  }
  const expectedNumbers = Array.from({ length: expectedCount }, (_, index) => options.expectedNextChapter + index)
  const actualNumbers = chapterDirs.map(entry => entry.number)
  if (actualNumbers.some((number, index) => number !== expectedNumbers[index])) {
    fail('breakpoint-mismatch', `旧稿章号与断点不连续：期望 ${expectedNumbers[0]}–${expectedNumbers.at(-1)}，实际 ${actualNumbers.join(', ')}。`, {
      expectedNumbers,
      actualNumbers,
    })
  }

  const chapters = []
  for (const dir of chapterDirs) {
    const fileEntries = await readdir(dir.path, { withFileTypes: true })
    const files = fileEntries.filter(entry => entry.isFile()).map(entry => entry.name).sort((a, b) => a.localeCompare(b))
    if (files.length === 0) fail('invalid-draft-chapter', `旧稿目录没有可封存文件：${dir.path}`)
    const sealedFiles = []
    for (const name of files) {
      const data = await readFile(join(dir.path, name))
      sealedFiles.push({ name, data, bytes: data.byteLength, sha256: sha256(data) })
    }
    chapters.push({ chapterId: dir.name, sourceChapterNumber: dir.number, files: sealedFiles })
  }
  return chapters
}

function buildRights() {
  return {
    status: 'third_party_private_continuation_only',
    publicPublicationAuthorized: false,
    publicExportAllowed: false,
    allowedUse: ['private_continuation_validation'],
    forbiddenUse: ['public_export', 'fanqie_package', 'tomato_package', 'public_upload'],
    basis: [
      'docs/decisions-ai-novel-plugin.md D10',
      'docs/decisions-ai-novel-plugin.md D22',
      'docs/execution-plan-ai-novel-plugin.md §1.4',
    ],
  }
}

function checkBreakpoint(chapters, draftChapters, expectedNextChapter) {
  const lastChapter = chapters.at(-1)
  const lastSourceChapterNumber = lastChapter.sourceChapterNumber
  const firstDraft = draftChapters[0]
  const lastDraft = draftChapters.at(-1)
  const expectedDraftFirst = `ch_${String(expectedNextChapter).padStart(3, '0')}`
  const matched = expectedNextChapter === lastSourceChapterNumber + 1 && firstDraft.chapterId === expectedDraftFirst
  if (!matched) {
    fail('breakpoint-mismatch', `断点核对失败：原书最后一章为 ${lastSourceChapterNumber}（${lastChapter.chapterLabel}），下一章应为 ch_${String(expectedNextChapter).padStart(3, '0')}，旧稿首章为 ${firstDraft.chapterId}。`, {
      lastSourceChapterNumber,
      expectedNextChapter,
      expectedDraftFirst,
      actualDraftFirst: firstDraft.chapterId,
    })
  }
  const mapping = Object.fromEntries(draftChapters.map(chapter => [
    chapter.chapterId,
    chapters.length + (chapter.sourceChapterNumber - expectedNextChapter) + 1,
  ]))
  return {
    matched: true,
    lastSourceChapter: chapterSummary(lastChapter),
    expectedNextChapter: `ch_${String(expectedNextChapter).padStart(3, '0')}`,
    oldDraftFirstChapter: firstDraft.chapterId,
    oldDraftLastChapter: lastDraft.chapterId,
    oldDraftCount: draftChapters.length,
    writerChapterToSourceSequence: mapping,
    note: '作者/续写章号沿用 ch_473 起；oh-story 连续序号从 469 起。',
  }
}

function parseJsonl(text) {
  return text.split('\n').filter(line => line.trim() !== '').map((line, index) => {
    try {
      return JSON.parse(line)
    } catch {
      fail('corrupt-chapters-jsonl', `chapters.jsonl 第 ${index + 1} 行不是合法 JSON。`)
    }
  })
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function setProtectedFilesReadOnly(baseDir, relPaths) {
  for (const rel of relPaths) {
    const file = resolveInside(baseDir, rel)
    await chmod(file, 0o444)
  }
}

export async function importPrivateBook(dataRoot, options = {}) {
  if (!options || typeof options !== 'object') fail('invalid-import-options', '导入参数必须是对象。')
  const workId = options.workId ?? DEFAULT_PRIVATE_WORK_ID
  assertSafeId(workId, 'workId')
  if (typeof options.sourceFile !== 'string' || options.sourceFile.trim() === '') {
    fail('invalid-argument', '需要 sourceFile 指向原书 UTF-8 文本。')
  }
  if (typeof options.draftsDir !== 'string' || options.draftsDir.trim() === '') {
    fail('invalid-argument', '需要 draftsDir 指向旧稿目录。')
  }
  const expectedNextChapter = options.expectedNextChapter ?? DEFAULT_NEXT_CHAPTER
  const expectedDraftCount = options.expectedDraftCount ?? DEFAULT_SEALED_DRAFT_COUNT
  if (!Number.isInteger(expectedNextChapter) || expectedNextChapter < 1) fail('invalid-argument', 'expectedNextChapter 必须是正整数。')
  if (!Number.isInteger(expectedDraftCount) || expectedDraftCount < 1) fail('invalid-argument', 'expectedDraftCount 必须是正整数。')

  const sourceBuffer = await readFile(options.sourceFile)
  const sourceText = sourceBuffer.toString('utf8')
  const metadata = sourceBookMetadata(sourceText)
  const split = splitSourceChapters(sourceText)
  if (!split.chapters.every((chapter, index) => chapter.sequence === index + 1)) {
    fail('chapter-sequence-invalid', '章节 sequence 不连续。')
  }
  const draftChapters = await readDraftSet(options.draftsDir, { expectedNextChapter, expectedDraftCount })
  const breakpoint = checkBreakpoint(split.chapters, draftChapters, expectedNextChapter)
  const sourceSha256 = sha256(sourceBuffer)
  const stats = computeDeterministicStats(split.chapters, options)
  const audit = numberingAudit(split.chapters)
  const base = `works/${workId}`
  const now = nowIso()

  return withDataLock(dataRoot, { purpose: 'S1 private book import' }, async () => {
    await recoverTransactions(dataRoot)
    const dir = workDir(dataRoot, workId)
    const existingManifestPath = join(dir, 'source', 'source-manifest.json')
    if (await pathExists(dir)) {
      const existing = await readWorkRecord(dataRoot, workId)
      if (!(await pathExists(existingManifestPath))) {
        fail('work-exists', `作品已存在且不是 S1 导入作品，拒绝覆盖：${workId}`)
      }
      const manifest = JSON.parse(await readFile(existingManifestPath, 'utf8'))
      if (manifest?.source?.copySha256 !== sourceSha256) {
        fail('source-already-imported', `作品 ${workId} 已导入另一份原书，拒绝覆盖。`, {
          existingSha256: manifest?.source?.copySha256 ?? null,
          incomingSha256: sourceSha256,
        })
      }
      const manifestObject = JSON.parse(await readFile(existingManifestPath, 'utf8'))
      if (Array.isArray(manifestObject?.protectedFiles?.paths)) {
        await setProtectedFilesReadOnly(dir, manifestObject.protectedFiles.paths)
      }
      const verification = await verifyImportedBook(dataRoot, workId)
      if (!verification.ok) {
        fail('import-verification-failed', `已有导入作品校验失败：${workId}`, { verification })
      }
      return {
        ok: true,
        alreadyImported: true,
        workId,
        workType: existing.type,
        book: manifestObject.book,
        chapterCount: manifestObject.chapters.count,
        sealedDraftCount: manifestObject.sealedDrafts.chapterCount,
        sourceManifest: 'source/source-manifest.json',
        verification,
      }
    }

    const chaptersText = `${split.chapters.map(chapter => JSON.stringify(chapter)).join('\n')}\n`
    const statsText = jsonText(stats)
    const emptyVersion = Buffer.alloc(0)
    const work = validateWorkRecord({
      schemaVersion: WORK_FORMAT_VERSION,
      id: workId,
      title: metadata.title,
      type: assertWorkType(WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH),
      createdAt: now,
      updatedAt: now,
      currentVersion: 1,
      versions: [{
        version: 1,
        file: versionFileName(1),
        sha256: sha256(emptyVersion),
        bytes: 0,
        createdAt: now,
        label: 'S1 原书导入（尚无续写正文）',
      }],
      methodRefs: [],
    }, workId)

    const sealedManifest = {
      schemaVersion: SEALED_DRAFT_FORMAT_VERSION,
      workId,
      book: metadata,
      sealedAt: now,
      policy: {
        sealed: true,
        readOnly: true,
        usableInProduction: false,
        mayEnterContext: false,
        mayBeStateSource: false,
        allowedUse: 'manual_comparison_only',
        note: '旧稿 ch_473–ch_482 只读封存，仅作对照；不进入 S1 生产读取白名单，也不作为状态或真相来源。',
      },
      sourceDraftsDir: basename(options.draftsDir.replace(/[\\/]+$/, '')),
      chapters: draftChapters.map(chapter => ({
        chapterId: chapter.chapterId,
        sourceChapterNumber: chapter.sourceChapterNumber,
        files: chapter.files.map(file => ({
          name: file.name,
          bytes: file.bytes,
          sha256: file.sha256,
          path: `sealed-drafts/${chapter.chapterId}/${file.name}`,
        })),
      })),
    }
    const sealedManifestText = jsonText(sealedManifest)

    const protectedPaths = [
      'source/001.txt',
      'source/chapters.jsonl',
      'source/stats.json',
      'source/source-manifest.json',
      'sealed-drafts/manifest.json',
      ...draftChapters.flatMap(chapter => chapter.files.map(file => `sealed-drafts/${chapter.chapterId}/${file.name}`)),
    ]
    const sourceManifest = {
      schemaVersion: SOURCE_FORMAT_VERSION,
      workId,
      workType: WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH,
      importedAt: now,
      book: metadata,
      source: {
        originalPath: typeof options.sourceLabel === 'string' && options.sourceLabel.trim() !== ''
          ? options.sourceLabel.trim()
          : basename(options.sourceFile),
        originalSha256: sourceSha256,
        copyPath: 'source/001.txt',
        copySha256: sourceSha256,
        bytes: sourceBuffer.byteLength,
        encoding: 'utf-8',
        lineEndings: split.lineEndings,
      },
      rights: buildRights(),
      chapters: {
        path: 'source/chapters.jsonl',
        format: 'jsonl',
        sha256: sha256(chaptersText),
        bytes: Buffer.byteLength(chaptersText, 'utf8'),
        count: split.chapters.length,
        first: chapterSummary(split.chapters[0]),
        last: chapterSummary(split.chapters.at(-1)),
        frontMatter: {
          bytes: split.frontMatterBytes,
          sha256: split.frontMatterSha256,
        },
        rawField: 'raw',
        hashAlgorithm: 'sha256',
      },
      numbering: audit,
      breakpoint,
      sealedDrafts: {
        path: 'sealed-drafts/manifest.json',
        sha256: sha256(sealedManifestText),
        chapterCount: draftChapters.length,
        chapterIds: draftChapters.map(chapter => chapter.chapterId),
        usagePolicy: 'manual-comparison-only; never production context; never state source',
      },
      stats: {
        path: 'source/stats.json',
        sha256: sha256(statsText),
        deterministic: true,
        modelCalls: 0,
      },
      protectedFiles: {
        readOnly: true,
        paths: protectedPaths,
      },
      invariants: {
        frontMatterPlusChaptersEqualsSource: true,
        chapterSequenceContiguous: true,
        chapterRawVerbatimByOffsets: true,
        sourceChapterNumberAnomaliesPreserved: true,
        modelCallsDuringImport: 0,
      },
    }
    const sourceManifestText = jsonText(sourceManifest)

    const changes = [
      { rel: `${base}/${versionRel(1)}`, content: emptyVersion },
      { rel: `${base}/work.json`, content: jsonText(work) },
      { rel: `${base}/source/001.txt`, content: sourceBuffer },
      { rel: `${base}/source/chapters.jsonl`, content: chaptersText },
      { rel: `${base}/source/stats.json`, content: statsText },
      ...draftChapters.flatMap(chapter => chapter.files.map(file => ({
        rel: `${base}/sealed-drafts/${chapter.chapterId}/${file.name}`,
        content: file.data,
      }))),
      { rel: `${base}/sealed-drafts/manifest.json`, content: sealedManifestText },
      { rel: `${base}/source/source-manifest.json`, content: sourceManifestText },
    ]
    const txSuffix = workId.replace(/[^a-z0-9]/g, '').slice(-8) || 'work'
    await commitFiles(dataRoot, changes, { txId: `tx-s1-import-${Date.now()}-${txSuffix}` })
    await setProtectedFilesReadOnly(dir, protectedPaths)

    return {
      ok: true,
      alreadyImported: false,
      workId,
      workType: work.type,
      book: metadata,
      chapterCount: split.chapters.length,
      lastSourceChapterNumber: audit.lastSourceChapterNumber,
      nextWriterChapter: breakpoint.expectedNextChapter,
      sealedDraftCount: draftChapters.length,
      sourceSha256,
      chaptersSha256: sourceManifest.chapters.sha256,
      stats: {
        visibleChars: stats.visibleChars,
        chapterLength: stats.chapterLength,
        dialogueRatio: stats.dialogue.ratio,
      },
      sourceManifest: 'source/source-manifest.json',
    }
  })
}

export async function verifyImportedBook(dataRoot, workId = DEFAULT_PRIVATE_WORK_ID) {
  const issues = []
  const issue = (code, message, details = {}) => issues.push({ code, message, ...details })
  let work
  try {
    assertSafeId(workId, 'workId')
    work = await readWorkRecord(dataRoot, workId)
  } catch (error) {
    return { ok: false, workId, issues: [{ code: error?.code ?? 'error', message: error instanceof Error ? error.message : String(error) }] }
  }
  if (work.type !== WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH) {
    issue('work-not-private', `导入作品必须为 private_continuation_no_publish，实际为 ${String(work.type)}。`)
  }
  const dir = workDir(dataRoot, workId)
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(dir, 'source', 'source-manifest.json'), 'utf8'))
  } catch (error) {
    issue('source-manifest-missing', `无法读取 source-manifest.json：${error instanceof Error ? error.message : String(error)}`)
    return { ok: false, workId, issues }
  }
  if (manifest.workId !== workId || manifest.workType !== WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH) {
    issue('manifest-identity-mismatch', 'source-manifest 的 workId 或 workType 与作品不一致。')
  }

  let sourceBuffer = null
  try {
    sourceBuffer = await readFile(join(dir, 'source', '001.txt'))
    if (sha256(sourceBuffer) !== manifest?.source?.copySha256) issue('source-copy-hash-mismatch', '原书副本 sha256 与 manifest 不一致。')
    if (manifest?.source?.originalSha256 !== manifest?.source?.copySha256) issue('source-original-hash-mismatch', 'manifest 记录的原书哈希与副本哈希不一致。')
  } catch (error) {
    issue('source-copy-missing', `无法读取原书副本：${error instanceof Error ? error.message : String(error)}`)
  }

  let chapterRows = []
  try {
    const chaptersBuffer = await readFile(join(dir, 'source', 'chapters.jsonl'))
    if (sha256(chaptersBuffer) !== manifest?.chapters?.sha256) issue('chapters-file-hash-mismatch', 'chapters.jsonl sha256 与 manifest 不一致。')
    chapterRows = parseJsonl(chaptersBuffer.toString('utf8'))
    if (chapterRows.length !== manifest?.chapters?.count) {
      issue('chapter-count-mismatch', `章节表应有 ${manifest?.chapters?.count} 章，实际 ${chapterRows.length} 章。`)
    }
    let expectedByteStart = manifest?.chapters?.frontMatter?.bytes ?? 0
    for (let index = 0; index < chapterRows.length; index += 1) {
      const row = chapterRows[index]
      if (row.sequence !== index + 1) issue('chapter-sequence-gap', `第 ${index + 1} 行 sequence 不连续：${String(row.sequence)}`, { index })
      if (sha256(Buffer.from(row.raw ?? '', 'utf8')) !== row.sha256) issue('chapter-row-hash-mismatch', `章节 ${row.chapterId} 的 raw 与行内 sha256 不一致。`, { chapterId: row.chapterId })
      if (!sourceBuffer) continue
      if (row?.source?.byteStart !== expectedByteStart) issue('chapter-coverage-gap', `章节 ${row.chapterId} 的 byteStart 与上一章 byteEnd 不衔接。`, { chapterId: row.chapterId })
      const slice = sourceBuffer.subarray(row?.source?.byteStart, row?.source?.byteEnd)
      if (sha256(slice) !== row.sha256) issue('chapter-source-slice-mismatch', `章节 ${row.chapterId} 的原书字节切片与 sha256 不一致。`, { chapterId: row.chapterId })
      if (!slice.equals(Buffer.from(row.raw ?? '', 'utf8'))) issue('chapter-raw-not-verbatim', `章节 ${row.chapterId} 的 raw 与原文切片不是逐字相同。`, { chapterId: row.chapterId })
      expectedByteStart = row?.source?.byteEnd
    }
    if (sourceBuffer) {
      if (chapterRows.length > 0 && chapterRows[0]?.source?.byteStart !== manifest?.chapters?.frontMatter?.bytes) {
        issue('front-matter-size-mismatch', '首章 byteStart 与 manifest 的 frontMatter.bytes 不一致。')
      }
      if (expectedByteStart !== sourceBuffer.byteLength) issue('source-tail-uncovered', '章节表没有覆盖原书到文件末尾。')
      const prefix = sourceBuffer.subarray(0, chapterRows[0]?.source?.byteStart ?? 0)
      if (sha256(prefix) !== manifest?.chapters?.frontMatter?.sha256) issue('front-matter-hash-mismatch', '书前说明区哈希与 manifest 不一致。')
      if (chapterRows.length === 0) issue('no-chapters', '章节表为空。')
    }
  } catch (error) {
    issue('chapters-invalid', `章节表校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let statsObject = null
  try {
    const statsBuffer = await readFile(join(dir, 'source', 'stats.json'))
    if (sha256(statsBuffer) !== manifest?.stats?.sha256) issue('stats-hash-mismatch', 'stats.json sha256 与 manifest 不一致。')
    statsObject = JSON.parse(statsBuffer.toString('utf8'))
    if (statsObject.chapterCount !== manifest?.chapters?.count) issue('stats-chapter-count-mismatch', 'stats.chapterCount 与章节表不一致。')
  } catch (error) {
    issue('stats-invalid', `统计文件校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let sealedManifest = null
  let sealedReadOnly = false
  try {
    const sealedBuffer = await readFile(join(dir, 'sealed-drafts', 'manifest.json'))
    if (sha256(sealedBuffer) !== manifest?.sealedDrafts?.sha256) issue('sealed-manifest-hash-mismatch', 'sealed-drafts/manifest.json sha256 与 source-manifest 不一致。')
    sealedManifest = JSON.parse(sealedBuffer.toString('utf8'))
    if (!sealedManifest?.policy?.sealed || !sealedManifest?.policy?.readOnly || sealedManifest?.policy?.usableInProduction !== false || sealedManifest?.policy?.mayEnterContext !== false || sealedManifest?.policy?.mayBeStateSource !== false) {
      issue('sealed-policy-invalid', '旧稿封存策略标记不完整。')
    }
    if (sealedManifest?.chapters?.length !== manifest?.sealedDrafts?.chapterCount) {
      issue('sealed-count-mismatch', '封存旧稿章数与 source-manifest 不一致。')
    }
    let allReadOnly = true
    for (const chapter of sealedManifest?.chapters ?? []) {
      for (const file of chapter.files ?? []) {
        if (!file.path || !file.path.startsWith('sealed-drafts/')) {
          issue('sealed-path-invalid', `封存文件路径不合法：${String(file.path)}`)
          allReadOnly = false
          continue
        }
        try {
          const target = resolveInside(dir, file.path)
          const data = await readFile(target)
          if (sha256(data) !== file.sha256) issue('sealed-file-hash-mismatch', `封存文件哈希不一致：${file.path}`)
          const info = await stat(target)
          if ((info.mode & 0o222) !== 0) {
            allReadOnly = false
            issue('sealed-not-readonly', `封存文件仍可写：${file.path}`)
          }
        } catch (error) {
          allReadOnly = false
          issue('sealed-file-missing', `封存文件读取失败：${file.path}`, { error: error instanceof Error ? error.message : String(error) })
        }
      }
    }
    sealedReadOnly = allReadOnly
  } catch (error) {
    issue('sealed-manifest-missing', `封存清单校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    for (const rel of manifest?.protectedFiles?.paths ?? []) {
      const target = resolveInside(dir, rel)
      const info = await stat(target)
      if ((info.mode & 0o222) !== 0) issue('protected-file-not-readonly', `受保护文件仍可写：${rel}`)
    }
  } catch (error) {
    issue('protected-files-invalid', `受保护文件权限校验失败：${error instanceof Error ? error.message : String(error)}`)
  }

  return {
    ok: issues.length === 0,
    workId,
    workType: work.type,
    privateOnly: work.type === WORK_TYPES.PRIVATE_CONTINUATION_NO_PUBLISH,
    book: manifest.book ?? null,
    sourceSha256: manifest?.source?.copySha256 ?? null,
    chapterCount: chapterRows.length,
    sourceBytesCovered: issues.some(item => item.code === 'chapter-coverage-gap' || item.code === 'source-tail-uncovered' || item.code === 'chapter-raw-not-verbatim')
      ? false
      : Boolean(sourceBuffer && manifest?.chapters?.count === chapterRows.length),
    sealedDraftCount: sealedManifest?.chapters?.length ?? 0,
    sealedReadOnly,
    statsDeterministic: statsObject?.deterministic === true && statsObject?.modelCalls === 0,
    issues,
  }
}

export function assertProductionSourcePath(relPath) {
  if (typeof relPath !== 'string' || relPath === '') fail('invalid-path', '生产读取路径不能为空。')
  const normalized = relPath.replaceAll('\\', '/')
  if (normalized.split('/').includes('sealed-drafts') || /(^|\/)sealed-drafts(\/|$)/.test(normalized)) {
    fail('sealed-source-forbidden', '旧稿封存目录只读，禁止进入生产上下文或状态来源。', { path: normalized })
  }
  if (normalized.split('/').includes('..')) fail('path-escape', `生产读取路径不允许越出作品目录：${normalized}`)
  if (!PRODUCTION_INPUT_WHITELIST.includes(normalized)) {
    fail('production-source-forbidden', `该路径不在 S1 生产读取白名单：${normalized}`, { path: normalized, allowed: PRODUCTION_INPUT_WHITELIST })
  }
  return normalized
}

export async function readProductionInput(dataRoot, workId, relPath) {
  assertSafeId(workId, 'workId')
  const safeRel = assertProductionSourcePath(relPath)
  return readFile(resolveInside(workDir(dataRoot, workId), safeRel))
}

/**
 * Minimal S1 production context reader: fixed whitelist, never the sealed
 * drafts directory. S3 replaces the selection policy, not this boundary.
 */
export async function buildProductionContext(dataRoot, workId, options = {}) {
  if (options.includeSealedDrafts === true || options.sealedDrafts === true) {
    throw new NovelForgeError('sealed-source-forbidden', '旧稿封存目录禁止进入生产上下文。')
  }
  const manifest = JSON.parse((await readProductionInput(dataRoot, workId, 'source/source-manifest.json')).toString('utf8'))
  const rows = parseJsonl((await readProductionInput(dataRoot, workId, 'source/chapters.jsonl')).toString('utf8'))
  const wanted = Array.isArray(options.chapterIds) ? new Set(options.chapterIds) : null
  const selected = wanted === null ? rows : rows.filter(row => wanted.has(row.chapterId))
  return {
    workId,
    workType: manifest.workType,
    book: manifest.book,
    rights: manifest.rights,
    source: {
      originalSha256: manifest.source.originalSha256,
      chapterTableSha256: manifest.chapters.sha256,
    },
    chapterCount: rows.length,
    chapters: selected.map(chapter => ({
      chapterId: chapter.chapterId,
      sequence: chapter.sequence,
      sourceChapterNumber: chapter.sourceChapterNumber,
      chapterLabel: chapter.chapterLabel,
      title: chapter.title,
      raw: chapter.raw,
      sha256: chapter.sha256,
      source: chapter.source,
    })),
    excluded: [{ path: 'sealed-drafts', reason: 'sealed-manual-comparison-only; never production context or state source' }],
    sealedDraftsIncluded: false,
    modelCalls: 0,
  }
}
