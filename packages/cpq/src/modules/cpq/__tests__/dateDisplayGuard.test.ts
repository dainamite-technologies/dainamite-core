/**
 * Source guard (Walix iteration 2, UI test follow-up): CPQ screens render
 * dates in the UI language through `formatDisplayDate` /
 * `formatDisplayDateTime` (`@open-mercato/ui/primitives/date-format`) with
 * `useLocale()`. `toLocaleDateString()` / `toLocaleString()` follow the
 * browser locale, so a Polish UI showed US dates next to Polish ones, and
 * `new Date('YYYY-MM-DD')` read a day as UTC midnight (the previous day west
 * of UTC).
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

const MODULE_ROOT = path.resolve(__dirname, '..')

async function listTsx(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === '__integration__') continue
      files.push(...(await listTsx(full)))
    } else if (entry.name.endsWith('.tsx') && !/\.test\.tsx$/.test(entry.name)) {
      files.push(full)
    }
  }
  return files
}

describe('cpq screens: dates follow the UI language', () => {
  it('has no browser-locale date render (toLocaleDateString / toLocaleString) in non-test tsx', async () => {
    const files = await listTsx(MODULE_ROOT)
    expect(files.length).toBeGreaterThan(0)
    const offenders: string[] = []
    for (const file of files) {
      const source = await fs.readFile(file, 'utf8')
      source.split('\n').forEach((line, idx) => {
        if (/\.toLocale(Date)?String\(/.test(line)) offenders.push(`${path.relative(MODULE_ROOT, file)}:${idx + 1}`)
      })
    }
    expect(offenders).toEqual([])
  })
})
