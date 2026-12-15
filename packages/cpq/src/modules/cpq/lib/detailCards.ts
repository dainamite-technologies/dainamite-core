/**
 * Injection spot for whole cards on the subscription record page (spec
 * 2026-12-15 Walix iteration 2, C4), next to the header action contracts.
 *
 * The page renders the spot after its "Subscription Details" and "Pricing &
 * References" cards, so each widget sits full width under them, in the page's
 * vertical stack. A widget renders one card (`rounded-lg border bg-card p-4`
 * like the page's own) and gets `DetailHeaderActionsContext` as `context`
 * (`{ recordId, record, reload }`, the subscription as the page loaded it)
 * and the subscription as `data`. With no widget the spot renders nothing.
 *
 * ```ts
 * // widgets/injection-table.ts of the module that adds the card
 * [CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT]: [
 *   { widgetId: 'acme.injection.subscription-billing-card', priority: 100 },
 * ],
 * ```
 *
 * The spot id is a public contract: change it only with a changeset and a
 * MIGRATION.md entry.
 */
export const CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT = 'cpq.subscription.detail:cards' as const
