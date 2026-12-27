/**
 * Prompt builders and strict JSON reply parsing for S2.
 *
 * Quotation marks in model output are untrusted. All evidence is re-located
 * against the immutable chapter text by the extractor before it is stored.
 */
import { NovelForgeError } from './errors.js'
import { MAIN_CHARACTERS } from './s2-schema.js'

function oneLine(value, max = 260) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function chapterBlock(chapter) {
  const meta = JSON.stringify({
    chapterId: chapter.chapterId,
    sequence: chapter.sequence,
    sourceChapterNumber: chapter.sourceChapterNumber,
    title: chapter.title,
  })
  return `<<<CHAPTER ${meta}>>>\n${chapter.raw.trim()}\n<<<END CHAPTER>>>`
}

export function parseModelJson(text) {
  if (typeof text !== 'string') throw new NovelForgeError('s2-invalid-model-json', '模型没有返回文本。')
  let source = text.trim()
  const fence = source.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) source = fence[1].trim()
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start < 0 || end < start) {
    throw new NovelForgeError('s2-invalid-model-json', '模型回复中没有 JSON 对象。')
  }
  try {
    return JSON.parse(source.slice(start, end + 1))
  } catch (error) {
    throw new NovelForgeError('s2-invalid-model-json', `模型回复不是合法 JSON：${error.message}`, {
      sample: text.slice(0, 500),
    })
  }
}

const COMMON_RULES = [
  '你是「小说锻造」S2 阶段的连续性档案员。只做取证和归纳，不写续写正文，不扩写，不替作者修正原书，不杜撰。',
  '所有 quote 必须是对应章节原文中逐字连续的子串，不能改写、概括、拼接，不能用省略号代替省略的内容。',
  'chapterId 必须原样使用输入给定的 chapterId，不能自行编号。',
].join('\n')

export function buildExtractionMessages(batchChapters, mainCharacters = MAIN_CHARACTERS) {
  const system = [
    '[S2-BATCH-EXTRACTION]',
    COMMON_RULES,
    '本任务输入是一批原书章节。请抽取对从断点继续写作有用的、有原文依据的事实、线索和声线观察。',
    'facts 的 category 只能是 character、relationship、ability、item、location、state、knowledge、obligation、health_deadline。',
    'facts 的 status 只能是 明说 或 推断；推断只用于事实，必须稳妥。每条事实必须给出 subject、predicate、object。',
    'facts 只写本批新出现、发生变化或对后续有约束力的内容；不要重复记录没有变化的常识。',
    'knowledge 记谁知道什么、误以为什么、对谁隐瞒什么；obligation 记欠谁什么、承诺、约定、交易、恩情；health_deadline 记伤病、中毒、期限。',
    'threads 只记伏笔、承诺、悬念：本批新出现或推进的写 state="open"；明确回收/兑现的写 state="resolved"。description 用简短、可跨批合并的主题。',
    'contradictions 只在原书自身同批文本内已经显出矛盾时记录，至少给两条 evidence，不选边、不修正。uncertainties 记不确定或可能有歧义之处。',
    'voiceObservations 记叙述者口吻、视角规则、节奏、术语、笑点尺度、残酷度、感情线尺度；characterVoiceQuotes 记人物声线证据。',
    '在现有的“叙述者口吻/视角规则/节奏”观察中，若原文有明确证据，留意记录“何时直说、何时留白、怎样转场”的具体做法；不新增或改动 aspect 的固定枚举。',
    `主要人物提示（不是每批都必须全部出现）：${mainCharacters.join('、')}。看到他们时尽量收集声线证据。`,
    '只输出一个合法 JSON 对象，不要 Markdown 代码块，不要解释，不要输出 JSON 以外的文字。',
    'JSON 请使用紧凑格式：不要缩进、不要多余空行空格。',
    '数量上限（硬上限，务必精简并优先保证完整输出；超过会被判失败）：facts 4，threads 1，voiceObservations 1，characterVoiceQuotes 2，contradictions 1，uncertainties 1。',
    '如果本批内容多，宁可减少条目，也不要让 JSON 被截断。',
    'facts 的 subject/predicate 尽量短；object 控制在 35 个汉字内；quote 控制在 8–45 个汉字内。不要为了凑数重复同一事实。',
    '输出结构：',
    JSON.stringify({
      facts: [{ category: 'character', subject: '', predicate: '', object: '', chapterId: 'src_0001', quote: '', status: '明说' }],
      threads: [{ kind: '伏笔', state: 'open', description: '', chapterId: 'src_0001', quote: '' }],
      voiceObservations: [{ aspect: '叙述者口吻', observation: '', chapterId: 'src_0001', quote: '' }],
      characterVoiceQuotes: [{ character: '', aspect: '用词', observation: '', chapterId: 'src_0001', quote: '' }],
      contradictions: [{ description: '', evidence: [{ chapterId: 'src_0001', quote: '' }, { chapterId: 'src_0002', quote: '' }] }],
      uncertainties: [{ description: '', chapterId: 'src_0001', quote: '' }],
    }),
    'kind 只能是 伏笔、承诺、悬念；voiceObservations.aspect 只能是 叙述者口吻、视角规则、节奏、术语、笑点尺度、残酷度、感情线尺度。',
    'characterVoiceQuotes.aspect 只能是 说话长短、用词、回避方式、压力下的变化、禁用表达、其他声线特征。',
  ].join('\n')
  const prompt = [
    `本批章节数：${batchChapters.length}。请逐章阅读，不要只读标题或摘要。`,
    ...batchChapters.map(chapterBlock),
  ].join('\n\n')
  return { system, prompt }
}

