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
//   report.md  `spec: <path>[, <path>]` for a large PRODUCT change (packages/ or src/):
//              spec-driven development, every named spec must be part of the diff
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { block, branchSlug, git, readHookInput, repoRoot } from './lib.mjs'

// Markdown anywhere, plus doc-only folders. Not `.ai/` as a whole: `.ai/qa/tests` holds Playwright code.
const DOCS_ONLY = /(\.md$|^manuals\/|^docs\/|^specs\/|^\.changeset\/)/
const CONTRACT_FILE = /(\/data\/entities\.ts$|\/migrations\/|\/events\.ts$|\/acl\.ts$|\/data\/validators\.ts$|\/subscribers\/|ai-tools)/
const AREAS = [/^packages\/cpq\//, /^packages\/billing\//, /^packages\/cpq-billing-connector\//, /^src\//]

/**
 * True when the command really runs `gh pr create` (non-draft) or `gh pr ready`.
 * Only command positions count: heredoc bodies and quoted strings are removed first
 * (a commit message that mentions "gh pr create" must not trip the gate), then each
 * segment split on newlines, `&&`, `||`, `;`, `|` must START with `gh pr ...`.
 */
export function isGatedCommand(command) {
  return gatedCommandDir(command) !== null
}

function segmentsOf(command) {
  const stripped = command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, ' ')
    // Keep a quoted path to the gh binary ("/opt/homebrew/bin/gh") or a quoted cd target.
    .replace(/(['"])([^'"\s]*\/gh)\1/g, '$2')
    .replace(/\bcd\s+(['"])([^'"]+)\1/g, (_, _q, dir) => `cd ${dir.replace(/\s/g, '\u0000')}`)
    .replace(/'[^']*'|"[^"]*"/g, ' ')
  return stripped.split(/\n|&&|\|\||;|\||&|\(|\)|`|\$\(/).map((s) => s.trim().split(/\s+/).filter(Boolean))
}

/**
 * For a gated command, the directory it runs in: the target of the last `cd` before
 * the gated `gh` segment (relative to the session cwd), or '' for the session cwd.
 * null when the command is not gated. The gate must check THAT repository, not the
 * one the session started in (`cd .claude/worktrees/x && gh pr create`).
 */
export const UNRESOLVABLE_DIR = '\u0000unresolvable'

export function gatedCommandDir(command) {
  let dir = ''
  for (const tokens of segmentsOf(command)) {
    if ((tokens[0] === 'cd' || tokens[0] === 'pushd') && tokens[1]) {
      const target = tokens[1].replace(/\u0000/g, ' ')
      // Variables, `cd -`, `~user` and substitutions cannot be resolved here: fail closed.
      if (target === '-' || /[$`]/.test(target) || /^~[^/]/.test(target) || dir === UNRESOLVABLE_DIR) {
        dir = UNRESOLVABLE_DIR
        continue
      }
      dir = target.startsWith('/') || target.startsWith('~') || !dir ? target : `${dir}/${target}`
      continue
    }
    if (isGatedSegment(tokens)) return dir
  }
  return null
}

const WRAPPERS = new Set(['env', 'command', 'time', 'exec', 'nohup', 'sudo'])
const GH_GLOBAL_FLAGS_WITH_VALUE = new Set(['-R', '--repo', '--hostname'])

function isGatedSegment(tokens) {
  let i = 0
  // Skip `VAR=value` prefixes and wrappers such as `env`, `command`, `time`.
  const isPrefix = (k) =>
    /^\w+=/.test(tokens[k]) || WRAPPERS.has(tokens[k]) || (tokens[k].startsWith('-') && k > 0 && WRAPPERS.has(tokens[k - 1]))
  while (i < tokens.length && isPrefix(i)) i++
  if (!/(^|\/)gh$/.test(tokens[i] ?? '')) return false
  i++
  // Skip gh global flags before the `pr` subcommand (`gh -R owner/repo pr create`).
  while (i < tokens.length && tokens[i].startsWith('-')) {
    if (GH_GLOBAL_FLAGS_WITH_VALUE.has(tokens[i])) i++
    i++
  }
  // `gh api .../pulls` with a body or POST creates a PR without `gh pr create`.
  if (tokens[i] === 'api') {
    const rest = tokens.slice(i + 1)
    const pullsCreate = rest.some((t) => /(^|\/)pulls\/?$/.test(t))
    const writes = rest.some((t) => /^(-f|-F|--field|--raw-field|--input)$/.test(t) || /^(-XPOST|--method=POST)$/i.test(t)) ||
      rest.some((t, k) => /^(-X|--method)$/.test(t) && /^post$/i.test(rest[k + 1] ?? ''))
    return pullsCreate && writes
  }
  if (tokens[i] !== 'pr') return false
  const sub = tokens[i + 1]
  const args = tokens.slice(i + 2)
  if (args.includes('--help') || args.includes('-h')) return false
  if (sub === 'create') {
    const draft = args.some((a) => a === '-d' || a === '--draft' || a === '--draft=true')
    return !draft
  }
  if (sub === 'ready') return !args.includes('--undo')
  return false
}

export function isLargeChange(files) {
  const code = files.filter((f) => !DOCS_ONLY.test(f))
  if (code.length > 10) return true
  if (code.some((f) => CONTRACT_FILE.test(f))) return true
  return AREAS.filter((area) => code.some((f) => area.test(f))).length >= 2
}

const PRODUCT = /^(packages|src)\//
const SCHEMA_OR_CONTRACT = /(\/data\/entities\.ts$|\/migrations\/|\/events\.ts$|\/acl\.ts$)/
const PACKAGES = [/^packages\/cpq\//, /^packages\/billing\//, /^packages\/cpq-billing-connector\//]
const SPEC_PATH = /^(\.ai\/specs|specs\/implementation)\/(?!briefs\/|capabilities\/|app-spec-notes\/|README\.md$|SPEC-000-template\.md$).+\.md$/

/**
 * Feature-scale product change: must name an Approved spec (spec-driven development).
 * Deliberately narrower than isLargeChange (which only asks for an impact analysis):
 * a one-line fix in a subscriber, validator or AI tool does not need a spec.
 * Same rule as CLAUDE.md "Spec-driven development".
 */
export function needsSpec(files) {
  const product = files.filter((f) => PRODUCT.test(f) && !DOCS_ONLY.test(f))
  if (!product.length) return false
  if (product.some((f) => SCHEMA_OR_CONTRACT.test(f))) return true
  if (product.length > 10) return true
  return PACKAGES.filter((pkg) => product.some((f) => pkg.test(f))).length >= 2
}

/** Problems with the `spec:` line of the report, given the changed files. */
export function specProblems(report, files, root, codeChanged = files) {
  const line = report.match(/^spec:\s*(.*)$/m)?.[1]?.trim() ?? ''
  const declaresNone = !line || /^(none|missing|n\/a)\b/i.test(line)
  if (declaresNone) {
    return needsSpec(codeChanged)
      ? ['Feature-scale product change (entity, migration, events, ACL, >10 product files or 2+ packages) without a spec: report.md needs `spec: <path>` (spec-driven development). Write and approve a spec first, or name the one this implements.']
      : []
  }
  const problems = []
  const paths = line.split(',').map((p) => p.trim().replace(/^`|`$/g, '').replace(/^\.\//, '')).filter(Boolean)
  for (const path of paths) {
    if (!SPEC_PATH.test(path)) problems.push(`${path} is not a spec: specs live in .ai/specs/ or specs/implementation/ (not briefs/, capabilities/, app-spec-notes/).`)
    else if (!existsSync(join(root, path))) problems.push(`Spec ${path} named in report.md does not exist.`)
    else if (!files.includes(path)) problems.push(`Spec ${path} is not updated in this PR (status block, Implementation Status, As-built notes). Run the spec-keeper agent.`)
  }
  return problems
}

/**
 * True when a unified diff of one file changes only comments or blank lines.
 * Conservative: a line inside a block comment that does not start with `*` counts as code.
 */
export function isCommentOnlyDiff(diff) {
  const changed = diff
    .split('\n')
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l))
    .map((l) => l.slice(1).trim())
  return changed.length > 0 && changed.every((l) => l === '' || /^(\/\/|\/\*|\*)/.test(l))
}

function changedFiles(root) {
  for (const base of ['origin/main', 'main']) {
    const mergeBase = git(root, ['merge-base', base, 'HEAD'])
    if (!mergeBase) continue
    const out = git(root, ['diff', '--name-only', `${mergeBase}...HEAD`])
    if (out === null) continue
    const files = out.split('\n').filter(Boolean)
    // Comment-only edits of code files do not make a change large or feature-scale.
    const codeChanged = files.filter((f) => {
      if (!/\.(ts|tsx|js|mjs|cjs)$/.test(f)) return true
      const diff = git(root, ['diff', '--no-ext-diff', '-U0', `${mergeBase}...HEAD`, '--', f])
      return diff === null || !isCommentOnlyDiff(diff)
    })
    return { files, codeChanged }
  }
  return null
}

const input = await readHookInput()
const command = input.tool_input?.command
const commandDir = typeof command === 'string' ? gatedCommandDir(command) : null
if (commandDir === null) process.exit(0)

const sessionCwd = input.cwd ?? process.cwd()
const CANNOT_RESOLVE =
  'PR gate: cannot tell which repository this `gh pr` call runs in (variable, `cd -`, or a path that does not exist).\n' +
  'Run `cd <repo or worktree>` in a separate call first, then `gh pr create` / `gh pr ready` on its own.'
if (commandDir === UNRESOLVABLE_DIR) block(CANNOT_RESOLVE)
const runDir = !commandDir
  ? sessionCwd
  : resolve(sessionCwd, commandDir.startsWith('~') ? join(homedir(), commandDir.slice(1)) : commandDir)
// An explicit directory must be a real git checkout: never fall back to the session's project.
const root = commandDir ? git(runDir, ['rev-parse', '--show-toplevel']) : repoRoot(runDir)
if (!root) block(CANNOT_RESOLVE)
const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
const head = git(root, ['rev-parse', 'HEAD'])
if (!branch || !head) process.exit(0)

const changed = changedFiles(root)
const files = changed?.files ?? null
const codeChanged = changed?.codeChanged ?? null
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
  if (files) problems.push(...specProblems(report, files, root, codeChanged))
}

if (codeChanged && isLargeChange(codeChanged) && !existsSync(join(dir, 'impact.md'))) {
  problems.push(`Large change (contracts, 2+ packages or >10 files) without an impact analysis at ${join(dir, 'impact.md')}.`)
}

if (problems.length) {
  block(
    [
      'PR gate: the pull request cannot be opened yet.',
      ...problems.map((p) => `- ${p}`),
      'Commit your work, then run the `pre-pr-verify` skill (spec-keeper, unit + API + UI workers, plus `impact-analysis` for large changes). Retry after it writes verdict: PASS.',
      'A draft PR (`gh pr create --draft`) is allowed without verification.',
    ].join('\n'),
  )
}
process.exit(0)
