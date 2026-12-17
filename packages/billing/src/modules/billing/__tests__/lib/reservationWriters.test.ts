/**
 * Funded prepaid wallet writers (spec 2026-12-10, UC-B2, addendum A2):
 * every debit clamps the open reservation in its balance statement, every
 * credit refreshes it under the account lock, the close settles it. In
 * `off` mode none of this runs: same statements, no lock, no reservation write.
 */
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { adjustTransactionCommand } from '../../commands/transactions'
import { applyBalanceMovement, BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL } from '../../lib/balanceLedger'
import { consumePrepaidUsage } from '../../lib/prepaidConsume'
import { processPrepaidAccount } from '../../lib/prepaidPeriodClose'
import { captureTopup } from '../../lib/topupCapture'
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
    currencyCode: 'EUR',
    billingMode: 'prepaid',
    billCycle: 'monthly',
    nextBillDate: new Date('2026-06-01'),
    lastBillDate: new Date('2026-04-30'),
    creditLimit: '0',
    updatedAt: new Date('2026-05-01'),
    ...overrides,
  }
}

function serviceItem(): Row {
  return {
    id: 'item-net',
    type: 'recurring',
    billStartDate: new Date('2026-01-01'),
    billEndDate: null,
    billedToDate: new Date('2026-04-30'),
    chargeTiming: 'in_arrears',
    prorate: true,
    taxRate: '19',
    priceBasis: 'net',
    isActive: true,
    deletedAt: null,
    rateJson: { unit_price: 100 },
    description: 'Internet 100',
  }
}

function usageItem(): Row {
  return {
    id: 'item-gb',
    type: 'usage',
    uomCode: 'GB',
    isActive: true,
    deletedAt: null,
    rateJson: { unit_price: 1 },
    description: 'Extra data',
  }
}

function openRow(overrides: Row = {}): Row {
  return {
    id: 'res-1',
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId: ACCT,
    periodStart: '2026-05-01',
    periodEnd: '2026-05-31',
    requirement: '100.0000',
    reserved: '100.0000',
    status: 'open',
    settledAmount: '0',
    releasedAmount: '0',
    increases: [],
    ...overrides,
  }
}

function makeEm(mode: 'off' | 'reserve', opts: { balance?: string; reservations?: Row[]; topup?: Row } = {}): MockEm {
  return createPrepaidMockEm({
    account: account(),
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance ?? '150.0000' },
    items: [serviceItem()],
    usageItem: usageItem(),
    reservations: opts.reservations,
    topup: opts.topup,
    configs: { 'prepaid.funding_mode': mode },
  })
}

function sqlOf(em: MockEm): string[] {
  return em.execute.mock.calls.map((call) => String(call[0]))
}

const touchesReservations = (em: MockEm) => sqlOf(em).some((sql) => sql.includes('billing_account_reservations'))
const takesAccountLock = (em: MockEm) => sqlOf(em).some((sql) => sql.includes('pg_advisory_xact_lock'))

describe('applyBalanceMovement: A2 clamp in the same statement', () => {
  const base = {
    organizationId: ORG,
    tenantId: TENANT,
    billAccountId: ACCT,
    currencyCode: 'EUR',
    type: 'usage' as const,
    description: 'x',
  }

  it('without the flag the balance statement is the plain one', async () => {
    const em = makeEm('off', { reservations: [openRow()] })
    await applyBalanceMovement(em as never, { ...base, amount: '-80.0000' })
    const update = sqlOf(em).find((sql) => sql.includes('UPDATE billing_account_balances'))!
    expect(update).not.toContain('billing_account_reservations')
    expect(em.reservations[0].reserved).toBe('100.0000')
  })

  it('a debit with the flag clamps reserved to the new balance in one statement', async () => {
    const em = makeEm('reserve', { reservations: [openRow()] })
    const moved = await applyBalanceMovement(em as never, { ...base, amount: '-80.0000', clampReservation: true })
    expect(moved.balanceAfter).toBe('70.0000')
    const calls = em.execute.mock.calls.filter((call) => String(call[0]).includes('UPDATE billing_account_balances'))
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe(BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL)
    const params = calls[0][1] as unknown[]
    expect(params[0]).toBe('-80.0000')
    expect(params.slice(3, 5)).toEqual([TENANT, ACCT])
    expect(params.slice(6)).toEqual([TENANT, ACCT])
    expect(em.reservations[0].reserved).toBe('70.0000')
  })

  it('a debit below zero clamps reserved to 0, never negative', async () => {
    const em = makeEm('reserve', { balance: '50.0000', reservations: [openRow({ reserved: '50.0000' })] })
    await applyBalanceMovement(em as never, { ...base, amount: '-80.0000', clampReservation: true })
    expect(em.reservations[0].reserved).toBe('0.0000')
  })

  it('the clamp SQL only lowers reserved, only on the open row, never below 0', () => {
    expect(BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL).toContain('GREATEST(LEAST(r.reserved, moved.balance), 0)')
    expect(BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL).toContain("r.status = 'open'")
    expect(BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL).toContain('r.reserved > GREATEST(moved.balance, 0)')
  })

  it('a credit with the flag uses the plain statement (credits refresh instead)', async () => {
    const em = makeEm('reserve', { reservations: [openRow()] })
    await applyBalanceMovement(em as never, { ...base, type: 'topup', amount: '10.0000', clampReservation: true })
    expect(touchesReservations(em)).toBe(false)
  })
})

