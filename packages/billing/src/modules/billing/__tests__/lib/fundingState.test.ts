/**
 * Funding state of funded prepaid accounts (spec 2026-12-10, UC-B3, rules
 * 11 to 17, A4, A7, BD4, BD9): renewal decision at close, grace with N and
 * 0 days, lapse through the funding check, restore on payment, activation
 * grace, event payloads, idempotent reruns, and the `off` mode no-op.
 */
jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { emitBillingEvent } from '../../events'
import { invalidateBillingListCache } from '../../lib/crudListCache'
import {
  checkAccountFunding,
  decideActivation,
  endGraceOfReleasedIncrease,
  graceOnShortIncrease,
  FUNDING_ERROR,
  FUNDING_EVENTS,
  fundingAfterPayment,
  fundingBeforePayment,
  readFundingState,
  resolveGraceDays,
  runFundingCheck,
} from '../../lib/fundingState'
import { processPrepaidAccount } from '../../lib/prepaidPeriodClose'
import { increaseReservation, releaseReservationIncrease } from '../../lib/reservation'
import type { DomainEvent } from '../../lib/balanceEvents'
import { createPrepaidMockEm, type MockEm } from '../helpers/prepaidMockEm'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCT = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

/** Billed through 4 Dec, next close 5 Jan (bill day 5). */
function account(overrides: Row = {}): Row {
  return {
    id: ACCT,
    tenantId: TENANT,
    organizationId: ORG,
    currencyCode: 'EUR',
    billingMode: 'prepaid',
    billCycle: 'monthly',
    billCycleInterval: 1,
    billCycleDay: '5',
    nextBillDate: new Date('2027-01-05'),
    lastBillDate: new Date('2026-12-04'),
    creditLimit: '0',
    renewalGraceDays: null,
    installationGraceDays: null,
    updatedAt: new Date('2026-12-05'),
    ...overrides,
  }
}

