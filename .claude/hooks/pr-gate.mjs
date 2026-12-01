#!/usr/bin/env node
// PreToolUse (Bash): a pull request may only be opened (or marked ready) after the
// `pre-pr-verify` skill has verified the current commit, and, for a large change,
// after the `impact-analysis` skill has run.
//
// Gated: `gh pr create` (without --draft) and `gh pr ready` (without --undo).
// Draft PRs are allowed, so auto-create-pr flows can open their draft early.
// Docs-only changes pass without evidence.
//
// Evidence lives in .ai/.verification/<branch-slug>/ (gitignored):
//   report.md  first lines `head: <sha>` and `verdict: PASS`
//   impact.md  required when the change is large (see isLargeChange)
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { block, branchSlug, git, readHookInput, repoRoot } from './lib.mjs'

const DOCS_ONLY = /(\.md$|^manuals\/|^docs\/|^specs\/|^\.ai\/|^\.changeset\/)/
const CONTRACT_FILE = /(\/data\/entities\.ts$|\/migrations\/|\/events\.ts$|\/acl\.ts$|\/data\/validators\.ts$|\/subscribers\/|ai-tools)/
const AREAS = [/^packages\/cpq\//, /^packages\/billing\//, /^packages\/cpq-billing-connector\//, /^src\//]

/**
 * True when the command really runs `gh pr create` (non-draft) or `gh pr ready`.
 * Only command positions count: heredoc bodies and quoted strings are removed first
 * (a commit message that mentions "gh pr create" must not trip the gate), then each
 * segment split on newlines, `&&`, `||`, `;`, `|` must START with `gh pr ...`.
 */
export function isGatedCommand(command) {
  const stripped = command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, ' ')
    .replace(/'[^']*'|"[^"]*"/g, ' ')
  const segments = stripped.split(/\n|&&|\|\||;|\|/).map((s) => s.trim().replace(/^(?:\w+=\S*\s+)*/, ''))
  return segments.some((seg) => {
    if (/^gh\s+pr\s+create\b/.test(seg)) return !/--draft\b|(^|\s)-d\b|--help\b/.test(seg)
    if (/^gh\s+pr\s+ready\b/.test(seg)) return !/--undo\b|--help\b/.test(seg)
    return false
  })
}

export function isLargeChange(files) {
  const code = files.filter((f) => !DOCS_ONLY.test(f))
  if (code.length > 10) return true
  if (code.some((f) => CONTRACT_FILE.test(f))) return true
  return AREAS.filter((area) => code.some((f) => area.test(f))).length >= 2
}

function changedFiles(root) {
  for (const base of ['origin/main', 'main']) {
    const mergeBase = git(root, ['merge-base', base, 'HEAD'])
    if (!mergeBase) continue
    const out = git(root, ['diff', '--name-only', `${mergeBase}...HEAD`])
    if (out !== null) return out.split('\n').filter(Boolean)
  }
  return null
}

const input = await readHookInput()
const command = input.tool_input?.command
if (typeof command !== 'string' || !isGatedCommand(command)) process.exit(0)

const root = repoRoot(input.cwd ?? process.cwd())
const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
const head = git(root, ['rev-parse', 'HEAD'])
if (!branch || !head) process.exit(0)

const files = changedFiles(root)
if (files && files.length && files.every((f) => DOCS_ONLY.test(f))) process.exit(0)

const dir = join(root, '.ai', '.verification', branchSlug(branch))
const reportPath = join(dir, 'report.md')
const problems = []

if (!existsSync(reportPath)) {
  problems.push(`No verification report at ${reportPath}.`)
} else {
  const report = readFileSync(reportPath, 'utf8')
  const reportedHead = report.match(/^head:\s*([0-9a-f]{7,40})/m)?.[1]
  if (!reportedHead || !head.startsWith(reportedHead)) {
    problems.push(`Verification report is for ${reportedHead ?? 'an unknown commit'}, but HEAD is ${head.slice(0, 12)}. New commits need a new verification.`)
  }
  if (!/^verdict:\s*PASS\b/m.test(report)) problems.push('Verification verdict is not PASS.')
}

if (files && isLargeChange(files) && !existsSync(join(dir, 'impact.md'))) {
  problems.push(`Large change (contracts, 2+ packages or >10 files) without an impact analysis at ${join(dir, 'impact.md')}.`)
}

if (problems.length) {
  block(
    [
      'PR gate: the pull request cannot be opened yet.',
      ...problems.map((p) => `- ${p}`),
      'Commit your work, then run the `pre-pr-verify` skill (unit + API + UI workers, plus `impact-analysis` for large changes). Retry after it writes verdict: PASS.',
      'A draft PR (`gh pr create --draft`) is allowed without verification.',
    ].join('\n'),
  )
}
process.exit(0)
