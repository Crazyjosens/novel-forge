/**
 * Work types and the hard publication guard.
 *
 * private_continuation_no_publish is private-only: every public export or
 * upload-package entry point rejects it before touching the filesystem. There
 * is no override flag. original_uploadable may use the S0 export skeleton;
 * real Fanqie packaging and format preflight arrive in S5.
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { assertNotLegacyTarget } from './paths.js'

export const WORK_TYPES = Object.freeze({
  PRIVATE_CONTINUATION_NO_PUBLISH: 'private_continuation_no_publish',
  ORIGINAL_UPLOADABLE: 'original_uploadable',
})

export const WORK_TYPE_VALUES = Object.freeze(Object.values(WORK_TYPES))

export const EXPORT_KINDS = Object.freeze({
  PRIVATE_BACKUP: 'private_backup',
  FANQIE_PACKAGE: 'fanqie_package',
  TOMATO_PACKAGE: 'tomato_package',
  PUBLIC_EXPORT: 'public_export',
  PUBLIC_UPLOAD: 'public_upload',
})

export const PUBLIC_EXPORT_KINDS = Object.freeze([
  EXPORT_KINDS.FANQIE_PACKAGE,
  EXPORT_KINDS.TOMATO_PACKAGE,
  EXPORT_KINDS.PUBLIC_EXPORT,
  EXPORT_KINDS.PUBLIC_UPLOAD,
])

const PUBLIC_KIND_SET = new Set(PUBLIC_EXPORT_KINDS)
const ALL_KIND_SET = new Set(Object.values(EXPORT_KINDS))

export class PublicationError extends NovelForgeError {
  constructor(code, message, details = {}) {
    super(code, message, details)
    this.name = 'PublicationError'
  }
}

export function assertWorkType(type) {
  if (!WORK_TYPE_VALUES.includes(type)) {
    throw new PublicationError('invalid-work-type', `未知作品类型：${String(type)}`, { type: String(type), allowed: WORK_TYPE_VALUES })
  }
  return type
}

export function isValidWorkType(type) {
  return WORK_TYPE_VALUES.includes(type)
}

export function isPublicExportKind(kind) {
  return PUBLIC_KIND_SET.has(kind)
}

/**
 * The single decision point for export permission. Public kinds require the
 * original_uploadable type; unknown types and kinds are always rejected.
 */
export function assertExportAllowed(work, kind) {
  if (!work || typeof work !== 'object') {
    throw new PublicationError('invalid-work', '缺少作品对象，无法判断导出权限。')
  }
  let workType
  try {
    workType = assertWorkType(work.type)
  } catch (error) {
    if (error instanceof PublicationError) {
      throw new PublicationError('invalid-work-type', `作品类型不合法，拒绝导出：${String(work.type)}`, { workType: String(work.type), kind })
    }
    throw error
  }
  if (!ALL_KIND_SET.has(kind)) {
    throw new PublicationError('unsupported-export-kind', `未知导出类型：${String(kind)}`, { kind: String(kind) })
  }
  if (PUBLIC_KIND_SET.has(kind) && workType !== WORK_TYPES.ORIGINAL_UPLOADABLE) {
    throw new PublicationError(
      'publication-forbidden',
      'private_continuation_no_publish 作品禁止公开导出与生成番茄上架包（仅可私下续写与本地备份）。',
      { workId: work.id ?? null, workType, kind },
    )
  }
  return true
}

export function planExport(work, kind) {
  assertExportAllowed(work, kind)
  if (isPublicExportKind(kind)) {
    return {
      workId: work.id ?? null,
      workType: work.type,
      kind,
      allowed: true,
      status: 'skeleton-only',
      note: 'S0 仅提供原创新书的番茄包导出骨架；正式格式预检与完整上架包在 S5 实现。',
      plannedFiles: ['fanqie-package.json', 'chapters/0001.txt'],
    }
  }
  return {
    workId: work.id ?? null,
    workType: work.type,
    kind,
    allowed: true,
    status: 'private-only',
    note: '私密作品只允许私下使用；本地备份请使用 backup 接口。',
  }
}

/**
 * S0 Fanqie-package skeleton. The guard runs before any path or content work,
 * so a private-continuation work cannot create an output directory here.
 */
export async function buildFanqiePackage(work, chaptersOrContent, options = {}) {
  assertExportAllowed(work, EXPORT_KINDS.FANQIE_PACKAGE)
  if (typeof options.outDir !== 'string' || options.outDir.trim() === '') {
    throw new NovelForgeError('invalid-export-target', '需要指定导出目录 outDir。')
  }
  const outDir = assertNotLegacyTarget(options.outDir)
  const chapters = Array.isArray(chaptersOrContent)
    ? chaptersOrContent
    : [{ title: '第一章', content: typeof chaptersOrContent === 'string' ? chaptersOrContent : '' }]
  if (chapters.length === 0) throw new NovelForgeError('empty-export', '没有可导出的章节内容。')
  await mkdir(join(outDir, 'chapters'), { recursive: true })
  const manifest = {
    format: 'novel-forge/fanqie-skeleton-v0',
    skeleton: true,
    status: 's0-skeleton-not-for-upload',
    workId: work.id ?? null,
    title: work.title ?? '',
    workType: work.type,
    chapterCount: chapters.length,
    createdAt: new Date().toISOString(),
    note: 'S0 导出骨架，不含番茄正式格式预检，也不是可直接上传的完整上架包。',
  }
  await writeJsonAtomic(join(outDir, 'fanqie-package.json'), manifest)
  for (let index = 0; index < chapters.length; index += 1) {
    const chapter = chapters[index] ?? {}
    const name = `chapters/${String(index + 1).padStart(4, '0')}.txt`
    const header = typeof chapter.title === 'string' && chapter.title !== '' ? `${chapter.title}\n\n` : ''
    await writeFileAtomic(join(outDir, ...name.split('/')), `${header}${String(chapter.content ?? '')}\n`)
  }
  return { ok: true, kind: EXPORT_KINDS.FANQIE_PACKAGE, skeleton: true, outDir, manifest }
}

export const generateFanqiePackage = buildFanqiePackage
export const buildTomatoPackage = buildFanqiePackage

export async function exportWork(work, kind, options = {}) {
  assertExportAllowed(work, kind)
  if (kind === EXPORT_KINDS.PRIVATE_BACKUP) {
    return { ok: true, kind, privateOnly: true, note: '请使用备份接口创建本地私密备份。' }
  }
  return buildFanqiePackage(work, options.content ?? options.chapters ?? '', options)
}
