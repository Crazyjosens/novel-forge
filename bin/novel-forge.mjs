#!/usr/bin/env node
/**
 * Local CLI for novel-forge (S0). It never calls a model or the network.
 * Global option: --data-dir <dir> (or NOVEL_FORGE_DATA_DIR).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyRestore, createBackup, listBackups, previewRestore, verifyBackup } from '../src/backup.js'
import { NovelForgeError, toErrorPayload } from '../src/errors.js'
import {
  DEFAULT_PRIVATE_WORK_ID,
  importPrivateBook,
  verifyImportedBook,
} from '../src/import.js'
import { MethodStub, createMethodStub } from '../src/method-stub.js'
import { formatLayout, resolveDataRoot } from '../src/paths.js'
import {
  createJob, getJob, listJobs, pauseJob, recordProviderSignal, resumeJob, saveCheckpoint, startJob,
} from '../src/production-job.js'
import { buildFanqiePackage, planExport } from '../src/publication.js'
import { QUOTA_VISIBILITY } from '../src/quota-info.js'
import { readJsonIfExists, readState, summarizeState, truthDir } from '../src/s2-store.js'
import { verifyS2 } from '../src/s2-verify.js'
import { getS3Checkpoint, verifyS3 } from '../src/s3-engine.js'
import { readLedger, readS3State, summarizeS3State } from '../src/s3-store.js'
import { buildS4ContinuityReport, s4Progress } from '../src/s4-finalize.js'
import { getSettings, updateSettings } from '../src/settings.js'
import {
  createWork, listWorks, openWork, readVersion, readWorkRecord, rollbackWork, saveWork, verifyWork,
} from '../src/store.js'

export const CLI_VERSION = '0.1.0'

function parseArgv(argv) {
  const options = {}
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        options[key] = next
        index += 1
      } else {
        options[key] = true
      }
    } else {
      positional.push(token)
    }
  }
  return { options, positional }
}

function intOption(value, label) {
  const number = Number(value)
  if (!Number.isInteger(number)) throw new NovelForgeError('invalid-argument', `${label} 必须是整数。`)
  return number
}

async function contentOption(options) {
  if (typeof options.file === 'string') return readFile(options.file, 'utf8')
  if (typeof options.content === 'string') return options.content
  return undefined
}

export async function runCli(argv, runtime = {}) {
  const { options, positional } = parseArgv(argv)
  const dataRoot = resolveDataRoot({ dataDir: typeof options['data-dir'] === 'string' ? options['data-dir'] : undefined })
  const out = runtime.out || (value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`))
  const [group, action, ...rest] = positional

  if (group === 'status') {
    out({
      ok: true, plugin: 'novel-forge', version: CLI_VERSION, stage: 'S3', dataRoot, layout: formatLayout(dataRoot),
  modelCalls: false, autoPublish: false, legacyReadOnly: true, method: createMethodStub().status(), quota: QUOTA_VISIBILITY,
      modelUse: 'S2 truth extraction and S3 B continuation run only in DSH Host via explicit start; CLI status/checkpoint/verify never call a model',
    })
    return 0
  }
  if (group === 'method') {
    const stub = createMethodStub()
    out(action === 'status' || action === undefined ? stub.status() : stub.listMethods())
    return 0
  }
  if (group === 'settings') {
    if (action === 'get' || action === undefined) { out(await getSettings(dataRoot)); return 0 }
    if (action === 'set') {
      const patch = {}
      if (typeof options.author === 'string') patch.authorName = options.author
      if (options['check-every'] !== undefined) patch.checkEveryChapters = intOption(options['check-every'], '--check-every')
      if (typeof options.patch === 'string') Object.assign(patch, JSON.parse(options.patch))
      out(await updateSettings(dataRoot, patch))
      return 0
    }
    throw new NovelForgeError('unknown-command', `未知 settings 操作：${String(action)}`)
  }
  if (group === 'work') {
    switch (action) {
      case 'list':
        out(await listWorks(dataRoot)); return 0
      case 'create': {
        const content = await contentOption(options)
        const result = await createWork(dataRoot, {
          id: options.id, title: options.title ?? rest[0], type: options.type, content: content ?? '', label: options.label, methodRefs: options.methodRefs ? JSON.parse(options.methodRefs) : [],
        })
        out({ ok: true, id: result.work.id, title: result.work.title, type: result.work.type, version: result.version, work: result.work })
        return 0
      }
      case 'open': {
        const result = await openWork(dataRoot, rest[0])
        out({ ok: true, work: result.work, content: result.content, version: result.version, sha256: result.sha256 }); return 0
      }
      case 'save': {
        const content = await contentOption(options)
        if (content === undefined) throw new NovelForgeError('invalid-argument', 'work save 需要 --content 或 --file。')
        const result = await saveWork(dataRoot, rest[0], { content, label: options.label })
        out({ ok: true, work: result.work, content: result.content, version: result.version }); return 0
      }
      case 'rollback': {
        const result = await rollbackWork(dataRoot, rest[0], intOption(rest[1], 'version'), { label: options.label })
        out({ ok: true, work: result.work, content: result.content, version: result.version }); return 0
      }
      case 'verify':
        out(await verifyWork(dataRoot, rest[0])); return 0
      case 'read': {
        const result = await readVersion(dataRoot, rest[0], intOption(rest[1], 'version'))
        out({ ok: true, work: result.work, content: result.content, version: result.version }); return 0
      }
      default:
        throw new NovelForgeError('unknown-command', `未知 work 操作：${String(action)}`)
    }
  }
  if (group === 'import') {
    if (action === 'private-book') {
      if (typeof options.source !== 'string') throw new NovelForgeError('invalid-argument', 'import private-book 需要 --source <原书路径>。')
      if (typeof options.drafts !== 'string') throw new NovelForgeError('invalid-argument', 'import private-book 需要 --drafts <旧稿目录>。')
      const result = await importPrivateBook(dataRoot, {
        workId: typeof options.id === 'string' ? options.id : DEFAULT_PRIVATE_WORK_ID,
        sourceFile: options.source,
        draftsDir: options.drafts,
        sourceLabel: typeof options['source-label'] === 'string' ? options['source-label'] : undefined,
        expectedNextChapter: options['expected-next-chapter'] === undefined
          ? undefined
          : intOption(options['expected-next-chapter'], '--expected-next-chapter'),
      })
      out(result)
      return 0
    }
    if (action === 'verify') {
      const report = await verifyImportedBook(dataRoot, rest[0] ?? (typeof options.id === 'string' ? options.id : DEFAULT_PRIVATE_WORK_ID))
      out(report)
      return report.ok ? 0 : 1
    }
    throw new NovelForgeError('unknown-command', `未知 import 操作：${String(action)}`)
  }
  if (group === 'truth') {
    const workId = rest[0] ?? (typeof options.id === 'string' ? options.id : DEFAULT_PRIVATE_WORK_ID)
    if (action === 'status' || action === undefined) {
      const state = await readState(dataRoot, workId)
      out({ ok: true, workId, state: summarizeState(state) })
      return 0
    }
    if (action === 'verify') {
      const report = await verifyS2(dataRoot, workId, {
        writeReport: options['no-write'] !== true,
        seed: typeof options.seed === 'string' && /^[0-9a-f]{8,64}$/i.test(options.seed) ? options.seed : undefined,
      })
      out(report)
      return report.ok ? 0 : 1
    }
    if (action === 'brief') {
      const brief = await readJsonIfExists(join(truthDir(dataRoot, workId), 'continuation_brief.json'))
      if (!brief) throw new NovelForgeError('truth-not-extracted', 'S2 continuation_brief.json 尚未生成。')
      out(brief)
      return 0
    }
    throw new NovelForgeError('unknown-command', `未知 truth 操作：${String(action)}`)
  }
  if (group === 'continuation') {
    const workId = rest[0] ?? (typeof options.id === 'string' ? options.id : DEFAULT_PRIVATE_WORK_ID)
    if (action === 'status' || action === undefined) {
      const state = await readS3State(dataRoot, workId)
      if (!state) { out({ ok: true, workId, state: null }); return 0 }
      const summary = summarizeS3State(state)
      const ledger = await readLedger(dataRoot, workId)
      summary.ledgerFactCount = ledger.facts.filter(fact => fact.active !== false).length
      out({ ok: true, workId, state: summary })
      return 0
    }
    if (action === 'checkpoint') {
      out(await getS3Checkpoint(dataRoot, workId)); return 0
    }
    if (action === 'verify') {
      const report = await verifyS3(dataRoot, workId, { writeReport: options['no-write'] !== true })
      out(report); return report.ok ? 0 : 1
    }
    if (action === 'progress') {
      out(await s4Progress(dataRoot, workId)); return 0
    }
    if (action === 'report') {
      const report = await buildS4ContinuityReport(dataRoot, workId, { write: options['no-write'] !== true })
      out(report); return report.ok ? 0 : 1
    }
    throw new NovelForgeError('unknown-command', `未知 continuation 操作：${String(action)}`)
  }
  if (group === 'export') {
    const id = action === 'plan' ? rest[0] : rest[0]
    const work = await readWorkRecord(dataRoot, id)
    if (action === 'plan') {
      out(planExport(work, options.kind ?? 'fanqie_package')); return 0
    }
    if (action === 'fanqie' || action === 'public') {
      const content = await contentOption(options)
      const result = await buildFanqiePackage(work, content ?? '', { outDir: options.out })
      out({ ok: result.ok, kind: result.kind, skeleton: result.skeleton, outDir: result.outDir, manifest: result.manifest }); return 0
    }
    throw new NovelForgeError('unknown-command', `未知 export 操作：${String(action)}`)
  }
  if (group === 'backup') {
    switch (action) {
      case 'create': {
        const result = await createBackup(dataRoot, { kind: options.kind ?? 'manual', label: options.label })
        out({ ok: true, id: result.id, kind: result.kind, createdAt: result.createdAt, fileCount: result.fileCount }); return 0
      }
      case 'list':
        out(await listBackups(dataRoot)); return 0
      case 'verify':
        out(await verifyBackup(dataRoot, rest[0])); return 0
      case 'preview':
        out(await previewRestore(dataRoot, rest[0])); return 0
      case 'restore':
        out(await applyRestore(dataRoot, rest[0])); return 0
      default:
        throw new NovelForgeError('unknown-command', `未知 backup 操作：${String(action)}`)
    }
  }
  if (group === 'job') {
    switch (action) {
      case 'list': out(await listJobs(dataRoot)); return 0
      case 'get': out(await getJob(dataRoot, rest[0])); return 0
      case 'create': out(await createJob(dataRoot, { id: options.id, workId: options.work ?? rest[0], mode: options.mode })); return 0
      case 'start': out(await startJob(dataRoot, rest[0])); return 0
      case 'checkpoint': {
        const checkpoint = {}
        if (options.chapter !== undefined) checkpoint.chapter = options.chapter === 'null' ? null : intOption(options.chapter, '--chapter')
        if (options.batch !== undefined) checkpoint.batchIndex = intOption(options.batch, '--batch')
        if (options.note !== undefined) checkpoint.note = options.note
        out(await saveCheckpoint(dataRoot, rest[0], checkpoint)); return 0
      }
      case 'pause': out(await pauseJob(dataRoot, rest[0], options.reason ?? 'manual')); return 0
      case 'resume': out(await resumeJob(dataRoot, rest[0])); return 0
      case 'signal': {
        const signal = { code: options.code ?? rest[1] }
        if (options['retry-after-ms'] !== undefined) signal.providerRetryAfterMs = intOption(options['retry-after-ms'], '--retry-after-ms')
        out(await recordProviderSignal(dataRoot, rest[0], signal)); return 0
      }
      default:
        throw new NovelForgeError('unknown-command', `未知 job 操作：${String(action)}`)
    }
  }
  if (group === 'selftest') {
    out(await selftest()); return 0
  }
  throw new NovelForgeError('unknown-command', `未知命令：${String(group)} ${String(action ?? '')}`.trim())
}

/** No-model smoke using an isolated temp data root. */
export async function selftest() {
  const dir = await mkdtemp(join(tmpdir(), 'novel-forge-selftest-'))
  try {
    const a = await createWork(dir, { title: '原创新书冒烟', type: 'original_uploadable', content: '第一版' })
    const saved = await saveWork(dir, a.work.id, { content: '第二版', label: 'save' })
    const opened = await openWork(dir, a.work.id)
    if (opened.content !== '第二版') throw new Error('reopen mismatch')
    const rolled = await rollbackWork(dir, a.work.id, 1)
    if (rolled.content !== '第一版' || rolled.version !== 3) throw new Error('rollback mismatch')
    const b = await createWork(dir, { title: '私密续写冒烟', type: 'private_continuation_no_publish', content: '私密正文' })
    let denied = false
    try {
      await buildFanqiePackage(b.work, '私密正文', { outDir: join(dir, 'public-export') })
    } catch (error) {
      denied = error instanceof NovelForgeError && error.code === 'publication-forbidden'
    }
    if (!denied) throw new Error('private work public export was not rejected')
    const backup = await createBackup(dir, { label: 'selftest' })
    const verified = await verifyBackup(dir, backup.id)
    if (!verified.ok) throw new Error('backup verify failed')
    await applyRestore(dir, backup.id)
    const check = await verifyWork(dir, a.work.id)
    if (!check.ok) throw new Error('work verify after restore failed')
    const stub = new MethodStub()
    if (stub.implemented !== false) throw new Error('method stub must be unimplemented')
    return {
      ok: true, modelCalls: 0, work: a.work.id, savedVersion: saved.version, reopenedVersion: opened.version,
      rollbackVersion: rolled.version, privateTitle: b.work.title, privatePublicExportRejected: denied,
      backupId: backup.id, backupVerified: verified.ok, restored: true, methodStubImplemented: stub.implemented,
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code
  }).catch(error => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: toErrorPayload(error) }, null, 2)}\n`)
    process.exitCode = 2
  })
}