/** 100 a month in arrears (the Walix connector default). */
function serviceItem(overrides: Row = {}): Row {
  return {
    id: 'item-net',
    type: 'recurring',
    billStartDate: new Date('2026-06-05'),
    billEndDate: null,
    billedToDate: new Date('2026-12-04'),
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

/** The reservation of the period the 5 Jan close charges, fully held. */
function openRow(overrides: Row = {}): Row {
  return {
    id: 'res-dec',
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId: ACCT,
    periodStart: '2026-12-05',
    periodEnd: '2027-01-04',
    requirement: '100.0000',
    reserved: '100.0000',
    status: 'open',
    settledAmount: '0',
    releasedAmount: '0',
    increases: [],
    ...overrides,
  }
}

function fundingRow(overrides: Row = {}): Row {
  return {
    id: 'fund-1',
    tenantId: TENANT,
    organizationId: ORG,
    billAccountId: ACCT,
    state: 'funded',
    graceUntil: null,
    unfundedFrom: null,
    lastDecisionDate: '2026-12-05',
    lastTrigger: 'close',
    lastTransitionKey: null,
    ...overrides,
  }
}

type WorldOptions = {
  mode?: 'off' | 'reserve'
  balance?: string
  acc?: Row
  items?: Row[]
  reservations?: Row[]
  fundings?: Row[]
  renewalGraceDays?: number
  installationGraceDays?: number
}

function world(opts: WorldOptions = {}) {
  const acc = opts.acc ?? account()
  const em = createPrepaidMockEm({
    account: acc,
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance ?? '100.0000' },
    items: opts.items ?? [serviceItem()],
    reservations: opts.reservations ?? [openRow()],
    fundings: opts.fundings,
    configs: {
      'prepaid.funding_mode': opts.mode ?? 'reserve',
      'prepaid.renewal_grace_days': opts.renewalGraceDays ?? 0,
      'prepaid.installation_grace_days': opts.installationGraceDays ?? 0,
      allow_future_processing_dates: true,
    },
  })
  return { em, acc }
}

const graceSettings = (renewal = 0, installation = 0) => ({
  defaultRenewalGraceDays: renewal,
  defaultInstallationGraceDays: installation,
})

const close = (em: MockEm, acc: Row, asOf: string) =>
  processPrepaidAccount(em as never, acc as never, { id: 'run-1' } as never, {
    asOfDate: new Date(asOf),
    mode: 'real',
    triggeredBy: 'schedule',
  })

/** Never closed, first item starting 20 Dec 2026, nothing reserved yet. */
function newAccount(opts: { balance?: string; installationGraceDays?: number; ownInstallationGraceDays?: number } = {}) {
  return world({
    balance: opts.balance ?? '0.0000',
    installationGraceDays: opts.installationGraceDays ?? 0,
    acc: account({ lastBillDate: null, installationGraceDays: opts.ownInstallationGraceDays ?? null }),
    items: [serviceItem({ billStartDate: new Date('2026-12-20'), billedToDate: null })],
    reservations: [],
  })
}

const openReservations = (em: MockEm) => em.reservations.filter((row) => row.status === 'open')
const credit = (em: MockEm, amount: number) => {
  const row = em.balances.get(`${TENANT}:${ACCT}`)!
  row.balance = (Number(row.balance) + amount).toFixed(4)
}
const fundingEvents = (events: DomainEvent[]) => events.filter((event) => event.id.startsWith('billing.account.funding_'))

beforeEach(() => jest.clearAllMocks())

describe('resolveGraceDays (BD3)', () => {
  it('uses the account value, else the organization default, bounded to 0-27', () => {
    expect(resolveGraceDays(null, 3)).toBe(3)
    expect(resolveGraceDays(2, 3)).toBe(2)
    expect(resolveGraceDays(0, 3)).toBe(0)
    expect(resolveGraceDays(undefined, undefined)).toBe(0)
    expect(resolveGraceDays(40, 0)).toBe(27)
  })
})

describe('renewal decision at close (rule 12)', () => {
  it('funded: the next period is reserved, the account stays funded, no event', async () => {
    const { em, acc } = world({ balance: '250.0000' })
    const result = await close(em, acc, '2027-01-05')
    expect(result.status).toBe('success')
    expect(em.fundings).toHaveLength(1)
    expect(em.fundings[0]).toMatchObject({ state: 'funded', graceUntil: null, lastDecisionDate: '2027-01-05', lastTrigger: 'close' })
    expect(openReservations(em)).toEqual([
      expect.objectContaining({ periodStart: '2027-01-05', periodEnd: '2027-02-04', requirement: '100.0000', reserved: '100.0000' }),
    ])
    expect(fundingEvents(result.status === 'failed' ? [] : result.statementEvents)).toEqual([])
  })

  it('shortfall with 0 grace days: graceUntil is the bill date itself, trigger close', async () => {
    const { em, acc } = world({ balance: '100.0000' })
    const result = await close(em, acc, '2027-01-05')
    if (result.status === 'failed') throw new Error(result.errorMessage)
    expect(em.fundings[0]).toMatchObject({
      state: 'grace',
      graceUntil: '2027-01-05',
      unfundedFrom: '2027-01-05',
      lastDecisionDate: '2027-01-05',
      lastTrigger: 'close',
    })
    expect(fundingEvents(result.statementEvents)).toEqual([
      {
        id: FUNDING_EVENTS.graceStarted,
        payload: {
          tenantId: TENANT,
          organizationId: ORG,
          accountId: ACCT,
          trigger: 'close',
          triggerDate: '2027-01-05',
          graceUntil: '2027-01-05',
          requirement: '100.0000',
          reserved: '0.0000',
          shortfall: '100.0000',
        },
      },
    ])
    // The close returns the events; the Bill Run emits them after the chunk commit.
    expect(emitBillingEvent).not.toHaveBeenCalled()
    // The renewal reservation is open for the next period with what the wallet holds.
    expect(openReservations(em)).toEqual([expect.objectContaining({ periodStart: '2027-01-05', reserved: '0.0000' })])
  })

  it('shortfall with 3 grace days: the bill date is the first, graceUntil = 7 Jan', async () => {
    const { em, acc } = world({ balance: '100.0000', renewalGraceDays: 3 })
    await close(em, acc, '2027-01-05')
    expect(em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: '2027-01-07', unfundedFrom: '2027-01-05' })
  })

  it('the account grace days override the organization default', async () => {
    const { em, acc } = world({ balance: '100.0000', renewalGraceDays: 3, acc: account({ renewalGraceDays: 1 }) })
    await close(em, acc, '2027-01-05')
    expect(em.fundings[0]).toMatchObject({ graceUntil: '2027-01-05' })
  })

  it('A4: a lapsed account gets no renewal reservation and stays lapsed; the close still charges the days', async () => {
    const lapsed = fundingRow({ state: 'lapsed', graceUntil: '2027-01-05', unfundedFrom: '2027-01-05', lastDecisionDate: '2027-01-06' })
    const { em, acc } = world({
      balance: '0.0000',
      acc: account({ nextBillDate: new Date('2027-02-05'), lastBillDate: new Date('2027-01-04') }),
      items: [serviceItem({ billedToDate: new Date('2027-01-04') })],
      reservations: [],
      fundings: [lapsed],
    })
    const result = await close(em, acc, '2027-02-05')
    if (result.status === 'failed') throw new Error(result.errorMessage)
    expect(result.cycles).toHaveLength(1)
    expect(em.transactions.some((tx) => tx.type === 'recurring')).toBe(true)
    expect(openReservations(em)).toEqual([])
    expect(lapsed).toMatchObject({ state: 'lapsed', lastDecisionDate: '2027-01-06' })
    expect(fundingEvents(result.statementEvents)).toEqual([])
  })

  it('a grace that ended before the bill date gets no renewal reservation (the check lapses it)', async () => {
    const grace = fundingRow({ state: 'grace', graceUntil: '2027-01-05', unfundedFrom: '2027-01-05', lastDecisionDate: '2027-01-05' })
    const { em, acc } = world({
      balance: '0.0000',
      acc: account({ nextBillDate: new Date('2027-02-05'), lastBillDate: new Date('2027-01-04') }),
      items: [serviceItem({ billedToDate: new Date('2027-01-04') })],
      reservations: [],
      fundings: [grace],
    })
    await close(em, acc, '2027-02-05')
    expect(openReservations(em)).toEqual([])
    expect(grace.state).toBe('grace')
  })

  it('off mode: no funding row, no renewal reservation, no event', async () => {
    const { em, acc } = world({ mode: 'off', balance: '100.0000' })
    const result = await close(em, acc, '2027-01-05')
    if (result.status === 'failed') throw new Error(result.errorMessage)
    expect(em.fundings).toEqual([])
    expect(fundingEvents(result.statementEvents)).toEqual([])
    expect(em.reservations).toEqual([expect.objectContaining({ id: 'res-dec', status: 'open' })])
  })
})

