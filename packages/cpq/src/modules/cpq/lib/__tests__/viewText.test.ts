import {
  ORDER_PATH_STATUSES,
  ORDER_TERMINAL_STATUSES,
  cancelledScheduledText,
  customerText,
  englishText,
  offeringLifecycleLabel,
  orderStatusLabel,
  specificationLifecycleLabel,
  statusChangeText,
  type Translate,
} from '../viewText'
import pl from '../../i18n/pl.json'

const polish: Translate = (key, fallback, params) => {
  const dict = pl as Record<string, string>
  const template = dict[key] ?? fallback
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (params && params[name] !== undefined ? String(params[name]) : match))
}

const day = (value: string) => `<${value}>`
const label = (status: string) => `[${status}]`

describe('orderStatusLabel', () => {
  it('translates every order status on the path, never the raw code', () => {
    for (const status of [...ORDER_PATH_STATUSES, ...ORDER_TERMINAL_STATUSES]) {
      const text = orderStatusLabel(polish, status)
      expect(text).not.toBe(status)
      expect(text.length).toBeGreaterThan(0)
    }
    expect(orderStatusLabel(polish, 'pending_activation')).toBe('Oczekuje na aktywację')
    expect(orderStatusLabel(englishText, 'pending_activation')).toBe('Pending Activation')
  })

  it('reads "Unknown status" for an unknown code', () => {
    expect(orderStatusLabel(englishText, 'weird_status')).toBe('Unknown status')
    expect(orderStatusLabel(polish, null)).toBe('Nieznany status')
  })
})

describe('specificationLifecycleLabel / offeringLifecycleLabel', () => {
  it('translates each lifecycle status with the keys of the edit selects, never the raw code', () => {
    expect(['draft', 'active', 'deprecated'].map((status) => specificationLifecycleLabel(polish, status)))
      .toEqual(['Wersja robocza', 'Aktywna', 'Wycofana'])
    expect(['draft', 'active', 'deprecated'].map((status) => offeringLifecycleLabel(polish, status)))
      .toEqual(['Wersja robocza', 'Aktywny', 'Wycofany'])
    expect(specificationLifecycleLabel(englishText, 'deprecated')).toBe('Deprecated')
    expect(offeringLifecycleLabel(englishText, 'draft')).toBe('Draft')
  })

  it('reads "Unknown status" for an unknown or missing code', () => {
    expect(specificationLifecycleLabel(englishText, 'retired')).toBe('Unknown status')
    expect(offeringLifecycleLabel(polish, null)).toBe('Nieznany status')
  })
})

describe('customerText', () => {
  it('shows the name, trimmed', () => {
    expect(customerText(englishText, '  Acme Sp. z o.o. ')).toBe('Acme Sp. z o.o.')
  })

  it('falls back to a translated "Unknown customer", never an id', () => {
    expect(customerText(englishText, null)).toBe('Unknown customer')
    expect(customerText(polish, '   ')).toBe('Nieznany klient')
  })
})

describe('cancelledScheduledText', () => {
  it('names each cancelled stop with its date', () => {
    expect(cancelledScheduledText(polish, [{ status: 'paused', fromDate: '2026-12-20' }], day))
      .toBe('Anulowano zaplanowane wstrzymanie od <2026-12-20>')
    expect(cancelledScheduledText(englishText, [
      { status: 'suspended', fromDate: '2026-12-20' },
      { status: 'grace', fromDate: '2027-01-05' },
    ], day)).toBe('Cancelled scheduled suspension from <2026-12-20>; Cancelled scheduled grace period from <2027-01-05>')
  })

  it('is null when there is nothing dated to show', () => {
    expect(cancelledScheduledText(englishText, undefined, day)).toBeNull()
    expect(cancelledScheduledText(englishText, [{ status: 'paused', fromDate: null }], day)).toBeNull()
  })

  it('uses a generic text for an unknown status', () => {
    expect(cancelledScheduledText(englishText, [{ status: 'odd', fromDate: '2026-12-20' }], day))
      .toBe('Cancelled scheduled status change from <2026-12-20>')
  })
})

describe('statusChangeText', () => {
  it('renders a resume that only cancelled a scheduled pause as the cancellation, not "Active → Active"', () => {
    const text = statusChangeText(polish, {
      fromStatus: 'active', toStatus: 'active', effectiveDate: '2026-12-01',
      cancelledScheduled: [{ status: 'paused', fromDate: '2026-12-20' }],
    }, day, label)
    expect(text).toBe('Anulowano zaplanowane wstrzymanie od <2026-12-20>')
    expect(text).not.toContain('→')
  })

  it('keeps "A → B from date" for a real transition, even when it also cancelled a stop', () => {
    expect(statusChangeText(englishText, {
      fromStatus: 'paused', toStatus: 'active', effectiveDate: '2026-12-01',
      cancelledScheduled: [{ status: 'paused', fromDate: '2026-12-20' }],
    }, day, label)).toBe('[paused] → [active] from <2026-12-01>')
  })

  it('marks scheduled and applied moves', () => {
    expect(statusChangeText(englishText, { fromStatus: 'active', toStatus: 'paused', effectiveDate: '2026-12-20', scheduled: true }, day, label))
      .toBe('[active] → [paused] from <2026-12-20> (scheduled)')
    expect(statusChangeText(englishText, { toStatus: 'paused', applied: true }, day, label))
      .toBe('[paused] (applied on its date)')
  })
})
