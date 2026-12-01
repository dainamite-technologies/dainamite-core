#!/usr/bin/env node
// PreToolUse (Edit|Write|MultiEdit|NotebookEdit): refuse edits to generated or vendored files.
// Exit code 2 blocks the tool call and shows stderr to Claude.
import { block, editedPath, readHookInput } from './lib.mjs'

const RULES = [
  [/(^|\/)node_modules\//, 'node_modules is vendored. Never edit it; eject the module (`yarn mercato eject <module>`) or use an extension point.'],
  [/^\.mercato\//, '.mercato/ is generated. Run `yarn generate` instead of editing it.'],
  [/^packages\/[^/]+\/dist\//, 'packages/*/dist is build output. Edit packages/<pkg>/src and run `yarn build:packages`.'],
  [/^packages\/billing\/generated\//, 'packages/billing/generated is produced by packages/billing/scripts/generate-entity-registry.mjs. Re-run the script instead.'],
]

const input = await readHookInput()
const path = editedPath(input)
if (path) {
  for (const [pattern, reason] of RULES) {
    if (pattern.test(path)) block(`Blocked edit of ${path}: ${reason}`)
  }
}
process.exit(0)
