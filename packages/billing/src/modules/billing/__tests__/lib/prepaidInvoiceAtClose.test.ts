/**
 * Invoice at prepaid close (spec 2026-12-10, Phase 4, UC-B1): with
 * `prepaidCloseDocument = 'invoice'` (and VAT at consumption) a close writes
 * ONE draft invoice per bill date from the lines it charges, plus ONE wallet
 * debit `min(gross, max(balance, 0))` linked to it. No statement, no
 * per-line debits, the wallet never goes negative. The draft is posted after
 * the chunk commits (`closeInvoiceSettlement.test.ts`).
 */
import { processPrepaidAccount } from '../../lib/prepaidPeriodClose'
import { BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL } from '../../lib/balanceLedger'
import { toIsoDate } from '../../lib/dateOnly'
import { createPrepaidMockEm, type MockEm } from '../helpers/prepaidMockEm'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCT = '33333333-3333-4333-8333-333333333333'

type Row = Record<string, unknown>

function account(overrides: Row = {}): Row {
  return {
    id: ACCT,
    tenantId: TENANT,
    organizationId: ORG,
    currencyCode: 'COP',
    billingMode: 'prepaid',
    billCycle: 'monthly',
    invoiceLanguage: 'en',
    nextBillDate: new Date('2026-06-01'),
    lastBillDate: new Date('2026-04-30'),
    creditLimit: '0',
    updatedAt: new Date('2026-05-01'),
    ...overrides,
  }
}

/** The reference service of the spec's Phase 4 test: 59,900.00 gross, VAT exempt. */
function serviceItem(): Row {
  return {
    id: 'item-service',
    type: 'recurring',
    billStartDate: new Date('2026-01-01'),
    billEndDate: null,
    billedToDate: new Date('2026-04-30'),
    chargeTiming: 'in_arrears',
    prorate: true,
    taxRate: '0',
    taxCategory: 'exempt',
    priceBasis: 'gross',
    isActive: true,
    deletedAt: null,
    rateJson: { unit_price: 59900 },
    description: 'Internet 300',
  }
}

/** The reference installation: 20,000.00 gross with 19 % VAT included. */
function installationItem(overrides: Row = {}): Row {
  return {
    id: 'item-install',
    type: 'one_time',
    billStartDate: new Date('2026-05-10'),
    billEndDate: null,
    billedToDate: null,
    taxRate: '19',
    priceBasis: 'gross',
    isActive: true,
    deletedAt: null,
    rateJson: { amount: 20000 },
    description: 'Installation',
    ...overrides,
  }
}

type Env = {
  em: MockEm
  items: Row[]
  invoices: Row[]
  lines: Row[]
  statements: Row[]
}

function makeEnv(opts: {
  balance: string
  closeDocument?: 'statement' | 'invoice'
  taxPoint?: 'topup' | 'consumption'
  fundingMode?: 'off' | 'reserve'
  reservations?: Row[]
}): Env {
  const items = [serviceItem(), installationItem()]
  const em = createPrepaidMockEm({
    account: account(),
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance },
    items,
    reservations: opts.reservations,
    configs: { 'prepaid.tax_point': opts.taxPoint ?? 'consumption', 'prepaid.funding_mode': opts.fundingMode ?? 'off' },
  })
  const invoices: Row[] = []
  const lines: Row[] = []
  const statements: Row[] = []
  const baseCreate = em.create.getMockImplementation()!
  em.create.mockImplementation(((entity: { name?: string }, data: Row) => {
    const row = baseCreate(entity, data) as Row
    if (entity.name === 'BillingInvoice') invoices.push(row)
    if (entity.name === 'BillingInvoiceLine') lines.push(row)
    if (entity.name === 'BillingStatement') statements.push(row)
    return row
  }) as never)
  const baseFindOne = em.findOne.getMockImplementation()!
  em.findOne.mockImplementation((async (entity: { name?: string }, where: Row, options?: Row) => {
    if (entity.name === 'BillingSettings') {
      const settings = (await baseFindOne(entity, where, options)) as Row
      return {
        ...settings,
        prepaidCloseDocument: opts.closeDocument ?? 'invoice',
        taxCategories: [{ code: 'exempt', labels: { en: 'Exempt' } }],
      }
    }
    if (entity.name === 'BillingInvoice') {
      return (
        invoices.find(
          (row) =>
            row.billAccountId === where.billAccountId &&
            toIsoDate(row.billDate as Date) === where.billDate &&
            row.testRun === false &&
            !row.deletedAt,
        ) ?? null
      )
    }
    return baseFindOne(entity, where, options)
  }) as never)
  const baseFind = em.find.getMockImplementation()!
  em.find.mockImplementation((async (entity: { name?: string }, where: Row) => {
    if (entity.name === 'BillingInvoiceLine') return lines.filter((line) => line.invoiceId === where.invoiceId)
    return baseFind(entity, where)
  }) as never)
  return { em, items, invoices, lines, statements }
}

