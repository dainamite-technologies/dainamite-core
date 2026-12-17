import { describeRunWarnings, type WarningTranslate } from '../../lib/runWarnings'

const t: WarningTranslate = (_key, fallback, params) =>
  fallback.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? `{${name}}`))

describe('describeRunWarnings', () => {
  it('turns each known warning into a readable line, with item names instead of ids', () => {
    const lines = describeRunWarnings(
      {
        unmatched_usage_uoms: ['GB', 'CPU_H'],
        currency_mismatch_items: ['i1', 'i2'],
        negative_total_bill_dates: ['2027-01-01'],
        catch_up_cap_reached: true,
        skipped_items: [{ item_id: 'i3' }],
      },
      { i1: 'Storage plan' },
      t,
      'en',
    )
    expect(lines).toEqual([
      'Usage with no matching item: GB, CPU_H',
      'Item currency differs from the account: Storage plan, Item',
      expect.stringMatching(/^Draft total below zero for: .*2027/),
      'Catch-up limit reached: the remaining cycles wait for the next run',
    ])
    expect(lines.join(' ')).not.toContain('i2')
  })

  it('shows an unknown warning as text, never as JSON, and nothing for empty or skipped-only warnings', () => {
    expect(describeRunWarnings({ new_thing: ['a', 'b'], flag_only: true, off_flag: false }, null, t)).toEqual(['New thing: a, b', 'Flag only'])
    expect(describeRunWarnings({ skipped_items: [{ item_id: 'i1' }], unmatched_usage_uoms: [] }, null, t)).toEqual([])
    expect(describeRunWarnings(null, null, t)).toEqual([])
  })
})
