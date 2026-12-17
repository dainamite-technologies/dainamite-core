jest.mock('../../lib/accountLock', () => ({
  withAccountLock: jest.fn(async (em: unknown, _s: unknown, fn: (tem: unknown) => Promise<unknown>) => fn(em)),
}))
jest.mock('../../lib/allocation', () => {
  const actual = jest.requireActual('../../lib/allocation')
  return { ...actual, applyAccountCredit: jest.fn(async () => actual.emptyEffects()) }
})
jest.mock('../../lib/topupCapture', () => ({ captureTopup: jest.fn(async () => ({ status: 'captured' })) }))
jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { BillingAccount, BillingPayment, BillingSettings } from '../../data/entities'
import { recordWalletPaymentCommand } from '../../commands/walletPayments'
import { captureTopup } from '../../lib/topupCapture'
import { emitBillingEvent } from '../../events'
import { withAccountLock } from '../../lib/accountLock'
import { invalidateBillingListCache } from '../../lib/crudListCache'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACC = '44444444-4444-4444-8444-444444444444'
const base = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

function env(opts: { account?: Row | null; existing?: Row | null; unallocated?: string; settings?: Row; flushError?: Error } = {}) {
  const created: Array<{ entity: unknown; row: Row }> = []
  const executed: Array<{ sql: string; params: unknown[] }> = []
  const em = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === BillingAccount) return opts.account === undefined ? prepaidAccount() : opts.account
      if (entity === BillingPayment) return opts.existing ?? null
      if (entity === BillingSettings) return { topupTaxRate: '0', prepaidTaxPoint: 'topup', allowFutureProcessingDates: false, ...(opts.settings ?? {}) }
      return null
    }),
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params })
      if (sql.includes('SELECT unallocated_amount FROM billing_payments')) return [{ unallocated_amount: opts.unallocated ?? '59900.0000' }]
      return []
    }),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: `new-${created.length + 1}`, ...data }
      created.push({ entity, row })
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => {
      if (opts.flushError) throw opts.flushError
    }),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const ctx = { container: { resolve: jest.fn(() => em) }, auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } }
  return { em, ctx, created, executed }
}

function prepaidAccount(overrides: Row = {}): Row {
  return { id: ACC, ...base, currencyCode: 'COP', billingMode: 'prepaid', ...overrides }
}

const input = (overrides: Row = {}) => ({
  ...base,
  accountId: ACC,
  amount: 59900,
  currencyCode: 'cop',
  receivedAt: '2026-12-05',
  method: 'Cash',
  externalReference: 'DEMO-CASH-001',
  ...overrides,
})

const NOW = new Date('2026-12-10T12:00:00Z')

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] })
})
afterEach(() => jest.useRealTimers())

