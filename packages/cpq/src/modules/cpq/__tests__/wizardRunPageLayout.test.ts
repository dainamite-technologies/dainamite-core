import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The wizard run page (`/backend/cpq/wizards/<code>`) uses the full content
 * width like the other backend pages; it used to be a centered 900px column
 * (`max-w-[900px] mx-auto`). The page loads its definition in an effect, so a
 * server render shows only the loading text: check the source instead.
 */
const PAGE = path.resolve(__dirname, '../backend/cpq/wizards/[definitionCode]/page.tsx')

describe('wizard run page layout', () => {
  const source = readFileSync(PAGE, 'utf8')

  it('does not center the runner in a fixed-width column', () => {
    expect(source).not.toMatch(/max-w-\[900px\]/)
    expect(source).not.toMatch(/mx-auto/)
  })

  it('still renders the runner', () => {
    expect(source).toMatch(/<WizardRunner\b/)
  })
})
