import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CustomerBillingAccountsWidget from './widget.client'

const widget: InjectionWidgetModule<unknown, unknown> = {
  metadata: {
    id: 'billing.injection.customer-billing-accounts',
    title: 'billing.customerAccounts.tab',
    description: 'Billing accounts of a person or company, with links to each account.',
    requiredModules: ['customers'],
    features: ['billing.account.view'],
    priority: 55,
  },
  Widget: CustomerBillingAccountsWidget,
}

export default widget
