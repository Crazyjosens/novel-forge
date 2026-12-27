export class NovelForgeError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'NovelForgeError'
    this.code = code
    this.details = details
  }
}

export function toErrorPayload(error) {
  if (error instanceof NovelForgeError) {
    return { code: `novel-forge/${error.code}`, message: error.message, details: error.details ?? {} }
  }
  return {
    code: 'novel-forge/internal',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}