describe('usage consumption', () => {
  const usage = {
    organizationId: ORG,
    tenantId: TENANT,
    billAccountId: ACCT,
    uomCode: 'GB',
    quantity: 120,
    periodStart: new Date('2026-05-10'),
    periodEnd: new Date('2026-05-10'),
  }

  it('reserve: the debit clamps the reservation, takes no account lock, and is never rejected', async () => {
    const em = makeEm('reserve', { reservations: [openRow()] })
    const { result } = await consumePrepaidUsage(em as never, account() as never, usage)
    expect(result.balance).toBe('30.0000')
    expect(em.reservations[0].reserved).toBe('30.0000')
    expect(takesAccountLock(em)).toBe(false)

    // Past zero: still recorded, reserved stays at 0.
    const second = await consumePrepaidUsage(em as never, account() as never, { ...usage, quantity: 100 })
    expect(second.result.balance).toBe('-70.0000')
    expect(em.usages).toHaveLength(2)
    expect(em.reservations[0].reserved).toBe('0.0000')
  })

  it('off: the plain statement, the reservation table is never touched', async () => {
    const em = makeEm('off', { reservations: [openRow()] })
    const { result } = await consumePrepaidUsage(em as never, account() as never, usage)
    expect(result.balance).toBe('30.0000')
    expect(touchesReservations(em)).toBe(false)
    expect(em.reservations[0].reserved).toBe('100.0000')
  })
})

describe('manual adjustment', () => {
  function ctx(em: MockEm) {
    return {
      auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
      container: {
        resolve: jest.fn((name: string) => {
          if (name === 'em') return em
          if (name === 'dataEngine') return { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => undefined) }
          return null
        }),
      },
    }
  }
  const adjust = (amount: number) => ({ tenantId: TENANT, organizationId: ORG, billAccountId: ACCT, amount, description: 'Manual' })

  it('reserve: a debit runs under the account lock and clamps the reservation', async () => {
    const em = makeEm('reserve', { reservations: [openRow()] })
    const result = await adjustTransactionCommand.execute(adjust(-90) as never, ctx(em) as never)
    expect(result.balance).toBe('60.0000')
    expect(takesAccountLock(em)).toBe(true)
    expect(em.reservations[0].reserved).toBe('60.0000')
  })

  it('reserve: a credit refreshes the reservation under the lock', async () => {
    const em = makeEm('reserve', { balance: '60.0000', reservations: [openRow({ reserved: '60.0000' })] })
    await adjustTransactionCommand.execute(adjust(50) as never, ctx(em) as never)
    expect(takesAccountLock(em)).toBe(true)
    expect(em.reservations[0].reserved).toBe('100.0000')
  })

  it('off: no lock, no reservation statement, the reservation untouched', async () => {
    const em = makeEm('off', { reservations: [openRow()] })
    await adjustTransactionCommand.execute(adjust(-90) as never, ctx(em) as never)
    await adjustTransactionCommand.execute(adjust(40) as never, ctx(em) as never)
    expect(takesAccountLock(em)).toBe(false)
    expect(touchesReservations(em)).toBe(false)
    expect(em.reservations[0]).toMatchObject({ reserved: '100.0000', requirement: '100.0000' })
  })
})

