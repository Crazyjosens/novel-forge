/**
 * S4.0 safety gates layered on the existing S3 continuation engine.
 *
 * The module does not add a model entry or a storage layer: it writes small
 * JSON/Markdown artifacts under the existing work directory and records the
 * gate state inside continuation/state.json (`state.s4.safety`). Handoff and
 * contract generation are deterministic, built only from the existing S2
 * truth/voice/thread/brief archives and the S3 arc plan.
 */
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { readWorkRecord, stageWorkVersion } from './store.js'
import { clipText, sha256 } from './s2-schema.js'
import { activeAttemptOf, addedCharCount, ensureS4State } from './s4.js'
import { loadS3Archives } from './s3-context.js'
import { invalidateChapterMemory, promoteChapterMemoryProposal } from './s3-memory.js'
import {
  addHistory, nowIso, readLedger, readS3State, readS3Text, writeLedger,
  writeS3Prose, writeS3State, commitS3State, activeContinuationText,
} from './s3-store.js'

export const S40_FILES = Object.freeze({
  handoff: 'continuation/safety/handoff.json',
  handoffMarkdown: 'continuation/safety/handoff.md',
  contract: 'continuation/safety/direction-contract.json',
  trialMarkdown: 'continuation/safety/trial-reading.md',
})

export const S40_GATE = Object.freeze({
  HANDOFF_PENDING: 'handoff-pending',
  HANDOFF_REJECTED: 'handoff-rejected',
  HANDOFF_APPROVED: 'handoff-approved',
  TRIAL_REJECTED: 'trial-rejected',
  TRIAL_APPROVED: 'trial-approved',
})

export function ensureS40State(state) {
  const s4 = ensureS4State(state)
  if (!s4) return null
  if (!s4.safety || typeof s4.safety !== 'object' || Array.isArray(s4.safety)) {
    s4.safety = {
      schemaVersion: 1,
      gate: S40_GATE.HANDOFF_PENDING,
      handoff: null,
      directionContract: null,
      trial: null,
      batchCheckups: [],
      deviationChecks: [],
      rollbacks: [],
      createdAt: nowIso(),
    }
  }
  const safety = s4.safety
  if (!S40_GATE_TRAILER.has(safety.gate)) safety.gate = S40_GATE.HANDOFF_PENDING
  if (!Array.isArray(safety.batchCheckups)) safety.batchCheckups = []
  if (!Array.isArray(safety.deviationChecks)) safety.deviationChecks = []
  if (!Array.isArray(safety.rollbacks)) safety.rollbacks = []
  return safety
}

const S40_GATE_TRAILER = new Set(Object.values(S40_GATE))

export function firstContinuationChapter(state) {
  const firstArc = Array.isArray(state?.arcs) && state.arcs.length > 0 ? state.arcs[0]?.startChapter : null
  if (Number.isInteger(firstArc) && firstArc > 0) return firstArc
  if (Number.isInteger(state?.plan?.sourceLastChapterNumber)) return state.plan.sourceLastChapterNumber + 1
  return Number.isInteger(state?.plan?.nextChapterNumber) ? state.plan.nextChapterNumber : 1
}

function isChapterComplete(state, number) {
  const chapter = (state.chapters ?? []).find(item => item.number === number)
  const attempt = activeAttemptOf(chapter)
  return Boolean(attempt && attempt.stage === 'complete' && attempt.textFile)
}

export function s40Status(state) {
  const safety = state?.s4?.safety
  if (!safety) return { active: false, gate: null, handoff: null, contract: null, trial: null }
  return {
    active: true,
    gate: safety.gate,
    handoff: safety.handoff ? {
      id: safety.handoff.id, status: safety.handoff.status,
      generatedAt: safety.handoff.generatedAt, decision: safety.handoff.decision ?? null,
      file: S40_FILES.handoff, markdownFile: S40_FILES.handoffMarkdown,
    } : null,
    directionContract: safety.directionContract ? {
      id: safety.directionContract.id, frozenAt: safety.directionContract.frozenAt,
      sha256: safety.directionContract.sha256, file: S40_FILES.contract,
    } : null,
    trial: safety.trial ? {
      startChapter: safety.trial.startChapter, endChapter: safety.trial.endChapter,
      chapters: safety.trial.chapters, ready: Boolean(safety.trial.ready),
      decision: safety.trial.decision ?? null,
    } : null,
    batchCheckups: safety.batchCheckups.length,
    deviationChecks: safety.deviationChecks.length,
    rollbacks: safety.rollbacks.length,
  }
}

function fieldText(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (Array.isArray(value)) return value.map(item => fieldText(item)).filter(Boolean).join('；')
  }
  return ''
}

function latestFactsByCategory(truth) {
  const categories = ['character', 'relationship', 'ability', 'item', 'location', 'state', 'knowledge', 'obligation', 'health_deadline']
  const grouped = []
  for (const category of categories) {
    const items = (truth.facts ?? [])
      .filter(fact => fact.category === category)
      .sort((a, b) => (b.sourceChapterNumber ?? 0) - (a.sourceChapterNumber ?? 0))
      .slice(0, 2)
      .map(fact => ({
        id: fact.id, category, status: fact.status ?? '',
        subject: fact.subject ?? '', predicate: fact.predicate ?? '', object: fact.object ?? '',
        sourceChapterNumber: fact.sourceChapterNumber ?? null,
      }))
    if (items.length) grouped.push({ category, facts: items })
  }
  return grouped
}

