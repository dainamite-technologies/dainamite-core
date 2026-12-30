/**
 * Reactivation of a lapsed funded prepaid account (spec 2026-12-10, UC-B4,
 * rules 18 to 21, BD5, BD6, A3, A5): re-anchor on the payment day, the
 * unfunded window charged on its own labeled line (with waive only its grace
 * days, the lapsed days are waived), the amount
 * still needed when a payment is too small, the event once per payment day,
 * the top-up capture path, and `off` mode untouched.
 *
 * Reference account (the spec's Phase 6 test): bill day 5, 59,900.00 gross a
 * month in arrears, VAT at consumption, invoice at close. The 5 Jan close
 * left it unfunded with 0 grace days (graceUntil 5 Jan, unfundedFrom 5 Jan),
 * and the 6 Jan funding check lapsed it.
 */
jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))

import { advanceNextBillDate } from '../../lib/billPeriod'
import { toIsoDate } from '../../lib/dateOnly'
import {
  FUNDING_EVENTS,
  fundingAfterPayment,
  fundingBeforePayment,
  quoteReactivation,
  readFundingState,
} from '../../lib/fundingState'
import { processPrepaidAccount } from '../../lib/prepaidPeriodClose'
import { computeRecurringLines } from '../../lib/servicePeriods'
import { captureTopup } from '../../lib/topupCapture'
import * as listCache from '../../lib/crudListCache'
import { createPrepaidMockEm, type MockEm } from '../helpers/prepaidMockEm'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCT = '33333333-3333-4333-8333-333333333333'

type Row = Record<string, unknown>

/** Closed on 5 Jan (billed through 4 Jan), next close 5 Feb. */
function account(overrides: Row = {}): Row {
  return {
    id: ACCT,
    tenantId: TENANT,
    organizationId: ORG,
    currencyCode: 'COP',
    billingMode: 'prepaid',
    billCycle: 'monthly',
    billCycleInterval: 1,
    billCycleDay: '5',
    invoiceLanguage: 'en',
    nextBillDate: new Date('2027-02-05'),
    lastBillDate: new Date('2027-01-04'),
    creditLimit: '0',
    renewalGraceDays: null,
    installationGraceDays: null,
    updatedAt: new Date('2027-01-05'),
    ...overrides,
  }
}

/** The reference service: 59,900.00 gross a month, in arrears, no VAT. */
function serviceItem(overrides: Row = {}): Row {
  return {
    id: 'item-service',
    type: 'recurring',
    billStartDate: new Date('2026-06-05'),
    billEndDate: null,
    billedToDate: new Date('2027-01-04'),
    chargeTiming: 'in_arrears',
    prorate: true,
    taxRate: '0',
    priceBasis: 'gross',
    isActive: true,
    deletedAt: null,
    rateJson: { unit_price: 59900 },
    description: 'Internet 300',
    ...overrides,
  }
}

function lapsedRow(overrides: Row = {}): Row {
  return {
    id: 'fund-1',
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId: ACCT,
    state: 'lapsed',
    graceUntil: '2027-01-05',
    unfundedFrom: '2027-01-05',
    lastDecisionDate: '2027-01-06',
    lastTrigger: 'funding_check',
    lastTransitionKey: 'lapsed:funding_check:2027-01-06',
    ...overrides,
  }
}

/** The renewal reservation the 5 Jan close opened for 5 Jan to 4 Feb, holding nothing. */
function renewalRow(): Row {
  return {
    id: 'res-jan',
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId: ACCT,
    periodStart: '2027-01-05',
    periodEnd: '2027-02-04',
    requirement: '59900.0000',
    reserved: '0.0000',
    status: 'open',
    settledAmount: '0',
    releasedAmount: '0',
    increases: [],
  }
}

type World = { em: MockEm; acc: Row; row: Row; invoices: Row[]; lines: Row[] }

