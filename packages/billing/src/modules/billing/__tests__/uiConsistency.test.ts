/**
 * Source guards for the billing screens (Walix iteration 2).
 *
 * - B5 / B6: one screen must not mix money formats. The accounts list printed
 *   "91281.00 COP" (`toFixed` + code), the invoice page a fixed `en-US`
 *   ("COP 79,900"), and the shared `formatMoney` was called without the app
 *   locale (browser default) next to panels that passed it ("115.081 COP").
 *   Every money cell goes through `formatBillingMoney` / `formatMoney` with
 *   the locale.
 * - B3: `GET /api/billing/settings` needs `billing.settings.view`; screens
 *   that only take a hint from it read it through `useOptionalBillingSettings`
 *   (no call without the feature, no toast, no uncaught `ForbiddenError`).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

const MODULE_ROOT = path.resolve(__dirname, '..')
const UI_DIRS = ['backend', 'components', 'widgets']

async function listSources(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue
      files.push(...(await listSources(full)))
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

async function uiSources(): Promise<Array<{ file: string; source: string }>> {
  const files = (await Promise.all(UI_DIRS.map((dir) => listSources(path.join(MODULE_ROOT, dir))))).flat()
  return Promise.all(
    files.map(async (file) => ({ file: path.relative(MODULE_ROOT, file), source: await fs.readFile(file, 'utf8') })),
  )
}

/** Top-level argument count of every call to `name(` (definitions skipped). */
function callArgCounts(source: string, name: string): Array<{ line: number; args: number }> {
  const out: Array<{ line: number; args: number }> = []
  const pattern = new RegExp(`(^|[^\\w.])${name}\\(`, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source))) {
    const start = match.index + match[0].length
    const before = source.slice(Math.max(0, match.index - 12), match.index + match[1].length)
    if (/function\s*$/.test(before)) continue
    let depth = 1
    let commas = 0
    let quote: string | null = null
    let i = start
    let lastNonSpace = ''
    for (; i < source.length && depth > 0; i += 1) {
      const c = source[i]
      if (quote) {
        if (c === '\\') i += 1
        else if (c === quote) quote = null
        continue
      }
      if (c === "'" || c === '"' || c === '`') quote = c
      else if ('([{'.includes(c)) depth += 1
      else if (')]}'.includes(c)) depth -= 1
      else if (c === ',' && depth === 1) commas += 1
      if (depth > 0 && !/\s/.test(c)) lastNonSpace = c
    }
    const trailingComma = lastNonSpace === ','
    const args = commas + 1 - (trailingComma ? 1 : 0)
    out.push({ line: source.slice(0, match.index).split('\n').length, args })
  }
  return out
}

describe('billing screens: money formatting', () => {
  it('never prints money as toFixed plus the currency code', async () => {
    const offenders = (await uiSources())
      .filter(({ source }) => /toFixed\(\d\)\}?\s*\{?\s*[\w.?]*currency/i.test(source))
      .map(({ file }) => file)
    expect(offenders).toEqual([])
  })

  it('never builds its own Intl.NumberFormat (one formatter: lib/displayMoney)', async () => {
    const offenders = (await uiSources())
      .filter(({ source }) => /new Intl\.NumberFormat\(/.test(source))
      .map(({ file }) => file)
    expect(offenders).toEqual([])
  })

  it('passes the app locale to every money formatter call', async () => {
    const offenders: string[] = []
    for (const { file, source } of await uiSources()) {
      for (const name of ['formatMoney', 'formatBillingMoney']) {
        for (const call of callArgCounts(source, name)) {
          if (call.args < 3) offenders.push(`${file}:${call.line} ${name}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('billing screens: optional settings read', () => {
  it('reads /api/billing/settings only through useOptionalBillingSettings (and the settings page)', async () => {
    const allowed = new Set([
      path.join('components', 'useOptionalBillingSettings.ts'),
      path.join('backend', 'config', 'billing', 'page.tsx'),
    ])
    const offenders = (await uiSources())
      .filter(({ file, source }) => !allowed.has(file) && /['"`]\/api\/billing\/settings['"`?]/.test(source))
      .map(({ file }) => file)
    expect(offenders).toEqual([])
  })
})
