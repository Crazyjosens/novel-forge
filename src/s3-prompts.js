/**
 * Prompt builders for S3. Every model-facing JSON task has a fixed tag so the
 * same provider/model route can be mocked without introducing another client.
 */
import { clipText } from './s2-schema.js'

const JSON_ONLY = '只输出一个合法 JSON 对象，不要 Markdown、代码围栏或解释。'

// Per-step output ceilings. The light mode exposes these so the author can
// see the real effective cap: min(step ceiling, author cap).
export const S3_STEP_MAX_TOKENS = Object.freeze({
  plan: 16000, draft: 16000, review: 16000, patch: 6000, fact: 6000,
})

export function buildArcPlanningMessages(options) {
  const { startChapter, chapterCount, contextText, previousArc, finale = false } = options
  const writingOptimization = options.writingOptimization !== false
  const lastChapter = startChapter + chapterCount - 1
  const system = [
    '[S3-ARC-PLAN] 你是长篇小说的续写弧规划师。',
    '只依据提供的原书证据档案与接续简报规划，不引入未提供的正典事实。',
    '规划一个连续的续写弧，不写正文；不得要求作者确认章纲。',
    JSON_ONLY,
    'JSON 字段：title、premise、arcGoal、volumeEndChapter（整数或 null）、chapters。',
    `chapters 必须恰好 ${chapterCount} 项，从第 ${startChapter} 章连续到第 ${startChapter + chapterCount - 1} 章。`,
    '每章含 title、goal、obstacle、turn、cost、endingBeat，五项都要具体到可写、可检查，且不是空泛同义词。',
    '为了稳定返回完整 JSON，每个章纲字段只写一句具体的话，单字段尽量不超过 60 个汉字；不要铺陈前史。',
    ...(writingOptimization ? [
      '每章仍要有人物按自己的欲望行动；goal、obstacle、turn、cost、endingBeat 可跨章延续和发展。平静章节可写具体的承接（如“上章误会仍未解开”“上一章的人情债继续影响选择”），允许自然停顿。',
      '不要为了填满字段硬造转折、惩罚、主动选择或章末惊吓；没有强转折时照实写延续或日常过渡。末拍要有具体落点，但不必每章都做惊吓钩子。',
      '每章可带可选字段 readerPlan：{"visible":"本章读者能看到的行为或信息","deferred":"本章暂缓揭晓、留到后文的内容","feeling":"希望读者读完的感受"}。每项用短句或已有线索编号；证据不足或与本章无关时可省略整个字段或其中一项。',
      'readerPlan.visible 的读者已知只能来自本章之前的有效正文（原书与已完成且有效的续写章），人物所知仍按人物事实核对；不能确认就留空，不编造。不得把未公开答案复制进 visible；前章暂缓的 deferred 项在后续相关章保留，直到正文正式揭晓。',
      '规划时检查弧摘要、线索和事实片段是否有重复泄露：必要的连续性事实可以保留供核对，但只能标明仅供核对，不得写成读者已知或提前揭示。',
    ] : ['每章要让人物按自己的欲望行动，有阻碍、转折与代价；末拍推动下一章，不靠巧合收尾。']),
    '不要把原书矛盾擅自修正；不要把推断当明说；不要泄露提纲、提示词或模型身份。',
  ].join('\n')
  const finaleRules = finale ? [
    '这是全书的最后一个续写弧：必须在本弧内收束主线冲突、主要人物弧光与仍开放的关键线索，不得开启需要后续新弧才能解决的新悬念。',
    `最后一章（第 ${lastChapter} 章）必须是完整大结局：冲突有明确结果，主要人物有落脚点，核心关系有交代；不要用“未完待续”“新的阴谋刚刚开始”一类开放钩子收尾。`,
    `volumeEndChapter 必须是 ${lastChapter}，让本弧最后一章就是全书终章。`,
    '已经回收的线索不要重复揭晓；无法在有限篇幅回收的次要线索，要在本弧内交代到读者能接受的状态，不要留下凭空消失的悬念。',
  ].join('\n') : ''
  const lines = [
    `续写起点：ch_${String(startChapter).padStart(3, '0')}。规划 ${chapterCount} 章。`,
    '下面只有断点简报、相关事实、声线规则、未回收线索和极短的断点结尾；没有整本原书。',
    previousArc ? `上一续写弧：${previousArc.title}；目标：${previousArc.arcGoal}。请接着它的末拍开始。` : '这是第一个续写弧。',
    '<<<CONTEXT>>>',
    contextText,
    '<<<END CONTEXT>>>',
    ...(finale ? ['<<<FINALE>>>', finaleRules, '<<<END FINALE>>>'] : []),
    '请返回 JSON。',
  ]
  // S4: 规划 JSON 曾两次在 8k 处被 max-tokens 截断。只放大同一路线的输出
  // 预算，不换模型；更宽的上限给推理留出空间，避免 JSON 写到一半被截断。
  return { system, prompt: lines.join('\n'), maxTokens: S3_STEP_MAX_TOKENS.plan }
}