describe('top-up capture (wallet payment, gateway capture, convert-to-top-up)', () => {
  const topup = () => ({
    id: 'topup-1',
    status: 'pending',
    amount: '50.0000',
    paymentId: 'pay-1',
    providerKey: 'cash',
    billAccountId: ACCT,
    tenantId: TENANT,
    organizationId: ORG,
  })
  const captureAccount = { id: ACCT, organizationId: ORG, tenantId: TENANT, currencyCode: 'EUR' }

  it('reserve: credits under the account lock, then refreshes the reservation', async () => {
    const row = openRow({ reserved: '60.0000' })
    const em = makeEm('reserve', { balance: '60.0000', reservations: [row], topup: topup() })
    const result = await captureTopup(em as never, { topup: topup() as never, account: captureAccount, taxRate: 0 })
    expect(result.status).toBe('captured')
    expect(result.balanceAfter).toBe('110.0000')
    expect(takesAccountLock(em)).toBe(true)
    expect(row.reserved).toBe('100.0000')
  })

  it('reserve: the first credit opens the reservation', async () => {
    const em = makeEm('reserve', { balance: '0.0000', topup: topup() })
    await captureTopup(em as never, { topup: topup() as never, account: captureAccount, taxRate: 0, fundingMode: 'reserve' })
    expect(em.reservations).toEqual([expect.objectContaining({ status: 'open', requirement: '100.0000', reserved: '50.0000' })])
  })

  it('off: no lock and no reservation, as before', async () => {
    const em = makeEm('off', { balance: '60.0000', topup: topup() })
    const result = await captureTopup(em as never, { topup: topup() as never, account: captureAccount, taxRate: 0 })
    expect(result.balanceAfter).toBe('110.0000')
    expect(takesAccountLock(em)).toBe(false)
    expect(touchesReservations(em)).toBe(false)
    expect(em.reservations).toHaveLength(0)
  })

  it('an explicit fundingMode skips the settings read', async () => {
    const em = makeEm('reserve', { balance: '60.0000', topup: topup() })
    await captureTopup(em as never, { topup: topup() as never, account: captureAccount, taxRate: 0, fundingMode: 'off' })
    expect(takesAccountLock(em)).toBe(false)
    expect(em.reservations).toHaveLength(0)
  })
})

describe('period close (Phase 3: settle and release)', () => {
  const run = (em: MockEm, acc: Row, mode: 'real' | 'dry' = 'real') =>
    processPrepaidAccount(em as never, acc as never, { id: 'run-1' } as never, {
      asOfDate: new Date('2026-06-01'),
      mode,
      triggeredBy: 'manual',
    })

  it('reserve: takes the account lock, settles the charge from the reservation and closes the row', async () => {
    const row = openRow()
    const em = makeEm('reserve', { balance: '150.0000', reservations: [row] })
    const result = await run(em, account())
    expect(result.status).toBe('success')
    expect(takesAccountLock(em)).toBe(true)
    expect(row).toMatchObject({
      status: 'settled',
      reserved: '100.0000',
      settledAmount: '100.0000',
      releasedAmount: '0.0000',
      settledOn: '2026-06-01',
    })
    // The close debit went through the clamp statement.
    expect(sqlOf(em).filter((sql) => sql === BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL)).toHaveLength(1)
  })

  it('reserve: money reserved above the charge (a downgrade) is released at the close', async () => {
    const row = openRow({ requirement: '130.0000', reserved: '130.0000' })
    const em = makeEm('reserve', { balance: '150.0000', reservations: [row] })
    await run(em, account())
    expect(row).toMatchObject({ status: 'settled', settledAmount: '100.0000', releasedAmount: '30.0000' })
  })

  it('reserve: a short reservation settles what it held; the charge still goes through', async () => {
    const row = openRow({ reserved: '60.0000' })
    const em = makeEm('reserve', { balance: '60.0000', reservations: [row] })
    await run(em, account())
    expect(row).toMatchObject({ status: 'settled', settledAmount: '60.0000', releasedAmount: '0.0000' })
    expect(em.balances.get(`${TENANT}:${ACCT}`)?.balance).toBe('-40.0000')
  })

  it('reserve: a dry run settles nothing and takes no lock', async () => {
    const row = openRow()
    const em = makeEm('reserve', { reservations: [row] })
    await run(em, account(), 'dry')
    expect(row.status).toBe('open')
    expect(takesAccountLock(em)).toBe(false)
  })

  it('off: no lock, the plain debit, and no reservation is touched', async () => {
    const row = openRow()
    const em = makeEm('off', { reservations: [row] })
    await run(em, account())
    expect(takesAccountLock(em)).toBe(false)
    expect(touchesReservations(em)).toBe(false)
    expect(sqlOf(em).some((sql) => sql.includes('FOR UPDATE'))).toBe(false)
    expect(row.status).toBe('open')
  })
})
