/**
 * Wallet reservation (spec 2026-12-10, UC-B2, rules 1-5 and addendum A2):
 * requirement forecast, refresh after a credit, atomic increase with
 * idempotency, release-increase, preview and the funding read.
 */
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { forecastPrepaidRequirement, processPrepaidAccount } from '../../lib/prepaidPeriodClose'
import {
  fundingModeOf,
  increaseReservation,
  previewReservation,
  readFunding,
  refreshReservation,
  releaseReservationIncrease,
} from '../../lib/reservation'
import { createPrepaidMockEm, type MockEm } from '../helpers/prepaidMockEm'

const TENANT = 'ten-1'
const ORG = 'org-1'
const ACCT = 'acct-1'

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

/** Monthly internet, 100 per month, billed in arrears: the 1 June close charges May. */
function serviceItem(overrides: Row = {}): Row {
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
    ...overrides,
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

function setup(opts: { balance?: string; reservations?: Row[]; items?: Row[]; configs?: Record<string, unknown>; account?: Row } = {}) {
  const acc = opts.account ?? account()
  const em = createPrepaidMockEm({
    account: acc,
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance ?? '150.0000' },
    items: opts.items ?? [serviceItem()],
    reservations: opts.reservations,
    configs: { 'prepaid.funding_mode': 'reserve', ...(opts.configs ?? {}) },
  })
  return { em, acc }
}

function sqlOf(em: MockEm): string[] {
  return em.execute.mock.calls.map((call) => String(call[0]))
}

async function expectHttpError(promise: Promise<unknown>, status: number, code: string): Promise<Record<string, unknown>> {
  try {
    await promise
  } catch (err) {
    expect(err).toBeInstanceOf(CrudHttpError)
    const error = err as CrudHttpError
    expect(error.status).toBe(status)
    expect((error.body as Record<string, unknown>).code).toBe(code)
    return error.body as Record<string, unknown>
  }
  throw new Error('expected an error')
}

describe('fundingModeOf (BD1)', () => {
  it('is reserve only when the setting says so; anything else is off', () => {
    expect(fundingModeOf({ prepaidFundingMode: 'reserve' })).toBe('reserve')
    expect(fundingModeOf({ prepaidFundingMode: 'off' })).toBe('off')
    expect(fundingModeOf({} as never)).toBe('off')
    expect(fundingModeOf(null)).toBe('off')
  })
})

describe('forecastPrepaidRequirement (rule 1)', () => {
  it('is exactly what the next close debits, computed with the close engine', async () => {
    const { em, acc } = setup()
    const forecast = await forecastPrepaidRequirement(em as never, acc as never)
    expect(forecast).toEqual({
      billDate: '2026-06-01',
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      requirement: '100.0000',
    })
    expect(em.persist).not.toHaveBeenCalled()

    const result = await processPrepaidAccount(em as never, acc as never, { id: 'run-1' } as never, {
      asOfDate: new Date('2026-06-01'),
      mode: 'real',
      triggeredBy: 'manual',
    })
    if (result.status === 'failed') throw new Error(result.errorMessage)
    expect(result.cycles[0].total_debit).toBe(forecast.requirement)
  })

  it('adds VAT when the tax point is consumption, and uncharged one-time items', async () => {
    const { em, acc } = setup({
      configs: { 'prepaid.tax_point': 'consumption' },
      items: [
        serviceItem(),
        {
          id: 'item-setup',
          type: 'one_time',
          billStartDate: new Date('2026-05-20'),
          billEndDate: null,
          billedToDate: null,
          taxRate: '19',
          priceBasis: 'net',
          isActive: true,
          deletedAt: null,
          rateJson: { amount: 50 },
          description: 'Installation',
        },
      ],
    })
    const forecast = await forecastPrepaidRequirement(em as never, acc as never)
    // (100 + 50) net at 19 % = 178.50 gross.
    expect(forecast.requirement).toBe('178.5000')
  })
})

