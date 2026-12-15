/**
 * Item and account commands clear the CRUD API list cache after their write:
 * the CPQ connector runs them outside the CRUD routes, so nothing else does.
 * Without it the renewal end date of a dropped item never showed in
 * `GET /api/billing/items` (TC-CPQ-ARC-014).
 */

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return { ...actual, emitCrudSideEffects: jest.fn(async () => undefined) }
})
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { invalidateBillingListCache } from '../../lib/crudListCache'
import { bulkCreateItemsCommand, createItemCommand, deleteItemCommand, updateItemCommand } from '../../commands/items'
import { deleteAccountCommand } from '../../commands/accounts'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ITEM = '33333333-3333-4333-8333-333333333333'
const ACCOUNT = '44444444-4444-4444-8444-444444444444'

const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>

function env(findOne: (entity: { name?: string }) => unknown) {
  let seq = 0
  const em = {
    findOne: jest.fn(async (entity: { name?: string }) => findOne(entity)),
    find: jest.fn(async (entity: { name?: string }) => (entity.name === 'BillingAccount' ? [{ id: ACCOUNT }] : [])),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn((entity: Record<string, unknown>) => {
      if (!entity.id) entity.id = `new-${++seq}`
    }),
    flush: jest.fn(async () => undefined),
    fork: jest.fn((): unknown => em),
  }
  const container = { resolve: jest.fn((name: string) => (name === 'dataEngine' ? {} : em)) }
  // System context (auth null), as the connector runs the commands.
  return { ctx: { container, auth: null }, em, container }
}

const item = (): Record<string, unknown> => ({
  id: ITEM,
  tenantId: TENANT,
  organizationId: ORG,
  billAccountId: ACCOUNT,
  type: 'recurring',
  isActive: true,
  deletedAt: null,
  billStartDate: new Date('2026-12-02T00:00:00Z'),
  billEndDate: null,
  billedToDate: null,
  prorate: true,
  rateJson: { unit_price: 10 },
  priceBasis: 'net',
})

const ref = { id: ITEM, tenantId: TENANT, organizationId: ORG }

beforeEach(() => clear.mockClear())

describe('billing item commands clear the cached item lists', () => {
  it('update: a renewal end date the day before an unbilled start clears the row after the flush', async () => {
    const { ctx, em, container } = env(() => item())
    await updateItemCommand.execute(
      { tenantId: TENANT, organizationId: ORG, id: ITEM, billEndDate: new Date('2026-12-01T00:00:00Z') },
      ctx as never,
    )
    expect(clear).toHaveBeenCalledWith(container, 'billing.item', [ref], 'items.update')
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(clear.mock.invocationCallOrder[0])
  })

  it('update: a refused change clears nothing', async () => {
    const { ctx } = env(() => item())
    await expect(
      updateItemCommand.execute(
        { tenantId: TENANT, organizationId: ORG, id: ITEM, billEndDate: new Date('2026-11-20T00:00:00Z') },
        ctx as never,
      ),
    ).rejects.toMatchObject({ status: 422 })
    expect(clear).not.toHaveBeenCalled()
  })

  it('delete clears the row', async () => {
    const { ctx, container } = env(() => item())
    await deleteItemCommand.execute({ tenantId: TENANT, organizationId: ORG, id: ITEM }, ctx as never)
    expect(clear).toHaveBeenCalledWith(container, 'billing.item', [ref], 'items.delete')
  })

  it('create clears the new row; a deduplicated create writes nothing and clears nothing', async () => {
    const created = env((entity) => (entity.name === 'BillingAccount' ? { id: ACCOUNT } : null))
    const input = {
      tenantId: TENANT,
      organizationId: ORG,
      billAccountId: ACCOUNT,
      type: 'recurring' as const,
      billStartDate: new Date('2026-12-02T00:00:00Z'),
      description: 'Add-on',
      rateJson: { unit_price: 10 },
      taxRate: 23,
    }
    const result = await createItemCommand.execute(input, created.ctx as never)
    expect(clear).toHaveBeenCalledWith(
      created.container,
      'billing.item',
      [{ id: result.id, tenantId: TENANT, organizationId: ORG }],
      'items.create',
    )

    clear.mockClear()
    const dedup = env((entity) => (entity.name === 'BillingAccount' ? { id: ACCOUNT } : { id: ITEM, sourceRef: 'cpq-1' }))
    await expect(createItemCommand.execute({ ...input, sourceRef: 'cpq-1' }, dedup.ctx as never)).resolves.toEqual({
      id: ITEM,
      deduplicated: true,
    })
    expect(clear).not.toHaveBeenCalled()
  })

  it('bulk create clears the organization collection once per created row scope (no record ids)', async () => {
    const { ctx, container } = env(() => null)
    const entry = {
      billAccountId: ACCOUNT,
      type: 'recurring' as const,
      billStartDate: new Date('2026-12-02T00:00:00Z'),
      description: 'MRC',
      rateJson: { unit_price: 10 },
      taxRate: 23,
    }
    await bulkCreateItemsCommand.execute(
      { tenantId: TENANT, organizationId: ORG, items: [entry, { ...entry, description: 'Add-on' }] },
      ctx as never,
    )
    expect(clear).toHaveBeenCalledTimes(2)
    expect(clear).toHaveBeenCalledWith(
      container,
      'billing.item',
      [
        { tenantId: TENANT, organizationId: ORG },
        { tenantId: TENANT, organizationId: ORG },
      ],
      'items.bulk_create',
    )
    // Spec 2026-12-15 B1: the account list pages too, once per organization.
    expect(clear).toHaveBeenCalledWith(container, 'billing.account', [{ tenantId: TENANT, organizationId: ORG }], 'items.bulk_create')
  })

  it('delete also clears the account list pages of its organization (suspended items, spec 2026-12-15 B1)', async () => {
    const { ctx, container } = env(() => item())
    await deleteItemCommand.execute({ tenantId: TENANT, organizationId: ORG, id: ITEM }, ctx as never)
    expect(clear).toHaveBeenCalledWith(container, 'billing.account', [{ tenantId: TENANT, organizationId: ORG }], 'items.delete')
  })
})

describe('billing account commands clear the cached account lists', () => {
  it('delete clears the account row', async () => {
    const { ctx, container } = env(() => ({ id: ACCOUNT, tenantId: TENANT, organizationId: ORG, deletedAt: null }))
    await deleteAccountCommand.execute({ tenantId: TENANT, organizationId: ORG, id: ACCOUNT }, ctx as never)
    expect(clear).toHaveBeenCalledWith(
      container,
      'billing.account',
      [{ id: ACCOUNT, tenantId: TENANT, organizationId: ORG }],
      'accounts.delete',
    )
  })
})
