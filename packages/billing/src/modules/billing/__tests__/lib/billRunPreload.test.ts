import { preloadBillRunChunk } from '../../lib/billRunPreload'
import {
  BillingAccount,
  BillingInvoice,
  BillingItem,
  BillingItemPhase,
  BillingItemStatusPeriod,
} from '../../data/entities'

type Call = { entity: unknown; where: Record<string, unknown>; options?: Record<string, unknown> }

function mockEm(rows: Map<unknown, unknown[]>, unratedUsage: string[] = []) {
  const calls: Call[] = []
  const sql: Array<{ sql: string; params: unknown[] }> = []
  const em = {
    execute: jest.fn(async (text: string, params: unknown[] = []) => {
      sql.push({ sql: text, params })
      return unratedUsage.map((id) => ({ bill_account_id: id }))
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
      calls.push({ entity, where, options })
      return rows.get(entity) ?? []
    }),
    merge: jest.fn(<T,>(entity: T): T => entity),
  }
  return { em, calls, sql }
}

const scope = { tenantId: 't1', organizationId: 'o1' }
const account = (id: string, nextBillDate: string) => ({ id, ...scope, nextBillDate }) as unknown as BillingAccount
const item = (id: string, billAccountId: string, type: string) => ({ id, billAccountId, type }) as unknown as BillingItem

