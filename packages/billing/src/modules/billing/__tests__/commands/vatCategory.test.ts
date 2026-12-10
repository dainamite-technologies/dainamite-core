/**
 * VAT category commands (spec 2026-12-10, Phase 2, UC-B11): the item code
 * must be in the organization's settings list (422
 * `billing.item.tax_category_unknown`), items without one behave as before,
 * the settings list round-trips and refuses removing a code still in use,
 * and memo / operator lines carry the snapshot.
 */
jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return { ...actual, emitCrudSideEffects: jest.fn(async () => undefined) }
})

import {
  bulkCreateItemsCommand,
  changeItemPriceCommand,
  createItemCommand,
  updateItemCommand,
} from '../../commands/items'
import { updateSettingsCommand } from '../../commands/settings'
import { createMemoCommand } from '../../commands/memos'
import { addDraftLineCommand, editDraftLineCommand } from '../../commands/invoices'
import {
  BillingAccount,
  BillingInvoice,
  BillingInvoiceLine,
  BillingItem,
  BillingSettings,
} from '../../data/entities'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ITEM = '33333333-3333-4333-8333-333333333333'
const ACCOUNT = '44444444-4444-4444-8444-444444444444'
const INVOICE = '55555555-5555-4555-8555-555555555555'
const LINE = '66666666-6666-4666-8666-666666666666'
const scope = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

const CATEGORIES = [
  { code: 'exempt', labels: { en: 'Exempt', de: 'Steuerfrei' } },
  { code: 'excluded', labels: { en: 'Not subject to VAT' } },
]

function env(rows: { settings?: Row; item?: Row | null; invoice?: Row | null; line?: Row | null; lines?: Row[]; inUse?: Row[] } = {}) {
  const settings: Row = rows.settings ?? { id: 's-1', ...scope, defaultTaxRate: '23', taxCategories: CATEGORIES }
  const account: Row = { id: ACCOUNT, ...scope, invoiceLanguage: 'de', currencyCode: 'EUR' }
  const created: Array<{ entity: unknown; data: Row }> = []
  const em = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === BillingSettings) return settings
      if (entity === BillingAccount) return account
      if (entity === BillingItem) return rows.item ?? null
      if (entity === BillingInvoice) return rows.invoice ?? null
      if (entity === BillingInvoiceLine) return rows.line ?? null
      return null
    }),
    find: jest.fn(async (entity: unknown) => {
      if (entity === BillingAccount) return [account]
      if (entity === BillingItem) return rows.inUse ?? []
      if (entity === BillingInvoiceLine) return rows.lines ?? []
      return []
    }),
    execute: jest.fn(async () => []),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: data.id ?? `new-${created.length + 1}`, ...data }
      created.push({ entity, data: row })
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(),
    fork: jest.fn(),
  }
  em.transactional.mockImplementation(async (fn: (tem: unknown) => Promise<unknown>) => fn(em))
  em.fork.mockReturnValue(em)
  const ctx = {
    container: {
      resolve: jest.fn((name: string) => (name === 'dataEngine' ? {} : em)),
      hasRegistration: jest.fn(() => false),
    },
    auth: { sub: 'u', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: null,
  }
  const createdOf = (entity: unknown) => created.filter((c) => c.entity === entity).map((c) => c.data)
  return { em, ctx, settings, createdOf }
}

const itemEntry = {
  billAccountId: ACCOUNT,
  type: 'recurring' as const,
  billStartDate: new Date('2026-12-01T00:00:00Z'),
  description: 'Internet',
  rateJson: { unit_price: 10 },
  taxRate: 0,
}
const newItem = { ...scope, ...itemEntry }

