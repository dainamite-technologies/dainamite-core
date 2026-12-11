"use client"
import * as React from 'react'
import { useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { getWidgetSharedState } from '@open-mercato/ui/backend/injection/WidgetSharedState'
import { useRegisteredComponent } from '@open-mercato/ui/backend/injection/useRegisteredComponent'
import {
  detailHeaderActionsComponentId,
  type DetailHeaderActionsRowProps,
  type HeaderActionEntry,
} from '../lib/detailHeaderActions'

/**
 * One of the page's own buttons: stable `id` (the React key and the id a
 * `propsTransform` matches), `priority` (higher renders further left; the
 * page's priority table is the contract) and `node` (`null` / `false` hides
 * the action, e.g. the status does not allow it).
 */
export type DetailHeaderAction = HeaderActionEntry

type DetailHeaderActionsProps<TRecord> = DetailHeaderActionsRowProps<TRecord>

type RowItem = { key: string; priority: number; injected: boolean; index: number; node: React.ReactNode }

/**
 * The header action row of a record page, open to other modules.
 *
 * Pass it as `FormHeader`'s `actionsContent`: it returns a fragment, so the
 * page's buttons and the widgets injected on `spotId` share FormHeader's one
 * flex row. Items are sorted by priority (highest first); on a tie the page's
 * own button comes first. With nothing injected the row is the page's own
 * buttons in the order given.
 *
 * The row is also a UMES component handle,
 * `detailHeaderActionsComponentId(spotId)` (`section:<spot scope>.header-actions`):
 * a module's `widgets/components.ts` can hide or replace a built-in button by
 * its id with a `propsTransform` (`hideHeaderActions`, `replaceHeaderAction`),
 * or wrap / replace the whole row. Without an override it renders as before.
 */
export function DetailHeaderActions<TRecord>(props: DetailHeaderActionsProps<TRecord>) {
  const Row = useRegisteredComponent<DetailHeaderActionsProps<TRecord>>(
    detailHeaderActionsComponentId(props.spotId),
    DetailHeaderActionsRow as React.ComponentType<DetailHeaderActionsProps<TRecord>>,
  )
  // useRegisteredComponent keeps the component identity stable per handle (a ref), like
  // Open Mercato's own DataTable / NotesSection hosts: not a component created per render.
  // eslint-disable-next-line react-hooks/static-components
  return <Row {...props} />
}

function DetailHeaderActionsRow<TRecord>({
  spotId,
  context,
  actions,
  trailing,
}: DetailHeaderActionsProps<TRecord>) {
  // Like Open Mercato's InjectionSpot: widgets' `eventHandlers.onLoad` runs once they load.
  const { widgets } = useInjectionWidgets(spotId, { context, triggerOnLoad: true })

  const items = React.useMemo<RowItem[]>(() => {
    const own: RowItem[] = actions
      .filter((action) => action.node !== null && action.node !== undefined && action.node !== false)
      .map((action, index) => ({
        key: `own:${action.id}`,
        priority: action.priority,
        injected: false,
        index,
        node: action.node,
      }))
    const injected: RowItem[] = (widgets ?? []).map((widget, index) => {
      // The loader always sets `placement.priority` (the injection-table value, default 0).
      const priority = widget.placement?.priority ?? 0
      return {
        key: `widget:${widget.widgetId}`,
        priority: typeof priority === 'number' ? priority : 0,
        injected: true,
        index,
        // Same context shape as Open Mercato's InjectionSpot: plus the module's `sharedState`.
        node: (
          <widget.module.Widget
            context={{ ...context, sharedState: getWidgetSharedState(widget.moduleId) }}
            data={context.record}
          />
        ),
      }
    })
    return [...own, ...injected].sort(
      (a, b) => b.priority - a.priority || Number(a.injected) - Number(b.injected) || a.index - b.index,
    )
  }, [actions, widgets, context])

  if (items.length === 0 && !trailing) return null

  return (
    <>
      {items.map((item) => (
        <React.Fragment key={item.key}>{item.node}</React.Fragment>
      ))}
      {trailing}
    </>
  )
}