function selectRisks({ archives, arc }) {
  const hard = (archives.brief.hardConstraints ?? []).map(item => fieldText(item)).filter(Boolean)
  const threads = archives.threads.open ?? []
  const medicineThread = threads.find(thread => `${thread.title ?? ''}${thread.description ?? ''}`.includes('药'))
  const secretThread = threads.find(thread => /身世|亲生|隐瞒/.test(`${thread.title ?? ''}${thread.description ?? ''}`))
  const chosenThread = medicineThread ?? secretThread ?? threads[0] ?? null
  const voice = archives.voice?.characterVoices ?? []
  const leadNames = voice.slice(0, 4).map(card => card.character).filter(Boolean).join('、')
  return [
    `最易写破的硬约束：${clipText(hard[0] ?? '原书已确认事实不得擅自改写。', 110)}`,
    chosenThread
      ? `关键线索悬置：${clipText(chosenThread.title ?? '', 36)}——${clipText(chosenThread.description ?? '', 90)}`
      : '关键线索回收：原书未回收线索必须在终局前交代，不能凭空遗忘。',
    `人物声线与关系：${leadNames || '主要人物'}在批量续写中最易写成说明书式对白或重复桥段；必须继续遵守声线卡。`,
  ]
}

function buildHandoffDocument({ state, archives }) {
  const arc = state.arcs?.[0] ?? state.arcs?.at(-1) ?? null
  const first = firstContinuationChapter(state)
  const trialNumbers = [first, first + 1, first + 2]
  const trialEnd = first + 2
  const byNumber = new Map((arc?.chapters ?? []).map(chapter => [chapter.number, chapter]))
  const trialPlan = trialNumbers.map(number => {
    const outline = byNumber.get(number) ?? null
    return {
      number,
      title: outline?.title ?? `第${number}章`,
      goal: outline?.goal ?? '',
      obstacle: outline?.obstacle ?? '',
      turn: outline?.turn ?? '',
      cost: outline?.cost ?? '',
      endingBeat: outline?.endingBeat ?? '',
      written: isChapterComplete(state, number),
    }
  })
  const writtenBeyondTrial = (state.chapters ?? [])
    .filter(chapter => chapter.number > trialEnd && activeAttemptOf(chapter)?.stage === 'complete')
    .sort((a, b) => a.number - b.number)
    .map(chapter => {
      const attempt = activeAttemptOf(chapter)
      return {
        number: chapter.number, title: chapter.title ?? chapter.outline?.title ?? '',
        goal: chapter.outline?.goal ?? '', endingBeat: chapter.outline?.endingBeat ?? '',
        charCount: attempt?.charCount ?? 0,
      }
    })
  const pending = (state.chapters ?? [])
    .filter(chapter => chapter.number > trialEnd && chapter.activeAttemptId &&
      activeAttemptOf(chapter)?.stage !== 'complete')
    .sort((a, b) => a.number - b.number)
    .map(chapter => {
      const attempt = activeAttemptOf(chapter)
      return {
        number: chapter.number, title: chapter.title ?? chapter.outline?.title ?? '',
        stage: attempt?.stage ?? 'unknown', rewriteRound: attempt?.rewriteRound ?? 0,
      }
    })
  const contradictions = (archives.truth.contradictions ?? []).map(item => ({
    id: item.id,
    description: item.description ?? '',
    adopted: '保留为原书矛盾，不并入硬事实；续写不主动统一或纠正，涉及处按已写续写与 S2 证据处理，不擅自裁定。',
  }))
  const hardConstraints = (archives.brief.hardConstraints ?? []).map(item => ({
    text: fieldText(item), factIds: item.factIds ?? [],
  }))
  const nextChapterMustNot = (archives.brief.nextChapterMustNot ?? []).map(item => ({
    text: fieldText(item), factIds: item.factIds ?? [],
  }))
  const mustKeepThreads = (archives.threads.open ?? []).map(thread => ({
    id: thread.id, kind: thread.kind ?? '线索', title: thread.title ?? '',
    description: thread.description ?? '',
  }))
  const characterNames = (archives.voice?.characterVoices ?? []).map(card => card.character).filter(Boolean)
  const factsByCategory = latestFactsByCategory(archives.truth)
  const directionSummary = [
    arc?.premise ? `弧前提：${clipText(arc.premise, 260)}` : '',
    arc?.arcGoal ? `弧目标：${clipText(arc.arcGoal, 260)}` : '',
  ].filter(Boolean).join(' ')
  const endingDirection = `目标新增 ${state.s4?.targetMinChars ?? 200000}–${state.s4?.targetMaxChars ?? 300000} 字符内完结：在最后一个续写弧收束主线与核心关系，给主角底线、沈轩与苏颜倾的关系、苏荭中毒/白色药丸线以明确落点；苏晴身世边界不得被揭破；终章不得用“未完待续”收尾。`
  return {
    schemaVersion: 1, stage: 'S4.0', workId: state.workId,
    generatedAt: nowIso(),
    asOf: {
      nextWriterChapter: `ch_${String(first).padStart(3, '0')}`,
      sourceLastChapterId: state.plan?.sourceLastChapterId ?? null,
      sourceLastChapterNumber: state.plan?.sourceLastChapterNumber ?? null,
      currentCursor: state.plan?.nextChapterNumber ?? null,
      currentStatus: state.status, pauseReason: state.pauseReason ?? null,
    },
    source: {
      truthFingerprint: state.plan?.truthFingerprint ?? null,
      arcId: arc?.id ?? null, arcTitle: arc?.title ?? null,
      truthFactCount: archives.truth.facts?.length ?? 0,
      openThreadCount: mustKeepThreads.length,
    },
    breakpoint: {
      currentSituation: (archives.brief.currentSituation ?? []).map(item => fieldText(item)).filter(Boolean),
      arcPremise: arc?.premise ?? '',
      arcGoal: arc?.arcGoal ?? '',
      lastSourceChapterId: state.plan?.sourceLastChapterId ?? null,
      lastSourceChapterNumber: state.plan?.sourceLastChapterNumber ?? null,
    },
    mustKeepThreads,
    characterNames,
    factsByCategory,
    hardConstraints,
    nextChapterMustNot,
    contradictions,
    direction: {
      summary: directionSummary,
      endingDirection,
      targetMinChars: state.s4?.targetMinChars ?? 200000,
      targetMaxChars: state.s4?.targetMaxChars ?? 300000,
    },
    trialPlan,
    writtenBeyondTrial,
    pendingChapters: pending,
    topRisks: selectRisks({ archives, arc }),
    authorDecision: null,
  }
}

