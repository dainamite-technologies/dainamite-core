/**
 * `GET /api/billing/run-outcomes` afterList: the items the warnings name are
 * resolved to their descriptions (`item_names`) in one query per page.
 */

let crudConfig: { hooks: { afterList: (payload: unknown, ctx: unknown) => Promise<void> } } | null = null
jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((config) => {
    crudConfig = config
    return { GET: jest.fn() }
  }),
}))

import { BillingAccount, BillingInvoice, BillingItem, BillingRun } from '../../data/entities'
import '../../api/run-outcomes/route'

function ctxWith(rows: Map<unknown, Array<Record<string, unknown>>>) {
  const find = jest.fn(async (entity: unknown, _where?: unknown) => rows.get(entity) ?? [])
  return { find, ctx: { container: { resolve: () => ({ find }) } } }
}

describe('run-outcomes afterList', () => {
  it('names the items of currency mismatch and skipped-item warnings, one item query per page', async () => {
    const { find, ctx } = ctxWith(
      new Map<unknown, Array<Record<string, unknown>>>([
        [BillingAccount, [{ id: 'a1', name: 'Harborview Analytics' }]],
        [BillingInvoice, []],
        [BillingRun, []],
        [BillingItem, [{ id: 'i1', description: 'Storage plan' }, { id: 'i2', description: 'Support add-on' }]],
      ]),
    )
    const items: Array<Record<string, unknown>> = [
      {
        bill_account_id: 'a1',
        bill_run_id: 'r1',
        warnings: { currency_mismatch_items: ['i1'], skipped_items: [{ item_id: 'i2', reason: 'period-cap' }] },
      },
      { bill_account_id: 'a1', bill_run_id: 'r1', warnings: null },
    ]

    await crudConfig!.hooks.afterList({ items }, ctx)

    expect(items[0].item_names).toEqual({ i1: 'Storage plan', i2: 'Support add-on' })
    expect(items[1].item_names).toEqual({})
    expect(items[0].bill_account_name).toBe('Harborview Analytics')
    const itemCalls = find.mock.calls.filter(([entity]) => entity === BillingItem)
    expect(itemCalls).toHaveLength(1)
    expect(itemCalls[0][1]).toEqual({ id: { $in: ['i1', 'i2'] } })
  })

  it('runs no item query when no warning names an item', async () => {
    const { find, ctx } = ctxWith(new Map())
    const items: Array<Record<string, unknown>> = [
      { bill_account_id: 'a1', bill_run_id: 'r1', warnings: { unmatched_usage_uoms: ['GB'] } },
    ]
    await crudConfig!.hooks.afterList({ items }, ctx)
    expect(find.mock.calls.some(([entity]) => entity === BillingItem)).toBe(false)
    expect(items[0].item_names).toEqual({})
  })
})
