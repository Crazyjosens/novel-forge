/**
 * Host half of novel-forge (S0 scaffold).
 *
 * Registers one owner-only Connection RPC channel used by the right-sidebar
 * panel and the CLI. It injects only `connection`: no model service, no
 * network client, no background task that could call a model. Every mutation
 * goes through the independent data root with lock + journal + backup logic.
 */
import { applyRestore, createBackup, listBackups, previewRestore, verifyBackup } from './src/backup.js'
import { NovelForgeError, toErrorPayload } from './src/errors.js'
import { DEFAULT_PRIVATE_WORK_ID } from './src/import.js'
import { createMethodStub } from './src/method-stub.js'
import { formatLayout, resolveDataRoot } from './src/paths.js'
import {
  createJob,
  getJob,
  listJobs,
  pauseJob,
  recordProviderSignal,
  resumeJob,
  saveCheckpoint,
  startJob,
} from './src/production-job.js'
import { WORK_TYPES, buildFanqiePackage, planExport } from './src/publication.js'
import { QUOTA_VISIBILITY } from './src/quota-info.js'
import {
  createS2Route, ensureS2RouteToken, pauseS2Run, s2RunStatus, startS2Run,
} from './src/s2-runtime.js'
import { verifyS2 } from './src/s2-verify.js'
import {
  decideTrialRevision, getS3Checkpoint, manualEditDraft, readTrialVersion, setTrialParagraphLock, verifyS3,
} from './src/s3-engine.js'
import {
  confirmSingleChapter, createS3Route, decideS3Run, ensureS3RouteToken, getNextChapterCandidate,
  pauseS3Run, previewSingleChapter, proposeTrialRevisionRun, s3RunStatus,
  startNextChapterRun, startRangeRun,
} from './src/s3-runtime.js'
import { decideChapterMemory, revokeChapterMemory } from './src/s3-memory.js'
import { decideS40Trial } from './src/s40.js'
import { getSettings, updateSettings } from './src/settings.js'
import { listModelCatalog, resolveStageRoutes } from './src/model-routes.js'
import {
  createWork,
  listWorks,
  openWork,
  readVersion,
  readWorkRecord,
  rollbackWork,
  saveWork,
  verifyWork,
} from './src/store.js'

export const name = 'novel-forge'
// S2 needs the configured DSH model to extract evidence; it reads the current
// default selection and never selects/switches a model itself. The plugin still
// has no own request loop, background daemon, or external API client.
export const inject = ['connection', 'webServer', 'llm', 'agentDefaultModel']
export const PACKAGE_VERSION = '0.2.0'
export const RPC_CHANNEL = '/novel-forge'

const METHODS = new Set([
  'status',
  'settings.get', 'settings.update',
  'models.list',
  'works.list', 'works.create', 'works.open', 'works.save', 'works.rollback', 'works.verify', 'works.readVersion',
  'backups.list', 'backups.create', 'backups.verify', 'backups.preview', 'backups.restore',
  'export.plan', 'export.fanqie',
  'method.status',
  'jobs.list', 'jobs.get', 'jobs.create', 'jobs.start', 'jobs.checkpoint', 'jobs.pause', 'jobs.resume', 'jobs.signal',
  'truth.status', 'truth.start', 'truth.pause', 'truth.verify',
  'continuation.status', 'continuation.start', 'continuation.pause', 'continuation.decide',
  'continuation.checkpoint', 'continuation.verify',
  'continuation.candidate', 'continuation.startNextChapter', 'continuation.startRange',
  'continuation.singlePreview', 'continuation.singleConfirm',
  'continuation.trialRevision', 'continuation.trialRevisionDecide',
  'continuation.manualEdit',
  'continuation.trialLock', 'continuation.trialDecide', 'continuation.trialVersion',
  'continuation.memoryDecide', 'continuation.memoryRevoke',
])

