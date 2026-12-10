/**
 * Invoice at prepaid close, after the chunk commits (spec 2026-12-10, Phase 4,
 * UC-B1, A1 / rule 7 / rule 8): the close drafts are posted by the existing
 * bulk post, dated at their bill date and settled from their wallet debit
 * (`wallet` allocation): `paid` when the wallet covered the gross, else
 * `partially_paid`. A later wallet payment settles that rest first. A
 * leftover draft posted on its own gets the same treatment, and the wallet
 * settlement cannot be removed. Runs against an in-memory SQL fake that
 * models the statements the real code sends.
 */
jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitBillingEvent: jest.fn(async () => undefined) }
})
jest.mock('../../lib/pdf/freezeQueue', () => ({
  queueInvoicePdfFreezes: jest.fn(async (jobs: unknown[]) => jobs.length),
  queueInvoicePdfFreeze: jest.fn(async () => undefined),
}))
jest.mock('../../lib/accountStatus', () => ({
  buildPostpaidCreditCrossingEvents: jest.fn(async () => []),
}))
jest.mock('@open-mercato/shared/lib/commands/command-interceptor-store', () => ({
  getAllCommandInterceptors: jest.fn(() => []),
}))
jest.mock('../../lib/accountLock', () => {
  const actual = jest.requireActual('../../lib/accountLock')
  return {
    ...actual,
    withAccountLock: jest.fn(async (em: unknown, _scope: unknown, fn: (tem: unknown) => Promise<unknown>) => fn(em)),
  }
})
jest.mock('../../lib/topupCapture', () => ({ captureTopup: jest.fn(async () => ({ status: 'captured' })) }))

import {
  BillingAccount,
  BillingAllocation,
  BillingInvoice,
  BillingInvoiceLine,
  BillingPayment,
  BillingSettings,
  BillingTopup,
} from '../../data/entities'
import { emitBillingEvent } from '../../events'
import { postDraftsInBulk } from '../../lib/bulkPostDrafts'
import { postCloseInvoices } from '../../lib/closeInvoices'
import { settleInvoiceFromWallet } from '../../lib/walletSettlement'
import { captureTopup } from '../../lib/topupCapture'
import { recordWalletPaymentCommand } from '../../commands/walletPayments'
import { postInvoiceCommand } from '../../commands/invoices'
import { unallocateCommand } from '../../commands/payments'
import { toIsoDate } from '../../lib/dateOnly'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const PREPAID = '33333333-3333-4333-8333-333333333333'
const POSTPAID = '44444444-4444-4444-8444-444444444444'
const CLOSE = '55555555-5555-4555-8555-555555555555'
const scope = { tenantId: TENANT, organizationId: ORG }
const NOW = new Date('2026-12-10T12:00:00Z')

const emitMock = emitBillingEvent as jest.MockedFunction<typeof emitBillingEvent>

type Row = Record<string, unknown>

const cents = (value: unknown) => Math.round(Number.parseFloat(String(value ?? 0)) * 100)
const money = (c: number) => (c / 100).toFixed(4)

function closeInvoice(overrides: Row = {}): Row {
  return {
    id: CLOSE,
    ...scope,
    billAccountId: PREPAID,
    number: 'DRAFT-CLOSE',
    series: null,
    status: 'draft',
    documentType: 'invoice',
    testRun: false,
    settledFromWallet: true,
    currencyCode: 'COP',
    subtotalNet: '76706.7200',
    taxTotal: '3193.2800',
    totalGross: '79900.0000',
    paidTotal: '0',
    creditedTotal: '0',
    outstanding: '79900.0000',
    billDate: new Date('2026-06-01T00:00:00Z'),
    periodStart: new Date('2026-05-01T00:00:00Z'),
    periodEnd: new Date('2026-05-31T00:00:00Z'),
    issueDate: null,
    dueDate: null,
    metadata: null,
    billRunId: 'run-1',
    correctsInvoiceId: null,
    ...overrides,
  }
}

function account(id: string, overrides: Row = {}): Row {
  return {
    id,
    ...scope,
    name: `Account ${id}`,
    customerKind: 'company',
    invoiceLanguage: 'en',
    invoiceAddress: { line1: 'Main 1', city: 'Bogota', postal_code: '110111', country: 'CO' },
    paymentTermsDays: null,
    billingMode: 'prepaid',
    creditLimit: '0',
    currencyCode: 'COP',
    ...overrides,
  }
}

