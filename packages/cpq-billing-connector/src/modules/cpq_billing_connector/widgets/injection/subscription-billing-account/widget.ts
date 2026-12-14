import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import SubscriptionBillingAccountWidget from './widget.client'

/**
 * "Billing account" link in the CPQ subscription header row
 * (`cpq.subscription.detail:header-actions`): opens the billing account(s)
 * whose Billing Items bill this subscription. Only the connector knows both
 * packages, so the link exists only when both are installed.
 */
const widget: InjectionWidgetModule<Record<string, unknown>, unknown> = {
  metadata: {
    id: 'cpq_billing_connector.injection.subscription-billing-account',
    title: 'Billing account',
    description: 'Link from a CPQ subscription to the billing account that bills it',
    features: ['billing.item.view', 'billing.account.view'],
    priority: 600,
    enabled: true,
  },
  Widget: SubscriptionBillingAccountWidget as InjectionWidgetModule<Record<string, unknown>, unknown>['Widget'],
}

export default widget
