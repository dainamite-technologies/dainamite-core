/**
 * Validator tests for rate_json shapes — the contract used by the Bill Run
 * engine to trust pricing definitions. Every legal shape must parse;
 * every shape rejected by the spec must throw at parse time.
 */

import {
  BILL_CYCLES,
  BILLING_ITEM_TYPES,
  BILL_RUN_STATUSES,
  INVOICE_STATUSES,
  billCycleDaySchema,
  invoiceAddressSchema,
  rateJsonOneTime,
  rateJsonRecurring,
  rateJsonUsageFlat,
  rateJsonUsageGraduated,
  rateJsonUsageSimple,
  rateJsonUsageTiered,
  rateJsonUsageVolume,
  validateRateJson,
} from '../data/validators'
import { DEFAULT_INVOICE_LANGUAGE, SUPPORTED_INVOICE_LANGUAGES } from '../lib/invoiceLanguages'

describe('rate_json — one_time', () => {
  it('accepts a positive amount', () => {
    expect(rateJsonOneTime.parse({ amount: 99 })).toEqual({ amount: 99 })
  })

  it('accepts zero', () => {
    expect(rateJsonOneTime.parse({ amount: 0 })).toEqual({ amount: 0 })
  })

  it('accepts negative amount (refund / credit / negative proration)', () => {
    expect(rateJsonOneTime.parse({ amount: -25.5 })).toEqual({ amount: -25.5 })
  })

  it('rejects missing amount', () => {
    expect(() => rateJsonOneTime.parse({})).toThrow()
  })

  it('rejects non-numeric amount', () => {
    expect(() => rateJsonOneTime.parse({ amount: '99' })).toThrow()
  })

  it('rejects extra keys (strict)', () => {
    expect(() => rateJsonOneTime.parse({ amount: 99, unit_price: 49 })).toThrow()
  })
})

describe('rate_json — recurring', () => {
  it('accepts positive unit_price', () => {
    expect(rateJsonRecurring.parse({ unit_price: 49.99 })).toEqual({ unit_price: 49.99 })
  })

  it('accepts zero', () => {
    expect(rateJsonRecurring.parse({ unit_price: 0 })).toEqual({ unit_price: 0 })
  })

  it('rejects negative unit_price (discounts must be one_time credit items)', () => {
    expect(() => rateJsonRecurring.parse({ unit_price: -1 })).toThrow()
  })

  it('rejects missing unit_price', () => {
    expect(() => rateJsonRecurring.parse({})).toThrow()
  })
})

describe('rate_json — usage simple', () => {
  it('accepts positive unit_price', () => {
    expect(rateJsonUsageSimple.parse({ unit_price: 0.001 })).toEqual({ unit_price: 0.001 })
  })

  it('rejects negative unit_price', () => {
    expect(() => rateJsonUsageSimple.parse({ unit_price: -0.001 })).toThrow()
  })
})

describe('rate_json — usage tiered (volume)', () => {
  it('accepts a well-formed volume tier ladder', () => {
    const value = {
      model: 'volume' as const,
      tiers: [
        { up_to: 10000, unit_price: 0 },
        { up_to: 50000, unit_price: 0.001 },
        { up_to: null, unit_price: 0.0005 },
      ],
    }
    expect(rateJsonUsageVolume.parse(value)).toEqual(value)
  })

  it('rejects ladder without an open-ended top tier', () => {
    expect(() =>
      rateJsonUsageVolume.parse({
        model: 'volume',
        tiers: [
          { up_to: 10000, unit_price: 0 },
          { up_to: 50000, unit_price: 0.001 },
        ],
      }),
    ).toThrow()
  })

  it('rejects ladder with multiple open-ended top tiers', () => {
    expect(() =>
      rateJsonUsageVolume.parse({
        model: 'volume',
        tiers: [
          { up_to: null, unit_price: 0 },
          { up_to: null, unit_price: 0.001 },
        ],
      }),
    ).toThrow()
  })

  it('rejects ladder where up_to values are not strictly increasing', () => {
    expect(() =>
      rateJsonUsageVolume.parse({
        model: 'volume',
        tiers: [
          { up_to: 50000, unit_price: 0 },
          { up_to: 10000, unit_price: 0.001 },
          { up_to: null, unit_price: 0.0005 },
        ],
      }),
    ).toThrow()
  })

  it('rejects ladder where open-ended tier is not last', () => {
    expect(() =>
      rateJsonUsageVolume.parse({
        model: 'volume',
        tiers: [
          { up_to: null, unit_price: 0.0005 },
          { up_to: 10000, unit_price: 0 },
        ],
      }),
    ).toThrow()
  })

  it('rejects negative unit_price in a tier', () => {
    expect(() =>
      rateJsonUsageVolume.parse({
        model: 'volume',
        tiers: [{ up_to: null, unit_price: -0.001 }],
      }),
    ).toThrow()
  })
})

