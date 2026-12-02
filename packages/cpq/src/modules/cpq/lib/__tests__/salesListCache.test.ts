/**
 * CPQ writes core SalesQuote / SalesOrder rows outside the sales commands, so
 * it clears the cached core Sales list pages itself.
 */

const mockCrudCache = { enabled: true }
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  isCrudCacheEnabled: () => mockCrudCache.enabled,
  invalidateCrudCache: jest.fn(async () => undefined),
}))
const mockRequestContainer = { resolve: jest.fn() }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockRequestContainer),
}))

import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { SALES_CACHE_RESOURCES, invalidateSalesListCache } from '../salesListCache'

const TENANT = 'tenant-1'
const ORG = 'org-1'
const invalidate = invalidateCrudCache as jest.MockedFunction<typeof invalidateCrudCache>
const create = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>

beforeEach(() => {
  invalidate.mockReset()
  invalidate.mockResolvedValue(undefined)
  create.mockClear()
  mockCrudCache.enabled = true
})

describe('invalidateSalesListCache', () => {
  it('uses the keys makeCrudRoute derives for the core sales lists (headers and lines)', () => {
    expect(SALES_CACHE_RESOURCES).toEqual({ quote: 'sales.quote', order: 'sales.order' })
    const actual = jest.requireActual('@open-mercato/shared/lib/crud/cache') as {
      deriveResourceFromCommandId: (id: string) => string | null
    }
    expect(actual.deriveResourceFromCommandId('sales.quotes.create')).toBe(SALES_CACHE_RESOURCES.quote)
    expect(actual.deriveResourceFromCommandId('sales.quotes.lines.upsert')).toBe(SALES_CACHE_RESOURCES.quote)
    expect(actual.deriveResourceFromCommandId('sales.orders.create')).toBe(SALES_CACHE_RESOURCES.order)
    expect(actual.deriveResourceFromCommandId('sales.orders.lines.upsert')).toBe(SALES_CACHE_RESOURCES.order)
  })

  it('clears each resource for the written document, on a request container by default', async () => {
    await invalidateSalesListCache(['sales.quote', 'sales.order'], [{ id: 'q1', tenantId: TENANT, organizationId: ORG }], 'quote_write')
    expect(create).toHaveBeenCalledTimes(1)
    expect(invalidate.mock.calls).toEqual([
      [mockRequestContainer, 'sales.quote', { id: 'q1', tenantId: TENANT, organizationId: ORG }, TENANT, 'cpq:quote_write'],
      [mockRequestContainer, 'sales.order', { id: 'q1', tenantId: TENANT, organizationId: ORG }, TENANT, 'cpq:quote_write'],
    ])
  })

  it('uses a given container and skips duplicate refs', async () => {
    const container = { resolve: jest.fn() }
    await invalidateSalesListCache(
      'sales.order',
      [
        { id: 'o1', tenantId: TENANT, organizationId: ORG },
        { id: 'o1', tenantId: TENANT, organizationId: ORG },
      ],
      'order_status',
      container,
    )
    expect(create).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate.mock.calls[0][0]).toBe(container)
  })

  it('does nothing when the cache is off or there is nothing to clear', async () => {
    mockCrudCache.enabled = false
    await invalidateSalesListCache('sales.quote', [{ id: 'q1', tenantId: TENANT, organizationId: ORG }], 'x')
    mockCrudCache.enabled = true
    await invalidateSalesListCache('sales.quote', [], 'x')
    expect(create).not.toHaveBeenCalled()
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('logs a cache failure and never throws (the write already committed)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    invalidate.mockRejectedValueOnce(new Error('cache down'))
    await expect(
      invalidateSalesListCache('sales.quote', [{ id: 'q1', tenantId: TENANT, organizationId: ORG }], 'quote_create'),
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
