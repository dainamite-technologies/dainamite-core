import {
  ASSET_TYPES,
  ORDER_PATH_STATUSES,
  ORDER_TERMINAL_STATUSES,
  arcReasonLabel,
  arcReasonOptions,
  arcStepLabel,
  assetTypeLabel,
  cancelledScheduledText,
  chargeTypeLabel,
  configurationEntries,
  customerText,
  englishText,
  offeringLifecycleLabel,
  orderStatusLabel,
  quoteTypeLabel,
  specificationLifecycleLabel,
  statusChangeText,
  type Translate,
} from '../viewText'
import { ARC_REASON_CODES } from '../../services/types'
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

describe('assetTypeLabel', () => {
  it('translates every asset type, never the raw code', () => {
    for (const type of ASSET_TYPES) {
      const text = assetTypeLabel(polish, type)
      expect(text).not.toBe(type)
      expect(text).not.toContain('_')
    }
    expect(assetTypeLabel(polish, 'one_time')).toBe('Jednorazowy')
    expect(assetTypeLabel(englishText, 'one_time')).toBe('One-time')
  })

  it('reads "Other type" for an unknown or missing type', () => {
    expect(assetTypeLabel(englishText, 'rental')).toBe('Other type')
    expect(assetTypeLabel(polish, null)).toBe('Inny typ')
  })
})

describe('chargeTypeLabel', () => {
  it('labels mrc / nrc / usage and an unknown type', () => {
    expect(chargeTypeLabel(englishText, 'mrc')).toBe('MRC')
    expect(chargeTypeLabel(englishText, 'nrc')).toBe('NRC')
    expect(chargeTypeLabel(polish, 'usage')).toBe('Wg zużycia')
    expect(chargeTypeLabel(polish, 'setup')).toBe('Inna opłata')
  })
})

describe('quoteTypeLabel', () => {
  it('translates the ARC quote types and never echoes an unknown type', () => {
    expect(quoteTypeLabel(polish, 'amend')).toBe('zmiana')
    expect(quoteTypeLabel(polish, 'renew')).toBe('odnowienie')
    expect(quoteTypeLabel(polish, 'cancel')).toBe('anulowanie')
    expect(quoteTypeLabel(englishText, 'weird')).toBe('other change')
  })
})

describe('arcReasonLabel / arcReasonOptions', () => {
  it('labels every ARC reason code of the server enum, never the raw code', () => {
    for (const code of ARC_REASON_CODES) {
      expect(arcReasonLabel(polish, code)).not.toBe(code)
      expect(arcReasonLabel(polish, code)).not.toBe('Nieznany powód')
    }
    expect(arcReasonLabel(polish, 'customer-request')).toBe('Prośba klienta')
    expect(arcReasonLabel(englishText, 'fraud')).toBe('Unknown reason')
  })

  it('offers the reasons in the server order with their labels', () => {
    const options = arcReasonOptions(englishText)
    expect(options.map((o) => o.value)).toEqual([...ARC_REASON_CODES])
    expect(options[0]).toEqual({ value: 'upgrade', label: 'Upgrade' })
  })
})

describe('arcStepLabel', () => {
  it('names each drawer step instead of its id', () => {
    const steps = ['pick-action', 'pick-targets', 'config-renew', 'config-cancel', 'review', 'submitting', 'done']
    for (const step of steps) {
      const text = arcStepLabel(polish, step)
      expect(text).not.toBe(step)
      expect(text).not.toMatch(/-/)
    }
    expect(arcStepLabel(polish, 'pick-targets')).toBe('Wybór subskrypcji')
    expect(arcStepLabel(englishText, 'pick-targets')).toBe('Choose subscriptions')
    expect(arcStepLabel(englishText, 'later')).toBe('Next step')
  })
})

describe('configurationEntries', () => {
  const attributes = [
    { code: 'bandwidth', name: 'Bandwidth', attributeType: 'select', options: [{ value: '100m', label: '100 Mbit/s' }] },
    { code: 'addons', name: 'Add-ons', attributeType: 'multi-select', options: [{ value: 'ip', label: 'Static IP' }, { value: 'tv', label: 'TV' }] },
  ]

  it('leaves out the internal keys CPQ writes for itself', () => {
    const entries = configurationEntries(englishText, {
      offeringName: 'Fiber 100', offeringId: 'x', offeringCode: 'FIB', _arcMirroredName: 'Old', _arcPriceFrozen: true, bandwidth: '100m',
    }, attributes)
    expect(entries.map((e) => e.key)).toEqual(['bandwidth'])
  })

  it('names keys by their attribute and values by their option labels', () => {
    expect(configurationEntries(polish, { bandwidth: '100m', addons: ['ip', 'tv'] }, attributes)).toEqual([
      { key: 'bandwidth', label: 'Bandwidth', value: '100 Mbit/s' },
      { key: 'addons', label: 'Add-ons', value: 'Static IP, TV' },
    ])
  })

  it('puts an unnamed key into words and booleans as Yes / No, skipping empty values', () => {
    expect(configurationEntries(polish, { accessType: 'gpon', static_ip: true, note: '', extra: null })).toEqual([
      { key: 'accessType', label: 'Access type', value: 'gpon' },
      { key: 'static_ip', label: 'Static ip', value: 'Tak' },
    ])
  })

  it('is empty for a missing configuration', () => {
    expect(configurationEntries(englishText, null)).toEqual([])
  })

  it('shows a reference id as the label stored with it, and hides the labels map', () => {
    const reference = [{ code: 'service_address', name: 'Service address', attributeType: 'reference' }]
    expect(configurationEntries(englishText, {
      service_address: '7ff1bc76-9ce4-42fb-8460-556c786579f4',
      _referenceLabels: { service_address: 'Calle 10 # 5-20, Bogota' },
    }, reference)).toEqual([
      { key: 'service_address', label: 'Service address', value: 'Calle 10 # 5-20, Bogota' },
    ])
  })

  it('keeps the id when no label was stored for it', () => {
    const entries = configurationEntries(englishText, { service_address: 'abc', _referenceLabels: { other: 'X', service_address: '  ' } })
    expect(entries).toEqual([{ key: 'service_address', label: 'Service address', value: 'abc' }])
  })
})