function handoffMarkdown(doc) {
  const lines = [
    `# 续写交接单 · ${doc.workId}`,
    '',
    `> S4.0 安全闸门 · 生成于 ${doc.generatedAt} · 依据：S2 真相/声线/线索/简报 + S3 弧规划。`,
    '',
    '## 1. 断点状态',
    `- 原书断点：第 ${doc.breakpoint.lastSourceChapterNumber ?? '?'} 章（${doc.breakpoint.lastSourceChapterId ?? '?'}），下一章 ch_${String(doc.asOf.nextWriterChapter).replace(/^ch_/, '')}。`,
    `- 当前续写游标：第 ${doc.asOf.currentCursor ?? '?'} 章；状态 ${doc.asOf.currentStatus}（${doc.asOf.pauseReason ?? '—'}）。`,
    ...doc.breakpoint.currentSituation.map(text => `- ${text}`),
    `- 续写弧 ${doc.source.arcId ?? '—'}《${doc.source.arcTitle ?? ''}》：${clipText(doc.breakpoint.arcPremise, 280)}`,
    `- 弧目标：${clipText(doc.breakpoint.arcGoal, 280)}`,
    '',
    '## 2. 必须接住的线索（原书未回收，共 ' + doc.mustKeepThreads.length + ' 条）',
    ...doc.mustKeepThreads.map(thread => `- [${thread.id}]《${thread.title}》：${clipText(thread.description, 110)}`),
    '',
    `## 3. 人物称呼/能力/物品/时间线硬事实`,
    `- 主要人物：${doc.characterNames.join('、') || '见声线档案'}`,
    ...doc.factsByCategory.flatMap(group => group.facts.map(fact =>
      `- [${fact.id}]（${group.category}）${fact.subject}｜${fact.predicate}｜${fact.object}（原书第${fact.sourceChapterNumber ?? '?'}章）`)),
    '',
    '### 必须遵守的原书硬约束',
    ...doc.hardConstraints.map(item => `- ${clipText(item.text, 160)}`),
    '### 下一章不能违背',
    ...doc.nextChapterMustNot.map(item => `- ${clipText(item.text, 160)}`),
    '',
    `## 4. 原书矛盾与采用解释（${doc.contradictions.length} 条）`,
    ...doc.contradictions.map(item => `- ${item.id}：${clipText(item.description, 130)}｜采用：${item.adopted}`),
    '',
    '## 5. 续写方向与结局去向',
    `- 方向：${doc.direction.summary || '按已有弧规划推进。'}`,
    `- 结局去向：${doc.direction.endingDirection}`,
    `- 字数目标：${doc.direction.targetMinChars}–${doc.direction.targetMaxChars} 字符（新增续写正文）。`,
    '',
    '## 6. 前三章计划' + (doc.trialPlan.every(item => item.written) ? '（已写，补交作者检查）' : ''),
    ...doc.trialPlan.flatMap(item => [
      `### 第${item.number}章《${item.title}》${item.written ? '（已写）' : ''}`,
      `- 目标：${item.goal}\n- 阻碍：${item.obstacle}\n- 转折：${item.turn}\n- 代价：${item.cost}\n- 末拍：${item.endingBeat}`,
    ]),
    '',
    '## 7. 已写部分摘要（超过前三章的补交，不删除）',
    ...(doc.writtenBeyondTrial.length
      ? doc.writtenBeyondTrial.map(item => `- 第${item.number}章《${item.title}》·${item.charCount}字：目标 ${clipText(item.goal, 100)}；末拍 ${clipText(item.endingBeat, 100)}`)
      : ['- 尚无超过前三章的已完成章节']),
    ...(doc.pendingChapters.length
      ? doc.pendingChapters.map(item => `- 未完成：第${item.number}章《${item.title}》，停在 ${item.stage}（已补丁 ${item.rewriteRound} 轮）。`)
      : []),
    '',
    '## 8. 三条最高风险',
    ...doc.topRisks.map((risk, index) => `${index + 1}. ${risk}`),
    '',
    '## 9. 作者决定',
    '请只选择：**按此续写** / **打回方向 + 一句理由**。',
    '决定记录前，生产引擎停在 `s40_handoff_required`；不会进入批量续写。',
    '',
  ]
  return `${lines.join('\n')}\n`
}

