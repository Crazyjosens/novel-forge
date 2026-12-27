/**
 * S4 closing deliverables: deterministic continuity report and the model-backed
 * whole-book final review. This module never plans new chapters and never
 * switches the frozen provider/model. It only runs after the final batch has
 * been approved by the author (s4.phase === ending-written).
 */
import { NovelForgeError } from './errors.js'
import { clipText } from './s2-schema.js'
import { loadS3Archives } from './s3-context.js'
import { verifyS3 } from './s3-engine.js'
import {
  S4_PHASE, activeAttemptOf, describeS4,
} from './s4.js'
import {
  addHistory, nowIso, readLedger, readS3State, readS3Text, writeS3Prose, writeS3State,
} from './s3-store.js'
import { callS3Json } from './s3-llm.js'

const FINAL_REVIEW_MAX_ROUNDS = 2
const FINAL_REVIEW_CHUNK_CHARS = 24000
const FINAL_REVIEW_REFERENCE_CHARS = 24000
const OPEN_ENDINGS = ['未完待续', '待续', '欲知后事', '下回分解', '且听下回']

function completeChapters(state) {
  return [...(state.chapters ?? [])]
    .filter(chapter => {
      const attempt = activeAttemptOf(chapter)
      return attempt?.stage === 'complete' && typeof attempt.textFile === 'string'
    })
    .sort((a, b) => a.number - b.number)
}

async function activeChapterTexts(state, dataRoot, workId) {
  const result = []
  for (const chapter of completeChapters(state)) {
    const attempt = activeAttemptOf(chapter)
    const text = await readS3Text(dataRoot, workId, attempt.textFile)
    result.push({
      chapterId: chapter.id, number: chapter.number, title: chapter.title ?? '',
      text, charCount: text.length, attemptId: attempt.id,
    })
  }
  return result
}

