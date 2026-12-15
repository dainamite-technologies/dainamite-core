/**
 * Saved views (Open Mercato "Perspectives") for the CPQ lists that filter with
 * the flat FilterBar (`filters` + `filterValues`): `CpqListView` and the
 * inventory tables, through `components/CpqDataTable.tsx`.
 *
 * The framework keeps a saved view's filters only as a v2 advanced-filter tree
 * (`{ v: 2, root }`): `@open-mercato/core` `perspectiveService`
 * (`maybeMigrateLegacyFilterValues`) drops a flat `filterValues` record every
 * time it reads a perspective, and DataTable persists a tree only when the page
 * passes `advancedFilter`. These pure helpers translate between the page's flat
 * values and that tree, so the list keeps its filter form and its API query
 * params (the routes never see the tree).
 *
 * Same mapping as `@dainamite/billing` `lib/savedViewFilters.ts` (the packages
 * do not depend on each other). Mapping, per FilterDef type (one rule per filter, in the order of the defs,
 * all in one AND group):
 *   - `select`: `is` <string>; with `multiple` (or an array value) `is_any_of` <string[]>
 *   - `text`, `combobox`: `is` <string>
 *   - `checkbox`: `is_true` / `is_false`
 *   - `tags`: `is_any_of` <string[]>
 *   - `dateRange`: `between` [from | null, to | null]
 *
 * A tree the list cannot express (an OR of two or more nodes, an unknown field,
 * an operator other than the one above, two rules on one field) is refused as
 * a whole: `filterTreeToValues` returns `supported: false` and no values, and
 * the caller tells the user. Applying part of it would show other rows than the
 * view promises. Trees written by `filterValuesToTree` always map back.
 */
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterOverlay'
import type {
  AdvancedFilterTree,
  FilterGroup,
  FilterRule,
} from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { FilterFieldDef, FilterFieldType, FilterOperator } from '@open-mercato/shared/lib/query/advanced-filter'

/** Fixed node ids keep the tree (and so the saved view) identical across renders and reloads. */
export const SAVED_VIEW_ROOT_ID = 'saved-view-root'
const RULE_ID_PREFIX = 'saved-view:'

export function savedViewRuleId(filterId: string): string {
  return `${RULE_ID_PREFIX}${filterId}`
}

/** The filter id a rule node of `filterValuesToTree` stands for, or null. */
export function filterIdOfRule(nodeId: string): string | null {
  return nodeId.startsWith(RULE_ID_PREFIX) ? nodeId.slice(RULE_ID_PREFIX.length) : null
}

type RuleBody = { operator: FilterOperator; value: unknown }

function nonEmptyString(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return null
  return value.trim().length > 0 ? value : null
}

function stringList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value]
  return list.map(nonEmptyString).filter((entry): entry is string => entry !== null)
}

function isMultiSelect(def: FilterDef, value: unknown): boolean {
  return def.type === 'tags' || (def.type === 'select' && (def.multiple === true || Array.isArray(value)))
}

function ruleBodyFor(def: FilterDef, value: unknown): RuleBody | null {
  if (value === undefined || value === null) return null
  switch (def.type) {
    case 'checkbox':
      if (value === true || value === 'true') return { operator: 'is_true', value: null }
      if (value === false || value === 'false') return { operator: 'is_false', value: null }
      return null
    case 'dateRange': {
      if (typeof value !== 'object' || Array.isArray(value)) return null
      const range = value as { from?: unknown; to?: unknown }
      const from = nonEmptyString(range.from)
      const to = nonEmptyString(range.to)
      if (!from && !to) return null
      return { operator: 'between', value: [from, to] }
    }
    default: {
      if (isMultiSelect(def, value)) {
        const list = stringList(value)
        return list.length > 0 ? { operator: 'is_any_of', value: list } : null
      }
      const single = nonEmptyString(value)
      return single ? { operator: 'is', value: single } : null
    }
  }
}

/** The flat values of a FilterBar list as an AND tree (one rule per set filter). */
export function filterValuesToTree(values: FilterValues, defs: FilterDef[]): AdvancedFilterTree {
  const children: FilterRule[] = []
  for (const def of defs) {
    const body = ruleBodyFor(def, values[def.id])
    if (!body) continue
    children.push({ id: savedViewRuleId(def.id), type: 'rule', field: def.id, ...body })
  }
  return { root: { id: SAVED_VIEW_ROOT_ID, type: 'group', combinator: 'and', children } }
}

