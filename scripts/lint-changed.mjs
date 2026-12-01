#!/usr/bin/env node
// ESLint ratchet: report errors only on the LINES this branch added or changed
// (.ts/.tsx/.mjs, vs the merge base with main). The repo still has pre-existing
// ESLint errors, so whole-file linting would fail any PR that touches such a file.
// Usage: node scripts/lint-changed.mjs [baseRef]   (default origin/main)
import { execFileSync, spawnSync } from 'node:child_process'
import { relative } from 'node:path'

const base = process.argv[2] ?? 'origin/main'
const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

let mergeBase
try {
  mergeBase = git(['merge-base', base, 'HEAD']).trim()
} catch {
  console.error(`lint:changed: no merge base between ${base} and HEAD (shallow clone? fetch full history).`)
  process.exit(1)
}

const PATTERNS = ['*.ts', '*.tsx', '*.mjs']
// Explicit prefixes: a user's `diff.noprefix` / `diff.mnemonicPrefix` must not change the headers we parse.
const DIFF = ['diff', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/']
const files = git([...DIFF, '--name-only', '--diff-filter=d', `${mergeBase}...HEAD`, '--', ...PATTERNS])
  .split('\n')
  .filter(Boolean)
if (!files.length) {
  console.log('lint:changed: no .ts/.tsx/.mjs files changed')
  process.exit(0)
}

/** Map file -> Set of added/changed line numbers (new side of the diff). */
export function changedLines(unifiedDiff) {
  const result = new Map()
  let current = null
  for (const line of unifiedDiff.split('\n')) {
    const file = line.match(/^\+\+\+ b\/(.+)$/)
    if (file) {
      current = new Set()
      result.set(file[1], current)
      continue
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (hunk && current) {
      const start = Number(hunk[1])
      const count = hunk[2] === undefined ? 1 : Number(hunk[2])
      for (let n = start; n < start + count; n++) current.add(n)
    }
  }
  return result
}

const lines = changedLines(git([...DIFF, '-U0', '--diff-filter=d', `${mergeBase}...HEAD`, '--', ...PATTERNS]))

const eslint = spawnSync('npx', ['eslint', '--no-warn-ignored', '-f', 'json', ...files], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  shell: process.platform === 'win32',
})
let report
try {
  report = JSON.parse(eslint.stdout)
} catch {
  process.stderr.write(eslint.stderr || eslint.stdout)
  console.error('lint:changed: ESLint did not return a JSON report')
  process.exit(1)
}

const root = git(['rev-parse', '--show-toplevel']).trim()
let errors = 0
let skipped = 0
for (const entry of report) {
  const rel = relative(root, entry.filePath).split('\\').join('/')
  // In the file list but not in the line map: renamed or mode-only, no changed lines.
  if (files.includes(rel) && !lines.has(rel)) {
    skipped += entry.messages.filter((m) => m.severity === 2).length
    continue
  }
  // Not in the file list at all means the path mapping failed: fail safe and report
  // every error rather than silently treating them as pre-existing.
  const touched = lines.get(rel)
  for (const m of entry.messages) {
    if (m.severity !== 2) continue
    // A fatal parse error has no reliable line: always report it.
    if (m.fatal || !touched || touched.has(m.line)) {
      errors++
      console.log(`${rel}:${m.line}:${m.column}  error  ${m.message}  ${m.ruleId ?? ''}`)
    } else {
      skipped++
    }
  }
}

console.log(
  `lint:changed: ${files.length} file(s), ${errors} error(s) on changed lines` +
    (skipped ? `, ${skipped} pre-existing error(s) on untouched lines ignored` : ''),
)
process.exit(errors ? 1 : 0)
