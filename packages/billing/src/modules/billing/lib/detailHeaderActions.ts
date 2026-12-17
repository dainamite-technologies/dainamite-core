/**
 * Injection spots for extra buttons in the header action row of every billing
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
 * 'billing.invoice.detail:header-actions': [
 *   { widgetId: 'acme.injection.invoice-export', priority: 450 }, // right after the first built-in button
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
 *     target: { componentId: detailHeaderActionsComponentId(BILLING_INVOICE_HEADER_ACTIONS.spotId) },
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

export const BILLING_ACCOUNT_HEADER_ACTIONS = {
  spotId: 'billing.account.detail:header-actions',
  priorities: {
    copyId: 600,
    runBilling: 500,
    addItem: 400,
    addUsage: 300,
    edit: 200,
    delete: 100,
  },
} as const

export const BILLING_INVOICE_HEADER_ACTIONS = {
  spotId: 'billing.invoice.detail:header-actions',
  priorities: {
    post: 500,
    pdf: 400,
    send: 300,
    createCreditMemo: 200,
    createDebitMemo: 150,
    deleteDraftMemo: 100,
  },
} as const

export const BILLING_ITEM_HEADER_ACTIONS = {
  spotId: 'billing.item.detail:header-actions',
  priorities: {
    copyId: 500,
    changePrice: 400,
    edit: 300,
    delete: 100,
  },
} as const

export const BILLING_PAYMENT_HEADER_ACTIONS = {
  spotId: 'billing.payment.detail:header-actions',
  /** assign (unmatched) / allocate (matched) and ignore / restore (ignored) never show together, so each pair shares a priority. */
  priorities: {
    assign: 500,
    allocate: 500,
    convertToTopup: 400,
    unassign: 300,
    ignore: 200,
    restore: 200,
  },
} as const

export const BILLING_PAYMENT_IMPORT_HEADER_ACTIONS = {
  spotId: 'billing.payment_import.detail:header-actions',
  /** The import page has no header buttons of its own (Retry sits in the status panel). */
  priorities: {},
} as const

export const BILLING_BILL_RUN_HEADER_ACTIONS = {
  spotId: 'billing.bill_run.detail:header-actions',
  priorities: {
    retryFailed: 500,
    postDrafts: 400,
    /** TestRunActions: "Wipe test invoices" + "Delete run" in one component (test / dry runs only). */
    testRunCleanup: 100,
  },
} as const

export const BILLING_STATEMENT_HEADER_ACTIONS = {
  spotId: 'billing.statement.detail:header-actions',
  priorities: {
    viewAccount: 500,
  },
} as const

export const BILLING_TOPUP_HEADER_ACTIONS = {
  spotId: 'billing.topup.detail:header-actions',
  priorities: {
    viewAccount: 500,
  },
} as const

export const BILLING_TRANSACTION_HEADER_ACTIONS = {
  spotId: 'billing.transaction.detail:header-actions',
  priorities: {
    viewAccount: 500,
  },
} as const