export function buildThreadSynthesisMessages(candidates) {
  const system = [
    '[S2-THREAD-SYNTHESIS]',
    COMMON_RULES,
    '下面是从全书各批抽出的线索事件，按章节顺序列出。有些是同一线索的多次出现，有些在后续章节已被明确回收/兑现。',
    '请以原书最后一章为断点整理：哪些线索仍未回收/未兑现，哪些已经明确回收/兑现。',
    '只能使用候选中的 id；evidenceIds 必须来自候选。不得把后来已经明确回收的线索列为 open。',
    '同一个未回收线索可以合并多批证据；每条优先给 1–3 个最有力的 evidenceIds。',
    'description 用简短中文说明截至断点仍悬而未决的内容；title 用 6–24 字主题。',
    '只输出 JSON：{"openThreads":[{"kind":"伏笔|承诺|悬念","title":"","description":"","evidenceIds":["th-0001"]}],"resolvedThreads":[{"kind":"伏笔|承诺|悬念","title":"","description":"","evidenceIds":["th-0001"]}]}',
    '没有对应条目时输出空数组。不要写续写正文。不要输出 JSON 以外的文字。',
  ].join('\n')
  const lines = candidates.map(candidate => {
    const c = candidate.evidence
    return `[${candidate.id}] kind=${candidate.kind} state=${candidate.state} chapter=${c.chapterId}(第${c.sourceChapterNumber}章) desc=${oneLine(candidate.description)} quote=${oneLine(c.quote)}`
  })
  return { system, prompt: `线索候选（共 ${candidates.length} 条）：\n${lines.join('\n')}` }
}

function selectVoiceCandidates(candidates, limits) {
  const byAspect = new Map()
  for (const candidate of candidates) {
    if (candidate.kind !== 'voiceObservation') continue
    const list = byAspect.get(candidate.aspect) ?? []
    list.push(candidate); byAspect.set(candidate.aspect, list)
  }
  const selected = []
  for (const list of byAspect.values()) {
    for (const candidate of evenlySample(list, limits.observationsPerAspect)) selected.push(candidate)
  }
  const byCharacter = new Map()
  for (const candidate of candidates) {
    if (candidate.kind !== 'characterVoiceQuote') continue
    const list = byCharacter.get(candidate.character) ?? []
    list.push(candidate); byCharacter.set(candidate.character, list)
  }
  for (const list of byCharacter.values()) {
    for (const candidate of evenlySample(list, limits.quotesPerCharacter)) selected.push(candidate)
  }
  return selected
}