export function createHandler(config = {}, runtime = {}) {
  const rootFor = () => resolveDataRoot({ dataDir: config?.dataDir })
  const invoke = async (endpoint, request) => {
    switch (endpoint) {
      case 'status': {
        const dataRoot = rootFor()
        return {
          plugin: 'novel-forge',
          version: PACKAGE_VERSION,
          stage: 'S3',
          dataRoot,
          layout: formatLayout(dataRoot),
          workTypes: WORK_TYPES,
  legacyReadOnly: true,
          modelCalls: false,
          modelUse: 'S2 truth extraction and S3 private continuation only, on explicit start, through DSH ctx.llm; new tasks follow the DSH selection or the author-chosen per-stage route/fallback snapshot',
          pluginRevision: 'v2.4-p0',
          autoPublish: false,
          method: createMethodStub().status(),
          quota: QUOTA_VISIBILITY,
        }
      }
      case 'settings.get':
        return getSettings(rootFor())
      case 'settings.update':
        return updateSettings(rootFor(), request.patch ?? request.settings ?? {})
      case 'models.list': {
        if (!runtime || typeof runtime.getSelection !== 'function') {
          throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH 模型选择服务。')
        }
        const selection = await runtime.getSelection()
        const settings = await getSettings(rootFor())
        const catalog = await listModelCatalog(runtime?.getLlm?.())
        let routes = null
        try { routes = resolveStageRoutes(settings, selection) } catch { /* selection can be empty */ }
        return {
          ...catalog,
          selection: selection ?? null,
          routes,
          settings: {
            modelDefault: settings.modelDefault, modelPlan: settings.modelPlan,
            modelDraft: settings.modelDraft, modelReview: settings.modelReview,
            modelFallback: settings.modelFallback,
          },
        }
      }
      case 'works.list':
        return listWorks(rootFor())
      case 'works.create': {
        const result = await createWork(rootFor(), {
          title: request.title,
          type: request.type,
          content: request.content,
          label: request.label,
          methodRefs: request.methodRefs,
        })
        return {
          id: result.work.id,
          title: result.work.title,
          type: result.work.type,
          currentVersion: result.work.currentVersion,
          version: result.version,
          work: result.work,
        }
      }
      case 'works.open': {
        const result = await openWork(rootFor(), request.id)
        return { work: result.work, content: result.content, version: result.version, sha256: result.sha256 }
      }
      case 'works.save': {
        const result = await saveWork(rootFor(), request.id, { content: request.content, label: request.label })
        return { work: result.work, content: result.content, version: result.version }
      }
      case 'works.rollback': {
        const result = await rollbackWork(rootFor(), request.id, request.version, { label: request.label })
        return { work: result.work, content: result.content, version: result.version }
      }
      case 'works.verify':
        return verifyWork(rootFor(), request.id)
      case 'works.readVersion': {
        const result = await readVersion(rootFor(), request.id, request.version)
        return { content: result.content, version: result.version, entry: result.entry }
      }
      case 'backups.list':
        return listBackups(rootFor())
      case 'backups.create': {
        const result = await createBackup(rootFor(), { kind: 'manual', label: request.label })
        return { id: result.id, kind: result.kind, createdAt: result.createdAt, fileCount: result.fileCount }
      }
      case 'backups.verify':
        return verifyBackup(rootFor(), request.id)
      case 'backups.preview':
        return previewRestore(rootFor(), request.id)
      case 'backups.restore':
        return applyRestore(rootFor(), request.id)
      case 'export.plan': {
        const work = await readWorkRecord(rootFor(), request.id)
        return planExport(work, request.kind)
      }
      case 'export.fanqie': {
        const work = await readWorkRecord(rootFor(), request.id)
        const content = typeof request.content === 'string' ? request.content : (await openWork(rootFor(), request.id)).content
        const result = await buildFanqiePackage(work, content, { outDir: request.outDir })
        return { ok: result.ok, kind: result.kind, skeleton: result.skeleton, outDir: result.outDir, manifest: result.manifest }
      }
      case 'method.status':
        return createMethodStub().status()
      case 'jobs.list':
        return listJobs(rootFor())
      case 'jobs.get':
        return getJob(rootFor(), request.id)
      case 'jobs.create':
        return createJob(rootFor(), { workId: request.workId, mode: request.mode, id: request.id })
      case 'jobs.start': {
        const job = await getJob(rootFor(), request.id)
        if (job.phase === 's4-continuous') {
          throw new NovelForgeError('task-authorization-required', '连续创作任务不能用普通任务入口启动；请在续写面板由作者明确授权启动。')
        }
        return startJob(rootFor(), request.id)
      }
      case 'jobs.checkpoint':
        return saveCheckpoint(rootFor(), request.id, request.checkpoint ?? {})
      case 'jobs.pause':
        return pauseJob(rootFor(), request.id, request.reason ?? 'manual')
      case 'jobs.resume': {
        const job = await getJob(rootFor(), request.id)
        if (job.phase === 's4-continuous') {
          throw new NovelForgeError('task-authorization-required', '连续创作任务不能由普通任务入口续跑；需作者在续写面板重新明确授权。')
        }
        return resumeJob(rootFor(), request.id)
      }
      case 'jobs.signal':
        return recordProviderSignal(rootFor(), request.id, request.signal ?? request.code)
      case 'truth.status': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return s2RunStatus(rootFor(), workId)
      }
      case 'truth.start': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        if (!runtime || typeof runtime.getLlm !== 'function' || typeof runtime.getSelection !== 'function') {
          throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH llm/model 选择服务，不能启动 S2 抽取。')
        }
        throw new NovelForgeError('task-authorization-required', 'S2 模型任务暂时停用：尚无 V2 预算授权。')
      }
      case 'truth.pause': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        const pauseRequested = pauseS2Run(rootFor(), workId)
        return { pauseRequested, status: await s2RunStatus(rootFor(), workId) }
      }
      case 'truth.verify': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return verifyS2(rootFor(), workId, {
          writeReport: request.writeReport !== false,
          seed: typeof request.seed === 'string' && /^[0-9a-f]{8,64}$/i.test(request.seed) ? request.seed : undefined,
        })
      }
      case 'continuation.status': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return s3RunStatus(rootFor(), workId, runtime)
      }
      case 'continuation.start': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        if (!runtime || typeof runtime.getLlm !== 'function' || typeof runtime.getSelection !== 'function') {
          throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH llm/model 服务，不能启动 S3 续写。')
        }
        // The legacy range-shaped start now goes through the same explicit
        // authorization + ProductionJob control as continuation.startRange.
        return startRangeRun({
          dataRoot: rootFor(), workId, runtime,
          checkpointEvery: request.checkpointEvery, arcLength: request.arcLength,
          authorization: request.authorization,
        })
      }
      case 'continuation.candidate': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return getNextChapterCandidate(rootFor(), workId, runtime)
      }
      case 'continuation.singlePreview': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return previewSingleChapter({
          dataRoot: rootFor(), workId, runtime,
          mode: request.mode,
          maxCalls: request.maxCalls,
          maxCost: request.maxCost,
          maxOutputTokens: request.maxOutputTokens,
          maxRetries: request.maxRetries,
          acknowledgeUnknownUsage: request.acknowledgeUnknownUsage === true,
        })
      }
      case 'continuation.singleConfirm': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        if (!runtime || typeof runtime.getLlm !== 'function' || typeof runtime.getSelection !== 'function') {
          throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH llm/model 服务，不能启动 S3 续写。')
        }
        return confirmSingleChapter({
          dataRoot: rootFor(), workId, runtime, previewId: request.previewId,
        })
      }
      case 'continuation.startNextChapter': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        if (!runtime || typeof runtime.getLlm !== 'function' || typeof runtime.getSelection !== 'function') {
          throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH llm/model 服务，不能启动 S3 续写。')
        }
        return startNextChapterRun({ dataRoot: rootFor(), workId, runtime, authorization: request.authorization })
      }
      case 'continuation.startRange': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        if (!runtime || typeof runtime.getLlm !== 'function' || typeof runtime.getSelection !== 'function') {
          throw new NovelForgeError('llm-unavailable', '当前插件未注入 DSH llm/model 服务，不能启动 S3 续写。')
        }
        return startRangeRun({
          dataRoot: rootFor(), workId, runtime, authorization: request.authorization,
          checkpointEvery: request.checkpointEvery, arcLength: request.arcLength,
        })
      }
      case 'continuation.trialRevision': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return proposeTrialRevisionRun({
          dataRoot: rootFor(), workId, runtime,
          authorization: request.authorization,
          expectedSha256: request.expectedSha256,
          paragraphIndex: request.paragraphIndex,
          feedback: request.feedback,
        })
      }
      case 'continuation.trialRevisionDecide': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return decideTrialRevision({
          dataRoot: rootFor(), workId,
          revisionId: request.revisionId,
          decision: request.decision,
          expectedSha256: request.expectedSha256,
        })
      }
      case 'continuation.trialLock': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return setTrialParagraphLock({
          dataRoot: rootFor(), workId,
          expectedSha256: request.expectedSha256,
          paragraphIndex: request.paragraphIndex,
          locked: request.locked === true,
        })
      }
      case 'continuation.trialDecide': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return decideS40Trial(rootFor(), workId, {
          decision: request.decision,
          reason: request.reason,
          firstChapter: true,
        })
      }
      case 'continuation.trialVersion': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return readTrialVersion({
          dataRoot: rootFor(), workId, file: request.file,
        })
      }
      case 'continuation.manualEdit': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return manualEditDraft({
          dataRoot: rootFor(), workId,
          expectedSha256: request.expectedSha256,
          paragraphIndex: request.paragraphIndex,
          text: request.text,
        })
      }
      case 'continuation.memoryDecide': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return decideChapterMemory({
          dataRoot: rootFor(), workId,
          proposalId: request.proposalId,
          decision: request.decision,
        })
      }
      case 'continuation.memoryRevoke': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return revokeChapterMemory({
          dataRoot: rootFor(), workId,
          proposalId: request.proposalId,
          chapterId: request.chapterId,
          reason: request.reason,
        })
      }
      case 'continuation.pause': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        const pauseRequested = pauseS3Run(rootFor(), workId)
        return { pauseRequested, status: await s3RunStatus(rootFor(), workId, runtime) }
      }
      case 'continuation.decide': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return decideS3Run({
          dataRoot: rootFor(), workId, runtime,
          decision: request.decision, reason: request.reason,
        })
      }
      case 'continuation.checkpoint': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return getS3Checkpoint(rootFor(), workId)
      }
      case 'continuation.verify': {
        const workId = typeof request.workId === 'string' ? request.workId : DEFAULT_PRIVATE_WORK_ID
        return verifyS3(rootFor(), workId, { writeReport: request.writeReport !== false })
      }
      default:
        throw new NovelForgeError('unknown-operation', `未知操作：${String(endpoint)}`)
    }
  }

  return async function handler(endpoint, payload, signal, peer) {
    if (peer === undefined || peer.principal === undefined || peer.principal.kind !== 'owner') {
      return { ok: false, error: { code: 'novel-forge/forbidden', message: 'Only the workspace owner can use novel-forge.', details: {} } }
    }
    if (signal !== undefined && signal.aborted) {
      return { ok: false, error: { code: 'novel-forge/cancelled', message: 'The request was cancelled.', details: {} } }
    }
    if (typeof endpoint !== 'string' || !METHODS.has(endpoint)) {
      return { ok: false, error: { code: 'novel-forge/unknown-operation', message: `未知操作：${String(endpoint)}`, details: {} } }
    }
    const request = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
    try {
      const value = await invoke(endpoint, request)
      return { ok: true, value }
    } catch (error) {
      if (!(error instanceof NovelForgeError)) console.error('[novel-forge] request failed:', error)
      return { ok: false, error: toErrorPayload(error) }
    }
  }
}