describe('billing.wallet_payments.record', () => {
  it('records the payment and credits the whole amount to the wallet under the account lock', async () => {
    const e = env()
    const result = await recordWalletPaymentCommand.execute(input(), e.ctx as never)

    expect(withAccountLock).toHaveBeenCalledWith(e.em, { tenantId: TENANT, billAccountId: ACC }, expect.any(Function))
    const payment = e.created.find((c) => c.entity === BillingPayment)!.row
    expect(payment).toMatchObject({
      method: 'cash',
      reference: 'DEMO-CASH-001',
      sourceRef: 'ref:cash:DEMO-CASH-001',
      billAccountId: ACC,
      amount: '59900.0000',
      currencyCode: 'COP',
    })
    expect(captureTopup).toHaveBeenCalledWith(
      e.em,
      expect.objectContaining({ taxRate: 0, gatewayTransactionId: 'DEMO-CASH-001' }),
      e.ctx.container,
    )
    expect(result).toEqual({
      paymentId: 'new-1',
      status: 'converted_to_topup',
      topupId: 'new-2',
      allocatedAmount: '0.0000',
      creditedAmount: '59900.0000',
      replayed: false,
    })
    expect(emitBillingEvent).toHaveBeenCalledWith('billing.payment.created', expect.objectContaining({ paymentId: 'new-1' }))
    expect(emitBillingEvent).toHaveBeenCalledWith('billing.payment.converted_to_topup', expect.objectContaining({ topupId: 'new-2' }))
  })

  it('clears the cached account list pages after the commit, not on a replay (spec 2026-12-15 B1)', async () => {
    const e = env()
    await recordWalletPaymentCommand.execute(input(), e.ctx as never)
    expect(invalidateBillingListCache).toHaveBeenCalledWith(
      e.ctx.container,
      'billing.account',
      [{ id: ACC, tenantId: TENANT, organizationId: ORG }],
      'wallet_payments.record',
    )
    expect((withAccountLock as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (invalidateBillingListCache as jest.Mock).mock.invocationCallOrder[0],
    )
  })

  it('settles open invoices first and tops up nothing when they take the whole amount', async () => {
    const e = env({ unallocated: '0.0000' })
    const result = await recordWalletPaymentCommand.execute(input(), e.ctx as never)
    expect(captureTopup).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'allocated', topupId: null, allocatedAmount: '59900.0000', creditedAmount: '0.0000' })
  })

  it('returns the original payment for the same reference and data, and writes nothing', async () => {
    const existing = {
      id: 'pay-1',
      ...base,
      amount: '59900.0000',
      unallocatedAmount: '0.0000',
      currencyCode: 'COP',
      receivedAt: new Date('2026-12-05T00:00:00Z'),
      billAccountId: ACC,
      status: 'converted_to_topup',
      topupId: 'top-1',
      metadata: { allocated_amount: '0.0000' },
    }
    const e = env({ existing })
    const result = await recordWalletPaymentCommand.execute(input(), e.ctx as never)
    expect(e.created).toHaveLength(0)
    expect(captureTopup).not.toHaveBeenCalled()
    expect(emitBillingEvent).not.toHaveBeenCalled()
    expect(invalidateBillingListCache).not.toHaveBeenCalled()
    expect(result).toEqual({
      paymentId: 'pay-1',
      status: 'converted_to_topup',
      topupId: 'top-1',
      allocatedAmount: '0.0000',
      creditedAmount: '59900.0000',
      replayed: true,
    })
  })

  it('refuses the same reference with a different amount', async () => {
    const existing = {
      id: 'pay-1',
      amount: '50000.0000',
      currencyCode: 'COP',
      receivedAt: new Date('2026-12-05T00:00:00Z'),
      billAccountId: ACC,
    }
    const e = env({ existing })
    await expect(recordWalletPaymentCommand.execute(input(), e.ctx as never)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'billing.payment.reference_conflict' }),
    })
  })

  it('answers 409 when the unique index catches a concurrent entry on another account', async () => {
    const e = env({ flushError: new UniqueConstraintViolationException(new Error('duplicate key')) })
    await expect(recordWalletPaymentCommand.execute(input(), e.ctx as never)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'billing.payment.reference_conflict' }),
    })
  })

  it('refuses postpaid accounts and another currency', async () => {
    await expect(
      recordWalletPaymentCommand.execute(input(), env({ account: prepaidAccount({ billingMode: 'postpaid' }) }).ctx as never),
    ).rejects.toMatchObject({ status: 409, body: expect.objectContaining({ code: 'billing.payment.not_prepaid' }) })
    await expect(recordWalletPaymentCommand.execute(input({ currencyCode: 'USD' }), env().ctx as never)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'billing.payment.currency_mismatch' }),
    })
  })

  it('refuses a payment dated after today unless future processing dates are allowed', async () => {
    await expect(recordWalletPaymentCommand.execute(input({ receivedAt: '2027-01-06' }), env().ctx as never)).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: 'billing.processing_date.future_not_allowed' }),
    })
    const allowed = env({ settings: { allowFutureProcessingDates: true } })
    await expect(recordWalletPaymentCommand.execute(input({ receivedAt: '2027-01-06' }), allowed.ctx as never)).resolves.toMatchObject({
      replayed: false,
    })
  })

  it('requires the method', async () => {
    await expect(recordWalletPaymentCommand.execute(input({ method: undefined }), env().ctx as never)).rejects.toThrow()
  })

  it.each([undefined, '', '  '])('records a payment without a reference (%p): no idempotency key, never a replay', async (externalReference) => {
    const e = env({ existing: { id: 'old', amount: '59900.0000', currencyCode: 'COP', receivedAt: '2026-12-05', billAccountId: ACC } })
    const result = await recordWalletPaymentCommand.execute(input({ externalReference }), e.ctx as never)
    const payment = e.created.find((c) => c.entity === BillingPayment)!.row
    expect(payment.reference).toBeNull()
    expect(String(payment.sourceRef)).toMatch(/^manual:/)
    expect(captureTopup).toHaveBeenCalledWith(e.em, expect.objectContaining({ gatewayTransactionId: null }), e.ctx.container)
    expect(result).toMatchObject({ paymentId: 'new-1', replayed: false })
    // No lookup of a referenced payment: an earlier one is never returned.
    expect(e.em.findOne.mock.calls.some(([entity]) => entity === BillingPayment)).toBe(false)
  })
})
