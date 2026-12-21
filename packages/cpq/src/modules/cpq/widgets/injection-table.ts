import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

// Tab labels are i18n keys: the sales document page translates `groupLabel`
// (`t(groupLabel, metadata.title)`), and so do the customer detail pages that
// own the `detail:customers.company:tabs` / `detail:customers.person:tabs`
// spots (companies-v2 / people-v2: `t(groupLabel, groupLabel)`). The legacy v1
// customer pages use other spots (`customers.company.detail:tabs`), so the
// inventory tab never renders there.

export const injectionTable: ModuleInjectionTable = {
  'sales.document.detail.quote:tabs': [
    {
      widgetId: 'cpq.injection.quote-configurator',
      kind: 'tab',
      groupLabel: 'cpq.widgets.quoteConfigurator.tab',
      groupDescription: 'Configure, price, and manage quote offerings',
      priority: 70,
    },
  ],
  'sales.document.detail.order:tabs': [
    {
      widgetId: 'cpq.injection.order-cpq-tab',
      kind: 'tab',
      groupLabel: 'cpq.widgets.orderCpqTab.tab',
      groupDescription: 'View the CPQ order associated with this sales order',
      priority: 60,
    },
  ],
  'detail:customers.company:tabs': [
    {
      widgetId: 'cpq.injection.customer-inventory',
      kind: 'tab',
      groupLabel: 'cpq.widgets.customerInventory.tab',
      groupDescription: 'Products and services purchased by this customer',
      icon: 'package',
      priority: 60,
    },
  ],
  'detail:customers.person:tabs': [
    {
      widgetId: 'cpq.injection.customer-inventory',
      kind: 'tab',
      groupLabel: 'cpq.widgets.customerInventory.tab',
      groupDescription: 'Products and services purchased by this customer',
      icon: 'package',
      priority: 60,
    },
  ],
}

export default injectionTable