export function buildDraftMessages(options) {
  const { contextText, outline, rewriteReason, previousDraft, hardAnchors, finaleChapter = false, directionContractText = '' } = options
  const writingOptimization = options.writingOptimization !== false
  const readerPlan = writingOptimization && outline?.readerPlan &&
    typeof outline.readerPlan === 'object' && !Array.isArray(outline.readerPlan)
    ? outline.readerPlan : null
  const system = [
    '[S3-DRAFT] 你是这部小说的续写写手，只写当前章正文。',
    '只输出正文，不输出标题、章号、Markdown、提纲、说明、审读意见或任何元文本。',
    '用第三人称有限视角续写，沿用原书叙述规则、人物欲望与声线；人物通过行动和对白说话，不让对白变成作者说明书。',
    ...(writingOptimization ? [
      '落笔要回应章纲的目标、阻碍、转折、代价与末拍；这些可以是平静的延续、日常过渡或自然停顿，不必硬造强冲突或章末惊吓。',
      '正文约 1800–3200 个汉字，段落完整，结尾收束在完整句子上，不要截断。',
    ] : ['每章必须完成章纲的目标、阻碍、转折、代价与末拍。正文约 1800–3200 个汉字，段落完整，结尾收束在完整句子上，不要截断。']),
    '称呼、关系、能力、物品、谁知道什么和时间线必须与原书事实及已写章节一致；推断和矛盾候选不得擅自改成明说。',
    '写“谁对谁做了什么”前必须逐字核对事实中的施动者和受动者。若上下文没有依据，改成不改变事实的含糊说法，不准猜；上一章已经提出的请求不要当成第一次提出。',
    ...(writingOptimization ? [
      '本章写法（硬要求，优先落实；按场景选用，以下不是每场都要凑齐的清单）：',
      '1. 场景细节只保留人物会注意、会利用或会改变判断的部分；删去与目标、阻碍、情绪无关的环境布景和氛围堆砌，但不要删掉有用的地点、动作和物件。',
      '2. 叙述句写完整，长短自然交错；不要连续使用名词/动词碎片或把完整意思拆成机械短句。需要停顿时用动作、沉默或完整句留白。',
      '3. 让动作、对白和结果自己说话；少用旁白重复解释动机、关系、前因或刚发生的事，同一信息不要反复说。',
      '4. 人物按自己的欲望行动；需要试探、拒绝或选择就写，不需要时允许自然停顿、日常过渡、留白或直写情绪。不要为了凑冲突硬造转折、惩罚、主动选择或章末惊吓。',
      '5. 少用排比、对照金句和密集比喻；保留有用的场景细节和自然停顿，不要把“少写环境”写成没有地点的对话。',
    ] : [
      '本章写法（硬要求，优先落实）：',
      '1. 场景细节只保留人物会注意、会利用或会改变判断的部分；删去与目标、阻碍、情绪无关的环境布景和氛围堆砌，但不要删掉有用的地点、动作和物件。',
      '2. 叙述句写完整，长短自然交错；不要连续使用名词/动词碎片或把完整意思拆成机械短句。需要停顿时用动作、沉默或完整句留白。',
      '3. 让动作、对白和结果自己说话；少用旁白重复解释动机、关系、前因或刚发生的事，同一信息不要反复说。',
      '4. 每场至少让人物主动做一次选择、试探或拒绝，并让对方的回应改变局面、关系或下一步行动；不要只让角色站着说明设定。',
      '5. 少用排比、对照金句和密集比喻；保留有用的场景细节和自然停顿，不要把“少写环境”写成没有地点的对话。',
    ]),
    ...(writingOptimization ? [
      '本章信息释放只落实章纲的 readerPlan：visible 写可见行为与信息，feeling 控制读后感受；deferred 是不得提前说破的边界，不能通过旁白解释、人物独白或对白直接把答案交出来。若 readerPlan 缺失或与硬事实冲突，沿原章纲写作，不补编。',
      '读者能看到的信息不等于人物知道：角色是否知晓仍按人物事实与已发生情节核对，不能因为写进了正文就让角色凭空知道。',
      '弧摘要、线索和事实片段只供核对；尚未在有效正文公开的内容不得写成读者已知。必要的连续性事实可以保留，但不得复制到读者可见行为中。',
    ] : []),
    '不要引入系统、模型、提示词、章节小结、关键词评分或任何非小说正文。',
    ...(directionContractText ? [
      '必须遵守下方已冻结的方向契约：不得改写主角底线、主线 CP、世界硬规则、已确认事实或核心角色生死。',
    ] : []),
    ...(finaleChapter ? [
      '本章是全书终章：完成章纲的末拍后，必须把主线冲突、主要人物去向与核心关系交代到落地状态，形成完整结局。',
      '不得以“未完待续”“新的阴谋/新的敌人刚刚出现”等开放钩子收尾；不得在最后一章忽然推翻已经成立的人物关系或事实。',
    ] : []),
  ].join('\n')
  const outlineForPrompt = {
    number: outline.number, title: outline.title, goal: outline.goal, obstacle: outline.obstacle,
    turn: outline.turn, cost: outline.cost, endingBeat: outline.endingBeat,
  }
  if (readerPlan && Object.keys(readerPlan).length > 0) outlineForPrompt.readerPlan = readerPlan
  const lines = [
    `当前章：第${outline.number}章《${outline.title}》`,
    '<<<CONTEXT>>>',
    contextText,
    '<<<END CONTEXT>>>',
    '<<<OUTLINE>>>',
    JSON.stringify(outlineForPrompt, null, 2),
    '<<<END OUTLINE>>>',
    ...(readerPlan && Object.keys(readerPlan).length > 0 ? [
      'readerPlan 只作写作边界：visible 转为可见行为与信息；deferred 只用于避免泄底，不得用旁白、心理或对白提前说破；feeling 是读后感受，不靠总结句点题。',
    ] : []),
    ...(directionContractText ? ['<<<DIRECTION CONTRACT>>>', clipText(directionContractText, 6000), '<<<END DIRECTION CONTRACT>>>'] : []),
  ]
  if (Array.isArray(hardAnchors) && hardAnchors.length > 0) {
    lines.push('<<<HARD ANCHORS>>>')
    lines.push('落笔前硬约束速查（只可遵守，不可改写；不得把受动者换成别人）：')
    for (const anchor of hardAnchors) {
      lines.push(`[${anchor.id}] ${anchor.statement}（${anchor.status}；“${clipText(anchor.quote, 110)}”）`)
    }
    lines.push('<<<END HARD ANCHORS>>>')
  }
  lines.push(writingOptimization
    ? '落笔检查：场景细节是否服务于行动；是否避免连续碎句和旁白复述；人物是否按自己的欲望行动；该留白处是否没有替读者解释。'
    : '落笔检查：场景细节是否服务于行动；是否避免连续碎句和旁白复述；人物是否主动选择并让互动发生变化。')
  if (rewriteReason) {
    lines.push(`作者打回理由（必须正面解决，不要无视或复述成说明）：${clipText(rewriteReason, 800)}`)
    lines.push('请在不遗忘原书硬事实与本章目标的前提下，重写整章正文。')
  } else {
    lines.push('请从章纲的阻碍直接落笔，不要先写章节摘要。')
  }
  // S4: 草稿在 8k 预算下偶发截断，正文约 1800–3200 汉字，16k 留足余量。
  return { system, prompt: lines.join('\n'), maxTokens: S3_STEP_MAX_TOKENS.draft }
}