function normalizedTokens(text) {
  return text.replace(/\s+/g, '').replace(/[，。！？；：、“”‘’"'（）()《》〈〉【】\[\]…—\-·]/g, '')
}

function repetitionHints(chapters) {
  const paragraphs = []
  for (const chapter of chapters) {
    const parts = chapter.text.split(/\n+/).map(item => item.trim()).filter(Boolean)
    parts.forEach((paragraph, index) => {
      if (paragraph.length >= 24) paragraphs.push({ chapterId: chapter.chapterId, number: chapter.number, index, paragraph })
    })
  }
  const seen = new Map()
  for (const item of paragraphs) {
    const key = normalizedTokens(item.paragraph)
    if (key.length < 20) continue
    if (!seen.has(key)) seen.set(key, [])
    seen.get(key).push(item)
  }
  const duplicateParagraphs = [...seen.values()]
    .filter(items => new Set(items.map(item => item.chapterId)).size > 1)
    .map(items => ({
      chapterNumbers: [...new Set(items.map(item => item.number))],
      sample: clipText(items[0].paragraph, 120),
      occurrences: items.length,
    }))
    .slice(0, 20)
  const openings = new Map()
  for (const item of paragraphs) {
    const opening = normalizedTokens(item.paragraph).slice(0, 14)
    if (opening.length < 10) continue
    if (!openings.has(opening)) openings.set(opening, new Set())
    openings.get(opening).add(item.number)
  }
  const repeatedOpenings = [...openings.entries()]
    .filter(([, numbers]) => numbers.size >= 4)
    .map(([opening, numbers]) => ({ opening, chapters: numbers.size }))
    .sort((a, b) => b.chapters - a.chapters)
    .slice(0, 15)
  return { duplicateParagraphs, repeatedOpenings }
}

export async function s4Progress(dataRoot, workId) {
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', 'S4 尚未开始，找不到续写状态。')
  return {
    workId, ...describeS4(state), updatedAt: state.updatedAt, usage: state.usage,
    lastError: state.lastError ?? null,
  }
}

export function continuityReportMarkdown(report) {
  const lines = [
    '# S4 连续性报告（确定性统计 + verifyS3）',
    '',
    `生成时间：${report.generatedAt}`,
    `作品：${report.workId}（${report.workType}）`,
    `状态：${report.ok ? '通过' : '未通过/待处理'}`,
    '',
    `- 新增字数：${report.addedChars}（目标 ${report.targetMinChars}–${report.targetMaxChars}）`,
    `- 已完成章节：${report.chapterStats.count}（ch_${report.chapterStats.firstNumber ?? '-'}–ch_${report.chapterStats.lastNumber ?? '-'}）`,
    `- 章均字数：${report.chapterStats.average}；最短 ${report.chapterStats.min}；最长 ${report.chapterStats.max}`,
    `- 有效续写事实：${report.ledger.activeFacts} / ${report.ledger.totalFacts}（停用 ${report.ledger.inactiveFacts}）`,
    `- 终局弧：${report.finalArc.finalArcId ?? '未规划'}；结局章：${report.ending.endingChapter ?? '未确认'}（作者确认于 ${report.ending.endingApprovedAt ?? '—'}）`,
    `- 终审轮数：${report.finalReviewRounds}；作者验收：${report.accepted ? '已验收' : '未记录'}`,
    '',
    '## 检查点作者决定',
    ...report.authorDecisions.map(item => `- ${item.batchId}（ch_${item.startChapter}–ch_${item.endChapter}）${item.decision ? `${item.decision.decision} @ ${item.decision.decidedAt}${item.decision.reason ? `；理由：${item.decision.reason}` : ''}` : '无决定记录'}`),
    '',
    '## verifyS3',
    `- ok：${report.verification.ok}；已查章节 ${report.verification.chaptersChecked}；事实回查 ${report.verification.factsChecked}；问题 ${report.verification.issues.length} 条`,
    ...report.verification.issues.map(item => `  - ${item}`),
    '',
    '## 公开导出守卫',
    `- buildFanqiePackage 拒绝：${report.exportGuard.rejected ? '是' : '否'}（${report.exportGuard.code}）`,
    '',
    '## 重复提示（只作终审线索，不当自动判决）',
    `- 跨章完全相同段落：${report.repetitionHints.duplicateParagraphs.length}`,
    ...report.repetitionHints.duplicateParagraphs.map(item => `  - 第 ${item.chapterNumbers.join('、')} 章；${item.sample}`),
    `- 高频重复段首：${report.repetitionHints.repeatedOpenings.length}`,
    ...report.repetitionHints.repeatedOpenings.map(item => `  - ${item.chapters} 章：“${item.opening}”`),
    '',
    '## 原书未回收线索（终审对照清单，未自动判为已回收）',
    ...report.openThreads.map(item => `- [${item.id}] ${item.kind ?? '线索'}《${item.title ?? ''}》：${clipText(item.description ?? '', 160)}`),
    '',
    '## 终审发现',
    report.finalReviewSummary
      ? `- 轮数：${report.finalReviewSummary.rounds ?? 0}；未消除问题：${report.finalReviewSummary.remainingCount ?? '见终审报告'}；详见 continuation/reports/final-review/`
      : '- 尚未执行模型终审',
    '',
    '## 问题',
    ...(report.issues.length ? report.issues.map(item => `- ${item}`) : ['- 无']),
    '',
  ]
  return `${lines.join('\n')}\n`
}

export async function buildS4ContinuityReport(dataRoot, workId, options = {}) {
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', 'S4 尚未开始，找不到续写状态。')
  const progress = describeS4(state)
  if (!progress) throw new NovelForgeError('s4-not-started', 'S4 进度标记尚未建立。')
  const ledger = await readLedger(dataRoot, workId)
  const verification = await verifyS3(dataRoot, workId, { writeReport: false })
  const chapters = await activeChapterTexts(state, dataRoot, workId)
  const archives = await loadS3Archives(dataRoot, workId)

  let exportGuard = { rejected: false, code: 'not-checked' }
  try {
    const { assertExportAllowed, EXPORT_KINDS } = await import('./publication.js')
    const { readWorkRecord } = await import('./store.js')
    const work = await readWorkRecord(dataRoot, workId)
    try {
      assertExportAllowed(work, EXPORT_KINDS.FANQIE_PACKAGE)
    } catch (error) {
      exportGuard = { rejected: error?.code === 'publication-forbidden', code: error?.code ?? 'unexpected' }
    }
  } catch (error) {
    exportGuard = { rejected: false, code: error?.code ?? 'error' }
  }

  const issues = []
  if (progress.addedChars < progress.targetMinChars) {
    issues.push(`新增字数未达下限：${progress.addedChars} / ${progress.targetMinChars}`)
  }
  if (progress.addedChars > progress.targetMaxChars) {
    issues.push(`新增字数超过上限：${progress.addedChars} / ${progress.targetMaxChars}`)
  }
  if (!progress.finalArcId) issues.push('尚未规划终局弧')
  if (!progress.endingChapter) issues.push('尚无作者确认的结局章')
  if (chapters.length > 0) {
    const last = chapters.at(-1)
    if (progress.endingChapter !== last.number) issues.push(`结局章 ${progress.endingChapter ?? '未确认'} 不是当前最后一章 ch_${last.number}`)
    const tail = last.text.trim().slice(-160)
    if (OPEN_ENDINGS.some(marker => tail.includes(marker))) issues.push('结局章末尾出现“未完待续”式标记')
    if (!/[。！？…”』」）)]$/.test(last.text.trim())) issues.push('结局章末尾不是完整句子的收束标点')
  } else {
    issues.push('没有已完成章节')
  }
  const undecided = state.batches.filter(batch => !batch.decision)
  if (undecided.length > 0) issues.push(`有 ${undecided.length} 个批次没有作者决定记录`)
  if (!verification.ok) issues.push(`verifyS3 未通过（${verification.issues.length} 项）`)
  if (!exportGuard.rejected) issues.push('B 公开导出守卫没有拒绝')
  if (!state.s4?.finalReviewRounds?.length) issues.push('尚未执行 S4 全书终审')

  const charCounts = chapters.map(chapter => chapter.charCount)
  const average = charCounts.length ? Math.round(charCounts.reduce((a, b) => a + b, 0) / charCounts.length) : 0
  const authorDecisions = state.batches.map(batch => ({
    batchId: batch.id, startChapter: batch.startChapter, endChapter: batch.endChapter,
    status: batch.status, decision: batch.decision ? {
      decision: batch.decision.decision, reason: batch.decision.reason ?? null,
      decidedAt: batch.decision.decidedAt, decidedBy: batch.decision.decidedBy,
    } : null,
  }))
  const openThreads = (archives.threads.open ?? []).map(thread => ({
    id: thread.id, kind: thread.kind ?? null, title: thread.title ?? '',
    description: thread.description ?? '', status: thread.status ?? 'open',
  }))
  const latestReview = state.s4?.finalReview ?? null
  const report = {
    schemaVersion: 1, stage: 'S4', workId, generatedAt: nowIso(),
    workType: 'private_continuation_no_publish',
    ok: issues.length === 0,
    issues,
    targetMinChars: progress.targetMinChars,
    targetMaxChars: progress.targetMaxChars,
    addedChars: progress.addedChars,
    withinRange: progress.addedChars >= progress.targetMinChars && progress.addedChars <= progress.targetMaxChars,
    chapterStats: {
      count: chapters.length,
      firstNumber: chapters[0]?.number ?? null,
      lastNumber: chapters.at(-1)?.number ?? null,
      min: charCounts.length ? Math.min(...charCounts) : 0,
      max: charCounts.length ? Math.max(...charCounts) : 0,
      average,
      perChapter: chapters.map(chapter => ({
        number: chapter.number, title: chapter.title, charCount: chapter.charCount,
        chapterId: chapter.chapterId, attemptId: chapter.attemptId,
      })),
    },
    ledger: {
      totalFacts: ledger.facts.length,
      activeFacts: ledger.facts.filter(fact => fact.active !== false).length,
      inactiveFacts: ledger.facts.filter(fact => fact.active === false).length,
    },
    authorDecisions,
    exportGuard,
    verification: {
      ok: verification.ok, chaptersChecked: verification.chaptersChecked,
      factsChecked: verification.factsChecked, issues: verification.issues,
      activeChapters: verification.activeChapters ?? [],
    },
    finalArc: {
      finalArcId: progress.finalArcId, endingChapter: progress.endingChapter,
      endingApprovedAt: progress.endingApprovedAt, phase: progress.phase,
    },
    ending: {
      endingChapter: progress.endingChapter, endingApprovedAt: progress.endingApprovedAt,
      lastChapterNumber: chapters.at(-1)?.number ?? null,
      lastChapterEndingTail: chapters.at(-1) ? clipText(chapters.at(-1).text.trim().slice(-240), 240) : '',
    },
    finalReviewRounds: state.s4?.finalReviewRounds?.length ?? 0,
    finalReviewSummary: latestReview ? {
      rounds: state.s4?.finalReviewRounds?.length ?? 0,
      remainingCount: latestReview.remainingCount ?? null,
      status: latestReview.status ?? null,
      remaining: latestReview.remaining ?? [],
    } : null,
    accepted: Boolean(state.s4?.acceptance?.acceptedAt),
    acceptance: state.s4?.acceptance ?? null,
    repetitionHints: repetitionHints(chapters),
    openThreads,
    sealedDraftsIncluded: false,
  }

  if (options.write !== false) {
    const rel = 'continuation/reports/continuity-report.json'
    await writeS3Prose(dataRoot, workId, rel, `${JSON.stringify(report, null, 2)}\n`)
    await writeS3Prose(dataRoot, workId, 'continuation/reports/continuity-report.md', continuityReportMarkdown(report))
    report.reportFile = rel
    report.markdownFile = 'continuation/reports/continuity-report.md'
  }
  return report
}

function fieldText(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (Array.isArray(value)) return value.map(item => fieldText(item)).filter(Boolean).join('；')
  }
  return ''
}