describe('payments during grace (rules 14, 16, 17)', () => {
  async function inGrace(graceDays: number) {
    const w = world({ balance: '100.0000', renewalGraceDays: graceDays })
    await close(w.em, w.acc, '2027-01-05')
    return w
  }

  it('a payment on 7 Jan within a 3-day grace that clears the shortfall restores the account and keeps the 5th', async () => {
    const { em, acc } = await inGrace(3)
    const before = await fundingBeforePayment(em as never, acc as never, '2027-01-07')
    expect(before.events).toEqual([])
    credit(em, 100)
    const after = await fundingAfterPayment(em as never, acc as never, before.row, '2027-01-07')
    expect(after.outcome).toBe('restored')
    expect(after.events).toEqual([
      { id: FUNDING_EVENTS.restored, payload: { tenantId: TENANT, organizationId: ORG, accountId: ACCT, restoredOn: '2027-01-07' } },
    ])
    expect(em.fundings[0]).toMatchObject({ state: 'funded', graceUntil: null, unfundedFrom: null, lastDecisionDate: '2027-01-07', lastTrigger: 'payment' })
    expect((acc.nextBillDate as Date).toISOString().slice(0, 10)).toBe('2027-02-05')
    expect(openReservations(em)).toEqual([expect.objectContaining({ reserved: '100.0000' })])
  })

  it('a payment that does not clear the shortfall keeps the grace', async () => {
    const { em, acc } = await inGrace(3)
    const before = await fundingBeforePayment(em as never, acc as never, '2027-01-07')
    credit(em, 40)
    const after = await fundingAfterPayment(em as never, acc as never, before.row, '2027-01-07')
    expect(after).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: '2027-01-07' })
  })

  it('rule 16: a payment after graceUntil applies the due lapse first, with the shortfall before the payment', async () => {
    const { em, acc } = await inGrace(0)
    const before = await fundingBeforePayment(em as never, acc as never, '2027-01-07')
    expect(before.events).toEqual([
      {
        id: FUNDING_EVENTS.lapsed,
        payload: { tenantId: TENANT, organizationId: ORG, accountId: ACCT, lapsedOn: '2027-01-06', unfundedFrom: '2027-01-05', shortfall: '100.0000' },
      },
    ])
    credit(em, 500)
    // Then rule 18 (Phase 6): the payment covers a full period, so it reactivates.
    const after = await fundingAfterPayment(em as never, acc as never, before.row, '2027-01-07')
    expect(after).toMatchObject({ outcome: 'reactivated', events: [expect.objectContaining({ id: FUNDING_EVENTS.reactivated })] })
    expect(em.fundings[0]).toMatchObject({ state: 'funded', lastDecisionDate: '2027-01-07' })
  })

  it('rule 17: a payment dated before the latest decision is refused before anything is written', async () => {
    const { em, acc } = await inGrace(3)
    await expect(fundingBeforePayment(em as never, acc as never, '2027-01-04')).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({ code: FUNDING_ERROR.beforeLastDecision }),
    })
  })
})

