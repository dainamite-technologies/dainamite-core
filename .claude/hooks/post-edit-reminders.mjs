#!/usr/bin/env node
// PostToolUse (Edit|Write|MultiEdit): inject the repo rule that applies to the file just edited.
// Each reminder fires at most once per session, so it guides without flooding the context.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addContext, editedPath, readHookInput } from './lib.mjs'

const REMINDERS = [
  {
    id: 'entity-package',
    test: (p) => p.startsWith('packages/') && /\/data\/entities\.ts$/.test(p),
    text: (p) =>
      `Entity file changed (${p}). A migration is required in the same change. ` +
      '@dainamite/* package: `yarn mercato db generate` writes nothing here, so hand-write the migration and update the snapshot (see .ai/lessons/packaging.md). Delegate to the `package-migration-writer` agent.' +
      ' A schema change also counts as a large task: run the `impact-analysis` skill if you have not yet.',
  },
  {
    id: 'entity-app',
    test: (p) => !p.startsWith('packages/') && /\/data\/entities\.ts$/.test(p),
    text: (p) =>
      `Entity file changed (${p}). A migration is required in the same change. ` +
      'App module: run `yarn mercato db generate`, then confirm with the user before `yarn mercato db migrate`.' +
      ' A schema change also counts as a large task: run the `impact-analysis` skill if you have not yet.',
  },
  {
    id: 'route',
    test: (p) => /\/api\/.+\.ts$/.test(p) && !/__tests__|\.test\.ts$/.test(p),
    text: (p) =>
      `API route changed (${p}). Same change must ship: typed \`openApi\` export, the matching MCP / AI tool and its tests (.ai/skills/mcp-tools/SKILL.md), \`requireFeatures\` (never \`requireRoles\`).`,
  },
  {
    id: 'ui',
    test: (p) => /\/(backend|frontend|components|widgets)\/.+\.tsx$/.test(p),
    text: (p) =>
      `UI file changed (${p}). Display rule: never show a raw id/UUID when the record has a name/title or an autonumber (quote/order/invoice number); resolve labels in bulk, not per row. All user-facing strings via i18n. Details: AGENTS.md "Additional Conventions".`,
  },
  {
    id: 'events',
    test: (p) => /\/(events|acl|setup)\.ts$/.test(p) || /\/subscribers\//.test(p),
    text: (p) =>
      `Cross-module contract changed (${p}): events, ACL or setup. Check every consumer across packages/ and src/ (run the \`impact-analysis\` skill) and update role grants in setup.ts when adding ACL features.`,
  },
]

const input = await readHookInput()
const path = editedPath(input)
if (!path) process.exit(0)

const hits = REMINDERS.filter((r) => r.test(path))
if (!hits.length) process.exit(0)

const stateDir = join(tmpdir(), 'dainamite-claude-hooks')
const stateFile = join(stateDir, `${String(input.session_id ?? 'default').replace(/[^\w-]/g, '')}.json`)
let seen = []
try {
  seen = JSON.parse(readFileSync(stateFile, 'utf8'))
} catch {
  seen = []
}
const fresh = hits.filter((r) => !seen.includes(r.id))
if (!fresh.length) process.exit(0)
try {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(stateFile, JSON.stringify([...seen, ...fresh.map((r) => r.id)]))
} catch {
  // Reminder state is best effort; a failed write only means the reminder may repeat.
}
addContext('PostToolUse', fresh.map((r) => r.text(path)).join('\n'))
