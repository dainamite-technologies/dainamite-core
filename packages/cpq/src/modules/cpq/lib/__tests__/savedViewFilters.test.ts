/**
 * Walix iteration 2, feedback #4: a saved view (Perspective) of a CPQ list came
 * back without its filters. The framework keeps a saved view's filters only as
 * a v2 advanced-filter tree and drops the flat FilterBar values when it reads
 * the perspective. `CpqDataTable` stores the flat values as a tree and maps the
 * tree back.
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
  filterTreeToValues,
  filterValuesToTree,
  removeFilterNode,
  savedViewChipFields,
  savedViewRuleId,
} from '../savedViewFilters'

/** The inventory subscriptions filters (backend/cpq/inventory/SubscriptionsTable.tsx). */
const SUBSCRIPTION_DEFS: FilterDef[] = [
  { id: 'status', label: 'Status', type: 'select', options: [{ value: 'active', label: 'Active' }] },
  { id: 'billingCycle', label: 'Billing Cycle', type: 'select', options: [{ value: 'monthly', label: 'Monthly' }] },
  {
    id: 'expiringWithinDays',
    label: 'Expiring within (days)',
    type: 'select',
    options: [{ value: '30', label: '30 days' }],
  },
]

/** The offerings list checkbox filters (backend/cpq/offerings/page.tsx). */
const OFFERING_DEFS: FilterDef[] = [
  { id: 'lifecycleStatus', label: 'Lifecycle', type: 'select', options: [{ value: 'launched', label: 'Launched' }] },
  { id: 'isActive', label: 'Active', type: 'checkbox' },
  { id: 'isSellable', label: 'Sellable on its own', type: 'checkbox' },
]

function rule(field: string, operator: FilterRule['operator'], value: unknown): FilterRule {
  return { id: `r-${field}-${operator}`, type: 'rule', field, operator, value }
}

function tree(combinator: 'and' | 'or', children: FilterGroup['children']): AdvancedFilterTree {
  return { root: { id: 'g', type: 'group', combinator, children } }
}

function throughSavedView(input: AdvancedFilterTree): AdvancedFilterTree {
  const persisted = JSON.parse(JSON.stringify(serializeTreeForPersist(input))) as unknown
  expect(isPersistedFilterTree(persisted)).toBe(true)
  const restored = deserializeTreeFromPersist(persisted)
  if (!restored) throw new Error('not a persisted tree')
  return restored
}

describe('CPQ saved view filters', () => {
  it('stores the "Expiring 30d" view as a tree and restores it', () => {
    const values = { status: 'active', expiringWithinDays: '30' }
    const stored = filterValuesToTree(values, SUBSCRIPTION_DEFS)
    expect(stored.root).toMatchObject({ id: SAVED_VIEW_ROOT_ID, combinator: 'and' })
    expect(stored.root.children).toEqual([
      { id: savedViewRuleId('status'), type: 'rule', field: 'status', operator: 'is', value: 'active' },
      {
        id: savedViewRuleId('expiringWithinDays'),
        type: 'rule',
        field: 'expiringWithinDays',
        operator: 'is',
        value: '30',
      },
    ])
    expect(filterTreeToValues(throughSavedView(stored), SUBSCRIPTION_DEFS)).toEqual({ values, supported: true })
  })

  it('round-trips the checkbox filters, true and false', () => {
    const values = { lifecycleStatus: 'launched', isActive: true, isSellable: false }
    const stored = filterValuesToTree(values, OFFERING_DEFS)
    expect(stored.root.children.map((node) => node.type === 'rule' && node.operator)).toEqual(['is', 'is_true', 'is_false'])
    expect(filterTreeToValues(throughSavedView(stored), OFFERING_DEFS)).toEqual({ values, supported: true })
  })

  it('clears the filters for "No view" (an empty tree)', () => {
    expect(filterTreeToValues(filterValuesToTree({}, OFFERING_DEFS), OFFERING_DEFS)).toEqual({ values: {}, supported: true })
  })

  it.each<[string, AdvancedFilterTree]>([
    ['an OR of two rules', tree('or', [rule('status', 'is', 'active'), rule('billingCycle', 'is', 'monthly')])],
    ['an unknown field', tree('and', [rule('mrcAmount', 'greater_than', '10')])],
    ['an operator the route cannot express', tree('and', [rule('status', 'is_not', 'active')])],
    ['a value operator on a checkbox', tree('and', [rule('isActive', 'is', 'true')])],
  ])('refuses the whole tree for %s', (_name, input) => {
    const defs = [...SUBSCRIPTION_DEFS, ...OFFERING_DEFS]
    expect(filterTreeToValues(input, defs)).toEqual({ values: {}, supported: false })
  })

  it('removes a chip filter and labels chips', () => {
    expect(removeFilterNode({ status: 'active', isActive: true }, savedViewRuleId('isActive'))).toEqual({ status: 'active' })
    expect(savedViewChipFields(OFFERING_DEFS, {}).map((field) => [field.key, field.type])).toEqual([
      ['lifecycleStatus', 'select'],
      ['isActive', 'boolean'],
      ['isSellable', 'boolean'],
    ])
  })
})