describe('funding check (rule 15, BD9)', () => {
  async function graceUntil5Jan() {
    const w = world({ balance: '100.0000' })
    await close(w.em, w.acc, '2027-01-05')
    return w
  }

  /** The candidate query answers with the account; everything else as the mock does. */
  function withCandidates(em: MockEm, ids: string[]) {
    const original = em.execute.getMockImplementation()!
    em.execute.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM billing_account_funding f')) return ids.map((id) => ({ id }))
      return original(sql, params)
    })
  }

  it('the check on 6 Jan lapses with lapsedOn 6 Jan and unfundedFrom 5 Jan', async () => {
    const { em } = await graceUntil5Jan()
    const result = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-01-06')
    expect(result.outcome).toBe('lapsed')
    expect(result.events).toEqual([
      {
        id: FUNDING_EVENTS.lapsed,
        payload: { tenantId: TENANT, organizationId: ORG, accountId: ACCT, lapsedOn: '2027-01-06', unfundedFrom: '2027-01-05', shortfall: '100.0000' },
      },
    ])
    expect(em.fundings[0]).toMatchObject({ state: 'lapsed', graceUntil: '2027-01-05', unfundedFrom: '2027-01-05', lastDecisionDate: '2027-01-06' })
    expect(em.execute.mock.calls.some(([sql]) => String(sql).includes('pg_advisory_xact_lock'))).toBe(true)
  })

  it('on the last grace day the account is still in grace', async () => {
    const { em } = await graceUntil5Jan()
    const result = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-01-05')
    expect(result).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0].state).toBe('grace')
  })

  it('restores an account that money reached through another credit path', async () => {
    const { em } = await graceUntil5Jan()
    credit(em, 100)
    const result = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-01-06')
    expect(result.outcome).toBe('restored')
    expect(result.events).toEqual([expect.objectContaining({ id: FUNDING_EVENTS.restored, payload: expect.objectContaining({ restoredOn: '2027-01-06' }) })])
  })

  it('skips an account whose due close has not run, and one decided after asOfDate (rule 17)', async () => {
    const { em, acc } = await graceUntil5Jan()
    await expect(checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-02-05')).resolves.toMatchObject({
      outcome: 'skipped',
      reason: 'close_due',
    })
    acc.nextBillDate = new Date('2027-02-05')
    await expect(checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-01-04')).resolves.toMatchObject({
      outcome: 'skipped',
      reason: 'before_last_decision',
    })
    expect(em.fundings[0].state).toBe('grace')
  })

  it('runs per chunk, emits after the chunk commit, and a rerun emits nothing (idempotent)', async () => {
    const { em } = await graceUntil5Jan()
    withCandidates(em, [ACCT])
    const order: string[] = []
    em.transactional.mockImplementation(async (cb: (tem: MockEm) => unknown) => {
      const out = await cb(em)
      order.push('commit')
      return out
    })
    const emitted: DomainEvent[] = []
    const emit = jest.fn(async (events: DomainEvent[]) => {
      order.push(`emit:${events.length}`)
      emitted.push(...events)
    })
    const first = await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06', emit })
    expect(first).toMatchObject({ mode: 'reserve', asOfDate: '2027-01-06', checked: 1, lapsed: 1, restored: 0, skipped: 0, failed: 0 })
    expect(emitted.map((event) => event.id)).toEqual([FUNDING_EVENTS.lapsed])
    // Savepoint commit, chunk commit, then the events.
    expect(order).toEqual(['commit', 'commit', 'emit:1'])

    const second = await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06', emit })
    expect(second).toMatchObject({ checked: 1, lapsed: 0, restored: 0 })
    expect(emitted).toHaveLength(1)
  })

  it('clears the cached account list pages after a chunk that judged an account (spec 2026-12-15 B1)', async () => {
    const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>
    clear.mockClear()
    const { em } = await graceUntil5Jan()
    withCandidates(em, [ACCT])
    const order: string[] = []
    const emit = jest.fn(async () => {
      order.push('emit')
    })
    clear.mockImplementation(async () => {
      order.push('clear')
    })
    const cache = { resolve: jest.fn() }
    await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06', emit, cache })
    expect(clear).toHaveBeenCalledTimes(1)
    expect(clear).toHaveBeenCalledWith(cache, 'billing.account', [scope], 'funding.check')
    expect(order).toEqual(['emit', 'clear'])

    // Nothing to judge: nothing cleared.
    clear.mockClear()
    withCandidates(em, [])
    await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06', emit, cache })
    expect(clear).not.toHaveBeenCalled()
    clear.mockImplementation(async () => undefined)
  })

  it('emits through emitBillingEvent (persistent) by default', async () => {
    const { em } = await graceUntil5Jan()
    withCandidates(em, [ACCT])
    await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06' })
    expect(emitBillingEvent).toHaveBeenCalledWith(
      FUNDING_EVENTS.lapsed,
      expect.objectContaining({ accountId: ACCT, lapsedOn: '2027-01-06' }),
      { persistent: true },
    )
  })

  it('a failing account is counted and its events are not emitted; the others go on', async () => {
    const { em } = await graceUntil5Jan()
    withCandidates(em, ['44444444-4444-4444-8444-444444444444', ACCT])
    const findOne = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (entity: unknown, where: Row, opts?: unknown) => {
      if ((entity as { name?: string }).name === 'BillingAccount' && where.id !== ACCT) throw new Error('boom')
      return findOne(entity, where, opts)
    })
    const emit = jest.fn(async () => undefined)
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06', emit })
    errorSpy.mockRestore()
    expect(result).toMatchObject({ checked: 2, lapsed: 1, failed: 1 })
    expect(result.details).toEqual([{ accountId: '44444444-4444-4444-8444-444444444444', outcome: 'failed', reason: 'error' }])
  })

  it('off mode: nothing is read or written', async () => {
    const { em } = world({ mode: 'off' })
    const result = await runFundingCheck(em as never, scope, { asOfDate: '2027-01-06' })
    expect(result).toMatchObject({ mode: 'off', checked: 0, lapsed: 0, restored: 0, skipped: 0 })
    expect(em.execute).not.toHaveBeenCalled()
    expect(em.fundings).toEqual([])
  })

  it('refuses an asOfDate after today without allowFutureProcessingDates (BD8)', async () => {
    const { em } = world()
    const settingsLookup = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (entity: unknown, where: Row, opts?: unknown) => {
      const row = await settingsLookup(entity, where, opts)
      return (entity as { name?: string }).name === 'BillingSettings' ? { ...(row as Row), allowFutureProcessingDates: false } : row
    })
    await expect(
      runFundingCheck(em as never, scope, { asOfDate: '2027-01-06', now: new Date('2026-12-10T10:00:00Z') }),
    ).rejects.toMatchObject({ status: 422 })
  })
})