function buildReferenceText(archives) {
  const facts = archives.truth.facts ?? []
  const parts = []
  parts.push('【原书事实档案（只读依据；共 ' + facts.length + ' 条，来自 S2）】\n' + facts.map(fact =>
    `[${fact.id}] ${fact.status ?? ''} ${fact.category ?? ''}｜${fact.subject ?? ''}｜${fact.predicate ?? ''}｜${fact.object ?? ''}（${fact.sourceChapter ?? ''}）`).join('\n'))
  parts.push('【原书硬约束（来自接续简报）】\n' + (archives.brief.hardConstraints ?? []).map(item => typeof item === 'string' ? item : fieldText(item) || JSON.stringify(item)).join('\n'))
  parts.push('【原书未回收线索（终章前必须交代）】\n' + (archives.threads.open ?? []).map(thread =>
    `[${thread.id}] ${thread.kind ?? '线索'}《${thread.title ?? ''}》：${clipText(thread.description ?? '', 180)}`).join('\n'))
  parts.push('【原书叙述规则】\n' + fieldText(archives.voice.narrator) || '')
  parts.push('【主要人物声线】\n' + (archives.voice.characterVoices ?? []).map(card =>
    `${card.character}：${clipText(fieldText(card.summary), 110)}｜说话长短：${clipText(fieldText(card.speechLength), 70)}｜用词：${clipText(fieldText(card.diction), 70)}｜回避：${clipText(fieldText(card.avoidance), 60)}｜压力下：${clipText(fieldText(card.underPressure), 60)}｜禁用：${clipText(fieldText(card.forbiddenExpressions), 60)}`).join('\n'))
  return clipText(parts.join('\n\n'), FINAL_REVIEW_REFERENCE_CHARS)
}