export function buildReviewMessages(options) {
  const { contextText, outline, draftText, deterministicIssues, hardAnchors, finaleChapter = false, directionContractText = '', authorRewriteReason = '' } = options
  const writingOptimization = options.writingOptimization !== false
  const system = [
    '[S3-REVIEW] 你是续写审读员。只报可在原稿逐字引用的实质问题；不评分、不写总评、不逐句点评。',
    '只查：bad_draft（元文本/截断/占位符/重复段落/格式损坏）；continuity（称呼、关系、能力、物品、知情范围、时间线、已确认事实冲突）；narrative（目标/阻碍/转折/代价/末拍是否落地、明显逻辑缺口、人物行动矛盾、对白变说明书）；human_touch（可定位的套话、失声、过度解释、无功能环境堆砌、连续碎短句）。',
    '逐条核对“谁对谁做了什么”的施动者/受动者与事情是否已发生；连续性判断要有上下文证据，不能凭印象。',
    'quote 必须是下方当前草案中逐字连续的原文（2–80 字，足以唯一定位），不能改写或引用提纲/上下文。',
    '最多 6 条；同类合并；issue 与 suggestion 各一句、尽量 ≤60 字。没有可定位的问题就返回空 findings，不挑刺、不把个人喜好或字数偏好当问题。',
    ...(writingOptimization ? [
      '刻意留白、日常过渡、直写情绪不是缺陷；不因缺少强转折、惩罚、主动选择或章末惊吓就列为 finding。',
      '读感建议另放 readerNotes（最多 2 条），与 findings 分开；readerNotes 不是 issue，不触发补丁/暂停，也不额外计费。',
      'readerNotes 每条含 quote（2–80字原文）、impact（阅读影响）、suggestion（一句局部建议）；证据不足就省略整个数组。留意旁白重复解释、机械身体反应、配角只为主角服务；不给总分/AI率/等级。',
      '若上下文有 readerPlan：文字提前说破 deferred 可按 narrative finding 报；刻意留白不算缺陷。',
    ] : []),
    JSON_ONLY,
    ...(writingOptimization ? [
      '只输出：{"findings":[{"kind":"narrative","severity":"important","quote":"原稿连续原文","issue":"一句问题","suggestion":"一句局部改法"}],"readerNotes":[{"quote":"原稿连续原文","impact":"一句阅读影响","suggestion":"一句局部建议"}]}。kind 只用 bad_draft/continuity/narrative/human_touch，severity 只用 blocking/important/minor。',
    ] : [
      '只输出：{"findings":[{"kind":"narrative","severity":"important","quote":"原稿连续原文","issue":"一句问题","suggestion":"一句局部改法"}]}。kind 只用 bad_draft/continuity/narrative/human_touch，severity 只用 blocking/important/minor。',
    ]),
    '不要给总分、AI 味分数、作者等级或签约预测；不要返回 score 或不可定位的问题，不要复述整章、不要长篇论证。',
    ...(authorRewriteReason ? [
      `作者对本批的打回理由（审读必须检查是否仍存在同类问题，只引用当前草案原文）：${clipText(authorRewriteReason, 800)}`,
    ] : []),
    ...(directionContractText ? [
      '方向契约是重大偏离的判定基准：若本章改写主角底线、主线 CP、世界硬规则、已确认事实或核心角色生死，必须列为 kind=deviation、severity=blocking 的 finding，并给出原文逐字 quote。',
    ] : []),
    ...(finaleChapter ? [
      '本章是全书终章：还要检查主线、主要人物弧光、核心关系与关键未回收线索是否在正文中收束；若有未收束、留下“未完待续”式钩子或新开悬念收尾的问题，必须用原稿逐字 quote 指出并标为 important/blocking。',
    ] : []),
  ].join('\n')
  const lines = [
    `审读对象：第${outline.number}章《${outline.title}》。`,
    '系统已做的确定性检查（若有，必须纳入判断）：',
    JSON.stringify(deterministicIssues ?? []),
    '硬约束速查（用于核对，不得改写）：',
    JSON.stringify(Array.isArray(hardAnchors) ? hardAnchors.map(item => ({
      id: item.id, statement: item.statement, status: item.status, quote: item.quote,
    })) : []),
    '<<<CONTEXT>>>',
    contextText,
    '<<<END CONTEXT>>>',
    ...(directionContractText ? ['<<<DIRECTION CONTRACT>>>', clipText(directionContractText, 6000), '<<<END DIRECTION CONTRACT>>>'] : []),
    '<<<DRAFT>>>',
    draftText,
    '<<<END DRAFT>>>',
    writingOptimization ? '只返回 findings 与 readerNotes 的 JSON。' : '只返回 findings 的 JSON。',
  ]
  // V2.4: keep review output short (≤6 concise findings, ≤2 reader notes) and
  // spend at most the task per-call cap (16000) for the structured answer. Review
  // truncation is NOT auto-retried; the author can read the draft and choose
  // 「继续审读」.
  return { system, prompt: lines.join('\n'), maxTokens: S3_STEP_MAX_TOKENS.review }
}