describe('first activation (rule 13, BD4)', () => {
  /** Never closed; first item from 20 Dec; first close 5 Jan. */
  it('unfunded: installation grace from the activation date, trigger activation', async () => {
    const { em } = newAccount({ installationGraceDays: 10 })
    const result = await checkAccountFunding(em as never, scope, graceSettings(0, 10), ACCT, '2026-12-21')
    expect(result.outcome).toBe('grace_started')
    expect(result.events).toEqual([
      {
        id: FUNDING_EVENTS.graceStarted,
        payload: expect.objectContaining({
          accountId: ACCT,
          trigger: 'activation',
          triggerDate: '2026-12-20',
          graceUntil: '2026-12-29',
          reserved: '0.0000',
        }),
      },
    ])
    expect(em.fundings[0]).toMatchObject({ state: 'grace', unfundedFrom: '2026-12-20', lastTrigger: 'activation' })
    expect(openReservations(em)).toHaveLength(1)
  })

  it('funded: the account is funded, no event', async () => {
    const { em, acc } = newAccount({ balance: '1000.0000' })
    const decision = await decideActivation(em as never, acc as never, graceSettings(), null, '2026-12-21')
    expect(decision).toMatchObject({ outcome: 'funded', events: [] })
    expect(em.fundings[0]).toMatchObject({ state: 'funded', lastDecisionDate: '2026-12-20' })
  })

  it('a backdated activation past its grace lapses at the next check (both events, once)', async () => {
    const { em } = newAccount()
    const result = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-01-03')
    expect(result.outcome).toBe('lapsed')
    expect(result.events.map((event) => [event.id, event.payload.trigger ?? null, event.payload.lapsedOn ?? null])).toEqual([
      [FUNDING_EVENTS.graceStarted, 'activation', null],
      [FUNDING_EVENTS.lapsed, null, '2026-12-21'],
    ])
    const rerun = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2027-01-03')
    expect(rerun).toMatchObject({ outcome: 'unchanged', events: [] })
  })

  it('an item that starts after asOfDate is not an activation yet', async () => {
    const { em } = newAccount()
    const result = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2026-12-19')
    expect(result).toMatchObject({ outcome: 'not_started', events: [] })
    expect(em.fundings).toEqual([])
  })

  it('an account already billed before reserve mode waits for its next close instead', async () => {
    const { em } = world({ balance: '0.0000', reservations: [] })
    const result = await checkAccountFunding(em as never, scope, graceSettings(), ACCT, '2026-12-21')
    expect(result).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings).toEqual([])
  })

  it('the first close of a never-decided account takes the activation decision, then the renewal', async () => {
    const { em, acc } = newAccount({ installationGraceDays: 27 })
    const result = await close(em, acc, '2027-01-05')
    if (result.status === 'failed') throw new Error(result.errorMessage)
    const events = fundingEvents(result.statementEvents)
    expect(events.map((event) => event.payload.trigger)).toEqual(['activation'])
    // Still within the installation grace: the renewal keeps it, no second grace.
    expect(em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: '2027-01-15', unfundedFrom: '2026-12-20' })
  })
})

