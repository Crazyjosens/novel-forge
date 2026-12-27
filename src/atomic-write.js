/**
 * Durable atomic file replacement (adapted from a proven atomic-replace pattern).
 *
 * The only commit operation is rename of a fully written, fsynced temp file.
 * There is deliberately no truncating writeFile(target) fallback: if the final
 * rename cannot complete, the original target stays untouched.
 */
import { randomUUID } from 'node:crypto'
import { assertWriteGuard } from './write-guard.js'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
const IGNORED_DIRECTORY_SYNC = new Set(['EPERM', 'EISDIR', 'EBADF', 'EINVAL', 'ENOTSUP', 'ENOSYS'])

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function fsyncDirectory(directory) {
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch (error) {
    if (!error || typeof error !== 'object' || !IGNORED_DIRECTORY_SYNC.has(error.code)) throw error
  } finally {
    if (handle) await handle.close().catch(() => undefined)
  }
}

export async function writeFileDurable(file, data, options = {}) {
  await mkdir(dirname(file), { recursive: true })
  const handle = await open(file, 'w')
  try {
    await handle.writeFile(data, options.encoding ? { encoding: options.encoding } : undefined)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function writeFileAtomic(file, data, options = {}) {
  const directory = dirname(file)
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  const encoding = options.encoding || 'utf8'
  const retries = Number.isInteger(options.retries) ? Math.max(0, options.retries) : 8
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(1, options.retryDelayMs) : 12
  let handle
  try {
    handle = await open(temporary, 'wx')
    await handle.writeFile(data, { encoding })
    await handle.sync()
    await handle.close()
    handle = undefined
    let lastError
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        await assertWriteGuard()
        await rename(temporary, file)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        if (!error || typeof error !== 'object' || !RETRYABLE_RENAME.has(error.code) || attempt === retries) throw error
        await sleep(retryDelayMs * (attempt + 1))
      }
    }
    if (lastError) throw lastError
    await fsyncDirectory(directory)
    return file
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function writeJsonAtomic(file, value, options = {}) {
  return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', ...options })
}
