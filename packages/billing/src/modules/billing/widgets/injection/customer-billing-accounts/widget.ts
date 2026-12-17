import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CustomerBillingWidget from './widget.client'

const widget: InjectionWidgetModule<unknown, unknown> = {
  metadata: {
    id: 'billing.injection.customer-billing-accounts',
    title: 'billing.customerAccounts.tab',
    description: 'Billing of a person or company: totals, billing accounts, invoices and payments.',
    requiredModules: ['customers'],
    features: ['billing.account.view'],
    priority: 55,
  },
  Widget: CustomerBillingWidget,
}

export default widget
