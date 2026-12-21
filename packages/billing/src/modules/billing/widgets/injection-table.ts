import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

// Billing's injections into host pages. The customer detail pages
// (people-v2 / companies-v2) own the `detail:customers.person:tabs` and
// `detail:customers.company:tabs` spots; the host sorts tabs by priority,
// highest first, with its native tabs at 0.
export const injectionTable: ModuleInjectionTable = {
  'detail:customers.person:tabs': [
    {
      widgetId: 'billing.injection.customer-billing-accounts',
      kind: 'tab',
      groupId: 'billing-accounts',
      groupLabel: 'billing.customerAccounts.tab',
      groupDescription: 'Billing accounts, invoices and payments of this customer',
      icon: 'wallet',
      priority: 55,
    },
  ],
  'detail:customers.company:tabs': [
    {
      widgetId: 'billing.injection.customer-billing-accounts',
      kind: 'tab',
      groupId: 'billing-accounts',
      groupLabel: 'billing.customerAccounts.tab',
      groupDescription: 'Billing accounts, invoices and payments of this customer',
      icon: 'wallet',
      priority: 55,
    },
  ],
}

export default injectionTable