describe('preloadBillRunChunk', () => {
  it('reads each table once for the whole chunk and scopes every query to the tenant', async () => {
    const { em, calls } = mockEm(
      new Map<unknown, unknown[]>([
        [BillingAccount, [account('a1', '2027-01-01'), account('a2', '2026-12-01')]],
        [BillingItem, [item('i1', 'a1', 'recurring'), item('i2', 'a1', 'usage'), item('i3', 'a2', 'recurring')]],
      ]),
    )
    await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'real' }, ['a1', 'a2'])

    expect(calls.map((c) => c.entity)).toEqual([
      BillingAccount,
      BillingItem,
      BillingItemPhase,
      BillingItemStatusPeriod,
      BillingInvoice,
    ])
    for (const call of calls) expect(call.where).toMatchObject(scope)
    expect(calls[0].where.id).toEqual({ $in: ['a1', 'a2'] })
    expect(calls[1].where).toMatchObject({ billAccountId: { $in: ['a1', 'a2'] }, deletedAt: null })
    expect(calls[1].options?.orderBy).toEqual({ billAccountId: 'asc', createdAt: 'asc', id: 'asc' })
    // Phases and status periods only for recurring items.
    expect(calls[2].where.billingItemId).toEqual({ $in: ['i1', 'i3'] })
    expect(calls[3].where.billingItemId).toEqual({ $in: ['i1', 'i3'] })
  })

  it('reads existing invoices from the earliest next bill date up to the as-of date, with the run test flag', async () => {
    const { em, calls } = mockEm(
      new Map<unknown, unknown[]>([[BillingAccount, [account('a1', '2027-01-01'), account('a2', '2026-12-01')]]]),
    )
    await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'test' }, ['a1', 'a2'])
    const invoiceQuery = calls.find((c) => c.entity === BillingInvoice)!
    expect(invoiceQuery.where).toMatchObject({
      billAccountId: { $in: ['a1', 'a2'] },
      testRun: true,
      documentType: 'invoice',
      deletedAt: null,
    })
    const billDate = invoiceQuery.where.billDate as { $gte: Date; $lte: Date }
    expect(billDate.$gte.toISOString().slice(0, 10)).toBe('2026-12-01')
    expect(billDate.$lte.toISOString().slice(0, 10)).toBe('2027-01-01')
  })

  it('dry mode reads no invoices', async () => {
    const { em, calls } = mockEm(new Map<unknown, unknown[]>([[BillingAccount, [account('a1', '2027-01-01')]]]))
    const preload = await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'dry' }, ['a1'])
    expect(calls.some((c) => c.entity === BillingInvoice)).toBe(false)
    expect(preload.existingInvoiceId('a1', new Date('2027-01-01'))).toBeNull()
  })

  it('finds an existing invoice by account and bill date only', async () => {
    const { em } = mockEm(
      new Map<unknown, unknown[]>([
        [BillingAccount, [account('a1', '2026-12-01')]],
        [BillingInvoice, [{ id: 'inv-dec', billAccountId: 'a1', billDate: '2026-12-01' }]],
      ]),
    )
    const preload = await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'real' }, ['a1'])
    expect(preload.existingInvoiceId('a1', new Date('2026-12-01T00:00:00Z'))).toBe('inv-dec')
    expect(preload.existingInvoiceId('a1', new Date('2027-01-01T00:00:00Z'))).toBeNull()
    expect(preload.existingInvoiceId('a2', new Date('2026-12-01T00:00:00Z'))).toBeNull()
  })

  it('attaches an account, its items and status periods to the EntityManager that bills them; phases stay detached', async () => {
    const status = { id: 's1', billingItemId: 'i1' } as unknown as BillingItemStatusPeriod
    const phase = { id: 'p1', billingItemId: 'i1' } as unknown as BillingItemPhase
    const { em } = mockEm(
      new Map<unknown, unknown[]>([
        [BillingAccount, [account('a1', '2027-01-01')]],
        [BillingItem, [item('i1', 'a1', 'recurring'), item('i2', 'a1', 'one_time')]],
        [BillingItemPhase, [phase]],
        [BillingItemStatusPeriod, [status]],
      ]),
    )
    const preload = await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'real' }, ['a1', 'gone'])
    const target = { merge: jest.fn(<T,>(entity: T): T => entity) }

    expect(preload.attachAccount(target as never, 'a1')?.id).toBe('a1')
    expect(preload.attachAccount(target as never, 'gone')).toBeNull()
    expect(preload.attachItems(target as never, 'a1').map((it) => it.id)).toEqual(['i1', 'i2'])
    expect(preload.attachItems(target as never, 'gone')).toEqual([])
    expect(preload.attachStatusPeriods(target as never, ['i1']).get('i1')).toEqual([status])
    expect(preload.phasesFor(['i1']).get('i1')).toEqual([phase])
    // account + 2 items + 1 status period
    expect(target.merge).toHaveBeenCalledTimes(4)
    expect(target.merge).not.toHaveBeenCalledWith(phase)
  })

  it('an empty chunk queries nothing', async () => {
    const { em, calls } = mockEm(new Map())
    await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'real' }, [])
    expect(calls).toHaveLength(0)
  })
  it('reads which accounts have unrated usage once per chunk, scoped to the tenant', async () => {
    const { em, sql } = mockEm(new Map<unknown, unknown[]>([[BillingAccount, [account('a1', '2027-01-01'), account('a2', '2027-01-01')]]]), ['a2'])
    const preload = await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'real' }, ['a1', 'a2'])
    expect(sql).toHaveLength(1)
    expect(sql[0].sql).toContain('rated_in_bill_run_id IS NULL')
    expect(sql[0].sql).toContain('deleted_at IS NULL')
    expect(sql[0].params).toEqual(['t1', 'o1', 'a1', 'a2'])
    expect(preload.hasUnratedUsage('a1')).toBe(false)
    expect(preload.hasUnratedUsage('a2')).toBe(true)
  })

  it('an empty chunk reads no usage and reports no unrated usage', async () => {
    const { em, sql } = mockEm(new Map(), ['a1'])
    const preload = await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'real' }, [])
    expect(sql).toHaveLength(0)
    expect(preload.hasUnratedUsage('a1')).toBe(false)
  })

  it('reads the unrated-usage accounts in dry mode too, and treats an undefined result as none', async () => {
    const { em } = mockEm(new Map<unknown, unknown[]>([[BillingAccount, [account('a1', '2027-01-01')]]]))
    em.execute.mockResolvedValueOnce(undefined as never)
    const preload = await preloadBillRunChunk(em as never, { ...scope, asOfDate: new Date('2027-01-01'), mode: 'dry' }, ['a1'])
    expect(em.execute).toHaveBeenCalledTimes(1)
    expect(em.execute.mock.calls[0][0]).toContain('SELECT DISTINCT bill_account_id FROM billing_account_usage')
    expect(preload.hasUnratedUsage('a1')).toBe(false)
  })
})
