import {
  buildPostpaidCreditCrossingEvents,
  getBalanceSnapshot,
  getCreditSnapshot,
} from '../../lib/accountStatus'
import { createPrepaidMockEm } from '../helpers/prepaidMockEm'

const TENANT = 'ten-1'
const ORG = 'org-1'
const ACCT = 'acct-1'

function account(overrides: Record<string, unknown> = {}) {
  return {
    id: ACCT,
    tenantId: TENANT,
    organizationId: ORG,
    currencyCode: 'EUR',
    billingMode: 'prepaid',
    creditLimit: '0',
    ...overrides,
  }
}

describe('getBalanceSnapshot', () => {
  it('reports balance + resolved threshold + status', async () => {
    const em = createPrepaidMockEm({
      balance: { tenantId: TENANT, billAccountId: ACCT, balance: '7.0000', lowBalanceThreshold: '10.0000' },
    })
    const snap = await getBalanceSnapshot(em as never, account() as never)
    expect(snap.balance).toBe('7.0000')
    expect(snap.lowBalanceThreshold).toBe('10.0000')
    expect(snap.balanceStatus).toBe('low')
  })
})

describe('getCreditSnapshot — both modes', () => {
  it('prepaid: credit_used = max(0,−balance)', async () => {
    const em = createPrepaidMockEm({
      balance: { tenantId: TENANT, billAccountId: ACCT, balance: '-30.0000' },
    })
    const snap = await getCreditSnapshot(em as never, account({ creditLimit: '50.0000' }) as never)
    expect(snap.mode).toBe('prepaid')
    expect(snap.creditUsed).toBe('30.0000')
    expect(snap.availableCredit).toBe('20.0000')
    expect(snap.creditStatus).toBe('within_limit')
  })

  it('postpaid: credit_used = Σ posted-unpaid outstanding', async () => {
    const em = createPrepaidMockEm({ postpaidOutstanding: '4200.0000' })
    const snap = await getCreditSnapshot(
      em as never,
      account({ billingMode: 'postpaid', creditLimit: '5000.0000' }) as never,
    )
    expect(snap.mode).toBe('postpaid')
    expect(snap.creditUsed).toBe('4200.0000')
    expect(snap.availableCredit).toBe('800.0000')
    expect(snap.creditStatus).toBe('within_limit')
  })
})

describe('buildPostpaidCreditCrossingEvents', () => {
  it('emits over_limit when a posted invoice pushes outstanding past the limit', async () => {
    // After posting, total outstanding 5200; this invoice contributed 300 →
    // before 4900 (under 5000), after 5200 (over) → crossing.
    const em = createPrepaidMockEm({ postpaidOutstanding: '5200.0000' })
    const events = await buildPostpaidCreditCrossingEvents(
      em as never,
      account({ billingMode: 'postpaid', creditLimit: '5000.0000' }) as never,
      '300.0000',
    )
    expect(events.map((e) => e.id)).toContain('billing.credit.over_limit')
  })

  it('no event when still under the limit', async () => {
    const em = createPrepaidMockEm({ postpaidOutstanding: '4800.0000' })
    const events = await buildPostpaidCreditCrossingEvents(
      em as never,
      account({ billingMode: 'postpaid', creditLimit: '5000.0000' }) as never,
      '300.0000',
    )
    expect(events).toHaveLength(0)
  })

  it('no event for a prepaid account (handled on the consume path)', async () => {
    const em = createPrepaidMockEm({ postpaidOutstanding: '9999.0000' })
    const events = await buildPostpaidCreditCrossingEvents(
      em as never,
      account({ billingMode: 'prepaid', creditLimit: '5000.0000' }) as never,
      '300.0000',
    )
    expect(events).toHaveLength(0)
  })
})

