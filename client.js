window.__ModuleLoader__.load({
  id: 'novel-forge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const PACKAGE = 'novel-forge'
    const CHANNEL = '/novel-forge'
    const NS = 'novelForge'
    const B_WORK_ID = 'w-nvzun-private'

    const ZH = {
      'tab.title': '小说锻造',
      'guide.description': '独立的新小说生产插件（S3）：私密续写、原创新书与作品检查；B 已具备带事实/声线上下文的续写、审读补丁与作者检查点。',
      'nav.aria': '小说锻造功能分区',
      'nav.continuation': '续写（仅私下）',
      'nav.original': '新书（原创新书）',
      'nav.works': '作品与检查',
      'header.refresh': '刷新',
      'header.settings': '设置',
      'settings.title': '设置与数据',
      'settings.back': '返回作品',
  'settings.dataRoot': '独立数据目录',
      'settings.authorName': '作者名（可选）',
      'settings.checkEvery': '检查间隔（章）',
      'settings.writingOptimization': '写作优化（新请求生效）',
      'settings.writingOptimizationHint': '在已有规划、写作和审读请求中复用：本书写法、情节承接、读者计划与读感建议。已有稿件、旧章纲和任务快照不变；关闭后按原流程写作。',
      'settings.save': '保存设置',
      'settings.saved': '设置已保存。',
      'settings.quotaTitle': 'DSH 模型入口与额度可见性',
      'settings.methodTitle': '学徒 C（MethodStub）',
      'settings.backupTitle': '本地备份与恢复',
      'settings.backupCreate': '创建备份',
      'settings.backupRestore': '恢复',
      'settings.backupPreview': '预览恢复',
      'settings.backupVerify': '校验备份',
      'settings.backupNone': '暂无备份。',
      'settings.backupCreated': '备份已创建。',
      'settings.backupRestored': '已从备份恢复。',
      'common.loading': '加载中…',
      'common.error': '操作失败：',
      'continuation.notice': '仅用于私下续写验证：作品类型为 private_continuation_no_publish。代码层禁止任何公开导出与番茄上架包，只允许本地备份。',
      'continuation.titlePlaceholder': '私密续写测试作品标题',
      'continuation.create': '新建私密续写测试作品',
      'continuation.engineTitle': '只写下一章 · 单章候选',
      'continuation.engineIdle': '尚未启动。点击“只写下一章”只生成下一章的一份可读候选；不写入当前稿，不自动续写。',
      'continuation.engineStart': '只写下一章',
      'continuation.engineResume': '只写下一章',
      'continuation.enginePause': '取消本次生成',
      'continuation.engineRunning': '正在生成单章候选…',
      'continuation.enginePaused': '已暂停',
      'continuation.engineWaiting': '已到检查点：这里只请作者选择“继续”或“打回 + 一句理由”；系统负责定位和重写。',
      'continuation.checkpointTitle': '作者检查点',
      'continuation.continue': '继续',
      'continuation.reject': '打回并重写本批',
      'continuation.rejectReason': '打回理由（一句话，必填）',
      'continuation.noIssues': '本批暂未列出可定位的问题。',
      'continuation.issueList': '简短问题单',
      'continuation.live': '本批正文',
      'continuation.nextChapter': '下一章',
      'continuation.currentBatch': '当前批次',
      'continuation.modelBound': '已绑定模型（不自动切换）',
      'single.work': '当前书',
      'single.source': '来源',
      'single.nextChapter': '下一章',
      'single.goal': '本章目标',
      'single.pause': '暂停状态',
      'single.candidate': '本章候选',
      'single.noCandidate': '还没有可读候选。',
      'single.unavailable': '暂无单章候选信息（续写状态可能尚未建立）。',
      'single.notice': '只写下一章：只生成下一章候选供试读，不写入当前稿、不自动续写；每次开始都要作者确认预览。默认使用个人预算模式。',
      'single.start': '只写下一章',
      'single.starting': '正在启动…',
      'single.mode': '个人预算模式（默认）',
      'single.mode.none': '尚未选择',
      'single.mode.amount': '严格金额模式',
      'single.mode.light': '个人预算模式',
      'single.mode.required': '默认使用个人预算模式，可直接预览。',
      'single.budgetTitle': '个人预算模式（默认）',
      'single.maxRetries': '异常重试次数',
      'single.maxRetriesHint': '格式校验失败时可重试的次数；审读截断默认不自动重发，可稍后点“继续审读”。',
      'single.unknownAck': '我确认上一次请求已停止，开启新预算',
      'single.unknownHint': '历史未知用量不会被记成 0；只有明确勾选后才允许新任务。',
      'single.previewRoutes': '本次任务模型路由',
      'single.route.default': '默认',
      'single.route.plan': '规划',
      'single.route.draft': '正文/补丁',
      'single.route.review': '审读/事实',
      'single.route.fallback': '备用（仅模型不可用/额度错误）',
      'single.route.follow': '跟随 DSH 当前模型',
      'single.continueReview': '继续审读（不重写正文）',
      'single.confirmReview': '确认继续审读第{N}章（不重写正文）',
      'single.previewResumeValue': '仅第{N}章 · 从已有草稿继续审读（不重写正文）',
      'single.reviewIncomplete': '审读未完成（草稿可立即阅读；尚未通过审稿）',
      'single.reviewIncompleteHint': '正文已保存。可继续审读、手动查看/局部修改，或返回。不会自动重写正文、章纲或拆书。',
      'single.manualEditTitle': '手动查看 / 局部修改',
      'single.manualEditHint': '点选一段，直接改文字；保存后生成新的不可变版本，审读仍未完成。',
      'single.manualEditSave': '保存手动修改',
      'single.manualEditSaved': '已保存为新的草稿版本。',
      'single.manualEditSelect': '点选要手动修改的段落：',
      'single.manualBack': '返回',
      'single.lastTaskRetries': '重试',
      'single.pause.review_incomplete': '审读未完成并暂停（可继续审读/手动修改）',
      'single.legacyAmountNote': '旧金额模式记录仅保留可读。',
      'single.previewWritingOptimization': '写作优化',
      'single.writingOptimizationOn': '开启',
      'single.writingOptimizationOff': '关闭',
      'single.readerNotes': '读感建议',
      'single.readerNotesHint': '仅供参考，与原问题单分开；不会触发补丁、暂停或额外扣费。',
      'single.readerNoteImpact': '阅读影响',
      'single.readerNoteSuggestion': '局部建议',
      'single.mode.amountUnavailable': '严格金额模式不可用：',
      'single.mode.lightDisclaimer': '限制插件发起的请求次数和每次输出 Token，不保证人民币上限，宿主内部重试可能另计',
      'single.mode.lightCounts': '规划、正文、审读、补丁、事实提取和失败尝试都会计入请求次数。',
      'single.maxCalls': '插件请求次数上限',
      'single.maxOutputTokens': '每次最大输出 Token（每步取与步骤上限的较小值）',
      'single.maxCost': '金额上限（元）',
      'single.previewing': '正在生成预览…',
      'single.previewTitle': '本次生成预览（尚未发请求）',
      'single.previewRange': '范围',
      'single.previewRangeValue': '仅第{N}章 · 只生成单章候选',
      'single.previewMode': '限额模式',
      'single.previewTask': '任务 ID',
      'single.previewDeadline': '任务截止时间',
      'single.previewExpires': '确认有效期至',
      'single.previewModel': '模型',
      'single.previewVersion': '作品版本',
      'single.previewDirection': '方向校验值',
      'single.previewLightLimits': '插件请求 {calls} 次 · 每次最大输出 {tokens} Token',
      'single.previewStrictLimits': '插件请求 {calls} 次 · 金额上限 {cost}',
      'single.previewEffective': '各步骤实际最大输出 Token',
      'single.previewStep.plan': '弧规划',
      'single.previewStep.draft': '正文',
      'single.previewStep.review': '审读',
      'single.previewStep.patch': '补丁',
      'single.previewStep.fact': '事实提取',
      'single.previewBlocked': '当前不能生成：',
      'single.previewStale': '预览与当前状态不一致，请重新预览。',
      'single.previewReady': '预览已生成；尚未发出任何模型请求。核对后点击确认。',
      'single.confirm': '确认生成第{N}章候选',
      'single.confirming': '正在提交确认…',
      'single.previewCancel': '取消预览',
      'single.lastTask': '上次任务',
      'single.lastTaskUnknownCost': '金额未知',
      'single.incompleteDraft': '未完成稿（可恢复，仅供查看；不计入候选与进度）',
      'single.incompleteDraftMeta': '来源阶段',
      'single.pause.budget_exhausted': '请求次数或限额已用完并暂停',
      'single.pause.deadline': '到达任务截止时间并暂停',
      'single.cancel': '取消本次生成',
      'single.cancelling': '正在取消…',
      'single.reload': '重新载入候选',
      'single.feedback': '给一句反馈（只改选中段，1–500 字）',
      'single.feedbackPlaceholder': '例如：这句动作太拖沓，只改这一句，不扩写。',
      'single.paragraphs': '点选要修改的段落；锁定段落不会被覆盖。',
      'single.lock': '锁定此段',
      'single.unlock': '解锁此段',
      'single.locked': '已锁定',
      'single.revise': '只改选中段',
      'single.revising': '正在提出一处局部修改…',
      'single.pendingRevision': '待决定的局部修改',
      'single.before': '改前',
      'single.after': '改后',
      'single.acceptRevision': '采用这处修改',
      'single.rejectRevision': '退回这处修改',
      'single.acceptChapter': '认可本章',
      'single.rejectChapter': '退回本章',
      'single.rejectReasonPlaceholder': '退回本章需填写一句理由（1–500 字）',
      'single.approvedPaused': '本章已认可并暂停；不会自动启动下一章。',
      'single.memory': '本章记忆建议',
      'single.memoryNotice': '认可本章后显示；只有明确确认才会写入后续检索。未确认前不会进入下一章上下文。',
      'single.memorySummary': '本章摘要',
      'single.memoryCognition': '人物认知变化',
      'single.memoryRelationships': '关系变化',
      'single.memoryThreads': '伏笔增删建议',
      'single.memoryThreadAdd': '建议新增',
      'single.memoryThreadRemove': '建议回收/删除',
      'single.memoryNone': '无',
      'single.memorySource': '来源章与版本',
      'single.memoryApply': '确认应用本章记忆',
      'single.memorySkip': '暂不应用',
      'single.memoryApplied': '本章记忆已应用，下一章检索可用。',
      'single.memorySkipped': '本章记忆尚未应用，不会进入后续检索。',
      'single.memoryRevoked': '本章记忆已撤销，失效事实不再进入后续检索。',
      'single.memoryRevoke': '撤销本章记忆',
      'single.memoryStatus.proposed': '待作者确认',
      'single.memoryStatus.applied': '已应用',
      'single.memoryStatus.skipped': '暂不应用',
      'single.memoryStatus.revoked': '已撤销',
      'single.memoryStatus.superseded': '已失效（版本被替换）',
      'single.memoryStatus.draft': '待认可后展示',
      'single.history': '已保留的版本',
      'single.noHistory': '还没有局部修改记录。',
      'single.viewOld': '查看旧版',
      'single.oldVersion': '旧版全文',
      'single.keepOld': '旧版保留；可重新打开候选或从版本记录找回。',
      'single.authNote': '预览不调用模型。核对范围、模型和预算后点击确认一次，由后端复核并提交对应任务授权。个人预算模式限制插件请求次数、每次输出 Token 和重试次数；无法保证人民币硬上限，宿主内部重试可能另计。',
      'single.unnamed': '（未命名）',
      'single.notPlanned': '尚未规划（首次启动时由续写弧生成）',
      'single.sourceNone': '尚无已完成续写章',
      'single.pause.running': '正在生成',
      'single.pause.idle': '尚未启动',
      'single.pause.single_chapter_candidate': '本章候选已生成并暂停（不自动写下一章）',
      'single.pause.pilot_limit': '已达本次章数上限并暂停',
      'single.pause.checkpoint': '等待作者检查',
      'single.pause.manual': '已取消/已暂停',
      'single.pause.error': '生成失败并暂停',
      'single.pause.unknown_usage': '用量未确认并暂停',
      'single.pause.interrupted_unknown_usage': '上次运行中断、用量未确认并暂停',
      'single.pause.quota': '额度不足并暂停',
      'single.pause.rate_limit': '触发限流并暂停',
      'single.pause.first_trial_approved': '首章已认可并暂停（等待单独启动下一章）',
      'single.pause.s40_trial_required': '试读章已写完，等待作者试读决定',
      'single.pause.s40_trial_rejected': '试读被打回并暂停',
      'single.pause.s40_handoff_required': '等待交接单方向批准',
      'single.pause.s40_handoff_rejected': '交接方向被打回并暂停',
      'settings.budgetTitle': '个人预算默认值（新任务预览可改）',
      'settings.budgetMaxCalls': '本批总插件请求次数',
      'settings.budgetMaxOutputTokens': '每次最大输出 Token',
      'settings.budgetMaxRetries': '异常重试次数',
      'settings.budgetHint': '每次插件请求（规划、正文、审读、补丁、事实更新和重试）都计数；到限即停并保留进度。真实可取得的 Token 用量照常记录；无法取得单价时只显示 Token 与次数，不保证人民币硬上限。',
      'settings.modelTitle': '模型路由（留空跟随 DSH 当前模型）',
      'settings.modelHint': '新任务确认时快照。运行中的请求不换模型；备用模型只在模型不可用或额度错误时尝试一次。',
      'settings.modelDefault': '默认模型',
      'settings.modelPlan': '规划模型',
      'settings.modelDraft': '正文/补丁模型',
      'settings.modelReview': '审读/事实模型',
      'settings.modelFallback': '备用模型（仅不可用/额度错误）',
      'settings.modelFollow': '跟随 DSH 当前模型',
      'settings.modelRefresh': '刷新模型列表',
      'settings.modelCatalog': 'DSH 可用模型：{n} 个',
      'settings.modelNotEnumerable': '当前宿主 API 不能枚举模型；只能跟随 DSH 当前模型。',
      'single.continuousStart': '连续写本范围',
      'single.continuousTitle': '连续范围进度',
      'single.continuousRange': '授权范围',
      'single.continuousStatus': '状态',
      'single.continuousCompleted': '已完成',
      'single.continuousRemaining': '待写',
      'single.continuousNext': '下一章',
      'single.continuousCalls': '调用',
      'single.continuousCost': '预留费用',
      'single.continuousNone': '无',
      'single.continuousNote': '每次启动或继续都需作者明确操作并提供新的独立任务授权；到范围末尾、人工试读点、取消、异常、费用未知或额度不足即停，重启只显示进度。',
      'single.continuous.state.idle': '尚未启动',
      'single.continuous.state.running': '正在生成',
      'single.continuous.state.paused': '已暂停',
      'single.continuous.state.completed': '本次范围已完成',
      'single.continuous.state.failed': '失败',
      'single.continuous.stop.range_end': '到范围末尾，自动暂停',
      'single.continuous.stop.s40_trial_required': '停在人工试读点：等待作者认可前三章',
      'single.continuous.stop.s40_trial_rejected': '前三章试读被打回',
      'single.continuous.stop.checkpoint': '到达作者检查点',
      'single.continuous.stop.cancelled': '作者取消',
      'single.continuous.stop.manual': '已取消/已暂停',
      'single.continuous.stop.error': '异常停止',
      'single.continuous.stop.unknown_usage': '费用未知，暂停',
      'single.continuous.stop.budget_exhausted': '调用上限或额度不足，暂停',
      'single.continuous.stop.quota': '额度不足，暂停',
      'single.continuous.stop.deadline': '到达截止时间，暂停',
      'single.continuous.stop.interrupted_unknown_usage': '上次运行中断，费用未知，仅显示进度',
      'single.continuous.stop.not_started': '未启动（另一运行占用）',
      'single.continuous.stop.refused': '未启动（授权或预算校验未通过）',
      'original.notice': '原创新书类型为 original_uploadable。S0 只提供导出骨架，正式番茄上架包与格式预检在 S5 实现；不自动发布。',
      'original.titlePlaceholder': '原创新书测试作品标题',
      'original.create': '新建原创新书测试作品',
      'works.empty': '还没有作品。可先在「续写」或「新书」页签新建一个测试作品。',
      'works.none': '从左侧选择一个作品，或先新建作品。',
      'works.type.private': '私密续写（禁止公开）',
      'works.type.original': '原创新书（可公开）',
      'works.current': '当前版本',
      'works.labelPlaceholder': '版本说明（可选）',
      'works.save': '保存为新版本',
      'works.saving': '保存中…',
      'works.rollback': '回退到此版本',
      'works.rolling': '回退中…',
      'works.verify': '校验完整性',
      'works.verified': '完整性校验通过。',
      'works.contentPlaceholder': '在这里输入测试正文…',
      'works.restoredFrom': '回退自',
      'works.versionsTitle': '版本历史（不可变）',
      'works.corrupt': '作品损坏',
    }

    const EN = {
      'tab.title': 'Novel Forge',
      'guide.description': 'Independent S3 plugin: private continuation, original new book, and works & checks; B now has evidence-bound context, draft review/patches and author checkpoints.',
      'nav.aria': 'Novel Forge sections',
      'nav.continuation': 'Continuation (private)',
      'nav.original': 'New book (original)',
      'nav.works': 'Works & checks',
      'header.refresh': 'Refresh',
      'header.settings': 'Settings',
      'settings.title': 'Settings & data',
      'settings.back': 'Back to works',
  'settings.dataRoot': 'Independent data directory',
      'settings.authorName': 'Author name (optional)',
      'settings.checkEvery': 'Check interval (chapters)',
      'settings.writingOptimization': 'Writing optimization (new requests only)',
      'settings.writingOptimizationHint': 'Reuses the existing planning, drafting and review requests for book techniques, scene continuity, reader plans and reading notes. Existing drafts, old outlines and task snapshots stay unchanged; turn it off to use the original flow.',
      'settings.save': 'Save settings',
      'settings.saved': 'Settings saved.',
      'settings.quotaTitle': 'DSH model entry & quota visibility',
      'settings.methodTitle': 'Apprentice C (MethodStub)',
      'settings.backupTitle': 'Local backup & restore',
      'settings.backupCreate': 'Create backup',
      'settings.backupRestore': 'Restore',
      'settings.backupPreview': 'Preview restore',
      'settings.backupVerify': 'Verify backup',
      'settings.backupNone': 'No backups yet.',
      'settings.backupCreated': 'Backup created.',
      'settings.backupRestored': 'Restored from backup.',
      'common.loading': 'Loading...',
      'common.error': 'Operation failed: ',
      'continuation.notice': 'Private continuation validation only: work type private_continuation_no_publish. All public export and Fanqie package paths are rejected in code; only local backups are allowed.',
      'continuation.titlePlaceholder': 'Private continuation test title',
      'continuation.create': 'Create private continuation test work',
      'continuation.engineTitle': 'Write next chapter only · single-chapter candidate',
      'continuation.engineIdle': 'Not started. “Write next chapter only” produces one readable candidate for the next chapter; it does not change the current draft or continue automatically.',
      'continuation.engineStart': 'Write next chapter only',
      'continuation.engineResume': 'Write next chapter only',
      'continuation.enginePause': 'Cancel this generation',
      'continuation.engineRunning': 'Generating single-chapter candidate…',
      'continuation.enginePaused': 'Paused',
      'continuation.engineWaiting': 'Checkpoint reached. Choose “Continue” or “Reject + one reason”; the system locates and rewrites.',
      'continuation.checkpointTitle': 'Author checkpoint',
      'continuation.continue': 'Continue',
      'continuation.reject': 'Reject and rewrite this batch',
      'continuation.rejectReason': 'Rejection reason (one sentence, required)',
      'continuation.noIssues': 'No locatable issues are listed for this batch.',
      'continuation.issueList': 'Brief issue list',
      'continuation.live': 'Batch prose',
      'continuation.nextChapter': 'Next chapter',
      'continuation.currentBatch': 'Current batch',
      'continuation.modelBound': 'Bound model (never auto-switched)',
      'single.work': 'Current book',
      'single.source': 'Source',
      'single.nextChapter': 'Next chapter',
      'single.goal': 'Chapter goal',
      'single.pause': 'Pause state',
      'single.candidate': 'Chapter candidate',
      'single.noCandidate': 'No readable candidate yet.',
      'single.unavailable': 'No single-chapter candidate information yet (continuation state may not exist).',
      'single.notice': 'Write next chapter only: one candidate for the next chapter, for reading only. It does not write into the current draft or continue automatically. Every start needs the author to confirm a preview. Personal budget mode is the default.',
      'single.start': 'Write next chapter only',
      'single.starting': 'Starting…',
      'single.mode': 'Personal budget mode (default)',
      'single.mode.none': 'Not chosen',
      'single.mode.amount': 'Strict amount mode',
      'single.mode.light': 'Personal budget mode',
      'single.mode.required': 'Personal budget mode is the default; you can preview directly.',
      'single.budgetTitle': 'Personal budget mode (default)',
      'single.maxRetries': 'Exception retries',
      'single.maxRetriesHint': 'Retries for format validation failures. Truncated review is never auto-retried; use “Continue review” later.',
      'single.unknownAck': 'I confirm the previous request has stopped; start a new budget',
      'single.unknownHint': 'Historical unknown usage is never recorded as zero; a new task is allowed only after this explicit confirmation.',
      'single.previewRoutes': 'Model routes for this task',
      'single.route.default': 'Default',
      'single.route.plan': 'Plan',
      'single.route.draft': 'Draft / patch',
      'single.route.review': 'Review / facts',
      'single.route.fallback': 'Fallback (model unavailable / quota error only)',
      'single.route.follow': 'Follow current DSH model',
      'single.continueReview': 'Continue review (do not redraft)',
      'single.confirmReview': 'Confirm continued review of chapter {N} (do not redraft)',
      'single.previewResumeValue': 'Chapter {N} only · resume review from the saved draft (do not redraft)',
      'single.reviewIncomplete': 'Review incomplete (draft readable now; not passed review)',
      'single.reviewIncompleteHint': 'The prose is saved. Continue review, view/edit it manually, or go back. No automatic redraft, re-planning or re-splitting.',
      'single.manualEditTitle': 'View / edit manually',
      'single.manualEditHint': 'Pick a paragraph and edit the text directly. Saving creates a new immutable version and review stays incomplete.',
      'single.manualEditSave': 'Save manual edit',
      'single.manualEditSaved': 'Saved as a new draft version.',
      'single.manualEditSelect': 'Pick a paragraph to edit manually:',
      'single.manualBack': 'Back',
      'single.lastTaskRetries': 'Retries',
      'single.pause.review_incomplete': 'Review incomplete; paused (continue review or edit manually)',
      'single.legacyAmountNote': 'Legacy amount-mode records remain readable only.',
      'single.previewWritingOptimization': 'Writing optimization',
      'single.writingOptimizationOn': 'On',
      'single.writingOptimizationOff': 'Off',
      'single.readerNotes': 'Reading notes',
      'single.readerNotesHint': 'Suggestions only, kept separate from findings; they never trigger a patch, pause or extra charge.',
      'single.readerNoteImpact': 'Reading impact',
      'single.readerNoteSuggestion': 'Local suggestion',
      'single.mode.amountUnavailable': 'Strict amount mode is unavailable: ',
      'single.mode.lightDisclaimer': 'Limits plugin-issued request count and per-call output tokens. It does not guarantee an RMB ceiling; host-internal retries may count separately.',
      'single.mode.lightCounts': 'Planning, draft, review, patch, fact extraction and failed attempts all count toward requests.',
      'single.maxCalls': 'Plugin request limit',
      'single.maxOutputTokens': 'Max output tokens per call (each step uses the smaller of step cap and this cap)',
      'single.maxCost': 'Amount limit (yuan)',
      'single.previewing': 'Building preview…',
      'single.previewTitle': 'Generation preview (no request sent yet)',
      'single.previewRange': 'Scope',
      'single.previewRangeValue': 'Chapter {N} only · one candidate',
      'single.previewMode': 'Limit mode',
      'single.previewTask': 'Task ID',
      'single.previewDeadline': 'Task deadline',
      'single.previewExpires': 'Confirmation valid until',
      'single.previewModel': 'Model',
      'single.previewVersion': 'Work version',
      'single.previewDirection': 'Direction digest',
      'single.previewLightLimits': '{calls} plugin requests · max {tokens} output tokens per call',
      'single.previewStrictLimits': '{calls} plugin requests · amount cap {cost}',
      'single.previewEffective': 'Effective max output tokens per step',
      'single.previewStep.plan': 'Arc plan',
      'single.previewStep.draft': 'Draft',
      'single.previewStep.review': 'Review',
      'single.previewStep.patch': 'Patch',
      'single.previewStep.fact': 'Fact update',
      'single.previewBlocked': 'Cannot start now: ',
      'single.previewStale': 'The preview no longer matches current state; preview again.',
      'single.previewReady': 'Preview ready; no model request has been sent. Check it, then confirm.',
      'single.confirm': 'Confirm chapter {N} candidate',
      'single.confirming': 'Submitting confirmation…',
      'single.previewCancel': 'Cancel preview',
      'single.lastTask': 'Last task',
      'single.lastTaskUnknownCost': 'amount unknown',
      'single.incompleteDraft': 'Incomplete draft (recoverable, view only; not a candidate or progress)',
      'single.incompleteDraftMeta': 'Phase',
      'single.pause.budget_exhausted': 'Request cap or limit reached; paused',
      'single.pause.deadline': 'Task deadline reached; paused',
      'single.cancel': 'Cancel this generation',
      'single.cancelling': 'Cancelling…',
      'single.reload': 'Reload candidate',
      'single.feedback': 'One-sentence feedback (change only the selected paragraph, 1–500 chars)',
      'single.feedbackPlaceholder': 'Example: this action is wordy; change only this sentence, do not expand.',
      'single.paragraphs': 'Select the paragraph to change; locked paragraphs will not be overwritten.',
      'single.lock': 'Lock this paragraph',
      'single.unlock': 'Unlock this paragraph',
      'single.locked': 'Locked',
      'single.revise': 'Change selected paragraph only',
      'single.revising': 'Proposing one local revision…',
      'single.pendingRevision': 'Pending local revision',
      'single.before': 'Before',
      'single.after': 'After',
      'single.acceptRevision': 'Accept this revision',
      'single.rejectRevision': 'Reject this revision',
      'single.acceptChapter': 'Approve this chapter',
      'single.rejectChapter': 'Reject this chapter',
      'single.rejectReasonPlaceholder': 'Rejecting the chapter needs one reason (1–500 chars)',
      'single.approvedPaused': 'Chapter approved and paused; the next chapter is not started automatically.',
      'single.memory': 'Chapter memory proposal',
      'single.memoryNotice': 'Shown after approving this chapter. Nothing enters later retrieval until you explicitly confirm it.',
      'single.memorySummary': 'Chapter summary',
      'single.memoryCognition': 'Character knowledge changes',
      'single.memoryRelationships': 'Relationship changes',
      'single.memoryThreads': 'Thread add/remove suggestions',
      'single.memoryThreadAdd': 'Suggested additions',
      'single.memoryThreadRemove': 'Suggested resolutions/removals',
      'single.memoryNone': 'None',
      'single.memorySource': 'Source chapter and version',
      'single.memoryApply': 'Confirm and apply chapter memory',
      'single.memorySkip': 'Do not apply yet',
      'single.memoryApplied': 'Chapter memory applied and available to the next chapter.',
      'single.memorySkipped': 'Chapter memory is not applied and stays out of later retrieval.',
      'single.memoryRevoked': 'Chapter memory revoked; stale facts no longer enter later retrieval.',
      'single.memoryRevoke': 'Revoke chapter memory',
      'single.memoryStatus.proposed': 'Waiting for author confirmation',
      'single.memoryStatus.applied': 'Applied',
      'single.memoryStatus.skipped': 'Not applied yet',
      'single.memoryStatus.revoked': 'Revoked',
      'single.memoryStatus.superseded': 'Invalidated (version replaced)',
      'single.memoryStatus.draft': 'Shown after approval',
      'single.history': 'Retained versions',
      'single.noHistory': 'No local revision records yet.',
      'single.viewOld': 'View old version',
      'single.oldVersion': 'Old version',
      'single.keepOld': 'Old versions are retained; reopen the candidate or recover them from version history.',
      'single.authNote': 'Preview never calls a model. Check scope, model and budget, then confirm once so the backend re-checks and submits the matching task authorization. Personal budget mode limits plugin requests, per-call output tokens and retries; it cannot guarantee an RMB ceiling, and host-internal retries may count separately.',
      'single.unnamed': '(untitled)',
      'single.notPlanned': 'Not planned yet (the continuation arc supplies it on first start)',
      'single.sourceNone': 'No completed continuation chapter yet',
      'single.pause.running': 'Generating',
      'single.pause.idle': 'Not started',
      'single.pause.single_chapter_candidate': 'Candidate generated and paused (next chapter not started)',
      'single.pause.pilot_limit': 'Run chapter limit reached and paused',
      'single.pause.checkpoint': 'Waiting for author check',
      'single.pause.manual': 'Cancelled / paused',
      'single.pause.error': 'Generation failed and paused',
      'single.pause.unknown_usage': 'Usage unknown and paused',
      'single.pause.interrupted_unknown_usage': 'Previous run interrupted, usage unknown, paused',
      'single.pause.quota': 'Quota exhausted, paused',
      'single.pause.rate_limit': 'Rate limited, paused',
      'single.pause.first_trial_approved': 'First chapter approved, paused (next chapter needs a separate start)',
      'single.pause.s40_trial_required': 'Trial chapters written, waiting for author trial decision',
      'single.pause.s40_trial_rejected': 'Trial rejected and paused',
      'single.pause.s40_handoff_required': 'Waiting for handoff direction approval',
      'single.pause.s40_handoff_rejected': 'Handoff direction rejected and paused',
      'settings.budgetTitle': 'Personal budget defaults (editable per preview)',
      'settings.budgetMaxCalls': 'Total plugin requests for this task',
      'settings.budgetMaxOutputTokens': 'Max output tokens per call',
      'settings.budgetMaxRetries': 'Exception retries',
      'settings.budgetHint': 'Every plugin request counts (plan, draft, review, patch, fact update, retry). At the limit the run stops and keeps progress. Real Token usage is recorded; without a known price only tokens and counts are shown. No RMB hard ceiling is guaranteed.',
      'settings.modelTitle': 'Model routes (empty = follow the current DSH model)',
      'settings.modelHint': 'Snapshotted when a new task is confirmed. Running requests never change models; the fallback is tried at most once on model unavailable/quota errors.',
      'settings.modelDefault': 'Default model',
      'settings.modelPlan': 'Plan model',
      'settings.modelDraft': 'Draft/patch model',
      'settings.modelReview': 'Review/facts model',
      'settings.modelFallback': 'Fallback model (unavailable/quota only)',
      'settings.modelFollow': 'Follow current DSH model',
      'settings.modelRefresh': 'Refresh model list',
      'settings.modelCatalog': 'DSH models available: {n}',
      'settings.modelNotEnumerable': 'This host API cannot enumerate models; only “follow the current DSH model” is available.',
      'single.continuousStart': 'Write this range',
      'single.continuousTitle': 'Continuous range progress',
      'single.continuousRange': 'Authorized range',
      'single.continuousStatus': 'Status',
      'single.continuousCompleted': 'Completed',
      'single.continuousRemaining': 'Remaining',
      'single.continuousNext': 'Next chapter',
      'single.continuousCalls': 'Calls',
      'single.continuousCost': 'Reserved cost',
      'single.continuousNone': 'none',
      'single.continuousNote': 'Every start or continuation needs an explicit author action and a fresh independent task authorization. It stops at the range end, a manual trial point, cancel, error, unknown usage or exhausted budget; a restart only shows progress.',
      'single.continuous.state.idle': 'Not started',
      'single.continuous.state.running': 'Generating',
      'single.continuous.state.paused': 'Paused',
      'single.continuous.state.completed': 'Range completed',
      'single.continuous.state.failed': 'Failed',
      'single.continuous.stop.range_end': 'Range end reached; paused',
      'single.continuous.stop.s40_trial_required': 'Stopped at the manual trial point: waiting for author approval of the first three chapters',
      'single.continuous.stop.s40_trial_rejected': 'Trial chapters rejected',
      'single.continuous.stop.checkpoint': 'Author checkpoint reached',
      'single.continuous.stop.cancelled': 'Cancelled by author',
      'single.continuous.stop.manual': 'Cancelled / paused',
      'single.continuous.stop.error': 'Stopped on error',
      'single.continuous.stop.unknown_usage': 'Cost unknown; paused',
      'single.continuous.stop.budget_exhausted': 'Call cap or budget exhausted; paused',
      'single.continuous.stop.quota': 'Quota exhausted; paused',
      'single.continuous.stop.deadline': 'Deadline reached; paused',
      'single.continuous.stop.interrupted_unknown_usage': 'Previous run interrupted, cost unknown; progress only',
      'single.continuous.stop.not_started': 'Not started (another run is active)',
      'single.continuous.stop.refused': 'Not started (authorization or budget check failed)',
      'original.notice': 'Original new books use original_uploadable. S0 only provides an export skeleton; the real Fanqie package and format preflight arrive in S5. Nothing is auto-published.',
      'original.titlePlaceholder': 'Original new book test title',
      'original.create': 'Create original new book test work',
      'works.empty': 'No works yet. Create a test work from the Continuation or New book tab first.',
      'works.none': 'Select a work on the left, or create one first.',
      'works.type.private': 'Private continuation (no publish)',
      'works.type.original': 'Original (uploadable)',
      'works.current': 'Current version',
      'works.labelPlaceholder': 'Version note (optional)',
      'works.save': 'Save as new version',
      'works.saving': 'Saving...',
      'works.rollback': 'Roll back to this version',
      'works.rolling': 'Rolling back...',
      'works.verify': 'Verify integrity',
      'works.verified': 'Integrity check passed.',
      'works.contentPlaceholder': 'Type test prose here...',
      'works.restoredFrom': 'restored from',
      'works.versionsTitle': 'Version history (immutable)',
      'works.corrupt': 'Corrupt work',
    }

    const CSS = `
.nf-root{display:flex;flex-direction:column;min-height:0;height:100%;font-size:13px;line-height:1.5;color:var(--dsw-alias-text-primary,#1f2430);background:var(--dsw-alias-bg-base,#fff)}
.nf-root *{box-sizing:border-box}
.nf-top{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-default,rgba(0,0,0,.1));flex:none;flex-wrap:wrap}
.nf-tabs{display:flex;gap:4px;flex-wrap:wrap}
.nf-tab{border:1px solid transparent;background:transparent;color:inherit;border-radius:6px;padding:4px 8px;cursor:pointer;font-size:12px}
.nf-tab[aria-selected="true"]{background:var(--dsw-alias-bg-active,rgba(60,90,200,.12));border-color:var(--dsw-alias-border-default,rgba(0,0,0,.12));font-weight:600}
.nf-actions{display:flex;gap:4px}
.nf-body{padding:10px;overflow:auto;flex:1 1 auto;min-height:0}
.nf-btn{border:1px solid var(--dsw-alias-border-default,rgba(0,0,0,.16));background:var(--dsw-alias-bg-base,#fff);color:inherit;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:12px}
.nf-btn:disabled{opacity:.5;cursor:default}
.nf-btn-primary{background:var(--dsw-alias-bg-accent,#3d5afe);border-color:transparent;color:var(--dsw-alias-text-on-accent,#fff)}
.nf-notice{border-radius:6px;padding:7px 9px;margin:0 0 8px;font-size:12px;background:var(--dsw-alias-bg-subtle,rgba(120,140,180,.12))}
.nf-notice-error{background:rgba(200,60,60,.12);color:#b3261e}
.nf-notice-ok{background:rgba(40,140,90,.12)}
.nf-card{border:1px solid var(--dsw-alias-border-default,rgba(0,0,0,.1));border-radius:8px;padding:9px;margin:0 0 8px}
.nf-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.nf-input,.nf-textarea,.nf-select{width:100%;border:1px solid var(--dsw-alias-border-default,rgba(0,0,0,.16));background:var(--dsw-alias-bg-base,#fff);color:inherit;border-radius:6px;padding:5px 7px;font:inherit}
.nf-input{margin:4px 0 6px}
.nf-textarea{min-height:180px;resize:vertical;font-family:inherit;line-height:1.6}
.nf-muted{opacity:.68;font-size:12px}
.nf-h3{font-size:12px;font-weight:600;margin:0 0 6px}
.nf-works{display:flex;gap:10px;align-items:flex-start}
.nf-list{flex:0 0 34%;min-width:120px;display:flex;flex-direction:column;gap:5px}
.nf-item{text-align:left;border:1px solid var(--dsw-alias-border-default,rgba(0,0,0,.1));border-radius:7px;padding:6px 7px;background:transparent;color:inherit;cursor:pointer;font-size:12px}
.nf-item[aria-current="true"]{border-color:var(--dsw-alias-bg-accent,#3d5afe);background:var(--dsw-alias-bg-active,rgba(60,90,200,.08))}
.nf-detail{flex:1 1 auto;min-width:0}
.nf-versions{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.nf-version{display:flex;align-items:center;justify-content:space-between;gap:6px;border-top:1px solid var(--dsw-alias-border-default,rgba(0,0,0,.08));padding:5px 0;font-size:12px}
.nf-kv{display:grid;grid-template-columns:max-content 1fr;gap:4px 8px;font-size:12px;margin:0 0 8px}
.nf-kv dt{opacity:.68}
.nf-kv dd{margin:0;word-break:break-all}
.nf-pre{white-space:pre-wrap;word-break:break-word;font-size:12px;background:var(--dsw-alias-bg-subtle,rgba(120,140,180,.1));border-radius:6px;padding:7px;margin:4px 0 8px}
`

    function ForgeIcon({ size = 15 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': 'true', style: { flex: 'none' } },
        h('rect', { x: 3, y: 3, width: 58, height: 58, rx: 14, fill: '#33395a' }),
        h('path', { d: 'M17 40.5c7-1.8 12.5-6 16-12.5 2.2-4 3.6-8.3 4.4-13 3.2 6.7 3.8 12.8 1.8 18.2-2.2 6-6.6 10.3-13.2 13l-9 5.3z', fill: '#f4c06a' })
      )
    }

    return {
      inject: ['slots', 'locale', 'connection', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        const ID = PACKAGE
        const KIND = PACKAGE + ':workspace'
        const t = ctx.locale.bind(NS)

        const call = async (endpoint, payload) => {
          try {
            const result = await ctx.connection.rpc.call(CHANNEL, endpoint, payload || {})
            if (result && typeof result === 'object' && typeof result.ok === 'boolean') return result
            return { ok: false, error: { code: 'novel-forge/transport', message: 'Invalid RPC response', details: {} } }
          } catch (error) {
            return { ok: false, error: { code: 'novel-forge/transport', message: error && error.message ? error.message : String(error), details: {} } }
          }
        }

        function errorText(tt, result) {
          const err = result && result.error
          return tt('common.error') + ((err && err.message) || (err && err.code) || 'unknown')
        }

        function Title({ t: titleT }) {
          const tt = titleT || t
          return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 } },
            h(ForgeIcon, { size: 14 }),
            h('span', { style: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, tt('tab.title'))
          )
        }

        function ForgePanel({ t: propT }) {
          const tt = propT || t
          const tf = (key, vars = {}) => String(tt(key)).replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))
          const [section, setSection] = useState('continuation')
          const [works, setWorks] = useState([])
          const [current, setCurrent] = useState(null)
          const [draft, setDraft] = useState('')
          const [label, setLabel] = useState('')
          const [titleInput, setTitleInput] = useState('')
          const [busy, setBusy] = useState(false)
          const [notice, setNotice] = useState(null)
          const [loading, setLoading] = useState(true)
          const [settingsOpen, setSettingsOpen] = useState(false)
          const [status, setStatus] = useState(null)
          const [settings, setSettings] = useState(null)
          const [settingsDraft, setSettingsDraft] = useState({
            authorName: '', checkEveryChapters: 20, writingOptimization: true,
            budgetMaxCalls: 8, budgetMaxOutputTokens: 16000, budgetMaxRetries: 1,
            modelDefault: '', modelPlan: '', modelDraft: '', modelReview: '', modelFallback: '',
          })
          const [modelCatalog, setModelCatalog] = useState(null)
          const [ackUnknown, setAckUnknown] = useState(false)
          const [manualParagraph, setManualParagraph] = useState(null)
          const [manualText, setManualText] = useState('')
          const [manualBusy, setManualBusy] = useState(false)
          const [backups, setBackups] = useState([])
          const [s3Status, setS3Status] = useState(null)
          const [s3Checkpoint, setS3Checkpoint] = useState(null)
          const [s3Reason, setS3Reason] = useState('')
          const [singleView, setSingleView] = useState(null)
          const [singleBusy, setSingleBusy] = useState(false)
          const [singleCancelling, setSingleCancelling] = useState(false)
          const [singleParagraph, setSingleParagraph] = useState(null)
          const [singleFeedback, setSingleFeedback] = useState('')
          const [singleRevising, setSingleRevising] = useState(false)
          const [singleDeciding, setSingleDeciding] = useState(false)
          const [singleOldVersion, setSingleOldVersion] = useState(null)
          const [limitMode, setLimitMode] = useState('')
          const [maxCallsInput, setMaxCallsInput] = useState('12')
          const [maxOutputTokensInput, setMaxOutputTokensInput] = useState('8000')
          const [maxRetriesInput, setMaxRetriesInput] = useState('1')
          const [maxCostInput, setMaxCostInput] = useState('')
          const [singlePreview, setSinglePreview] = useState(null)
          const [previewBusy, setPreviewBusy] = useState(false)
          const [confirmBusy, setConfirmBusy] = useState(false)

          const showError = result => setNotice({ kind: 'error', text: errorText(tt, result) })
          const showOk = text => setNotice({ kind: 'ok', text })

          const loadWorks = async () => {
            const result = await call('works.list', {})
            if (!result.ok) { showError(result); return }
            setWorks(Array.isArray(result.value) ? result.value : [])
          }
          const loadBackups = async () => {
            const result = await call('backups.list', {})
            if (result.ok) setBackups(Array.isArray(result.value) ? result.value : [])
          }
          const loadModels = async () => {
            const result = await call('models.list', {})
            if (result.ok) setModelCatalog(result.value)
            else setModelCatalog({ enumerable: false, providers: [], models: [], errors: [{ error: errorText(tt, result) }] })
          }
          const loadStatusAndSettings = async () => {
            const [statusRes, settingsRes, backupsRes] = await Promise.all([
              call('status', {}), call('settings.get', {}), call('backups.list', {}),
            ])
            if (statusRes.ok) setStatus(statusRes.value)
            if (settingsRes.ok) {
              setSettings(settingsRes.value)
              setSettingsDraft({
                authorName: settingsRes.value.authorName || '',
                checkEveryChapters: settingsRes.value.checkEveryChapters || 20,
                writingOptimization: settingsRes.value.writingOptimization !== false,
                budgetMaxCalls: settingsRes.value.budgetMaxCalls ?? 8,
                budgetMaxOutputTokens: settingsRes.value.budgetMaxOutputTokens ?? 16000,
                budgetMaxRetries: settingsRes.value.budgetMaxRetries ?? 1,
                modelDefault: settingsRes.value.modelDefault || '',
                modelPlan: settingsRes.value.modelPlan || '',
                modelDraft: settingsRes.value.modelDraft || '',
                modelReview: settingsRes.value.modelReview || '',
                modelFallback: settingsRes.value.modelFallback || '',
              })
              setMaxCallsInput(String(settingsRes.value.budgetMaxCalls ?? 8))
              setMaxOutputTokensInput(String(settingsRes.value.budgetMaxOutputTokens ?? 16000))
              setMaxRetriesInput(String(settingsRes.value.budgetMaxRetries ?? 1))
            }
            if (backupsRes.ok) setBackups(Array.isArray(backupsRes.value) ? backupsRes.value : [])
          }

          useEffect(() => {
            let cancelled = false
            ;(async () => {
              setLoading(true)
              const [worksRes, statusRes, settingsRes, backupsRes] = await Promise.all([
                call('works.list', {}), call('status', {}), call('settings.get', {}), call('backups.list', {}),
              ])
              if (cancelled) return
              if (worksRes.ok) setWorks(Array.isArray(worksRes.value) ? worksRes.value : [])
              if (statusRes.ok) setStatus(statusRes.value)
              if (settingsRes.ok) {
                setSettings(settingsRes.value)
                setSettingsDraft({
                  authorName: settingsRes.value.authorName || '',
                  checkEveryChapters: settingsRes.value.checkEveryChapters || 20,
                  writingOptimization: settingsRes.value.writingOptimization !== false,
                  budgetMaxCalls: settingsRes.value.budgetMaxCalls ?? 8,
                  budgetMaxOutputTokens: settingsRes.value.budgetMaxOutputTokens ?? 16000,
                  budgetMaxRetries: settingsRes.value.budgetMaxRetries ?? 1,
                  modelDefault: settingsRes.value.modelDefault || '',
                  modelPlan: settingsRes.value.modelPlan || '',
                  modelDraft: settingsRes.value.modelDraft || '',
                  modelReview: settingsRes.value.modelReview || '',
                  modelFallback: settingsRes.value.modelFallback || '',
                })
                setMaxCallsInput(String(settingsRes.value.budgetMaxCalls ?? 8))
                setMaxOutputTokensInput(String(settingsRes.value.budgetMaxOutputTokens ?? 16000))
                setMaxRetriesInput(String(settingsRes.value.budgetMaxRetries ?? 1))
              }
              if (backupsRes.ok) setBackups(Array.isArray(backupsRes.value) ? backupsRes.value : [])
              setLoading(false)
            })()
            return () => { cancelled = true }
          }, [])

          const loadContinuation = async () => {
            const result = await call('continuation.status', { workId: B_WORK_ID })
            if (!result.ok) {
              setS3Status(null)
              setS3Checkpoint(null)
              return
            }
            setS3Status(result.value)
            if (result.value?.state?.status === 'waiting_author') {
              const checkpoint = await call('continuation.checkpoint', { workId: B_WORK_ID })
              setS3Checkpoint(checkpoint.ok ? checkpoint.value : null)
            } else {
              setS3Checkpoint(null)
            }
          }

          const loadSingle = async () => {
            const result = await call('continuation.candidate', { workId: B_WORK_ID })
            setSingleView(result.ok ? (result.value ?? null) : null)
            setSingleOldVersion(null)
          }

          useEffect(() => {
            if (section === 'continuation') { loadContinuation(); loadSingle() }
          }, [section])

          useEffect(() => {
            if (section !== 'continuation' || !s3Status?.runningInProcess) return undefined
            const timer = setInterval(() => { loadContinuation(); loadSingle() }, 2000)
            timer?.unref?.()
            return () => clearInterval(timer)
          }, [section, s3Status?.runningInProcess])

          const requestSinglePreview = async () => {
            if (previewBusy || confirmBusy || busy) return
            if (singleView?.status?.runningInProcess || s3Status?.runningInProcess) return
            setPreviewBusy(true)
            const payload = {
              workId: B_WORK_ID, mode: 'light',
              maxCalls: Number(maxCallsInput),
              maxOutputTokens: Number(maxOutputTokensInput),
              maxRetries: Number(maxRetriesInput),
              acknowledgeUnknownUsage: ackUnknown === true,
            }
            const result = await call('continuation.singlePreview', payload)
            setPreviewBusy(false)
            if (!result.ok) {
              setSinglePreview(null)
              showError(result)
              await loadSingle()
              return
            }
            setSinglePreview(result.value)
            showOk(tt('single.previewReady'))
          }

          const confirmSingleChapter = async () => {
            const preview = singlePreview
            if (!preview || confirmBusy || previewBusy || busy) return
            if (singleView?.status?.runningInProcess || s3Status?.runningInProcess) return
            setConfirmBusy(true)
            const result = await call('continuation.singleConfirm', {
              workId: B_WORK_ID, previewId: preview.previewId,
            })
            setConfirmBusy(false)
            if (!result.ok) {
              showError(result)
              await Promise.all([loadContinuation(), loadSingle()])
              return
            }
            setSinglePreview(null)
            await Promise.all([loadContinuation(), loadSingle()])
            if (result.value?.started || result.value?.alreadyRunning) showOk(tt('continuation.engineRunning'))
          }

          const startRangeRun = async () => {
            if (singleBusy || singleCancelling) return
            if (singleView?.status?.runningInProcess || s3Status?.runningInProcess) return
            setBusy(true)
            setSingleBusy(true)
            // The host supplies the explicit range authorization; this panel
            // never builds caps or authorization on its own.
            const result = await call('continuation.startRange', { workId: B_WORK_ID })
            setBusy(false)
            if (!result.ok) {
              setSingleBusy(false)
              showError(result)
              await Promise.all([loadContinuation(), loadSingle()])
              return
            }
            await Promise.all([loadContinuation(), loadSingle()])
            setSingleBusy(false)
            if (result.value?.started || result.value?.alreadyRunning) showOk(tt('continuation.engineRunning'))
          }

          const cancelSingleChapter = async () => {
            if (singleBusy || singleCancelling) return
            setBusy(true)
            setSingleCancelling(true)
            const result = await call('continuation.pause', { workId: B_WORK_ID })
            setBusy(false)
            if (!result.ok) { setSingleCancelling(false); showError(result); return }
            await Promise.all([loadContinuation(), loadSingle()])
            setSingleCancelling(false)
            showOk(tt('continuation.enginePaused'))
          }

          const refreshSingle = async () => {
            await Promise.all([loadContinuation(), loadSingle()])
          }

          const loadSingleVersion = async file => {
            setBusy(true)
            const result = await call('continuation.trialVersion', { workId: B_WORK_ID, file })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setSingleOldVersion(result.value)
          }

          const saveManualEdit = async () => {
            const recoverable = singleView?.recoverableOutput
            if (!recoverable || !recoverable.textSha256 || manualParagraph === null || manualBusy) return
            const paragraph = (recoverable.paragraphs ?? []).find(item => item.index === manualParagraph)
            if (!paragraph) return
            setManualBusy(true)
            const result = await call('continuation.manualEdit', {
              workId: B_WORK_ID,
              expectedSha256: recoverable.textSha256,
              paragraphIndex: manualParagraph,
              text: manualText,
            })
            setManualBusy(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            setManualParagraph(null)
            setManualText('')
            await refreshSingle()
            showOk(tt('single.manualEditSaved'))
          }

          const selectedSingleParagraph = () => {
            const candidate = singleView?.candidate
            if (!candidate?.paragraphs?.length) return null
            return candidate.paragraphs.find(item => item.index === singleParagraph) ?? candidate.paragraphs[0]
          }

          const proposeSingleRevision = async () => {
            const candidate = singleView?.candidate
            const paragraph = selectedSingleParagraph()
            if (!candidate || !paragraph || singleRevising || singleDeciding) return
            if (singleFeedback.trim() === '') {
              setNotice({ kind: 'error', text: tt('single.feedback') })
              return
            }
            setBusy(true)
            setSingleRevising(true)
            const result = await call('continuation.trialRevision', {
              workId: B_WORK_ID, expectedSha256: candidate.sha256,
              paragraphIndex: paragraph.index, feedback: singleFeedback.trim(),
            })
            setBusy(false)
            setSingleRevising(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            setSingleFeedback('')
            await refreshSingle()
            showOk(tt('single.pendingRevision'))
          }

          const decideSingleRevision = async decision => {
            const candidate = singleView?.candidate
            const revision = candidate?.pendingRevision
            if (!candidate || !revision || singleDeciding || singleRevising) return
            setBusy(true)
            setSingleDeciding(true)
            const result = await call('continuation.trialRevisionDecide', {
              workId: B_WORK_ID, revisionId: revision.id, decision,
              expectedSha256: candidate.sha256,
            })
            setBusy(false)
            setSingleDeciding(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            await refreshSingle()
            showOk(tt(decision === 'accept' ? 'single.acceptRevision' : 'single.rejectRevision'))
          }

          const toggleSingleParagraphLock = async () => {
            const candidate = singleView?.candidate
            const paragraph = selectedSingleParagraph()
            if (!candidate || !paragraph || singleDeciding || singleRevising) return
            setBusy(true)
            setSingleDeciding(true)
            const result = await call('continuation.trialLock', {
              workId: B_WORK_ID, expectedSha256: candidate.sha256,
              paragraphIndex: paragraph.index, locked: !paragraph.locked,
            })
            setBusy(false)
            setSingleDeciding(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            await refreshSingle()
            showOk(tt(paragraph.locked ? 'single.unlock' : 'single.lock'))
          }

          const decideSingleChapter = async decision => {
            const candidate = singleView?.candidate
            if (!candidate || singleDeciding) return
            if (decision === 'reject' && singleFeedback.trim() === '') {
              setNotice({ kind: 'error', text: tt('single.rejectReasonPlaceholder') })
              return
            }
            setBusy(true)
            setSingleDeciding(true)
            const result = await call('continuation.trialDecide', {
              workId: B_WORK_ID, decision,
              reason: decision === 'reject' ? singleFeedback.trim() : '',
            })
            setBusy(false)
            setSingleDeciding(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            if (decision === 'reject') setSingleFeedback('')
            await refreshSingle()
            showOk(tt(decision === 'continue' ? 'single.approvedPaused' : 'single.pause.s40_trial_rejected'))
          }

          const decideSingleMemory = async decision => {
            const proposal = singleView?.memory ?? singleView?.candidate?.memory
            if (!proposal || singleDeciding) return
            setBusy(true)
            setSingleDeciding(true)
            const result = await call('continuation.memoryDecide', {
              workId: B_WORK_ID, proposalId: proposal.id, decision,
            })
            setBusy(false)
            setSingleDeciding(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            await refreshSingle()
            showOk(tt(decision === 'apply' ? 'single.memoryApplied' : 'single.memorySkipped'))
          }

          const revokeSingleMemory = async () => {
            const proposal = singleView?.memory ?? singleView?.candidate?.memory
            if (!proposal || singleDeciding) return
            setBusy(true)
            setSingleDeciding(true)
            const result = await call('continuation.memoryRevoke', {
              workId: B_WORK_ID, proposalId: proposal.id, reason: 'author-revoked-from-panel',
            })
            setBusy(false)
            setSingleDeciding(false)
            if (!result.ok) { showError(result); await refreshSingle(); return }
            await refreshSingle()
            showOk(tt('single.memoryRevoked'))
          }

          const decideContinuation = async decision => {
            if (decision === 'reject' && s3Reason.trim() === '') {
              setNotice({ kind: 'error', text: tt('continuation.rejectReason') })
              return
            }
            setBusy(true)
            const result = await call('continuation.decide', {
              workId: B_WORK_ID, decision, reason: decision === 'reject' ? s3Reason.trim() : '',
            })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setS3Reason('')
            await loadContinuation()
            showOk(decision === 'continue' ? tt('continuation.continue') : tt('continuation.reject'))
          }

          const openWork = async id => {
            setBusy(true)
            const result = await call('works.open', { id })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setCurrent(result.value)
            setDraft(result.value.content || '')
            setLabel('')
            setSection('works')
            setSettingsOpen(false)
            setNotice(null)
          }

          const createWork = async type => {
            setBusy(true)
            const result = await call('works.create', { title: titleInput, type, content: '' })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setTitleInput('')
            await loadWorks()
            await openWork(result.value.id)
            showOk(tt('nav.works') + ' · ' + result.value.title)
          }

          const saveCurrent = async () => {
            if (!current) return
            setBusy(true)
            const result = await call('works.save', { id: current.work.id, content: draft, label })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setCurrent({ work: result.value.work, content: result.value.content, version: result.value.version })
            setDraft(result.value.content)
            setLabel('')
            await loadWorks()
            showOk(tt('works.current') + ' v' + result.value.version)
          }

          const rollbackTo = async version => {
            if (!current) return
            setBusy(true)
            const result = await call('works.rollback', { id: current.work.id, version })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setCurrent({ work: result.value.work, content: result.value.content, version: result.value.version })
            setDraft(result.value.content)
            setLabel('')
            await loadWorks()
            showOk(tt('works.current') + ' v' + result.value.version + ' (' + tt('works.restoredFrom') + ' v' + version + ')')
          }

          const verifyCurrent = async () => {
            if (!current) return
            setBusy(true)
            const result = await call('works.verify', { id: current.work.id })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            if (result.value.ok) showOk(tt('works.verified') + ' (' + result.value.checked + '/' + result.value.expected + ')')
            else setNotice({ kind: 'error', text: JSON.stringify(result.value.issues) })
          }

          const saveSettings = async () => {
            setBusy(true)
            const result = await call('settings.update', { patch: {
              authorName: settingsDraft.authorName,
              checkEveryChapters: Number(settingsDraft.checkEveryChapters),
              writingOptimization: settingsDraft.writingOptimization !== false,
              budgetMaxCalls: Number(settingsDraft.budgetMaxCalls),
              budgetMaxOutputTokens: Number(settingsDraft.budgetMaxOutputTokens),
              budgetMaxRetries: Number(settingsDraft.budgetMaxRetries),
              modelDefault: settingsDraft.modelDefault || '',
              modelPlan: settingsDraft.modelPlan || '',
              modelDraft: settingsDraft.modelDraft || '',
              modelReview: settingsDraft.modelReview || '',
              modelFallback: settingsDraft.modelFallback || '',
            } })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            setSettings(result.value)
            setMaxCallsInput(String(result.value.budgetMaxCalls ?? 8))
            setMaxOutputTokensInput(String(result.value.budgetMaxOutputTokens ?? 16000))
            setMaxRetriesInput(String(result.value.budgetMaxRetries ?? 1))
            showOk(tt('settings.saved'))
          }

          const createBackup = async () => {
            setBusy(true)
            const result = await call('backups.create', {})
            setBusy(false)
            if (!result.ok) { showError(result); return }
            await loadBackups()
            showOk(tt('settings.backupCreated'))
          }

          const backupAction = async (endpoint, id, kind) => {
            setBusy(true)
            const result = await call(endpoint, { id })
            setBusy(false)
            if (!result.ok) { showError(result); return }
            showOk(kind + ': ' + JSON.stringify(result.value))
            if (endpoint === 'backups.restore') {
              await loadWorks()
              setCurrent(null)
              setDraft('')
            }
          }

          const typeLabel = type => type === 'private_continuation_no_publish' ? tt('works.type.private') : tt('works.type.original')
          const noticeEl = notice ? h('div', { className: 'nf-notice' + (notice.kind === 'error' ? ' nf-notice-error' : notice.kind === 'ok' ? ' nf-notice-ok' : '') }, notice.text) : null

          const topBar = h('div', { className: 'nf-top' },
            h('nav', { className: 'nf-tabs', role: 'tablist', 'aria-label': tt('nav.aria') },
              ['continuation', 'original', 'works'].map(key => h('button', {
                key, type: 'button', role: 'tab', className: 'nf-tab', 'aria-selected': section === key && !settingsOpen,
                onClick: () => { setSection(key); setSettingsOpen(false); setNotice(null) },
              }, tt('nav.' + key)))
            ),
            h('div', { className: 'nf-actions' },
              h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: () => { loadWorks(); setNotice(null) } }, tt('header.refresh')),
              h('button', { type: 'button', className: 'nf-btn', 'aria-expanded': settingsOpen, 'data-nf': 'settings-open', onClick: () => { setSettingsOpen(v => !v); if (!settingsOpen) { loadStatusAndSettings(); loadModels() } } }, tt('header.settings'))
            )
          )

          let body = null
          if (loading) {
            body = h('p', { className: 'nf-muted' }, tt('common.loading'))
          } else if (settingsOpen) {
            const quota = status && status.quota ? status.quota : null
            const method = status && status.method ? status.method : null
            const catalogModels = Array.isArray(modelCatalog?.models) ? modelCatalog.models : []
            const modelSelect = (key, label) => {
              const value = settingsDraft[key] || ''
              const known = catalogModels.some(item => `${item.provider}/${item.id}` === value)
              return h('div', { key },
                h('label', { className: 'nf-muted' }, label),
                h('select', {
                  className: 'nf-input', 'data-nf': key, value,
                  disabled: modelCatalog?.enumerable === false,
                  onChange: e => setSettingsDraft(prev => ({ ...prev, [key]: e.target.value })),
                },
                  h('option', { value: '' }, tt('settings.modelFollow')),
                  ...catalogModels.map(item => {
                    const ref = `${item.provider}/${item.id}`
                    return h('option', { key: ref, value: ref }, `${ref} · ${item.name || ''}`)
                  }),
                  value && !known ? h('option', { value }, `${value} · ${tt('single.route.default')}`) : null
                )
              )
            }
            body = h('div', null,
              h('div', { className: 'nf-row', style: { justifyContent: 'space-between', marginBottom: '8px' } },
                h('strong', null, tt('settings.title')),
                h('button', { type: 'button', className: 'nf-btn', onClick: () => setSettingsOpen(false) }, tt('settings.back'))
              ),
              noticeEl,
              h('div', { className: 'nf-card' },
                h('div', { className: 'nf-h3' }, tt('settings.dataRoot')),
                h('div', { className: 'nf-pre' }, status ? status.dataRoot : '—'),
                h('label', { className: 'nf-muted' }, tt('settings.authorName')),
                h('input', { className: 'nf-input', value: settingsDraft.authorName, onChange: e => setSettingsDraft({ ...settingsDraft, authorName: e.target.value }) }),
                h('label', { className: 'nf-muted' }, tt('settings.checkEvery')),
                h('input', { className: 'nf-input', type: 'number', min: 1, max: 100, value: settingsDraft.checkEveryChapters, onChange: e => setSettingsDraft({ ...settingsDraft, checkEveryChapters: e.target.value }) }),
                h('label', { className: 'nf-row', style: { marginTop: '6px' } },
                  h('input', {
                    type: 'checkbox', 'data-nf': 'writing-optimization',
                    checked: settingsDraft.writingOptimization !== false,
                    onChange: e => setSettingsDraft({ ...settingsDraft, writingOptimization: e.target.checked }),
                  }),
                  h('span', null, tt('settings.writingOptimization'))
                ),
                h('div', { className: 'nf-muted' }, tt('settings.writingOptimizationHint')),
                h('div', { className: 'nf-h3' }, tt('settings.budgetTitle')),
                h('label', { className: 'nf-muted' }, tt('settings.budgetMaxCalls')),
                h('input', { className: 'nf-input', type: 'number', min: 1, max: 100, 'data-nf': 'settings-budget-max-calls',
                  value: settingsDraft.budgetMaxCalls, onChange: e => setSettingsDraft({ ...settingsDraft, budgetMaxCalls: e.target.value }) }),
                h('label', { className: 'nf-muted' }, tt('settings.budgetMaxOutputTokens')),
                h('input', { className: 'nf-input', type: 'number', min: 1, max: 64000, 'data-nf': 'settings-budget-max-output-tokens',
                  value: settingsDraft.budgetMaxOutputTokens, onChange: e => setSettingsDraft({ ...settingsDraft, budgetMaxOutputTokens: e.target.value }) }),
                h('label', { className: 'nf-muted' }, tt('settings.budgetMaxRetries')),
                h('input', { className: 'nf-input', type: 'number', min: 0, max: 5, 'data-nf': 'settings-budget-max-retries',
                  value: settingsDraft.budgetMaxRetries, onChange: e => setSettingsDraft({ ...settingsDraft, budgetMaxRetries: e.target.value }) }),
                h('div', { className: 'nf-muted' }, tt('settings.budgetHint')),
                h('div', { className: 'nf-h3' }, tt('settings.modelTitle')),
                modelCatalog?.enumerable === false
                  ? h('div', { className: 'nf-muted', 'data-nf': 'model-not-enumerable' }, tt('settings.modelNotEnumerable'))
                  : h('div', { className: 'nf-muted', 'data-nf': 'model-catalog-count' }, tf('settings.modelCatalog', { n: catalogModels.length })),
                modelSelect('modelDefault', tt('settings.modelDefault')),
                modelSelect('modelPlan', tt('settings.modelPlan')),
                modelSelect('modelDraft', tt('settings.modelDraft')),
                modelSelect('modelReview', tt('settings.modelReview')),
                modelSelect('modelFallback', tt('settings.modelFallback')),
                h('div', { className: 'nf-muted' }, tt('settings.modelHint')),
                h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: loadModels }, tt('settings.modelRefresh')),
                h('div', { className: 'nf-row' },
                  h('button', { type: 'button', className: 'nf-btn nf-btn-primary', disabled: busy, onClick: saveSettings }, tt('settings.save')),
                  settings ? h('span', { className: 'nf-muted' }, 'autoPublish=' + String(settings.autoPublish) + ' · ' + settings.quotaPausePolicy) : null
                )
              ),
              h('div', { className: 'nf-card' },
                h('div', { className: 'nf-h3' }, tt('settings.methodTitle')),
                h('div', { className: 'nf-pre' }, method ? JSON.stringify(method, null, 2) : '—')
              ),
              h('div', { className: 'nf-card' },
                h('div', { className: 'nf-h3' }, tt('settings.quotaTitle')),
                quota ? h('dl', { className: 'nf-kv' },
                  h('dt', null, 'DSH'), h('dd', null, quota.verifiedDshVersion),
                  h('dt', null, 'model'), h('dd', null, quota.modelEntry),
                  h('dt', null, 'balance'), h('dd', null, quota.balanceApi),
                  h('dt', null, 'usage'), h('dd', null, quota.perCallUsage),
                  h('dt', null, 'limits'), h('dd', null, quota.exactRemaining),
                  h('dt', null, 'strategy'), h('dd', null, quota.strategy)
                ) : h('div', { className: 'nf-muted' }, '—')
              ),
              h('div', { className: 'nf-card' },
                h('div', { className: 'nf-h3' }, tt('settings.backupTitle')),
                h('div', { className: 'nf-row', style: { marginBottom: '6px' } },
                  h('button', { type: 'button', className: 'nf-btn nf-btn-primary', disabled: busy, onClick: createBackup }, tt('settings.backupCreate'))
                ),
                backups.length === 0 ? h('div', { className: 'nf-muted' }, tt('settings.backupNone')) : h('ul', { className: 'nf-versions' },
                  backups.map(b => h('li', { key: b.id, className: 'nf-version' },
                    h('span', null, b.corrupt ? (tt('works.corrupt') + ' ' + b.id) : (b.id + ' · ' + b.kind + ' · ' + (b.fileCount || 0) + ' files')),
                    b.corrupt ? null : h('span', { className: 'nf-row' },
                      h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: () => backupAction('backups.verify', b.id, 'verify') }, tt('settings.backupVerify')),
                      h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: () => backupAction('backups.preview', b.id, 'preview') }, tt('settings.backupPreview')),
                      h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: () => { if (typeof window !== 'undefined' && window.confirm && window.confirm('Restore ' + b.id + '?')) backupAction('backups.restore', b.id, 'restore') } }, tt('settings.backupRestore'))
                    )
                  ))
                )
              )
            )
          } else if (section === 'continuation' || section === 'original') {
            const isPrivate = section === 'continuation'
            const s3State = s3Status?.state || null
            const pendingCheckpoint = s3Checkpoint?.pending ? s3Checkpoint : null
            const waiting = s3State?.status === 'waiting_author'
            const running = Boolean(s3Status?.runningInProcess)
            const checkpointPanel = pendingCheckpoint ? h('div', null,
              h('div', { className: 'nf-h3' }, tt('continuation.checkpointTitle') + ' · ' + pendingCheckpoint.submissionId),
              h('div', { className: 'nf-muted' }, 'v' + pendingCheckpoint.workVersion + ' · ' + pendingCheckpoint.issueCount + ' issues'),
              h('div', { className: 'nf-h3', style: { marginTop: '8px' } }, tt('continuation.issueList')),
              pendingCheckpoint.issues.length === 0
                ? h('div', { className: 'nf-muted' }, tt('continuation.noIssues'))
                : h('ul', { className: 'nf-versions' }, pendingCheckpoint.issues.slice(0, 30).map((item, index) => h('li', { key: index, className: 'nf-version' },
                  h('span', null, '第' + item.chapterNumber + '章 · ' + item.kind + '：' + item.issue),
                  item.quote ? h('span', { className: 'nf-muted' }, '“' + item.quote + '”') : null
                ))),
              h('div', { className: 'nf-h3', style: { marginTop: '8px' } }, tt('continuation.live')),
              pendingCheckpoint.chapters.map(item => h('details', { key: item.chapterId, className: 'nf-card', open: pendingCheckpoint.chapters.length <= 2 },
                h('summary', null, '第' + item.number + '章 ' + item.title + ' · ' + item.charCount + ' 字'),
                h('div', { className: 'nf-pre', style: { whiteSpace: 'pre-wrap' } }, item.content)
              )),
              h('div', { className: 'nf-h3', style: { marginTop: '8px' } }, tt('continuation.engineWaiting')),
              h('input', {
                className: 'nf-input', value: s3Reason, placeholder: tt('continuation.rejectReason'),
                onChange: e => setS3Reason(e.target.value),
              }),
              h('div', { className: 'nf-row' },
                h('button', { type: 'button', className: 'nf-btn nf-btn-primary', disabled: busy, onClick: () => decideContinuation('continue') }, tt('continuation.continue')),
                h('button', { type: 'button', className: 'nf-btn', disabled: busy || s3Reason.trim() === '', onClick: () => decideContinuation('reject') }, tt('continuation.reject'))
              )
            ) : null
            const single = singleView
            const singleCandidate = single?.candidate ?? null
            const singleStatus = single?.status ?? null
            const singleRunning = Boolean(singleStatus?.runningInProcess || running)
            const singlePauseKey = singleStatus?.pauseReason ? ('single.pause.' + singleStatus.pauseReason) : null
            const singlePauseLabel = singleRunning ? tt('single.pause.running')
              : singlePauseKey && tt(singlePauseKey) !== singlePauseKey ? tt(singlePauseKey)
                : (singleStatus?.pauseReason || (singleStatus?.status === 'idle' || singleStatus?.status === 'not_started' ? tt('single.pause.idle') : (singleStatus?.status || '—')))
            const singlePauseText = [singlePauseLabel, singleStatus?.status || null, singleStatus?.pauseReason || null].filter(Boolean).join(' · ')
            const continuous = s3Status?.continuous ?? null
            const continuousStateKey = continuous?.status ? ('single.continuous.state.' + continuous.status) : null
            const continuousStateLabel = continuousStateKey && tt(continuousStateKey) !== continuousStateKey
              ? tt(continuousStateKey) : (continuous?.status || '—')
            const continuousStopKey = continuous?.stopReason ? ('single.continuous.stop.' + continuous.stopReason) : null
            const continuousStopLabel = continuousStopKey && tt(continuousStopKey) !== continuousStopKey
              ? tt(continuousStopKey) : (continuous?.stopReason || '—')
            const continuousNote = continuous?.checkpoint?.note ?? ''
            const continuousRangeText = continuous
              ? ('第' + continuous.range.startChapter + '–' + continuous.range.endChapter + '章')
              : ''
            const continuousCompletedText = continuous?.completedChapters?.length
              ? '第' + continuous.completedChapters.join('、') + '章' : tt('single.continuousNone')
            const continuousRemainingText = continuous?.remainingChapters?.length
              ? '第' + continuous.remainingChapters.join('、') + '章' : tt('single.continuousNone')
            const sourceParts = []
            if (single?.source?.sourceLastChapterNumber != null) sourceParts.push('原作至第' + single.source.sourceLastChapterNumber + '章')
            if (single?.source?.activeChapterNumbers?.length) sourceParts.push('已完成续写第' + single.source.activeChapterNumbers.join('、') + '章')
            else sourceParts.push(tt('single.sourceNone'))
            if (single?.source?.recentSituation) sourceParts.push('前情：' + single.source.recentSituation)
            const nextChapter = single?.next ?? null
            const singleGoalText = nextChapter ? (nextChapter.goal || tt('single.notPlanned')) : '—'
            const singleParagraphs = singleCandidate?.paragraphs ?? []
            const selectedParagraph = singleParagraphs.find(item => item.index === singleParagraph) ?? singleParagraphs[0] ?? null
            const pendingRevision = singleCandidate?.pendingRevision ?? null
            const singleEditable = Boolean(singleCandidate && singleStatus?.gate === 'handoff-approved' && !singleStatus?.firstChapterApproved)
            const singleMemory = singleView?.memory ?? null
            const memoryLine = item => [item.subject, item.predicate, item.object].filter(Boolean).join(' ') + (item.quote ? '（“' + item.quote + '”）' : '')
            const memoryAdds = singleMemory?.threadChanges?.add ?? []
            const memoryRemoves = singleMemory?.threadChanges?.remove ?? []
            const startOptions = single?.startOptions ?? null
            const strictOpt = startOptions?.strict ?? { available: false, missing: ['—'] }
            const lightOpt = startOptions?.light ?? null
            const previewStale = Boolean(singlePreview && (
              singlePreview.stateVersion !== singleStatus?.stateVersion ||
              singlePreview.chapter?.number !== nextChapter?.chapterNumber ||
              singlePreview.work?.currentVersion !== single?.work?.currentVersion
            ))
            const recoverableOutput = single?.recoverableOutput ?? null
            const lastTask = single?.lastTask ?? null
            const budgetOpt = startOptions?.budget ?? null
            const unknownUsage = Boolean(singleStatus?.pauseReason === 'unknown_usage' ||
              singleStatus?.pauseReason === 'interrupted_unknown_usage' ||
              (singlePreview?.blockers ?? []).some(item => item.code === 'task-unknown-usage'))
            const modeCard = !isPrivate ? null : h('div', { 'data-nf': 'limit-mode', className: 'nf-card', style: { marginTop: '8px' } },
              h('div', { className: 'nf-h3' }, tt('single.budgetTitle')),
              h('div', { className: 'nf-notice' }, lightOpt?.disclaimer || tt('single.mode.lightDisclaimer')),
              h('div', { className: 'nf-muted' }, tt('single.mode.lightCounts')),
              h('label', { className: 'nf-muted' }, tt('single.maxCalls')),
              h('input', {
                className: 'nf-input', type: 'number', 'data-nf': 'light-max-calls',
                min: lightOpt?.maxCallsRange?.[0] ?? 1, max: lightOpt?.maxCallsRange?.[1] ?? 100,
                value: maxCallsInput, disabled: busy || previewBusy || confirmBusy,
                onChange: e => { setMaxCallsInput(e.target.value); setSinglePreview(null) },
              }),
              h('label', { className: 'nf-muted' }, tt('single.maxOutputTokens')),
              h('input', {
                className: 'nf-input', type: 'number', 'data-nf': 'light-max-output-tokens',
                min: lightOpt?.maxOutputTokensRange?.[0] ?? 1, max: lightOpt?.maxOutputTokensRange?.[1] ?? 64000,
                value: maxOutputTokensInput, disabled: busy || previewBusy || confirmBusy,
                onChange: e => { setMaxOutputTokensInput(e.target.value); setSinglePreview(null) },
              }),
              h('label', { className: 'nf-muted' }, tt('single.maxRetries')),
              h('input', {
                className: 'nf-input', type: 'number', 'data-nf': 'budget-max-retries',
                min: lightOpt?.maxRetriesRange?.[0] ?? 0, max: lightOpt?.maxRetriesRange?.[1] ?? 5,
                value: maxRetriesInput, disabled: busy || previewBusy || confirmBusy,
                onChange: e => { setMaxRetriesInput(e.target.value); setSinglePreview(null) },
              }),
              h('div', { className: 'nf-muted' }, tt('single.maxRetriesHint')),
              budgetOpt ? h('div', { className: 'nf-muted', 'data-nf': 'budget-effective' },
                `实际默认值：${budgetOpt.maxCalls} 次 · ${budgetOpt.maxOutputTokens} Token · 重试 ${budgetOpt.maxRetries}`) : null,
              unknownUsage ? h('label', { className: 'nf-row', style: { marginTop: '6px' } },
                h('input', {
                  type: 'checkbox', 'data-nf': 'ack-unknown-usage',
                  checked: ackUnknown,
                  onChange: e => { setAckUnknown(e.target.checked); setSinglePreview(null) },
                }),
                h('span', null, tt('single.unknownAck'))
              ) : null,
              unknownUsage ? h('div', { className: 'nf-muted' }, tt('single.unknownHint')) : null
            )
            const preview = singlePreview
            const previewCard = !isPrivate || !preview ? null : h('div', { 'data-nf': 'single-preview', className: 'nf-card', style: { marginTop: '8px' } },
              h('div', { className: 'nf-h3' }, tt('single.previewTitle')),
              h('dl', { className: 'nf-kv' },
                h('dt', null, tt('single.previewRange')), h('dd', null, preview.resume
                  ? tf('single.previewResumeValue', { N: preview.chapter?.number ?? '—' })
                  : tf('single.previewRangeValue', { N: preview.chapter?.number ?? '—' })),
                h('dt', null, tt('single.previewMode')), h('dd', null, preview.mode === 'light' ? tt('single.mode.light') : tt('single.mode.amount')),
                h('dt', null, tt('single.previewModel')), h('dd', null, preview.model.provider + '/' + preview.model.model),
                h('dt', null, tt('single.previewRoutes')), h('dd', { 'data-nf': 'preview-routes' },
                  (preview.routes
                    ? ['default', 'plan', 'draft', 'review', 'fallback'].map(key =>
                        preview.routes[key]
                          ? tt('single.route.' + key) + ' ' + preview.routes[key].provider + '/' + preview.routes[key].model
                          : null).filter(Boolean).join(' · ')
                    : tt('single.route.follow'))),
                h('dt', null, tt('single.previewVersion')), h('dd', null, 'v' + (preview.work?.currentVersion ?? '—')),
                h('dt', null, tt('single.previewDirection')), h('dd', null, String(preview.directionSha256 || '').slice(0, 16) + '…'),
                h('dt', null, tt('single.previewWritingOptimization')), h('dd', null,
                  preview.writingOptimization === false ? tt('single.writingOptimizationOff') : tt('single.writingOptimizationOn')),
                h('dt', null, tt('single.previewTask')), h('dd', null, preview.taskId),
                h('dt', null, tt('single.previewExpires')), h('dd', null, preview.expiresAt),
                h('dt', null, tt('single.previewDeadline')), h('dd', null, preview.deadline)
              ),
              preview.mode === 'light'
                ? h('div', null,
                  h('div', { className: 'nf-notice' }, tt('single.mode.lightDisclaimer')),
                  h('div', null, tf('single.previewLightLimits', { calls: preview.limits.maxCalls, tokens: preview.limits.maxOutputTokens }) +
                    ' · ' + tt('single.maxRetries') + ' ' + (preview.limits.maxRetries ?? 0)),
                  h('div', { className: 'nf-muted' }, tt('single.previewEffective') + '：' +
                    (preview.limits.effective ?? []).map(item => tt('single.previewStep.' + item.key) + ' ' + item.effectiveMaxTokens).join(' / ')))
                : h('div', null, tf('single.previewStrictLimits', { calls: preview.limits.maxCalls, cost: preview.limits.maxCost })),
              preview.ready === false
                ? h('div', { className: 'nf-notice nf-notice-error' }, tt('single.previewBlocked') + (preview.blockers ?? []).map(item => item.message).join('；'))
                : null,
              previewStale
                ? h('div', { className: 'nf-notice nf-notice-error' }, tt('single.previewStale'))
                : null,
              h('div', { className: 'nf-row' },
                h('button', {
                  type: 'button', className: 'nf-btn nf-btn-primary', 'data-nf': 'single-confirm',
                  disabled: busy || confirmBusy || previewBusy || singleRunning || !preview.ready || previewStale,
                  onClick: confirmSingleChapter,
                }, confirmBusy ? tt('single.confirming')
                  : preview.resume?.reviewIncomplete
                    ? tf('single.confirmReview', { N: preview.chapter?.number ?? '—' })
                    : tf('single.confirm', { N: preview.chapter?.number ?? '—' })),
                h('button', {
                  type: 'button', className: 'nf-btn', 'data-nf': 'single-preview-cancel',
                  disabled: busy || confirmBusy,
                  onClick: () => setSinglePreview(null),
                }, tt('single.previewCancel'))
              )
            )
            const reviewIncomplete = recoverableOutput?.reviewIncomplete === true
            const manualParagraphs = recoverableOutput?.paragraphs ?? []
            const manualSelected = manualParagraphs.find(item => item.index === manualParagraph) ?? null
            const recoverableCard = !isPrivate || !recoverableOutput ? null : h('div', { 'data-nf': 'single-recoverable', className: 'nf-card', style: { marginTop: '8px' } },
              h('div', { className: 'nf-h3' }, reviewIncomplete ? tt('single.reviewIncomplete') : tt('single.incompleteDraft')),
              reviewIncomplete
                ? h('div', { className: 'nf-notice', 'data-nf': 'review-incomplete-label' }, tt('single.reviewIncompleteHint'))
                : null,
              h('div', { className: 'nf-muted' }, tt('single.incompleteDraftMeta') + '：' + (recoverableOutput.phase || '—') + ' · ' +
                recoverableOutput.charCount + ' 字 · ' + (recoverableOutput.errorCode || '') +
                (recoverableOutput.issues?.length ? (' · 遗留提示 ' + recoverableOutput.issues.length + ' 条') : '')),
              h('div', { className: 'nf-pre', style: { whiteSpace: 'pre-wrap' } }, recoverableOutput.content),
              reviewIncomplete && manualParagraphs.length
                ? h('div', { 'data-nf': 'single-manual-edit', style: { marginTop: '8px' } },
                  h('div', { className: 'nf-h3' }, tt('single.manualEditTitle')),
                  h('div', { className: 'nf-muted' }, tt('single.manualEditHint')),
                  h('div', { className: 'nf-muted' }, tt('single.manualEditSelect')),
                  h('div', { 'data-nf': 'manual-paragraphs' }, manualParagraphs.map(paragraph =>
                    h('button', {
                      key: paragraph.index, type: 'button', className: 'nf-pre', 'data-manual-paragraph': paragraph.index,
                      'aria-pressed': manualParagraph === paragraph.index,
                      style: {
                        display: 'block', width: '100%', textAlign: 'left', whiteSpace: 'pre-wrap', marginBottom: '4px',
                        padding: '5px 6px', cursor: 'pointer',
                        border: manualParagraph === paragraph.index
                          ? '1px solid var(--dsw-alias-border-default, #777)' : '1px solid transparent',
                      },
                      onClick: () => { setManualParagraph(paragraph.index); setManualText(paragraph.text) },
                    }, (paragraph.locked ? '[' + tt('single.locked') + '] ' : '') + paragraph.text))),
                  manualParagraph !== null && manualSelected
                    ? h('div', null,
                      h('textarea', {
                        className: 'nf-textarea', 'data-nf': 'manual-edit-text', rows: 6,
                        value: manualText, onChange: e => setManualText(e.target.value),
                      }),
                      h('div', { className: 'nf-row' },
                        h('button', {
                          type: 'button', className: 'nf-btn nf-btn-primary', 'data-nf': 'manual-edit-save',
                          disabled: busy || manualBusy || manualText.trim() === '',
                          onClick: saveManualEdit,
                        }, manualBusy ? tt('single.previewing') : tt('single.manualEditSave'))))
                    : null
                )
                : null,
              h('div', { className: 'nf-row', style: { marginTop: '6px' } },
                h('button', {
                  type: 'button', className: 'nf-btn nf-btn-primary', 'data-nf': 'single-continue-review',
                  disabled: busy || previewBusy || confirmBusy || singleRunning || !nextChapter,
                  onClick: requestSinglePreview,
                }, tt('single.continueReview')),
                h('button', {
                  type: 'button', className: 'nf-btn', 'data-nf': 'single-back',
                  disabled: busy || manualBusy,
                  onClick: () => { setSinglePreview(null); setManualParagraph(null); setManualText(''); refreshSingle() },
                }, tt('single.manualBack'))
              )
            )
            const lastTaskLine = !isPrivate || !lastTask ? null : h('div', { 'data-nf': 'single-last-task', className: 'nf-muted', style: { marginTop: '6px' } },
              tt('single.lastTask') + '：' + (lastTask.mode === 'light' ? tt('single.mode.light') : tt('single.mode.amount')) +
              ' · ' + lastTask.calls + '/' + (lastTask.maxCalls ?? '—') +
              (lastTask.maxRetries != null ? ' · ' + tt('single.lastTaskRetries') + ' ' + lastTask.maxRetries : '') +
              (lastTask.mode === 'light' ? ' · 输出 ' + (lastTask.usage?.outputTokens ?? 0) + ' Token' : '') +
              (lastTask.mode === 'light' && !lastTask.costKnown ? ' · ' + tt('single.lastTaskUnknownCost') : '') +
              (lastTask.lastFinish ? ' · ' + lastTask.lastFinish : '') +
              (lastTask.lastError ? ' · ' + lastTask.lastError : '')
            )
            const singleCard = !isPrivate ? null : h('div', { className: 'nf-card', 'data-nf': 'single-chapter' },
              h('div', { className: 'nf-h3' }, tt('continuation.engineTitle')),
              h('div', { className: 'nf-notice' }, tt('single.notice')),
              single == null
                ? h('div', { className: 'nf-muted' }, tt('single.unavailable'))
                : h('div', null,
                  h('dl', { className: 'nf-kv' },
                    h('dt', null, tt('single.work')), h('dd', null, (single.work?.title || tt('single.unnamed')) + ' · ' + (single.work?.id || '—')),
                    h('dt', null, tt('single.source')), h('dd', null, sourceParts.join(' · ')),
                    h('dt', null, tt('single.nextChapter')), h('dd', null, nextChapter ? ('第' + nextChapter.chapterNumber + '章' + (nextChapter.title ? ' · ' + nextChapter.title : '')) : '—'),
                    h('dt', null, tt('single.goal')), h('dd', null, singleGoalText),
                    h('dt', null, tt('single.pause')), h('dd', null, singlePauseText + (singleStatus?.lastError ? ' · ' + (singleStatus.lastError.code || '') + '：' + (singleStatus.lastError.message || '') : ''))
                  ),
                  modeCard,
                  singleCandidate
                    ? h('div', { 'data-nf': 'single-candidate' },
                      h('div', { className: 'nf-h3', style: { marginTop: '8px' } }, tt('single.candidate') + ' · 第' + singleCandidate.chapterNumber + '章' + (singleCandidate.title ? ' · ' + singleCandidate.title : '')),
                      h('div', { className: 'nf-muted' }, '目标：' + (singleCandidate.goal || '—') + ' · ' + singleCandidate.charCount + ' 字 · ' + (singleCandidate.completedAt || '') + ' · ' + (singleCandidate.issueCount ? ('遗留提示 ' + singleCandidate.issueCount + ' 条') : '无遗留提示') + ' · 未定稿'),
                      (singleCandidate.readerNotes ?? []).length
                        ? h('details', { 'data-nf': 'single-reader-notes', style: { marginTop: '6px' } },
                          h('summary', null, tt('single.readerNotes') + ' · ' + singleCandidate.readerNotes.length),
                          h('div', { className: 'nf-muted' }, tt('single.readerNotesHint')),
                          h('ul', { className: 'nf-versions' }, singleCandidate.readerNotes.map(note =>
                            h('li', { key: note.id || note.quote, className: 'nf-version' },
                              h('div', null, '“' + note.quote + '”'),
                              h('div', null, tt('single.readerNoteImpact') + '：' + note.impact),
                              h('div', null, tt('single.readerNoteSuggestion') + '：' + note.suggestion)))))
                        : null,
                      h('div', { className: 'nf-muted', style: { marginTop: '6px' } }, tt('single.paragraphs')),
                      h('div', { 'data-nf': 'single-paragraphs' },
                        singleParagraphs.map(paragraph => h('button', {
                          key: paragraph.index, type: 'button', className: 'nf-pre',
                          'data-paragraph': paragraph.index,
                          'aria-pressed': selectedParagraph?.index === paragraph.index,
                          style: {
                            display: 'block', width: '100%', textAlign: 'left', whiteSpace: 'pre-wrap',
                            marginBottom: '4px', padding: '5px 6px', cursor: 'pointer',
                            border: selectedParagraph?.index === paragraph.index
                              ? '1px solid var(--dsw-alias-border-default, #777)'
                              : '1px solid transparent',
                          },
                          onClick: () => setSingleParagraph(paragraph.index),
                        }, (paragraph.locked ? '[' + tt('single.locked') + '] ' : '') + paragraph.text))
                      ),
                      selectedParagraph
                        ? h('div', { className: 'nf-row', style: { marginTop: '4px' } },
                          h('span', { className: 'nf-muted' }, '第' + (selectedParagraph.index + 1) + '段' + (selectedParagraph.locked ? ' · ' + tt('single.locked') : '')),
                          h('button', {
                            type: 'button', className: 'nf-btn', disabled: busy || singleDeciding || singleRevising || !singleEditable,
                            onClick: toggleSingleParagraphLock,
                          }, selectedParagraph.locked ? tt('single.unlock') : tt('single.lock'))
                        )
                        : null,
                      h('div', { className: 'nf-h3', style: { marginTop: '8px' } }, tt('single.feedback')),
                      h('input', {
                        className: 'nf-input', value: singleFeedback,
                        placeholder: tt('single.feedbackPlaceholder'),
                        disabled: busy || singleRevising || singleDeciding || !singleEditable,
                        onChange: e => setSingleFeedback(e.target.value),
                      }),
                      h('div', { className: 'nf-row', style: { marginTop: '4px' } },
                        h('button', {
                          type: 'button', className: 'nf-btn nf-btn-primary',
                          disabled: busy || singleBusy || singleRevising || singleDeciding || !singleEditable ||
                            !selectedParagraph || singleFeedback.trim() === '' || Boolean(pendingRevision),
                          onClick: proposeSingleRevision,
                        }, singleRevising ? tt('single.revising') : tt('single.revise'))
                      ),
                      pendingRevision
                        ? h('div', { 'data-nf': 'single-pending-revision', style: { marginTop: '8px' } },
                          h('div', { className: 'nf-h3' }, tt('single.pendingRevision') + ' · ' + pendingRevision.feedback),
                          h('div', { className: 'nf-pre', style: { whiteSpace: 'pre-wrap' } }, tt('single.before') + '\n' + pendingRevision.diff.before),
                          h('div', { className: 'nf-pre', style: { whiteSpace: 'pre-wrap' } }, tt('single.after') + '\n' + pendingRevision.diff.after),
                          h('div', { className: 'nf-muted', style: { whiteSpace: 'pre-wrap' } },
                            '- ' + pendingRevision.diff.removed + '\n+ ' + pendingRevision.diff.added),
                          h('div', { className: 'nf-row' },
                            h('button', {
                              type: 'button', className: 'nf-btn nf-btn-primary',
                              disabled: busy || singleDeciding || singleRevising,
                              onClick: () => decideSingleRevision('accept'),
                            }, tt('single.acceptRevision')),
                            h('button', {
                              type: 'button', className: 'nf-btn',
                              disabled: busy || singleDeciding || singleRevising,
                              onClick: () => decideSingleRevision('reject'),
                            }, tt('single.rejectRevision'))
                          )
                        )
                        : null,
                      singleStatus?.firstChapterApproved
                        ? h('div', { className: 'nf-notice', style: { marginTop: '8px' } }, tt('single.approvedPaused'))
                        : singleEditable
                          ? h('div', { className: 'nf-row', style: { marginTop: '8px' } },
                            h('button', {
                              type: 'button', className: 'nf-btn nf-btn-primary',
                              disabled: busy || singleDeciding || singleRevising,
                              onClick: () => decideSingleChapter('continue'),
                            }, tt('single.acceptChapter')),
                            h('button', {
                              type: 'button', className: 'nf-btn',
                              disabled: busy || singleDeciding || singleRevising || singleFeedback.trim() === '',
                              onClick: () => decideSingleChapter('reject'),
                            }, tt('single.rejectChapter'))
                          )
                          : null,
                      singleMemory
                        ? h('div', { 'data-nf': 'single-memory', style: { marginTop: '8px' } },
                          h('div', { className: 'nf-h3' }, tt('single.memory') + ' · ' + tt('single.memoryStatus.' + singleMemory.status)),
                          h('div', { className: 'nf-muted' }, tt('single.memoryNotice')),
                          h('div', { className: 'nf-muted', style: { marginTop: '4px' } },
                            tt('single.memorySource') + '：第' + singleMemory.source.chapterNumber + '章 · ' +
                            singleMemory.source.attemptId + ' · ' + String(singleMemory.source.sha256).slice(0, 12)),
                          h('div', { style: { marginTop: '4px' } }, tt('single.memorySummary') + '：' + (singleMemory.summary || '')),
                          h('div', { style: { marginTop: '4px' } }, tt('single.memoryCognition') + '：' + ((singleMemory.characterCognition ?? []).length ? '' : tt('single.memoryNone'))),
                          ...(singleMemory.characterCognition ?? []).map(item =>
                            h('div', { key: 'memory-cog-' + item.factId, className: 'nf-muted' }, '- ' + memoryLine(item))),
                          h('div', { style: { marginTop: '4px' } }, tt('single.memoryRelationships') + '：' + ((singleMemory.relationshipChanges ?? []).length ? '' : tt('single.memoryNone'))),
                          ...(singleMemory.relationshipChanges ?? []).map(item =>
                            h('div', { key: 'memory-rel-' + item.factId, className: 'nf-muted' }, '- ' + memoryLine(item))),
                          h('div', { style: { marginTop: '4px' } }, tt('single.memoryThreads') + '：'),
                          h('div', { className: 'nf-muted' }, tt('single.memoryThreadAdd') + '：' + (memoryAdds.length ? '' : tt('single.memoryNone'))),
                          ...memoryAdds.map(item =>
                            h('div', { key: 'memory-add-' + item.id, className: 'nf-muted' }, '- [' + item.kind + '] ' + item.title + '：' + item.description)),
                          h('div', { className: 'nf-muted' }, tt('single.memoryThreadRemove') + '：' + (memoryRemoves.length ? '' : tt('single.memoryNone'))),
                          ...memoryRemoves.map(item =>
                            h('div', { key: 'memory-remove-' + item.threadId, className: 'nf-muted' }, '- [' + item.kind + '] ' + item.title + '：' + item.reason)),
                          singleMemory.status === 'proposed' || singleMemory.status === 'skipped'
                            ? h('div', { className: 'nf-row', style: { marginTop: '4px' } },
                              h('button', {
                                type: 'button', className: 'nf-btn nf-btn-primary',
                                disabled: busy || singleDeciding || singleRevising,
                                onClick: () => decideSingleMemory('apply'),
                              }, tt('single.memoryApply')),
                              h('button', {
                                type: 'button', className: 'nf-btn',
                                disabled: busy || singleDeciding || singleRevising,
                                onClick: () => decideSingleMemory('skip'),
                              }, tt('single.memorySkip')))
                            : null,
                          singleMemory.status === 'applied'
                            ? h('div', null,
                              h('div', { className: 'nf-notice' }, tt('single.memoryApplied')),
                              h('div', { className: 'nf-row' },
                                h('button', {
                                  type: 'button', className: 'nf-btn',
                                  disabled: busy || singleDeciding || singleRevising,
                                  onClick: revokeSingleMemory,
                                }, tt('single.memoryRevoke'))))
                            : null,
                          singleMemory.status === 'revoked'
                            ? h('div', { className: 'nf-notice' }, tt('single.memoryRevoked'))
                            : null)
                        : null,
                      h('div', { className: 'nf-muted', style: { marginTop: '8px' } }, tt('single.keepOld')),
                      h('div', { className: 'nf-h3', style: { marginTop: '8px' } }, tt('single.history')),
                      (singleCandidate.revisions ?? []).length
                        ? h('div', null, singleCandidate.revisions.map(item => h('div', {
                            key: item.id, className: 'nf-row', style: { justifyContent: 'space-between' },
                          },
                            h('span', { className: 'nf-muted' }, item.status + ' · ' + item.file),
                            h('button', {
                              type: 'button', className: 'nf-btn', disabled: busy,
                              onClick: () => loadSingleVersion(item.parentFile),
                            }, tt('single.viewOld'))
                          )))
                        : h('div', { className: 'nf-muted' }, tt('single.noHistory')),
                      singleOldVersion
                        ? h('div', { 'data-nf': 'single-old-version', style: { marginTop: '8px' } },
                          h('div', { className: 'nf-h3' }, tt('single.oldVersion') + ' · ' + singleOldVersion.file),
                          h('div', { className: 'nf-pre', style: { whiteSpace: 'pre-wrap' } }, singleOldVersion.content)
                        )
                        : null
                    )
                    : h('div', { className: 'nf-muted' }, tt('single.noCandidate')),
                  previewCard,
                  recoverableCard,
                  lastTaskLine,
                  continuous
                    ? h('div', { 'data-nf': 'continuous-range', style: { marginTop: '8px' } },
                      h('div', { className: 'nf-h3' }, tt('single.continuousTitle')),
                      h('div', { className: 'nf-muted' }, tt('single.continuousRange') + '：' + continuousRangeText +
                        ' · ' + tt('single.continuousStatus') + '：' + continuousStateLabel + ' · ' + continuousStopLabel),
                      h('div', { className: 'nf-muted' }, tt('single.continuousCompleted') + '：' + continuousCompletedText +
                        ' · ' + tt('single.continuousRemaining') + '：' + continuousRemainingText +
                        ' · ' + tt('single.continuousNext') + '：' + (continuous.nextChapterNumber != null ? '第' + continuous.nextChapterNumber + '章' : '—')),
                      h('div', { className: 'nf-muted' }, tt('single.continuousCalls') + '：' + continuous.usage.calls + ' / ' + continuous.usage.maxCalls +
                        (continuous.usage.maxOutputTokens != null ? ' · 每次输出 ' + continuous.usage.maxOutputTokens + ' Token' : '') +
                        (continuous.usage.maxRetries != null ? ' · ' + tt('single.lastTaskRetries') + ' ' + continuous.usage.maxRetries : '') +
                        (continuous.usage.costKnown ? ' · ' + tt('single.continuousCost') + '：' + continuous.usage.reservedCost + ' / ' + continuous.usage.maxCost : '') +
                        (continuous.usage.unknown ? ' · ' + tt('single.continuous.stop.unknown_usage') : '')),
                      continuousNote ? h('div', { className: 'nf-muted' }, continuousNote) : null,
                      h('div', { className: 'nf-muted' }, tt('single.continuousNote'))
                    )
                    : null,
                  h('div', { className: 'nf-row' },
                    singleRunning
                      ? h('button', { type: 'button', className: 'nf-btn', disabled: busy || singleBusy || singleCancelling, onClick: cancelSingleChapter }, singleCancelling ? tt('single.cancelling') : tt('single.cancel'))
                      : h('button', { type: 'button', className: 'nf-btn nf-btn-primary', 'data-nf': 'single-start', disabled: busy || singleBusy || previewBusy || confirmBusy || singleRunning || !nextChapter, onClick: requestSinglePreview }, previewBusy ? tt('single.previewing') : (reviewIncomplete ? tt('single.continueReview') : tt('single.start'))),
                    h('button', {
                      type: 'button', className: 'nf-btn',
                      disabled: busy || singleBusy || singleCancelling || singleRunning || !nextChapter || waiting,
                      onClick: startRangeRun,
                    }, singleBusy ? tt('single.starting') : tt('single.continuousStart')),
                    h('button', { type: 'button', className: 'nf-btn', disabled: singleBusy || singleCancelling, onClick: () => Promise.all([loadSingle(), loadContinuation()]) }, tt('single.reload'))
                  ),
                  h('div', { className: 'nf-muted', style: { marginTop: '6px' } }, tt('single.authNote'))
                ),
              waiting ? checkpointPanel : null
            )
            body = h('div', null,
              noticeEl,
              h('div', { className: 'nf-notice' }, isPrivate ? tt('continuation.notice') : tt('original.notice')),
              singleCard,
              h('div', { className: 'nf-card' },
                h('input', {
                  className: 'nf-input', value: titleInput,
                  placeholder: isPrivate ? tt('continuation.titlePlaceholder') : tt('original.titlePlaceholder'),
                  onChange: e => setTitleInput(e.target.value),
                }),
                h('button', {
                  type: 'button', className: 'nf-btn nf-btn-primary', disabled: busy || titleInput.trim() === '',
                  onClick: () => createWork(isPrivate ? 'private_continuation_no_publish' : 'original_uploadable'),
                }, isPrivate ? tt('continuation.create') : tt('original.create'))
              ),
              h('div', { className: 'nf-h3' }, tt('nav.works') + ' (' + works.length + ')'),
              works.length === 0 ? h('p', { className: 'nf-muted' }, tt('works.empty')) : works.map(w => h('div', { key: w.id, className: 'nf-card' },
                h('div', { className: 'nf-row', style: { justifyContent: 'space-between' } },
                  h('span', null, w.title),
                  w.corrupt ? null : h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: () => openWork(w.id) }, tt('nav.works'))
                ),
                w.corrupt ? h('div', { className: 'nf-muted' }, tt('works.corrupt') + ': ' + (w.error || '')) : h('div', { className: 'nf-muted' }, typeLabel(w.type) + ' · v' + w.currentVersion)
              ))
            )
          } else {
            body = h('div', null,
              noticeEl,
              h('div', { className: 'nf-works' },
                h('div', { className: 'nf-list' },
                  works.length === 0 ? h('p', { className: 'nf-muted' }, tt('works.empty')) : works.map(w => h('button', {
                    key: w.id, type: 'button', className: 'nf-item', 'aria-current': current && current.work.id === w.id,
                    onClick: () => openWork(w.id),
                  },
                    h('div', null, w.title),
                    h('div', { className: 'nf-muted' }, w.corrupt ? tt('works.corrupt') : (typeLabel(w.type) + ' · v' + w.currentVersion))
                  ))
                ),
                h('div', { className: 'nf-detail' },
                  current == null ? h('p', { className: 'nf-muted' }, tt('works.none')) : h('div', null,
                    h('div', { className: 'nf-h3' }, current.work.title),
                    h('div', { className: 'nf-muted', style: { marginBottom: '6px' } }, typeLabel(current.work.type) + ' · ' + tt('works.current') + ' v' + current.version + ' · ' + current.work.id),
                    h('textarea', { className: 'nf-textarea', value: draft, placeholder: tt('works.contentPlaceholder'), onChange: e => setDraft(e.target.value) }),
                    h('input', { className: 'nf-input', value: label, placeholder: tt('works.labelPlaceholder'), onChange: e => setLabel(e.target.value) }),
                    h('div', { className: 'nf-row', style: { marginBottom: '9px' } },
                      h('button', { type: 'button', className: 'nf-btn nf-btn-primary', disabled: busy, onClick: saveCurrent }, busy ? tt('works.saving') : tt('works.save')),
                      h('button', { type: 'button', className: 'nf-btn', disabled: busy, onClick: verifyCurrent }, tt('works.verify'))
                    ),
                    h('div', { className: 'nf-h3' }, tt('works.versionsTitle')),
                    h('ul', { className: 'nf-versions' },
                      current.work.versions.slice().reverse().map(v => h('li', { key: v.version, className: 'nf-version' },
                        h('span', null,
                          h('strong', null, 'v' + v.version),
                          ' · ' + (v.label || '') + (v.restoredFrom ? ' (' + tt('works.restoredFrom') + ' v' + v.restoredFrom + ')' : ''),
                          h('span', { className: 'nf-muted' }, ' · ' + String(v.createdAt || '').replace('T', ' ').slice(0, 19))
                        ),
                        v.version === current.version ? h('span', { className: 'nf-muted' }, tt('works.current')) : h('button', {
                          type: 'button', className: 'nf-btn', disabled: busy, onClick: () => rollbackTo(v.version),
                        }, busy ? tt('works.rolling') : tt('works.rollback'))
                      ))
                    )
                  )
                )
              )
            )
          }

          return h('div', { className: 'nf-root' }, h('style', null, CSS), topBar, h('div', { className: 'nf-body', role: 'tabpanel' }, body))
        }

        ctx.effect(() => {
          const disposeLocale = ctx.locale.register(NS, { zh: ZH, en: EN })
          const disposeType = ctx.sidebarRightTabs.register({
            id: ID,
            kind: KIND,
            title: () => t('tab.title'),
            guide: [{
              id: 'novel-forge',
              order: 45,
              title: () => t('tab.title'),
              description: () => t('guide.description'),
              icon: ForgeIcon,
            }],
          })
          const disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: ID,
            locale: NS,
          }, ForgePanel))
          const disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: ID,
            locale: NS,
          }, Title))
          return () => {
            const openTabs = ctx.sidebarRight.openTabs.getSnapshot()
            for (const tab of openTabs) {
              if (tab.kind !== KIND) continue
              try {
                ctx.sidebarRight.closeIn(tab.sessionId, tab.tabId)
              } catch (error) {
                console.warn('[novel-forge] could not close its right-sidebar tab:', error)
              }
            }
            disposeTitle()
            disposeBody()
            disposeType()
            disposeLocale()
          }
        }, 'novel-forge: right-sidebar tab and registration')
      },
    }
  },
})