function buildChunkReviewMessages({ chunkNumber, chunkTotal, chapterIds, chapterText, reference }) {
  const system = [
    '[S4-FINAL-REVIEW] 你是长篇小说续写的全书终审审读员。只找能在所给续写正文中逐字引用、可以定位的问题；不评分、不写总评、不表扬。',
    '审查维度：original_fact（与原书事实/硬约束冲突，尤其施动者与受动者、谁知道什么、能力、物品、时间线）；continuity（章内或跨章关系、称呼、地点、时间、事实矛盾）；voice（人物说话/行为明显失声，必须引用原句）；thread（前文线索被无故遗忘或互相矛盾；仅“尚未回收”不算错，除非这是终章仍明显未收束）；repetition（重复桥段、重复心理活动、重复对话模式）；ending（终章收束不足或留下“未完待续”式钩子）；narrative（明显逻辑断裂）。',
    '只依据所给章节正文与随附的原书档案判断；上下文没有依据时不要猜。不要把原书本来就有的矛盾、作者故意保留的暧昧当成续写错误，也不要为了显得认真而挑刺。',
    '每个 finding 必须有 quote：从所给续写正文中逐字复制的连续子串，6–100 字；必须能唯一定位。chapter 用形如 ch_483 的编号。没有可定位的问题就返回空数组。',
    '最多列 10 条 finding；每条 issue 与 suggestion 各写一句短话（尽量不超过 100 字）。不输出 score、评分、总分或“AI 味”分数。',
    '只输出合法 JSON，不要 Markdown、代码围栏或解释。',
    'JSON 形如：{"findings":[{"chapter":"ch_473","kind":"continuity","severity":"important","quote":"原稿连续原文","issue":"具体问题","suggestion":"只改这一处的方向"}]}。',
    'severity 只用 blocking/important/minor。',
  ].join('\n')
  const prompt = [
    `这是全书终审的第 ${chunkNumber}/${chunkTotal} 个正文分块；分块只含章节：${chapterIds.join('、')}。`,
    '本块只审查这些章节。跨块问题请只指出你在这块里能逐字引用到的具体位置，不要空泛概括。',
    '<<<REFERENCE>>>',
    '（原书档案节选，只读，不得当作续写正文）',
    reference,
    '<<<END REFERENCE_MARK>>>',
    '<<<CHAPTERS>>>',
    chapterText,
    '<<<END CHAPTERS>>>',
    '请返回 findings JSON。',
  ]
  return { system, prompt, maxTokens: 24000 }
}