describe('buildPostpaidCreditCrossingEvents - several invoices of one account (perf spec 2026-12-08, Phase 11)', () => {
  const postpaid = (limit: string) => account({ billingMode: 'postpaid', creditLimit: limit }) as never
  const withBuffer = (outstanding: string, buffer: string) =>
    createPrepaidMockEm({ postpaidOutstanding: outstanding, configs: { 'credit.near_limit_buffer_default': buffer } })

  it('a single string keeps the one-invoice behaviour (near limit only)', async () => {
    // Before 4200 (800 available, above the 500 buffer), after 4600 (400 available).
    const events = await buildPostpaidCreditCrossingEvents(withBuffer('4600.0000', '500') as never, postpaid('5000.0000'), '400.0000')
    expect(events.map((e) => e.id)).toEqual(['billing.credit.near_limit'])
    expect(events[0].payload).toMatchObject({ billAccountId: ACCT, creditLimit: '5000.0000', creditUsed: '4600.0000', currencyCode: 'EUR' })
  })

  it('a one-element array behaves like the single string', async () => {
    const single = await buildPostpaidCreditCrossingEvents(withBuffer('5200.0000', '500') as never, postpaid('5000.0000'), '300.0000')
    const array = await buildPostpaidCreditCrossingEvents(withBuffer('5200.0000', '500') as never, postpaid('5000.0000'), ['300.0000'])
    expect(array).toEqual(single)
  })

  it('checks invoice by invoice: the first crosses near limit, the second over limit, both fire', async () => {
    // Total after both: 5200. Before: 5200 - 400 - 600 = 4200 (800 available).
    // Invoice 1: 4200 -> 4600 (400 available, within the 500 buffer): near limit.
    // Invoice 2: 4600 -> 5200: over limit.
    const events = await buildPostpaidCreditCrossingEvents(
      withBuffer('5200.0000', '500') as never,
      postpaid('5000.0000'),
      ['400.0000', '600.0000'],
    )
    // In crossing order, as one-by-one posts would fire them.
    expect(events.map((e) => e.id)).toEqual(['billing.credit.near_limit', 'billing.credit.over_limit'])
    // The payload reports the final total, after every invoice of the batch.
    for (const ev of events) expect(ev.payload).toMatchObject({ creditUsed: '5200.0000', creditLimit: '5000.0000' })
  })

  it('NOTE: the summed amount alone would miss the near-limit crossing that the per-invoice check catches', async () => {
    // Same numbers as above as one sum: 4200 -> 5200 lands over the limit, where near limit does not apply.
    const events = await buildPostpaidCreditCrossingEvents(withBuffer('5200.0000', '500') as never, postpaid('5000.0000'), '1000.0000')
    expect(events.map((e) => e.id)).toEqual(['billing.credit.over_limit'])
  })

  it('fires nothing when no invoice of the batch crosses a threshold', async () => {
    // 2000 -> 2500 -> 3000 against 5000 with a 500 buffer.
    const events = await buildPostpaidCreditCrossingEvents(
      withBuffer('3000.0000', '500') as never,
      postpaid('5000.0000'),
      ['500.0000', '500.0000'],
    )
    expect(events).toHaveLength(0)
  })

  it('fires nothing when the account was already over the limit before the batch', async () => {
    // 5100 -> 5200 -> 5300: no upward crossing.
    const events = await buildPostpaidCreditCrossingEvents(
      withBuffer('5300.0000', '500') as never,
      postpaid('5000.0000'),
      ['100.0000', '100.0000'],
    )
    expect(events).toHaveLength(0)
  })

  it('reads the outstanding total once for the whole batch', async () => {
    const em = withBuffer('5200.0000', '500')
    await buildPostpaidCreditCrossingEvents(em as never, postpaid('5000.0000'), ['100.0000', '200.0000', '300.0000'])
    const sums = (em.execute.mock.calls as Array<[string]>).filter(([sql]) => sql.includes('SUM(outstanding)'))
    expect(sums).toHaveLength(1)
  })
})
