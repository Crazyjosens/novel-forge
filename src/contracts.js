/**
 * Production-layer field contracts. S2 provides evidence-backed archive
 * read access; S3 implements ReviewGate over the persisted checkpoint state.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NovelForgeError } from './errors.js'
import { truthDir } from './s2-store.js'
import {
  TRUTH_FACT_FIELDS, TRUTH_STATUS, VOICE_FIELDS,
} from './s2-schema.js'
import { decideS3Batch, getS3Checkpoint } from './s3-engine.js'

export { TRUTH_FACT_FIELDS, TRUTH_STATUS, VOICE_FIELDS }

export const REVIEW_GATE_FIELDS = Object.freeze([
  'batchStart', 'batchEnd', 'trigger', 'decision', 'reason', 'versions', 'createdAt',
  'batchId', 'submissionId', 'workVersion', 'issues',
])

async function readArchive(dataRoot, workId, file) {
  if (typeof dataRoot !== 'string' || typeof workId !== 'string') {
    throw new NovelForgeError('truth-store-unbound', `${file} 需要 dataRoot 与 workId。`)
  }
  try {
    return JSON.parse(await readFile(join(truthDir(dataRoot, workId), file), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') throw new NovelForgeError('truth-not-extracted', `S2 产物尚未生成：${file}`)
    if (error instanceof SyntaxError) throw new NovelForgeError('corrupt-s2-json', `S2 产物不是合法 JSON：${file}`)
    throw error
  }
}

export class TruthStore {
  constructor(options = {}) {
    this.implemented = true
    this.phase = 'S2'
    this.fields = TRUTH_FACT_FIELDS
    this.statusValues = Object.values(TRUTH_STATUS)
    this.dataRoot = options.dataRoot
    this.workId = options.workId
  }
  async listFacts() { return (await readArchive(this.dataRoot, this.workId, 'truth.json')).facts }
  async getFact(id) {
    const facts = await this.listFacts()
    const fact = facts.find(item => item.id === id)
    if (!fact) throw new NovelForgeError('truth-fact-not-found', `事实不存在：${String(id)}`)
    return fact
  }
  async listContradictions() { return (await readArchive(this.dataRoot, this.workId, 'truth.json')).contradictions }
  async addFact() {
    throw new NovelForgeError('truth-store-readonly', 'S2 的真相库由带证据的抽取管线写入，不支持手工添加。')
  }
  async resolveContradiction() {
    throw new NovelForgeError('contradiction-needs-author', 'S2 只单列原书矛盾，不自动消解或修正；如需裁决须由作者另案确认。')
  }
}

export class VoiceStore {
  constructor(options = {}) {
    this.implemented = true
    this.phase = 'S2'
    this.fields = VOICE_FIELDS
    this.dataRoot = options.dataRoot
    this.workId = options.workId
  }
  async getVoice() { return readArchive(this.dataRoot, this.workId, 'voice.json') }
  async addQuote() {
    throw new NovelForgeError('voice-store-readonly', 'S2 的声线档案由带证据的抽取管线写入，不支持手工添加。')
  }
}

export class ReviewGate {
  constructor(options = {}) {
    this.implemented = true
    this.phase = 'S3'
    this.fields = REVIEW_GATE_FIELDS
    this.dataRoot = options.dataRoot
    this.workId = options.workId
  }
  assertBound() {
    if (typeof this.dataRoot !== 'string' || typeof this.workId !== 'string') {
      throw new NovelForgeError('review-gate-unbound', 'ReviewGate 需要 dataRoot 与 workId。')
    }
  }
  async requestReview() {
    this.assertBound()
    return getS3Checkpoint(this.dataRoot, this.workId)
  }
  async decide(input = {}, maybeReason) {
    this.assertBound()
    if (typeof input === 'string') return decideS3Batch(this.dataRoot, this.workId, { decision: input, reason: maybeReason })
    return decideS3Batch(this.dataRoot, this.workId, input)
  }
}
