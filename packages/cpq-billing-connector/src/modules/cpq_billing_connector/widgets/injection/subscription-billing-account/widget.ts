import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import SubscriptionBillingAccountWidget from './widget.client'

/**
 * "Billing account" card under the CPQ subscription's detail cards
 * (`cpq.subscription.detail:cards`): per billing account whose Billing Items
 * bill this subscription, the name (link), mode, state, balance or balance
 * due, overdue, funding and the next bill date. Only the connector knows both
 * packages, so the card exists only when both are installed.
 */
const widget: InjectionWidgetModule<Record<string, unknown>, unknown> = {
  metadata: {
    id: 'cpq_billing_connector.injection.subscription-billing-account',
    title: 'Billing account',
    description: 'Summary of the billing account that bills a CPQ subscription',
    features: ['billing.item.view', 'billing.account.view'],
    priority: 100,
    enabled: true,
  },
  Widget: SubscriptionBillingAccountWidget as InjectionWidgetModule<Record<string, unknown>, unknown>['Widget'],
}

export default widget