describe('GET funding read model', () => {
  it('returns the stored state, graceUntil, unfundedFrom and the amount needed', async () => {
    const w = world({ balance: '100.0000', renewalGraceDays: 3 })
    await close(w.em, w.acc, '2027-01-05')
    const view = await readFundingState(w.em as never, w.acc as never, { prepaidFundingMode: 'reserve' })
    expect(view).toMatchObject({
      mode: 'reserve',
      state: 'grace',
      graceUntil: '2027-01-07',
      unfundedFrom: '2027-01-05',
      lastDecisionDate: '2027-01-05',
      amountNeeded: '100.0000',
    })
  })

  describe('grace days left (Walix iteration 3, B2)', () => {
    const inGrace = (overrides: Row = {}) =>
      world({
        balance: '0.0000',
        fundings: [fundingRow({ state: 'grace', graceUntil: '2027-01-08', unfundedFrom: '2027-01-05', lastDecisionDate: '2027-01-05', ...overrides })],
      })
    const read = (w: ReturnType<typeof world>, now: string) =>
      readFundingState(w.em as never, w.acc as never, { prepaidFundingMode: 'reserve' }, { now: new Date(now) })

    it.each([
      ['two days before', '2027-01-06T12:00:00Z', 2],
      ['the last second before the last day (UTC)', '2027-01-07T23:59:59Z', 1],
      ['the last day', '2027-01-08T00:00:00Z', 0],
      ['the day after, before the funding check', '2027-01-09T00:00:00Z', -1],
    ])('%s', async (_label, now, days) => {
      await expect(read(inGrace(), now)).resolves.toMatchObject({ state: 'grace', graceDaysLeft: days, expectedGraceUntil: null })
    })

    it('counts from the latest decision day when that is after today (demo processing dates)', async () => {
      await expect(read(inGrace({ lastDecisionDate: '2027-01-07' }), '2026-12-15T10:00:00Z')).resolves.toMatchObject({ graceDaysLeft: 1 })
    })

    it('is null outside grace', async () => {
      const w = world({ fundings: [fundingRow({ state: 'funded' })] })
      await expect(read(w, '2027-01-06T12:00:00Z')).resolves.toMatchObject({ state: 'funded', graceDaysLeft: null, expectedGraceUntil: null })
    })
  })

  describe('expected end of grace (Walix iteration 3, D1)', () => {
    const read = (w: { em: MockEm; acc: Row }, installation = 0) =>
      readFundingState(w.em as never, w.acc as never, { prepaidFundingMode: 'reserve', ...graceSettings(0, installation) }, { now: new Date('2026-12-15T10:00:00Z') })

    it('is the first billable item start plus the installation grace: own value, else the default', async () => {
      await expect(read(newAccount({ ownInstallationGraceDays: 2 }), 5)).resolves.toMatchObject({ state: null, expectedGraceUntil: '2026-12-21', graceDaysLeft: null })
      await expect(read(newAccount(), 5)).resolves.toMatchObject({ expectedGraceUntil: '2026-12-24' })
    })

    it('matches the date the activation decision then stores', async () => {
      const w = newAccount({ ownInstallationGraceDays: 3 })
      const { expectedGraceUntil } = await read(w)
      await checkAccountFunding(w.em as never, scope, graceSettings(), ACCT, '2026-12-20')
      expect(w.em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: expectedGraceUntil })
    })

    it('is null for an account closed before, and without a billable item', async () => {
      await expect(read(world({ balance: '0.0000', reservations: [] }), 5)).resolves.toMatchObject({ expectedGraceUntil: null })
      const empty = world({ balance: '0.0000', acc: account({ lastBillDate: null }), items: [], reservations: [] })
      await expect(read(empty, 5)).resolves.toMatchObject({ state: 'not_started', expectedGraceUntil: null })
    })
  })

  it('off mode: every funding field is null', async () => {
    const { em, acc } = world({ mode: 'off' })
    await expect(readFundingState(em as never, acc as never, { prepaidFundingMode: 'off' })).resolves.toMatchObject({
      mode: 'off',
      state: null,
      graceUntil: null,
      unfundedFrom: null,
      lastDecisionDate: null,
      amountNeeded: null,
    })
  })
})