function normalizeChunkReview(raw, chapterTexts) {
  const items = Array.isArray(raw?.findings) ? raw.findings : []
  const accepted = []
  const rejected = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (!item || typeof item !== 'object') { rejected.push({ index, reason: 'not-object' }); continue }
    const quote = typeof item.quote === 'string' ? item.quote.trim().slice(0, 400) : ''
    const issue = typeof item.issue === 'string' ? item.issue.trim().slice(0, 600) : ''
    const suggestion = typeof item.suggestion === 'string' ? item.suggestion.trim().slice(0, 600) : ''
    const severity = ['blocking', 'important', 'minor'].includes(item.severity) ? item.severity : 'minor'
    if (!quote || !issue) { rejected.push({ index, reason: 'missing-quote-or-issue' }); continue }
    const matched = chapterTexts.find(chapter => chapter.text.includes(quote))
    if (!matched) { rejected.push({ index, reason: 'quote-not-found', quote: clipText(quote, 80) }); continue }
    accepted.push({
      chapter: matched.chapterId, chapterNumber: matched.number,
      kind: typeof item.kind === 'string' ? item.kind.slice(0, 40) : 'other',
      severity, quote, issue, suggestion,
      quoteOffset: matched.text.indexOf(quote),
    })
  }
  return { findings: accepted, rejected }
}

