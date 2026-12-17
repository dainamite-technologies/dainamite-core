/**
 * Injection spots for extra buttons in the header action row of every CPQ
 * record page (the row next to the page's own buttons, not a row below it).
 *
 * A widget on one of these spots renders ONE inline element (a `Button` or a
 * small inline group). It gets `DetailHeaderActionsContext` as `context` and
 * the record as `data`. Order comes from `priority` in the injection table:
 * higher renders further left. The page's own buttons use the priorities
 * below; a widget without `priority` (0) goes after them and before the
 * trailing "More actions" menu, which always stays last.
 *
 * ```ts
 * // widgets/injection-table.ts of the module that adds the button
 * 'cpq.quote.detail:header-actions': [
 *   { widgetId: 'acme.injection.quote-pdf', priority: 450 }, // between "View Sales Quote" and "Add Offering"
 * ],
 * ```
 *
 * Spot ids and built-in priorities are a public contract: change them only
 * with a changeset and a MIGRATION.md entry.
 */

import type { ReactNode } from 'react'

/**
 * Component handle of a record page's header action row (UMES component
 * replacement): `section:<module>.<entity>.detail.header-actions`, i.e. the
 * spot id with `:` turned into `.` (the same id as Open Mercato's
 * `ComponentReplacementHandles.section('<module>.<entity>.detail', 'header-actions')`).
 *
 * A module overrides the row from its `widgets/components.ts`. A
 * `propsTransform` gets the row's props (`spotId`, `context`, `actions`,
 * `trailing`) and returns new ones, so it can hide or replace a built-in
 * button by its action id; `wrapper` and `replacement` work too.
 *
 * ```ts
 * // widgets/components.ts of the module that changes the row
 * import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
 * export const componentOverrides: ComponentOverride[] = [
 *   {
 *     target: { componentId: detailHeaderActionsComponentId(CPQ_ORDER_HEADER_ACTIONS.spotId) },
 *     priority: 100,
 *     propsTransform: hideHeaderActions('some-action-id'),
 *   },
 * ]
 * ```
 *
 * The handle and the action ids a page lists in `actionIds` are a public
 * contract, like the spot ids.
 */
export function detailHeaderActionsComponentId(spotId: string): string {
  const separator = spotId.lastIndexOf(':')
  const scope = separator === -1 ? spotId : spotId.slice(0, separator)
  const section = separator === -1 ? 'header-actions' : spotId.slice(separator + 1)
  return `section:${scope}.${section}`
}

/** One of the page's own buttons in the row. */
export type HeaderActionEntry = {
  /** Stable id (the page's `actionIds` lists the public ones). */
  id: string
  /** Higher renders further left. */
  priority: number
  /** The button; `null` / `false` when the page hides it in the current state. */
  node: ReactNode
}

/** Props of the header action row: what a `propsTransform` gets and returns. */
export type DetailHeaderActionsRowProps<TRecord = unknown> = {
  /** Spot whose widgets are rendered as extra buttons in this row. */
  spotId: string
  context: DetailHeaderActionsContext<TRecord>
  /** The page's own buttons. */
  actions: HeaderActionEntry[]
  /** Rendered last, after every injected button (the "More actions" menu). */
  trailing?: ReactNode
}

function rowActions(props: unknown): HeaderActionEntry[] | null {
  const actions = (props as { actions?: unknown } | null)?.actions
  return Array.isArray(actions) ? (actions as HeaderActionEntry[]) : null
}

/**
 * `propsTransform` that removes the page's own buttons with these action ids.
 * Injected widgets and the trailing menu stay.
 */
export function hideHeaderActions(...ids: string[]): <P>(props: P) => P {
  const hidden = new Set(ids)
  return <P,>(props: P): P => {
    const actions = rowActions(props)
    if (!actions) return props
    return { ...props, actions: actions.filter((action) => !hidden.has(action.id)) }
  }
}

/**
 * `propsTransform` that renders another node for the page's button with this
 * action id (same place, same priority). `render` gets the built-in entry (its
 * `node` is `null` when the page hides it in the current state) and the row's
 * props (`context.record`, `context.reload`); returning `null` hides it.
 */
