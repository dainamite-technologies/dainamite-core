/**
 * `billing.accounts.modify_grace` (Walix iteration 5, item 3): the running
 * grace and the renewal grace of the following periods, in one step.
 */
jest.mock('../../lib/accountLock', () => ({
  lockAccountInTransaction: jest.fn(async () => undefined),
  withAccountLock: jest.fn(async (em: unknown, _scope: unknown, fn: (tem: unknown) => Promise<unknown>) => fn(em)),
}))
jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))
jest.mock('../../lib/crudListCache', () => ({
  ...jest.requireActual('../../lib/crudListCache'),
  invalidateBillingListCache: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { modifyGraceCommand } from '../../commands/modifyGrace'
import { billingModifyGraceSchema } from '../../data/validators'
import { emitBillingEvent } from '../../events'
import { withAccountLock } from '../../lib/accountLock'
import { invalidateBillingListCache } from '../../lib/crudListCache'
import { toIsoDate } from '../../lib/dateOnly'
import { createPrepaidMockEm } from '../helpers/prepaidMockEm'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCT = '33333333-3333-4333-8333-333333333333'
const base = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

/** The doc's example: unfunded since 16 Jan with 6 days of grace, decided early by a run on a future date. */
function env(opts: { balance?: string; funding?: Row; account?: Row; mode?: 'off' | 'reserve' } = {}) {
  const account: Row = {
    id: ACCT,
    ...base,
    currencyCode: 'EUR',
    billingMode: 'prepaid',
    billCycle: 'monthly',
    billCycleInterval: 1,
    billCycleDay: '16',
    nextBillDate: new Date('2027-02-16'),
    lastBillDate: new Date('2027-01-15'),
    creditLimit: '0',
    renewalGraceDays: 6,
    ...opts.account,
  }
  const funding: Row = {
    id: 'fund-1',
    ...base,
    billAccountId: ACCT,
    state: 'grace',
    graceUntil: '2027-01-22',
    unfundedFrom: '2027-01-16',
    lastDecisionDate: '2027-01-16',
    lastTrigger: 'close',
    lastTransitionKey: null,
    ...opts.funding,
  }
  const em = createPrepaidMockEm({
    account,
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance ?? '0.0000' },
    reservations: [
      {
        id: 'res-1',
        ...base,
        billAccountId: ACCT,
        periodStart: '2027-01-16',
        periodEnd: '2027-02-15',
        requirement: '100.0000',
        reserved: '0.0000',
        status: 'open',
        increases: [],
      },
    ],
    fundings: [funding],
    configs: { 'prepaid.funding_mode': opts.mode ?? 'reserve' },
  })
  const ctx = { container: { resolve: jest.fn(() => em) }, auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } }
  const run = (body: Row) => modifyGraceCommand.execute({ ...base, accountId: ACCT, ...body } as never, ctx as never)
  return { account, funding, run }
}

async function refusal(promise: unknown): Promise<{ status: number; code: unknown; params: unknown }> {
  try {
    await promise
  } catch (err) {
    if (err instanceof CrudHttpError) {
      const body = err.body as Row
      return { status: err.status, code: body.code, params: body.params }
    }
    throw err
  }
  throw new Error('expected a refusal')
}

const eventIds = () => (emitBillingEvent as jest.Mock).mock.calls.map((call) => call[0])

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers({ now: new Date('2026-12-28T10:00:00Z'), doNotFake: ['setImmediate', 'nextTick'] })
})
afterEach(() => jest.useRealTimers())