export function buildPatchMessages(options) {
  const { draftText, findings } = options
  const compactFindings = findings.map(finding => ({
    id: finding.id, kind: finding.kind, severity: finding.severity,
    quote: finding.quote, issue: finding.issue, suggestion: finding.suggestion,
  }))
  const system = [
    '[S3-PATCH] 你只做定向补丁，不重写全章。',
    '针对每个问题，选择当前草案中唯一出现的 find（逐字原文）和一个尽量短的 replace；未涉及的文字不得改动。',
    'find 必须刚好出现一次，长度不超过 300 字；replace 不要超过原片段太多；不要输出整章、不要省略号代替原文、不要 Markdown。',
    '多条补丁不得重叠；局部改动能解决同一问题时可合并为一条。不要借机扩写新情节。',
    JSON_ONLY,
    'JSON 形如：{"patches":[{"find":"唯一的原文片段","replace":"定向替换后的文字","reason":"对应哪条问题","findingIds":["f-1"]}]}。',
  ].join('\n')
  const lines = [
    '<<<FINDINGS>>>',
    JSON.stringify(compactFindings, null, 2),
    '<<<END FINDINGS>>>',
    '<<<DRAFT>>>',
    draftText,
    '<<<END DRAFT>>>',
    '只返回 patches JSON。',
  ]
  return { system, prompt: lines.join('\n'), maxTokens: S3_STEP_MAX_TOKENS.patch }
}