export async function generateS40Handoff(dataRoot, workId) {
  return withDataLock(dataRoot, { purpose: 'S4.0 handoff generation' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', 'S4.0 需要已有 S3 续写状态。')
    const safety = ensureS40State(state)
    if (safety.gate === S40_GATE.HANDOFF_APPROVED || safety.gate === S40_GATE.TRIAL_APPROVED) {
      throw new NovelForgeError('s40-handoff-frozen', '方向契约已冻结；要改方向必须先走回滚/打回流程。')
    }
    const archives = await loadS3Archives(dataRoot, workId)
    if (state.plan?.truthFingerprint && state.plan.truthFingerprint !== archives.truthFingerprint) {
      throw new NovelForgeError('s40-truth-changed', 'S2 档案与 S3 冻结的 truthFingerprint 不一致，拒绝生成交接单。')
    }
    const doc = buildHandoffDocument({ state, archives })
    const jsonText = `${JSON.stringify(doc, null, 2)}\n`
    const mdText = handoffMarkdown(doc)
    const written = await writeS3Prose(dataRoot, workId, S40_FILES.handoff, jsonText)
    await writeS3Prose(dataRoot, workId, S40_FILES.handoffMarkdown, mdText)
    const first = firstContinuationChapter(state)
    const previous = safety.handoff
    safety.handoff = {
      id: `ho-${Date.now().toString(36)}`,
      generatedAt: doc.generatedAt,
      file: S40_FILES.handoff,
      markdownFile: S40_FILES.handoffMarkdown,
      sha256: written.sha256,
      status: 'pending-author',
      decision: null,
      truthFingerprint: doc.source.truthFingerprint,
      previousDecision: previous?.decision ?? null,
    }
    safety.trial = {
      startChapter: first, endChapter: first + 2,
      chapters: [first, first + 1, first + 2],
      ready: [first, first + 1, first + 2].every(number => isChapterComplete(state, number)),
      decision: null,
      createdAt: nowIso(),
    }
    safety.gate = S40_GATE.HANDOFF_PENDING
    if (safety.directionContract) safety.directionContract = null
    addHistory(state, 's40-handoff-generated', {
      handoffId: safety.handoff.id, truthFacts: archives.truth.facts?.length ?? 0,
      openThreads: archives.threads.open?.length ?? 0,
      trialReady: safety.trial.ready,
    })
    await writeS3State(dataRoot, workId, state)
    return { handoff: safety.handoff, trial: safety.trial, gate: safety.gate, file: S40_FILES.handoff, markdownFile: S40_FILES.handoffMarkdown }
  })
}

function buildContract({ handoff, state }) {
  const frozenAt = nowIso()
  return {
    schemaVersion: 1,
    contractId: `dc-${handoff.id}`,
    workId: state.workId,
    frozenAt,
    handoffId: handoff.id,
    handoffSha256: handoff.sha256,
    truthFingerprint: state.plan?.truthFingerprint ?? null,
    direction: handoff.direction,
    mustKeepThreads: handoff.mustKeepThreads,
    characterNames: handoff.characterNames,
    hardConstraints: handoff.hardConstraints,
    nextChapterMustNot: handoff.nextChapterMustNot,
    contradictions: handoff.contradictions,
    topRisks: handoff.topRisks,
    trialChapters: handoff.trialPlan.map(item => item.number),
  }
}

export function directionContractPrompt(contract) {
  const lines = [
    '方向契约（已冻结，作者已批准；写正文与审读都必须遵守）：',
    `续写方向：${contract.direction?.summary ?? ''}`,
    `结局去向：${contract.direction?.endingDirection ?? ''}`,
    `字数目标：新增 ${contract.direction?.targetMinChars ?? 200000}–${contract.direction?.targetMaxChars ?? 300000} 字符。`,
    `必须接住的线索：${(contract.mustKeepThreads ?? []).map(item => `[${item.id}]${item.title}`).join('；')}`,
    `硬约束：${(contract.hardConstraints ?? []).map(item => item.text).join('；')}`,
    `下一章不能：${(contract.nextChapterMustNot ?? []).map(item => item.text).join('；')}`,
    `原书矛盾采用：${(contract.contradictions ?? []).slice(0, 8).map(item => `${item.id} ${item.adopted}`).join('；')}`,
    `最高风险：${(contract.topRisks ?? []).join('；')}`,
    '重大偏离判定：若本章改写主角底线、主线 CP、世界硬规则、已确认事实或核心角色生死，审读必须标 kind=deviation、severity=blocking；引擎在章末自动暂停。',
  ]
  return clipText(lines.join('\n'), 6000)
}

export async function readS40Contract(dataRoot, workId, expectedState = null) {
  const state = expectedState ?? await readS3State(dataRoot, workId)
  const ref = state?.s4?.safety?.directionContract
  if (!ref) throw new NovelForgeError('s40-contract-missing', '方向契约尚未冻结。')
  const raw = await readS3Text(dataRoot, workId, S40_FILES.contract)
  if (sha256(raw) !== ref.sha256) {
    throw new NovelForgeError('s40-contract-tampered', '方向契约文件哈希与冻结记录不一致。')
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new NovelForgeError('s40-contract-corrupt', '方向契约不是合法 JSON。')
  }
}

