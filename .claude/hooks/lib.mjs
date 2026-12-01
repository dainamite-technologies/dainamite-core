// Shared helpers for the Claude Code hooks in this folder.
// Hooks receive one JSON object on stdin (session_id, cwd, tool_name, tool_input, ...).
import { execFileSync } from 'node:child_process'
import { relative, resolve } from 'node:path'

export async function readHookInput() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

export function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export function repoRoot(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel']) ?? process.env.CLAUDE_PROJECT_DIR ?? cwd
}

/** Path of the edited file relative to the repo root, with forward slashes. */
export function editedPath(input) {
  const cwd = input.cwd ?? process.cwd()
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path
  if (typeof file !== 'string' || !file) return null
  return relative(repoRoot(cwd), resolve(cwd, file)).split('\\').join('/')
}

/** Branch name as a folder-safe slug: `feat/xd-1-foo` -> `feat-xd-1-foo`. */
export function branchSlug(branch) {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-')
}

export function block(message) {
  process.stderr.write(message.trim() + '\n')
  process.exit(2)
}

export function addContext(hookEventName, text) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }))
  process.exit(0)
}