describe('rate_json — usage tiered (graduated)', () => {
  it('accepts a well-formed graduated tier ladder', () => {
    const value = {
      model: 'graduated' as const,
      tiers: [
        { up_to: 10000, unit_price: 0 },
        { up_to: null, unit_price: 0.001 },
      ],
    }
    expect(rateJsonUsageGraduated.parse(value)).toEqual(value)
  })

  it('rejects mixing flat_amount into a graduated ladder', () => {
    // Even if the value parses as `volume`/`graduated` shape with a `flat_amount`
    // key, strict mode rejects it because the tier schema is strict on keys.
    expect(() =>
      rateJsonUsageGraduated.parse({
        model: 'graduated',
        tiers: [{ up_to: null, flat_amount: 100 }],
      }),
    ).toThrow()
  })
})

describe('rate_json — usage tiered (flat)', () => {
  it('accepts a well-formed flat-tier ladder', () => {
    const value = {
      model: 'flat' as const,
      tiers: [
        { up_to: 10000, flat_amount: 50 },
        { up_to: null, flat_amount: 200 },
      ],
    }
    expect(rateJsonUsageFlat.parse(value)).toEqual(value)
  })

  it('rejects flat ladder using unit_price instead of flat_amount', () => {
    expect(() =>
      rateJsonUsageFlat.parse({
        model: 'flat',
        tiers: [{ up_to: null, unit_price: 100 }],
      }),
    ).toThrow()
  })
})

describe('rate_json — discriminated tiered union', () => {
  it.each([
    ['volume', { up_to: null, unit_price: 0 }],
    ['graduated', { up_to: null, unit_price: 0 }],
    ['flat', { up_to: null, flat_amount: 0 }],
  ] as const)('parses a minimal %s ladder', (model, tier) => {
    expect(rateJsonUsageTiered.parse({ model, tiers: [tier] })).toBeDefined()
  })

  it('rejects unknown tier model', () => {
    expect(() =>
      rateJsonUsageTiered.parse({
        model: 'logarithmic' as unknown as 'volume',
        tiers: [{ up_to: null, unit_price: 0 }],
      }),
    ).toThrow()
  })
})

describe('validateRateJson dispatcher', () => {
  it('routes one_time → one_time schema', () => {
    expect(validateRateJson('one_time', { amount: 99 })).toEqual({ amount: 99 })
  })

  it('routes recurring → recurring schema', () => {
    expect(validateRateJson('recurring', { unit_price: 49 })).toEqual({ unit_price: 49 })
  })

  it('routes usage (simple) → usage schema', () => {
    expect(validateRateJson('usage', { unit_price: 0.001 })).toEqual({ unit_price: 0.001 })
  })

  it('routes usage (tiered) → usage schema', () => {
    expect(
      validateRateJson('usage', {
        model: 'graduated',
        tiers: [{ up_to: null, unit_price: 0.001 }],
      }),
    ).toBeDefined()
  })

  it('rejects one_time payload submitted as recurring (cross-shape mistake)', () => {
    expect(() => validateRateJson('recurring', { amount: 99 })).toThrow()
  })

  it('rejects negative unit_price on recurring even when dispatched generically', () => {
    expect(() => validateRateJson('recurring', { unit_price: -1 })).toThrow()
  })
})

describe('billCycleDaySchema', () => {
  it.each([
    ['1', '1'],
    ['05', '5'],
    ['31', '31'],
    [15, '15'],
    ['MON', 'mon'],
    ['sun', 'sun'],
  ])('accepts %s → %s', (input, expected) => {
    expect(billCycleDaySchema.parse(input)).toBe(expected)
  })

  it('accepts null (daily cycles)', () => {
    expect(billCycleDaySchema.parse(null)).toBeNull()
  })

  it.each(['0', '32', 'foo', 'monday'])('rejects invalid day %s', (val) => {
    expect(() => billCycleDaySchema.parse(val)).toThrow()
  })
})

