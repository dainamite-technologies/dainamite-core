/**
 * Walix iteration 2, feedback #4: a saved view of the accounts list ("billing
 * accounts in grace or lapsed") came back without its filters. The framework
 * keeps a saved view's filters only as a v2 advanced-filter tree; the flat
 * FilterBar values are dropped when the perspective is read. The list now
 * stores its flat values as a tree and maps the tree back.
 */
import type { FilterDef } from '@open-mercato/ui/backend/FilterOverlay'
import {
  deserializeTreeFromPersist,
  isPersistedFilterTree,
  serializeTreeForPersist,
  type AdvancedFilterTree,
  type FilterGroup,
  type FilterRule,
} from '@open-mercato/shared/lib/query/advanced-filter-tree'
import {
  SAVED_VIEW_ROOT_ID,
  filterIdOfRule,
  filterTreeToValues,
  filterValuesToTree,
  removeFilterNode,
  savedViewChipFields,
  savedViewRuleId,
} from '../../lib/savedViewFilters'

/** The accounts list filters (backend/billing/accounts/page.tsx), labels shortened. */
const ACCOUNT_DEFS: FilterDef[] = [
  { id: 'billCycle', label: 'Bill cycle', type: 'select', options: [{ value: 'monthly', label: 'Monthly' }] },
  { id: 'currencyCode', label: 'Currency', type: 'text' },
  { id: 'billingMode', label: 'Mode', type: 'select', options: [{ value: 'prepaid', label: 'Prepaid' }] },
  { id: 'needsAttention', label: 'Needs attention', type: 'select', options: [{ value: 'true', label: 'Yes' }] },
  {
    id: 'fundingState',
    label: 'Funding state',
    type: 'select',
    multiple: true,
    options: [
      { value: 'grace', label: 'Grace' },
      { value: 'lapsed', label: 'Lapsed' },
    ],
  },
  { id: 'hasShortfall', label: 'Has shortfall', type: 'select', options: [{ value: 'true', label: 'Yes' }] },
  { id: 'suspended', label: 'Suspended lines', type: 'select', options: [{ value: 'true', label: 'Yes' }] },
  {
    id: 'isActive',
    label: 'Active',
    type: 'select',
    options: [
      { value: 'true', label: 'Active' },
      { value: 'false', label: 'Inactive' },
    ],
  },
]

const OTHER_DEFS: FilterDef[] = [
  { id: 'archived', label: 'Archived', type: 'checkbox' },
  { id: 'period', label: 'Period', type: 'dateRange' },
  { id: 'tags', label: 'Tags', type: 'tags' },
  { id: 'accountId', label: 'Account', type: 'combobox' },
]

function rule(field: string, operator: FilterRule['operator'], value: unknown): FilterRule {
  return { id: `r-${field}-${operator}`, type: 'rule', field, operator, value }
}

function group(combinator: 'and' | 'or', children: FilterGroup['children'], id = 'g'): FilterGroup {
  return { id, type: 'group', combinator, children }
}

function tree(root: FilterGroup): AdvancedFilterTree {
  return { root }
}

/** What a saved view goes through: DataTable persists it, the API stores JSON, a reload reads it back. */
function throughSavedView(input: AdvancedFilterTree): AdvancedFilterTree {
  const persisted = JSON.parse(JSON.stringify(serializeTreeForPersist(input))) as unknown
  expect(isPersistedFilterTree(persisted)).toBe(true)
  const restored = deserializeTreeFromPersist(persisted)
  if (!restored) throw new Error('not a persisted tree')
  return restored
}

describe('filterValuesToTree', () => {
  it('gives an empty AND tree for no filters', () => {
    expect(filterValuesToTree({}, ACCOUNT_DEFS)).toEqual({
      root: { id: SAVED_VIEW_ROOT_ID, type: 'group', combinator: 'and', children: [] },
    })
  })

  it('writes one rule per set filter, in the order of the filter defs, with fixed ids', () => {
    const values = { isActive: 'false', fundingState: ['grace', 'lapsed'], needsAttention: 'true', currencyCode: 'COP' }
    const result = filterValuesToTree(values, ACCOUNT_DEFS)
    expect(result.root.children).toEqual([
      { id: savedViewRuleId('currencyCode'), type: 'rule', field: 'currencyCode', operator: 'is', value: 'COP' },
      { id: savedViewRuleId('needsAttention'), type: 'rule', field: 'needsAttention', operator: 'is', value: 'true' },
      {
        id: savedViewRuleId('fundingState'),
        type: 'rule',
        field: 'fundingState',
        operator: 'is_any_of',
        value: ['grace', 'lapsed'],
      },
      { id: savedViewRuleId('isActive'), type: 'rule', field: 'isActive', operator: 'is', value: 'false' },
    ])
    // Same values, same tree: the view is not reported as changed after a reload.
    expect(filterValuesToTree({ ...values }, ACCOUNT_DEFS)).toEqual(result)
  })

  it('skips empty values and keys that are not filters of the list', () => {
    const result = filterValuesToTree(
      { currencyCode: '  ', fundingState: [], billCycle: undefined, needsAttention: null, page: '3' },
      ACCOUNT_DEFS,
    )
    expect(result.root.children).toEqual([])
  })

  it('takes a single value of a multi-select as a one-item list', () => {
    const result = filterValuesToTree({ fundingState: 'grace' }, ACCOUNT_DEFS)
    expect(result.root.children[0]).toMatchObject({ operator: 'is_any_of', value: ['grace'] })
  })

  it('maps checkbox, date range, tags and combobox filters', () => {
    const result = filterValuesToTree(
      { archived: false, period: { from: '2026-01-01' }, tags: ['a', 'b'], accountId: 'acc-1' },
      OTHER_DEFS,
    )
    expect(result.root.children.map((node) => node.type === 'rule' && [node.field, node.operator, node.value])).toEqual([
      ['archived', 'is_false', null],
      ['period', 'between', ['2026-01-01', null]],
      ['tags', 'is_any_of', ['a', 'b']],
      ['accountId', 'is', 'acc-1'],
    ])
  })
})