export function replaceHeaderAction<TRecord = unknown>(
  id: string,
  render: (action: HeaderActionEntry, props: DetailHeaderActionsRowProps<TRecord>) => ReactNode,
): <P>(props: P) => P {
  return <P,>(props: P): P => {
    const actions = rowActions(props)
    if (!actions) return props
    const row = props as unknown as DetailHeaderActionsRowProps<TRecord>
    return {
      ...props,
      actions: actions.map((action) => (action.id === id ? { ...action, node: render(action, row) } : action)),
    }
  }
}

export type DetailHeaderActionsContext<TRecord = unknown> = {
  /** Id of the record the page shows (the page's `[id]` route param). */
  recordId: string
  /** The record as the page loaded it from its API. */
  record: TRecord
  /** Reloads the page's record, e.g. after the injected button changed it. */
  reload?: () => void | Promise<void>
}

export const CPQ_QUOTE_HEADER_ACTIONS = {
  spotId: 'cpq.quote.detail:header-actions',
  priorities: {
    viewSalesQuote: 500,
    /** Only one of goToOrder / cancelConfiguration / addOffering shows at a time. */
    goToOrder: 400,
    cancelConfiguration: 400,
    addOffering: 400,
    modifySubscription: 300,
    convertToOrder: 200,
  },
} as const

export const CPQ_ORDER_HEADER_ACTIONS = {
  spotId: 'cpq.order.detail:header-actions',
  /** UMES handle of the row: `section:cpq.order.detail.header-actions`. */
  componentId: detailHeaderActionsComponentId('cpq.order.detail:header-actions'),
  priorities: {
    viewSalesOrder: 500,
    sourceQuote: 400,
    activate: 300,
    cancel: 200,
  },
  /** Ids of the built-in buttons, for `hideHeaderActions` / `replaceHeaderAction`. */
  actionIds: {
    viewSalesOrder: 'view-sales-order',
    sourceQuote: 'source-quote',
    activate: 'activate',
    cancel: 'cancel',
  },
} as const

export const CPQ_SUBSCRIPTION_HEADER_ACTIONS = {
  spotId: 'cpq.subscription.detail:header-actions',
  /** UMES handle of the row: `section:cpq.subscription.detail.header-actions`. */
  componentId: detailHeaderActionsComponentId('cpq.subscription.detail:header-actions'),
  priorities: {
    /** Status transitions (suspend, resume, terminate, ...), in their own order. */
    statusActions: 500,
    amend: 400,
    renew: 300,
    cancel: 200,
  },
  /**
   * Ids of the built-in buttons, for `hideHeaderActions` / `replaceHeaderAction`.
   * A status transition button is `status-<action>` (`statusActionIds`).
   */
  actionIds: {
    amend: 'amend',
    renew: 'renew',
    cancel: 'cancel',
  },
  statusActionIds: {
    pause: 'status-pause',
    suspend: 'status-suspend',
    grace: 'status-grace',
    resume: 'status-resume',
    terminate: 'status-terminate',
  },
} as const

export const CPQ_ASSET_HEADER_ACTIONS = {
  spotId: 'cpq.asset.detail:header-actions',
  /** The asset page has no header buttons of its own. */
  priorities: {},
} as const

export const CPQ_OFFERING_HEADER_ACTIONS = {
  spotId: 'cpq.offering.detail:header-actions',
  priorities: {
    edit: 500,
    delete: 100,
  },
} as const

export const CPQ_SPECIFICATION_HEADER_ACTIONS = {
  spotId: 'cpq.specification.detail:header-actions',
  priorities: {
    edit: 500,
    delete: 100,
  },
} as const

export const CPQ_PRICE_RULE_HEADER_ACTIONS = {
  spotId: 'cpq.price_rule.detail:header-actions',
  priorities: {
    toggleActive: 500,
    edit: 400,
    delete: 100,
  },
} as const

export const CPQ_PRICING_TABLE_HEADER_ACTIONS = {
  spotId: 'cpq.pricing_table.detail:header-actions',
  priorities: {
    exportExcel: 500,
    importExcel: 400,
    edit: 300,
    delete: 100,
  },
} as const

export const CPQ_WIZARD_DEFINITION_HEADER_ACTIONS = {
  spotId: 'cpq.wizard_definition.detail:header-actions',
  /** Only the trailing "..." menu (Preview); it always stays last. */
  priorities: {},
} as const
