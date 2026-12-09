/**
 * Bulk post of a REAL run's drafts (perf spec 2026-12-08, Phase 11):
 * `postDraftsInBulk` posts one batch in one transaction with the same fields
 * and events as `billing.invoices.post`; `singlePostIsIntercepted` keeps the
 * one-by-one path when a command interceptor targets single posts.
 */

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitBillingEvent: jest.fn(async () => undefined) }
})
jest.mock('../../lib/pdf/freezeQueue', () => ({
  queueInvoicePdfFreezes: jest.fn(async (jobs: unknown[]) => jobs.length),
}))
jest.mock('../../lib/accountStatus', () => ({
  buildPostpaidCreditCrossingEvents: jest.fn(async () => []),
}))
jest.mock('@open-mercato/shared/lib/commands/command-interceptor-store', () => ({
  getAllCommandInterceptors: jest.fn(() => []),
}))

import { LockMode } from '@mikro-orm/core'
import { getAllCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { emitBillingEvent } from '../../events'
import { queueInvoicePdfFreezes } from '../../lib/pdf/freezeQueue'
import { buildPostpaidCreditCrossingEvents } from '../../lib/accountStatus'
import { POST_INVOICE_COMMAND_ID, postDraftsInBulk, singlePostIsIntercepted } from '../../lib/bulkPostDrafts'
import { buildSellerSnapshot } from '../../lib/billingSettings'
import { buildBuyerSnapshot } from '../../lib/documentParties'
import { accountLockKey } from '../../lib/accountLock'
import { BillingAccount, BillingInvoice, BillingInvoiceLine } from '../../data/entities'

const TENANT = 'tenant-1'
const ORG = 'org-1'
const scope = { tenantId: TENANT, organizationId: ORG }
const NOW = new Date('2026-12-09T15:30:00Z')

const emitMock = emitBillingEvent as jest.MockedFunction<typeof emitBillingEvent>
const queueMock = queueInvoicePdfFreezes as jest.MockedFunction<typeof queueInvoicePdfFreezes>
const creditMock = buildPostpaidCreditCrossingEvents as jest.MockedFunction<typeof buildPostpaidCreditCrossingEvents>
const interceptorsMock = getAllCommandInterceptors as jest.MockedFunction<typeof getAllCommandInterceptors>

type Row = Record<string, unknown>

function invoice(id: string, billAccountId: string, overrides: Row = {}): Row {
  return {
    id,
    number: `DRAFT-${id}`,
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId,
    billRunId: 'run-1',
    status: 'draft',
    documentType: 'invoice',
    testRun: false,
    correctsInvoiceId: null,
    currencyCode: 'EUR',
    subtotalNet: '100.0000',
    totalGross: '123.0000',
    paidTotal: null,
    outstanding: null,
    billDate: new Date('2026-12-01T00:00:00Z'),
    periodStart: new Date('2026-12-01T00:00:00Z'),
    periodEnd: new Date('2026-12-31T00:00:00Z'),
    issueDate: null,
    dueDate: null,
    postedAt: null,
    metadata: { source: 'bill_run' },
    ...overrides,
  }
}

function account(id: string, overrides: Row = {}): Row {
  return {
    id,
    tenantId: TENANT,
    organizationId: ORG,
    name: `Account ${id}`,
    customerId: `cust-${id}`,
    customerKind: 'company',
    taxId: 'PL123',
    invoiceEmail: `${id}@example.test`,
    invoiceLanguage: 'en',
    invoiceAddress: { line1: 'Main 1', city: 'Warsaw', postal_code: '00-001', country: 'PL' },
    paymentTermsDays: null,
    billingMode: 'postpaid',
    creditLimit: '1000.0000',
    currencyCode: 'EUR',
    ...overrides,
  }
}

const settings = {
  organizationId: ORG,
  legalName: 'Seller Ltd',
  sellerAddress: { line1: 'Seller St 1', city: 'Krakow' },
  taxId: 'PL999',
  iban: 'PL61109010140000071219812874',
  bankName: 'Bank',
  bic: 'WBKPPLPP',
  invoiceFooter: 'Thanks',
  logoAttachmentId: null,
  numberMasks: null,
  defaultPaymentTermsDays: 21,
} as never

type Env = {
  em: { transactional: jest.Mock; find: jest.Mock }
  tem: { find: jest.Mock; execute: jest.Mock; flush: jest.Mock }
  log: string[]
}

function createEnv(opts: {
  invoices: Row[]
  accounts: Row[]
  lines?: Row[]
  seq?: number | null
  flushError?: Error
  commitError?: Error
}): Env {
  const log: string[] = []
  const idsOf = (where: Row) => ((where.id as { $in: string[] }).$in ?? []) as string[]
  const tem = {
    find: jest.fn(async (entity: unknown, where: Row, options?: { orderBy?: Row }) => {
      if (entity === BillingInvoice) {
        const ids = idsOf(where)
        const rows = opts.invoices.filter((row) => ids.includes(row.id as string) && row.status === 'draft')
        return options?.orderBy?.id === 'ASC' ? [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id))) : rows
      }
      if (entity === BillingAccount) {
        const ids = idsOf(where)
        return opts.accounts.filter((row) => ids.includes(row.id as string))
      }
      return []
    }),
    execute: jest.fn(async (sql: string) => {
      if (sql.includes('billing_document_sequences')) return opts.seq === null ? [] : [{ seq: String(opts.seq ?? 41) }]
      return []
    }),
    flush: jest.fn(async () => {
      log.push('flush')
      if (opts.flushError) throw opts.flushError
    }),
  }
  const em = {
    transactional: jest.fn(async (fn: (tem: unknown) => Promise<unknown>) => {
      log.push('tx-start')
      const result = await fn(tem)
      if (opts.commitError) throw opts.commitError
      log.push('tx-commit')
      return result
    }),
    find: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === BillingInvoiceLine) {
        const ids = ((where.invoiceId as { $in: string[] }).$in ?? []) as string[]
        return (opts.lines ?? []).filter((line) => ids.includes(line.invoiceId as string))
      }
      return []
    }),
  }
  return { em, tem, log }
}