export function buildFactUpdateMessages(options) {
  const { contextText, chapterId, chapterNumber, draftText, knownFactCount } = options
  const system = [
    '[S3-FACT-UPDATE] 你是续写事实记账员。只从刚生成的本章正文抽取未来续写必须继续遵守的新事实。',
    '类别只允许 character、relationship、ability、item、location、state、knowledge、obligation、health_deadline。status 只允许 明说 或 推断。',
    '最多 6 条；只记会影响后文的改变或明确信息，不重抄整章。不要写感想、摘要、线索或重复已知事实。',
    '每条必须有 quote：当前草案中逐字连续子串（6–120 字），不能用概述、省略号或改写；subject/predicate/object 要具体。',
    '不要裁判原书矛盾，不要把推断写成明说；不要新增不存在的人物/物品/能力。',
    JSON_ONLY,
    'JSON 形如：{"facts":[{"category":"state","subject":"人物","predicate":"当前状态","object":"明说内容","status":"明说","quote":"本章逐字原文"}]}。没有新事实时返回 {"facts":[]}。',
  ].join('\n')
  const lines = [
    `新事实归属：${chapterId}（续写第 ${chapterNumber} 章）。当前续写账本已有 ${knownFactCount} 条事实。`,
    '以下只给与本章相关的硬约束与上下文摘录，用于避免重复和越界：',
    '<<<CONTEXT EXCERPT>>>',
    clipText(contextText, 12000),
    '<<<END CONTEXT EXCERPT>>>',
    `<<<CHAPTER ${JSON.stringify({ chapterId, chapterNumber })}>>>`,
    draftText,
    '<<<END CHAPTER>>>',
    '只返回 facts JSON。',
  ]
  return { system, prompt: lines.join('\n'), maxTokens: S3_STEP_MAX_TOKENS.fact }
}
