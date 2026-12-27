/**
 * MethodStub: second-phase apprentice (C) placeholder.
 *
 * S0 intentionally implements no learning. Empty method lists are always
 * accompanied by implemented:false, and any non-empty methodRefs are rejected so
 * an empty store can never masquerade as learned knowledge.
 */
import { NovelForgeError } from './errors.js'

export const METHOD_STUB_PHASE = 'phase-2-apprentice'

export const METHOD_REF_FIELDS = Object.freeze(['methodId', 'sourceId', 'chapter', 'weight'])

export class MethodStub {
  constructor() {
    this.implemented = false
    this.phase = METHOD_STUB_PHASE
    this.learningEnabled = false
    this.methods = Object.freeze([])
    this.note = '学徒 C 属第二期；S0 只保留接口，不实现拆书、导入或方法学习。'
  }

  status() {
    return {
      implemented: this.implemented,
      phase: this.phase,
      learningEnabled: this.learningEnabled,
      methodCount: 0,
      note: this.note,
    }
  }

  listMethods() {
    return { implemented: false, methods: [], note: this.note }
  }

  learn() {
    throw new NovelForgeError('method-not-implemented', '学徒 C 属第二期，本版本不实现方法学习。')
  }

  buildContextRefs() {
    return { implemented: false, refs: [], note: this.note }
  }
}

export function createMethodStub() {
  return new MethodStub()
}

/** Only the empty placeholder is valid in S0; unresolved refs are refused. */
export function validateMethodRefs(refs) {
  if (refs === undefined || refs === null) return []
  if (!Array.isArray(refs)) throw new NovelForgeError('invalid-method-refs', 'methodRefs 必须是数组。')
  if (refs.length > 0) {
    throw new NovelForgeError('method-refs-unavailable', 'S0 不提供学徒方法库，methodRefs 只能为空占位。', { count: refs.length })
  }
  return []
}

export function resolveMethodRefs(refs) {
  const validated = validateMethodRefs(refs)
  return { implemented: false, refs: validated, note: '方法学习与引用解析在第二期实现。' }
}