describe('refreshReservation (A2, after a credit)', () => {
  it('opens the reservation with reserved = min(requirement, balance)', async () => {
    const { em, acc } = setup({ balance: '150.0000' })
    const view = await refreshReservation(em as never, acc as never)
    expect(view).toMatchObject({
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      total: '150.0000',
      requirement: '100.0000',
      reserved: '100.0000',
      available: '50.0000',
      shortfall: '0.0000',
      status: 'open',
    })
    expect(em.reservations).toHaveLength(1)
    expect(em.reservations[0]).toMatchObject({ status: 'open', reserved: '100.0000', requirement: '100.0000' })
    expect(sqlOf(em).some((sql) => sql.includes('FOR UPDATE'))).toBe(true)
  })

  it('reserves only what the wallet holds and reports the shortfall', async () => {
    const { em, acc } = setup({ balance: '60.0000' })
    const view = await refreshReservation(em as never, acc as never)
    expect(view).toMatchObject({ reserved: '60.0000', available: '0.0000', shortfall: '40.0000' })
  })

  it('a negative balance holds nothing', async () => {
    const { em, acc } = setup({ balance: '-20.0000' })
    const view = await refreshReservation(em as never, acc as never)
    expect(view).toMatchObject({ reserved: '0.0000', available: '-20.0000', shortfall: '100.0000' })
  })

  it('grows with money that arrives', async () => {
    const { em, acc } = setup({ reservations: [openRow({ reserved: '60.0000' })], balance: '110.0000' })
    const view = await refreshReservation(em as never, acc as never)
    expect(view).toMatchObject({ reserved: '100.0000', available: '10.0000', shortfall: '0.0000' })
    expect(em.reservations).toHaveLength(1)
  })

  it('is grow-only within the period: an accepted increase above the forecast stays', async () => {
    const { em, acc } = setup({ reservations: [openRow({ requirement: '130.0000', reserved: '130.0000' })], balance: '200.0000' })
    const view = await refreshReservation(em as never, acc as never)
    expect(view).toMatchObject({ requirement: '130.0000', reserved: '130.0000', available: '70.0000' })
  })

  it('releases an open row of another period and opens the current one', async () => {
    const stale = openRow({ id: 'res-old', periodStart: '2026-04-01', periodEnd: '2026-04-30', reserved: '80.0000' })
    const { em, acc } = setup({ reservations: [stale] })
    await refreshReservation(em as never, acc as never)
    expect(stale).toMatchObject({ status: 'released', releasedAmount: '80.0000' })
    const open = em.reservations.filter((row) => row.status === 'open')
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ periodEnd: '2026-05-31', reserved: '100.0000' })
  })
})