function sellerSettings(overrides: Row = {}): Row {
  return {
    organizationId: ORG,
    legalName: 'Seller SAS',
    sellerAddress: { line1: 'Calle 1', city: 'Bogota' },
    taxId: 'CO900',
    iban: 'PL61109010140000071219812874',
    bankName: 'Bank',
    bic: 'WBKPPLPP',
    invoiceFooter: null,
    logoAttachmentId: null,
    numberMasks: null,
    defaultPaymentTermsDays: 10,
    topupTaxRate: '0',
    prepaidTaxPoint: 'consumption',
    prepaidFundingMode: 'off',
    prepaidCloseDocument: 'invoice',
    allowFutureProcessingDates: false,
    ...overrides,
  }
}

type Db = {
  em: Row & { execute: jest.Mock; find: jest.Mock; findOne: jest.Mock; create: jest.Mock; transactional: jest.Mock }
  invoices: Row[]
  transactions: Row[]
  allocations: Row[]
  payments: Row[]
  claims: Array<{ scopeKey: string; count: number }>
  ctx: { container: { resolve: jest.Mock }; auth: Row }
}

function createDb(opts: { invoices: Row[]; transactions?: Row[]; accounts?: Row[]; settings?: Row }): Db {
  const invoices = opts.invoices
  const transactions = opts.transactions ?? []
  const accounts = opts.accounts ?? [account(PREPAID)]
  const allocations: Row[] = []
  const payments: Row[] = []
  const claims: Array<{ scopeKey: string; count: number }> = []
  const sequences = new Map<string, number>()
  let seq = 0
  const byId = (rows: Row[], id: unknown) => rows.find((row) => row.id === id)
  const activeWallet = (txId: unknown) =>
    allocations.some((a) => a.sourceType === 'wallet' && a.sourceId === txId && !a.deletedAt)

  const execute = jest.fn(async (sql: string, p: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim()
    if (s.includes('billing_document_sequences')) {
      const scopeKey = String(p[3])
      const count = Number(p[7])
      const first = (sequences.get(scopeKey) ?? 0) + 1
      sequences.set(scopeKey, first + count - 1)
      claims.push({ scopeKey, count })
      return [{ seq: first }]
    }
    if (s.startsWith('SELECT pg_advisory_xact_lock')) return []
    if (s.includes('FROM billing_account_transactions t')) {
      return transactions
        .filter((t) => t.billAccountId === p[2] && t.invoiceId === p[3] && cents(t.amount) < 0 && !activeWallet(t.id))
        .map((t) => ({ id: t.id, amount: t.amount }))
    }
    if (s.startsWith('SELECT status, paid_total, outstanding FROM billing_invoices')) {
      const inv = byId(invoices, p[0])
      return inv ? [{ status: inv.status, paid_total: inv.paidTotal, outstanding: inv.outstanding }] : []
    }
    if (s.startsWith('SELECT id, bill_account_id, currency_code, status, document_type')) {
      const inv = byId(invoices, p[0])
      return inv
        ? [{
            id: inv.id,
            bill_account_id: inv.billAccountId,
            currency_code: inv.currencyCode,
            status: inv.status,
            document_type: inv.documentType,
            test_run: inv.testRun,
            total_gross: inv.totalGross,
            outstanding: inv.outstanding,
            due_date: inv.dueDate,
            issue_date: inv.issueDate,
            number: inv.number,
          }]
        : []
    }
    if (s.startsWith('SELECT COALESCE(SUM(amount) FILTER')) {
      // Models the real filter: wallet money counts as paid only if the SQL says so.
      const paidTypes = s.includes("source_type IN ('payment', 'wallet')") ? ['payment', 'wallet'] : ['payment']
      const active = allocations.filter((a) => a.invoiceId === p[0] && !a.deletedAt)
      const sum = (types: string[]) => active.filter((a) => types.includes(String(a.sourceType))).reduce((t, a) => t + cents(a.amount), 0)
      return [{ paid: money(sum(paidTypes)), credited: money(sum(['credit_memo'])) }]
    }
    if (s.startsWith('UPDATE billing_invoices SET paid_total')) {
      const inv = byId(invoices, p[4])!
      Object.assign(inv, { paidTotal: p[0], creditedTotal: p[1], outstanding: p[2], status: p[3] })
      return []
    }
    if (s.startsWith("SELECT 'payment' AS source_type")) {
      return payments
        .filter((x) => x.billAccountId === p[2] && ['matched', 'partially_allocated'].includes(String(x.status)) && cents(x.unallocatedAmount) > 0)
        .map((x) => ({ source_type: 'payment', id: x.id, available: x.unallocatedAmount }))
    }
    if (s.startsWith('SELECT id, outstanding, due_date, issue_date, number')) {
      return invoices
        .filter(
          (i) =>
            i.billAccountId === p[2] &&
            !i.testRun &&
            ['invoice', 'debit_memo'].includes(String(i.documentType)) &&
            ['posted', 'partially_paid'].includes(String(i.status)) &&
            cents(i.outstanding) > 0,
        )
        .map((i) => ({ id: i.id, outstanding: i.outstanding, due_date: i.dueDate, issue_date: i.issueDate, number: i.number }))
    }
    if (s.startsWith('SELECT id, bill_account_id, currency_code, unallocated_amount AS unallocated')) {
      const pay = byId(payments, p[0])
      return pay
        ? [{ id: pay.id, bill_account_id: pay.billAccountId, currency_code: pay.currencyCode, unallocated: pay.unallocatedAmount, status: pay.status }]
        : []
    }
    if (s.startsWith('UPDATE billing_payments SET unallocated_amount = unallocated_amount -')) {
      const pay = byId(payments, p[1])
      if (!pay || cents(pay.unallocatedAmount) < cents(p[0])) return []
      pay.unallocatedAmount = money(cents(pay.unallocatedAmount) - cents(p[0]))
      return [{ id: pay.id }]
    }
    if (s.startsWith('UPDATE billing_payments SET status = CASE')) {
      const pay = byId(payments, p[0])!
      const left = cents(pay.unallocatedAmount)
      pay.status = left <= 0 ? 'allocated' : left < cents(pay.amount) ? 'partially_allocated' : 'matched'
      return []
    }
    if (s.startsWith('SELECT unallocated_amount FROM billing_payments')) {
      const pay = byId(payments, p[0])
      return pay ? [{ unallocated_amount: pay.unallocatedAmount }] : []
    }
    if (s.startsWith("UPDATE billing_payments SET status = 'converted_to_topup'")) {
      const pay = byId(payments, p[2])!
      Object.assign(pay, { status: 'converted_to_topup', topupId: p[0], unallocatedAmount: '0' })
      return []
    }
    if (s.startsWith('SELECT bill_account_id FROM billing_allocations')) {
      const alloc = allocations.find((a) => a.id === p[0] && !a.deletedAt)
      return alloc ? [{ bill_account_id: alloc.billAccountId }] : []
    }
    if (s.startsWith('SELECT source_type FROM billing_allocations')) {
      return allocations.filter((a) => a.id === p[0] && a.sourceType === 'wallet').map((a) => ({ source_type: a.sourceType }))
    }
    throw new Error(`unexpected SQL: ${s.slice(0, 100)}`)
  })

  const em: Record<string, unknown> & { fork: jest.Mock } = {
    execute,
    transactional: jest.fn(async (fn: (tem: unknown) => Promise<unknown>): Promise<unknown> => fn(em)),
    find: jest.fn(async (entity: unknown, where: Row) => {
      const ids = ((where.id as { $in?: string[] } | undefined)?.$in ?? []) as string[]
      if (entity === BillingInvoice) return invoices.filter((i) => ids.includes(String(i.id)) && i.status === 'draft' && !i.testRun)
      if (entity === BillingAccount) return accounts.filter((a) => ids.includes(String(a.id)))
      if (entity === BillingInvoiceLine) return []
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === BillingInvoice) return byId(invoices, where.id) ?? null
      if (entity === BillingAccount) return byId(accounts, where.id) ?? null
      if (entity === BillingSettings) return sellerSettings(opts.settings)
      if (entity === BillingPayment) return payments.find((x) => x.sourceRef === where.sourceRef) ?? null
      return null
    }),
    create: jest.fn((entity: unknown, data: Row) => {
      seq += 1
      const row = { id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, ...data }
      if (entity === BillingAllocation) allocations.push(row)
      if (entity === BillingPayment) payments.push(row)
      if (entity === BillingTopup) void row
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const ctx = { container: { resolve: jest.fn(() => em) }, auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } }
  return { em: em as never, invoices, transactions, allocations, payments, claims, ctx }
}

function walletDebit(amount: string, overrides: Row = {}): Row {
  return {
    id: 'tx-close',
    billAccountId: PREPAID,
    invoiceId: CLOSE,
    type: 'invoice',
    amount,
    createdAt: new Date('2026-12-10T11:00:00Z'),
    ...overrides,
  }
}

const eventIds = () => emitMock.mock.calls.map(([id]) => id)

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] })
})
afterEach(() => jest.useRealTimers())