describe('invoiceAddressSchema', () => {
  it('accepts a minimum-viable address', () => {
    const value = {
      line1: 'ul. Marszałkowska 1',
      city: 'Warsaw',
      postal_code: '00-001',
      country: 'PL',
    }
    expect(invoiceAddressSchema.parse(value)).toEqual(value)
  })

  it('rejects missing required fields', () => {
    expect(() =>
      invoiceAddressSchema.parse({ line1: '', city: 'Warsaw', postal_code: '00-001', country: 'PL' }),
    ).toThrow()
  })
})

describe('exported enums', () => {
  it('BILLING_ITEM_TYPES matches spec', () => {
    expect([...BILLING_ITEM_TYPES]).toEqual(['one_time', 'recurring', 'usage'])
  })

  it('BILL_CYCLES matches spec', () => {
    expect([...BILL_CYCLES]).toEqual(['daily', 'weekly', 'monthly', 'annually'])
  })

  it('BILL_RUN_STATUSES matches spec', () => {
    expect([...BILL_RUN_STATUSES]).toEqual([
      'running',
      'completed',
      'partial_failure',
      'failed',
    ])
  })

})

// ─── Phase 1 — CRUD payload schemas ────────────────────────────────

import {
  billingAccountCreateSchema,
  billingAccountListQuerySchema,
  billingAccountUpdateSchema,
  billingItemBulkCreateSchema,
  billingRunTriggerSchema,
  CHARGE_TIMING_RECURRING_ONLY_MESSAGE,
  billingInvoiceListQuerySchema,
  billingSettingsUpdateSchema,
  billingItemCreateSchema,
  billingItemListQuerySchema,
  billingItemUpdateSchema,
  billingUsageCreateSchema,
  billingUsageListQuerySchema,
  billingUsageRecordSchema,
  billingUsageBulkBodySchema,
  billingUsageBulkCreateSchema,
  BILLING_USAGE_BULK_MAX_RECORDS,
} from '../data/validators'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

const validAddress = {
  line1: 'ul. Marszałkowska 1',
  city: 'Warsaw',
  postal_code: '00-001',
  country: 'PL',
}

const validAccountCreate = {
  tenantId: TENANT,
  organizationId: ORG,
  customerId: 'cust-1',
  name: 'Acme Sp. z o.o.',
  currencyCode: 'eur', // lowercase; schema upcases
  billCycle: 'monthly',
  billCycleDay: '1',
  invoiceEmail: 'AR@acme.test',
  invoiceLanguage: 'PL', // schema downcases
  invoiceAddress: validAddress,
  nextBillDate: '2026-06-01',
}