const run = (env: Env, mode: 'real' | 'dry' = 'real', overrides: Row = {}) =>
  processPrepaidAccount(env.em as never, account(overrides) as never, { id: 'run-1' } as never, {
    asOfDate: new Date('2026-06-01'),
    mode,
    triggeredBy: 'manual',
  })

const walletDebits = (em: MockEm) => em.transactions.filter((t) => t.type === 'invoice')
const balanceOf = (em: MockEm) => em.balances.get(`${TENANT}:${ACCT}`)?.balance
const sqlOf = (em: MockEm) => em.execute.mock.calls.map((call) => String(call[0]))

/** Undo the watermarks of a committed close, as if the account were billed again for the same bill date. */
function rewindItems(items: Row[]): void {
  items[0].billedToDate = new Date('2026-04-30')
  items[1].billedToDate = null
}

describe('prepaid close in invoice mode (UC-B1)', () => {
  it('reference close: one draft invoice of 79,900.00 with VAT 3,193.28, one linked debit, no statement', async () => {
    const env = makeEnv({ balance: '79900.0000' })
    const result = await run(env)

    expect(result.status).toBe('success')
    expect(env.invoices).toHaveLength(1)
    const invoice = env.invoices[0]
    expect(invoice).toMatchObject({
      status: 'draft',
      documentType: 'invoice',
      testRun: false,
      settledFromWallet: true,
      billRunId: 'run-1',
      totalGross: '79900.0000',
      taxTotal: '3193.2800',
      subtotalNet: '76706.7200',
      outstanding: '79900.0000',
      paidTotal: '0',
    })
    expect(String(invoice.number)).toMatch(/^DRAFT-/)
    expect(toIsoDate(invoice.billDate as Date)).toBe('2026-06-01')

    // Exactly the lines the close charges, with the VAT category snapshot (UC-B11).
    expect(env.lines).toHaveLength(2)
    expect(env.lines.find((line) => line.billingItemId === 'item-service')).toMatchObject({
      invoiceId: invoice.id,
      grossAmount: '59900.0000',
      taxAmount: '0.0000',
      taxCategoryCode: 'exempt',
      taxCategoryLabel: 'Exempt',
    })
    expect(env.lines.find((line) => line.billingItemId === 'item-install')).toMatchObject({
      grossAmount: '20000.0000',
      taxAmount: '3193.2800',
      taxCategoryCode: null,
    })

    // One debit for the whole invoice, linked both ways; no per-line debits.
    expect(env.em.transactions).toHaveLength(1)
    expect(walletDebits(env.em)).toEqual([
      expect.objectContaining({
        amount: '-79900.0000',
        invoiceId: invoice.id,
        sourceRef: 'close-invoice-2026-06-01',
        metadata: expect.objectContaining({ bill_date: '2026-06-01', invoice_id: invoice.id, open_after_debit: '0.0000' }),
      }),
    ])
    expect(balanceOf(env.em)).toBe('0.0000')

    // The invoice replaces the statement (BD7).
    expect(env.statements).toHaveLength(0)
    expect(result.status === 'failed' ? null : result.statementId).toBeNull()
    if (result.status === 'failed') throw new Error('unexpected failure')
    expect(result.cycles).toEqual([
      expect.objectContaining({ bill_date: '2026-06-01', status: 'invoiced', invoice_id: invoice.id, total_debit: '79900.0000', statement_id: null }),
    ])
    // The draft is handed back to be posted after the chunk commits (A1), not numbered here.
    expect(result.invoiceDrafts).toEqual([{ id: invoice.id, number: invoice.number, billDate: '2026-06-01' }])
    expect(env.em.sequenceClaims).toHaveLength(0)

    // Watermarks advance as in statement mode.
    expect(toIsoDate(env.items[0].billedToDate as Date)).toBe('2026-05-31')
    expect(env.items[1].billedToDate).not.toBeNull()
  })

  it('a wallet below the gross goes to zero and the rest stays on the invoice, never negative', async () => {
    const env = makeEnv({ balance: '50000.0000' })
    await run(env)
    expect(walletDebits(env.em)).toEqual([
      expect.objectContaining({ amount: '-50000.0000', metadata: expect.objectContaining({ open_after_debit: '29900.0000' }) }),
    ])
    expect(balanceOf(env.em)).toBe('0.0000')
    expect(env.invoices[0]).toMatchObject({ totalGross: '79900.0000', outstanding: '79900.0000' })
  })

  it('an empty wallet takes no debit; the invoice is still written for the whole period', async () => {
    const env = makeEnv({ balance: '0.0000' })
    const result = await run(env)
    expect(walletDebits(env.em)).toHaveLength(0)
    expect(balanceOf(env.em)).toBe('0.0000')
    expect(env.invoices).toHaveLength(1)
    if (result.status === 'failed') throw new Error('unexpected failure')
    expect(result.cycles[0]).toMatchObject({ status: 'invoiced', total_debit: '0.0000' })
  })

  it('a negative wallet (usage is never rejected) is not pushed further down by the close', async () => {
    const env = makeEnv({ balance: '-10.0000' })
    await run(env)
    expect(walletDebits(env.em)).toHaveLength(0)
    expect(balanceOf(env.em)).toBe('-10.0000')
  })

  it('takes the account lock and the balance row even with the funding mode off', async () => {
    const env = makeEnv({ balance: '79900.0000', fundingMode: 'off' })
    await run(env)
    const sql = sqlOf(env.em)
    expect(sql.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true)
    expect(sql.some((s) => s.includes('FOR UPDATE'))).toBe(true)
    expect(sql.some((s) => s.includes('billing_account_reservations'))).toBe(false)
  })

  it('reserve: the debit clamps and settles the reservation, which records the invoice', async () => {
    const reservation: Row = {
      id: 'res-1',
      tenantId: TENANT,
      organizationId: ORG,
      billAccountId: ACCT,
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      requirement: '79900.0000',
      reserved: '50000.0000',
      status: 'open',
      settledAmount: '0',
      releasedAmount: '0',
      increases: [],
    }
    const env = makeEnv({ balance: '50000.0000', fundingMode: 'reserve', reservations: [reservation] })
    await run(env)
    expect(sqlOf(env.em).filter((sql) => sql === BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL)).toHaveLength(1)
    expect(reservation).toMatchObject({
      status: 'settled',
      settledAmount: '50000.0000',
      releasedAmount: '0.0000',
      invoiceId: env.invoices[0].id,
      settledOn: '2026-06-01',
    })
    expect(balanceOf(env.em)).toBe('0.0000')
  })

  it('a rerun of the same bill date returns the existing invoice and debit, and writes nothing new', async () => {
    const env = makeEnv({ balance: '100000.0000' })
    const first = await run(env)
    rewindItems(env.items)
    const second = await run(env)

    expect(env.invoices).toHaveLength(1)
    expect(walletDebits(env.em)).toHaveLength(1)
    expect(balanceOf(env.em)).toBe('20100.0000')
    if (first.status === 'failed' || second.status === 'failed') throw new Error('unexpected failure')
    expect(second.cycles).toEqual([
      expect.objectContaining({ status: 'skipped_existing', invoice_id: env.invoices[0].id, total_debit: '79900.0000' }),
    ])
    // Still a draft (its post never ran): handed back to be posted again.
    expect(second.invoiceDrafts).toEqual(first.invoiceDrafts)
  })

  it('a rerun that charges something the invoice does not carry fails the account instead of losing it', async () => {
    const env = makeEnv({ balance: '100000.0000' })
    await run(env)
    rewindItems(env.items)
    env.items.push(installationItem({ id: 'item-router', description: 'Router', rateJson: { amount: 500 } }))
    await expect(run(env)).rejects.toThrow(/already has invoice/)
    expect(env.invoices).toHaveLength(1)
  })

  it('dry run: previews the charge, writes no invoice or debit and takes no lock', async () => {
    const env = makeEnv({ balance: '79900.0000' })
    const result = await run(env, 'dry')
    expect(env.invoices).toHaveLength(0)
    expect(env.em.transactions).toHaveLength(0)
    expect(sqlOf(env.em).some((s) => s.includes('pg_advisory_xact_lock'))).toBe(false)
    if (result.status === 'failed') throw new Error('unexpected failure')
    expect(result.cycles[0]).toMatchObject({ status: 'previewed', total_debit: '79900.0000', invoice_id: null })
    expect(result.invoiceDrafts).toBeUndefined()
  })
})

describe('statement mode stays as before (A8)', () => {
  it('statement: per-line debits and a statement, no invoice, no lock', async () => {
    const env = makeEnv({ balance: '100000.0000', closeDocument: 'statement' })
    const result = await run(env)
    expect(env.invoices).toHaveLength(0)
    expect(walletDebits(env.em)).toHaveLength(0)
    expect(env.em.transactions.map((t) => t.type).sort()).toEqual(['one_time', 'recurring'])
    expect(env.statements).toHaveLength(1)
    expect(sqlOf(env.em).some((s) => s.includes('pg_advisory_xact_lock'))).toBe(false)
    if (result.status === 'failed') throw new Error('unexpected failure')
    expect(result.invoiceDrafts).toBeUndefined()
    expect(result.cycles[0]).toMatchObject({ status: 'charged', invoice_id: null })
  })

  it('invoice stored with VAT at top-up reads as statement: never a fiscal invoice over VAT-inclusive money', async () => {
    const env = makeEnv({ balance: '100000.0000', closeDocument: 'invoice', taxPoint: 'topup' })
    await run(env)
    expect(env.invoices).toHaveLength(0)
    expect(env.statements).toHaveLength(1)
  })
})
