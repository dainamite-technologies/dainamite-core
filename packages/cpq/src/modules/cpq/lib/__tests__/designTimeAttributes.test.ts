import {
  activeDesignTimeAttributes,
  dynamicOptionsKey,
  dynamicOptionsSource,
  effectiveBoolean,
  formatDesignTimeValue,
  isChoiceAttribute,
  toValueList,
  type DesignTimeAttribute,
} from '../designTimeAttributes'

const attr = (extra: Partial<DesignTimeAttribute>): DesignTimeAttribute => ({
  code: 'x',
  name: 'X',
  attributeType: 'text',
  resolutionTime: 'design_time',
  options: null,
  constraints: null,
  helpText: null,
  isRequired: true,
  isActive: true,
  ...extra,
})

const tier = attr({
  code: 'tier',
  attributeType: 'select',
  options: [],
  constraints: { dynamicOptionsSource: { type: 'pricing_table', tableCode: 'T', dimensionKey: 'tier', filterByDimension: { region: '$region', fixed: 'eu' } } },
})

describe('activeDesignTimeAttributes', () => {
  it('keeps active design-time attributes only, in sort order (the server ignores the rest)', () => {
    const result = activeDesignTimeAttributes([
      attr({ code: 'b', sortOrder: 2 }),
      attr({ code: 'inactive', isActive: false }),
      attr({ code: 'runtime', resolutionTime: 'run_time' }),
      attr({ code: 'a', sortOrder: 1 }),
    ])
    expect(result.map((a) => a.code)).toEqual(['a', 'b'])
  })
})

describe('dynamicOptionsSource / dynamicOptionsKey', () => {
  it('uses a pricing-table source when there are no static options, including options: []', () => {
    expect(dynamicOptionsSource(tier)).toMatchObject({ tableCode: 'T' })
    expect(dynamicOptionsSource({ ...tier, options: null })).toMatchObject({ tableCode: 'T' })
  })

  it('ignores the source when static options exist, or when it is incomplete', () => {
    expect(dynamicOptionsSource({ ...tier, options: [{ value: 'a', label: 'A' }] })).toBeNull()
    expect(dynamicOptionsSource(attr({ constraints: { dynamicOptionsSource: { type: 'pricing_table' } } }))).toBeNull()
  })

  it('changes only when a $-referenced value changes', () => {
    const base = dynamicOptionsKey(tier, { region: 'eu', other: 1 })
    expect(dynamicOptionsKey(tier, { region: 'eu', other: 2 })).toBe(base)
    expect(dynamicOptionsKey(tier, { region: 'us', other: 1 })).not.toBe(base)
    expect(dynamicOptionsKey(attr({}), {})).toBeNull()
  })
})

describe('toValueList', () => {
  it.each([
    [['a', 'b'], ['a', 'b']],
    ['a', ['a']],
    ['', []],
    [null, []],
    [['a', 1, ''], ['a']],
  ])('%p -> %p', (input, expected) => {
    expect(toValueList(input)).toEqual(expected)
  })
})

describe('formatDesignTimeValue', () => {
  const options = [{ value: '100mb', label: '100 Mbps' }, { value: '300mb', label: '300 Mbps' }]
  const yesNo = { yes: 'Yes', no: 'No' }

  it('shows option labels, never the stored code, for select and multi-select', () => {
    expect(formatDesignTimeValue({ attributeType: 'select' }, '300mb', options, yesNo)).toBe('300 Mbps')
    expect(formatDesignTimeValue({ attributeType: 'multi-select' }, ['100mb', '300mb'], options, yesNo)).toBe('100 Mbps, 300 Mbps')
  })

  it('falls back to the value when no option matches, and to empty for no value', () => {
    expect(formatDesignTimeValue({ attributeType: 'select' }, 'other', options, yesNo)).toBe('other')
    expect(formatDesignTimeValue({ attributeType: 'text' }, null, [], yesNo)).toBe('')
  })

  it('shows a missing boolean as No (the server counts it as false)', () => {
    expect(formatDesignTimeValue({ attributeType: 'boolean' }, undefined, [], yesNo)).toBe('No')
    expect(formatDesignTimeValue({ attributeType: 'boolean' }, true, [], yesNo)).toBe('Yes')
  })
})

describe('isChoiceAttribute', () => {
  it.each([['select', true], ['enum', true], ['multi-select', true], ['text', false], ['reference', false]])('%s -> %s', (type, expected) => {
    expect(isChoiceAttribute({ attributeType: type })).toBe(expected)
  })
})

describe('effectiveBoolean', () => {
  const yesNo = { yes: 'Yes', no: 'No' }
  it('uses the boolean default for a missing value, like the server', () => {
    const flag = attr({ attributeType: 'boolean', defaultValue: true })
    expect(effectiveBoolean(flag, undefined)).toBe(true)
    expect(effectiveBoolean(flag, null)).toBe(true)
    expect(formatDesignTimeValue(flag, undefined, [], yesNo)).toBe('Yes')
  })
  it('falls back to false without a boolean default', () => {
    const flag = attr({ attributeType: 'boolean' })
    expect(effectiveBoolean(flag, undefined)).toBe(false)
    expect(formatDesignTimeValue(flag, undefined, [], yesNo)).toBe('No')
  })
  it('keeps an explicit value', () => {
    const flag = attr({ attributeType: 'boolean', defaultValue: true })
    expect(effectiveBoolean(flag, false)).toBe(false)
    expect(effectiveBoolean(flag, true)).toBe(true)
  })
})