describe('billingAccountCreateSchema', () => {
  it('accepts a minimum-viable payload and normalizes case', () => {
    const parsed = billingAccountCreateSchema.parse(validAccountCreate)
    expect(parsed.currencyCode).toBe('EUR')
    expect(parsed.invoiceLanguage).toBe('pl')
    expect(parsed.nextBillDate).toBeInstanceOf(Date)
  })

  it('rejects an invalid currency length', () => {
    expect(() =>
      billingAccountCreateSchema.parse({ ...validAccountCreate, currencyCode: 'EURO' }),
    ).toThrow()
  })

  it('rejects an invalid bill cycle day (day 32)', () => {
    expect(() =>
      billingAccountCreateSchema.parse({ ...validAccountCreate, billCycleDay: '32' }),
    ).toThrow()
  })

  it('defaults to every 1 month and leaves day / next bill date for the command', () => {
    const { billCycle: _c, billCycleDay: _d, nextBillDate: _n, ...rest } = validAccountCreate
    const parsed = billingAccountCreateSchema.parse(rest)
    expect(parsed.billCycle).toBe('monthly')
    expect(parsed.billCycleInterval).toBe(1)
    expect(parsed.billCycleDay).toBeUndefined()
    expect(parsed.nextBillDate).toBeUndefined()
  })

  it('accepts every 30 days without a day', () => {
    const parsed = billingAccountCreateSchema.parse({
      ...validAccountCreate,
      billCycle: 'daily',
      billCycleInterval: 30,
      billCycleDay: null,
    })
    expect(parsed.billCycleInterval).toBe(30)
  })

  it.each([
    [{ billCycle: 'weekly', billCycleDay: '1' }, 'billCycleDay'],
    [{ billCycle: 'monthly', billCycleDay: 'mon' }, 'billCycleDay'],
    [{ billCycle: 'daily', billCycleInterval: 30, billCycleDay: '1' }, 'billCycleDay'],
    [{ billCycle: 'monthly', billCycleInterval: 25 }, 'billCycleInterval'],
  ])('rejects an invalid cycle combination %o', (patch, path) => {
    const result = billingAccountCreateSchema.safeParse({ ...validAccountCreate, ...patch })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.path).toEqual([path])
  })

  it('rejects the retired quarterly unit (use monthly × 3)', () => {
    expect(billingAccountCreateSchema.safeParse({ ...validAccountCreate, billCycle: 'quarterly' }).success).toBe(false)
  })

  it('rejects unknown bill cycle', () => {
    expect(() =>
      billingAccountCreateSchema.parse({ ...validAccountCreate, billCycle: 'fortnightly' }),
    ).toThrow()
  })

  it('rejects missing tenantId / organizationId (scope is mandatory)', () => {
    const { tenantId, ...withoutTenant } = validAccountCreate
    expect(() => billingAccountCreateSchema.parse(withoutTenant)).toThrow()
    void tenantId
  })
  // Spec E — B2C accounts + invoice-language picklist.
  it('defaults customerKind to company', () => {
    expect(billingAccountCreateSchema.parse(validAccountCreate).customerKind).toBe('company')
  })

  it('accepts customerKind person', () => {
    const parsed = billingAccountCreateSchema.parse({ ...validAccountCreate, customerKind: 'person' })
    expect(parsed.customerKind).toBe('person')
  })

  it('rejects an unknown customerKind', () => {
    expect(() =>
      billingAccountCreateSchema.parse({ ...validAccountCreate, customerKind: 'household' }),
    ).toThrow()
  })

  it('accepts every template-supported invoice language, case/space tolerant', () => {
    for (const { code } of SUPPORTED_INVOICE_LANGUAGES) {
      const parsed = billingAccountCreateSchema.parse({
        ...validAccountCreate,
        invoiceLanguage: ` ${code.toUpperCase()} `,
      })
      expect(parsed.invoiceLanguage).toBe(code)
    }
  })

  it('rejects an invoice language the template does not support', () => {
    expect(() =>
      billingAccountCreateSchema.parse({ ...validAccountCreate, invoiceLanguage: 'fr' }),
    ).toThrow()
  })

  it.each(['en', 'es', 'de', 'pl'])('accepts the supported invoice language %s (case-insensitive)', (code) => {
    expect(billingAccountCreateSchema.parse({ ...validAccountCreate, invoiceLanguage: ` ${code.toUpperCase()} ` }).invoiceLanguage).toBe(code)
  })

  it('defaults invoiceLanguage when omitted', () => {
    const { invoiceLanguage, ...withoutLanguage } = validAccountCreate
    void invoiceLanguage
    expect(billingAccountCreateSchema.parse(withoutLanguage).invoiceLanguage).toBe(
      DEFAULT_INVOICE_LANGUAGE,
    )
  })
})

describe('billingAccountUpdateSchema', () => {
  it('accepts a partial update with just id + scope', () => {
    const parsed = billingAccountUpdateSchema.parse({
      tenantId: TENANT,
      organizationId: ORG,
      id: ACCOUNT,
      name: 'Acme Renamed',
    })
    expect(parsed.name).toBe('Acme Renamed')
  })

  it('rejects payload missing id', () => {
    expect(() =>
      billingAccountUpdateSchema.parse({
        tenantId: TENANT,
        organizationId: ORG,
        name: 'x',
      }),
    ).toThrow()
  })

  it('does not declare currencyCode (immutable per spec)', () => {
    expect('currencyCode' in billingAccountUpdateSchema.shape).toBe(false)
  })

  it('does not declare customerId (immutable per spec)', () => {
    expect('customerId' in billingAccountUpdateSchema.shape).toBe(false)
  })

  it('does not declare customerKind (immutable per spec)', () => {
    expect('customerKind' in billingAccountUpdateSchema.shape).toBe(false)
  })

  it('validates invoiceLanguage against supported languages', () => {
    const base = { tenantId: TENANT, organizationId: ORG, id: ACCOUNT }
    expect(billingAccountUpdateSchema.parse({ ...base, invoiceLanguage: 'PL' }).invoiceLanguage).toBe('pl')
    expect(() => billingAccountUpdateSchema.parse({ ...base, invoiceLanguage: 'fr' })).toThrow()
  })
})

