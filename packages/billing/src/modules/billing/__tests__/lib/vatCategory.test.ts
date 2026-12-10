/**
 * VAT category (spec 2026-12-10 prepaid funding lifecycle, Phase 2, UC-B11):
 * settings list validation, label fallback, the snapshot onto invoice lines
 * and the VAT summary grouped by (rate, category) in the PDF model, the
 * invoice JSON / page helper and the prepaid statement. A category never
 * changes an amount; lines without one behave exactly as before.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  billingItemBulkCreateSchema,
  billingItemCreateSchema,
  billingItemUpdateSchema,
  billingSettingsUpdateSchema,
} from '../../data/validators'
import type { BillingAccount, BillingItem } from '../../data/entities'
import {
  MAX_TAX_CATEGORIES,
  normalizeTaxCategories,
  taxCategoryLabel,
  taxCategorySnapshot,
} from '../../lib/taxCategories'
import { buildVatSummaryRows, groupVatSummary } from '../../lib/vatSummary'
import { buildVatSummary, resolvePrepaidDebit } from '../../lib/prepaidTaxPoint'
import {
  buildInvoiceLinesFromItems,
  buildRecurringLineDescriptors,
  writeDraftInvoice,
  type InvoiceLineDescriptor,
} from '../../lib/invoiceWriter'
import { buildInvoiceDocumentModel, type PdfLine } from '../../lib/pdf/invoiceModel'
import { createTaxCategoryLabeler } from '../../lib/taxCategoryLabels'
import { BILLING_SETTINGS_DEFAULTS, serializeBillingSettings } from '../../lib/billingSettings'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '44444444-4444-4444-8444-444444444444'
const scope = { tenantId: TENANT, organizationId: ORG }

const CATEGORIES = [
  { code: 'exempt', labels: { en: 'Exempt', pl: 'Zwolnione', de: 'Steuerfrei' } },
  { code: 'excluded', labels: { en: 'Not subject to VAT' } },
  { code: 'reverse_charge', labels: {} },
]

describe('settings tax categories: validation', () => {
  const parse = (taxCategories: unknown) => billingSettingsUpdateSchema.safeParse({ ...scope, taxCategories })

  it('accepts codes with labels per invoice language and drops empty labels', () => {
    const result = parse([
      { code: 'exempt', labels: { en: ' Exempt ', pl: 'Zwolnione', es: '' } },
      { code: 'zero_rated' },
    ])
    expect(result.success).toBe(true)
    expect(result.success && result.data.taxCategories).toEqual([
      { code: 'exempt', labels: { en: 'Exempt', pl: 'Zwolnione' } },
      { code: 'zero_rated', labels: {} },
    ])
  })

  it('refuses a code outside [a-z][a-z0-9_]{0,31}', () => {
    for (const code of ['Exempt', '1exempt', 'ex-empt', '', 'a'.repeat(33)]) {
      const result = parse([{ code, labels: {} }])
      expect(result.success).toBe(false)
      expect(!result.success && result.error.issues[0].message).toBe('billing.settings.error.tax_category_code_invalid')
    }
  })

  it('refuses a duplicate code on the repeated entry', () => {
    const result = parse([{ code: 'exempt' }, { code: 'excluded' }, { code: 'exempt' }])
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues[0]).toMatchObject({
      path: ['taxCategories', 2, 'code'],
      message: 'billing.settings.error.tax_category_duplicate',
    })
  })

  it('refuses labels in a language billing cannot print and more than the maximum entries', () => {
    expect(parse([{ code: 'exempt', labels: { fr: 'Exonéré' } }]).success).toBe(false)
    const many = Array.from({ length: MAX_TAX_CATEGORIES + 1 }, (_, i) => ({ code: `c${i}` }))
    expect(parse(many).success).toBe(false)
    expect(parse(many.slice(0, MAX_TAX_CATEGORIES)).success).toBe(true)
  })

  it('keeps the field optional: a settings update without it leaves it undefined', () => {
    const result = billingSettingsUpdateSchema.parse({ ...scope, statementEnabled: true })
    expect(result.taxCategories).toBeUndefined()
  })
})

describe('item taxCategory: validation', () => {
  const entry = {
    billAccountId: ACCOUNT,
    type: 'recurring' as const,
    billStartDate: '2026-12-01',
    description: 'Internet',
    rateJson: { unit_price: 10 },
  }
  const item = { ...scope, ...entry }

  it('is optional, nullable and checked for the code format', () => {
    expect(billingItemCreateSchema.parse(item).taxCategory).toBeUndefined()
    expect(billingItemCreateSchema.parse({ ...item, taxCategory: 'exempt' }).taxCategory).toBe('exempt')
    expect(billingItemCreateSchema.parse({ ...item, taxCategory: null }).taxCategory).toBeNull()
    const bad = billingItemCreateSchema.safeParse({ ...item, taxCategory: 'Not A Code' })
    expect(!bad.success && bad.error.issues[0].message).toBe('billing.item.tax_category_unknown')
  })

  it('is accepted on update (null clears) and on bulk entries', () => {
    expect(billingItemUpdateSchema.parse({ ...scope, id: ACCOUNT, taxCategory: null }).taxCategory).toBeNull()
    expect(
      billingItemBulkCreateSchema.parse({ ...scope, items: [{ ...entry, taxCategory: 'excluded' }] }).items[0].taxCategory,
    ).toBe('excluded')
  })
})

describe('labels and snapshot', () => {
  it('resolves the invoice language, then English, then the code', () => {
    expect(taxCategoryLabel(CATEGORIES, 'exempt', 'pl')).toBe('Zwolnione')
    expect(taxCategoryLabel(CATEGORIES, 'exempt', 'es')).toBe('Exempt')
    expect(taxCategoryLabel(CATEGORIES, 'reverse_charge', 'de')).toBe('reverse_charge')
    expect(taxCategoryLabel(CATEGORIES, 'gone', 'en')).toBe('gone')
  })

  it('snapshots nulls for an item without a category', () => {
    expect(taxCategorySnapshot(CATEGORIES, null, 'pl')).toEqual({ taxCategoryCode: null, taxCategoryLabel: null })
    expect(taxCategorySnapshot(CATEGORIES, 'exempt', 'de')).toEqual({ taxCategoryCode: 'exempt', taxCategoryLabel: 'Steuerfrei' })
  })

  it('reads the stored jsonb defensively', () => {
    expect(normalizeTaxCategories(null)).toEqual([])
    expect(
      normalizeTaxCategories([{ code: 'exempt', labels: { en: 'A', xx: 'B', pl: '  ' } }, { code: 'exempt' }, { code: 'BAD' }, 7]),
    ).toEqual([{ code: 'exempt', labels: { en: 'A' } }])
  })

  it('round-trips through the settings serializer with an empty default', () => {
    expect(BILLING_SETTINGS_DEFAULTS.taxCategories).toEqual([])
    const row = { id: 's', tenantId: TENANT, organizationId: ORG, taxCategories: CATEGORIES } as never
    expect(serializeBillingSettings(row).taxCategories).toEqual(CATEGORIES)
    expect(serializeBillingSettings({ id: 's' } as never).taxCategories).toEqual([])
  })
})

// ─── Snapshot onto invoice lines ─────────────────────────────────

function item(overrides: Partial<BillingItem>): BillingItem {
  return {
    id: 'item',
    type: 'recurring',
    description: 'Line',
    rateJson: { unit_price: 10 },
    taxRate: '0',
    priceBasis: 'net',
    chargeTiming: 'in_advance',
    ...overrides,
  } as BillingItem
}

describe('line descriptors carry the item category', () => {
  it('one_time / recurring builders: code only on categorized items (others keep their shape)', () => {
    const [plain, exempt] = buildInvoiceLinesFromItems([
      item({ id: 'a' }),
      item({ id: 'b', type: 'one_time', rateJson: { amount: 5 }, taxCategory: 'exempt' }),
    ])
    expect(plain).not.toHaveProperty('taxCategoryCode')
    expect(exempt.taxCategoryCode).toBe('exempt')
  })

  it('recurring service-period lines (charges and credits) carry the code', () => {
    const lines = buildRecurringLineDescriptors(item({ taxCategory: 'excluded' }), [
      {
        kind: 'charge',
        amount: 10,
        servicePeriodStart: new Date('2026-12-01T00:00:00Z'),
        servicePeriodEnd: new Date('2026-12-31T00:00:00Z'),
        proration: null,
      },
    ] as never)
    expect(lines[0].taxCategoryCode).toBe('excluded')
  })
})

type Created = { entity: string; data: Record<string, unknown> }

function writerEm(settings: Record<string, unknown> | null) {
  const created: Created[] = []
  const em = {
    create: jest.fn((entity: { name: string }, data: Record<string, unknown>) => {
      const row = { id: `${entity.name}-${created.length + 1}`, ...data }
      created.push({ entity: entity.name, data: row })
      return row
    }),
    findOne: jest.fn(async () => settings),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  return { em, created }
}

function descriptor(amount: string, taxRate: string, taxCategoryCode?: string): InvoiceLineDescriptor {
  return {
    billingItemId: 'item',
    billingType: 'recurring',
    description: 'x',
    unitPrice: amount,
    quantity: '1',
    lineAmount: amount,
    priceBasis: 'net',
    taxRate,
    ...(taxCategoryCode ? { taxCategoryCode } : {}),
  }
}

const account = { id: ACCOUNT, ...scope, currencyCode: 'EUR', invoiceLanguage: 'pl' } as BillingAccount
const writeParams = {
  account,
  billDate: new Date('2026-12-01T00:00:00Z'),
  period: { periodStart: new Date('2026-12-01T00:00:00Z'), periodEnd: new Date('2026-12-31T00:00:00Z') },
  billRunId: 'run-1',
}

describe('writeDraftInvoice: VAT category snapshot', () => {
  it('writes code and the label in the account invoice language; amounts are unchanged', async () => {
    const { em, created } = writerEm({ taxCategories: CATEGORIES })
    await writeDraftInvoice(em as unknown as EntityManager, {
      ...writeParams,
      mode: 'real',
      lines: [descriptor('100.0000', '19'), descriptor('50.0000', '0', 'exempt'), descriptor('20.0000', '0', 'excluded')],
    })
    const lines = created.filter((c) => c.entity === 'BillingInvoiceLine').map((c) => c.data)
    expect(lines.map((l) => [l.taxCategoryCode, l.taxCategoryLabel, l.netAmount, l.taxAmount, l.grossAmount])).toEqual([
      [null, null, '100.0000', '19.0000', '119.0000'],
      ['exempt', 'Zwolnione', '50.0000', '0.0000', '50.0000'],
      // No Polish label: English.
      ['excluded', 'Not subject to VAT', '20.0000', '0.0000', '20.0000'],
    ])
    expect(em.findOne).toHaveBeenCalledTimes(1)
  })

  it('reads no settings when no line has a category (today behaviour)', async () => {
    const { em, created } = writerEm(null)
    await writeDraftInvoice(em as unknown as EntityManager, { ...writeParams, mode: 'real', lines: [descriptor('10.0000', '23')] })
    expect(em.findOne).not.toHaveBeenCalled()
    const [line] = created.filter((c) => c.entity === 'BillingInvoiceLine').map((c) => c.data)
    expect(line).toMatchObject({ taxCategoryCode: null, taxCategoryLabel: null, taxAmount: '2.3000' })
  })

  it('falls back to the code when the settings no longer list it', async () => {
    const { em } = writerEm({ taxCategories: [] })
    const lines = [{ taxCategoryCode: 'exempt' } as { taxCategoryCode: string; taxCategoryLabel?: string | null }]
    await createTaxCategoryLabeler(em as unknown as EntityManager, scope, 'en').fill(lines)
    expect(lines[0].taxCategoryLabel).toBe('exempt')
  })
})

// ─── VAT summary by (rate, category) ─────────────────────────────

const pdfLine = (overrides: Partial<PdfLine>): PdfLine => ({
  description: 'Line',
  quantity: '1.0000',
  unitPriceNet: '100.0000',
  taxRate: '19',
  netAmount: '100.0000',
  taxAmount: '19.0000',
  grossAmount: '119.0000',
  servicePeriodStart: null,
  servicePeriodEnd: null,
  ...overrides,
})

const acceptanceLines: PdfLine[] = [
  pdfLine({ description: 'Service' }),
  pdfLine({ description: 'Exempt fee', taxRate: '0', netAmount: '50.0000', taxAmount: '0.0000', grossAmount: '50.0000', taxCategoryCode: 'exempt', taxCategoryLabel: 'Exempt' }),
  pdfLine({ description: 'Pass-through', taxRate: '0', netAmount: '20.0000', taxAmount: '0.0000', grossAmount: '20.0000', taxCategoryCode: 'excluded', taxCategoryLabel: 'Not subject to VAT' }),
]

describe('VAT summary grouped by (rate, category)', () => {
  it('acceptance: an exempt 0 %, an excluded 0 % and a 19 % line give three rows', () => {
    expect(buildVatSummaryRows(acceptanceLines)).toEqual([
      { rate: '19', net: '100.0000', tax: '19.0000', gross: '119.0000' },
      { rate: '0', net: '20.0000', tax: '0.0000', gross: '20.0000', category: 'excluded', categoryLabel: 'Not subject to VAT' },
      { rate: '0', net: '50.0000', tax: '0.0000', gross: '50.0000', category: 'exempt', categoryLabel: 'Exempt' },
    ])
  })

  it('without categories: one row per rate, rate descending (unchanged)', () => {
    const rows = groupVatSummary([
      pdfLine({ taxRate: '0', netAmount: '5', taxAmount: '0', grossAmount: '5' }),
      pdfLine({}),
      pdfLine({ taxRate: '8', netAmount: '10', taxAmount: '0.8', grossAmount: '10.8' }),
      pdfLine({}),
    ])
    expect(rows.map((r) => [r.rate, r.category, r.net, r.tax, r.gross])).toEqual([
      [19, null, 200, 38, 238],
      [8, null, 10, 0.8, 10.8],
      [0, null, 5, 0, 5],
    ])
  })

  it('the uncategorized row comes first within a rate', () => {
    const rows = groupVatSummary([
      pdfLine({ taxRate: '0', taxCategoryCode: 'exempt', taxCategoryLabel: 'Exempt' }),
      pdfLine({ taxRate: '0' }),
    ])
    expect(rows.map((r) => r.category)).toEqual([null, 'exempt'])
  })

  it('PDF model: three summary rows, the label next to the rate, and the category on the line', () => {
    const model = buildInvoiceDocumentModel({
      invoice: {
        number: 'INV/1',
        documentType: 'invoice',
        status: 'posted',
        testRun: false,
        issueDate: '2026-12-01',
        dueDate: '2026-12-15',
        billDate: '2026-12-01',
        periodStart: null,
        periodEnd: null,
        currencyCode: 'EUR',
        subtotalNet: '170.0000',
        taxTotal: '19.0000',
        totalGross: '189.0000',
      },
      lines: acceptanceLines,
      seller: { legalName: 'S', address: null, taxId: null, bankName: null, iban: null, bic: null, footer: null },
      buyer: { name: 'B', address: null, taxId: null },
      language: 'en',
      translate: (_key, fallback) => fallback,
    })
    expect(model.vatSummary.rows.map((row) => row[0])).toEqual(['19 %', '0 % (Not subject to VAT)', '0 % (Exempt)'])
    expect(model.vatSummary.categorized).toBe(true)
    expect(model.table.rows[0][1]).toBe('Service')
    expect(model.table.rows[1][1]).toBe('Exempt fee\nVAT category: Exempt')
  })

  it('PDF model without categories keeps the per-rate rows', () => {
    const model = buildInvoiceDocumentModel({
      invoice: {
        number: 'INV/2',
        documentType: 'invoice',
        status: 'posted',
        testRun: false,
        issueDate: null,
        dueDate: null,
        billDate: null,
        periodStart: null,
        periodEnd: null,
        currencyCode: 'EUR',
        subtotalNet: '100.0000',
        taxTotal: '19.0000',
        totalGross: '119.0000',
      },
      lines: [pdfLine({})],
      seller: { legalName: 'S', address: null, taxId: null, bankName: null, iban: null, bic: null, footer: null },
      buyer: { name: 'B', address: null, taxId: null },
      language: 'en',
      translate: (_key, fallback) => fallback,
    })
    expect(model.vatSummary.rows.map((row) => row[0])).toEqual(['19 %'])
    expect(model.vatSummary.categorized).toBe(false)
  })

  it('prepaid statement (consumption tax point): rows per (rate, category); plain rows keep their shape', () => {
    const debit = (amount: number, taxRate: number) =>
      resolvePrepaidDebit({ lineAmount: amount, priceBasis: 'net', taxRate, taxPoint: 'consumption' })
    const rows = buildVatSummary(
      [
        { ...debit(100, 19) },
        { ...debit(50, 0), taxCategoryCode: 'exempt', taxCategoryLabel: 'Exempt' },
        { ...debit(20, 0), taxCategoryCode: 'excluded', taxCategoryLabel: 'Not subject to VAT' },
      ],
      'consumption',
    )
    expect(rows).toEqual([
      { rate: '19', net: '100.0000', tax: '19.0000', gross: '119.0000' },
      { rate: '0', net: '20.0000', tax: '0.0000', gross: '20.0000', category: 'excluded', categoryLabel: 'Not subject to VAT' },
      { rate: '0', net: '50.0000', tax: '0.0000', gross: '50.0000', category: 'exempt', categoryLabel: 'Exempt' },
    ])
    expect(buildVatSummary([{ ...debit(50, 0), taxCategoryCode: 'exempt' }], 'topup')).toEqual([])
  })
})
