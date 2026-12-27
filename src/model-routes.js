/**
 * V2.4 model routing. The DSH selection is always the default; the author may
 * optionally pin a model for a stage (or a fallback route) after confirming
 * that the host can enumerate and accept explicit provider/model ids.
 *
 * Routes are plain serializable objects. Every task snapshots the routes it
 * was confirmed with, so changing settings later never changes a running task.
 */
import { NovelForgeError } from './errors.js'

export const MODEL_ROUTE_SETTING_KEYS = Object.freeze([
  'modelDefault', 'modelPlan', 'modelDraft', 'modelReview', 'modelFallback',
])

export function parseRouteRef(text) {
  if (text === null || text === undefined) return null
  if (typeof text !== 'string') throw new NovelForgeError('invalid-model-route', '模型路由必须是 provider/model 字符串。')
  const value = text.trim()
  if (value === '') return null
  const cut = value.indexOf('/')
  if (cut <= 0 || cut === value.length - 1) {
    throw new NovelForgeError('invalid-model-route', `模型路由格式无效：${value}（应为 provider/model）。`)
  }
  return { provider: value.slice(0, cut), model: value.slice(cut + 1) }
}

export function formatRoute(route) {
  return route && route.provider && route.model ? `${route.provider}/${route.model}` : ''
}

export function sameRoute(left, right) {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model)
}

function copyRoute(route) {
  return route ? { provider: route.provider, model: route.model } : null
}

/**
 * Resolve the effective routes for a new task. Empty per-stage settings (and
 * an empty modelDefault) follow the current DSH selection, never a stale
 * archive or an earlier task's frozen model.
 */
export function resolveStageRoutes(settings, selection) {
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string' ||
      !selection.provider || !selection.model) {
    throw new NovelForgeError('llm-selection-unavailable', '无法读取 DSH 当前默认模型；不会自行选择或切换模型。')
  }
  const base = parseRouteRef(settings?.modelDefault) ?? copyRoute(selection)
  const pick = key => parseRouteRef(settings?.[key]) ?? copyRoute(base)
  const plan = pick('modelPlan')
  const draft = pick('modelDraft')
  const review = pick('modelReview')
  const fallback = parseRouteRef(settings?.modelFallback)
  return {
    default: copyRoute(base),
    plan,
    draft,
    review,
    fact: copyRoute(review),
    patch: copyRoute(draft),
    ...(fallback ? { fallback: copyRoute(fallback) } : {}),
  }
}

/** Map a prompt tag to the route stage name used by resolveStageRoutes. */
export function stageOfTag(tag) {
  switch (tag) {
    case '[S3-ARC-PLAN]': return 'plan'
    case '[S3-DRAFT]': return 'draft'
    case '[S3-REVIEW]': return 'review'
    case '[S3-FACT-UPDATE]': return 'fact'
    case '[S3-PATCH]': return 'patch'
    default: return 'default'
  }
}

export function stageOfMessages(messages) {
  const tag = typeof messages?.system === 'string'
    ? messages.system.match(/\[S3-[A-Z-]+\]/)?.[0] ?? null : null
  return stageOfTag(tag)
}

function normaliseRoute(route) {
  if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string' ||
      !route.provider || !route.model) return null
  return { provider: route.provider, model: route.model }
}

/**
 * Pick the primary route for one call from a task snapshot. Old tasks without
 * `routes` keep working with their single provider/model pair.
 */
export function routeForStage(routes, stage, legacy = {}) {
  const source = routes && typeof routes === 'object' ? routes : null
  const primary = normaliseRoute(source?.[stage]) ?? normaliseRoute(source?.default) ??
    normaliseRoute(legacy)
  if (!primary) {
    throw new NovelForgeError('llm-selection-unavailable', '当前任务没有可用的模型路由。')
  }
  const fallback = normaliseRoute(source?.fallback)
  return {
    stage,
    primary,
    fallback: fallback && !sameRoute(fallback, primary) ? fallback : null,
  }
}

/** Validate a task snapshot's routes (used when accepting an authorization). */
export function sanitizeRoutes(routes) {
  if (routes === undefined || routes === null) return undefined
  if (typeof routes !== 'object' || Array.isArray(routes)) {
    throw new NovelForgeError('task-authorization-required', '任务模型路由无效。')
  }
  const out = {}
  for (const key of ['default', 'plan', 'draft', 'review', 'fact', 'patch', 'fallback']) {
    if (routes[key] === undefined || routes[key] === null) continue
    const route = normaliseRoute(routes[key])
    if (!route) throw new NovelForgeError('task-authorization-required', `任务模型路由 ${key} 无效。`)
    out[key] = route
  }
  if (!out.default && !out.draft) {
    throw new NovelForgeError('task-authorization-required', '任务模型路由缺少默认/正文模型。')
  }
  return out
}

/**
 * Enumerate the actual models the running DSH host advertises. Returns
 * { enumerable: false } when the host API does not expose enumeration; never
 * fabricates a list.
 */
export async function listModelCatalog(llm) {
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { enumerable: false, providers: [], models: [], errors: [] }
  }
  let providers = []
  try {
    providers = (llm.listProviders() ?? []).map(item => ({
      id: String(item?.id ?? ''), name: String(item?.name ?? item?.id ?? ''),
    })).filter(item => item.id)
  } catch (error) {
    return { enumerable: false, providers: [], models: [], errors: [{ provider: null, error: error?.message ?? String(error) }] }
  }
  const models = []
  const errors = []
  for (const provider of providers.slice(0, 50)) {
    try {
      const listed = await llm.listModels(provider.id)
      for (const model of Array.isArray(listed) ? listed : []) {
        if (!model || typeof model.id !== 'string' || !model.id) continue
        models.push({
          provider: provider.id,
          id: model.id,
          name: typeof model.name === 'string' && model.name ? model.name : model.id,
          ...(typeof model.description === 'string' && model.description ? { description: model.description } : {}),
        })
        if (models.length >= 2000) break
      }
    } catch (error) {
      errors.push({ provider: provider.id, error: error?.message ?? String(error) })
    }
    if (models.length >= 2000) break
  }
  return { enumerable: true, providers, models, errors }
}
