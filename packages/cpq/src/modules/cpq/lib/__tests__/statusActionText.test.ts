/**
 * Review #5 / #6 / #8: what the operator reads about status actions is
 * translated and names things; no enum codes, ids or ISO dates.
 */
import {
  alsoResumedItemNames,
  billingCycleText,
  inventoryStatusText,
  localToday,
  scheduledStatusText,
  statusActionErrorText,
  statusActionSuccessText,
  changeLogStatusReasonCode,
  statusReasonCodeKey,
  statusReasonCodeLabel,
  statusReasonText,
  stopPeriodText,
  visibleMetadataEntries,
} from '../statusActionText'
import en from '../../i18n/en.json'
import pl from '../../i18n/pl.json'
import de from '../../i18n/de.json'
import es from '../../i18n/es.json'

function translator(dict: Record<string, string>) {
  return (key: string, fallbackOrParams?: string | Record<string, unknown>, params?: Record<string, unknown>) => {
    const template = dict[key] ?? (typeof fallbackOrParams === 'string' ? fallbackOrParams : key)
    const vars = (typeof fallbackOrParams === 'object' ? fallbackOrParams : params) ?? {}
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match))
  }
}

const t = translator(en as Record<string, string>)
const fmtDay = (day: string) => `D(${day})`
const label = (status: string) => inventoryStatusText(t as never, status)
const RAW = /\b(paused|suspended|grace|no_charge|pause|suspend)\b/

describe('change log reason (review #5)', () => {
  it('maps the action code to its label, never the raw code', () => {
    expect(statusReasonCodeLabel(t as never, 'pause')).toBe('Pause')
    expect(statusReasonCodeLabel(t as never, 'scheduled_change_applied')).toBe('Applied automatically on its date')
    expect(statusReasonCodeLabel(t as never, 'customer_request')).toBeNull()
  })
})

describe('outcomes and refusals (review #6)', () => {
  it('a success flash names the target with a formatted date', () => {
    expect(statusActionSuccessText(t as never, { action: 'pause', target: 'Router', fromDate: '2026-12-01', effect: 'now', today: '2026-12-01' }, label, fmtDay))
      .toBe('Router: Paused from D(2026-12-01).')
    expect(statusActionSuccessText(t as never, { action: 'pause', target: 'Router', fromDate: '2027-02-01', effect: 'scheduled', today: '2026-12-01' }, label, fmtDay))
      .toBe('Pause of Router scheduled from D(2027-02-01).')
    expect(statusActionSuccessText(t as never, { action: 'resume', target: 'Router', fromDate: '2026-12-01', effect: 'dates_only', today: '2026-12-01' }, label, fmtDay))
      .toContain('cancelled')
  })

  it('a 409 code becomes a translated sentence with status labels', () => {
    const text = statusActionErrorText(t as never, { code: 'action_not_allowed', action: 'pause', currentStatus: 'suspended', error: "Cannot pause an item in status 'suspended'" }, 'Router', label)
    expect(text).toBe('Pause is not possible while Router is Suspended.')
    expect(text).not.toMatch(RAW)
    const pl_ = translator(pl as Record<string, string>)
    expect(statusActionErrorText(pl_ as never, { code: 'action_not_allowed', action: 'pause', currentStatus: 'suspended' }, 'Router', (s) => inventoryStatusText(pl_ as never, s)))
      .toBe('Wstrzymaj: niemożliwe, gdy Router ma status Zawieszony.')
    expect(statusActionErrorText(t as never, {}, 'Router', label)).toBe('The status change failed.')
  })

  it('localToday uses the local calendar day, not UTC', () => {
    expect(localToday(new Date(2026, 11, 1, 23, 30))).toBe('2026-12-01')
  })
})

describe('dates and schedules (review #3 / #8)', () => {
  it('stop periods and scheduled changes use the day formatter, never ISO', () => {
    expect(stopPeriodText(t as never, { status: 'paused', statusFromDate: '2027-01-10', statusToDate: '2027-01-19', statusChargeBehavior: 'no_charge' }, fmtDay))
      .toBe('from D(2027-01-10) until D(2027-01-19) · no charge')
    expect(scheduledStatusText(t as never, [{ action: 'pause', fromDate: '2027-02-01' }, { action: 'terminate', fromDate: '2027-04-01' }], fmtDay))
      .toBe('Pause scheduled from D(2027-02-01) · Termination scheduled from D(2027-04-01)')
    expect(scheduledStatusText(t as never, [], fmtDay)).toBeNull()
  })

  it('a whole-subscription resume lists the items stopped on their own', () => {
    const names = alsoResumedItemNames(
      { status: 'suspended', statusFromDate: '2026-11-01' },
      [
        { name: 'Internet', status: 'suspended', statusFromDate: '2026-11-01' },
        { name: 'Mobile', status: 'paused', statusFromDate: '2026-10-15', children: [{ name: 'SIM', status: 'active', scheduledStatuses: [{ action: 'pause', fromDate: '2027-02-01' }] }] },
      ],
    )
    expect(names).toEqual(['Mobile', 'SIM'])
  })
})

