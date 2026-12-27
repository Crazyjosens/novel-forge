/**
 * Deterministic S2 verification. It reads the saved artifacts, re-locates every
 * quoted substring in the immutable source, verifies coverage and the 20-fact
 * random audit, and writes `truth/validation-report.json`.
 */
import { randomBytes } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-write.js'
import { buildProductionContext, readProductionInput, verifyImportedBook } from './import.js'
import { readWorkRecord, readVersion } from './store.js'
import {
  MANIFEST_FILE, VALIDATION_FILE, batchCacheFile, nowIso, readJsonIfExists,
  readState, truthDir,
} from './s2-store.js'
import {
  FACT_CATEGORIES, THREAD_KINDS, sha256,
} from './s2-schema.js'

function quoteValid(ev, chapterMap) {
  if (!ev || typeof ev !== 'object') return { ok: false, reason: 'evidence-not-object' }
  const chapter = chapterMap.get(ev.chapterId)
  if (!chapter) return { ok: false, reason: 'chapter-not-found' }
  if (typeof ev.quote !== 'string' || ev.quote.trim() === '') return { ok: false, reason: 'quote-empty' }
  const found = chapter.raw.indexOf(ev.quote)
  if (found < 0) return { ok: false, reason: 'quote-not-found' }
  if (Number.isInteger(ev.quoteOffset) && ev.quoteOffset !== found) {
    return { ok: false, reason: 'quote-offset-mismatch' }
  }
  if (ev.sequence !== undefined && ev.sequence !== chapter.sequence) return { ok: false, reason: 'sequence-mismatch' }
  if (ev.sourceChapterNumber !== undefined && ev.sourceChapterNumber !== chapter.sourceChapterNumber) {
    return { ok: false, reason: 'chapter-number-mismatch' }
  }
  if (ev.chapterLabel !== undefined && ev.chapterLabel !== chapter.chapterLabel) {
    return { ok: false, reason: 'chapter-label-mismatch' }
  }
  return { ok: true, offset: found, chapter }
}

function makeAuditor(chapterMap) {
  const issues = []
  const stats = { evidenceChecked: 0, unsupportedEvidence: 0, missingEvidenceEntries: 0 }
  const issue = message => {
    if (issues.length < 200) issues.push(message)
    else if (issues.length === 200) issues.push('…（其余问题已截断）')
  }
  const evidenceArray = (items, label, required = true) => {
    if (!Array.isArray(items) || items.length === 0) {
      if (required) {
        stats.missingEvidenceEntries += 1
        issue(`${label}: 缺少证据`)
      }
      return false
    }
    let allOk = true
    for (const [index, ev] of items.entries()) {
      stats.evidenceChecked += 1
      const result = quoteValid(ev, chapterMap)
      if (!result.ok) {
        stats.unsupportedEvidence += 1
        allOk = false
        issue(`${label}[${index}]: ${result.reason}`)
      }
    }
    return allOk
  }
  return { issues, stats, issue, evidenceArray }
}