describe('billingAccountListQuerySchema', () => {
  it('coerces page/pageSize from query strings', () => {
    const parsed = billingAccountListQuerySchema.parse({ page: '2', pageSize: '25' })
    expect(parsed.page).toBe(2)
    expect(parsed.pageSize).toBe(25)
  })

  it('caps pageSize at 100', () => {
    expect(() => billingAccountListQuerySchema.parse({ pageSize: '500' })).toThrow()
  })

  it('uses page=1, pageSize=50 as defaults', () => {
    const parsed = billingAccountListQuerySchema.parse({})
    expect(parsed.page).toBe(1)
    expect(parsed.pageSize).toBe(50)
  })

  it('accepts a customerKind filter and rejects unknown kinds', () => {
    expect(billingAccountListQuerySchema.parse({ customerKind: 'person' }).customerKind).toBe('person')
    expect(() => billingAccountListQuerySchema.parse({ customerKind: 'robot' })).toThrow()
  })
})

const validItemRecurring = {
  tenantId: TENANT,
  organizationId: ORG,
  billAccountId: ACCOUNT,
  type: 'recurring' as const,
  billStartDate: '2026-05-01',
  description: 'MRC — Plan A',
  rateJson: { unit_price: 49.99 },
}

describe('billingItemCreateSchema', () => {
  it('accepts a well-formed recurring item', () => {
    const parsed = billingItemCreateSchema.parse(validItemRecurring)
    expect(parsed.type).toBe('recurring')
    expect(parsed.rateJson).toEqual({ unit_price: 49.99 })
  })

  it('rejects recurring item with one_time-shaped rateJson', () => {
    expect(() =>
      billingItemCreateSchema.parse({ ...validItemRecurring, rateJson: { amount: 99 } }),
    ).toThrow()
  })

  it('requires uomCode for type=usage', () => {
    expect(() =>
      billingItemCreateSchema.parse({
        ...validItemRecurring,
        type: 'usage',
        rateJson: { unit_price: 0.001 },
        uomCode: undefined,
      }),
    ).toThrow()
  })

  it('accepts type=usage with uomCode + simple rate', () => {
    const parsed = billingItemCreateSchema.parse({
      ...validItemRecurring,
      type: 'usage',
      rateJson: { unit_price: 0.001 },
      uomCode: 'api_request',
    })
    expect(parsed.uomCode).toBe('api_request')
  })

  it('accepts a tiered graduated rate', () => {
    const parsed = billingItemCreateSchema.parse({
      ...validItemRecurring,
      type: 'usage',
      uomCode: 'api_request',
      rateJson: {
        model: 'graduated',
        tiers: [
          { up_to: 10000, unit_price: 0 },
          { up_to: null, unit_price: 0.001 },
        ],
      },
    })
    expect((parsed.rateJson as { model: string }).model).toBe('graduated')
  })

  it('rejects a malformed tiered rate (no open top tier)', () => {
    expect(() =>
      billingItemCreateSchema.parse({
        ...validItemRecurring,
        type: 'usage',
        uomCode: 'api_request',
        rateJson: {
          model: 'graduated',
          tiers: [{ up_to: 10000, unit_price: 0 }],
        },
      }),
    ).toThrow()
  })

  it('accepts an optional sourceRef (idempotency key)', () => {
    const parsed = billingItemCreateSchema.parse({
      ...validItemRecurring,
      sourceRef: 'cpq-sub-X-mrc',
    })
    expect(parsed.sourceRef).toBe('cpq-sub-X-mrc')
  })
})

describe('billingItemUpdateSchema', () => {
  it('does NOT allow changing type (immutable per spec)', () => {
    expect('type' in billingItemUpdateSchema.shape).toBe(false)
  })

  it('does NOT allow changing sourceRef (immutable per spec)', () => {
    expect('sourceRef' in billingItemUpdateSchema.shape).toBe(false)
  })

  it('allows updating description + rateJson', () => {
    const parsed = billingItemUpdateSchema.parse({
      tenantId: TENANT,
      organizationId: ORG,
      id: ACCOUNT,
      description: 'Updated description',
      rateJson: { unit_price: 59.99 },
    })
    expect(parsed.description).toBe('Updated description')
  })
})

describe('billingItemListQuerySchema', () => {
  it('filters by type with enum validation', () => {
    expect(billingItemListQuerySchema.parse({ type: 'recurring' }).type).toBe('recurring')
    expect(() => billingItemListQuerySchema.parse({ type: 'invalid' })).toThrow()
  })

  it('coerces activeAt to a Date', () => {
    const parsed = billingItemListQuerySchema.parse({ activeAt: '2026-05-15' })
    expect(parsed.activeAt).toBeInstanceOf(Date)
  })
})

const validUsageCreate = {
  tenantId: TENANT,
  organizationId: ORG,
  billAccountId: ACCOUNT,
  uomCode: 'api_request',
  quantity: 12345,
  periodStart: '2026-05-01T00:00:00Z',
  periodEnd: '2026-05-31T23:59:59Z',
}