function evenlySample(items, limit) {
  if (!Array.isArray(items) || items.length <= limit) return items
  if (limit <= 0) return []
  const result = []
  for (let index = 0; index < limit; index += 1) {
    const position = Math.floor(index * (items.length - 1) / Math.max(1, limit - 1))
    const item = items[position]
    if (!result.includes(item)) result.push(item)
  }
  return result
}

export function buildVoiceSynthesisMessages(candidates, options = {}) {
  const selected = selectVoiceCandidates(candidates, {
    observationsPerAspect: options.observationsPerAspect ?? 10,
    quotesPerCharacter: options.quotesPerCharacter ?? 16,
  })
  const charactersWithEvidence = [...new Set(candidates
    .filter(candidate => candidate.kind === 'characterVoiceQuote')
    .map(candidate => candidate.character))]
  const requiredCharacters = (options.requiredCharacters ?? MAIN_CHARACTERS)
    .filter(character => charactersWithEvidence.includes(character))
  const system = [
    '[S2-VOICE-SYNTHESIS]',
    COMMON_RULES,
    '下面是从原书各批抽出的声线候选。请归纳原书叙述者规则和主要人物声线卡。',
    '只能引用候选中的 id；每个断言的 evidenceIds 必须至少有一个候选 id，且只能来自候选列表。',
    '输出严格遵循给定结构：narrator.summary 及 tone、pov、rhythm、terms、humor、cruelty、romance 及 characterVoices。',
    'narrator 只含 summary；随后的顶层 tone、pov、rhythm、humor、cruelty、romance 均为 [{text,evidenceIds}]，terms 为 [{term,usage,evidenceIds}]。',
    'characterVoices 每条包含 character、summary、speechLength、diction、avoidance、underPressure、forbiddenExpressions。',
    '归纳 tone、pov、rhythm 时，若候选证据支持，请保留“何时直说、何时留白、怎样转场”的具体做法；没有证据的维度不要补写。',
    'summary、speechLength、diction、avoidance、underPressure 均为 {text,evidenceIds}；forbiddenExpressions 为 {text,evidenceIds,basis:"推断"}。',
    '禁用表达是根据本书声线证据作出的谨慎推断，不能声称原书有明文禁令。每个维度都不能空，不要用没有 evidenceIds 的断言。',
    `必须为这些有候选证据的主要人物各写一张卡：${requiredCharacters.join('、') || '（无；仍可写有证据的人物）'}。`,
    `主要人物提示：${MAIN_CHARACTERS.join('、')}。`,
    '只输出合法 JSON，不要 Markdown 代码块，不要解释。',
    '输出结构：',
    JSON.stringify({
      narrator: {
        summary: { text: '', evidenceIds: [] },
      },
      tone: [{ text: '', evidenceIds: [] }],
      pov: [{ text: '', evidenceIds: [] }],
      rhythm: [{ text: '', evidenceIds: [] }],
      humor: [{ text: '', evidenceIds: [] }],
      cruelty: [{ text: '', evidenceIds: [] }],
      romance: [{ text: '', evidenceIds: [] }],
      terms: [{ term: '', usage: '', evidenceIds: [] }],
      characterVoices: [{
        character: '', summary: { text: '', evidenceIds: [] },
        speechLength: { text: '', evidenceIds: [] }, diction: { text: '', evidenceIds: [] },
        avoidance: { text: '', evidenceIds: [] }, underPressure: { text: '', evidenceIds: [] },
        forbiddenExpressions: { text: '', evidenceIds: [], basis: '推断' },
      }],
    }),
  ].join('\n')
  const lines = selected.map(candidate => {
    const c = candidate.evidence
    return candidate.kind === 'voiceObservation'
      ? `[${candidate.id}] type=voiceObservation aspect=${candidate.aspect} chapter=${c.chapterId}(第${c.sourceChapterNumber}章) obs=${oneLine(candidate.observation, 300)} quote=${oneLine(c.quote)}`
      : `[${candidate.id}] type=characterVoiceQuote character=${candidate.character} aspect=${candidate.aspect} chapter=${c.chapterId}(第${c.sourceChapterNumber}章) obs=${oneLine(candidate.observation, 300)} quote=${oneLine(c.quote)}`
  })
  return { system, prompt: `声线候选（已抽样 ${selected.length} 条）：\n${lines.join('\n')}` }
}