describe('items: taxCategory', () => {
  it('create stores a known code', async () => {
    const e = env()
    await createItemCommand.execute({ ...newItem, taxCategory: 'exempt' }, e.ctx as never)
    expect(e.createdOf(BillingItem)[0]).toMatchObject({ taxCategory: 'exempt', taxRate: '0' })
  })

  it('create refuses an unknown code with a coded 422 and writes nothing', async () => {
    const e = env()
    await expect(createItemCommand.execute({ ...newItem, taxCategory: 'zero_rated' }, e.ctx as never)).rejects.toMatchObject({
      status: 422,
      body: { code: 'billing.item.tax_category_unknown', taxCategory: 'zero_rated' },
    })
    expect(e.em.flush).not.toHaveBeenCalled()
  })

  it('create without a category stores null and reads no settings when the rate is given (today behaviour)', async () => {
    const e = env()
    await createItemCommand.execute(newItem, e.ctx as never)
    expect(e.createdOf(BillingItem)[0].taxCategory).toBeNull()
    expect(e.em.findOne).not.toHaveBeenCalledWith(BillingSettings, expect.anything())
  })

  it('update sets, clears and refuses unknown codes', async () => {
    const record: Row = { id: ITEM, ...scope, type: 'recurring', billStartDate: '2026-12-01', billEndDate: null, taxCategory: null }
    const e = env({ item: record })
    await updateItemCommand.execute({ ...scope, id: ITEM, taxCategory: 'excluded' }, e.ctx as never)
    expect(record.taxCategory).toBe('excluded')
    await updateItemCommand.execute({ ...scope, id: ITEM, taxCategory: null }, e.ctx as never)
    expect(record.taxCategory).toBeNull()
    await expect(updateItemCommand.execute({ ...scope, id: ITEM, taxCategory: 'nope' }, e.ctx as never)).rejects.toMatchObject({
      status: 422,
      body: { code: 'billing.item.tax_category_unknown' },
    })
    expect(record.taxCategory).toBeNull()
  })

  it('update without taxCategory leaves the code alone', async () => {
    const record: Row = { id: ITEM, ...scope, type: 'recurring', billStartDate: '2026-12-01', billEndDate: null, taxCategory: 'exempt' }
    const e = env({ item: record })
    await updateItemCommand.execute({ ...scope, id: ITEM, description: 'Renamed' }, e.ctx as never)
    expect(record.taxCategory).toBe('exempt')
  })

  it('bulk create checks every entry before writing (one unknown code refuses the batch)', async () => {
    const entry = itemEntry
    const ok = env()
    await bulkCreateItemsCommand.execute(
      { ...scope, items: [{ ...entry, taxCategory: 'exempt' }, { ...entry, description: 'Plain' }] },
      ok.ctx as never,
    )
    expect(ok.createdOf(BillingItem).map((row) => row.taxCategory)).toEqual(['exempt', null])

    const bad = env()
    await expect(
      bulkCreateItemsCommand.execute({ ...scope, items: [{ ...entry }, { ...entry, taxCategory: 'gone' }] }, bad.ctx as never),
    ).rejects.toMatchObject({ status: 422, body: { code: 'billing.item.tax_category_unknown' } })
    expect(bad.createdOf(BillingItem)).toHaveLength(0)
  })

  it('a price change copies the category to the new item', async () => {
    const record: Row = {
      id: ITEM,
      ...scope,
      billAccountId: ACCOUNT,
      type: 'recurring',
      isActive: true,
      deletedAt: null,
      billStartDate: '2026-11-01',
      billEndDate: null,
      billedToDate: null,
      prorate: true,
      rateJson: { unit_price: 10 },
      priceBasis: 'net',
      taxRate: '0',
      taxCategory: 'exempt',
      description: 'Internet',
      chargeTiming: 'in_advance',
      phasesEnabled: false,
    }
    const e = env({ item: record })
    await changeItemPriceCommand.execute({ ...scope, id: ITEM, effectiveDate: new Date('2027-01-01T00:00:00Z'), unitPrice: 12 }, e.ctx as never)
    expect(e.createdOf(BillingItem)[0]).toMatchObject({ taxCategory: 'exempt' })
  })
})