describe('billingUsageCreateSchema', () => {
  it('accepts a valid usage record', () => {
    const parsed = billingUsageCreateSchema.parse(validUsageCreate)
    expect(parsed.quantity).toBe(12345)
    expect(parsed.uomCode).toBe('api_request')
  })

  it('rejects negative quantity (refund modeled as one_time credit)', () => {
    expect(() =>
      billingUsageCreateSchema.parse({ ...validUsageCreate, quantity: -5 }),
    ).toThrow()
  })

  it('rejects periodEnd before periodStart', () => {
    expect(() =>
      billingUsageCreateSchema.parse({
        ...validUsageCreate,
        periodStart: '2026-05-31T00:00:00Z',
        periodEnd: '2026-05-01T00:00:00Z',
      }),
    ).toThrow()
  })

  it('accepts a per-record line_description (breakdown reporting hint)', () => {
    const parsed = billingUsageCreateSchema.parse({
      ...validUsageCreate,
      lineDescription: 'API key X — 753k input tokens, 2026-02-23..25',
    })
    expect(parsed.lineDescription).toContain('753k')
  })

  it('accepts an optional sourceRef (idempotency key)', () => {
    const parsed = billingUsageCreateSchema.parse({
      ...validUsageCreate,
      sourceRef: 'metrics-2026-05-31',
    })
    expect(parsed.sourceRef).toBe('metrics-2026-05-31')
  })
})

describe('billingUsageRecordSchema (bulk entry)', () => {
  const { tenantId: _t, organizationId: _o, ...validRecord } = validUsageCreate

  it('accepts a record without the scope envelope', () => {
    const parsed = billingUsageRecordSchema.parse(validRecord)
    expect(parsed.billAccountId).toBe(ACCOUNT)
    expect(parsed.periodStart).toBeInstanceOf(Date)
  })

  it('keeps the single-record rules: quantity >= 0 and periodEnd on or after periodStart', () => {
    expect(billingUsageRecordSchema.safeParse({ ...validRecord, quantity: -1 }).success).toBe(false)
    const inverted = billingUsageRecordSchema.safeParse({
      ...validRecord,
      periodStart: '2026-05-31T00:00:00Z',
      periodEnd: '2026-05-01T00:00:00Z',
    })
    expect(inverted.success).toBe(false)
    expect(inverted.error?.issues[0].path).toEqual(['periodEnd'])
  })

  it('the single create still requires the scope and gives the same result for the record fields', () => {
    expect(billingUsageCreateSchema.safeParse(validRecord).success).toBe(false)
    const single = billingUsageCreateSchema.parse(validUsageCreate)
    const { tenantId, organizationId, ...fields } = single
    expect(tenantId).toBe(TENANT)
    expect(organizationId).toBe(ORG)
    expect(fields).toEqual(billingUsageRecordSchema.parse(validRecord))
  })
})

describe('billingUsageBulkCreateSchema', () => {
  it('accepts 1 to 1,000 records and leaves each entry for the command to parse', () => {
    expect(BILLING_USAGE_BULK_MAX_RECORDS).toBe(1000)
    const parsed = billingUsageBulkCreateSchema.parse({ tenantId: TENANT, organizationId: ORG, records: [{ any: 'thing' }] })
    expect(parsed.records).toEqual([{ any: 'thing' }])
    expect(
      billingUsageBulkCreateSchema.safeParse({ tenantId: TENANT, organizationId: ORG, records: new Array(1000).fill({}) }).success,
    ).toBe(true)
  })

  it('refuses 0 and 1,001 records and a missing scope', () => {
    expect(billingUsageBulkCreateSchema.safeParse({ tenantId: TENANT, organizationId: ORG, records: [] }).success).toBe(false)
    expect(
      billingUsageBulkCreateSchema.safeParse({ tenantId: TENANT, organizationId: ORG, records: new Array(1001).fill({}) }).success,
    ).toBe(false)
    expect(billingUsageBulkCreateSchema.safeParse({ records: [{}] }).success).toBe(false)
  })

  it('the route body has no scope (it comes from auth)', () => {
    expect(billingUsageBulkBodySchema.safeParse({ records: [{}] }).success).toBe(true)
    expect(billingUsageBulkBodySchema.safeParse({ records: 'x' }).success).toBe(false)
  })
})

describe('billingUsageListQuerySchema', () => {
  it('coerces rated=true to boolean', () => {
    expect(billingUsageListQuerySchema.parse({ rated: 'true' }).rated).toBe(true)
  })

  it('caps pageSize at 100', () => {
    expect(() => billingUsageListQuerySchema.parse({ pageSize: '101' })).toThrow()
  })
})