describe('bulk post of a close invoice (A1, rule 7)', () => {
  it('dates it at the bill date, numbers it in that month and settles it in full from the wallet debit', async () => {
    const db = createDb({ invoices: [closeInvoice()], transactions: [walletDebit('-79900.0000')] })
    const result = await postDraftsInBulk(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE' }], sellerSettings() as never)

    expect(result).toEqual({ posted: 1, failed: [] })
    const invoice = db.invoices[0]
    expect(invoice).toMatchObject({ number: 'INV/2026/06/0001', status: 'paid', paidTotal: '79900.0000', outstanding: '0.0000' })
    expect(toIsoDate(invoice.issueDate as Date)).toBe('2026-06-01')
    expect(toIsoDate(invoice.dueDate as Date)).toBe('2026-06-11')
    expect(db.claims).toEqual([{ scopeKey: '2026-06', count: 1 }])
    expect(db.allocations).toEqual([
      expect.objectContaining({ sourceType: 'wallet', sourceId: 'tx-close', invoiceId: CLOSE, amount: '79900.0000', allocatedBy: 'auto' }),
    ])
    // Posted first, then paid.
    expect(eventIds().filter((id) => id === 'billing.invoice.posted' || id === 'billing.invoice.paid')).toEqual([
      'billing.invoice.posted',
      'billing.invoice.paid',
    ])
    expect(eventIds()).not.toContain('billing.payment.allocated')
  })

  it('a wallet short of the gross leaves the rest open: partially_paid', async () => {
    const db = createDb({ invoices: [closeInvoice()], transactions: [walletDebit('-50000.0000')] })
    await postDraftsInBulk(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE' }], sellerSettings() as never)
    expect(db.invoices[0]).toMatchObject({ status: 'partially_paid', paidTotal: '50000.0000', outstanding: '29900.0000' })
    expect(eventIds()).toContain('billing.invoice.partially_paid')
  })

  it('an empty wallet (no debit) posts the invoice fully open', async () => {
    const db = createDb({ invoices: [closeInvoice()] })
    await postDraftsInBulk(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE' }], sellerSettings() as never)
    expect(db.invoices[0]).toMatchObject({ status: 'posted', outstanding: '79900.0000' })
    expect(db.allocations).toHaveLength(0)
  })

  it('a mixed batch: the postpaid draft is dated today and untouched, the close invoice at its bill date', async () => {
    const postpaid = closeInvoice({
      id: 'inv-post',
      number: 'DRAFT-POST',
      billAccountId: POSTPAID,
      settledFromWallet: false,
      billDate: new Date('2026-12-01T00:00:00Z'),
      totalGross: '123.0000',
      outstanding: '123.0000',
    })
    const db = createDb({
      invoices: [closeInvoice(), postpaid],
      transactions: [walletDebit('-79900.0000')],
      accounts: [account(PREPAID), account(POSTPAID, { billingMode: 'postpaid' })],
    })
    await postDraftsInBulk(
      db.em as never,
      scope,
      [{ id: CLOSE, number: 'DRAFT-CLOSE' }, { id: 'inv-post', number: 'DRAFT-POST' }],
      sellerSettings() as never,
    )
    expect(db.claims).toEqual([{ scopeKey: '2026-06', count: 1 }, { scopeKey: '2026-12', count: 1 }])
    expect(postpaid).toMatchObject({ number: 'INV/2026/12/0001', status: 'posted', paidTotal: '0', outstanding: '123.0000' })
    expect(toIsoDate(postpaid.issueDate as Date)).toBe('2026-12-10')
    expect(db.invoices[0]).toMatchObject({ status: 'paid' })
  })

  it('settling again allocates nothing twice (a debit with a wallet allocation is skipped)', async () => {
    const db = createDb({ invoices: [closeInvoice()], transactions: [walletDebit('-79900.0000')] })
    await postDraftsInBulk(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE' }], sellerSettings() as never)
    const again = await settleInvoiceFromWallet(db.em as never, scope, db.invoices[0] as never)
    expect(again.effects.created).toHaveLength(0)
    expect(again.status).toBe('paid')
    expect(db.allocations).toHaveLength(1)
  })
})

describe('postCloseInvoices after the chunk commit', () => {
  it('posts the drafts of the chunk in bill date order through the bulk post', async () => {
    const later = closeInvoice({ id: 'inv-jul', number: 'DRAFT-JUL', billDate: new Date('2026-07-01T00:00:00Z') })
    const db = createDb({ invoices: [later, closeInvoice()], transactions: [walletDebit('-79900.0000')] })
    const result = await postCloseInvoices(db.em as never, scope, [
      { id: 'inv-jul', number: 'DRAFT-JUL', billDate: '2026-07-01' },
      { id: CLOSE, number: 'DRAFT-CLOSE', billDate: '2026-06-01' },
    ])
    expect(result).toEqual({ posted: 2, failed: [], skippedReason: null })
    expect(db.claims).toEqual([{ scopeKey: '2026-06', count: 1 }, { scopeKey: '2026-07', count: 1 }])
    expect(db.invoices.find((i) => i.id === CLOSE)).toMatchObject({ number: 'INV/2026/06/0001', status: 'paid' })
    expect(later).toMatchObject({ number: 'INV/2026/07/0001', status: 'posted' })
  })

  it('leaves the drafts for the run when seller details are missing, and never throws', async () => {
    const db = createDb({ invoices: [closeInvoice()], settings: { legalName: '' } })
    const result = await postCloseInvoices(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE', billDate: '2026-06-01' }])
    expect(result).toEqual({ posted: 0, failed: [], skippedReason: 'billing.settings.incomplete' })
    expect(db.invoices[0].status).toBe('draft')
  })

  it('does nothing without drafts', async () => {
    const db = createDb({ invoices: [] })
    expect(await postCloseInvoices(db.em as never, scope, [])).toEqual({ posted: 0, failed: [], skippedReason: null })
    expect(db.em.execute).not.toHaveBeenCalled()
  })
})

describe('single post of a leftover close draft', () => {
  it('is dated at the bill date and settled from the wallet, like the bulk post', async () => {
    const db = createDb({ invoices: [closeInvoice()], transactions: [walletDebit('-50000.0000')] })
    await postInvoiceCommand.execute({ ...scope, invoiceId: CLOSE }, db.ctx as never)
    expect(db.invoices[0]).toMatchObject({ number: 'INV/2026/06/0001', status: 'partially_paid', outstanding: '29900.0000' })
    expect(toIsoDate(db.invoices[0].issueDate as Date)).toBe('2026-06-01')
    expect(eventIds()).toEqual(expect.arrayContaining(['billing.invoice.partially_paid', 'billing.invoice.posted']))
  })
})

describe('a later wallet payment settles the open close invoice first (rule 8, Phase 1 path)', () => {
  it('pays the 29,900.00 left open, then credits the rest to the wallet', async () => {
    const db = createDb({ invoices: [closeInvoice()], transactions: [walletDebit('-50000.0000')] })
    await postDraftsInBulk(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE' }], sellerSettings() as never)
    expect(db.invoices[0].status).toBe('partially_paid')

    const result = await recordWalletPaymentCommand.execute(
      {
        ...scope,
        accountId: PREPAID,
        amount: 40000,
        currencyCode: 'COP',
        receivedAt: '2026-12-09',
        method: 'cash',
        externalReference: 'DEMO-CASH-777',
      },
      db.ctx as never,
    )

    expect(result).toMatchObject({ allocatedAmount: '29900.0000', creditedAmount: '10100.0000', status: 'converted_to_topup' })
    expect(db.invoices[0]).toMatchObject({ status: 'paid', paidTotal: '79900.0000', outstanding: '0.0000' })
    expect(db.allocations.map((a) => [a.sourceType, a.amount])).toEqual([
      ['wallet', '50000.0000'],
      ['payment', '29900.0000'],
    ])
    // Only the rest funds the wallet, and in invoice mode it gets no receipt.
    expect(captureTopup).toHaveBeenCalledWith(
      db.em,
      expect.objectContaining({ closeDocument: 'invoice', topup: expect.objectContaining({ amount: '10100.0000' }) }),
      db.ctx.container,
    )
  })
})

describe('the wallet settlement stays (A8)', () => {
  it('billing.payments.unallocate refuses a wallet allocation of a close invoice', async () => {
    const db = createDb({ invoices: [closeInvoice()], transactions: [walletDebit('-79900.0000')] })
    await postDraftsInBulk(db.em as never, scope, [{ id: CLOSE, number: 'DRAFT-CLOSE' }], sellerSettings() as never)
    const allocationId = String(db.allocations[0].id)
    await expect(unallocateCommand.execute({ ...scope, allocationId }, db.ctx as never)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'billing.allocation.wallet_settlement' }),
    })
    expect(db.invoices[0].status).toBe('paid')
  })
})