type Mapped = { ok: true; value: unknown } | { ok: false }
const REFUSED: Mapped = { ok: false }

function valueFor(def: FilterDef, rule: FilterRule): Mapped {
  switch (def.type) {
    case 'checkbox':
      if (rule.operator === 'is_true') return { ok: true, value: true }
      if (rule.operator === 'is_false') return { ok: true, value: false }
      return REFUSED
    case 'dateRange': {
      if (rule.operator !== 'between' || !Array.isArray(rule.value) || rule.value.length !== 2) return REFUSED
      const from = nonEmptyString(rule.value[0])
      const to = nonEmptyString(rule.value[1])
      if (!from && !to) return REFUSED
      const range: Record<string, string> = {}
      if (from) range.from = from
      if (to) range.to = to
      return { ok: true, value: range }
    }
    default: {
      const multi = def.type === 'tags' || (def.type === 'select' && def.multiple === true)
      if (rule.operator === 'is_any_of') {
        if (!Array.isArray(rule.value)) return REFUSED
        const list = stringList(rule.value)
        if (list.length === 0 || list.length !== rule.value.length) return REFUSED
        if (multi) return { ok: true, value: list }
        // A single-value filter can hold "any of" one value only.
        return def.type === 'select' && list.length === 1 ? { ok: true, value: list[0] } : REFUSED
      }
      if (rule.operator === 'is' || rule.operator === 'equals') {
        const single = nonEmptyString(rule.value)
        if (!single) return REFUSED
        return { ok: true, value: multi ? [single] : single }
      }
      return REFUSED
    }
  }
}

/** Collects the rules of an AND tree; null when an OR joins two or more nodes. */
function andRules(group: FilterGroup): FilterRule[] | null {
  if (group.combinator !== 'and' && group.children.length > 1) return null
  const rules: FilterRule[] = []
  for (const child of group.children) {
    if (child.type === 'rule') {
      rules.push(child)
      continue
    }
    const nested = andRules(child)
    if (!nested) return null
    rules.push(...nested)
  }
  return rules
}

export type TreeToValuesResult = {
  values: FilterValues
  /** False when the tree holds something the list cannot express; `values` is then empty. */
  supported: boolean
}

/** A saved view's tree back to the list's flat values (see the module comment for what is refused). */
export function filterTreeToValues(tree: AdvancedFilterTree | null | undefined, defs: FilterDef[]): TreeToValuesResult {
  if (!tree || !tree.root || !Array.isArray(tree.root.children)) return { values: {}, supported: true }
  const rules = andRules(tree.root)
  if (!rules) return { values: {}, supported: false }
  const byId = new Map(defs.map((def) => [def.id, def]))
  const values: FilterValues = {}
  for (const rule of rules) {
    const def = byId.get(rule.field)
    if (!def || rule.field in values) return { values: {}, supported: false }
    const mapped = valueFor(def, rule)
    if (!mapped.ok) return { values: {}, supported: false }
    values[rule.field] = mapped.value
  }
  return { values, supported: true }
}

/** The flat values without the filter a chip (rule node) stands for. */
export function removeFilterNode(values: FilterValues, nodeId: string): FilterValues {
  const filterId = filterIdOfRule(nodeId)
  if (!filterId || !(filterId in values)) return values
  const next = { ...values }
  delete next[filterId]
  return next
}

const FIELD_TYPE: Record<FilterDef['type'], FilterFieldType> = {
  select: 'select',
  combobox: 'select',
  text: 'text',
  checkbox: 'boolean',
  dateRange: 'date',
  tags: 'tags',
}

/**
 * Field defs for the framework's `ActiveFilterChips`: labels and option labels
 * from the FilterDefs. A filter that names its value with `formatValue` (an id
 * shown as a name) gets an option for each current value, so the chip shows
 * the same text the FilterBar chip did.
 */
export function savedViewChipFields(defs: FilterDef[], values: FilterValues): FilterFieldDef[] {
  return defs.map((def) => {
    const options = (def.options ?? []).map((option) => ({ value: option.value, label: option.label }))
    if (def.formatValue) {
      for (const value of stringList(values[def.id])) {
        if (options.some((option) => option.value === value)) continue
        options.push({ value, label: def.formatValue(value) || value })
      }
    }
    const field: FilterFieldDef = { key: def.id, label: def.label, type: FIELD_TYPE[def.type] ?? 'text' }
    if (options.length > 0) field.options = options
    return field
  })
}
