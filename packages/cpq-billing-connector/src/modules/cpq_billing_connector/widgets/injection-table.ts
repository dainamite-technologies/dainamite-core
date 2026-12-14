import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

/**
 * The Billing tab on CPQ's order detail page, and the "Billing account" link
 * on CPQ's subscription page. CPQ owns the spots and knows nothing about
 * billing; without this connector they stay empty.
 */
export const injectionTable: ModuleInjectionTable = {
  // A link from a CPQ subscription to the billing account(s) that bill it.
  // 600 puts it left of every built-in subscription button (status actions are 500).
  'cpq.subscription.detail:header-actions': [
    {
      widgetId: 'cpq_billing_connector.injection.subscription-billing-account',
      priority: 600,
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
