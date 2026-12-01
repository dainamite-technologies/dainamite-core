/**
 * @jest-environment node
 *
 * Phase row layout (PR #153 UI round 3): the price cell (price type + amount
 * with its currency suffix) overflowed the card's right edge, most visibly on
 * the read-only (invoiced) first phase. Every grid cell may shrink (min-w-0),
 * the price controls wrap, and the amount input takes the remaining width.
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{(\w+)\}/g, (m, name: string) => (params && params[name] !== undefined ? String(params[name]) : m)),
  useLocale: () => 'en',
}))
jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: (p: { children: React.ReactNode }) => <button>{p.children}</button>,
}))
jest.mock('@open-mercato/ui/primitives/icon-button', () => ({
  IconButton: (p: { children: React.ReactNode }) => <button>{p.children}</button>,
}))
jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (p: { className?: string; disabled?: boolean }) => <input className={p.className} disabled={p.disabled} />,
}))
jest.mock('@open-mercato/ui/primitives/select', () => {
  const Pass = (p: { children?: React.ReactNode }) => <>{p.children}</>
  return {
    Select: Pass,
    SelectTrigger: (p: { children?: React.ReactNode; className?: string }) => <span data-trigger={p.className ?? ''}>{p.children}</span>,
    SelectValue: () => null,
    SelectContent: Pass,
    SelectItem: Pass,
  }
})

import { PhaseEditor } from '../PhaseEditor'
import { newPhaseRow } from '../../lib/phaseEditorRows'

function render(billedToDate: string | null) {
  return renderToStaticMarkup(
    <PhaseEditor
      rows={[
        newPhaseRow({ priceType: 'fixed', value: '199', durationCount: '1', durationUnit: 'month' }),
        newPhaseRow({ priceType: 'percent_off', value: '50', durationCount: '2', durationUnit: 'month' }),
      ]}
      onChange={() => {}}
      billStartDate="2026-11-01"
      currencyCode="PLN"
      billedToDate={billedToDate}
    />,
  )
}

/** The opening tag of the element carrying `data-testid`. */
function tagOf(html: string, testId: string): string {
  const match = html.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))
  if (!match) throw new Error(`no element ${testId}`)
  return match[0]
}

describe('PhaseEditor row layout', () => {
  it('uses two columns below very wide screens, so four fields never squeeze one card', () => {
    const fields = tagOf(render(null), 'billing-phase-row-0-fields')
    expect(fields).toContain('sm:grid-cols-2')
    expect(fields).toContain('2xl:grid-cols-4')
    expect(fields).not.toMatch(/\bsm:grid-cols-4\b/)
  })

  it('lets the price cell shrink and wrap, with the amount (and its PLN suffix) taking the free width', () => {
    // First phase fully invoiced = read-only, the case the UI check flagged.
    const html = render('2026-11-30')
    const price = tagOf(html, 'billing-phase-row-0-price')
    expect(price).toContain('min-w-0')
    const afterPrice = html.slice(html.indexOf('data-testid="billing-phase-row-0-price"'))
    expect(afterPrice).toMatch(/class="flex min-w-0 flex-wrap gap-2"/)
    expect(afterPrice).toMatch(/class="relative min-w-\[7rem\] flex-1"/)
    expect(afterPrice).toContain('PLN')
    expect(afterPrice).toMatch(/data-trigger="min-w-\[8rem\] flex-1"/)
  })
})
