#!/usr/bin/env node
/**
 * 将 Kedaya 官方定价渠道补丁幂等应用到一份干净的官方 dsh-cost-meter 检出。
 * 用法: node scripts/apply-kedaya-patch.mjs <target-dir>
 *
 * 纯 JS 统一 diff 应用器（不依赖 git/子进程，可在无管道权限的沙箱中运行）：
 * - 支持本补丁用到的文件修改 hunk（上下文 + 增删）与 new file mode；
 * - 所有文件都已是目标内容 → 直接跳过（幂等）；
 * - 部分文件已改、内容又不一致 → 报冲突，不覆盖。
 * 应用后校验关键挂载点与 dshhub 网络白名单。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const patchFile = join(root, 'patches', 'kedaya-channel.patch')
const target = resolve(process.argv[2] || '.')

if (!existsSync(patchFile)) throw new Error(`missing patch: ${patchFile}`)
if (!existsSync(join(target, 'lib', 'index.js'))) throw new Error(`not a dsh-cost-meter checkout: ${target}`)

function parsePatch(text) {
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  const files = []
  let i = 0
  while (i < lines.length) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[i] ?? '')
    if (!m) { i++; continue }
    const file = { path: m[2], newFile: false, hunks: [] }
    i++
    let inHeader = true
    while (i < lines.length && !lines[i].startsWith('@@') && !/^diff --git /.test(lines[i])) {
      if (lines[i] === 'new file mode 100644') file.newFile = true
      i++
    }
    if (file.newFile) {
      const added = []
      while (i < lines.length && !/^diff --git /.test(lines[i])) {
        if (lines[i].startsWith('+')) added.push(lines[i].slice(1))
        i++
      }
      file.newFileContent = added.join('\n') + (added.length ? '\n' : '')
      files.push(file)
      continue
    }
    while (i < lines.length && !/^diff --git /.test(lines[i])) {
      const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i])
      if (!hm) { i++; continue }
      const hunk = { oldStart: Number(hm[1]), oldLines: [], newLines: [] }
      i++
      while (i < lines.length && !lines[i].startsWith('@@') && !/^diff --git /.test(lines[i])) {
        const l = lines[i]
        if (l.startsWith('\\ No newline')) { i++; continue }
        if (l.startsWith(' ')) { hunk.oldLines.push(l.slice(1)); hunk.newLines.push(l.slice(1)) }
        else if (l.startsWith('-')) { hunk.oldLines.push(l.slice(1)) }
        else if (l.startsWith('+')) { hunk.newLines.push(l.slice(1)) }
        else if (l.length === 0) { hunk.oldLines.push(''); hunk.newLines.push('') }
        i++
      }
      file.hunks.push(hunk)
      inHeader = false
    }
    files.push(file)
  }
  return files
}

function applyHunks(source, hunks, path) {
  let lines = source.split(/\r?\n/)
  let offset = 0
  for (const hunk of hunks) {
    const expected = hunk.oldLines
    const want = hunk.newLines
    const base = hunk.oldStart - 1 + offset
    const matches = (pos) => pos >= 0 && pos + expected.length <= lines.length
      && expected.every((l, k) => lines[pos + k] === l)
    let pos = matches(base) ? base : -1
    if (pos < 0) {
      for (let d = 1; d < lines.length && pos < 0; d++) {
        if (matches(base - d)) pos = base - d
        else if (matches(base + d)) pos = base + d
      }
    }
    if (pos < 0) throw new Error(`patch conflict in ${path}: hunk @@ -${hunk.oldStart} @@ does not match context`)
    lines = [...lines.slice(0, pos), ...want, ...lines.slice(pos + expected.length)]
    offset += want.length - expected.length
  }
  return lines.join('\n')
}

function isAlreadyApplied(source, hunks) {
  const lines = source.split(/\r?\n/)
  let cursor = 0
  for (const hunk of hunks) {
    const want = hunk.newLines
    let found = -1
    for (let pos = cursor; pos + want.length <= lines.length && pos < lines.length; pos++) {
      if (want.every((l, k) => lines[pos + k] === l)) { found = pos; break }
    }
    if (found < 0) return false
    cursor = found + want.length
  }
  return true
}

const patchText = readFileSync(patchFile, 'utf8')
const files = parsePatch(patchText)
if (!files.length) throw new Error('patch contains no files')

let changed = 0
let already = 0
const pending = []
for (const file of files) {
  const abs = join(target, file.path)
  if (file.newFile) {
    const existing = existsSync(abs) ? readFileSync(abs, 'utf8') : null
    if (existing === file.newFileContent) { already++; continue }
    if (existing !== null) throw new Error(`patch conflict in ${file.path}: file already exists with different content`)
    pending.push({ file, abs, mode: 'new' })
    continue
  }
  if (!existsSync(abs)) throw new Error(`patch conflict: missing target file ${file.path}`)
  const source = readFileSync(abs, 'utf8')
  if (isAlreadyApplied(source, file.hunks)) { already++; continue }
  const result = applyHunks(source, file.hunks, file.path)
  if (result === source) { already++; continue }
  pending.push({ file, abs, mode: 'replace', result })
  changed++
}

if (pending.length === 0) {
  console.log('already applied; verifying hooks')
} else {
  for (const item of pending) {
    mkdirSync(dirname(item.abs), { recursive: true })
    writeFileSync(item.abs, item.mode === 'new' ? item.file.newFileContent : item.result)
  }
  console.log(`patch applied (${pending.length} file(s) changed)`)
}

const index = readFileSync(join(target, 'lib', 'index.js'), 'utf8')
const hooks = [
  "import { createKedayaPriceRefresh } from './kedaya-pricing.js'",
  'createKedayaPriceRefresh(ledger,',
  'additionalPriceRefreshNote(openRouterPrices, openDesignPrices, locale, kedayaPrices)',
  'await refreshKedaya()',
  'void refreshKedaya()',
  'createService(ctx, ledger, openRouterPrices, openDesignPrices, codexSubscription, sessionSource, startup, kedayaPrices)',
]
for (const hook of hooks) {
  if (!index.includes(hook)) throw new Error(`missing hook in lib/index.js: ${hook}`)
}
const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))
if (!pkg.dshhub?.permissions?.network?.includes('https://kedaya.ai')) {
  throw new Error('missing https://kedaya.ai in dshhub.permissions.network')
}
if (!existsSync(join(target, 'lib', 'kedaya-pricing.js'))) throw new Error('missing lib/kedaya-pricing.js')
console.log('verified: all hooks and permission present')