describe('increaseReservation (rule 4)', () => {
  it('grows reserved and requirement when available covers the amount', async () => {
    const row = openRow()
    const { em, acc } = setup({ reservations: [row], balance: '150.0000' })
    const result = await increaseReservation(em as never, acc as never, { amount: 30, reason: 'Upgrade to 200', idempotencyKey: 'up-1' })
    expect(result).toEqual({
      reserved: '130.0000',
      available: '20.0000',
      shortfall: '0.0000',
      requirement: '130.0000',
      total: '150.0000',
      replayed: false,
      released: false,
    })
    expect(row.increases).toEqual([
      expect.objectContaining({ key: 'up-1', amount: '30.0000', reason: 'Upgrade to 200', released: false }),
    ])
  })

  it('accepts exactly the available amount', async () => {
    const { em, acc } = setup({ reservations: [openRow()], balance: '150.0000' })
    const result = await increaseReservation(em as never, acc as never, { amount: 50, reason: 'r', idempotencyKey: 'k' })
    expect(result).toMatchObject({ reserved: '150.0000', available: '0.0000' })
  })

  it('refuses with 409 and the shortfall when available does not cover it; nothing changes', async () => {
    const row = openRow()
    const { em, acc } = setup({ reservations: [row], balance: '150.0000' })
    const body = await expectHttpError(
      increaseReservation(em as never, acc as never, { amount: 60, reason: 'r', idempotencyKey: 'too-much' }),
      409,
      'billing.reservation.insufficient_funds',
    )
    // requirement 100 + 60 - balance 150.
    expect(body).toMatchObject({ shortfall: '10.0000', reserved: '100.0000', available: '50.0000' })
    expect(row).toMatchObject({ requirement: '100.0000', reserved: '100.0000', increases: [] })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('an unfunded period refuses any increase; the shortfall includes what is already missing', async () => {
    const row = openRow({ reserved: '60.0000' })
    const { em, acc } = setup({ reservations: [row], balance: '60.0000' })
    const body = await expectHttpError(
      increaseReservation(em as never, acc as never, { amount: 10, reason: 'r', idempotencyKey: 'k' }),
      409,
      'billing.reservation.insufficient_funds',
    )
    expect(body.shortfall).toBe('50.0000')
  })

  it('is idempotent on the key: a replay returns the same figures and adds nothing', async () => {
    const row = openRow()
    const { em, acc } = setup({ reservations: [row], balance: '150.0000' })
    const first = await increaseReservation(em as never, acc as never, { amount: 30, reason: 'r', idempotencyKey: 'up-1' })
    const again = await increaseReservation(em as never, acc as never, { amount: 30, reason: 'r', idempotencyKey: 'up-1' })
    expect(again).toEqual({ ...first, replayed: true })
    expect(row.increases).toHaveLength(1)
    expect(row.reserved).toBe('130.0000')
  })

  it('the same key with another amount is refused', async () => {
    const { em, acc } = setup({ reservations: [openRow()], balance: '150.0000' })
    await increaseReservation(em as never, acc as never, { amount: 30, reason: 'r', idempotencyKey: 'up-1' })
    await expectHttpError(
      increaseReservation(em as never, acc as never, { amount: 31, reason: 'r', idempotencyKey: 'up-1' }),
      409,
      'billing.reservation.key_conflict',
    )
  })

  it('opens the reservation first when the account has none', async () => {
    const { em, acc } = setup({ balance: '150.0000' })
    const result = await increaseReservation(em as never, acc as never, { amount: 20, reason: 'r', idempotencyKey: 'k' })
    expect(result).toMatchObject({ requirement: '120.0000', reserved: '120.0000', available: '30.0000' })
    expect(em.reservations).toHaveLength(1)
  })
})

describe('releaseReservationIncrease (rule 4)', () => {
  it('undoes the increase once; a repeat changes nothing', async () => {
    const row = openRow()
    const { em, acc } = setup({ reservations: [row], balance: '150.0000' })
    await increaseReservation(em as never, acc as never, { amount: 30, reason: 'r', idempotencyKey: 'up-1' })
    const released = await releaseReservationIncrease(em as never, acc as never, 'up-1')
    expect(released).toMatchObject({ requirement: '100.0000', reserved: '100.0000', available: '50.0000', replayed: false, released: true })
    const again = await releaseReservationIncrease(em as never, acc as never, 'up-1')
    expect(again).toMatchObject({ requirement: '100.0000', reserved: '100.0000', replayed: true, released: true })
    expect(row.increases).toEqual([expect.objectContaining({ key: 'up-1', released: true })])
    // The released key is spent: increasing with it again is a replay, not a new increase.
    const replay = await increaseReservation(em as never, acc as never, { amount: 30, reason: 'r', idempotencyKey: 'up-1' })
    expect(replay).toMatchObject({ reserved: '100.0000', replayed: true, released: true })
  })

  it('keeps reserved within the lowered requirement after a debit clamped it', async () => {
    const row = openRow({ requirement: '150.0000', reserved: '120.0000', increases: [{ key: 'k', amount: '50.0000', reason: 'r', at: 'x', released: false }] })
    const { em, acc } = setup({ reservations: [row], balance: '120.0000' })
    const result = await releaseReservationIncrease(em as never, acc as never, 'k')
    expect(result).toMatchObject({ requirement: '100.0000', reserved: '100.0000', available: '20.0000' })
  })

  it('an unknown key answers 404', async () => {
    const { em, acc } = setup({ reservations: [openRow()] })
    await expectHttpError(releaseReservationIncrease(em as never, acc as never, 'nope'), 404, 'billing.reservation.increase_missing')
  })
})

describe('previewReservation (rule 5)', () => {
  it('adds the proposed items to the requirement without writing anything', async () => {
    const row = openRow()
    const { em, acc } = setup({ reservations: [row], balance: '120.0000' })
    const preview = await previewReservation(em as never, acc as never, { prepaidFundingMode: 'reserve', defaultTaxRate: '19' }, {
      addItems: [
        { type: 'recurring', billStartDate: '2026-05-01', rateJson: { unit_price: 40 }, chargeTiming: 'in_arrears' },
        { type: 'usage', billStartDate: '2026-05-01', rateJson: { unit_price: 1 } },
      ],
    })
    expect(preview).toEqual({
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      requirement: '140.0000',
      requirementIncrease: '40.0000',
      reserved: '100.0000',
      available: '20.0000',
      total: '120.0000',
      amountNeeded: '20.0000',
    })
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(row).toMatchObject({ requirement: '100.0000', reserved: '100.0000' })
  })

  it('an ending never lowers the requirement within the period (grow-only)', async () => {
    const item = serviceItem()
    const { em, acc } = setup({ reservations: [openRow()], balance: '150.0000', items: [item] })
    const preview = await previewReservation(em as never, acc as never, { prepaidFundingMode: 'reserve', defaultTaxRate: '19' }, {
      endItems: [{ itemId: 'item-net', endDate: '2026-05-15' }],
    })
    expect(preview).toMatchObject({ requirement: '100.0000', requirementIncrease: '0.0000', amountNeeded: '0.0000' })
    // The stored item is untouched.
    expect(item.billEndDate).toBeNull()
  })

  it('an unknown item to end answers 404', async () => {
    const { em, acc } = setup()
    await expectHttpError(
      previewReservation(em as never, acc as never, { prepaidFundingMode: 'reserve', defaultTaxRate: '19' }, {
        endItems: [{ itemId: '99999999-9999-4999-8999-999999999999', endDate: '2026-05-15' }],
      }),
      404,
      'billing.reservation.item_missing',
    )
  })

  it('in off mode nothing is reserved; the requirement is still computed', async () => {
    const { em, acc } = setup({ configs: { 'prepaid.funding_mode': 'off' }, balance: '30.0000' })
    const preview = await previewReservation(em as never, acc as never, { prepaidFundingMode: 'off', defaultTaxRate: '19' }, {})
    expect(preview).toMatchObject({ requirement: '100.0000', requirementIncrease: '100.0000', reserved: '0.0000', available: '30.0000', amountNeeded: '70.0000' })
  })
})

describe('readFunding (GET funding)', () => {
  it('off: everything is null', async () => {
    const { em, acc } = setup({ configs: { 'prepaid.funding_mode': 'off' } })
    await expect(readFunding(em as never, acc as never, { prepaidFundingMode: 'off' })).resolves.toEqual({
      mode: 'off',
      state: null,
      graceUntil: null,
      unfundedFrom: null,
      reservation: null,
      amountNeeded: null,
    })
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('reserve with an open reservation: its figures, funded', async () => {
    const { em, acc } = setup({ reservations: [openRow()], balance: '150.0000' })
    const view = await readFunding(em as never, acc as never, { prepaidFundingMode: 'reserve' })
    expect(view).toMatchObject({
      mode: 'reserve',
      state: 'funded',
      graceUntil: null,
      unfundedFrom: null,
      amountNeeded: '0.0000',
      reservation: { status: 'open', total: '150.0000', requirement: '100.0000', reserved: '100.0000', available: '50.0000', shortfall: '0.0000' },
    })
  })

  it('reserve without one: projected figures, nothing written; unfunded state is null until Phase 5', async () => {
    const { em, acc } = setup({ balance: '40.0000' })
    const view = await readFunding(em as never, acc as never, { prepaidFundingMode: 'reserve' })
    expect(view).toMatchObject({
      state: null,
      amountNeeded: '60.0000',
      reservation: { status: 'projected', reserved: '40.0000', shortfall: '60.0000', periodEnd: '2026-05-31' },
    })
    expect(em.reservations).toHaveLength(0)
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('an account without billable items is not_started', async () => {
    const { em, acc } = setup({ items: [] })
    const view = await readFunding(em as never, acc as never, { prepaidFundingMode: 'reserve' })
    expect(view.state).toBe('not_started')
    expect(view.reservation).toMatchObject({ requirement: '0.0000', reserved: '0.0000' })
  })
})