export async function decideS40Handoff(dataRoot, workId, input = {}) {
  const decision = input.decision === 'continue' ? 'continue' : input.decision === 'reject' ? 'reject' : null
  if (!decision) throw new NovelForgeError('s40-invalid-decision', '交接单决定只能是 continue 或 reject。')
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (decision === 'reject' && (reason === '' || reason.length > 500)) {
    throw new NovelForgeError('s40-reason-required', '打回方向必须附带一句理由（1–500 字符）。')
  }
  return withDataLock(dataRoot, { purpose: 'S4.0 handoff author decision' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state?.s4?.safety?.handoff) throw new NovelForgeError('s40-handoff-missing', '尚未生成续写交接单。')
    const safety = state.s4.safety
    if (safety.gate !== S40_GATE.HANDOFF_PENDING) {
      throw new NovelForgeError('s40-handoff-not-pending', `交接单当前不在待决定状态（gate=${safety.gate}）。`)
    }
    const handoff = safety.handoff
    const record = { decision, reason: decision === 'reject' ? reason : null, decidedAt: nowIso(), decidedBy: 'author' }
    handoff.decision = record
    handoff.status = decision === 'continue' ? 'approved' : 'rejected'
    if (decision === 'continue') {
      const handoffDoc = JSON.parse(await readS3Text(dataRoot, workId, S40_FILES.handoff))
      handoffDoc.id = handoff.id
      if (sha256(await readS3Text(dataRoot, workId, S40_FILES.handoff)) !== handoff.sha256) {
        throw new NovelForgeError('s40-handoff-tampered', '交接单文件与生成时哈希不一致，不能冻结方向契约。')
      }
      const contract = buildContract({ handoff: handoffDoc, state })
      const contractText = `${JSON.stringify(contract, null, 2)}\n`
      const written = await writeS3Prose(dataRoot, workId, S40_FILES.contract, contractText)
      safety.directionContract = {
        id: contract.contractId, frozenAt: contract.frozenAt,
        sha256: written.sha256, file: S40_FILES.contract, handoffSha256: handoff.sha256,
      }
      safety.gate = S40_GATE.HANDOFF_APPROVED
      if (!safety.trial) {
        const first = firstContinuationChapter(state)
        safety.trial = {
          startChapter: first, endChapter: first + 2,
          chapters: [first, first + 1, first + 2],
          ready: [first, first + 1, first + 2].every(number => isChapterComplete(state, number)),
          decision: null, createdAt: nowIso(),
        }
      } else {
        safety.trial.ready = safety.trial.chapters.every(number => isChapterComplete(state, number))
      }
      addHistory(state, 's40-handoff-approved', {
        handoffId: handoff.id, contractId: contract.contractId,
        contractSha256: written.sha256, trialReady: safety.trial.ready,
      })
    } else {
      safety.gate = S40_GATE.HANDOFF_REJECTED
      state.status = 'paused'
      state.pauseReason = 's40_handoff_rejected'
      addHistory(state, 's40-handoff-rejected', { handoffId: handoff.id, reason: clipText(reason, 200) })
    }
    await writeS3State(dataRoot, workId, state)
    return { record, state, gate: safety.gate }
  })
}

export async function decideS40Trial(dataRoot, workId, input = {}) {
  const decision = input.decision === 'continue' ? 'continue' : input.decision === 'reject' ? 'reject' : null
  if (!decision) throw new NovelForgeError('s40-invalid-decision', '前三章试续决定只能是 continue 或 reject。')
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (decision === 'reject' && (reason === '' || reason.length > 500)) {
    throw new NovelForgeError('s40-reason-required', '打回前三章试续必须附带一句理由（1–500 字符）。')
  }
  return withDataLock(dataRoot, { purpose: 'S4.0 first-three trial author decision' }, async () => {
    const state = await readS3State(dataRoot, workId)
    const safety = state?.s4?.safety
    if (!safety || safety.gate !== S40_GATE.HANDOFF_APPROVED) {
      throw new NovelForgeError('s40-handoff-not-approved', `交接单尚未通过，不能决定前三章试续（gate=${safety?.gate ?? 'none'}）。`)
    }
    if (!safety.trial) throw new NovelForgeError('s40-trial-missing', '前三章试续记录缺失。')
    if (input.firstChapter === true) {
      const first = safety.trial.startChapter
      if (!isChapterComplete(state, first) || state.plan.nextChapterNumber !== first + 1) {
        throw new NovelForgeError('s40-trial-not-ready', '首章需单独完成后决定。')
      }
      if (safety.trial.firstApproval) throw new NovelForgeError('s40-trial-already-decided', '首章已认可。')
      const record = { decision, reason: decision === 'reject' ? reason : null, decidedAt: nowIso(), decidedBy: 'author', chapter: first }
      const c = state.chapters.find(ch => ch.number === first)
      const a = c?.attempts?.find(x => x.id === c.activeAttemptId)
      for (const revision of a?.trialRevisions ?? []) {
        if (revision.status === 'proposed') {
          revision.status = 'discarded'
          revision.decidedAt = nowIso()
        }
      }
      state.status = 'paused'
      if (decision === 'continue') {
        safety.trial.firstApproval = record
        state.pauseReason = 'first_trial_approved'
        const ledger = await readLedger(dataRoot, workId)
        const archives = await loadS3Archives(dataRoot, workId)
        const text = await readS3Text(dataRoot, workId, a.textFile)
        promoteChapterMemoryProposal({
          state, chapter: c, attempt: a, ledger, text,
          openThreads: archives.threads?.open ?? [],
          workId, workVersion: (await readWorkRecord(dataRoot, workId))?.currentVersion ?? null,
          status: 'proposed',
        })
        await writeS3State(dataRoot, workId, state)
      } else {
        safety.trial.firstRejections ??= []; safety.trial.firstRejections.push(record)
        safety.gate = S40_GATE.TRIAL_REJECTED; state.pauseReason = 's40_trial_rejected'
        if (a) a.status = 'rejected'
        if (c) c.activeAttemptId = null
        const ledger = await readLedger(dataRoot, workId)
        for (const f of ledger.facts) if (f.sourceChapterNumber === first) {
          f.active = false; f.inactiveReason = 'author-rejected-first-trial'; f.deactivatedAt = nowIso()
        }
        invalidateChapterMemory({
          state, ledger, chapterNumber: first, status: 'revoked', reason: 'author-rejected-first-trial',
        })
        const staged = await stageWorkVersion(dataRoot, workId, { content: await activeContinuationText(state, dataRoot, workId), label: '首章拒稿后活动视图' })
        await commitS3State(dataRoot, workId, state, ledger, staged.changes)
      }
      return { record, state, gate: safety.gate }
    }
    const ready = safety.trial.chapters.every(number => isChapterComplete(state, number))
    if (!ready) throw new NovelForgeError('s40-trial-not-ready', '前三章尚未全部完成，不能提交作者检查。')
    if (safety.trial.decision) throw new NovelForgeError('s40-trial-already-decided', '前三章试续已有作者决定。')
    await readS40Contract(dataRoot, workId, state)
    const record = { decision, reason: decision === 'reject' ? reason : null, decidedAt: nowIso(), decidedBy: 'author' }
    safety.trial.decision = record
    safety.trial.ready = true
    let rejectedLedger = null, extra = []
    if (decision === 'continue') {
      safety.gate = S40_GATE.TRIAL_APPROVED
      addHistory(state, 's40-trial-approved', { chapters: safety.trial.chapters, nextChapterNumber: state.plan.nextChapterNumber })
    } else {
      safety.gate = S40_GATE.TRIAL_REJECTED
      const rejected = new Set(safety.trial.chapters)
      for (const c of state.chapters) {
        if (!rejected.has(c.number)) continue
        const a = c.attempts.find(x => x.id === c.activeAttemptId)
        if (a) a.status = 'rejected'
        c.activeAttemptId = null
      }
      rejectedLedger = await readLedger(dataRoot, workId)
      for (const f of rejectedLedger.facts) if (rejected.has(f.sourceChapterNumber)) {
        f.active = false; f.inactiveReason = 'author-rejected-trial'; f.deactivatedAt = nowIso()
      }
      for (const number of safety.trial.chapters) {
        invalidateChapterMemory({
          state, ledger: rejectedLedger, chapterNumber: number,
          status: 'revoked', reason: 'author-rejected-trial',
        })
      }
      const staged = await stageWorkVersion(dataRoot, workId, { content: await activeContinuationText(state, dataRoot, workId), label: '试读打回后活动视图' })
      extra = staged.changes
      state.status = 'paused'
      state.pauseReason = 's40_trial_rejected'
      addHistory(state, 's40-trial-rejected', { chapters: safety.trial.chapters, reason: clipText(reason, 200) })
    }
    await commitS3State(dataRoot, workId, state, rejectedLedger, extra)
    return { record, state, gate: safety.gate }
  })
}