describe('installation grace on a short increase (Walix iteration 4)', () => {
  /** Funded through 4 Jan with 100 held of a balance of 100; a service added on 20 Dec needs 60 more. */
  async function shortIncrease(opts: { installationGraceDays?: number; ownInstallationGraceDays?: number | null; funding?: Row; graceFrom?: string } = {}) {
    const { em, acc } = world({
      installationGraceDays: opts.installationGraceDays ?? 2,
      acc: account({ installationGraceDays: opts.ownInstallationGraceDays ?? null }),
      fundings: [fundingRow(opts.funding)],
    })
    const result = await increaseReservation(em as never, acc as never, {
      amount: 60,
      reason: 'Added service',
      idempotencyKey: 'k-add',
      allowShortfall: true,
    })
    const decision = await graceOnShortIncrease(em as never, acc as never, graceSettings(6, opts.installationGraceDays ?? 2), {
      idempotencyKey: 'k-add',
      graceFrom: opts.graceFrom ?? '2026-12-20',
      asOf: '2026-12-20',
    })
    return { em, acc, result, decision }
  }

  it('accepts the increase short: the requirement grows, the wallet holds what it has', async () => {
    const { result, em } = await shortIncrease()
    expect(result).toMatchObject({ requirement: '160.0000', reserved: '100.0000', shortfall: '60.0000', available: '0.0000' })
    expect(openReservations(em)[0].increases).toEqual([expect.objectContaining({ key: 'k-add', amount: '60.0000', released: false })])
  })

  it('starts installation grace from the change day with the installation grace days, and records it on the increase', async () => {
    const { decision, em } = await shortIncrease()
    expect(decision.outcome).toBe('grace_started')
    expect(em.fundings[0]).toMatchObject({
      state: 'grace',
      graceUntil: '2026-12-21',
      unfundedFrom: '2026-12-20',
      lastDecisionDate: '2026-12-20',
      lastTrigger: 'activation',
    })
    expect(fundingEvents(decision.events)).toEqual([
      expect.objectContaining({
        id: FUNDING_EVENTS.graceStarted,
        payload: expect.objectContaining({ trigger: 'activation', triggerDate: '2026-12-20', graceUntil: '2026-12-21', shortfall: '60.0000' }),
      }),
    ])
    expect((openReservations(em)[0].increases as Row[])[0].graceKey).toBe('grace:activation:2026-12-20')
  })

  it("uses the account's own installation grace days over the organization default", async () => {
    const { em } = await shortIncrease({ installationGraceDays: 2, ownInstallationGraceDays: 5 })
    expect(em.fundings[0].graceUntil).toBe('2026-12-24')
  })

  it('never dates the grace before the latest decision (rule 17)', async () => {
    const { em } = await shortIncrease({ graceFrom: '2026-12-01' })
    expect(em.fundings[0]).toMatchObject({ unfundedFrom: '2026-12-05', graceUntil: '2026-12-06' })
  })

  it('a change effective later is decided today: a payment before it is not refused (rule 17)', async () => {
    const { em } = await shortIncrease({ graceFrom: '2026-12-28' })
    expect(em.fundings[0]).toMatchObject({ unfundedFrom: '2026-12-28', graceUntil: '2026-12-29', lastDecisionDate: '2026-12-20' })
  })

  it('an account closed before the switch to reserve, with no decision yet, enters grace too', async () => {
    const { em, acc } = world({ installationGraceDays: 2 })
    await increaseReservation(em as never, acc as never, { amount: 60, reason: 'Added service', idempotencyKey: 'k-add', allowShortfall: true })
    const decision = await graceOnShortIncrease(em as never, acc as never, graceSettings(6, 2), { idempotencyKey: 'k-add', graceFrom: '2026-12-20', asOf: '2026-12-20' })
    expect(decision.outcome).toBe('grace_started')
    expect(em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: '2026-12-21' })
  })

  it('an account never closed and not decided yet is left to the activation decision (rule 13)', async () => {
    const { em, acc } = world({ acc: account({ lastBillDate: null }) })
    await increaseReservation(em as never, acc as never, { amount: 60, reason: 'Added service', idempotencyKey: 'k-add', allowShortfall: true })
    const decision = await graceOnShortIncrease(em as never, acc as never, graceSettings(6, 2), { idempotencyKey: 'k-add', graceFrom: '2026-12-20', asOf: '2026-12-20' })
    expect(decision).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings).toEqual([])
  })

  it('an account already in grace keeps its running grace', async () => {
    const { decision, em } = await shortIncrease({ funding: { state: 'grace', graceUntil: '2026-12-08', unfundedFrom: '2026-12-05' } })
    expect(decision).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0].graceUntil).toBe('2026-12-08')
  })

  it('releasing the increase ends the grace it started, on its start day', async () => {
    const { em, acc } = await shortIncrease()
    await releaseReservationIncrease(em as never, acc as never, 'k-add')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-add')
    expect(ended.outcome).toBe('restored')
    expect(em.fundings[0]).toMatchObject({ state: 'funded', graceUntil: null, unfundedFrom: null, lastDecisionDate: '2026-12-20' })
    expect(fundingEvents(ended.events)).toEqual([
      expect.objectContaining({ id: FUNDING_EVENTS.restored, payload: expect.objectContaining({ restoredOn: '2026-12-20' }) }),
    ])
  })

  it('releasing a later-effective increase restores on the grace decision day, not on the future change day', async () => {
    const { em, acc } = await shortIncrease({ graceFrom: '2026-12-28' })
    await releaseReservationIncrease(em as never, acc as never, 'k-add')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-add')
    expect(ended.outcome).toBe('restored')
    expect(em.fundings[0]).toMatchObject({ state: 'funded', lastDecisionDate: '2026-12-20' })
    expect(fundingEvents(ended.events)).toEqual([
      expect.objectContaining({ id: FUNDING_EVENTS.restored, payload: expect.objectContaining({ restoredOn: '2026-12-20' }) }),
    ])
  })

  it('a later decision is kept: a release after a lapse does not restore', async () => {
    const { em, acc } = await shortIncrease()
    em.fundings[0].lastTransitionKey = 'lapsed:funding_check:2026-12-23'
    await releaseReservationIncrease(em as never, acc as never, 'k-add')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-add')
    expect(ended.outcome).toBe('unchanged')
    expect(em.fundings[0].state).toBe('grace')
  })

  it('a payment that covers the shortfall restores the account (rule 14)', async () => {
    const { em, acc } = await shortIncrease()
    credit(em, 60)
    const after = await fundingAfterPayment(em as never, acc as never, em.fundings[0] as never, '2026-12-21')
    expect(after.outcome).toBe('restored')
  })

  it('the funding check lapses it the day after graceUntil when still short', async () => {
    const { em } = await shortIncrease()
    const result = await checkAccountFunding(em as never, scope, graceSettings(6, 2), ACCT, '2026-12-22')
    expect(result.outcome).toBe('lapsed')
  })
})

