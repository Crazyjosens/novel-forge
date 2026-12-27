import { readFile } from 'node:fs/promises'
import { writeJsonAtomic } from './atomic-write.js'
import { NovelForgeError } from './errors.js'
import { withDataLock } from './lock.js'
import { settingsFile } from './paths.js'
import { recoverTransactions } from './transaction.js'

export const DEFAULT_SETTINGS = Object.freeze({
  authorName: '',
  checkEveryChapters: 20,
  writingOptimization: true,
  // V2.4 personal budget defaults. These are defaults for new tasks; a task
  // snapshots its own values when the author confirms the preview.
  budgetMaxCalls: 8,
  budgetMaxOutputTokens: 16000,
  budgetMaxRetries: 1,
  // Empty means "follow the current DSH model". A non-empty value is an
  // explicit provider/model route chosen by the author in settings.
  modelDefault: '',
  modelPlan: '',
  modelDraft: '',
  modelReview: '',
  modelFallback: '',
  quotaPausePolicy: 'pause_on_quota',
  autoPublish: false,
  methodStubEnabled: false,
})

export const BUDGET_LIMITS = Object.freeze({
  maxCalls: [1, 100],
  maxOutputTokens: [256, 64000],
  maxRetries: [0, 5],
})

const ALLOWED_KEYS = new Set([
  'authorName', 'checkEveryChapters', 'writingOptimization',
  'budgetMaxCalls', 'budgetMaxOutputTokens', 'budgetMaxRetries',
  'modelDefault', 'modelPlan', 'modelDraft', 'modelReview', 'modelFallback',
])

function validateModelRoute(key, value) {
  if (typeof value !== 'string') {
    throw new NovelForgeError('invalid-settings', `${key} 必须为空（跟随 DSH 当前模型）或 provider/model 字符串。`)
  }
  const text = value.trim()
  if (text === '') return ''
  const cut = text.indexOf('/')
  if (cut <= 0 || cut === text.length - 1 || /\s/.test(text)) {
    throw new NovelForgeError('invalid-settings', `${key} 必须是 provider/model 格式，例如 deepseek-official/deepseek-flash。`)
  }
  return text
}

function validateSettings(value, defaults) {
  const merged = { ...defaults, ...value }
  if (typeof merged.authorName !== 'string' || merged.authorName.length > 80) {
    throw new NovelForgeError('invalid-settings', 'authorName 必须是不超过 80 字的字符串。')
  }
  if (!Number.isInteger(merged.checkEveryChapters) || merged.checkEveryChapters < 1 || merged.checkEveryChapters > 100) {
    throw new NovelForgeError('invalid-settings', 'checkEveryChapters 必须是 1–100 的整数。')
  }
  if (typeof merged.writingOptimization !== 'boolean') {
    throw new NovelForgeError('invalid-settings', 'writingOptimization 必须是布尔值。')
  }
  for (const [key, [min, max]] of [
    ['budgetMaxCalls', BUDGET_LIMITS.maxCalls],
    ['budgetMaxOutputTokens', BUDGET_LIMITS.maxOutputTokens],
    ['budgetMaxRetries', BUDGET_LIMITS.maxRetries],
  ]) {
    const value = merged[key]
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new NovelForgeError('invalid-settings', `${key} 必须是 ${min}–${max} 的整数。`)
    }
  }
  for (const key of ['modelDefault', 'modelPlan', 'modelDraft', 'modelReview', 'modelFallback']) {
    merged[key] = validateModelRoute(key, merged[key] ?? '')
  }
  // Non-negotiable S0 policies: never silently changed by settings input.
  merged.quotaPausePolicy = DEFAULT_SETTINGS.quotaPausePolicy
  merged.autoPublish = false
  merged.methodStubEnabled = false
  return merged
}

export async function getSettings(dataRoot) {
  let stored = {}
  try {
    stored = JSON.parse(await readFile(settingsFile(dataRoot), 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (error instanceof SyntaxError) throw new NovelForgeError('corrupt-settings', 'settings.json 不是合法 JSON。')
      throw error
    }
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    throw new NovelForgeError('corrupt-settings', 'settings.json 不是对象。')
  }
  return validateSettings(stored, DEFAULT_SETTINGS)
}

export async function updateSettings(dataRoot, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new NovelForgeError('invalid-settings', '设置补丁必须是对象。')
  }
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new NovelForgeError('invalid-settings', `不可通过设置修改：${key}`)
    }
  }
  return withDataLock(dataRoot, { purpose: 'settings update' }, async () => {
    await recoverTransactions(dataRoot)
    const current = await getSettings(dataRoot)
    const next = validateSettings({ ...current, ...patch }, DEFAULT_SETTINGS)
    await writeJsonAtomic(settingsFile(dataRoot), next)
    return next
  })
}