function world(
  opts: {
    policy?: 'charge' | 'waive'
    mode?: 'off' | 'reserve'
    balance?: string
    acc?: Row
    row?: Row
    items?: Row[]
    outstanding?: string
  } = {},
): World {
  const acc = opts.acc ?? account()
  const row = opts.row ?? lapsedRow()
  const em = createPrepaidMockEm({
    account: acc,
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance ?? '0.0000' },
    items: opts.items ?? [serviceItem()],
    reservations: [renewalRow()],
    fundings: [row],
    postpaidOutstanding: opts.outstanding,
    configs: {
      'prepaid.funding_mode': opts.mode ?? 'reserve',
      'prepaid.tax_point': 'consumption',
      'prepaid.unfunded_days_policy': opts.policy ?? 'charge',
      allow_future_processing_dates: true,
    },
  })
  // Invoice at close (UC-B1): the 6 Feb close writes one invoice per bill date.
  const invoices: Row[] = []
  const lines: Row[] = []
  const baseCreate = em.create.getMockImplementation()!
  em.create.mockImplementation(((entity: { name?: string }, data: Row) => {
    const created = baseCreate(entity, data) as Row
    if (entity.name === 'BillingInvoice') invoices.push(created)
    if (entity.name === 'BillingInvoiceLine') lines.push(created)
    return created
  }) as never)
  const baseFindOne = em.findOne.getMockImplementation()!
  em.findOne.mockImplementation((async (entity: { name?: string }, where: Row, options?: Row) => {
    if (entity.name === 'BillingSettings') {
      return { ...((await baseFindOne(entity, where, options)) as Row), prepaidCloseDocument: 'invoice', taxCategories: [] }
    }
    if (entity.name === 'BillingInvoice') return null
    return baseFindOne(entity, where, options)
  }) as never)
  const baseFind = em.find.getMockImplementation()!
  em.find.mockImplementation((async (entity: { name?: string }, where: Row) => {
    if (entity.name === 'BillingInvoiceLine') return lines.filter((line) => line.invoiceId === where.invoiceId)
    return baseFind(entity, where)
  }) as never)
  return { em, acc, row, invoices, lines }
}

/** The payment's credit (what the capture or the wallet payment adds to the balance). */
function credit(em: MockEm, amount: string): void {
  const balance = em.balances.get(`${TENANT}:${ACCT}`)!
  balance.balance = (Number(balance.balance) + Number(amount)).toFixed(4)
}

const pay = async (w: World, amount: string, date: string) => {
  credit(w.em, amount)
  return fundingAfterPayment(w.em as never, w.acc as never, w.row as never, date)
}

const closeOn = (w: World, asOf: string) =>
  processPrepaidAccount(w.em as never, w.acc as never, { id: 'run-feb' } as never, {
    asOfDate: new Date(asOf),
    mode: 'real',
    triggeredBy: 'schedule',
  })

const openReservations = (em: MockEm) => em.reservations.filter((r) => r.status === 'open')
const iso = (value: unknown) => toIsoDate(value as Date)

beforeEach(() => jest.clearAllMocks())

