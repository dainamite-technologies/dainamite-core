import {
  applyInvoiceLineSetting,
  CONNECTOR_CONFIG_MODULE,
  INVOICE_LINE_CHARGE_NAMES_KEY,
  readInvoiceLineChargeNames,
  setInvoiceLineChargeNames,
  withChargeNameDescriptions,
} from '../../lib/invoiceLineDescriptions'
import { mapSubscriptionItemsToBillingItems, type CpqSubscriptionItem } from '../../lib/chargeMapper'
import { parseInvoiceLineNamesArgs } from '../../cli'

const items: CpqSubscriptionItem[] = [
  {
    subscriptionItemId: 'si-1',
    productName: 'Fibra 300',
    quantity: 1,
    charges: [
      { type: 'recurring', unitPrice: 100, description: 'Recurring charge', name: 'Servicio mensual' },
      { type: 'one_time', amount: 50, description: 'One-time charge', name: 'Instalación única' },
    ],
  },
  {
    subscriptionItemId: 'si-2',
    productName: 'IP fija',
    quantity: 1,
    charges: [{ type: 'recurring', unitPrice: 10, description: 'Recurring charge' }],
  },
]

function container(values: Record<string, unknown> | 'missing' | 'failing') {
  const setValue = jest.fn(async () => null)
  const getValue = jest.fn(async (_module: string, _name: string, options?: { defaultValue?: unknown; scope?: { tenantId?: string | null } }) => {
    if (values === 'failing') throw new Error('db down')
    if (values === 'missing') return null
    const key = options?.scope?.tenantId ?? 'instance'
    return key in values ? values[key] : (values.instance ?? options?.defaultValue ?? null)
  })
  return {
    resolve: (name: string) => {
      if (name === 'moduleConfigService' && values !== 'missing') return { getValue, setValue }
      throw new Error(`not registered: ${name}`)
    },
    getValue,
    setValue,
  }
}

const descriptions = (mapped: Array<{ description: string }>) => mapped.map((item) => item.description)

describe('invoice line charge names setting (spec 2026-12-11 Walix seams, item 6)', () => {
  it('reads off by default, without the configs module, and on a read failure', async () => {
    expect(await readInvoiceLineChargeNames(container({}), 't-1')).toBe(false)
    expect(await readInvoiceLineChargeNames(container('missing'), 't-1')).toBe(false)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await readInvoiceLineChargeNames(container('failing'), 't-1')).toBe(false)
    warn.mockRestore()
  })

  it('reads the tenant value, then the instance value', async () => {
    const c = container({ 't-1': true })
    expect(await readInvoiceLineChargeNames(c, 't-1')).toBe(true)
    expect(c.getValue).toHaveBeenCalledWith(CONNECTOR_CONFIG_MODULE, INVOICE_LINE_CHARGE_NAMES_KEY, { defaultValue: false, scope: { tenantId: 't-1' } })
    expect(await readInvoiceLineChargeNames(container({ instance: true }), 't-2')).toBe(true)
    expect(await readInvoiceLineChargeNames(container({ 't-1': false, instance: true }), 't-1')).toBe(false)
  })

  it('stores the value per tenant or instance-wide', async () => {
    const c = container({})
    await setInvoiceLineChargeNames(c, true, { tenantId: 't-1' })
    await setInvoiceLineChargeNames(c, false, { tenantId: null })
    expect(c.setValue.mock.calls).toEqual([
      ['cpq_billing_connector', 'invoice_line_charge_names', true, { tenantId: 't-1' }],
      ['cpq_billing_connector', 'invoice_line_charge_names', false, { tenantId: null }],
    ])
    await expect(setInvoiceLineChargeNames(container('missing'), true, { tenantId: null })).rejects.toThrow('configs module')
  })

  it('keeps today\'s text with the setting off', async () => {
    const payload = await applyInvoiceLineSetting(container({}), { tenantId: 't-1', items })
    expect(payload.items).toBe(items)
    const mapped = mapSubscriptionItemsToBillingItems({ subscriptionId: 'sub-1', items: payload.items!, billStartDate: '2026-12-11' })
    expect(descriptions(mapped)).toEqual(['Fibra 300 - Recurring charge', 'Fibra 300 - One-time charge', 'IP fija - Recurring charge'])
  })

  it('uses the CPQ charge name with the setting on, the generic text for a charge without one', async () => {
    const payload = await applyInvoiceLineSetting(container({ 't-1': true }), { tenantId: 't-1', items })
    const mapped = mapSubscriptionItemsToBillingItems({ subscriptionId: 'sub-1', items: payload.items!, billStartDate: '2026-12-11' })
    expect(descriptions(mapped)).toEqual(['Fibra 300 - Servicio mensual', 'Fibra 300 - Instalación única', 'IP fija - Recurring charge'])
    expect(mapped.map((item) => item.sourceRef)).toEqual(['cpq-sub-1-si-1-recurring', 'cpq-sub-1-si-1-one_time', 'cpq-sub-1-si-2-recurring'])
  })

  it('does not change the event payload, and covers added and changed items', async () => {
    const before = JSON.stringify(items)
    const payload = await applyInvoiceLineSetting(container({ instance: true }), { tenantId: 't-1', addedItems: items, changedItems: items })
    expect(JSON.stringify(items)).toBe(before)
    expect(payload.addedItems![0].charges[0].description).toBe('Servicio mensual')
    expect(payload.changedItems![0].charges[1].description).toBe('Instalación única')
    expect(payload).not.toHaveProperty('items')
  })

  it('withChargeNameDescriptions ignores a blank name', () => {
    const [item] = withChargeNameDescriptions([{ ...items[1], charges: [{ type: 'recurring', unitPrice: 1, description: 'Recurring charge', name: '  ' }] }])
    expect(item.charges[0].description).toBe('Recurring charge')
  })
})

describe('invoice-line-names CLI arguments', () => {
  it('reads --on / --off and --tenant', () => {
    expect(parseInvoiceLineNamesArgs(['--on'])).toEqual({ enable: true, tenantId: null })
    expect(parseInvoiceLineNamesArgs(['--off', '--tenant', 't-1'])).toEqual({ enable: false, tenantId: 't-1' })
    expect(parseInvoiceLineNamesArgs([])).toEqual({ enable: null, tenantId: null })
  })

  it('refuses conflicting or unknown arguments', () => {
    expect(parseInvoiceLineNamesArgs(['--on', '--off'])).toHaveProperty('error')
    expect(parseInvoiceLineNamesArgs(['--tenant'])).toHaveProperty('error')
    expect(parseInvoiceLineNamesArgs(['--yes'])).toHaveProperty('error')
  })
})
