/** Walix item 6: device details in the change log carry the option labels. */
import { withFulfillmentLabels } from '../changeLogFulfillmentLabels'

const scope = { organizationId: 'org-1', tenantId: 'ten-1' }

function emWith(assets: unknown[], attributes: unknown[]) {
  const find = jest.fn(async (entity: { name: string }, _where?: unknown) => (entity.name === 'CpqInventoryAsset' ? assets : attributes))
  return { em: { find } as never, find }
}

const fulfillmentRow = {
  id: 'log-1',
  changeType: 'fulfillment',
  lineChanges: [
    { action: 'fulfillment', assetId: 'asset-1', attributeKey: 'brand', previousValue: null, value: 'zte' },
    { action: 'fulfillment', assetId: 'asset-1', attributeKey: 'model', previousValue: 'zte_f660', value: 'zte_f670l' },
    { action: 'fulfillment', assetId: 'asset-1', attributeKey: 'serial', previousValue: null, value: 'ZTEG1234' },
  ],
}

describe('withFulfillmentLabels', () => {
  it('adds valueLabel / previousValueLabel from the attribute options in two batched reads', async () => {
    const { em, find } = emWith(
      [{ id: 'asset-1', specId: 'spec-ont' }],
      [
        { specId: 'spec-ont', code: 'brand', options: [{ value: 'zte', label: 'ZTE' }], deletedAt: null },
        { specId: 'spec-ont', code: 'model', options: [{ value: 'zte_f660', label: 'ZTE F660' }, { value: 'zte_f670l', label: 'ZTE F670L' }], deletedAt: null },
        { specId: 'spec-ont', code: 'serial', options: null, deletedAt: null },
      ],
    )
    const [row] = await withFulfillmentLabels(em, [fulfillmentRow], scope)
    expect(row.lineChanges).toEqual([
      { action: 'fulfillment', assetId: 'asset-1', attributeKey: 'brand', previousValue: null, value: 'zte', valueLabel: 'ZTE' },
      { action: 'fulfillment', assetId: 'asset-1', attributeKey: 'model', previousValue: 'zte_f660', value: 'zte_f670l', valueLabel: 'ZTE F670L', previousValueLabel: 'ZTE F660' },
      { action: 'fulfillment', assetId: 'asset-1', attributeKey: 'serial', previousValue: null, value: 'ZTEG1234' },
    ])
    expect(find).toHaveBeenCalledTimes(2)
    expect(find.mock.calls[0][1]).toMatchObject({ id: { $in: ['asset-1'] }, organizationId: 'org-1', tenantId: 'ten-1' })
    expect(find.mock.calls[1][1]).toMatchObject({ specId: { $in: ['spec-ont'] }, organizationId: 'org-1', tenantId: 'ten-1' })
  })

  it('a live attribute wins over a deleted one with the same code', async () => {
    const { em } = emWith(
      [{ id: 'asset-1', specId: 'spec-ont' }],
      [
        { specId: 'spec-ont', code: 'brand', options: [{ value: 'zte', label: 'ZTE (old)' }], deletedAt: new Date('2026-01-01') },
        { specId: 'spec-ont', code: 'brand', options: [{ value: 'zte', label: 'ZTE' }], deletedAt: null },
      ].reverse(),
    )
    const [row] = await withFulfillmentLabels(em, [{ ...fulfillmentRow, lineChanges: [fulfillmentRow.lineChanges[0]] }], scope)
    expect((row.lineChanges as Array<Record<string, unknown>>)[0].valueLabel).toBe('ZTE')
  })

  it('reads nothing and returns the rows as they are when no row has device details', async () => {
    const { em, find } = emWith([], [])
    const rows = [{ id: 'log-2', changeType: 'amend', lineChanges: [{ action: 'add', itemId: 'i-1' }] }]
    expect(await withFulfillmentLabels(em, rows, scope)).toEqual(rows)
    expect(find).not.toHaveBeenCalled()
  })

  it('leaves the entries unlabelled when the asset is gone', async () => {
    const { em, find } = emWith([], [])
    const [row] = await withFulfillmentLabels(em, [fulfillmentRow], scope)
    expect(row.lineChanges).toEqual(fulfillmentRow.lineChanges)
    expect(find).toHaveBeenCalledTimes(1)
  })
})