describe('reactivation with waive (rules 18 to 21, BD6)', () => {
  it('61,832.26 paid on 6 Jan: the grace day (5 Jan) is charged, period 6 Jan to 5 Feb reserved, next bill date 6 Feb', async () => {
    const w = world({ policy: 'waive' })
    const decision = await pay(w, '61832.26', '2027-01-06')

    expect(decision.outcome).toBe('reactivated')
    // Rule 19 / A5: the payment day is the new cycle day, no alignment stub.
    expect(w.acc).toMatchObject({ billCycleDay: '6' })
    expect(iso(w.acc.nextBillDate)).toBe('2027-02-06')
    expect(iso(w.acc.lastBillDate)).toBe('2027-01-05')
    // The new period is reserved; the lapsed period's row is released.
    expect(openReservations(w.em)).toEqual([
      expect.objectContaining({ periodStart: '2027-01-06', periodEnd: '2027-02-05', requirement: '61832.2600', reserved: '61832.2600' }),
    ])
    expect(w.em.reservations.find((r) => r.id === 'res-jan')).toMatchObject({ status: 'released' })
    // Rule 20: the only unfunded day is a grace day, so nothing is waived.
    expect(w.em.windows).toEqual([
      expect.objectContaining({ fromDate: '2027-01-05', toDate: '2027-01-05', reason: 'unfunded_charged', sourceRef: 'unfunded:2027-01-05' }),
    ])
    // Rule 21.
    expect(w.row).toMatchObject({ state: 'funded', graceUntil: null, unfundedFrom: null, lastDecisionDate: '2027-01-06', lastTrigger: 'payment' })
    expect(decision.events).toEqual([
      {
        id: FUNDING_EVENTS.reactivated,
        payload: {
          tenantId: TENANT,
          organizationId: ORG,
          accountId: ACCT,
          restoredOn: '2027-01-06',
          billCycleDay: '6',
          nextBillDate: '2027-02-06',
          unfundedFrom: '2027-01-05',
        },
      },
    ])

    const result = await closeOn(w, '2027-02-06')
    if (result.status === 'failed') throw new Error(result.errorMessage)
    expect(result.cycles).toHaveLength(1)
    expect(w.invoices).toHaveLength(1)
    expect(w.invoices[0]).toMatchObject({ totalGross: '61832.2600' })
    expect(w.lines.map((line) => line.grossAmount)).toEqual(['1932.2600', '59900.0000'])
    expect(iso(w.acc.nextBillDate)).toBe('2027-03-06')
  })

  it('charges the grace days and waives only the days after the grace (Walix iteration 6, item 2)', async () => {
    // Grace 5 to 7 Jan, lapsed on 8 Jan, paid on 11 Jan: 3 days charged, 3 waived.
    const row = lapsedRow({ graceUntil: '2027-01-07', lastDecisionDate: '2027-01-08', lastTransitionKey: 'lapsed:funding_check:2027-01-08' })
    const w = world({ policy: 'waive', row })
    const quote = await quoteReactivation(w.em as never, w.acc as never, w.row as never, '2027-01-11', 'waive', { locked: false })
    expect(quote).toMatchObject({
      window: { from: '2027-01-05', to: '2027-01-10' },
      windows: [
        { from: '2027-01-05', to: '2027-01-07', reason: 'unfunded_charged' },
        { from: '2027-01-08', to: '2027-01-10', reason: 'unfunded_waived' },
      ],
      requirement: '65696.7700',
    })

    const short = await pay(w, '65696.76', '2027-01-11')
    expect(short.outcome).toBe('unchanged')
    const decision = await pay(w, '0.01', '2027-01-11')
    expect(decision.outcome).toBe('reactivated')
    expect(w.em.windows).toEqual([
      expect.objectContaining({ fromDate: '2027-01-05', toDate: '2027-01-07', reason: 'unfunded_charged', sourceRef: 'unfunded:2027-01-05' }),
      expect.objectContaining({ fromDate: '2027-01-08', toDate: '2027-01-10', reason: 'unfunded_waived', sourceRef: 'unfunded:2027-01-08' }),
    ])
    expect(decision.events[0].payload).toMatchObject({ unfundedFrom: '2027-01-05', waivedFrom: '2027-01-08', waivedTo: '2027-01-10' })

    const result = await closeOn(w, '2027-02-11')
    if (result.status === 'failed') throw new Error(result.errorMessage)
    expect(w.lines.map((line) => line.grossAmount)).toEqual(['5796.7700', '59900.0000'])
  })
})

