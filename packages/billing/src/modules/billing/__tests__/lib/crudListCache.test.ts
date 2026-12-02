/**
 * Billing rows written outside their CRUD route (connector, action routes,
 * Bill Run) clear the CRUD API list cache themselves (TC-CPQ-ARC-014).
 */

const mockCrudCache = { enabled: true }
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  isCrudCacheEnabled: () => mockCrudCache.enabled,
  invalidateCrudCache: jest.fn(async () => undefined),
}))

import type { AwilixContainer } from 'awilix'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BILLING_CACHE_RESOURCES, BILL_RUN_CACHE_RESOURCES, invalidateBillingListCache } from '../../lib/crudListCache'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ITEM = '44444444-4444-4444-8444-444444444444'

const invalidate = invalidateCrudCache as jest.MockedFunction<typeof invalidateCrudCache>
const container = { resolve: jest.fn() } as unknown as AwilixContainer

beforeEach(() => {
  invalidate.mockReset()
  invalidate.mockResolvedValue(undefined)
  mockCrudCache.enabled = true
})

describe('invalidateBillingListCache', () => {
  it('clears the record and collection tags of a written row', async () => {
    await invalidateBillingListCache(container, BILLING_CACHE_RESOURCES.item, [{ id: ITEM, tenantId: TENANT, organizationId: ORG }], 'items.update')
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith(
      container,
      'billing.item',
      { id: ITEM, tenantId: TENANT, organizationId: ORG },
      TENANT,
      'billing:items.update',
    )
  })

  it('a scope without an id clears only the collection (id null), once per organization', async () => {
    await invalidateBillingListCache(
      container,
      BILLING_CACHE_RESOURCES.item,
      [
        { tenantId: TENANT, organizationId: ORG },
        { tenantId: TENANT, organizationId: ORG },
        { tenantId: TENANT, organizationId: ORG_B },
      ],
      'items.bulk_create',
    )
    expect(invalidate.mock.calls.map((call) => call[2])).toEqual([
      { id: null, tenantId: TENANT, organizationId: ORG },
      { id: null, tenantId: TENANT, organizationId: ORG_B },
    ])
  })

  it('clears every resource given', async () => {
    await invalidateBillingListCache(container, BILL_RUN_CACHE_RESOURCES, [{ tenantId: TENANT, organizationId: ORG }], 'bill_run')
    expect(invalidate.mock.calls.map((call) => call[1])).toEqual([
      'billing.item',
      'billing.account',
      'billing.run',
      'billing.run.outcome',
      'billing.account.transaction',
      'billing.usage',
      'billing.statement',
    ])
  })

  it('uses the list keys makeCrudRoute derives for each billing route', () => {
    expect(BILLING_CACHE_RESOURCES).toEqual({
      item: 'billing.item',
      account: 'billing.account',
      run: 'billing.run',
      runOutcome: 'billing.run.outcome',
      transaction: 'billing.account.transaction',
      usage: 'billing.usage',
      statement: 'billing.statement',
      topup: 'billing.topup',
    })
    // The keys makeCrudRoute derives: from the route's create command id, else the entity class name.
    const actual = jest.requireActual('@open-mercato/shared/lib/crud/cache') as {
      deriveResourceFromCommandId: (id: string) => string | null
      canonicalizeResourceTag: (value: string) => string | null
    }
    expect(actual.deriveResourceFromCommandId('billing.items.create')).toBe(BILLING_CACHE_RESOURCES.item)
    expect(actual.deriveResourceFromCommandId('billing.items.status_periods.create')).toBe(BILLING_CACHE_RESOURCES.item)
    expect(actual.deriveResourceFromCommandId('billing.accounts.create')).toBe(BILLING_CACHE_RESOURCES.account)
    expect(actual.deriveResourceFromCommandId('billing.runs.trigger')).toBe(BILLING_CACHE_RESOURCES.run)
    expect(actual.canonicalizeResourceTag('BillingRunOutcome')).toBe(BILLING_CACHE_RESOURCES.runOutcome)
    expect(actual.canonicalizeResourceTag('BillingAccountTransaction')).toBe(BILLING_CACHE_RESOURCES.transaction)
    expect(actual.deriveResourceFromCommandId('billing.usage.create')).toBe(BILLING_CACHE_RESOURCES.usage)
    expect(actual.canonicalizeResourceTag('BillingStatement')).toBe(BILLING_CACHE_RESOURCES.statement)
    expect(actual.deriveResourceFromCommandId('billing.topups.create')).toBe(BILLING_CACHE_RESOURCES.topup)
    // The adjust route's own key is NOT the transactions list key.
    expect(actual.deriveResourceFromCommandId('billing.transactions.adjust')).not.toBe(BILLING_CACHE_RESOURCES.transaction)
  })

  it('does nothing when the cache is off, without a container, or without rows', async () => {
    mockCrudCache.enabled = false
    await invalidateBillingListCache(container, BILLING_CACHE_RESOURCES.item, [{ id: ITEM, tenantId: TENANT, organizationId: ORG }], 'x')
    mockCrudCache.enabled = true
    await invalidateBillingListCache(null, BILLING_CACHE_RESOURCES.item, [{ id: ITEM, tenantId: TENANT, organizationId: ORG }], 'x')
    await invalidateBillingListCache(container, BILLING_CACHE_RESOURCES.item, [], 'x')
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('logs a cache failure and keeps clearing the other rows, never throws', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    invalidate.mockRejectedValueOnce(new Error('cache down'))
    await expect(
      invalidateBillingListCache(
        container,
        BILLING_CACHE_RESOURCES.item,
        [
          { id: ITEM, tenantId: TENANT, organizationId: ORG },
          { tenantId: TENANT, organizationId: ORG_B },
        ],
        'items.update',
      ),
    ).resolves.toBeUndefined()
    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