function validateTruth(doc, auditor, chapterMap) {
  if (!doc || typeof doc !== 'object') { auditor.issue('truth.json 缺失或不是对象'); return }
  if (doc.schemaVersion !== 1) auditor.issue('truth.json schemaVersion 不是 1')
  const facts = Array.isArray(doc.facts) ? doc.facts : null
  if (!facts) { auditor.issue('truth.facts 不是数组'); return }
  if (facts.length === 0) auditor.issue('truth.facts 为空')
  const ids = new Set()
  for (const [index, fact] of facts.entries()) {
    const label = `truth.facts[${index}]`
    if (!fact || typeof fact !== 'object') { auditor.issue(`${label}: 不是对象`); continue }
    if (typeof fact.id !== 'string' || !fact.id) auditor.issue(`${label}: 缺 id`)
    else if (ids.has(fact.id)) auditor.issue(`${label}: id 重复 ${fact.id}`)
    else ids.add(fact.id)
    if (!FACT_CATEGORIES.includes(fact.category)) auditor.issue(`${label}: category 不合法`)
    for (const field of ['subject', 'predicate', 'object', 'sourceChapter', 'quote']) {
      if (typeof fact[field] !== 'string' || fact[field].trim() === '') auditor.issue(`${label}: ${field} 缺失`)
    }
    if (fact.status !== '明说' && fact.status !== '推断') auditor.issue(`${label}: status 必须是明说/推断`)
    auditor.evidenceArray(fact.evidence, `${label}.evidence`, true)
    if (Array.isArray(fact.evidence) && fact.evidence.length > 0) {
      const primary = fact.evidence[0]
      if (fact.sourceChapter !== primary.chapterId) auditor.issue(`${label}: sourceChapter 与主证据不一致`)
      if (fact.quote !== primary.quote) auditor.issue(`${label}: quote 与主证据不一致`)
      auditor.stats.evidenceArrayFacts = (auditor.stats.evidenceArrayFacts || 0) + 1
    } else {
      auditor.stats.evidenceArrayFacts = auditor.stats.evidenceArrayFacts || 0
    }
  }
  const contradictions = Array.isArray(doc.contradictions) ? doc.contradictions : []
  if (!Array.isArray(doc.contradictions)) auditor.issue('truth.contradictions 不是数组')
  for (const [index, item] of contradictions.entries()) {
    const label = `truth.contradictions[${index}]`
    if (!item || typeof item !== 'object') { auditor.issue(`${label}: 不是对象`); continue }
    if (typeof item.description !== 'string' || !item.description.trim()) auditor.issue(`${label}: 缺 description`)
    if (item.status !== '矛盾') auditor.issue(`${label}: status 必须是“矛盾”`)
    if (!Array.isArray(item.evidence) || item.evidence.length < 2) {
      auditor.stats.missingEvidenceEntries += 1
      auditor.issue(`${label}: 至少需要两条证据`)
    } else auditor.evidenceArray(item.evidence, `${label}.evidence`, true)
  }
  const uncertainties = Array.isArray(doc.uncertainties) ? doc.uncertainties : []
  if (!Array.isArray(doc.uncertainties)) auditor.issue('truth.uncertainties 不是数组')
  for (const [index, item] of uncertainties.entries()) {
    const label = `truth.uncertainties[${index}]`
    if (!item || typeof item !== 'object' || typeof item.description !== 'string' || !item.description.trim()) {
      auditor.issue(`${label}: 缺 description`)
    }
    auditor.evidenceArray(item?.evidence, `${label}.evidence`, true)
  }
  if (doc.stats?.factCount !== facts.length) auditor.issue('truth.stats.factCount 与事实数不一致')
  if (doc.stats?.contradictionCount !== contradictions.length) auditor.issue('truth.stats.contradictionCount 不一致')
}

function validateClaim(claim, label, auditor) {
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
    auditor.issue(`${label}: 不是对象`); return
  }
  if (typeof claim.text !== 'string' || !claim.text.trim()) auditor.issue(`${label}: 缺 text`)
  auditor.evidenceArray(claim.evidence, `${label}.evidence`, true)
}