export function buildBriefMessages(facts, openThreads, context) {
  const system = [
    '[S2-BRIEF-SYNTHESIS]',
    COMMON_RULES,
    `你正在生成「从 ${context.nextWriterChapter} 接续的简报」，原书最后有效章是 ${context.lastSourceChapterId}（原书第 ${context.lastSourceChapterNumber} 章）。`,
    '只能使用候选事实和未回收线索。factIds 必须是候选 fact id，不得使用未提供的 id，不得编造事实。',
    '这是接续简报，不是续写正文。要具体说明当前局面、人物目标/误解、谁知道什么、在哪里、关系如何、未回收线索和最不能写错的硬约束。',
    '优先覆盖近期和当前场景的主要人物；如果某项确实没有证据，用最接近的证据并写清截至断点已知的范围，不要臆测未来。',
    '只输出合法 JSON，不要 Markdown 代码块，不要解释，不要输出 JSON 以外的文字。',
    '输出结构（每个数组至少一项，每个条目 factIds 至少一项）：',
    JSON.stringify({
      currentSituation: [{ text: '', factIds: [] }],
      characterGoals: [{ character: '', goal: '', factIds: [] }],
      misunderstandings: [{ character: '', text: '', factIds: [] }],
      whoKnowsWhat: [{ character: '', text: '', factIds: [] }],
      whereabouts: [{ character: '', where: '', factIds: [] }],
      relationships: [{ characters: ['', ''], text: '', factIds: [] }],
      hardConstraints: [{ text: '', factIds: [] }],
      nextChapterMustNot: [{ text: '', factIds: [] }],
    }),
  ].join('\n')
  const factLines = facts.map(fact => `[${fact.id}] category=${fact.category} chapter=${fact.sourceChapter}(第${fact.sourceChapterNumber}章) subject=${oneLine(fact.subject, 70)} predicate=${oneLine(fact.predicate, 70)} object=${oneLine(fact.object, 220)} quote=${oneLine(fact.quote, 120)}`)
  const threadLines = openThreads.map(thread => `[${thread.id}] kind=${thread.kind} title=${oneLine(thread.title, 40)} desc=${oneLine(thread.description, 180)} chapter=${thread.openedChapter} quote=${oneLine(thread.evidence?.[0]?.quote ?? '', 120)}`)
  const prompt = [
    `可引用事实（共 ${facts.length} 条）：`, ...factLines,
    '', `截至断点仍未回收的线索（共 ${openThreads.length} 条，仅供语境，不要用于 factIds）：`, ...threadLines,
  ].join('\n')
  return { system, prompt }
}

export function buildConsistencyMessages(groups) {
  const system = [
    '[S2-CONSISTENCY]',
    COMMON_RULES,
    '下面按“同一主体+同一 predicate”整理了跨章出现不同 object 的事实。请判断哪些是原书真正自相矛盾，哪些只是随时间变化、人物知晓范围变化、不同角度或措辞差异。',
    '不要把正常的状态变化误判为矛盾。只输出有把握的原书矛盾；每条至少两个 evidenceFactIds，且必须来自候选。',
    '如果没有矛盾，返回 {"contradictions":[]}。只输出合法 JSON，不要解释。',
  ].join('\n')
  const lines = []
  groups.forEach((group, index) => {
    lines.push(`GROUP ${index + 1}: subject=${oneLine(group[0].subject, 70)} predicate=${oneLine(group[0].predicate, 70)}`)
    for (const fact of group) {
      lines.push(`  [${fact.id}] chapter=${fact.sourceChapter}(第${fact.sourceChapterNumber}章) object=${oneLine(fact.object, 180)} quote=${oneLine(fact.quote, 100)}`)
    }
  })
  return { system, prompt: `矛盾候选组（共 ${groups.length} 组）：\n${lines.join('\n')}` }
}
