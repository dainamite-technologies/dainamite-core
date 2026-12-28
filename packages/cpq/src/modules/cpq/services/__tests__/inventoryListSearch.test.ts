/** Search of the subscriptions and assets lists (Walix iteration 5, C1). */
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: jest.fn(async () => ({})) }))

import { textCondition } from '../../lib/listSearch'
import { DefaultCpqInventoryService } from '../cpqInventoryService'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'

type Method = 'listSubscriptions' | 'listAssets'

async function whereOf(method: Method, filters: Record<string, unknown>) {
  const em = createMockEm()
  em.find.mockResolvedValue([])
  em.findAndCount.mockResolvedValueOnce([[], 0])
  await new DefaultCpqInventoryService(em as unknown as never)[method](filters, SCOPE)
  return em.findAndCount.mock.calls[0][1] as Record<string, unknown> & { $or: unknown[] }
}

const DAY = { $gte: new Date('2026-12-16T00:00:00Z'), $lt: new Date('2026-12-17T00:00:00Z') }

describe('listSubscriptions search', () => {
  it('matches code, name and the customers found by name, inside the scope', async () => {
    const where = await whereOf('listSubscriptions', { search: ' Carlos ', searchCustomerIds: ['c-1'], status: 'active' })
    expect(where).toMatchObject({ ...SCOPE, deletedAt: null, status: 'active' })
    expect(where.$or).toEqual([
      textCondition('code', 'Carlos'),
      textCondition('name', 'Carlos'),
      { customerId: { $in: ['c-1'] } },
    ])
  })

  it('matches the start date, or the activation day only when there is no start date', async () => {
    const { $or } = await whereOf('listSubscriptions', { search: '2026-12-16' })
    expect($or).toContainEqual({ startDate: { $gte: '2026-12-16', $lt: '2026-12-17' } })
    expect($or).toContainEqual({ currentTermEnd: { $gte: '2026-12-16', $lt: '2026-12-17' } })
    expect($or).toContainEqual({ startDate: null, activatedAt: DAY })
    expect($or).not.toContainEqual({ activatedAt: DAY })
  })

  it('matches the amount, the status and the billing cycle', async () => {
    expect((await whereOf('listSubscriptions', { search: '79,900.00' })).$or).toContainEqual({ mrcAmount: { $gte: 79899.995, $lt: 79900.005 } })
    expect((await whereOf('listSubscriptions', { search: 'suspended' })).$or).toContainEqual({ status: { $in: ['suspended'] } })
    expect((await whereOf('listSubscriptions', { search: 'monthly' })).$or).toContainEqual({ billingCycle: { $in: ['monthly'] } })
  })

  it('reads the signs of a term literally and ignores a blank search', async () => {
    expect((await whereOf('listSubscriptions', { search: '50%' })).$or).toContainEqual({ name: { $re: '50%' } })
    expect(await whereOf('listSubscriptions', { search: '  ' })).not.toHaveProperty('$or')
  })
})

describe('listAssets search', () => {
  it('matches the type, the status, the price and the creation day', async () => {
    expect((await whereOf('listAssets', { search: 'physical' })).$or).toContainEqual({ assetType: { $in: ['physical'] } })
    expect((await whereOf('listAssets', { search: 'delivered' })).$or).toContainEqual({ status: { $in: ['delivered'] } })
    expect((await whereOf('listAssets', { search: '120.50' })).$or).toContainEqual({ purchasePrice: { $gte: 120.495, $lt: 120.505 } })
    expect((await whereOf('listAssets', { search: '2026-12-16' })).$or).toContainEqual({ createdAt: DAY })
  })
})
