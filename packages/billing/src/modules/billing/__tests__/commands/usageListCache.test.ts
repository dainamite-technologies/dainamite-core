/**
 * `billing.usage.create` clears the cached Usage list, and on a prepaid account
 * (rate + debit) the Transactions list too: the consume writes a ledger row,
 * which the usage route's own cache clear (`billing.usage`) does not cover.
 */

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return { ...actual, emitCrudSideEffects: jest.fn(async () => undefined) }
})
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})
jest.mock('../../lib/prepaidConsume', () => {
  const actual = jest.requireActual('../../lib/prepaidConsume')
  return { ...actual, consumePrepaidUsage: jest.fn() }
})
jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitBillingEvent: jest.fn(async () => undefined) }
})

import { invalidateBillingListCache } from '../../lib/crudListCache'
import { consumePrepaidUsage } from '../../lib/prepaidConsume'
import { createUsageCommand } from '../../commands/usage'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCT = '33333333-3333-4333-8333-333333333333'
const USAGE = '44444444-4444-4444-8444-444444444444'

const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>
const consume = consumePrepaidUsage as jest.MockedFunction<typeof consumePrepaidUsage>

function env(billingMode: 'postpaid' | 'prepaid') {
  const account = { id: ACCT, tenantId: TENANT, organizationId: ORG, billingMode, currencyCode: 'EUR' }
  const em = {
    findOne: jest.fn(async (entity: { name?: string }) =>
      entity.name === 'BillingAccount' ? account : { id: USAGE, tenantId: TENANT, organizationId: ORG },
    ),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: USAGE, ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (fn: (tem: unknown) => Promise<unknown>): Promise<unknown> => fn(em)),
    fork: jest.fn((): unknown => em),
  }
  const container = { resolve: jest.fn((name: string) => (name === 'dataEngine' ? {} : em)) }
  return { ctx: { container, auth: null }, container }
}

const input = {
  tenantId: TENANT,
  organizationId: ORG,
  billAccountId: ACCT,
  uomCode: 'GB',
  quantity: 3,
  periodStart: '2026-12-01',
  periodEnd: '2026-12-01',
}

function consumeOutcome(deduplicated: boolean) {
  return {
    result: { id: USAGE, deduplicated, ratedAmount: '3.0000', currencyCode: 'EUR', balance: '7.0000', balanceStatus: 'ok', creditStatus: 'ok' },
    events: [],
  } as never
}

beforeEach(() => {
  clear.mockClear()
  consume.mockReset()
})

describe('createUsageCommand - cached lists', () => {
  it('postpaid: clears the Usage list for the new record', async () => {
    const { ctx, container } = env('postpaid')
    await createUsageCommand.execute(input as never, ctx as never)
    expect(clear).toHaveBeenCalledWith(container, 'billing.usage', [{ id: USAGE, tenantId: TENANT, organizationId: ORG }], 'usage.create')
  })

  it('prepaid: clears the Usage and Transactions lists (the consume wrote a ledger row)', async () => {
    const { ctx, container } = env('prepaid')
    consume.mockResolvedValue(consumeOutcome(false))
    await createUsageCommand.execute(input as never, ctx as never)
    expect(clear).toHaveBeenCalledWith(
      container,
      ['billing.usage', 'billing.account.transaction'],
      [{ id: USAGE, tenantId: TENANT, organizationId: ORG }],
      'usage.consume',
    )
  })

  it('prepaid: a deduplicated upload wrote nothing and clears nothing', async () => {
    const { ctx } = env('prepaid')
    consume.mockResolvedValue(consumeOutcome(true))
    await createUsageCommand.execute(input as never, ctx as never)
    expect(clear).not.toHaveBeenCalled()
  })
})