describe('reactivation with charge (rules 18, 20, BD5)', () => {
  it('59,900 is not enough: the account stays lapsed and the decision says 1,932.26 is still needed', async () => {
    const w = world({ policy: 'charge' })
    const decision = await pay(w, '59900', '2027-01-06')
    expect(decision.outcome).toBe('unchanged')
    expect(decision.events).toEqual([])
    expect(decision.reactivation).toMatchObject({
      reactivationDate: '2027-01-06',
      requirement: '61832.2600',
      funds: '59900.0000',
      amountNeeded: '1932.2600',
      window: { from: '2027-01-05', to: '2027-01-05' },
    })
    expect(w.row).toMatchObject({ state: 'lapsed', lastDecisionDate: '2027-01-06' })
    expect(w.acc).toMatchObject({ billCycleDay: '5' })
    expect(w.em.windows).toEqual([])
  })

  it('61,832.26 reactivates; the 6 Feb invoice bills the unfunded day on its own labeled line', async () => {
    const w = world({ policy: 'charge' })
    const decision = await pay(w, '61832.26', '2027-01-06')
    expect(decision.outcome).toBe('reactivated')
    expect(decision.events[0]?.payload).not.toHaveProperty('waivedFrom')
    expect(w.em.windows).toEqual([expect.objectContaining({ fromDate: '2027-01-05', toDate: '2027-01-05', reason: 'unfunded_charged' })])
    expect(openReservations(w.em)).toEqual([
      expect.objectContaining({ periodStart: '2027-01-06', periodEnd: '2027-02-05', requirement: '61832.2600', reserved: '61832.2600' }),
    ])

    await closeOn(w, '2027-02-06')
    expect(w.invoices[0]).toMatchObject({ totalGross: '61832.2600' })
    expect(w.lines).toHaveLength(2)
    const window = w.lines.find((line) => String(line.description).includes('Unfunded days, charged'))
    expect(window).toMatchObject({ grossAmount: '1932.2600' })
    expect(String(window?.description)).toContain('Internet 300: Unfunded days, charged')
    expect(window?.metadata).toMatchObject({ unfunded_window: { from_date: '2027-01-05', to_date: '2027-01-05', policy: 'charge' } })
    expect(w.lines.find((line) => line !== window)).toMatchObject({ grossAmount: '59900.0000', description: 'Internet 300' })
  })

  it('BD5: with 30,000 in the wallet a payment of 40,000 reactivates', async () => {
    const w = world({ policy: 'charge', balance: '30000.0000' })
    const decision = await pay(w, '40000', '2027-01-06')
    expect(decision.outcome).toBe('reactivated')
    expect(w.row).toMatchObject({ state: 'funded' })
  })

  it('BD5: open invoice amounts are settled first, so they do not count as available funds', async () => {
    const w = world({ policy: 'charge', balance: '30000.0000', outstanding: '10000.0000' })
    const decision = await pay(w, '40000', '2027-01-06')
    expect(decision.outcome).toBe('unchanged')
    expect(decision.reactivation).toMatchObject({ funds: '60000.0000', amountNeeded: '1832.2600' })
    expect(w.row).toMatchObject({ state: 'lapsed' })
  })
})

describe('re-anchor (rule 19, A5)', () => {
  it.each([
    ['2027-01-29', '29', '2027-03-29'],
    ['2027-01-30', '30', '2027-03-30'],
    ['2027-01-31', '31', '2027-03-31'],
  ])('a payment on %s: cycle day %s, next bill date clamps to 28 Feb, then %s', async (date, day, following) => {
    const w = world({ policy: 'waive', balance: '1000000.0000' })
    const decision = await pay(w, '0', date)
    expect(decision.outcome).toBe('reactivated')
    expect(w.acc).toMatchObject({ billCycleDay: day })
    expect(iso(w.acc.nextBillDate)).toBe('2027-02-28')
    expect(iso(w.acc.lastBillDate)).toBe(toIsoDate(new Date(new Date(`${date}T00:00:00Z`).getTime() - 86_400_000)))
    const spec = { cycle: 'monthly' as const, interval: 1, day }
    expect(toIsoDate(advanceNextBillDate(new Date('2027-02-28'), spec))).toBe(following)
  })

  it('a payment dated inside a period a later close already billed starts the new period after it', async () => {
    const w = world({
      policy: 'waive',
      balance: '1000000.0000',
      acc: account({ nextBillDate: new Date('2027-03-05'), lastBillDate: new Date('2027-02-04') }),
      items: [serviceItem({ billedToDate: new Date('2027-02-04') })],
    })
    const decision = await pay(w, '0', '2027-02-01')
    expect(decision.outcome).toBe('reactivated')
    expect(w.acc).toMatchObject({ billCycleDay: '5' })
    expect(iso(w.acc.lastBillDate)).toBe('2027-02-04')
    expect(iso(w.acc.nextBillDate)).toBe('2027-03-05')
  })
})