export function apply(ctx, config = {}) {
  const hostRetryPolicy = selection => {
    try {
      const policy = ctx.llm?.providerRetryPolicy?.(selection.provider)
      if (!policy) return null
      return {
        mode: policy.mode ?? null,
        maxRetries: Number.isFinite(policy.maxRetries) ? policy.maxRetries : null,
        retryableCodes: Array.isArray(policy.retryableCodes) ? [...policy.retryableCodes] : [],
      }
    } catch (error) {
      return { error: error?.message ?? String(error) }
    }
  }
  const runtime = {
    getDataRoot: () => resolveDataRoot({ dataDir: config?.dataDir }),
    getLlm: () => ctx.llm,
    getSelection: () => ctx.agentDefaultModel.currentSelection(),
    // V2.4: personal budget mode needs no RMB limit from the host. The old
    // trusted-amount adapter is intentionally not provided, so strict amount
    // authorizations can never be created by the normal flow.
    getTaskLimitReport: async selection => {
      const missing = []
      const hostRetry = hostRetryPolicy(selection)
      if (!hostRetry || hostRetry.error) {
        missing.push('无法读取宿主重试策略（ctx.llm.providerRetryPolicy）')
      } else if (hostRetry.mode === 'always') {
        missing.push('宿主可能无限重试（providerRetryPolicy.mode=always），无法保证单次请求的人民币上界')
      } else if (!(hostRetry.mode === 'normal' && hostRetry.maxRetries === 0)) {
        missing.push(`宿主内部可能自动重试（最多 ${hostRetry.maxRetries ?? '未知'} 次），无法保证单次请求的人民币上界`)
      }
      missing.push('DSH 未向插件暴露该模型每次请求的人民币费用上界（ctx.llm 只提供调用后的 TokenUsage 与模型元数据）')
      missing.push('DSH 未向插件暴露可用于保守预留的可用金额上界（deepseekAccount.getBalance 需登录授权且只是余额，不能给出单次费用上界）')
      return { strict: { available: false, missing }, hostRetry }
    },
  }
  const handler = createHandler(config, runtime)
  ctx.effect(() => ctx.connection.rpc.handle(RPC_CHANNEL, handler), 'novel-forge: RPC channel')
  ctx.effect(
    () => ctx.webServer.register(createS2Route(runtime)),
    'novel-forge: S2 local control route',
  )
  ctx.effect(
    () => ctx.webServer.register(createS3Route(runtime)),
    'novel-forge: S3 local control route',
  )
  ensureS2RouteToken(runtime.getDataRoot()).catch(error => {
    console.error('[novel-forge] failed to create S2 route token:', error)
  })
  ensureS3RouteToken(runtime.getDataRoot()).catch(error => {
    console.error('[novel-forge] failed to create S3 route token:', error)
  })
}

export { NovelForgeError, WORK_TYPES, QUOTA_VISIBILITY }
