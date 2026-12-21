/**
 * Reservation commands and settings (spec 2026-12-10, UC-B2):
 * `billing.reservations.increase` / `release_increase` only in `reserve`
 * mode and only on prepaid accounts, serialized by the account lock (two
 * concurrent increases can never reserve more than the wallet holds), and
 * the `prepaidFundingMode` setting (default off, leaving it releases the
 * open reservations).
 */

// The real lock is a Postgres advisory lock; here it is a FIFO mutex per
// account key, so the commands interleave exactly as the database would let them.
jest.mock('../../lib/accountLock', () => {
  const tails = new Map<string, Promise<void>>()
  return {
    lockAccountInTransaction: jest.fn(async () => undefined),
    withAccountLock: jest.fn(async (em: unknown, scope: { tenantId: string; billAccountId: string }, fn: (tem: unknown) => Promise<unknown>) => {
      const key = `${scope.tenantId}:${scope.billAccountId}`
      const previous = tails.get(key) ?? Promise.resolve()
      let release!: () => void
      const mine = new Promise<void>((resolve) => {
        release = resolve
      })
      tails.set(key, previous.then(() => mine))
      await previous
      try {
        // Yield inside the lock so an unserialized caller would interleave here.
        await new Promise((resolve) => setImmediate(resolve))
        return await fn(em)
      } finally {
        release()
      }
    }),
  }
})

jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))
jest.mock('../../lib/crudListCache', () => ({
  ...jest.requireActual('../../lib/crudListCache'),
  invalidateBillingListCache: jest.fn(async () => undefined),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { emitBillingEvent } from '../../events'
import { invalidateBillingListCache } from '../../lib/crudListCache'
import { increaseReservationCommand, releaseReservationIncreaseCommand } from '../../commands/reservations'
import { updateSettingsCommand } from '../../commands/settings'
import { billingReservationIncreaseSchema, billingSettingsUpdateSchema } from '../../data/validators'
import { BILLING_SETTINGS_DEFAULTS, serializeBillingSettings } from '../../lib/billingSettings'
import { withAccountLock } from '../../lib/accountLock'
import { createPrepaidMockEm, type MockEm } from '../helpers/prepaidMockEm'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCT = '33333333-3333-4333-8333-333333333333'
const base = { tenantId: TENANT, organizationId: ORG }

type Row = Record<string, unknown>

function account(overrides: Row = {}): Row {
  return {
    id: ACCT,
    ...base,
    currencyCode: 'EUR',
    billingMode: 'prepaid',
    billCycle: 'monthly',
    nextBillDate: new Date('2026-06-01'),
    lastBillDate: new Date('2026-04-30'),
    creditLimit: '0',
    ...overrides,
  }
}

function openRow(overrides: Row = {}): Row {
  return {
    id: 'res-1',
    ...base,
    billAccountId: ACCT,
    periodStart: '2026-05-01',
    periodEnd: '2026-05-31',
    requirement: '100.0000',
    reserved: '100.0000',
    status: 'open',
    increases: [],
    ...overrides,
  }
}

function env(opts: { mode?: 'off' | 'reserve'; account?: Row | null; balance?: string; reservations?: Row[]; fundings?: Row[] } = {}) {
  const em = createPrepaidMockEm({
    account: opts.account === undefined ? account() : opts.account,
    balance: { tenantId: TENANT, billAccountId: ACCT, balance: opts.balance ?? '150.0000' },
    reservations: opts.reservations ?? [openRow()],
    fundings: opts.fundings,
    configs: { 'prepaid.funding_mode': opts.mode ?? 'reserve', 'prepaid.installation_grace_days': 2 },
  })
  const ctx = { container: { resolve: jest.fn(() => em) }, auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } }
  return { em, ctx }
}

const increase = (amount: number, idempotencyKey: string) => ({ ...base, accountId: ACCT, amount, reason: 'Upgrade', idempotencyKey })

async function codeOf(promise: unknown): Promise<string> {
  try {
    await promise
  } catch (err) {
    if (err instanceof CrudHttpError) return String((err.body as Record<string, unknown>).code)
    throw err
  }
  return 'ok'
}

beforeEach(() => jest.clearAllMocks())

describe('billing.reservations.increase', () => {
  it('runs under the account lock and returns the new figures', async () => {
    const { em, ctx } = env()
    const result = await increaseReservationCommand.execute(increase(30, 'k-1') as never, ctx as never)
    expect(result).toMatchObject({ reserved: '130.0000', available: '20.0000', shortfall: '0.0000', replayed: false })
    expect(withAccountLock).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, billAccountId: ACCT }, expect.any(Function))
    expect(em.reservations[0].reserved).toBe('130.0000')
  })

  it('two concurrent increases that together exceed available: exactly one succeeds', async () => {
    const { em, ctx } = env({ balance: '150.0000' })
    // Database-like isolation: each read gets its own copy of the row (written
    // back on flush) and every statement yields, so callers that are not
    // serialized would both see reserved = 100 and both pass the check.
    const stored = em.reservations[0]
    const copies: Row[] = []
    const findOne = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (entity: unknown, where: Row, opts?: unknown) => {
      const found = (await findOne(entity, where, opts)) as Row | null
      if (found !== stored) return found
      const copy = { ...stored, increases: [...(stored.increases as unknown[])] }
      copies.push(copy)
      return copy
    })
    const execute = em.execute.getMockImplementation()!
    em.execute.mockImplementation(async (sql: string, params?: unknown[]) => {
      await new Promise((resolve) => setImmediate(resolve))
      return execute(sql, params)
    })
    em.flush.mockImplementation(async () => {
      for (const copy of copies.splice(0)) Object.assign(stored, copy)
    })
    // available = 150 - 100 = 50; each asks for 40.
    const outcomes = await Promise.all([
      codeOf(increaseReservationCommand.execute(increase(40, 'a') as never, ctx as never)),
      codeOf(increaseReservationCommand.execute(increase(40, 'b') as never, ctx as never)),
    ])
    expect(outcomes.sort()).toEqual(['billing.reservation.insufficient_funds', 'ok'])
    expect(em.reservations[0]).toMatchObject({ reserved: '140.0000', requirement: '140.0000' })
    expect((em.reservations[0].increases as unknown[]).length).toBe(1)
    // Serialized: the second caller reads the balance row only after the first one wrote.
    const balanceLocks = em.execute.mock.calls
      .map((call, index) => ({ sql: String(call[0]), order: em.execute.mock.invocationCallOrder[index] }))
      .filter((call) => call.sql.includes('FOR UPDATE'))
      .map((call) => call.order)
    const firstWrite = Math.min(...em.flush.mock.invocationCallOrder)
    expect(balanceLocks).toHaveLength(2)
    expect(balanceLocks[0]).toBeLessThan(firstWrite)
    expect(balanceLocks[1]).toBeGreaterThan(firstWrite)
  })

  it('concurrent replays of one key reserve once', async () => {
    const { em, ctx } = env()
    const results = await Promise.all([
      increaseReservationCommand.execute(increase(20, 'same') as never, ctx as never),
      increaseReservationCommand.execute(increase(20, 'same') as never, ctx as never),
    ])
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true])
    expect(results[0].reserved).toBe(results[1].reserved)
    expect(em.reservations[0].reserved).toBe('120.0000')
  })

  it('refuses in off mode (409 mode_off) and writes nothing', async () => {
    const { em, ctx } = env({ mode: 'off' })
    expect(await codeOf(increaseReservationCommand.execute(increase(10, 'k') as never, ctx as never))).toBe('billing.reservation.mode_off')
    expect(withAccountLock).not.toHaveBeenCalled()
    expect(em.reservations[0].reserved).toBe('100.0000')
  })

  it('refuses a postpaid account (409) and a missing one (404)', async () => {
    const postpaid = env({ account: account({ billingMode: 'postpaid' }) })
    expect(await codeOf(increaseReservationCommand.execute(increase(10, 'k') as never, postpaid.ctx as never))).toBe(
      'billing.reservation.not_prepaid',
    )
    const missing = env({ account: null })
    expect(await codeOf(increaseReservationCommand.execute(increase(10, 'k') as never, missing.ctx as never))).toBe(
      'billing.reservation.account_missing',
    )
  })

  it('validates the body', () => {
    expect(billingReservationIncreaseSchema.safeParse(increase(10, 'k')).success).toBe(true)
    expect(billingReservationIncreaseSchema.safeParse(increase(0, 'k')).success).toBe(false)
    expect(billingReservationIncreaseSchema.safeParse(increase(10, '')).success).toBe(false)
    expect(billingReservationIncreaseSchema.safeParse({ ...increase(10, 'k'), reason: ' ' }).success).toBe(false)
  })
})