describe('the account window acts on days not billed yet only (A3)', () => {
  const state = (windows: Array<{ fromDate: string; toDate: string; charge: boolean }>) => ({
    id: 'item-service',
    chargeTiming: 'in_arrears' as const,
    prorate: true,
    billStartDate: '2026-06-05',
    billedToDate: '2027-01-04',
    unitPrice: 59900,
    isActive: true,
    accountWindows: windows,
  })
  const cycle = { cycle: 'monthly' as const, interval: 1, day: '6' }

  it('a waived window over billed and unbilled days: only the unbilled days are left out, nothing is credited', () => {
    const computed = computeRecurringLines(state([{ fromDate: '2027-01-01', toDate: '2027-01-10', charge: false }]), {
      billDate: '2027-02-06',
      cycle,
    })
    expect(computed.lines).toHaveLength(1)
    expect(computed.lines[0]).toMatchObject({ kind: 'charge', proration: { activeDays: 26, periodDays: 31 } })
    expect(toIsoDate(computed.lines[0].servicePeriodStart)).toBe('2027-01-11')
    expect(computed.lines.some((line) => line.kind === 'credit')).toBe(false)
    expect(toIsoDate(computed.newBilledToDate!)).toBe('2027-02-05')
  })

  it('a charged window marks its unbilled days as their own line', () => {
    const computed = computeRecurringLines(state([{ fromDate: '2027-01-01', toDate: '2027-01-05', charge: true }]), {
      billDate: '2027-02-06',
      cycle,
    })
    expect(computed.lines).toHaveLength(2)
    expect(computed.lines[0]).toMatchObject({ amount: 1932.26 })
    expect(toIsoDate(computed.lines[0].unfundedWindow!.fromDate)).toBe('2027-01-01')
    expect(computed.lines[1]).toMatchObject({ amount: 59900 })
    expect(computed.lines[1]).not.toHaveProperty('unfundedWindow')
  })
})

describe('events and idempotency (rule 21)', () => {
  it('a second hook for the same payment day changes nothing and emits nothing', async () => {
    const w = world({ policy: 'waive' })
    const first = await pay(w, '61832.26', '2027-01-06')
    expect(first.events).toHaveLength(1)
    const again = await fundingAfterPayment(w.em as never, w.acc as never, w.row as never, '2027-01-06')
    expect(again).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(w.em.windows).toHaveLength(1)
    expect(iso(w.acc.nextBillDate)).toBe('2027-02-06')
  })

  it('the hook returns the event; it never emits it itself (the caller emits after the commit)', async () => {
    const { emitBillingEvent } = jest.requireMock('../../events') as { emitBillingEvent: jest.Mock }
    const w = world({ policy: 'waive' })
    await pay(w, '61832.26', '2027-01-06')
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })
})