describe('the running grace', () => {
  it('moves the last day only: the state, the decision date and the renewal days stay', async () => {
    const { account, funding, run } = env()
    const result = await run({ graceUntil: '2027-01-18', expectedGraceUntil: '2027-01-22' })
    expect(result).toEqual({ state: 'grace', graceUntil: '2027-01-18', renewalGraceDays: 6, outcome: 'grace_changed' })
    expect(funding).toMatchObject({ state: 'grace', lastDecisionDate: '2027-01-16', lastTrigger: 'close' })
    expect(account.renewalGraceDays).toBe(6)
    expect(eventIds()).toEqual(['billing.account.funding_grace_changed'])
    expect((emitBillingEvent as jest.Mock).mock.calls[0][1]).toMatchObject({
      accountId: ACCT,
      previousGraceUntil: '2027-01-22',
      graceUntil: '2027-01-18',
      userId: 'user-1',
    })
    expect(withAccountLock).toHaveBeenCalled()
    expect(invalidateBillingListCache).toHaveBeenCalled()
  })

  it('asks for a confirmation when the last day has passed, and changes nothing until then', async () => {
    jest.setSystemTime(new Date('2027-01-20T10:00:00Z'))
    const { funding, run } = env()
    expect(await refusal(run({ graceUntil: '2027-01-18', renewalGraceDays: 2 }))).toEqual({
      status: 409,
      code: 'billing.funding.grace_end_passed',
      params: { graceUntil: '2027-01-18', lapsedOn: '2027-01-19' },
    })
    expect(funding).toMatchObject({ state: 'grace', graceUntil: '2027-01-22' })
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })

  it('suspends the account from the day after a confirmed passed day', async () => {
    jest.setSystemTime(new Date('2027-01-20T10:00:00Z'))
    const { funding, run } = env()
    const result = await run({ graceUntil: '2027-01-18', confirmLapse: true })
    expect(result).toMatchObject({ state: 'lapsed', outcome: 'lapsed' })
    expect(funding.state).toBe('lapsed')
    expect(eventIds()).toEqual(['billing.account.funding_grace_changed', 'billing.account.funding_lapsed'])
    expect((emitBillingEvent as jest.Mock).mock.calls[1][1]).toMatchObject({ accountId: ACCT, lapsedOn: '2027-01-19' })
  })

  it('restores instead of suspending when the wallet covers the period by now', async () => {
    jest.setSystemTime(new Date('2027-01-20T10:00:00Z'))
    const { funding, run } = env({ balance: '100.0000' })
    expect(await run({ graceUntil: '2027-01-18', confirmLapse: true })).toMatchObject({ state: 'funded', outcome: 'restored' })
    expect(funding.state).toBe('funded')
  })

  it('today is still a grace day: no confirmation', async () => {
    jest.setSystemTime(new Date('2027-01-18T23:00:00Z'))
    expect(await env().run({ graceUntil: '2027-01-18' })).toMatchObject({ state: 'grace', outcome: 'grace_changed' })
  })

  it.each(['2027-01-15', '2027-02-13'])('refuses a day outside the 27 days of the period: %s', async (graceUntil) => {
    expect(await refusal(env().run({ graceUntil }))).toEqual({
      status: 422,
      code: 'billing.funding.grace_out_of_range',
      params: { from: '2027-01-16', to: '2027-02-12' },
    })
  })

  it('refuses when the grace changed since it was read, or no longer runs', async () => {
    expect(await refusal(env().run({ graceUntil: '2027-01-18', expectedGraceUntil: '2027-01-21' }))).toMatchObject({
      status: 409,
      code: 'billing.funding.grace_changed',
    })
    for (const state of ['funded', 'lapsed']) {
      expect(await refusal(env({ funding: { state } }).run({ graceUntil: '2027-01-18' }))).toMatchObject({
        status: 409,
        code: 'billing.funding.not_in_grace',
      })
    }
  })
})

describe('the following periods', () => {
  it('changes the account field and leaves the running grace alone', async () => {
    const { account, funding, run } = env()
    expect(await run({ renewalGraceDays: 2 })).toEqual({
      state: 'grace',
      graceUntil: '2027-01-22',
      renewalGraceDays: 2,
      outcome: 'unchanged',
    })
    expect(account.renewalGraceDays).toBe(2)
    expect(toIsoDate(funding.graceUntil as string)).toBe('2027-01-22')
    expect(emitBillingEvent).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).toHaveBeenCalledTimes(1)
  })

  it('works on a funded account, and null returns to the organization default', async () => {
    const { account, run } = env({ funding: { state: 'funded', graceUntil: null, unfundedFrom: null } })
    await run({ renewalGraceDays: null })
    expect(account.renewalGraceDays).toBeNull()
  })

  it('writes nothing when nothing changes', async () => {
    await env().run({ graceUntil: '2027-01-22', renewalGraceDays: 6 })
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(invalidateBillingListCache).not.toHaveBeenCalled()
  })
})

it('is refused in off mode and for a postpaid account', async () => {
  expect(await refusal(env({ mode: 'off' }).run({ renewalGraceDays: 2 }))).toMatchObject({ code: 'billing.reservation.mode_off' })
  expect(await refusal(env({ account: { billingMode: 'postpaid' } }).run({ renewalGraceDays: 2 }))).toMatchObject({
    code: 'billing.reservation.not_prepaid',
  })
})

it('validates the grace days and the day', () => {
  const valid = (body: Row) => billingModifyGraceSchema.safeParse({ ...base, accountId: ACCT, ...body }).success
  expect(valid({ renewalGraceDays: 27 })).toBe(true)
  expect(valid({ renewalGraceDays: 28 })).toBe(false)
  expect(valid({ renewalGraceDays: 1.5 })).toBe(false)
  expect(valid({ graceUntil: '2027-02-30' })).toBe(false)
})