describe('installation grace on a short increase: edge cases (Walix iteration 4)', () => {
  const short = (em: MockEm, acc: Row, key: string, amount = 60) =>
    increaseReservation(em as never, acc as never, { amount, reason: 'Added service', idempotencyKey: key, allowShortfall: true })
  const decide = (em: MockEm, acc: Row, key: string) =>
    graceOnShortIncrease(em as never, acc as never, graceSettings(6, 2), { idempotencyKey: key, graceFrom: '2026-12-20', asOf: '2026-12-20' })
  const increasesOf = (em: MockEm) => openReservations(em)[0].increases as Row[]

  it('a lapsed account stays lapsed: no grace, no event, no grace key on the increase', async () => {
    const lapsed = fundingRow({ state: 'lapsed', graceUntil: '2026-12-08', unfundedFrom: '2026-12-05', lastDecisionDate: '2026-12-09' })
    const { em, acc } = world({ fundings: [lapsed] })
    await short(em, acc, 'k-add')
    const decision = await decide(em, acc, 'k-add')
    expect(decision).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0]).toMatchObject({ state: 'lapsed', graceUntil: '2026-12-08', lastDecisionDate: '2026-12-09' })
    expect(increasesOf(em)[0].graceKey).toBeUndefined()
  })

  it('no open reservation: nothing to judge, the account stays funded', async () => {
    const { em, acc } = world({ fundings: [fundingRow()], reservations: [] })
    const decision = await decide(em, acc, 'k-add')
    expect(decision).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0].state).toBe('funded')
  })

  it('an increase the wallet covers starts no grace even with allowShortfall', async () => {
    const { em, acc } = world({ balance: '200.0000', fundings: [fundingRow()] })
    const result = await short(em, acc, 'k-add')
    expect(result).toMatchObject({ requirement: '160.0000', reserved: '160.0000', shortfall: '0.0000' })
    const decision = await decide(em, acc, 'k-add')
    expect(decision).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0].state).toBe('funded')
    expect(increasesOf(em)[0].graceKey).toBeUndefined()
  })

  it('a second short increase during grace records no grace key; releasing it does not end the grace', async () => {
    const { em, acc } = world({ installationGraceDays: 2, fundings: [fundingRow()] })
    await short(em, acc, 'k-1')
    expect((await decide(em, acc, 'k-1')).outcome).toBe('grace_started')
    await short(em, acc, 'k-2', 30)
    expect((await decide(em, acc, 'k-2')).outcome).toBe('unchanged')
    expect(increasesOf(em).find((entry) => entry.key === 'k-2')!.graceKey).toBeUndefined()
    await releaseReservationIncrease(em as never, acc as never, 'k-2')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-2')
    expect(ended).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0].state).toBe('grace')
  })

  it('releasing the grace-starting increase keeps the grace while another short increase still leaves a shortfall', async () => {
    const { em, acc } = world({ installationGraceDays: 2, fundings: [fundingRow()] })
    await short(em, acc, 'k-1')
    await decide(em, acc, 'k-1')
    await short(em, acc, 'k-2', 30)
    await decide(em, acc, 'k-2')
    await releaseReservationIncrease(em as never, acc as never, 'k-1')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-1')
    expect(ended).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: '2026-12-21' })
  })

  it('releasing an increase that started no grace leaves a renewal grace alone', async () => {
    const renewal = fundingRow({ state: 'grace', graceUntil: '2026-12-08', unfundedFrom: '2026-12-05', lastTransitionKey: 'grace:close:2026-12-05' })
    const { em, acc } = world({ balance: '200.0000', fundings: [renewal] })
    await increaseReservation(em as never, acc as never, { amount: 30, reason: 'Upgrade', idempotencyKey: 'k-plain' })
    await releaseReservationIncrease(em as never, acc as never, 'k-plain')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-plain')
    expect(ended).toMatchObject({ outcome: 'unchanged', events: [] })
    expect(em.fundings[0]).toMatchObject({ state: 'grace', graceUntil: '2026-12-08' })
  })

  it('no funding row: releasing ends nothing', async () => {
    const { em, acc } = world({ balance: '200.0000' })
    await increaseReservation(em as never, acc as never, { amount: 30, reason: 'Upgrade', idempotencyKey: 'k-plain' })
    await releaseReservationIncrease(em as never, acc as never, 'k-plain')
    const ended = await endGraceOfReleasedIncrease(em as never, acc as never, 'k-plain')
    expect(ended).toMatchObject({ row: null, outcome: 'unchanged', events: [] })
  })
})