describe('read model (rule 18)', () => {
  it('a lapsed account shows what a payment must bring, quoted for the latest decision day when today is earlier', async () => {
    const w = world({ policy: 'charge', balance: '50000.0000' })
    const view = await readFundingState(w.em as never, w.acc as never, { prepaidFundingMode: 'reserve', unfundedDaysPolicy: 'charge' }, {
      now: new Date('2026-12-10T12:00:00Z'),
    })
    expect(view.state).toBe('lapsed')
    expect(view.reactivation).toMatchObject({
      reactivationDate: '2027-01-06',
      billCycleDay: '6',
      nextBillDate: '2027-02-06',
      periodStart: '2027-01-06',
      periodEnd: '2027-02-05',
      requirement: '61832.2600',
      amountNeeded: '11832.2600',
    })
    expect(view.amountNeeded).toBe('11832.2600')
    // A read never writes.
    expect(w.acc).toMatchObject({ billCycleDay: '5' })
    expect(w.em.windows).toEqual([])
  })

  it('a reactivated account lists its windows', async () => {
    const w = world({ policy: 'waive' })
    await pay(w, '61832.26', '2027-01-06')
    const view = await readFundingState(w.em as never, w.acc as never, { prepaidFundingMode: 'reserve' })
    expect(view.state).toBe('funded')
    expect(view.reactivation).toBeNull()
    expect(view.unfundedWindows).toEqual([{ from: '2027-01-05', to: '2027-01-05', reason: 'unfunded_charged' }])
  })

  it.each([
    ['from the lapse day: plus the grace day', '2027-01-06', '61832.2600'],
    ['from a grace day: that day is not charged', '2027-01-05', '59900.0000'],
  ])('a quote with a consumer suspension still open on the payment day prices a full period (%s)', async (_label, from, requirement) => {
    const w = world({ policy: 'waive' })
    const baseFind = w.em.find.getMockImplementation()!
    w.em.find.mockImplementation((async (entity: { name?: string }, where: Row) => {
      if (entity.name === 'BillingItemStatusPeriod') {
        return [
          {
            id: 'sp-lapse',
            billingItemId: 'item-service',
            status: 'suspended',
            fromDate: from,
            toDate: null,
            chargeBehavior: 'no_charge',
            reason: null,
            appliedFrom: null,
            appliedTo: null,
            deletedAt: null,
          },
        ]
      }
      return baseFind(entity, where)
    }) as never)
    const quote = await quoteReactivation(w.em as never, w.acc as never, w.row as never, '2027-01-06', 'waive', { locked: false })
    expect(quote.requirement).toBe(requirement)
  })
})

describe('every payment path decides (top-up capture, Phase 5 gap)', () => {
  function topup(overrides: Row = {}): Row {
    return {
      id: 'topup-1',
      status: 'pending',
      amount: '61832.2600',
      paymentId: 'pay-1',
      providerKey: 'stripe',
      billAccountId: ACCT,
      tenantId: TENANT,
      organizationId: ORG,
      ...overrides,
    }
  }
  const capture = (w: World, row: Row, funding?: { date?: string }) =>
    captureTopup(w.em as never, {
      topup: row as never,
      account: { id: ACCT, organizationId: ORG, tenantId: TENANT, currencyCode: 'COP' },
      taxRate: 0,
      ...(funding ? { funding } : {}),
    })

  it('a gateway capture on a lapsed account reactivates it and returns the event for after the commit', async () => {
    const w = world({ policy: 'waive' })
    const result = await capture(w, topup(), { date: '2027-01-06' })
    expect(result.status).toBe('captured')
    expect(result.fundingEvents).toEqual([expect.objectContaining({ id: FUNDING_EVENTS.reactivated })])
    expect(w.row).toMatchObject({ state: 'funded', lastDecisionDate: '2027-01-06' })
    expect(iso(w.acc.nextBillDate)).toBe('2027-02-06')
  })

  it('a capture dated before the latest decision is decided on that decision day, not refused', async () => {
    const w = world({ policy: 'waive' })
    const result = await capture(w, topup(), { date: '2027-01-02' })
    expect(result.status).toBe('captured')
    expect(w.row).toMatchObject({ state: 'funded', lastDecisionDate: '2027-01-06' })
  })

  it('a capture on an account in grace that clears the shortfall restores it (rule 14)', async () => {
    const grace = lapsedRow({ state: 'grace', graceUntil: '2027-01-08', lastDecisionDate: '2027-01-05', lastTransitionKey: 'grace:close:2027-01-05' })
    const w = world({ row: grace })
    const result = await capture(w, topup(), { date: '2027-01-07' })
    expect(result.fundingEvents).toEqual([
      { id: FUNDING_EVENTS.restored, payload: { tenantId: TENANT, organizationId: ORG, accountId: ACCT, restoredOn: '2027-01-07' } },
    ])
    expect(grace).toMatchObject({ state: 'funded' })
    expect(iso(w.acc.nextBillDate)).toBe('2027-02-05')
  })

  it('a late capture applies the due lapse first (rule 16), then reactivates', async () => {
    const grace = lapsedRow({ state: 'grace', graceUntil: '2027-01-05', lastDecisionDate: '2027-01-05', lastTransitionKey: 'grace:close:2027-01-05' })
    const w = world({ row: grace, policy: 'waive' })
    const result = await capture(w, topup(), { date: '2027-01-06' })
    expect((result.fundingEvents ?? []).map((event) => event.id)).toEqual([FUNDING_EVENTS.lapsed, FUNDING_EVENTS.reactivated])
    expect(grace).toMatchObject({ state: 'funded', lastDecisionDate: '2027-01-06' })
  })

  it('funding: false (the wallet payment) leaves the decisions to the caller', async () => {
    const w = world({ policy: 'waive' })
    const result = await captureTopup(w.em as never, {
      topup: topup() as never,
      account: { id: ACCT, organizationId: ORG, tenantId: TENANT, currencyCode: 'COP' },
      taxRate: 0,
      funding: false,
    })
    expect(result.status).toBe('captured')
    expect(result.fundingEvents).toBeUndefined()
    expect(w.row).toMatchObject({ state: 'lapsed' })
  })
})

