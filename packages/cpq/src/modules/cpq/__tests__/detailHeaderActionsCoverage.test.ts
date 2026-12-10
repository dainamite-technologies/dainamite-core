/**
 * Header action coverage guard for CPQ record pages.
 *
 * Every record page (`backend/**\/[param]/page.tsx` or `[param]/detail/page.tsx`)
 * MUST render its header buttons through `DetailHeaderActions` with a spot
 * from `lib/detailHeaderActions.ts`, so other modules can inject buttons into
 * the same row. See `.ai/skills/record-header-actions/SKILL.md`.
 *
 * Static check (reads source), no module loading.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import * as contract from '../lib/detailHeaderActions'

const BACKEND_ROOT = path.resolve(__dirname, '..', 'backend')

/** Dynamic-segment pages that are not record pages. */
const NOT_RECORD_PAGES: Record<string, string> = {
  'cpq/wizards/[definitionCode]/page.tsx': 'wizard runner, not a record view (the record view is .../detail)',
}

async function findRecordPages(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === '_components') return []
        return findRecordPages(full)
      }
      return entry.name === 'page.tsx' && /\/\[[^/\]]+\](\/detail)?\/page\.tsx$/.test(full) ? [full] : []
    }),
  )
  return nested.flat()
}

const spotIds = Object.values(contract)
  .filter((value): value is { spotId: string } => typeof value === 'object' && value !== null && 'spotId' in value)
  .map((value) => value.spotId)

it('declares one unique `<module>.<entity>.detail:header-actions` spot per constant', () => {
  expect(spotIds.length).toBeGreaterThan(0)
  expect(new Set(spotIds).size).toBe(spotIds.length)
  for (const spotId of spotIds) expect(spotId).toMatch(/^cpq\.[a-z_]+\.detail:header-actions$/)
})

it('renders the header buttons of every record page through DetailHeaderActions', async () => {
  const pages = (await findRecordPages(BACKEND_ROOT))
    .map((file) => path.relative(BACKEND_ROOT, file))
    .filter((rel) => !(rel in NOT_RECORD_PAGES))
  expect(pages.length).toBeGreaterThan(0)

  const missing: string[] = []
  for (const rel of pages) {
    const source = await fs.readFile(path.join(BACKEND_ROOT, rel), 'utf8')
    const usesComponent = /<DetailHeaderActions\b/.test(source)
    const usesContract = /_HEADER_ACTIONS\.spotId\b/.test(source)
    if (!usesComponent || !usesContract) missing.push(rel)
  }
  expect(missing).toEqual([])
})
