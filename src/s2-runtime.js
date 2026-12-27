/**
 * In-process S2 run control and a narrow localhost control route.
 *
 * The route exists because the extraction must run inside the DSH Host where
 * `ctx.llm` (and the already-configured default model/credentials) lives. It is
 * loopback-only and requires a random token in `.control/s2-route.token`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { NovelForgeError, toErrorPayload } from './errors.js'
import { DEFAULT_PRIVATE_WORK_ID } from './import.js'
import { controlDir } from './paths.js'
import { preflightS2, runS2Extraction } from './s2-extraction.js'
import {
  addHistory, nowIso, readState, summarizeState, writeState,
} from './s2-store.js'
import { verifyS2 } from './s2-verify.js'

const activeRuns = new Map()
export const S2_ROUTE_PATH = '/novel-forge/s2'
export const S2_ROUTE_TOKEN_REL = 's2-route.token'

function runKey(dataRoot, workId) {
  return `${dataRoot}\u0000${workId}`
}

export function s2RouteTokenFile(dataRoot) {
  return join(controlDir(dataRoot), S2_ROUTE_TOKEN_REL)
}

export async function ensureS2RouteToken(dataRoot) {
  const file = s2RouteTokenFile(dataRoot)
  try {
    const existing = (await readFile(file, 'utf8')).trim()
    if (existing.length >= 32) return existing
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await mkdir(controlDir(dataRoot), { recursive: true })
  const token = randomBytes(24).toString('hex')
  await writeFileAtomic(file, `${token}\n`, { encoding: 'utf8' })
  return token
}

async function readToken(dataRoot) {
  return (await readFile(s2RouteTokenFile(dataRoot), 'utf8')).trim()
}

async function selectionOf(runtime) {
  if (!runtime || typeof runtime.getSelection !== 'function') {
    throw new NovelForgeError('llm-selection-unavailable', '无法读取 DSH 当前默认模型；不会自行选择或切换模型。')
  }
  let selection
  try {
    selection = await runtime.getSelection()
  } catch (error) {
    throw new NovelForgeError('llm-selection-unavailable', `读取 DSH 当前默认模型失败：${error.message}`)
  }
  if (!selection || typeof selection.provider !== 'string' || !selection.provider ||
      typeof selection.model !== 'string' || !selection.model) {
    throw new NovelForgeError('llm-selection-unavailable', 'DSH 当前没有可用的默认模型；不自行选择或切换模型。')
  }
  return { provider: selection.provider, model: selection.model }
}

function runtimeErrorRecord(error) {
  return {
    code: error?.code ?? 's2-error',
    message: error instanceof Error ? error.message : String(error),
    llmCode: error?.llmCode ?? null,
  }
}

async function persistUnexpectedRunError(dataRoot, workId, error) {
  try {
    const state = await readState(dataRoot, workId)
    if (!state) return
    state.status = error?.code === 'llm-quota' ? 'paused'
      : error?.code === 'llm-rate-limit' ? 'paused' : 'paused'
    state.pauseReason = error?.code === 'llm-quota' ? 'quota'
      : error?.code === 'llm-rate-limit' ? 'rate_limit' : 'error'
    state.lastError = runtimeErrorRecord(error)
    addHistory(state, 'run-error', runtimeErrorRecord(error))
    await writeState(dataRoot, workId, state)
  } catch {
    // The start/status route still reports the in-memory error.
  }
}

export async function startS2Run(options) {
  const { dataRoot, workId, runtime, batchSize, maxTokens } = options
  const key = runKey(dataRoot, workId)
  if (activeRuns.has(key)) {
    return { started: false, alreadyRunning: true, state: summarizeState(await readState(dataRoot, workId)) }
  }
  if (!runtime || typeof runtime.getLlm !== 'function' || !runtime.getLlm()) {
    throw new NovelForgeError('llm-unavailable', '当前 DSH 宿主没有可用的 llm 服务，S2 不能调用模型。')
  }
  const selection = await selectionOf(runtime)
  const preflight = await preflightS2({
    dataRoot, workId, provider: selection.provider, model: selection.model, batchSize, maxTokens,
  })
  if (preflight.state.status === 'completed') {
    return { started: false, alreadyCompleted: true, state: summarizeState(preflight.state) }
  }
  const pause = { requested: false }
  const abort = new AbortController()
  const entry = {
    key, dataRoot, workId, startedAt: nowIso(), pause, abort, promise: null, error: null,
  }
  entry.promise = (async () => {
    try {
      return await runS2Extraction({
        dataRoot, workId, llm: runtime.getLlm(), provider: selection.provider, model: selection.model,
        batchSize, maxTokens, signal: abort.signal, pauseRequested: () => pause.requested,
      })
    } catch (error) {
      entry.error = runtimeErrorRecord(error)
      await persistUnexpectedRunError(dataRoot, workId, error)
      return null
    } finally {
      activeRuns.delete(key)
    }
  })()
  activeRuns.set(key, entry)
  return { started: true, alreadyRunning: false, state: summarizeState(preflight.state) }
}

export function pauseS2Run(dataRoot, workId) {
  const entry = activeRuns.get(runKey(dataRoot, workId))
  if (!entry) return false
  entry.pause.requested = true
  return true
}

export async function s2RunStatus(dataRoot, workId) {
  const state = await readState(dataRoot, workId)
  const entry = activeRuns.get(runKey(dataRoot, workId))
  return {
    workId,
    runningInProcess: Boolean(entry),
    runtimeError: entry?.error ?? null,
    state: summarizeState(state),
  }
}

export async function waitForS2Run(dataRoot, workId) {
  const entry = activeRuns.get(runKey(dataRoot, workId))
  if (!entry) return null
  return entry.promise
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res, status, value) {
  const body = `${JSON.stringify(value, null, 2)}\n`
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw new NovelForgeError('request-too-large', 'S2 控制请求体过大。')
    chunks.push(chunk)
  }
  if (bytes === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not-object')
    return value
  } catch {
    throw new NovelForgeError('invalid-json-body', 'S2 控制请求体不是 JSON 对象。')
  }
}

/**
 * Handler for `webServer.register({kind:'prefix', path:'/novel-forge/s2'})`.
 * Exported so the auth and action surface can be tested without a listener.
 */