function chunkChapters(chapters, maxChars = FINAL_REVIEW_CHUNK_CHARS) {
  const chunks = []
  let current = []
  let size = 0
  for (const chapter of chapters) {
    if (current.length > 0 && size + chapter.charCount > maxChars) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(chapter)
    size += chapter.charCount + 40
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function chapterChunkText(chapters) {
  return chapters.map(chapter =>
    `<<<CHAPTER ${chapter.chapterId} 第${chapter.number}章《${chapter.title}》>>>\n${chapter.text}\n<<<END CHAPTER ${chapter.chapterId}>>>`).join('\n\n')
}

function dedupeS4Findings(findings) {
  const seen = new Set()
  const result = []
  for (const finding of findings) {
    const key = `${finding.chapter}\u0000${finding.quote}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(finding)
  }
  return result
}

function buildStructuralReviewMessages({ outlines, openThreads, endingChapterText }) {
  const system = [
    '[S4-FINAL-REVIEW] 你是全书终审的结构审读员。你看到已写完全部章节的标题与逐章节拍、原书未回收线索清单、以及终章正文。',
    '只检查：1) 主线与主要人物弧光是否在终章前收束；2) 原书列出的关键未回收线索是否在续写中被交代（能指出已回收/仍未回收的证据章）；3) 是否有跨章重复的桥段或重复的上钩方式；4) 时间线是否前后矛盾；5) 终章是否形成完整结局、有没有“未完待续”式钩子。',
    '只输出能落到具体章节编号的判断；无法确认的宁可写 unclear，不要编造。',
    '只输出合法 JSON，不要 Markdown、代码围栏或解释。不输出评分或总分。',
    'JSON 形如：{"ending":{"hasEnding":true,"note":"……"},"threads":[{"threadId":"ot-0001","status":"resolved|open|unclear","evidenceChapter":"ch_490","note":"……"}],"findings":[{"chapter":"ch_490","kind":"repetition|timeline|ending|thread","severity":"important|minor","quote":"必须从所给正文或终章中逐字复制","issue":"……","suggestion":"……"}]}。',
    'threads 必须覆盖所给未回收线索清单中的每一项。findings 若引用终章以外的正文，可省略 quote，只给章节编号与具体问题；但最多 8 条。',
  ].join('\n')
  const prompt = [
    '<<<OUTLINES>>>',
    outlines,
    '<<<END OUTLINES>>>',
    '<<<OPEN THREADS>>>',
    openThreads,
    '<<<END OPEN THREADS>>>',
    '<<<ENDING CHAPTER>>>',
    endingChapterText,
    '<<<END ENDING CHAPTER>>>',
    '请返回结构审读 JSON。',
  ]
  return { system, prompt, maxTokens: 16000 }
}

function normalizeStructuralReview(raw, endingChapterText) {
  const threads = Array.isArray(raw?.threads) ? raw.threads.map(item => ({
    threadId: typeof item?.threadId === 'string' ? item.threadId.slice(0, 40) : '',
    status: ['resolved', 'open', 'unclear'].includes(item?.status) ? item.status : 'unclear',
    evidenceChapter: typeof item?.evidenceChapter === 'string' ? item.evidenceChapter.slice(0, 20) : null,
    note: typeof item?.note === 'string' ? item.note.slice(0, 300) : '',
  })).filter(item => item.threadId) : []
  const findings = Array.isArray(raw?.findings) ? raw.findings.slice(0, 8).map(item => ({
    chapter: typeof item?.chapter === 'string' ? item.chapter.slice(0, 20) : null,
    kind: typeof item?.kind === 'string' ? item.kind.slice(0, 40) : 'other',
    severity: ['blocking', 'important', 'minor'].includes(item?.severity) ? item.severity : 'minor',
    quote: typeof item?.quote === 'string' && endingChapterText.includes(item.quote.trim()) ? item.quote.trim().slice(0, 400) : null,
    issue: typeof item?.issue === 'string' ? item.issue.slice(0, 600) : '',
    suggestion: typeof item?.suggestion === 'string' ? item.suggestion.slice(0, 600) : '',
  })).filter(item => item.issue) : []
  const hasEnding = Boolean(raw?.ending?.hasEnding)
  return {
    ending: { hasEnding, note: typeof raw?.ending?.note === 'string' ? raw.ending.note.slice(0, 600) : '' },
    threads, findings,
  }
}

function threadsForPrompt(archives) {
  return (archives.threads.open ?? []).map(thread =>
    `[${thread.id}] ${thread.kind ?? '线索'}《${thread.title ?? ''}》：${clipText(thread.description ?? '', 200)}`).join('\n')
}

/**
 * Model final review over the complete continuation. It is chunked so every
 * finding quote can be verified against its exact chapter; a structural pass
 * then checks ending/thread/timeline closure using outlines plus final text.
 * Per-chunk and per-round artifacts are written as soon as they complete, so a
 * quota/error pause can resume without losing finished chunks.
 */
export async function runS4FinalReview({ dataRoot, workId, llm, provider, model }) {
  const state = await readS3State(dataRoot, workId)
  if (!state) throw new NovelForgeError('s3-not-started', 'S4 尚未开始，找不到续写状态。')
  if (!state.s4 || ![S4_PHASE.ENDING_WRITTEN, S4_PHASE.FINAL_REVIEWED].includes(state.s4.phase)) {
    throw new NovelForgeError('s4-final-review-not-ready', '作者确认结局之前不能开始 S4 全书终审。')
  }
  const rounds = Array.isArray(state.s4.finalReviewRounds) ? state.s4.finalReviewRounds : []
  if (rounds.length >= FINAL_REVIEW_MAX_ROUNDS && state.s4.phase === S4_PHASE.FINAL_REVIEWED) {
    return { done: true, rounds: rounds.length, message: '已执行 2 轮终审上限，不再发起新审读。', latest: state.s4.finalReview ?? null }
  }
  const round = rounds.length + 1
  if (round > FINAL_REVIEW_MAX_ROUNDS) {
    throw new NovelForgeError('s4-final-review-cap', '终审最多 2 轮；已达到上限。')
  }
  const dir = `continuation/reports/final-review/round-${round}`
  const chapters = await activeChapterTexts(state, dataRoot, workId)
  const archives = await loadS3Archives(dataRoot, workId)
  const reference = buildReferenceText(archives)
  const chunks = chunkChapters(chapters)
  await writeS3Prose(dataRoot, workId, `${dir}/manifest.json`, `${JSON.stringify({
    round, createdAt: nowIso(), chapterCount: chapters.length,
    addedChars: chapters.reduce((sum, item) => sum + item.charCount, 0),
    chunks: chunks.map((list, index) => ({
      index: index + 1, chapterIds: list.map(item => item.chapterId),
    })),
    referenceChars: reference.length, model: { provider, model },
    maxRounds: FINAL_REVIEW_MAX_ROUNDS,
  }, null, 2)}\n`)

  state.s4.finalReview = {
    ...(state.s4.finalReview ?? {}),
    status: 'in-progress', round, startedAt: state.s4.finalReview?.round === round ? state.s4.finalReview.startedAt : nowIso(),
    chunksTotal: chunks.length,
    chunksDone: state.s4.finalReview?.round === round && Array.isArray(state.s4.finalReview.chunksDone)
      ? state.s4.finalReview.chunksDone : [],
  }
  await writeS3State(dataRoot, workId, state)

  const allFindings = []
  const allRejected = []
  for (let index = 0; index < chunks.length; index += 1) {
    const chunkNumber = index + 1
    const chunkChaptersList = chunks[index]
    const chunkFile = `${dir}/chunk-${String(chunkNumber).padStart(2, '0')}.json`
    let chunkDoc = null
    try {
      chunkDoc = JSON.parse(await readS3Text(dataRoot, workId, chunkFile))
    } catch {
      chunkDoc = null
    }
    if (!chunkDoc) {
      const messages = buildChunkReviewMessages({
        chunkNumber, chunkTotal: chunks.length,
        chapterIds: chunkChaptersList.map(item => item.chapterId),
        chapterText: chapterChunkText(chunkChaptersList),
        reference,
      })
      const result = await callS3Json({
        llm, provider, model, system: messages.system, prompt: messages.prompt,
        maxTokens: messages.maxTokens, attempts: 2, validate: raw => normalizeChunkReview(raw, chunkChaptersList),
      })
      const normalized = result.parsed
      chunkDoc = {
        round, chunkNumber, createdAt: nowIso(),
        chapterIds: chunkChaptersList.map(item => item.chapterId),
        findings: normalized.findings, rejected: normalized.rejected,
        usage: result.usage, attempts: result.attempts,
        model: { provider, model },
      }
      await writeS3Prose(dataRoot, workId, chunkFile, `${JSON.stringify(chunkDoc, null, 2)}\n`)
    }
    allFindings.push(...(chunkDoc.findings ?? []))
    allRejected.push(...(chunkDoc.rejected ?? []).map(item => ({ chunkNumber, ...item })))
    const fresh = await readS3State(dataRoot, workId)
    if (fresh && fresh.s4) {
      if (fresh.s4.finalReview?.round !== round) fresh.s4.finalReview = { ...(fresh.s4.finalReview ?? {}), round, startedAt: nowIso() }
      fresh.s4.finalReview.status = 'in-progress'
      fresh.s4.finalReview.round = round
      fresh.s4.finalReview.chunksTotal = chunks.length
      fresh.s4.finalReview.chunksDone = Array.from(new Set([...(fresh.s4.finalReview.chunksDone ?? []), chunkNumber])).sort((a, b) => a - b)
      await writeS3State(dataRoot, workId, fresh)
    }
  }

  const outlines = (state.arcs ?? []).map(arc => {
    const rows = (arc.chapters ?? []).map(chapter =>
      `第${chapter.number}章《${chapter.title}》：目标=${clipText(chapter.goal, 70)}；转折=${clipText(chapter.turn, 70)}；代价=${clipText(chapter.cost, 70)}；末拍=${clipText(chapter.endingBeat, 70)}`).join('\n')
    return `[${arc.id}] ${arc.title}｜${clipText(arc.arcGoal, 160)}\n${rows}`
  }).join('\n')
  const lastChapter = chapters.at(-1)
  const structuralFile = `${dir}/structural.json`
  let structural = null
  try {
    structural = JSON.parse(await readS3Text(dataRoot, workId, structuralFile))
  } catch {
    structural = null
  }
  if (!structural) {
    const messages = buildStructuralReviewMessages({
      outlines: clipText(outlines, 30000), openThreads: threadsForPrompt(archives),
      endingChapterText: `第${lastChapter.number}章《${lastChapter.title}》\n${lastChapter.text}`,
    })
    const result = await callS3Json({
      llm, provider, model, system: messages.system, prompt: messages.prompt,
      maxTokens: messages.maxTokens, attempts: 2,
      validate: raw => normalizeStructuralReview(raw, lastChapter.text),
    })
    structural = {
      round, createdAt: nowIso(), ...result.parsed,
      usage: result.usage, attempts: result.attempts, model: { provider, model },
    }
    await writeS3Prose(dataRoot, workId, structuralFile, `${JSON.stringify(structural, null, 2)}\n`)
  }

  const findings = dedupeS4Findings(allFindings)
  const remaining = findings.filter(item => ['blocking', 'important'].includes(item.severity))
  const summary = {
    round, createdAt: nowIso(), status: 'reviewed',
    chunks: chunks.length, chunkFindings: findings.length,
    rejectedUnlocatable: allRejected.length,
    structuralFindings: structural.findings.length,
    ending: structural.ending,
    threads: structural.threads,
    findings: findings.concat(structural.findings),
    remainingCount: remaining.length + structural.findings.filter(item => ['blocking', 'important'].includes(item.severity)).length,
    remaining: remaining.concat(structural.findings.filter(item => ['blocking', 'important'].includes(item.severity))),
    structuralFile, model: { provider, model },
  }
  await writeS3Prose(dataRoot, workId, `${dir}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`)

  const fresh = await readS3State(dataRoot, workId)
  fresh.s4.finalReviewRounds = [...(fresh.s4.finalReviewRounds ?? []).filter(item => item.round !== round), {
    round, at: nowIso(), chunks: chunks.length,
    findings: summary.findings.length, remainingCount: summary.remainingCount,
    file: `${dir}/summary.json`,
  }]
  fresh.s4.finalReviewRounds.sort((a, b) => a.round - b.round)
  fresh.s4.finalReview = {
    round, status: 'reviewed', completedAt: nowIso(),
    summaryFile: `${dir}/summary.json`, remainingCount: summary.remainingCount,
    remaining: summary.remaining, ending: summary.ending, threads: summary.threads,
    model: { provider, model },
  }
  fresh.s4.phase = S4_PHASE.FINAL_REVIEWED
  addHistory(fresh, 's4-final-review-completed', {
    round, chunks: chunks.length, findings: summary.findings.length,
    remainingCount: summary.remainingCount,
  })
  await writeS3State(dataRoot, workId, fresh)
  return summary
}

export async function recordS4Acceptance({ dataRoot, workId, accepted, note }) {
  const state = await readS3State(dataRoot, workId)
  if (!state?.s4) throw new NovelForgeError('s4-not-started', 'S4 进度标记尚未建立。')
  if (accepted !== true) throw new NovelForgeError('s4-acceptance-not-accepted', '只有作者明确认可后才能记录最终验收。')
  if (!Array.isArray(state.s4.finalReviewRounds) || state.s4.finalReviewRounds.length === 0) {
    throw new NovelForgeError('s4-final-review-missing', '尚未执行全书终审，不能记录最终验收。')
  }
  const report = await buildS4ContinuityReport(dataRoot, workId, { write: false })
  if (!report.verification.ok) {
    throw new NovelForgeError('s4-verification-failed', 'verifyS3 未通过，不能记录最终验收。')
  }
  state.s4.acceptance = {
    accepted: true, acceptedAt: nowIso(), acceptedBy: 'author',
    note: typeof note === 'string' ? note.slice(0, 1000) : '',
    addedChars: report.addedChars, endingChapter: report.finalArc.endingChapter,
  }
  state.s4.phase = S4_PHASE.ACCEPTED
  addHistory(state, 's4-final-acceptance-recorded', {
    acceptedAt: state.s4.acceptance.acceptedAt, addedChars: report.addedChars,
    endingChapter: report.finalArc.endingChapter,
  })
  await writeS3State(dataRoot, workId, state)
  const finalReport = await buildS4ContinuityReport(dataRoot, workId, { write: false })
  await writeS3Prose(dataRoot, workId, 'continuation/reports/final-acceptance.json',
    `${JSON.stringify({ schemaVersion: 1, stage: 'S4', workId, ...state.s4.acceptance, finalReport }, null, 2)}\n`)
  return state.s4.acceptance
}