describe('account list cache (spec 2026-12-15 B1)', () => {
  it('a reserve-mode capture clears the cached account list pages; off mode does not', async () => {
    const spy = jest.spyOn(listCache, 'invalidateBillingListCache').mockImplementation(async () => undefined)
    try {
      const container = { resolve: jest.fn() }
      const account = { id: ACCT, organizationId: ORG, tenantId: TENANT, currencyCode: 'COP' }
      const topup = (): Row => ({
        id: 'topup-1',
        status: 'pending',
        amount: '59900.0000',
        paymentId: 'pay-1',
        providerKey: 'stripe',
        billAccountId: ACCT,
        tenantId: TENANT,
        organizationId: ORG,
      })
      const reserve = world({ policy: 'waive' })
      await captureTopup(reserve.em as never, { topup: topup() as never, account, taxRate: 0, funding: false }, container)
      expect(spy).toHaveBeenCalledWith(
        container,
        'billing.account',
        [{ id: ACCT, tenantId: TENANT, organizationId: ORG }],
        'topup.captured',
      )

      spy.mockClear()
      const off = world({ mode: 'off' })
      await captureTopup(off.em as never, { topup: topup() as never, account, taxRate: 0 }, container)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).not.toHaveBeenCalledWith(container, 'billing.account', expect.anything(), expect.anything())
    } finally {
      spy.mockRestore()
    }
  })
})

describe('off mode', () => {
  it('the close reads no account window and the capture decides nothing', async () => {
    const w = world({ mode: 'off' })
    const result = await captureTopup(w.em as never, {
      topup: { id: 't', status: 'pending', amount: '100.0000', paymentId: 'p', providerKey: 'stripe' } as never,
      account: { id: ACCT, organizationId: ORG, tenantId: TENANT, currencyCode: 'COP' },
      taxRate: 0,
      funding: { date: '2027-01-06' },
    })
    expect(result.status).toBe('captured')
    expect(result).not.toHaveProperty('fundingEvents')
    expect(w.row).toMatchObject({ state: 'lapsed' })

    await closeOn(w, '2027-02-05')
    const findEntities = w.em.find.mock.calls.map(([entity]) => (entity as { name?: string }).name)
    expect(findEntities).not.toContain('BillingAccountNoChargeWindow')
    expect(w.em.windows).toEqual([])
  })

  it('fundingBeforePayment stays strict for the wallet payment (rule 17)', async () => {
    const w = world()
    await expect(fundingBeforePayment(w.em as never, w.acc as never, '2027-01-02')).rejects.toMatchObject({ status: 422 })
    await expect(fundingBeforePayment(w.em as never, w.acc as never, '2027-01-02', { strict: false })).resolves.toMatchObject({
      outcome: 'unchanged',
    })
  })
})
