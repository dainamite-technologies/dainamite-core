/**
 * Wallet payments and the funding state (spec 2026-12-10, UC-B3, rules 14,
 * 16, 17): in `reserve` mode the command decides under the account lock,
 * refuses a date before the latest decision before writing anything, and
 * emits the funding events only after the commit. `off` mode never decides.
 */
const mockOrder: string[] = []

jest.mock('../../lib/accountLock', () => ({
  withAccountLock: jest.fn(async (em: unknown, _s: unknown, fn: (tem: unknown) => Promise<unknown>) => {
    const out = await fn(em)
    mockOrder.push('commit')
    return out
  }),
}))
jest.mock('../../lib/allocation', () => {
  const actual = jest.requireActual('../../lib/allocation')
  return { ...actual, applyAccountCredit: jest.fn(async () => actual.emptyEffects()) }
})
jest.mock('../../lib/topupCapture', () => ({ captureTopup: jest.fn(async () => ({ status: 'captured' })) }))
jest.mock('../../events', () => ({
  emitBillingEvent: jest.fn(async (id: string) => {
    mockOrder.push(`emit:${id}`)
  }),
}))
jest.mock('../../lib/fundingState', () => {
  const actual = jest.requireActual('../../lib/fundingState')
  return { ...actual, fundingBeforePayment: jest.fn(), fundingAfterPayment: jest.fn() }
})

import { BillingAccount, BillingPayment, BillingSettings } from '../../data/entities'
import { recordWalletPaymentCommand } from '../../commands/walletPayments'
import { emitBillingEvent } from '../../events'
import { FUNDING_ERROR, FUNDING_EVENTS, fundingAfterPayment, fundingBeforePayment } from '../../lib/fundingState'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACC = '44444444-4444-4444-8444-444444444444'
const base = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

function env(mode: 'off' | 'reserve') {
  const created: Array<{ entity: unknown; row: Row }> = []
  const em = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === BillingAccount) return { id: ACC, ...base, currencyCode: 'COP', billingMode: 'prepaid' }
      if (entity === BillingPayment) return null
      if (entity === BillingSettings) {
        return { topupTaxRate: '0', prepaidTaxPoint: 'topup', allowFutureProcessingDates: true, prepaidFundingMode: mode }
      }
      return null
    }),
    execute: jest.fn(async (sql: string) => {
      if (sql.includes('SELECT unallocated_amount FROM billing_payments')) return [{ unallocated_amount: '59900.0000' }]
      return []
    }),
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: `new-${created.length + 1}`, ...data }
      created.push({ entity, row })
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  const ctx = { container: { resolve: jest.fn(() => em) }, auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } }
  return { em, ctx, created }
}

const input = (overrides: Row = {}) => ({
  ...base,
  accountId: ACC,
  amount: 59900,
  currencyCode: 'COP',
  receivedAt: '2027-01-07',
  method: 'cash',
  externalReference: 'DEMO-CASH-007',
  ...overrides,
})

const restoredEvent = {
  id: FUNDING_EVENTS.restored,
  payload: { ...base, accountId: ACC, restoredOn: '2027-01-07' },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockOrder.length = 0
})

describe('billing.wallet_payments.record in reserve mode', () => {
  it('restores the account and emits funding_restored after the commit', async () => {
    const row = { state: 'grace', graceUntil: '2027-01-08', unfundedFrom: '2027-01-05' }
    ;(fundingBeforePayment as jest.Mock).mockResolvedValue({ row, events: [], outcome: 'unchanged' })
    ;(fundingAfterPayment as jest.Mock).mockImplementation(async () => {
      Object.assign(row, { state: 'funded', graceUntil: null, unfundedFrom: null })
      return { row, events: [restoredEvent], outcome: 'restored' }
    })
    const e = env('reserve')
    const result = await recordWalletPaymentCommand.execute(input(), e.ctx as never)

    expect(fundingBeforePayment).toHaveBeenCalledWith(e.em, expect.objectContaining({ id: ACC }), '2027-01-07')
    expect(fundingAfterPayment).toHaveBeenCalledWith(e.em, expect.objectContaining({ id: ACC }), row, '2027-01-07')
    expect(result.funding).toEqual({ state: 'funded', graceUntil: null, unfundedFrom: null })
    expect(emitBillingEvent).toHaveBeenCalledWith(FUNDING_EVENTS.restored, restoredEvent.payload, { persistent: true })
    expect(mockOrder.indexOf('commit')).toBeLessThan(mockOrder.indexOf(`emit:${FUNDING_EVENTS.restored}`))
  })

  it('emits the due lapse of a late payment (rule 16) after the commit', async () => {
    const row = { state: 'lapsed', graceUntil: '2027-01-05', unfundedFrom: '2027-01-05' }
    const lapsedEvent = {
      id: FUNDING_EVENTS.lapsed,
      payload: { ...base, accountId: ACC, lapsedOn: '2027-01-06', unfundedFrom: '2027-01-05', shortfall: '100.0000' },
    }
    ;(fundingBeforePayment as jest.Mock).mockResolvedValue({ row, events: [lapsedEvent], outcome: 'lapsed' })
    ;(fundingAfterPayment as jest.Mock).mockResolvedValue({ row, events: [], outcome: 'unchanged' })
    const e = env('reserve')
    const result = await recordWalletPaymentCommand.execute(input(), e.ctx as never)
    expect(result.funding).toEqual({ state: 'lapsed', graceUntil: '2027-01-05', unfundedFrom: '2027-01-05' })
    expect(mockOrder).toEqual(expect.arrayContaining(['commit', `emit:${FUNDING_EVENTS.lapsed}`]))
    expect(mockOrder.indexOf('commit')).toBeLessThan(mockOrder.indexOf(`emit:${FUNDING_EVENTS.lapsed}`))
  })

  it('rule 17: a date before the latest decision is refused and nothing is written or emitted', async () => {
    ;(fundingBeforePayment as jest.Mock).mockRejectedValue(
      new CrudHttpError(422, { error: 'before', code: FUNDING_ERROR.beforeLastDecision }),
    )
    const e = env('reserve')
    await expect(recordWalletPaymentCommand.execute(input({ receivedAt: '2027-01-04' }), e.ctx as never)).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: FUNDING_ERROR.beforeLastDecision }),
    })
    expect(e.created).toHaveLength(0)
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })
})

describe('billing.wallet_payments.record in off mode', () => {
  it('never decides funding and returns no funding field', async () => {
    const e = env('off')
    const result = await recordWalletPaymentCommand.execute(input(), e.ctx as never)
    expect(fundingBeforePayment).not.toHaveBeenCalled()
    expect(fundingAfterPayment).not.toHaveBeenCalled()
    expect(result).not.toHaveProperty('funding')
    expect((emitBillingEvent as jest.Mock).mock.calls.map(([id]) => id)).not.toContain(FUNDING_EVENTS.restored)
  })
})