describe('translations', () => {
  const keys = Object.keys(en as Record<string, string>).filter((key) =>
    key.startsWith('cpq.inventory.statusActions.') || key.startsWith('cpq.ai.statusTool.') || key === 'cpq.billingPeriod.field.unsupported'
    || key === 'cpq.priceAdjustments.errors.MERGED_PHASES_TOO_MANY' || key.startsWith('cpq.inventory.subscriptions.detail.arc.'))
  it.each([['pl', pl], ['de', de], ['es', es]])('%s has every status-action key', (_lang, dict) => {
    for (const key of keys) expect(Object.keys(dict as Record<string, string>)).toContain(key)
  })
  it('new strings have no long dashes', () => {
    for (const dict of [en, pl, de, es] as Array<Record<string, string>>) {
      for (const key of ['cpq.inventory.statusActions.errors.notAllowed', 'cpq.inventory.statusActions.done.scheduled', 'cpq.ai.statusTool.scheduledStatus', 'cpq.inventory.subscriptions.detail.arc.cancelHint']) {
        expect(dict[key]).not.toMatch(/[\u2013\u2014]/)
      }
    }
  })
})

describe('subscription detail labels (UI review round 2)', () => {
  it('names the billing cycle in the operator language, never the raw code', () => {
    const plT = translator(pl as Record<string, string>)
    expect(billingCycleText(t as never, 'monthly')).toBe('Every month')
    expect(billingCycleText(plT as never, 'monthly')).toBe('Co miesiąc')
    expect(billingCycleText(plT as never, 'quarterly')).toBe('Co 3 miesiące')
    expect(billingCycleText(t as never, 'weekly')).toBe('Other billing cycle')
  })

  it('labels asset statuses too, and an unknown status without echoing it', () => {
    const plT = translator(pl as Record<string, string>)
    for (const status of ['pending', 'delivered', 'active', 'returned', 'cancelled', 'superseded']) {
      expect(inventoryStatusText(plT as never, status)).not.toBe(status)
    }
    expect(inventoryStatusText(t as never, 'delivered')).toBe('Delivered')
    expect(inventoryStatusText(t as never, 'brand_new')).toBe('Other status')
  })

  it('hides the internal scheduling keys from the metadata panel', () => {
    const metadata = { scheduledStatuses: [{ action: 'pause', fromDate: '2026-12-20' }], nextScheduledStatusDate: '2026-12-20', site: 'Warsaw' }
    expect(visibleMetadataEntries(metadata)).toEqual([['site', 'Warsaw']])
    expect(visibleMetadataEntries(null)).toEqual([])
  })
})

describe('structured status reason codes (B6: Walix funding reasons in Spanish)', () => {
  // An app module ships the label of its own code in its dictionaries.
  const appEs = translator({ ...(es as Record<string, string>), 'cpq.statusReasonCodes.walix.funding.insufficient_funds': 'Fondos insuficientes' })

  it('uses the key cpq.statusReasonCodes.<code> (dots in the code kept)', () => {
    expect(statusReasonCodeKey('walix.funding.grace')).toBe('cpq.statusReasonCodes.walix.funding.grace')
  })

  it('shows the translated label of a known code instead of the stored text', () => {
    expect(statusReasonText(appEs as never, 'walix.funding.insufficient_funds', 'Insufficient funds')).toBe('Fondos insuficientes')
  })

  it('falls back to the stored text for a code without a label, and for rows without a code', () => {
    expect(statusReasonText(appEs as never, 'walix.funding.grace', 'Funding grace')).toBe('Funding grace')
    expect(statusReasonText(appEs as never, null, '  Customer travel ')).toBe('Customer travel')
    expect(statusReasonText(appEs as never, null, null)).toBeNull()
    expect(statusReasonText(appEs as never, 'walix.funding.grace', '')).toBeNull()
  })

  it('never shows the raw key when the translator answers the key itself', () => {
    const keyEcho = (key: string) => key
    expect(statusReasonText(keyEcho as never, 'walix.funding.grace', 'Funding grace')).toBe('Funding grace')
  })

  it('reads the code of a change-log row from its status lines', () => {
    expect(changeLogStatusReasonCode([
      { action: 'status' },
      { action: 'status', statusReasonCode: 'walix.funding.grace' },
    ])).toBe('walix.funding.grace')
    expect(changeLogStatusReasonCode([{ action: 'add', statusReasonCode: 'x' }])).toBeNull()
    expect(changeLogStatusReasonCode(null)).toBeNull()
  })
})