// ─── Spec A — charge timing, proration, no catch-up flag ─────────

describe('Spec A validators', () => {
  const recurring = {
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId: ACCOUNT,
    type: 'recurring' as const,
    billStartDate: '2026-11-14',
    description: 'Internet 300',
    rateJson: { unit_price: 79 },
  }

  it('accepts chargeTiming / prorate on recurring items and leaves defaults to the command', () => {
    expect(billingItemCreateSchema.parse(recurring)).not.toHaveProperty('chargeTiming')
    const parsed = billingItemCreateSchema.parse({ ...recurring, chargeTiming: 'in_arrears', prorate: false })
    expect(parsed).toMatchObject({ chargeTiming: 'in_arrears', prorate: false })
  })

  it('rejects an unknown charge timing', () => {
    expect(() => billingItemCreateSchema.parse({ ...recurring, chargeTiming: 'whenever' })).toThrow()
  })

  it('rejects non-default timing / proration on non-recurring items', () => {
    const oneTime = { ...recurring, type: 'one_time' as const, rateJson: { amount: 10 } }
    expect(billingItemCreateSchema.parse({ ...oneTime, chargeTiming: 'in_advance', prorate: true })).toBeTruthy()
    expect(() => billingItemCreateSchema.parse({ ...oneTime, chargeTiming: 'in_arrears' })).toThrow(
      CHARGE_TIMING_RECURRING_ONLY_MESSAGE,
    )
    expect(() => billingItemCreateSchema.parse({ ...oneTime, prorate: false })).toThrow(
      CHARGE_TIMING_RECURRING_ONLY_MESSAGE,
    )
  })

  it('applies the same rule to bulk entries and allows both on update', () => {
    const { tenantId, organizationId, ...entry } = recurring
    expect(() =>
      billingItemBulkCreateSchema.parse({
        tenantId,
        organizationId,
        items: [{ ...entry, type: 'usage', uomCode: 'gb', rateJson: { unit_price: 1 }, prorate: false }],
      }),
    ).toThrow()
    expect(
      billingItemUpdateSchema.parse({ tenantId, organizationId, id: ACCOUNT, chargeTiming: 'in_arrears', prorate: false }),
    ).toMatchObject({ chargeTiming: 'in_arrears', prorate: false })
  })

  it('strips a legacy catchUp flag from the run trigger', () => {
    const parsed = billingRunTriggerSchema.parse({ tenantId: TENANT, organizationId: ORG, catchUp: true })
    expect(parsed).not.toHaveProperty('catchUp')
    expect(parsed.mode).toBe('real')
  })
})

// ─── Spec 0 — ledger validators ──────────────────────────────────

describe('Spec 0 validators', () => {
  it('invoice statuses drop void and add partially_paid / credited', () => {
    expect(INVOICE_STATUSES).toEqual(['draft', 'posted', 'partially_paid', 'paid', 'credited'])
  })

  it('parses testRun literally (false stays false)', () => {
    expect(billingInvoiceListQuerySchema.parse({ testRun: 'false' }).testRun).toBe(false)
    expect(billingInvoiceListQuerySchema.parse({ testRun: 'true' }).testRun).toBe(true)
    expect(billingInvoiceListQuerySchema.parse({}).testRun).toBeUndefined()
    expect(() => billingInvoiceListQuerySchema.parse({ status: 'void' })).toThrow()
  })

  it('validates number masks on settings update', () => {
    const base = { tenantId: TENANT, organizationId: ORG }
    expect(
      billingSettingsUpdateSchema.parse({ ...base, numberMasks: { invoice: 'FV/{YYYY}/{SEQUENCE_NUM_YEAR:5}' } }).numberMasks,
    ).toEqual({ invoice: 'FV/{YYYY}/{SEQUENCE_NUM_YEAR:5}' })
    expect(() => billingSettingsUpdateSchema.parse({ ...base, numberMasks: { invoice: 'FV/{SEQUENCE_NUM_MONTH}' } })).toThrow(
      'mask_month_scope_needs_year_and_month',
    )
    expect(() => billingSettingsUpdateSchema.parse({ ...base, numberMasks: { bogus: 'X{SEQUENCE_NUM}' } })).toThrow()
    expect(() => billingSettingsUpdateSchema.parse({ ...base, topupTaxRate: 120 })).toThrow()
  })

  it('validates the scheduled Bill Run switch and time (xd-249)', () => {
    const base = { tenantId: TENANT, organizationId: ORG }
    expect(billingSettingsUpdateSchema.parse({ ...base, scheduledRunEnabled: true, scheduledRunTime: ' 06:30 ' })).toMatchObject({
      scheduledRunEnabled: true,
      scheduledRunTime: '06:30',
    })
    expect(billingSettingsUpdateSchema.parse({ ...base, scheduledRunTime: '00:00' }).scheduledRunTime).toBe('00:00')
    expect(billingSettingsUpdateSchema.parse({ ...base, scheduledRunTime: '23:59' }).scheduledRunTime).toBe('23:59')
    for (const bad of ['24:00', '7:00', '07:60', '0700', '']) {
      expect(() => billingSettingsUpdateSchema.parse({ ...base, scheduledRunTime: bad })).toThrow(
        'billing.settings.error.schedule_time_invalid',
      )
    }
    expect(() => billingSettingsUpdateSchema.parse({ ...base, scheduledRunEnabled: 'yes' })).toThrow()
  })
})