describe('billing.reservations.release_increase', () => {
  it('undoes an increase once, under the account lock', async () => {
    const { em, ctx } = env()
    await increaseReservationCommand.execute(increase(30, 'k-1') as never, ctx as never)
    const input = { ...base, accountId: ACCT, idempotencyKey: 'k-1' }
    const first = await releaseReservationIncreaseCommand.execute(input as never, ctx as never)
    const second = await releaseReservationIncreaseCommand.execute(input as never, ctx as never)
    expect(first).toMatchObject({ reserved: '100.0000', replayed: false, released: true })
    expect(second).toMatchObject({ reserved: '100.0000', replayed: true, released: true })
    expect(em.reservations[0].requirement).toBe('100.0000')
    expect(withAccountLock).toHaveBeenCalledTimes(3)
  })
})

describe('prepaidFundingMode setting (BD1)', () => {
  function settingsEnv(mode: 'off' | 'reserve') {
    const settings: Row = { id: 's-1', ...base, prepaidFundingMode: mode, scheduledRunEnabled: false, scheduledRunTime: '02:00' }
    const em = {
      findOne: jest.fn(async () => settings),
      execute: jest.fn(async () => []),
      flush: jest.fn(async () => undefined),
      fork: jest.fn((): unknown => em),
    }
    const ctx = { container: { resolve: jest.fn(() => em) }, auth: { tenantId: TENANT, orgId: ORG } }
    return { settings, em, ctx }
  }

  it('defaults to off and accepts only off / reserve', () => {
    expect(BILLING_SETTINGS_DEFAULTS.prepaidFundingMode).toBe('off')
    expect(serializeBillingSettings({ id: 's' } as never).prepaidFundingMode).toBe('off')
    expect(serializeBillingSettings({ id: 's', prepaidFundingMode: 'reserve' } as never).prepaidFundingMode).toBe('reserve')
    expect(billingSettingsUpdateSchema.safeParse({ ...base, prepaidFundingMode: 'reserve' }).success).toBe(true)
    expect(billingSettingsUpdateSchema.safeParse({ ...base, prepaidFundingMode: 'always' }).success).toBe(false)
  })

  it('turning it on saves the mode and writes no reservation', async () => {
    const { settings, em, ctx } = settingsEnv('off')
    const result = await updateSettingsCommand.execute({ ...base, prepaidFundingMode: 'reserve' }, ctx as never)
    expect(settings.prepaidFundingMode).toBe('reserve')
    expect(result.prepaidFundingMode).toBe('reserve')
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('turning it off releases the open reservations of the organization', async () => {
    const { settings, em, ctx } = settingsEnv('reserve')
    await updateSettingsCommand.execute({ ...base, prepaidFundingMode: 'off' }, ctx as never)
    expect(settings.prepaidFundingMode).toBe('off')
    expect(em.execute).toHaveBeenCalledTimes(1)
    const [sql, params] = em.execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('UPDATE billing_account_reservations')
    expect(sql).toContain("SET status = 'released', released_amount = reserved")
    expect(sql).toContain("status = 'open'")
    expect(params).toEqual([TENANT, ORG])
  })

  it('a save that leaves the mode alone touches no reservation', async () => {
    const { em, ctx } = settingsEnv('reserve')
    await updateSettingsCommand.execute({ ...base, statementEnabled: false }, ctx as never)
    expect(em.execute).not.toHaveBeenCalled()
  })
})

describe('releaseOpenReservations through the mock', () => {
  it('marks only the open rows of the organization released, keeping what they held', async () => {
    const { em } = env({ reservations: [openRow(), openRow({ id: 'res-0', status: 'settled', reserved: '90.0000' })] })
    const { releaseOpenReservations } = await import('../../lib/reservationStore')
    await releaseOpenReservations(em as never, base)
    expect((em as MockEm).reservations.map((row) => [row.id, row.status, row.releasedAmount])).toEqual([
      ['res-1', 'released', '100.0000'],
      ['res-0', 'settled', undefined],
    ])
  })
})

describe('billing.reservations.increase with onShortfall grace (Walix iteration 4)', () => {
  const funded = () => ({
    id: 'fund-1',
    ...base,
    billAccountId: ACCT,
    state: 'funded',
    graceUntil: null,
    unfundedFrom: null,
    lastDecisionDate: '2026-05-01',
    lastTrigger: 'close',
    lastTransitionKey: null,
  })
  const short = (key: string) => ({ ...increase(80, key), onShortfall: 'grace', graceFrom: '2026-05-20' })

  it('without onShortfall a short increase is still refused (default unchanged)', async () => {
    const { ctx } = env({ fundings: [funded()] })
    await expect(codeOf(increaseReservationCommand.execute(increase(80, 'k-1') as never, ctx as never))).resolves.toBe(
      'billing.reservation.insufficient_funds',
    )
  })

  it('accepts it, starts installation grace, answers the funding state and emits after the commit', async () => {
    const { em, ctx } = env({ fundings: [funded()] })
    const result = await increaseReservationCommand.execute(short('k-1') as never, ctx as never)
    expect(result).toMatchObject({
      requirement: '180.0000',
      reserved: '150.0000',
      shortfall: '30.0000',
      funding: { state: 'grace', graceUntil: '2026-05-22', graceStarted: true },
    })
    expect(em.fundings[0]).toMatchObject({ state: 'grace', unfundedFrom: '2026-05-20' })
    expect(emitBillingEvent).toHaveBeenCalledWith(
      'billing.account.funding_grace_started',
      expect.objectContaining({ triggerDate: '2026-05-20', graceUntil: '2026-05-22' }),
      { persistent: true },
    )
  })

  it('a replay starts nothing again', async () => {
    const { ctx } = env({ fundings: [funded()] })
    await increaseReservationCommand.execute(short('k-1') as never, ctx as never)
    jest.mocked(emitBillingEvent).mockClear()
    const replay = await increaseReservationCommand.execute(short('k-1') as never, ctx as never)
    expect(replay).toMatchObject({ replayed: true, funding: { state: 'grace', graceStarted: false } })
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })

  it('releasing it ends the grace it started and emits funding_restored', async () => {
    const { em, ctx } = env({ fundings: [funded()] })
    await increaseReservationCommand.execute(short('k-1') as never, ctx as never)
    jest.mocked(emitBillingEvent).mockClear()
    await releaseReservationIncreaseCommand.execute({ ...base, accountId: ACCT, idempotencyKey: 'k-1' } as never, ctx as never)
    expect(em.fundings[0]).toMatchObject({ state: 'funded', graceUntil: null })
    expect(emitBillingEvent).toHaveBeenCalledWith(
      'billing.account.funding_restored',
      expect.objectContaining({ restoredOn: '2026-05-20' }),
      { persistent: true },
    )
  })

  it('clears the cached account list after an increase and a release, not after a replay', async () => {
    const { ctx } = env({ fundings: [funded()] })
    const clear = jest.mocked(invalidateBillingListCache)
    clear.mockClear()
    await increaseReservationCommand.execute(short('k-1') as never, ctx as never)
    expect(clear).toHaveBeenCalledWith(ctx.container, 'billing.account', [expect.objectContaining({ id: ACCT })], 'reservation.increase')
    clear.mockClear()
    await increaseReservationCommand.execute(short('k-1') as never, ctx as never)
    expect(clear).not.toHaveBeenCalled()
    await releaseReservationIncreaseCommand.execute({ ...base, accountId: ACCT, idempotencyKey: 'k-1' } as never, ctx as never)
    expect(clear).toHaveBeenCalledWith(ctx.container, 'billing.account', [expect.objectContaining({ id: ACCT })], 'reservation.release')
  })

  it('validates onShortfall and graceFrom', () => {
    expect(billingReservationIncreaseSchema.safeParse({ ...short('k'), accountId: ACCT }).success).toBe(true)
    expect(billingReservationIncreaseSchema.safeParse({ ...short('k'), onShortfall: 'maybe' }).success).toBe(false)
    expect(billingReservationIncreaseSchema.safeParse({ ...short('k'), graceFrom: '20.05.2026' }).success).toBe(false)
    expect(billingReservationIncreaseSchema.safeParse({ ...short('k'), graceFrom: '2026-13-45' }).success).toBe(false)
    expect(billingReservationIncreaseSchema.safeParse({ ...short('k'), graceFrom: '2026-02-30' }).success).toBe(false)
    expect(billingReservationIncreaseSchema.safeParse({ ...short('k'), graceFrom: '2028-02-29' }).success).toBe(true)
  })
})

describe('billing.reservations.increase with onShortfall grace: edge cases (Walix iteration 4)', () => {
  const fundingOf = (overrides: Row = {}) => ({
    id: 'fund-1',
    ...base,
    billAccountId: ACCT,
    state: 'funded',
    graceUntil: null,
    unfundedFrom: null,
    lastDecisionDate: '2026-05-01',
    lastTrigger: 'close',
    lastTransitionKey: null,
    ...overrides,
  })
  const short = (amount: number, key: string) => ({ ...increase(amount, key), onShortfall: 'grace', graceFrom: '2026-05-20' })

  it('a covered increase with onShortfall grace answers funded and emits nothing', async () => {
    const { em, ctx } = env({ fundings: [fundingOf()] })
    const result = await increaseReservationCommand.execute(short(30, 'k-1') as never, ctx as never)
    expect(result).toMatchObject({ reserved: '130.0000', shortfall: '0.0000', funding: { state: 'funded', graceUntil: null, graceStarted: false } })
    expect(em.fundings[0].state).toBe('funded')
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })

  it('a lapsed account accepts the increase short but stays lapsed and answers its graceUntil', async () => {
    const { em, ctx } = env({
      fundings: [fundingOf({ state: 'lapsed', graceUntil: '2026-05-10', unfundedFrom: '2026-05-08', lastDecisionDate: '2026-05-11' })],
    })
    const result = await increaseReservationCommand.execute(short(80, 'k-1') as never, ctx as never)
    expect(result).toMatchObject({ shortfall: '30.0000', funding: { state: 'lapsed', graceUntil: '2026-05-10', graceStarted: false } })
    expect(em.fundings[0].state).toBe('lapsed')
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })

  it('a replayed release does not end the grace again', async () => {
    const { em, ctx } = env({ fundings: [fundingOf()] })
    await increaseReservationCommand.execute(short(80, 'k-1') as never, ctx as never)
    const release = { ...base, accountId: ACCT, idempotencyKey: 'k-1' }
    await releaseReservationIncreaseCommand.execute(release as never, ctx as never)
    expect(em.fundings[0].state).toBe('funded')
    jest.mocked(emitBillingEvent).mockClear()
    const replay = await releaseReservationIncreaseCommand.execute(release as never, ctx as never)
    expect(replay).toMatchObject({ replayed: true, released: true })
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })
})