export function evaluateS40Gate(state) {
  const safety = state?.s4?.safety
  if (!safety) {
    return { allowed: false, pauseReason: 's40_handoff_required', message: 'S4.0 续写交接单尚未生成与批准；先执行交接单闸门。' }
  }
  if (safety.gate === S40_GATE.TRIAL_APPROVED) return { allowed: true, pauseReason: null, message: '' }
  if (safety.gate === S40_GATE.HANDOFF_PENDING) {
    return { allowed: false, pauseReason: 's40_handoff_required', message: '等待作者对《续写交接单》作出“按此续写 / 打回方向 + 一句理由”决定。' }
  }
  if (safety.gate === S40_GATE.HANDOFF_REJECTED) {
    return { allowed: false, pauseReason: 's40_handoff_rejected', message: '作者打回了续写方向；未重新确认方向前不进入批量。' }
  }
  if (safety.gate === S40_GATE.TRIAL_REJECTED) {
    return { allowed: false, pauseReason: 's40_trial_rejected', message: '作者打回了前三章试续；未重新确认前不进入批量。' }
  }
  if (safety.gate === S40_GATE.HANDOFF_APPROVED) {
    const trialEnd = safety.trial?.endChapter
    if (!Number.isInteger(trialEnd)) {
      return { allowed: false, pauseReason: 's40_trial_required', message: '前三章试续记录缺失。' }
    }
    if (Number.isInteger(state.plan?.nextChapterNumber) && state.plan.nextChapterNumber <= trialEnd) {
      return { allowed: true, pauseReason: null, message: '' }
    }
    return { allowed: false, pauseReason: 's40_trial_required', message: '方向已批准；前三章试续已写，必须等作者对前三章作出“继续 / 打回 + 一句理由”后再进入批量。' }
  }
  return { allowed: false, pauseReason: 's40_unknown_gate', message: 'S4.0 闸门状态未知，暂停。' }
}

export function checkS40DeviationAfterChapter(state, chapter) {
  const attempt = activeAttemptOf(chapter)
  const findings = (attempt?.issues ?? []).filter(item =>
    item.kind === 'deviation' && item.severity !== 'minor')
  if (findings.length === 0) return null
  if (!state.s4?.safety) return null
  const safety = ensureS40State(state)
  const record = {
    at: nowIso(), chapterNumber: chapter.number, chapterId: chapter.id || `ch_${String(chapter.number).padStart(3, '0')}`,
    attemptId: attempt.id, findings: findings.map(item => ({
      kind: item.kind, severity: item.severity, quote: item.quote, issue: item.issue,
      suggestion: item.suggestion ?? '',
    })),
  }
  safety.deviationChecks.push(record)
  state.status = 'paused'
  state.pauseReason = 's40_major_deviation'
  state.lastError = null
  addHistory(state, 's40-major-deviation-paused', {
    chapterId: chapter.id, chapterNumber: chapter.number, issueCount: findings.length,
  })
  return record
}

