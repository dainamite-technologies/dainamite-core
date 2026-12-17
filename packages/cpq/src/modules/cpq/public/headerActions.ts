/**
 * Public entry `@dainamite/cpq/header-actions` (Walix limitation L2): the
 * record-page header action contract, without importing module-internal
 * paths.
 *
 * - Spot ids and built-in priorities of every CPQ record page
 *   (`CPQ_<RECORD>_HEADER_ACTIONS.spotId` / `.priorities`), for widgets that
 *   add a button in the header row.
 * - The UMES handle of a header row (`detailHeaderActionsComponentId`,
 *   `CPQ_ORDER_HEADER_ACTIONS.componentId`,
 *   `CPQ_SUBSCRIPTION_HEADER_ACTIONS.componentId`) and the `propsTransform`
 *   helpers that hide or replace a built-in button by its action id
 *   (`hideHeaderActions`, `replaceHeaderAction`,
 *   `CPQ_ORDER_HEADER_ACTIONS.actionIds`,
 *   `CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds` / `.statusActionIds`).
 * - The card spot of the subscription page
 *   (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT`, `cpq.subscription.detail:cards`):
 *   full-width cards under the Subscription Details / Pricing cards, with the
 *   same `DetailHeaderActionsContext`.
 *
 * Pure (no server code and no React runtime import): safe in
 * `widgets/components.ts`, `widgets/injection-table.ts`, server code and
 * tests. Everything exported here is a public contract: removing or renaming
 * an export, or changing a signature incompatibly, needs a major version.
 */
export {
  CPQ_QUOTE_HEADER_ACTIONS,
  CPQ_ORDER_HEADER_ACTIONS,
  CPQ_SUBSCRIPTION_HEADER_ACTIONS,
  CPQ_ASSET_HEADER_ACTIONS,
  CPQ_OFFERING_HEADER_ACTIONS,
  CPQ_SPECIFICATION_HEADER_ACTIONS,
  CPQ_PRICE_RULE_HEADER_ACTIONS,
  CPQ_PRICING_TABLE_HEADER_ACTIONS,
  CPQ_WIZARD_DEFINITION_HEADER_ACTIONS,
  detailHeaderActionsComponentId,
  hideHeaderActions,
  replaceHeaderAction,
  type HeaderActionEntry,
  type DetailHeaderActionsRowProps,
  type DetailHeaderActionsContext,
} from '../lib/detailHeaderActions'
export { CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT } from '../lib/detailCards'
