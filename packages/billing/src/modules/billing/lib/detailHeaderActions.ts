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