export async function buildS40BatchCheckup({ state, dataRoot, workId, batch }) {
  const safety = ensureS40State(state)
  const ledger = await readLedger(dataRoot, workId)
  const chapters = []
  for (let number = batch.startChapter; number <= batch.endChapter; number += 1) {
    chapters.push((state.chapters ?? []).find(chapter => chapter.number === number))
  }
  let batchChars = 0
  const issueCounts = { blocking: 0, important: 0, minor: 0 }
  const kindCounts = {}
  let deviations = 0
  for (const chapter of chapters) {
    const attempt = activeAttemptOf(chapter)
    if (!attempt) continue
    batchChars += Number.isInteger(attempt.charCount) ? attempt.charCount : 0
    for (const issue of attempt.issues ?? []) {
      if (issue.severity in issueCounts) issueCounts[issue.severity] += 1
      if (issue.kind) kindCounts[issue.kind] = (kindCounts[issue.kind] ?? 0) + 1
      if (issue.kind === 'deviation' && issue.severity !== 'minor') deviations += 1
    }
  }
  const activeFacts = ledger.facts.filter(fact => fact.active !== false)
  const batchFacts = activeFacts.filter(fact => fact.batchId === batch.id)
  const totalChars = addedCharCount(state)
  const contractId = safety.directionContract?.id ?? '未冻结'
  const lines = [
    `①进度：本批 ch_${batch.startChapter}–ch_${batch.endChapter} 共 ${batch.endChapter - batch.startChapter + 1} 章，合计 ${batchChars} 字；累计已续写 ${totalChars} 字（目标新增 20–30 万字）。`,
    `②方向：方向契约 ${contractId} 已冻结；本批未消除重大偏离 ${deviations} 条。`,
    `③事实：本批 active 新事实 ${batchFacts.length} 条；全书续写 active 事实 ${activeFacts.length} 条（逐字引句可回查）。`,
    `④审读：本批剩余可定位问题 ${issueCounts.blocking + issueCounts.important + issueCounts.minor} 条（阻断 ${issueCounts.blocking}／重要 ${issueCounts.important}／次要 ${issueCounts.minor}）；留项会进入检查点问题单。`,
    '⑤下一步：等待作者“继续 / 打回 + 一句理由”；未获继续不进入下一批。',
  ]
  const checkup = {
    batchId: batch.id, createdAt: nowIso(), lines,
    values: {
      batchChars, totalChars, deviations, batchFacts: batchFacts.length,
      activeFacts: activeFacts.length, issueCounts, kindCounts,
    },
  }
  safety.batchCheckups.push(checkup)
  addHistory(state, 's40-batch-checkup', {
    batchId: batch.id, lines: lines.length, deviations,
    issues: issueCounts.blocking + issueCounts.important + issueCounts.minor,
  })
  return checkup
}

function latestApprovedBatchEnd(state) {
  const approved = (state.batches ?? [])
    .filter(batch => batch.status === 'approved' &&
      batch.decision?.decision === 'continue')
    .map(batch => batch.endChapter)
  return approved.length ? Math.max(...approved) : firstContinuationChapter(state) - 1
}

/**
 * Roll back future chapters without touching immutable old versions or the
 * original book/sealed drafts. A new batch attempt rewrites only the affected
 * chapters from `fromChapter` onward; earlier chapters keep their active
 * attempts. Facts sourced from rolled-back chapters are deactivated, not
 * deleted. By default it starts right after the most recent approved
 * checkpoint (author continue).
 */
