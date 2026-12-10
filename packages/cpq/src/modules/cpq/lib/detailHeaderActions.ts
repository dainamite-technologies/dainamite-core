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
  priorities: {
    viewSalesOrder: 500,
    sourceQuote: 400,
    activate: 300,
    cancel: 200,
  },
} as const

export const CPQ_SUBSCRIPTION_HEADER_ACTIONS = {
  spotId: 'cpq.subscription.detail:header-actions',
  priorities: {
    /** Status transitions (suspend, resume, terminate, ...), in their own order. */
    statusActions: 500,
    amend: 400,
    renew: 300,
    cancel: 200,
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
