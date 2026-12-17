import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

/**
 * The Billing tab on CPQ's order detail page, and the "Billing account" card
 * on CPQ's subscription page. CPQ owns the spots and knows nothing about
 * billing; without this connector they stay empty.
 */
export const injectionTable: ModuleInjectionTable = {
  // A summary card of the billing account(s) that bill a CPQ subscription,
  // under the subscription's detail cards. The spot id equals
  // `CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT` from `@dainamite/cpq/header-actions`
  // (@dainamite/cpq 1.10.0+); a literal so the connector still builds against
  // an older cpq, where the spot does not exist and the card does not render.
  'cpq.subscription.detail:cards': [
    {
      widgetId: 'cpq_billing_connector.injection.subscription-billing-account',
      priority: 100,
    },
  ],
  'cpq.order.detail:tabs': [
    {
      widgetId: 'cpq_billing_connector.injection.order-billing-setup',
      kind: 'tab',
      groupLabel: 'cpq_billing_connector.orderSetup.tab',
      groupDescription: 'Billing account and bill start dates of this order',
      priority: 50,
    },
  ],
}

export default injectionTable