describe('settings: taxCategories round trip', () => {
  it('stores the parsed list and returns it serialized', async () => {
    const e = env({ settings: { id: 's-1', ...scope, taxCategories: [] } })
    const result = await updateSettingsCommand.execute(
      { ...scope, taxCategories: [{ code: 'exempt', labels: { en: 'Exempt', pl: '' } }] },
      e.ctx as never,
    )
    expect(e.settings.taxCategories).toEqual([{ code: 'exempt', labels: { en: 'Exempt' } }])
    expect(result.taxCategories).toEqual([{ code: 'exempt', labels: { en: 'Exempt' } }])
  })

  it('refuses removing a code still set on an item (409, nothing saved)', async () => {
    const e = env({ inUse: [{ id: ITEM, taxCategory: 'excluded' }] })
    await expect(
      updateSettingsCommand.execute({ ...scope, taxCategories: [CATEGORIES[0]] }, e.ctx as never),
    ).rejects.toMatchObject({
      status: 409,
      body: { code: 'billing.settings.error.tax_category_in_use', codes: ['excluded'] },
    })
    expect(e.settings.taxCategories).toEqual(CATEGORIES)
    expect(e.em.flush).not.toHaveBeenCalled()
  })

  it('removing an unused code and relabelling are allowed; no item query when nothing is removed', async () => {
    const e = env()
    await updateSettingsCommand.execute(
      { ...scope, taxCategories: [{ code: 'exempt', labels: { en: 'VAT exempt' } }, CATEGORIES[1]] },
      e.ctx as never,
    )
    expect(e.em.find).not.toHaveBeenCalled()
    await updateSettingsCommand.execute({ ...scope, taxCategories: [CATEGORIES[1]] }, e.ctx as never)
    expect(e.em.find).toHaveBeenCalledTimes(1)
    expect(e.settings.taxCategories).toEqual([CATEGORIES[1]])
  })
})

describe('other line writers', () => {
  const invoice: Row = {
    id: INVOICE,
    ...scope,
    billAccountId: ACCOUNT,
    documentType: 'invoice',
    status: 'posted',
    testRun: false,
    number: 'INV/1',
    currencyCode: 'EUR',
    totalGross: '170.0000',
  }
  const original: Row[] = [
    { id: 'l-1', description: 'Service', quantity: '1', unitPriceNet: '100', taxRate: '19', billingType: 'recurring' },
    {
      id: 'l-2',
      description: 'Exempt fee',
      quantity: '1',
      unitPriceNet: '50',
      taxRate: '0',
      billingType: 'one_time',
      taxCategoryCode: 'exempt',
      taxCategoryLabel: 'Exempt',
    },
  ]

  it('a full credit memo copies each line category snapshot', async () => {
    const e = env({ invoice, lines: original })
    await createMemoCommand.execute({ ...scope, invoiceId: INVOICE, type: 'credit_memo', reason: 'Refund' }, e.ctx as never)
    expect(e.createdOf(BillingInvoiceLine).map((l) => [l.taxCategoryCode, l.taxCategoryLabel])).toEqual([
      [null, null],
      ['exempt', 'Exempt'],
    ])
  })

  it('an operator line gets the label in the account invoice language; unknown codes are refused', async () => {
    const draft = { ...invoice, status: 'draft' }
    const e = env({ invoice: draft, lines: [] })
    await addDraftLineCommand.execute(
      { ...scope, invoiceId: INVOICE, description: 'Fee', quantity: 1, unitPriceNet: 5, taxRate: 0, taxCategory: 'exempt' },
      e.ctx as never,
    )
    expect(e.createdOf(BillingInvoiceLine)[0]).toMatchObject({ taxCategoryCode: 'exempt', taxCategoryLabel: 'Steuerfrei' })

    await expect(
      addDraftLineCommand.execute(
        { ...scope, invoiceId: INVOICE, description: 'Fee', quantity: 1, unitPriceNet: 5, taxCategory: 'gone' },
        e.ctx as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { code: 'billing.item.tax_category_unknown' } })
  })

  it('editing an operator line can clear its category', async () => {
    const line: Row = {
      id: LINE,
      ...scope,
      invoiceId: INVOICE,
      description: 'Fee',
      quantity: '1.0000',
      unitPriceNet: '5.0000',
      taxRate: '0',
      taxCategoryCode: 'exempt',
      taxCategoryLabel: 'Exempt',
    }
    const e = env({ invoice: { ...invoice, status: 'draft' }, line, lines: [line] })
    await editDraftLineCommand.execute(
      { ...scope, invoiceId: INVOICE, invoiceLineId: LINE, changes: { taxCategory: null } },
      e.ctx as never,
    )
    expect(line).toMatchObject({ taxCategoryCode: null, taxCategoryLabel: null, netAmount: '5.0000' })
  })
})
