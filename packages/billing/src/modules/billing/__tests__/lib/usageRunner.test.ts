/**
 * `processUsageForAccount` and the chunk preload's `hasUnratedUsage` hint
 * (perf spec 2026-12-08, Phase 10): `false` skips the usage aggregate,
 * `true` and "not given" read it as before.
 */

import type { BillingAccount, BillingItem } from '../../data/entities'
import { processUsageForAccount } from '../../lib/usageRunner'

const account = {
  id: 'acc-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
} as BillingAccount

const period = {
  periodStart: new Date('2026-05-01T00:00:00Z'),
  periodEnd: new Date('2026-05-31T00:00:00Z'),
}

const usageItem = {
  id: 'item-gb',
  type: 'usage',
  uomCode: 'GB',
  description: 'Traffic',
  rateJson: { unit_price: 0.5 },
  isActive: true,
  deletedAt: null,
  currencyMismatch: false,
} as unknown as BillingItem

function mockEm(rows: Array<{ uom_code: string; total_quantity: string; record_count: string }>) {
  return { execute: jest.fn(async () => rows) }
}

describe('processUsageForAccount - hasUnratedUsage', () => {
  it('skips the aggregate and returns an empty result when the preload found no unrated usage', async () => {
    const em = mockEm([{ uom_code: 'GB', total_quantity: '10', record_count: '2' }])
    const result = await processUsageForAccount(em as never, account, period, [usageItem], { hasUnratedUsage: false })
    expect(em.execute).not.toHaveBeenCalled()
    expect(result).toEqual({ lines: [], matchedUoms: [], unmatchedUoms: [], ratedCount: 0 })
  })

  it('reads the aggregate once and rates it when the preload found unrated usage', async () => {
    const em = mockEm([{ uom_code: 'GB', total_quantity: '10', record_count: '2' }])
    const result = await processUsageForAccount(em as never, account, period, [usageItem], { hasUnratedUsage: true })
    expect(em.execute).toHaveBeenCalledTimes(1)
    expect(result.matchedUoms).toEqual(['GB'])
    expect(result.ratedCount).toBe(2)
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]).toMatchObject({ billingItemId: 'item-gb', quantity: '10.0000', lineAmount: '5.0000' })
  })

  it('reads the aggregate when no hint is given (callers without a chunk preload)', async () => {
    const em = mockEm([{ uom_code: 'GB', total_quantity: '4', record_count: '1' }])
    const result = await processUsageForAccount(em as never, account, period, [usageItem])
    expect(em.execute).toHaveBeenCalledTimes(1)
    const [sql, params] = em.execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('GROUP BY uom_code')
    expect(params).toEqual(['tenant-1', 'org-1', 'acc-1', period.periodEnd])
    expect(result.ratedCount).toBe(1)
  })

  it('a true hint with an empty aggregate (usage outside the period) still returns an empty result', async () => {
    const em = mockEm([])
    const result = await processUsageForAccount(em as never, account, period, [usageItem], { hasUnratedUsage: true })
    expect(em.execute).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ lines: [], matchedUoms: [], unmatchedUoms: [], ratedCount: 0 })
  })
})