export async function rollbackS40({ dataRoot, workId, fromChapter, reason, defaultToCheckpoint = true }) {
  const note = typeof reason === 'string' ? reason.trim() : ''
  if (note.length > 500) throw new NovelForgeError('s40-reason-too-long', '回滚理由最多 500 字符。')
  return withDataLock(dataRoot, { purpose: 'S4.0 rollback from checkpoint' }, async () => {
    const state = await readS3State(dataRoot, workId)
    if (!state) throw new NovelForgeError('s3-not-started', 'S4.0 回滚需要已有 S3 续写状态。')
    const safety = ensureS40State(state)
    if (safety.gate === S40_GATE.HANDOFF_PENDING || safety.gate === S40_GATE.HANDOFF_REJECTED) {
      throw new NovelForgeError('s40-not-in-production', '交接单尚未通过时没有可回滚的续写未来章节。')
    }
    const first = firstContinuationChapter(state)
    const checkpointEnd = latestApprovedBatchEnd(state)
    let target = Number.isInteger(fromChapter) ? fromChapter : (defaultToCheckpoint ? checkpointEnd + 1 : null)
    if (!Number.isInteger(target)) throw new NovelForgeError('s40-rollback-target-required', '必须指定 fromChapter 或使用最近检查点回滚。')
    if (target < first || target > state.plan.nextChapterNumber) {
      throw new NovelForgeError('s40-rollback-range', `fromChapter 必须在 ${first}–${state.plan.nextChapterNumber} 之间。`)
    }
    if (target <= checkpointEnd) {
      throw new NovelForgeError('s40-rollback-before-checkpoint', `最近已通过检查点到第 ${checkpointEnd} 章；只能回滚其后的章节，已通过部分保持不变。`)
    }
    const batch = (state.batches ?? []).find(item => target >= item.startChapter && target <= item.endChapter)
    if (!batch) throw new NovelForgeError('s40-rollback-no-batch', '回滚起点不在当前未通过批次内；请在当前批次内指定受影响章节。')
    if (batch.status === 'approved') throw new NovelForgeError('s40-rollback-approved-batch', '不能回滚已通过检查点的批次。')
    const targetChapters = (state.chapters ?? []).filter(chapter => chapter.number >= target)
    const rolledNumbers = targetChapters.map(chapter => chapter.number)
    const previousAttemptIds = {}
    for (const chapter of targetChapters) {
      if (chapter.activeAttemptId) {
        previousAttemptIds[chapter.number] = chapter.activeAttemptId
        const active = chapter.attempts.find(item => item.id === chapter.activeAttemptId)
        if (active) active.status = 'rejected'
      }
      chapter.activeAttemptId = null
    }
    const attemptId = `a${String(batch.attempts.length + 1).padStart(2, '0')}`
    batch.attempts.push({
      id: attemptId, status: 'in_progress', createdAt: nowIso(),
      authorRewriteReason: note || 'S4.0 从最近检查点回滚，只重写受影响的未来章节。',
    })
    batch.currentAttemptId = attemptId
    batch.status = 'drafting'
    batch.pendingSubmissionId = null
    batch.decision = null
    batch.lastRejectionReason = note || null
    const ledger = await readLedger(dataRoot, workId)
    let deactivated = 0
    const rolledSet = new Set(targetChapters.map(chapter => chapter.id || `ch_${String(chapter.number).padStart(3, '0')}`))
    for (const fact of ledger.facts) {
      if (fact.active !== false && rolledSet.has(fact.sourceChapter)) {
        fact.active = false
        fact.deactivatedAt = nowIso()
        fact.inactiveReason = 's40-rollback'
        deactivated += 1
      }
    }
    for (const number of rolledNumbers) {
      invalidateChapterMemory({
        state, ledger, chapterNumber: number, status: 'revoked', reason: 's40-rollback',
      })
    }
    state.plan.nextChapterNumber = target
    state.status = 'paused'
    state.pauseReason = 's40_rollback'
    state.lastError = null
    const trialEnd = safety.trial?.endChapter ?? first + 2
    let trialReset = false
    if (target <= trialEnd) {
      // Rewriting any of the first three chapters invalidates the author's
      // first-three approval; the flow returns to trial-pending.
      safety.gate = S40_GATE.HANDOFF_APPROVED
      if (safety.trial) {
        if (safety.trial.decision) {
          if (!Array.isArray(safety.trial.history)) safety.trial.history = []
          safety.trial.history.push(safety.trial.decision)
        }
        safety.trial.decision = null
        if (target <= first) delete safety.trial.firstApproval
        safety.trial.ready = false
      }
      trialReset = true
    }
    const record = {
      at: nowIso(), fromChapter: target, reason: note || null,
      checkpointEnd, rolledChapters: rolledNumbers, previousAttemptIds,
      newAttemptId: attemptId, batchId: batch.id, deactivatedFacts: deactivated,
      trialReset,
    }
    safety.rollbacks.push(record)
    addHistory(state, 's40-rollback', {
      fromChapter: target, rolledChapters: rolledNumbers, newAttemptId: attemptId,
      deactivatedFacts: deactivated, trialReset,
    })
    const staged = await stageWorkVersion(dataRoot, workId, { content: await activeContinuationText(state, dataRoot, workId), label: '回滚后活动视图' })
    await commitS3State(dataRoot, workId, state, ledger, staged.changes)
    return { record, state, gate: safety.gate }
  })
}

export async function writeTrialReading(dataRoot, workId) {
  const state = await readS3State(dataRoot, workId)
  const safety = state?.s4?.safety
  if (!safety?.trial) throw new NovelForgeError('s40-trial-missing', '前三章试续记录缺失。')
  const lines = [
    '# 前三章试续 · 作者检查',
    '',
    `交接单方向已批准（${safety.handoff?.decision?.decidedAt ?? '—'}）；请只看：人物声线、事实、关系、叙述口吻与故事承诺。`,
    '作者只需回复：**继续**（通过前三章）或 **打回 + 一句理由**。',
    '',
  ]
  for (const number of safety.trial.chapters) {
    const chapter = (state.chapters ?? []).find(item => item.number === number)
    const attempt = activeAttemptOf(chapter)
    if (!attempt?.textFile || attempt.stage !== 'complete') {
      lines.push(`## 第${number}章（尚未完成）`, '')
      continue
    }
    const text = await readS3Text(dataRoot, workId, attempt.textFile)
    lines.push(`## 第${number}章　${chapter.title ?? ''}`, '', text.trim(), '', '---', '')
  }
  lines.push('## 已写部分摘要（补交，不删除）', '')
  for (const chapter of [...(state.chapters ?? [])].filter(item => item.number > safety.trial.endChapter).sort((a, b) => a.number - b.number)) {
    const attempt = activeAttemptOf(chapter)
    const status = attempt?.stage === 'complete' ? `已完成 ${attempt.charCount ?? ''} 字` : `未完成（${attempt?.stage ?? '未开始'}）`
    lines.push(`- 第${chapter.number}章《${chapter.title ?? ''}》${status}：目标 ${clipText(chapter.outline?.goal ?? '', 100)}；末拍 ${clipText(chapter.outline?.endingBeat ?? '', 100)}`)
  }
  const text = `${lines.join('\n')}\n`
  await writeS3Prose(dataRoot, workId, S40_FILES.trialMarkdown, text)
  return { file: S40_FILES.trialMarkdown, chapters: safety.trial.chapters }
}
