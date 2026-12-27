/**
 * Fixed layout and path guards for novel-forge.
 *
 * The plugin package lives at <workspace>/novel-forge and its default data root
 * is the sibling <workspace>/novel-forge-data. Nothing in this module (or any
 * other module in this package) may target a legacy plugin directory, a legacy
 * novel project, or the legacy .dsh/novel-materials store for writing.
 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NovelForgeError } from './errors.js'

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_WORKSPACE_ROOT = dirname(PACKAGE_ROOT)
export const DEFAULT_DATA_DIR_NAME = 'novel-forge-data'

export const CONTROL_REL = '.control'
export const WORKSPACES_REL = 'works'
export const JOBS_REL = 'jobs'
export const SETTINGS_REL = 'settings.json'

export function workspaceRoot() {
  const fromEnv = process.env.NOVEL_FORGE_WORKSPACE
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return resolve(fromEnv)
  return DEFAULT_WORKSPACE_ROOT
}

const isolatedCopy = basename(PACKAGE_ROOT) === 'novel-forge-r1b-dev'
const formalData = join(DEFAULT_WORKSPACE_ROOT, DEFAULT_DATA_DIR_NAME)
export function defaultDataRoot() {
  return join(workspaceRoot(), isolatedCopy ? 'novel-forge-r1b-dev-data' : DEFAULT_DATA_DIR_NAME)
}

function legacyName(envName, fallback) {
  const value = process.env[envName]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function normalizeForCompare(value) {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isInside(parent, child) {
  const p = normalizeForCompare(parent)
  const c = normalizeForCompare(child)
  if (p === c) return true
  const rel = relative(p, c)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function realIfExists(value) {
  try {
    return realpathSync.native(value)
  } catch {
    return null
  }
}

/** Paths that novel-forge must never write into. */
export function legacyTargets(root = workspaceRoot()) {
  return {
    legacyPluginDir: join(root, legacyName('NOVEL_FORGE_LEGACY_PLUGIN_DIR', 'legacy-plugin')),
    legacyNovelProject: join(root, legacyName('NOVEL_FORGE_LEGACY_NOVEL_DIR', 'legacy-novel-project')),
    legacyMaterials: join(root, '.dsh', 'novel-materials'),
    originalBook: join(root, legacyName('NOVEL_FORGE_LEGACY_SOURCE_FILE', 'original-source.txt')),
    packageRoot: PACKAGE_ROOT,
    workspaceRoot: root,
  }
}

export function assertNotLegacyTarget(target) {
  const resolved = resolve(target)
  if (isolatedCopy && (isInside(formalData, resolved) || isInside(formalData, realIfExists(resolved) ?? resolved))) throw new NovelForgeError('r1b-formal-data-forbidden', '隔离副本禁止使用正式数据目录。')
  const legacy = legacyTargets()
  const candidates = [resolved]
  const real = realIfExists(resolved)
  if (real) candidates.push(real)
  if (candidates.some(candidate => normalizeForCompare(candidate) === normalizeForCompare(legacy.originalBook))) {
    throw new NovelForgeError('legacy-target-forbidden', '禁止把原书文件当作可写数据路径。')
  }
  for (const candidate of candidates) {
    if (isInside(legacy.legacyPluginDir, candidate)) {
      throw new NovelForgeError('legacy-target-forbidden', '禁止写入旧插件目录。')
    }
    if (isInside(legacy.legacyNovelProject, candidate)) {
      throw new NovelForgeError('legacy-target-forbidden', '禁止写入旧续写作品目录。')
    }
    if (isInside(legacy.legacyMaterials, candidate)) {
      throw new NovelForgeError('legacy-target-forbidden', '禁止写入旧素材数据目录。')
    }
    if (isInside(legacy.packageRoot, candidate)) {
      throw new NovelForgeError('legacy-target-forbidden', '数据目录不能放在 novel-forge 插件包内。')
    }
  }
  if (normalizeForCompare(resolved) === normalizeForCompare(legacy.workspaceRoot)) {
    throw new NovelForgeError('legacy-target-forbidden', '数据目录不能直接使用工作区根目录。')
  }
  return resolved
}

/**
 * Resolve the independent data root. Precedence: explicit option > env > default.
 * The legacy plugin / novel project directories are always rejected.
 */