describe('filterTreeToValues', () => {
  it('restores the values of a saved view ("billing accounts in grace or lapsed")', () => {
    const values = { fundingState: ['grace', 'lapsed'], isActive: 'true' }
    const restored = throughSavedView(filterValuesToTree(values, ACCOUNT_DEFS))
    expect(filterTreeToValues(restored, ACCOUNT_DEFS)).toEqual({ values, supported: true })
  })

  it('round-trips every accounts filter', () => {
    const values = {
      billCycle: 'monthly',
      currencyCode: 'COP',
      billingMode: 'prepaid',
      needsAttention: 'true',
      fundingState: ['lapsed'],
      hasShortfall: 'true',
      suspended: 'true',
      isActive: 'false',
    }
    expect(filterTreeToValues(throughSavedView(filterValuesToTree(values, ACCOUNT_DEFS)), ACCOUNT_DEFS)).toEqual({
      values,
      supported: true,
    })
  })

  it('round-trips checkbox, date range, tags and combobox filters', () => {
    const values = { archived: true, period: { from: '2026-01-01', to: '2026-01-31' }, tags: ['a'], accountId: 'acc-1' }
    expect(filterTreeToValues(filterValuesToTree(values, OTHER_DEFS), OTHER_DEFS)).toEqual({ values, supported: true })
  })

  it('clears the filters for an empty tree or none ("No view")', () => {
    expect(filterTreeToValues(filterValuesToTree({}, ACCOUNT_DEFS), ACCOUNT_DEFS)).toEqual({ values: {}, supported: true })
    expect(filterTreeToValues(null, ACCOUNT_DEFS)).toEqual({ values: {}, supported: true })
  })

  it('accepts nested AND groups and an OR with one node: they mean the same as a flat AND', () => {
    const nested = tree(
      group('and', [
        rule('needsAttention', 'is', 'true'),
        group('or', [rule('billingMode', 'is', 'prepaid')], 'single'),
        group('and', [rule('fundingState', 'is', 'grace')], 'inner'),
      ]),
    )
    expect(filterTreeToValues(nested, ACCOUNT_DEFS)).toEqual({
      values: { needsAttention: 'true', billingMode: 'prepaid', fundingState: ['grace'] },
      supported: true,
    })
  })

  it('takes "any of" one value on a single-value select', () => {
    expect(filterTreeToValues(tree(group('and', [rule('isActive', 'is_any_of', ['true'])])), ACCOUNT_DEFS)).toEqual({
      values: { isActive: 'true' },
      supported: true,
    })
  })

  it.each<[string, AdvancedFilterTree]>([
    [
      'an OR of two rules (the list can only AND its filters)',
      tree(group('or', [rule('needsAttention', 'is', 'true'), rule('suspended', 'is', 'true')])),
    ],
    [
      'an OR group of two rules inside the AND',
      tree(
        group('and', [
          rule('isActive', 'is', 'true'),
          group('or', [rule('billingMode', 'is', 'prepaid'), rule('hasShortfall', 'is', 'true')], 'or'),
        ]),
      ),
    ],
    ['a field the list does not filter by', tree(group('and', [rule('balanceDue', 'greater_than', '0')]))],
    ['an operator the route cannot express', tree(group('and', [rule('currencyCode', 'contains', 'CO')]))],
    ['a negated value', tree(group('and', [rule('billingMode', 'is_not', 'prepaid')]))],
    ['"any of" two values on a single-value select', tree(group('and', [rule('isActive', 'is_any_of', ['true', 'false'])]))],
    [
      'two rules on one field',
      tree(group('and', [rule('billingMode', 'is', 'prepaid'), { ...rule('billingMode', 'is', 'postpaid'), id: 'dup' }])),
    ],
    ['an empty value', tree(group('and', [rule('currencyCode', 'is', '')]))],
  ])('refuses the whole tree for %s', (_name, input) => {
    expect(filterTreeToValues(input, ACCOUNT_DEFS)).toEqual({ values: {}, supported: false })
  })
})

describe('chips', () => {
  it('removes the filter a chip stands for', () => {
    const values = { needsAttention: 'true', fundingState: ['grace'] }
    expect(removeFilterNode(values, savedViewRuleId('fundingState'))).toEqual({ needsAttention: 'true' })
    expect(removeFilterNode(values, 'something-else')).toBe(values)
    expect(filterIdOfRule(savedViewRuleId('isActive'))).toBe('isActive')
    expect(filterIdOfRule('other')).toBeNull()
  })

  it('labels chips with the filter labels, option labels and formatted values', () => {
    const defs: FilterDef[] = [
      ACCOUNT_DEFS[4],
      { id: 'billAccountId', label: 'Billing Account', type: 'text', formatValue: (id) => (id === 'acc-1' ? 'Acme' : id) },
      OTHER_DEFS[0],
    ]
    const fields = savedViewChipFields(defs, { billAccountId: 'acc-1' })
    expect(fields).toEqual([
      {
        key: 'fundingState',
        label: 'Funding state',
        type: 'select',
        options: [
          { value: 'grace', label: 'Grace' },
          { value: 'lapsed', label: 'Lapsed' },
        ],
      },
      { key: 'billAccountId', label: 'Billing Account', type: 'text', options: [{ value: 'acc-1', label: 'Acme' }] },
      { key: 'archived', label: 'Archived', type: 'boolean' },
    ])
  })
})