export async function handleS2Route(req, res, runtime) {
  try {
    if (!isLoopback(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: { code: 'novel-forge/local-only', message: '仅允许本机回环地址调用 S2 控制路由。' } })
      return
    }
    const dataRoot = runtime.getDataRoot()
    const expected = await ensureS2RouteToken(dataRoot)
    const auth = typeof req.headers?.authorization === 'string' ? req.headers.authorization : ''
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    const supplied = (typeof req.headers?.['x-novel-forge-token'] === 'string' ? req.headers['x-novel-forge-token'] : '') || bearer
    if (!safeEqual(supplied, expected)) {
      sendJson(res, 401, { ok: false, error: { code: 'novel-forge/unauthorized', message: '缺少正确的 S2 本地控制令牌。' } })
      return
    }
    const url = new URL(req.url ?? S2_ROUTE_PATH, 'http://127.0.0.1')
    const action = url.pathname === S2_ROUTE_PATH || url.pathname === `${S2_ROUTE_PATH}/`
      ? (req.method === 'GET' ? 'status' : null)
      : url.pathname === `${S2_ROUTE_PATH}/start` ? 'start'
        : url.pathname === `${S2_ROUTE_PATH}/pause` ? 'pause'
          : url.pathname === `${S2_ROUTE_PATH}/verify` ? 'verify'
            : url.pathname === `${S2_ROUTE_PATH}/status` && req.method === 'GET' ? 'status' : null
    if (action === null) {
      sendJson(res, 405, { ok: false, error: { code: 'novel-forge/method-not-allowed', message: '不支持的 S2 控制动作/方法。' } })
      return
    }
    if (action !== 'status' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'novel-forge/method-not-allowed', message: '该 S2 动作只接受 POST。' } })
      return
    }
    const body = action === 'status' ? {} : await readJsonBody(req)
    const workId = typeof url.searchParams.get('workId') === 'string'
      ? url.searchParams.get('workId') : (typeof body.workId === 'string' ? body.workId : DEFAULT_PRIVATE_WORK_ID)
    if (action === 'status') {
      sendJson(res, 200, { ok: true, value: await s2RunStatus(dataRoot, workId) })
      return
    }
    if (action === 'start') {
      throw new NovelForgeError('task-authorization-required', 'S2 model tasks are disabled until a verified V2 budget is available.')
    }
    if (action === 'pause') {
      const requested = pauseS2Run(dataRoot, workId)
      sendJson(res, 200, {
        ok: true, value: { pauseRequested: requested, status: await s2RunStatus(dataRoot, workId) },
      })
      return
    }
    if (action === 'verify') {
      const report = await verifyS2(dataRoot, workId, {
        writeReport: true,
        seed: typeof body.seed === 'string' && /^[0-9a-f]{8,64}$/i.test(body.seed) ? body.seed : undefined,
      })
      sendJson(res, 200, { ok: true, value: report })
      return
    }
  } catch (error) {
    sendJson(res, error instanceof NovelForgeError ? 400 : 500, { ok: false, error: toErrorPayload(error) })
  }
}

export function createS2Route(runtime) {
  return {
    kind: 'prefix',
    path: S2_ROUTE_PATH,
    auth: 'anonymous',
    handler: (req, res) => handleS2Route(req, res, runtime),
  }
}

export async function readS2RouteToken(dataRoot) {
  return readToken(dataRoot)
}

