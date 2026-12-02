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
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache } from '../../lib/crudListCache'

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
    await invalidateBillingListCache(container, Object.values(BILLING_CACHE_RESOURCES), [{ tenantId: TENANT, organizationId: ORG }], 'bill_run')
    expect(invalidate.mock.calls.map((call) => call[1])).toEqual([
      'billing.item',
      'billing.account',
      'billing.run',
      'billing.run.outcome',
      'billing.account.transaction',
    ])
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