describe('Spec B validators', () => {
  const base = { tenantId: TENANT, organizationId: ORG }
  const item = {
    ...base,
    billAccountId: ACCOUNT,
    type: 'recurring' as const,
    billStartDate: '2026-11-14',
    description: 'Internet 300',
    rateJson: { unit_price: 79 },
  }

  it('item taxRate is optional on create (the command fills the default) and bounded 0–100', () => {
    expect(billingItemCreateSchema.parse(item)).not.toHaveProperty('taxRate')
    expect(billingItemCreateSchema.parse({ ...item, taxRate: '8' }).taxRate).toBe(8)
    expect(() => billingItemCreateSchema.parse({ ...item, taxRate: -1 })).toThrow()
    expect(() => billingItemCreateSchema.parse({ ...item, taxRate: 101 })).toThrow()
  })

  it('normalizes and checksum-validates the seller IBAN; empty clears it', () => {
    expect(billingSettingsUpdateSchema.parse({ ...base, iban: 'pl61 1090 1014 0000 0712 1981 2874' }).iban).toBe(
      'PL61109010140000071219812874',
    )
    expect(billingSettingsUpdateSchema.parse({ ...base, iban: '' }).iban).toBeNull()
    expect(() => billingSettingsUpdateSchema.parse({ ...base, iban: 'PL61109010140000071219812875' })).toThrow(
      'billing.settings.error.iban_invalid',
    )
    expect(() => billingSettingsUpdateSchema.parse({ ...base, bic: 'XX' })).toThrow('billing.settings.error.bic_invalid')
  })

  it('validates seller address, terms and default rate', () => {
    const parsed = billingSettingsUpdateSchema.parse({
      ...base,
      legalName: '  Seller  ',
      taxId: '',
      sellerAddress: { line1: 'ul. A 1', city: 'Kraków', postal_code: '30-001', country: 'PL' },
      defaultPaymentTermsDays: '30',
      defaultTaxRate: 23,
    })
    expect(parsed).toMatchObject({ legalName: 'Seller', taxId: null, defaultPaymentTermsDays: 30, defaultTaxRate: 23 })
    expect(() => billingSettingsUpdateSchema.parse({ ...base, sellerAddress: { line1: 'x' } })).toThrow()
    expect(() => billingSettingsUpdateSchema.parse({ ...base, defaultPaymentTermsDays: 400 })).toThrow()
  })

  it('accepts overdue / due-date filters on the invoice list', () => {
    const parsed = billingInvoiceListQuerySchema.parse({ overdue: 'true', dueFrom: '2026-11-01', dueTo: '2026-11-30' })
    expect(parsed).toMatchObject({ overdue: true, dueFrom: '2026-11-01', dueTo: '2026-11-30' })
    expect(() => billingInvoiceListQuerySchema.parse({ dueFrom: '01.11.2026' })).toThrow()
  })
})


describe('list query booleans', () => {
  it.each([
    ['accounts isActive', billingAccountListQuerySchema, 'isActive'],
    ['items isActive', billingItemListQuerySchema, 'isActive'],
    ['usage rated', billingUsageListQuerySchema, 'rated'],
  ] as const)('%s reads the query string literally', (_label, schema, key) => {
    expect((schema.parse({ [key]: 'true' }) as Record<string, unknown>)[key]).toBe(true)
    expect((schema.parse({ [key]: 'false' }) as Record<string, unknown>)[key]).toBe(false)
    expect((schema.parse({}) as Record<string, unknown>)[key]).toBeUndefined()
  })
})