function validateVoice(doc, auditor, requiredCharacters = []) {
  if (!doc || typeof doc !== 'object') { auditor.issue('voice.json 缺失或不是对象'); return }
  if (doc.schemaVersion !== 1) auditor.issue('voice.json schemaVersion 不是 1')
  validateClaim(doc.narrator?.summary, 'voice.narrator.summary', auditor)
  for (const dimension of ['tone', 'pov', 'rhythm', 'humor', 'cruelty', 'romance']) {
    const items = doc[dimension]
    if (!Array.isArray(items) || items.length === 0) {
      auditor.issue(`voice.${dimension}: 必须是非空数组`); continue
    }
    items.forEach((claim, index) => validateClaim(claim, `voice.${dimension}[${index}]`, auditor))
  }
  if (!Array.isArray(doc.terms) || doc.terms.length === 0) auditor.issue('voice.terms: 必须是非空数组')
  else doc.terms.forEach((term, index) => {
    if (!term || typeof term.term !== 'string' || !term.term.trim() || typeof term.usage !== 'string' || !term.usage.trim()) {
      auditor.issue(`voice.terms[${index}]: 缺 term/usage`)
    }
    auditor.evidenceArray(term?.evidence, `voice.terms[${index}].evidence`, true)
  })
  const cards = Array.isArray(doc.characterVoices) ? doc.characterVoices : null
  if (!cards) auditor.issue('voice.characterVoices 不是数组')
  else {
    for (const required of requiredCharacters) {
      if (!cards.some(card => card?.character === required)) auditor.issue(`voice.characterVoices 缺主要人物卡：${required}`)
    }
    cards.forEach((card, index) => {
      const label = `voice.characterVoices[${index}]`
      if (!card || typeof card !== 'object' || typeof card.character !== 'string' || !card.character.trim()) {
        auditor.issue(`${label}: 缺 character`); return
      }
      validateClaim(card.summary, `${label}.summary`, auditor)
      for (const key of ['speechLength', 'diction', 'avoidance', 'underPressure']) {
        validateClaim(card[key], `${label}.${key}`, auditor)
      }
      validateClaim(card.forbiddenExpressions, `${label}.forbiddenExpressions`, auditor)
      if (card.forbiddenExpressions?.basis !== '推断') auditor.issue(`${label}.forbiddenExpressions: basis 应为推断`)
    })
  }
  if (Array.isArray(doc.quotes)) auditor.evidenceArray(doc.quotes, 'voice.quotes', false)
}

function validateThreadObject(thread, label, auditor, expectedStatus) {
  if (!thread || typeof thread !== 'object') { auditor.issue(`${label}: 不是对象`); return }
  if (typeof thread.id !== 'string' || !thread.id) auditor.issue(`${label}: 缺 id`)
  if (!THREAD_KINDS.includes(thread.kind)) auditor.issue(`${label}: kind 不合法`)
  for (const field of ['title', 'description']) {
    if (typeof thread[field] !== 'string' || !thread[field].trim()) auditor.issue(`${label}: 缺 ${field}`)
  }
  if (expectedStatus && thread.status !== expectedStatus) auditor.issue(`${label}: status 应为 ${expectedStatus}`)
  auditor.evidenceArray(thread.evidence, `${label}.evidence`, true)
}

function validateThreads(doc, auditor) {
  if (!doc || typeof doc !== 'object') { auditor.issue('open_threads.json 缺失或不是对象'); return }
  if (doc.schemaVersion !== 1) auditor.issue('open_threads.json schemaVersion 不是 1')
  for (const [key, status] of [['open', 'open'], ['resolved', 'resolved']]) {
    if (!Array.isArray(doc[key])) { auditor.issue(`open_threads.${key} 不是数组`); continue }
    doc[key].forEach((thread, index) => validateThreadObject(thread, `open_threads.${key}[${index}]`, auditor, status))
  }
}

function validateBrief(doc, auditor, threadDoc) {
  if (!doc || typeof doc !== 'object') { auditor.issue('continuation_brief.json 缺失或不是对象'); return }
  if (doc.schemaVersion !== 1) auditor.issue('continuation_brief.schemaVersion 不是 1')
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
  for (const [section, fields] of Object.entries(sections)) {
    const items = doc[section]
    if (!Array.isArray(items) || items.length === 0) {
      auditor.issue(`brief.${section}: 必须是非空数组`); continue
    }
    items.forEach((item, index) => {
      const label = `brief.${section}[${index}]`
      if (!item || typeof item !== 'object') { auditor.issue(`${label}: 不是对象`); return }
      for (const field of fields) {
        if (field === 'characters') {
          if (!Array.isArray(item.characters) || item.characters.length < 2) auditor.issue(`${label}.characters 不合法`)
        } else if (typeof item[field] !== 'string' || !item[field].trim()) {
          auditor.issue(`${label}.${field} 缺失`)
        }
      }
      auditor.evidenceArray(item.evidence, `${label}.evidence`, true)
      if (!Array.isArray(item.factIds) || item.factIds.length === 0) auditor.issue(`${label}.factIds 缺失`)
    })
  }
  const openIds = new Set((threadDoc?.open ?? []).map(thread => thread?.id))
  if (!Array.isArray(doc.openThreads)) auditor.issue('brief.openThreads 不是数组')
  else doc.openThreads.forEach((thread, index) => {
    validateThreadObject(thread, `brief.openThreads[${index}]`, auditor, 'open')
    if (!openIds.has(thread?.id)) auditor.issue(`brief.openThreads[${index}]: id 不在 open_threads.open 中`)
  })
  for (const id of doc.openThreadIds ?? []) if (!openIds.has(id)) auditor.issue(`brief.openThreadIds: 未知 id ${id}`)
}