export function resolveDataRoot(options = {}) {
  const explicit = options.dataDir ?? options.dataRoot
  const fromEnv = process.env.NOVEL_FORGE_DATA_DIR
  let candidate
  if (typeof explicit === 'string' && explicit.trim() !== '') candidate = explicit.trim()
  else if (typeof fromEnv === 'string' && fromEnv.trim() !== '') candidate = fromEnv.trim()
  else candidate = defaultDataRoot()
  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = join(homedir(), candidate.slice(2))
  }
  return assertNotLegacyTarget(candidate)
}

export function controlDir(dataRoot) {
  return join(dataRoot, CONTROL_REL)
}

export function lockDir(dataRoot) {
  return join(dataRoot, CONTROL_REL, 'lock')
}

export function journalDir(dataRoot) {
  return join(dataRoot, CONTROL_REL, 'journal')
}

export function backupsDir(dataRoot) {
  return join(dataRoot, CONTROL_REL, 'backups')
}

export function worksDir(dataRoot) {
  return join(dataRoot, WORKSPACES_REL)
}

export function jobsDir(dataRoot) {
  return join(dataRoot, JOBS_REL)
}

export function settingsFile(dataRoot) {
  return join(dataRoot, SETTINGS_REL)
}

export function workDir(dataRoot, workId) {
  if (isolatedCopy && isInside(formalData, dataRoot)) throw new NovelForgeError('r1b-formal-data-forbidden', '隔离副本禁止正式作品。')
  assertSafeId(workId, 'workId')
  return resolveInside(worksDir(dataRoot), workId)
}

export function workFile(dataRoot, workId) {
  return join(workDir(dataRoot, workId), 'work.json')
}

export function versionsDir(dataRoot, workId) {
  return join(workDir(dataRoot, workId), 'versions')
}

export function versionRel(version) {
  return `versions/v${String(version).padStart(6, '0')}.md`
}

export function versionFileName(version) {
  return `v${String(version).padStart(6, '0')}.md`
}

export function jobDir(dataRoot, jobId) {
  return join(jobsDir(dataRoot), jobId)
}

export const SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/

export function assertSafeId(value, label = 'id') {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value)) {
    throw new NovelForgeError('invalid-id', `${label} 不合法：只允许小写字母、数字、下划线和连字符，长度 2–64。`, { value: String(value) })
  }
  return value
}

/**
 * Resolve a relative path inside a root and reject escape attempts.
 * `outside` is returned unchanged for code that expects an absolute candidate.
 */
export function resolveInside(root, relPath) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) {
    throw new NovelForgeError('invalid-path', '路径不能为空。')
  }
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('\\\\')) {
    throw new NovelForgeError('path-escape', `只允许数据目录内的相对路径：${relPath}`)
  }
  const normalized = relPath.replaceAll('\\', '/')
  const parts = normalized.split('/')
  if (parts.some(part => part === '..' || part === '.' || part === '')) {
    throw new NovelForgeError('path-escape', `路径包含非法片段：${relPath}`)
  }
  const target = resolve(root, ...parts)
  if (!isInside(root, target)) {
    throw new NovelForgeError('path-escape', `路径越出数据目录：${relPath}`)
  }
  if (normalizeForCompare(target) === normalizeForCompare(root)) {
    throw new NovelForgeError('path-escape', '目标不能是数据根目录本身。')
  }
  const actualRoot = realIfExists(root) ?? resolve(root)
  let ancestor = target
  while (ancestor !== resolve(root)) {
    const actual = realIfExists(ancestor)
    const expected = resolve(actualRoot, relative(resolve(root), ancestor))
    if (actual && normalizeForCompare(actual) !== normalizeForCompare(expected)) throw new NovelForgeError('path-escape', '禁止数据域中的重定向链接。')
    ancestor = dirname(ancestor)
  }
  return target
}

export function toRelative(root, target) {
  const rel = relative(root, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new NovelForgeError('path-escape', '路径不在数据目录内。')
  }
  return rel.split(sep).join('/')
}

export function formatLayout(dataRoot) {
  const root = resolveDataRoot({ dataDir: dataRoot })
  return {
    packageRoot: PACKAGE_ROOT,
    workspaceRoot: workspaceRoot(),
    dataRoot: root,
    workTypesPath: join(root, 'works'),
    jobsPath: join(root, 'jobs'),
    settingsPath: settingsFile(root),
    controlPath: controlDir(root),
    lockPath: lockDir(root),
    journalPath: journalDir(root),
    backupsPath: backupsDir(root),
    legacyTargets: Object.fromEntries(Object.entries(legacyTargets()).map(([key, value]) => [key, value])),
  }
}
