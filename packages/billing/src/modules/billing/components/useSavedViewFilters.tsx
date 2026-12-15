"use client"
import * as React from 'react'
import type { RowData } from '@tanstack/react-table'
import type { DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { FilterOverlay, type FilterDef, type FilterValues } from '@open-mercato/ui/backend/FilterOverlay'
import { ActiveFilterChips } from '@open-mercato/ui/backend/filters/ActiveFilterChips'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import {
  filterTreeToValues,
  filterValuesToTree,
  removeFilterNode,
  savedViewChipFields,
} from '../lib/savedViewFilters'

const EMPTY_VALUES: FilterValues = {}
const EMPTY_DEFS: FilterDef[] = []

/**
 * Makes a FilterBar list's filters part of its saved views (Perspectives).
 *
 * The framework keeps a saved view's filters only as an advanced-filter tree,
 * and DataTable saves and restores one only through `advancedFilter`
 * (`lib/savedViewFilters.ts`). For a table with `perspective`, `filters` and
 * `onFiltersApply` (and no `advancedFilter` or `toolbar` of its own) this
 * returns DataTable props that:
 *   - pass the page's flat values as a tree (`advancedFilter.value`), so
 *     "Save view" stores them in the shape the framework keeps;
 *   - map a restored tree back to flat values (`onApplyTree`: picking a view,
 *     a reload with an active view, "No view" which clears them);
 *   - keep the same filter form: `externalPopover` hides DataTable's own
 *     filter builder, its "Filters" button opens the FilterOverlay returned as
 *     `overlay` (the FilterBar's form), and the active filters show as the
 *     framework's filter chips.
 * `onFiltersApply` / `onFiltersClear` are not passed on: with `onApplyTree`
 * set, DataTable calls `onFiltersApply({})` right after restoring a tree,
 * which would wipe the restored filters.
 */
export function useSavedViewFilters<T extends RowData>(
  props: DataTableProps<T>,
): { props: DataTableProps<T>; overlay: React.ReactNode } {
  const t = useT()
  const defs = props.filters ?? EMPTY_DEFS
  const values = props.filterValues ?? EMPTY_VALUES
  const enabled = Boolean(
    props.perspective?.tableId && defs.length > 0 && props.onFiltersApply && !props.advancedFilter && !props.toolbar,
  )
  const [open, setOpen] = React.useState(false)

  const latest = React.useRef({ apply: props.onFiltersApply, clear: props.onFiltersClear, defs, values })
  React.useEffect(() => {
    latest.current = { apply: props.onFiltersApply, clear: props.onFiltersClear, defs, values }
  }, [props.onFiltersApply, props.onFiltersClear, defs, values])

  const apply = React.useCallback((next: FilterValues) => latest.current.apply?.(next), [])
  const clear = React.useCallback(() => {
    if (latest.current.clear) latest.current.clear()
    else latest.current.apply?.({})
  }, [])
  const applyTree = React.useCallback(
    (tree: AdvancedFilterTree) => {
      const result = filterTreeToValues(tree, latest.current.defs)
      if (!result.supported) {
        flash(
          t(
            'billing.saved_views.unsupported_filters',
            'This saved view has filters this list cannot apply. It is shown without filters.',
          ),
          'warning',
        )
      }
      apply(result.values)
    },
    [apply, t],
  )
  const removeNode = React.useCallback(
    (nodeId: string) => apply(removeFilterNode(latest.current.values, nodeId)),
    [apply],
  )
  const openOverlay = React.useCallback(() => setOpen(true), [])

  const tree = React.useMemo(() => filterValuesToTree(values, defs), [values, defs])
  const fields = React.useMemo(() => savedViewChipFields(defs, values), [defs, values])
  const advancedFilter = React.useMemo<NonNullable<DataTableProps<T>['advancedFilter']>>(
    () => ({
      fields,
      value: tree,
      onChange: applyTree,
      onApply: () => setOpen(false),
      onClear: clear,
      externalPopover: true,
      onTriggerClick: openOverlay,
      onApplyTree: applyTree,
    }),
    [applyTree, clear, fields, openOverlay, tree],
  )

  if (!enabled) return { props, overlay: null }

  const rest: DataTableProps<T> = { ...props }
  delete rest.filters
  delete rest.onFiltersApply
  delete rest.onFiltersClear
  return {
    props: {
      ...rest,
      filterValues: values,
      advancedFilter,
      activeFilterChips: (
        <>
          <ActiveFilterChips
            tree={tree}
            fields={fields}
            popoverOpen={open}
            onRemoveNode={removeNode}
            onOpen={openOverlay}
          />
          {props.activeFilterChips}
        </>
      ),
    },
    overlay: (
      <FilterOverlay
        title={t('ui.filterOverlay.title', 'Filters')}
        filters={defs}
        initialValues={values}
        open={open}
        onOpenChange={setOpen}
        onApply={apply}
        onClear={clear}
      />
    ),
  }
}
