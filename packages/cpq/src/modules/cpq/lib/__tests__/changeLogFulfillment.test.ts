import { groupFulfillmentEntries } from '../changeLogFulfillment'

describe('groupFulfillmentEntries (spec 2026-12-15, C3)', () => {
  it('names each asset once and keeps its attributes in order, assets in first-seen order', () => {
    const entries = [
      { assetId: 'a1', assetName: 'ONT', attributeKey: 'serial', value: 'ZTE1' },
      { assetId: 'a2', assetName: 'Router', attributeKey: 'serial', value: 'R1' },
      { assetId: 'a1', assetName: 'ONT', attributeKey: 'vendor', value: 'zte' },
    ]
    const groups = groupFulfillmentEntries(entries)
    expect(groups.map((group) => [group.key, group.assetLabel, group.entries.map((entry) => entry.attributeKey)])).toEqual([
      ['a1', 'ONT', ['serial', 'vendor']],
      ['a2', 'Router', ['serial']],
    ])
  })

  it('falls back to the asset code, then the name, for the key and the label', () => {
    const groups = groupFulfillmentEntries([
      { assetCode: 'AST-1', attributeKey: 'serial' },
      { assetName: 'Modem', attributeKey: 'serial' },
      { assetCode: 'AST-1', assetName: 'ONT', attributeKey: 'mac' },
    ])
    expect(groups.map((group) => [group.key, group.assetLabel, group.entries.length])).toEqual([
      ['AST-1', 'AST-1', 2],
      ['Modem', 'Modem', 1],
    ])
  })

  it('puts entries without any asset identity in one unnamed group', () => {
    const groups = groupFulfillmentEntries([{ attributeKey: 'serial' }, { assetId: '', assetName: '  ', attributeKey: 'mac' }])
    expect(groups).toEqual([{ key: '', assetLabel: null, entries: [{ attributeKey: 'serial' }, { assetId: '', assetName: '  ', attributeKey: 'mac' }] }])
  })

  it('returns no groups for no entries', () => {
    expect(groupFulfillmentEntries([])).toEqual([])
  })
})