function seededPick(items, count, seedHex) {
  let state = Number.parseInt(seedHex.slice(0, 8), 16) >>> 0
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const j = Math.floor(next() * (index + 1))
    ;[copy[index], copy[j]] = [copy[j], copy[index]]
  }
  return copy.slice(0, Math.min(count, copy.length))
}

function shortHash(value) {
  return sha256(value).slice(0, 16)
}

/**
 * Verify S2 on disk. Always returns a report; `writeReport` also persists it as
 * truth/validation-report.json.
 */
export async function verifyS2(dataRoot, workId, options = {}) {
  const checkedAt = nowIso()
  const report = {
    schemaVersion: 1,
    stage: 'S2',
    workId,
    checkedAt,
    ok: false,
    issues: [],
  }
  try {
    const dir = truthDir(dataRoot, workId)
    const manifest = await readJsonIfExists(join(dir, MANIFEST_FILE))
    const truth = await readJsonIfExists(join(dir, 'truth.json'))
    const voice = await readJsonIfExists(join(dir, 'voice.json'))
    const threads = await readJsonIfExists(join(dir, 'open_threads.json'))
    const brief = await readJsonIfExists(join(dir, 'continuation_brief.json'))
    const state = await readState(dataRoot, workId)
    if (!manifest) throw new Error('缺少 truth/manifest.json')
    if (!truth) throw new Error('缺少 truth/truth.json')
    if (!voice) throw new Error('缺少 truth/voice.json')
    if (!threads) throw new Error('缺少 truth/open_threads.json')
    if (!brief) throw new Error('缺少 truth/continuation_brief.json')
    if (!state) throw new Error('缺少 truth/extraction-state.json')
    const importCheck = await verifyImportedBook(dataRoot, workId)
    if (!importCheck.ok) {
      report.issues.push(...(importCheck.issues ?? ['S1 导入校验未通过']).slice(0, 10).map(item => `import: ${item}`))
    }
    const context = await buildProductionContext(dataRoot, workId)
    const chapterMap = new Map(context.chapters.map(chapter => [chapter.chapterId, chapter]))
    const auditor = makeAuditor(chapterMap)
    validateTruth(truth, auditor, chapterMap)
    validateVoice(voice, auditor, truth.stats?.requiredMainCharacters ?? [])
    validateThreads(threads, auditor)
    validateBrief(brief, auditor, threads)
    report.schemaValid = auditor.issues.length === 0
    report.issues.push(...auditor.issues)
    report.evidenceAudit = {
      evidenceChecked: auditor.stats.evidenceChecked,
      unsupportedEvidence: auditor.stats.unsupportedEvidence,
      missingEvidenceEntries: auditor.stats.missingEvidenceEntries,
      allStoredEvidenceExact: auditor.issues.length === 0 && auditor.stats.unsupportedEvidence === 0,
    }
    report.contradictionsSeparated = Array.isArray(truth.contradictions) &&
      truth.contradictions.every(item => item.status === '矛盾') &&
      truth.facts.every(item => item.status === '明说' || item.status === '推断')
    report.truthCoverage = {
      facts: truth.facts.length,
      factsWithEvidence: truth.facts.filter(fact => Array.isArray(fact.evidence) && fact.evidence.length > 0).length,
      contradictions: truth.contradictions.length,
      uncertainties: truth.uncertainties.length,
      requiredMainCharacters: truth.stats?.requiredMainCharacters ?? [],
      characterVoiceCards: voice.characterVoices?.length ?? 0,
    }
    report.briefSectionsPresent = ['currentSituation', 'characterGoals', 'misunderstandings', 'whoKnowsWhat',
      'whereabouts', 'relationships', 'hardConstraints', 'nextChapterMustNot']
      .filter(section => Array.isArray(brief[section]) && brief[section].length > 0)
    report.asOf = brief.asOf ?? null

    // Manifest/output hashes and coverage.
    if (manifest.stage !== 'S2') report.issues.push('manifest.stage 不是 S2')
    if (manifest.scope?.continuationProseGenerated !== false) report.issues.push('manifest 未声明未生成续写正文')
    if (manifest.scope?.publicExportAllowed !== false) report.issues.push('manifest 公开导出许可不是 false')
    const chaptersText = (await readProductionInput(dataRoot, workId, 'source/chapters.jsonl')).toString('utf8')
    const sourceTableSha256 = sha256(chaptersText)
    if (manifest.source?.chaptersSha256 !== sourceTableSha256) report.issues.push('manifest 章节表哈希与 S1 源文件不一致')
    if (truth.source?.chaptersSha256 !== sourceTableSha256) report.issues.push('truth.source 章节表哈希与 S1 源文件不一致')
    let outputHashOk = true
    for (const output of manifest.outputs ?? []) {
      const relative = String(output.file ?? '').replace(/^truth\//, '')
      const file = join(dir, relative)
      try {
        const text = await readFile(file, 'utf8')
        if (sha256(text) !== output.sha256) {
          outputHashOk = false
          report.issues.push(`产物哈希不一致：${output.file}`)
        }
      } catch {
        outputHashOk = false
        report.issues.push(`产物不存在：${output.file}`)
      }
    }
    report.outputHashOk = outputHashOk
    report.coverage = {
      chapterCount: context.chapters.length,
      plannedBatches: state.plan.batchCount,
      completedBatches: state.batches.filter(batch => batch.status === 'completed').length,
      requiredBatchesComplete: state.batches.every(batch => batch.status === 'completed'),
      chaptersCovered: new Set(state.batches.filter(batch => batch.status === 'completed').flatMap(batch => batch.chapterIds)).size,
      missingChapterIds: context.chapters
        .filter(chapter => !state.batches.some(batch => batch.status === 'completed' && batch.chapterIds.includes(chapter.chapterId)))
        .map(chapter => chapter.chapterId).slice(0, 30),
      lastSourceChapterId: context.chapters.at(-1)?.chapterId ?? null,
      lastSourceChapterNumber: context.chapters.at(-1)?.sourceChapterNumber ?? null,
      nextWriterChapter: manifest.source?.nextWriterChapter ?? null,
      breakpointMatched: manifest.source?.lastSourceChapterId === context.chapters.at(-1)?.chapterId,
      sourceChapterTableHash: sourceTableSha256,
      recordedLastSourceChapterId: manifest.source?.lastSourceChapterId ?? null,
      recordedNextWriterChapter: manifest.source?.nextWriterChapter ?? null,
    }
    if (manifest.source?.chapterCount !== context.chapters.length) report.issues.push('manifest 章节数与当前导入不一致')
    if (!report.coverage.requiredBatchesComplete) report.issues.push('存在未完成的抽取批次')
    if (report.coverage.missingChapterIds.length > 0) report.issues.push('存在未覆盖的原书章节')
    if (!report.coverage.breakpointMatched) report.issues.push('最后原书章节与断点记录不一致')
    const recordedBreakpoint = manifest.source?.lastSourceChapterId
    if (recordedBreakpoint !== context.chapters.at(-1)?.chapterId) {
      report.issues.push('当前最后原书章节不是 S1/manifest 记录的断点章节')
    }
    if (manifest.batches?.completed !== report.coverage.completedBatches) report.issues.push('manifest 批次数不一致')
    report.batchCaches = { checked: 0, missing: 0 }
    for (const batch of state.batches) {
      if (batch.status !== 'completed') continue
      report.batchCaches.checked += 1
      try { await access(batchCacheFile(dataRoot, workId, batch.id)) }
      catch { report.batchCaches.missing += 1; report.issues.push(`批次缓存缺失：${batch.id}`) }
    }

    // Random audit: exactly 20 when the store has at least 20 facts.
    const seed = options.seed ?? randomBytes(8).toString('hex')
    const sample = seededPick(truth.facts, 20, seed)
    const sampleItems = sample.map(fact => {
      const primary = fact.evidence?.[0]
      const chapter = primary ? chapterMap.get(primary.chapterId) : null
      const found = chapter ? chapter.raw.indexOf(primary.quote) : -1
      const actualHash = chapter ? sha256(chapter.raw) : null
      return {
        factId: fact.id, category: fact.category, subject: fact.subject,
        predicate: fact.predicate, object: fact.object, status: fact.status,
        sourceChapter: fact.sourceChapter, sourceChapterNumber: fact.sourceChapterNumber,
        quote: fact.quote, quoteOffset: fact.quoteOffset, quoteFoundAt: found,
        verified: Boolean(chapter && found >= 0 && found === fact.quoteOffset &&
          actualHash === chapter.sha256 && primary?.chapterId === fact.sourceChapter && primary?.quote === fact.quote),
        chapterSha256Matches: Boolean(chapter && actualHash === chapter.sha256),
      }
    })
    const sampleOk = sampleItems.every(item => item.verified)
    report.randomFactSample = {
      requested: 20,
      sampleSize: sampleItems.length,
      seed,
      allVerified: sampleOk,
      items: sampleItems,
    }
    if (!sampleOk) report.issues.push('随机 20 条事实抽检未全部通过')
    report.sampleSufficientFor20 = sampleItems.length === 20

    const work = await readWorkRecord(dataRoot, workId)
    const version1 = await readVersion(dataRoot, workId, 1)
    const versionFiles = await readFile(join(truthDir(dataRoot, workId), '..', 'versions', 'v000001.md'), 'utf8').catch(() => null)
    report.noContinuationProse = {
      workType: work.type,
      currentVersion: work.currentVersion,
      versionCount: work.versions?.length ?? 0,
      version1Empty: typeof version1.content === 'string' && version1.content.trim() === '',
      version1HashMatches: typeof version1.content === 'string' && versionFiles === version1.content,
    }
    if (work.type !== 'private_continuation_no_publish') report.issues.push('作品类型不是 private_continuation_no_publish')
    if (work.currentVersion !== 1 || work.versions?.length !== 1 || !report.noContinuationProse.version1Empty) {
      report.issues.push('S2 验证时发现续写正文/版本已生成（S2 不应生成任何续写正文）')
    }

    report.ok = report.schemaValid && report.contradictionsSeparated &&
      auditor.stats.unsupportedEvidence === 0 && auditor.stats.missingEvidenceEntries === 0 &&
      sampleOk && report.coverage.requiredBatchesComplete && report.coverage.missingChapterIds.length === 0 &&
      report.coverage.breakpointMatched && report.outputHashOk && report.batchCaches.missing === 0 &&
      report.noContinuationProse.version1Empty && work.type === 'private_continuation_no_publish' &&
      report.issues.length === 0
  } catch (error) {
    report.issues.push(error instanceof Error ? error.message : String(error))
    report.ok = false
  }
  if (options.writeReport !== false) {
    try {
      await writeJsonAtomic(join(truthDir(dataRoot, workId), VALIDATION_FILE), report)
    } catch {
      // Keep the returned report truthful even if the report file cannot be written.
      report.reportWriteFailed = true
    }
  }
  return report
}
