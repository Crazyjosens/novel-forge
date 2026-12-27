import { execFile } from 'node:child_process'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from './s3-schema.js'
import { resolveInside, workDir } from './paths.js'
import { NovelForgeError } from './errors.js'
const vendor = fileURLToPath(new URL('../vendor/oh-story/skills/story-deslop/scripts/', import.meta.url))
const preload = fileURLToPath(new URL('./diagnostic-offline.cjs', import.meta.url))
const hashes = {
  'ai-patterns-long.js': 'de101d227d7a6229793c06e09cf5553878d499341eb9172e9fd6a2d372cd6fea',
  'ai-patterns-short.js': '027effe905f356cd9e2fb8e358c8aa2954b2ea5259849e0c8ef7586d471ac32d',
  'check-ai-patterns.js': 'a2cd049f4775de9f4a89a54cb4e4a9d4849d2c43885953774c326476ee851c5d',
  'check-degeneration.js': 'e917b3e4016b4507a1a845902ec645908f00f8461debdb343cf9ff1f2eb0048c',
  'style-whitelist.js': 'b8c24d80976c97be71cd219457bd6e7e7cae770fc3aec51db77bb747b8eb197a',
}
function invalid(message) { throw new NovelForgeError('oh-diagnostic-incomplete', message) }
export function parseOhReport(raw, { file, text, exit, summaryRequired, timedOut = false }) {
  if (timedOut || ![0,1].includes(exit)) invalid('诊断未正常结束。')
  let v
  try { v = JSON.parse(raw) } catch { invalid('诊断 JSON 无效。') }
  if (!v || !Array.isArray(v.findings)) invalid('诊断缺少 findings。')
  const counts = { blocking: 0, review_required: 0, advisory: 0 }
  const lines = text.split(/\r?\n/)
  const findings = []
  for (const f of v.findings) {
    if (!f || typeof f.file !== 'string' || resolve(f.file) !== resolve(file) ||
        !Number.isInteger(f.line) || f.line < 1 || f.line > lines.length ||
        !Number.isInteger(f.column) || f.column < 1 || f.column > lines[f.line-1].length + 1 ||
        !Object.hasOwn(counts, f.severity) || typeof f.type !== 'string' || !f.type ||
        typeof f.message !== 'string' || typeof f.excerpt !== 'string') invalid('诊断位置、来源或级别不合法。')
    counts[f.severity]++
    findings.push({ line: f.line, column: f.column, type: f.type, severity: f.severity, message: f.message, excerpt: f.excerpt })
  }
  if (summaryRequired && Object.keys(counts).some(k => v[k] !== counts[k])) invalid('诊断汇总与明细不一致。')
  return { counts, findings }
}
async function execute(script, file, args, timeout) {
  return new Promise((ok, reject) => {
    // Exact pinned scripts; read-only Node subprocess, no shell, offline guard.
    execFile(process.execPath, ['--permission', `--allow-fs-read=${vendor}`, `--allow-fs-read=${dirname(file)}`,
      `--allow-fs-read=${preload}`, `--require=${preload}`, join(vendor, script), ...args, file],
      { windowsHide: true, shell: false, timeout, maxBuffer: 1024*1024, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } },
      (error, stdout, stderr) => {
        if (error && (error.killed || ![0,1].includes(error.code))) return reject(new NovelForgeError('oh-diagnostic-incomplete', '诊断进程超时或异常退出。'))
        if (stderr.trim()) return reject(new NovelForgeError('oh-diagnostic-incomplete', '诊断进程返回异常信息。'))
        ok({ raw: stdout, exit: error?.code ?? 0 })
      })
  })
}
export async function diagnoseCandidate(dataRoot, workId, relativeFile, expectedSha, { timeoutMs = 5000 } = {}) {
  if (!/^continuation\/chapters\/ch_\d+\/a\d+-(?:draft|patch)-v\d+\.md$/.test(relativeFile)) invalid('只能诊断当前候选正文文件。')
  const file = resolveInside(workDir(dataRoot, workId), relativeFile)
  const text = await readFile(file, 'utf8')
  if (sha256(text) !== expectedSha) invalid('候选摘要与指定版本不同。')
  for (const [name, expected] of Object.entries(hashes)) if (sha256(await readFile(join(vendor,name))) !== expected) invalid('Oh Story 版本摘要校验失败。')
  // Oh Story probes an adjacent .deslop-whitelist. Supply only a minimal
  // isolated input directory, never a work directory or author whitelist.
  const tempRoot = resolve(tmpdir())
  const inputDir = await mkdtemp(join(tempRoot, 'nf-oh-'))
  const inputFile = join(inputDir, 'candidate.txt')
  const rows = []
  try {
    await writeFile(inputFile, text, { encoding: 'utf8', flag: 'wx' })
    for (const [name, args, summaryRequired] of [
      ['check-ai-patterns.js',['--check','--json','--mode=long'],true],
      ['check-degeneration.js',['--check','--json'],false],
    ]) {
      const run = await execute(name, inputFile, args, timeoutMs)
      rows.push({ script: name, exit: run.exit, ...parseOhReport(run.raw, { file: inputFile, text, exit: run.exit, summaryRequired }) })
    }
    if (sha256(await readFile(inputFile, 'utf8')) !== expectedSha) invalid('诊断修改了临时输入。')
  } finally {
    const rel = relative(tempRoot, resolve(inputDir))
    if (/^nf-oh-[a-zA-Z0-9]+$/.test(rel) && !isAbsolute(rel)) await rm(inputDir, { recursive: true, force: true })
  }
  if (sha256(await readFile(file,'utf8')) !== expectedSha) invalid('诊断期间正文发生变化。')
  const blocking = rows.some(r => r.counts.blocking > 0)
  return { status: 'checked', contentSha256: expectedSha, reports: rows, blocking }
}