const drafts = (...rows: Row[]) => rows.map((row) => ({ id: row.id as string, number: row.number as string }))

describe('postDraftsInBulk', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    emitMock.mockReset()
    emitMock.mockImplementation(async () => undefined)
    queueMock.mockReset()
    queueMock.mockImplementation(async (jobs) => jobs.length)
    creditMock.mockReset()
    creditMock.mockImplementation(async () => [])
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.useRealTimers()
    warn.mockRestore()
  })

  it('returns an empty result without a transaction for an empty batch', async () => {
    const env = createEnv({ invoices: [], accounts: [] })
    await expect(postDraftsInBulk(env.em as never, scope, [], settings)).resolves.toEqual({ posted: 0, failed: [] })
    expect(env.em.transactional).not.toHaveBeenCalled()
    expect(queueMock).not.toHaveBeenCalled()
  })

  it('re-reads the drafts row-locked, scoped, real invoices only, in ascending id', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const env = createEnv({ invoices: [i1], accounts: [account('acc-a')] })
    await postDraftsInBulk(env.em as never, scope, drafts(i1), settings)
    const [entity, where, options] = env.tem.find.mock.calls[0] as [unknown, Row, Row]
    expect(entity).toBe(BillingInvoice)
    expect(where).toEqual({
      id: { $in: ['inv-1'] },
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      status: 'draft',
      testRun: false,
      documentType: 'invoice',
    })
    expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' } })
    const [accountEntity, accountWhere] = env.tem.find.mock.calls[1] as [unknown, Row]
    expect(accountEntity).toBe(BillingAccount)
    expect(accountWhere).toEqual({ id: { $in: ['acc-a'] }, tenantId: TENANT, organizationId: ORG })
  })

  it('numbers the drafts in the order given (bill date order), not in the id order the rows are locked in', async () => {
    const acc = account('acc-a')
    // The caller passes the drafts by bill date: inv-9 (November) before inv-1 (December).
    const november = invoice('inv-9', 'acc-a')
    const december = invoice('inv-1', 'acc-a')
    const env = createEnv({ invoices: [december, november], accounts: [acc], seq: 41 })

    const result = await postDraftsInBulk(env.em as never, scope, drafts(november, december), settings)

    expect(result).toEqual({ posted: 2, failed: [] })
    // Locked in id order...
    expect((env.tem.find.mock.calls[0] as [unknown, Row, Row])[2]).toMatchObject({ orderBy: { id: 'ASC' } })
    // ...numbered in the caller's order: the earlier bill date gets the lower number.
    expect([november.number, december.number]).toEqual(['INV/2026/12/0041', 'INV/2026/12/0042'])
  })

  it('posts in ascending id with consecutive numbers and sets every field a single post sets, in one flush', async () => {
    const accA = account('acc-a', { paymentTermsDays: 30 })
    const accB = account('acc-b', { paymentTermsDays: null })
    const i1 = invoice('inv-1', 'acc-b', { totalGross: '10.5000' })
    const i2 = invoice('inv-2', 'acc-a', { totalGross: '20.0000', metadata: null })
    const i3 = invoice('inv-3', 'acc-a', { totalGross: '30.2500' })
    // The database returns them out of order unless asked for ascending id.
    const env = createEnv({ invoices: [i3, i1, i2], accounts: [accA, accB], seq: 41 })

    const result = await postDraftsInBulk(env.em as never, scope, drafts(i1, i2, i3), settings)

    expect(result).toEqual({ posted: 3, failed: [] })
    expect([i1.number, i2.number, i3.number]).toEqual(['INV/2026/12/0041', 'INV/2026/12/0042', 'INV/2026/12/0043'])
    // One number claim for the whole batch: count 3.
    const claims = (env.tem.execute.mock.calls as Array<[string, unknown[]]>).filter(([sql]) => sql.includes('billing_document_sequences'))
    expect(claims).toHaveLength(1)
    expect(claims[0][1][4]).toBe(4)
    expect(claims[0][1].slice(7)).toEqual([3, 3])
    expect(env.tem.flush).toHaveBeenCalledTimes(1)

    const issueDate = new Date('2026-12-09T00:00:00Z')
    for (const row of [i1, i2, i3]) {
      expect(row).toMatchObject({
        series: 'invoice',
        status: 'posted',
        paidTotal: '0',
        outstanding: row.totalGross,
        issueDate,
        postedAt: NOW,
        updatedAt: NOW,
        sellerSnapshot: buildSellerSnapshot(settings),
      })
    }
    expect(i1.metadata).toEqual({ source: 'bill_run', draft_number: 'DRAFT-inv-1' })
    expect(i2.metadata).toEqual({ draft_number: 'DRAFT-inv-2' })
    // Due date: account terms (30 days), else the settings default (21 days).
    expect(i1.dueDate).toEqual(new Date('2026-12-30T00:00:00Z'))
    expect(i2.dueDate).toEqual(new Date('2027-01-08T00:00:00Z'))
    expect(i1.buyerSnapshot).toEqual(buildBuyerSnapshot(accB as never))
    expect(i3.buyerSnapshot).toEqual(buildBuyerSnapshot(accA as never))
  })

  it('takes the account locks once, sorted and deduplicated, before the number claim', async () => {
    const i1 = invoice('inv-1', 'acc-b')
    const i2 = invoice('inv-2', 'acc-a')
    const i3 = invoice('inv-3', 'acc-b')
    const env = createEnv({ invoices: [i1, i2, i3], accounts: [account('acc-a'), account('acc-b')] })
    await postDraftsInBulk(env.em as never, scope, drafts(i1, i2, i3), settings)
    const sqls = (env.tem.execute.mock.calls as Array<[string, unknown[]]>)
    expect(sqls[0][0]).toContain('pg_advisory_xact_lock')
    expect(sqls[0][1]).toEqual([
      `{${accountLockKey({ tenantId: TENANT, billAccountId: 'acc-a' })},${accountLockKey({ tenantId: TENANT, billAccountId: 'acc-b' })}}`,
    ])
    expect(sqls[1][0]).toContain('billing_document_sequences')
  })

  it('with no account terms and no settings default, the due date is 14 days after issue', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const env = createEnv({ invoices: [i1], accounts: [account('acc-a')] })
    await postDraftsInBulk(env.em as never, scope, drafts(i1), { ...(settings as object), defaultPaymentTermsDays: null } as never)
    expect(i1.dueDate).toEqual(new Date('2026-12-23T00:00:00Z'))
  })

  it('reports a draft posted or deleted meanwhile as not_draft and numbers only the rest', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const i2 = invoice('inv-2', 'acc-a', { status: 'posted', number: 'INV/2026/12/0001' })
    const i3 = invoice('inv-3', 'acc-a')
    const env = createEnv({ invoices: [i1, i2, i3], accounts: [account('acc-a')], seq: 7 })

    const result = await postDraftsInBulk(env.em as never, scope, [
      { id: 'inv-1', number: 'DRAFT-inv-1' },
      { id: 'inv-2', number: 'DRAFT-inv-2' },
      { id: 'inv-3', number: 'DRAFT-inv-3' },
    ], settings)

    expect(result).toEqual({
      posted: 2,
      failed: [{ invoiceId: 'inv-2', number: 'DRAFT-inv-2', error: 'Only draft invoices can be posted', code: 'billing.invoice.not_draft' }],
    })
    expect([i1.number, i3.number]).toEqual(['INV/2026/12/0007', 'INV/2026/12/0008'])
    expect(i2.number).toBe('INV/2026/12/0001')
  })

  it('reports a draft whose account is gone as account_missing; failures come back in draft order', async () => {
    const i1 = invoice('inv-1', 'acc-gone')
    const i2 = invoice('inv-2', 'acc-a')
    const env = createEnv({ invoices: [i1, i2], accounts: [account('acc-a')] })

    // inv-3 is not a draft any more (found missing first), inv-1 has no account (found second).
    const result = await postDraftsInBulk(env.em as never, scope, [
      { id: 'inv-1', number: 'DRAFT-inv-1' },
      { id: 'inv-2', number: 'DRAFT-inv-2' },
      { id: 'inv-3', number: 'DRAFT-inv-3' },
    ], settings)

    expect(result).toEqual({
      posted: 1,
      failed: [
        { invoiceId: 'inv-1', number: 'DRAFT-inv-1', error: 'Billing account not found', code: 'billing.invoice.account_missing' },
        { invoiceId: 'inv-3', number: 'DRAFT-inv-3', error: 'Only draft invoices can be posted', code: 'billing.invoice.not_draft' },
      ],
    })
    expect(i1.status).toBe('draft')
    expect(i2.status).toBe('posted')
  })

  it('posts nothing, locks nothing and fires nothing when no draft is postable', async () => {
    const env = createEnv({ invoices: [invoice('inv-1', 'acc-gone')], accounts: [] })
    const result = await postDraftsInBulk(env.em as never, scope, [
      { id: 'inv-1', number: 'DRAFT-inv-1' },
      { id: 'inv-2', number: 'DRAFT-inv-2' },
    ], settings)
    expect(result?.posted).toBe(0)
    expect(result?.failed.map((f) => f.code)).toEqual(['billing.invoice.account_missing', 'billing.invoice.not_draft'])
    expect(env.tem.execute).not.toHaveBeenCalled()
    expect(env.tem.flush).not.toHaveBeenCalled()
    expect(queueMock).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('reads no accounts when no draft was found', async () => {
    const env = createEnv({ invoices: [], accounts: [account('acc-a')] })
    const result = await postDraftsInBulk(env.em as never, scope, [{ id: 'inv-1', number: 'DRAFT-inv-1' }], settings)
    expect(result?.failed.map((f) => f.code)).toEqual(['billing.invoice.not_draft'])
    expect(env.tem.find).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the number claim fails', { seq: null }],
    ['the flush fails', { flushError: new Error('unique violation') }],
    ['the commit fails', { commitError: new Error('connection reset') }],
  ])('returns null (the caller falls back to one by one) when %s, with no side effects', async (_label, failure) => {
    const i1 = invoice('inv-1', 'acc-a')
    const env = createEnv({ invoices: [i1], accounts: [account('acc-a')], ...failure })
    await expect(postDraftsInBulk(env.em as never, scope, drafts(i1), settings)).resolves.toBeNull()
    expect(queueMock).not.toHaveBeenCalled()
    expect(env.em.find).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('after the commit: queues every PDF freeze in one call, then fires posted + line_posted per invoice', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const i2 = invoice('inv-2', 'acc-a')
    const lines = [
      { id: 'l-1a', invoiceId: 'inv-1', billingItemId: 'item-1', billingType: 'recurring', description: 'A', unitPriceNet: '50', quantity: '1', netAmount: '50' },
      { id: 'l-1b', invoiceId: 'inv-1', billingItemId: null, billingType: 'one_time', description: 'B', unitPriceNet: '50', quantity: '1', netAmount: '50' },
      { id: 'l-2a', invoiceId: 'inv-2', billingItemId: 'item-2', billingType: 'usage', description: 'C', unitPriceNet: '1', quantity: '100', netAmount: '100' },
    ]
    const env = createEnv({ invoices: [i1, i2], accounts: [account('acc-a')], lines, seq: 5 })
    queueMock.mockImplementation(async (jobs) => {
      env.log.push('queue')
      return jobs.length
    })

    await postDraftsInBulk(env.em as never, scope, drafts(i1, i2), settings)

    expect(queueMock).toHaveBeenCalledTimes(1)
    expect(queueMock).toHaveBeenCalledWith([
      { tenantId: TENANT, organizationId: ORG, invoiceId: 'inv-1' },
      { tenantId: TENANT, organizationId: ORG, invoiceId: 'inv-2' },
    ])
    expect(env.log).toEqual(['tx-start', 'flush', 'tx-commit', 'queue'])
    // One line read for the whole batch.
    expect(env.em.find).toHaveBeenCalledTimes(1)
    expect(env.em.find.mock.calls[0][1]).toEqual({ invoiceId: { $in: ['inv-1', 'inv-2'] }, tenantId: TENANT, organizationId: ORG, deletedAt: null })

    expect(emitMock.mock.calls.map(([id, payload]) => `${id}:${(payload as Row).invoiceLineId ?? (payload as Row).invoiceId}`)).toEqual([
      'billing.invoice.posted:inv-1',
      'billing.invoice.line_posted:l-1a',
      'billing.invoice.line_posted:l-1b',
      'billing.invoice.posted:inv-2',
      'billing.invoice.line_posted:l-2a',
    ])
    expect(emitMock.mock.calls[0][1]).toEqual({
      correctsInvoiceId: null,
      invoiceId: 'inv-1',
      invoiceNumber: 'INV/2026/12/0005',
      documentType: 'invoice',
      tenantId: TENANT,
      organizationId: ORG,
      grandTotalNet: '100.0000',
      grandTotalGross: '123.0000',
      currencyCode: 'EUR',
      billRunId: 'run-1',
      billAccountId: 'acc-a',
      billDate: '2026-12-01',
      billPeriodStart: '2026-12-01',
      billPeriodEnd: '2026-12-31',
      issueDate: '2026-12-09',
      dueDate: '2026-12-30',
      lineCount: 2,
    })
    expect(emitMock.mock.calls[2][1]).toEqual({
      invoiceId: 'inv-1',
      invoiceLineId: 'l-1b',
      billingItemId: null,
      billingType: 'one_time',
      description: 'B',
      unitPriceNet: '50',
      quantity: '1',
      totalNetAmount: '50',
      tenantId: TENANT,
      organizationId: ORG,
    })
  })

  it('an invoice without lines still fires posted with lineCount 0', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const env = createEnv({ invoices: [i1], accounts: [account('acc-a')] })
    await postDraftsInBulk(env.em as never, scope, drafts(i1), settings)
    expect(emitMock.mock.calls.map(([id]) => id)).toEqual(['billing.invoice.posted'])
    expect(emitMock.mock.calls[0][1]).toMatchObject({ lineCount: 0 })
  })

  it('checks the credit crossing once per account with the outstanding of its invoices in posting order', async () => {
    const accA = account('acc-a')
    const accB = account('acc-b')
    const i1 = invoice('inv-1', 'acc-a', { totalGross: '100.0000' })
    const i2 = invoice('inv-2', 'acc-b', { totalGross: '20.0000' })
    const i3 = invoice('inv-3', 'acc-a', { totalGross: '50.0000' })
    const env = createEnv({ invoices: [i1, i2, i3], accounts: [accA, accB] })
    creditMock.mockImplementation(async (_em, acc) =>
      (acc as unknown as Row).id === 'acc-a'
        ? [{ id: 'billing.credit.over_limit', payload: { billAccountId: 'acc-a' } }]
        : [],
    )

    await postDraftsInBulk(env.em as never, scope, drafts(i1, i2, i3), settings)

    expect(creditMock).toHaveBeenCalledTimes(2)
    expect(creditMock).toHaveBeenCalledWith(env.em, accA, ['100.0000', '50.0000'])
    expect(creditMock).toHaveBeenCalledWith(env.em, accB, ['20.0000'])
    const creditEmits = emitMock.mock.calls.filter(([id]) => id === 'billing.credit.over_limit')
    expect(creditEmits).toEqual([['billing.credit.over_limit', { billAccountId: 'acc-a' }, { persistent: true }]])
    // After every posted event.
    const lastPosted = Math.max(
      ...emitMock.mock.calls.map(([id], i) => (id === 'billing.invoice.posted' ? emitMock.mock.invocationCallOrder[i] : 0)),
    )
    const creditOrder = emitMock.mock.invocationCallOrder[emitMock.mock.calls.findIndex(([id]) => id === 'billing.credit.over_limit')]
    expect(creditOrder).toBeGreaterThan(lastPosted)
  })

  it('never throws after the commit: a failed event, line read or credit check is logged and the rest still runs', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const i2 = invoice('inv-2', 'acc-b')
    const lines = [{ id: 'l-2a', invoiceId: 'inv-2', billingItemId: null, billingType: 'one_time', description: 'C', unitPriceNet: '1', quantity: '1', netAmount: '1' }]
    const env = createEnv({ invoices: [i1, i2], accounts: [account('acc-a'), account('acc-b')], lines })
    // The batch line read fails once; each invoice then reads its own lines.
    const batchFind = env.em.find.getMockImplementation() as (entity: unknown, where: Row) => Promise<unknown>
    env.em.find.mockImplementationOnce(async () => {
      throw new Error('read failed')
    })
    env.em.find.mockImplementation(async (entity: unknown, where: Row) =>
      batchFind(entity, { ...where, invoiceId: { $in: [where.invoiceId as string] } }),
    )
    emitMock.mockImplementation(async (id: unknown, payload: unknown) => {
      if (id === 'billing.invoice.posted' && (payload as Row).invoiceId === 'inv-1') throw new Error('bus down')
    })
    creditMock.mockImplementation(async (_em, acc) => {
      if ((acc as unknown as Row).id === 'acc-a') throw new Error('credit check failed')
      return [{ id: 'billing.credit.over_limit', payload: { billAccountId: 'acc-b' } }]
    })
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)

    const result = await postDraftsInBulk(env.em as never, scope, drafts(i1, i2), settings)

    expect(result).toEqual({ posted: 2, failed: [] })
    const emitted = emitMock.mock.calls.map(([id, payload]) => `${id}:${(payload as Row).invoiceLineId ?? (payload as Row).invoiceId ?? (payload as Row).billAccountId}`)
    expect(emitted).toEqual([
      'billing.invoice.posted:inv-1',
      'billing.invoice.posted:inv-2',
      'billing.invoice.line_posted:l-2a',
      'billing.credit.over_limit:acc-b',
    ])
    error.mockRestore()
  })

  it('does not check the credit crossing for an account whose drafts all failed', async () => {
    const i1 = invoice('inv-1', 'acc-a')
    const env = createEnv({ invoices: [i1], accounts: [account('acc-a')] })
    await postDraftsInBulk(env.em as never, scope, [...drafts(i1), { id: 'inv-9', number: 'DRAFT-inv-9' }], settings)
    expect(creditMock).toHaveBeenCalledTimes(1)
    expect(creditMock.mock.calls[0][2]).toEqual(['123.0000'])
  })
})

describe('singlePostIsIntercepted', () => {
  const entry = (targetCommand: string) =>
    ({ moduleId: 'm', interceptor: { id: `i-${targetCommand}`, targetCommand } }) as never

  afterEach(() => interceptorsMock.mockReset().mockImplementation(() => []))

  it('names the single post command', () => {
    expect(POST_INVOICE_COMMAND_ID).toBe('billing.invoices.post')
  })

  it('is false with no interceptors', () => {
    interceptorsMock.mockReturnValue([])
    expect(singlePostIsIntercepted()).toBe(false)
  })

  it.each(['billing.invoices.post', 'billing.*', 'billing.invoices.*', '*'])('is true for an interceptor on %s', (target) => {
    interceptorsMock.mockReturnValue([entry('sales.orders.create'), entry(target)])
    expect(singlePostIsIntercepted()).toBe(true)
  })

  it.each(['billing.invoices.post_drafts', 'billing.runs.post_drafts', 'billing.invoices', 'sales.*', 'billing.invoices.send'])(
    'is false for an interceptor on %s',
    (target) => {
      interceptorsMock.mockReturnValue([entry(target)])
      expect(singlePostIsIntercepted()).toBe(false)
    },
  )
})
