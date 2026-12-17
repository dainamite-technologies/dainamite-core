/**
 * Item 6 (spec 2026-12-11 Walix seams): the amended subscriber names added
 * and re-rated Billing Items after the CPQ charge when the connector setting
 * is on, and keeps today's text when it is off.
 */
const bulkCreateItems = jest.fn()
const createItem = jest.fn()
const updateItem = jest.fn()
const findItemsBySubscription = jest.fn()
const findItemsBySubscriptionItem = jest.fn()
let settingOn = false

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'moduleConfigService') return { getValue: async () => settingOn, setValue: async () => null }
      if (name === 'cpqOrderService') return { getOrder: async () => null }
      if (name === 'cpqBillingOrderSetupService') return { findSetup: async () => null, markApplied: async () => undefined }
      throw new Error(`unexpected resolve ${name}`)
    },
  })),
}))

jest.mock('../../lib/billingApiClient', () => ({
  BillingApiClient: jest.fn().mockImplementation(() => ({
    bulkCreateItems,
    createItem,
    updateItem,
    findItemsBySubscription,
    findItemsBySubscriptionItem,
    findAccountByCustomer: jest.fn(),
    findAccountById: jest.fn(async () => ({ id: 'acc-1', currencyCode: 'COP' })),
  })),
}))

import handleAmended from '../../subscribers/cpq-subscription-amended'

const payload = {
  tenantId: 't-1',
  organizationId: 'o-1',
  subscriptionId: 'sub-1',
  customerId: 'cust-1',
  effectiveDate: '2026-12-11',
  addedItems: [
    {
      subscriptionItemId: 'si-new',
      productName: 'Fibra 300',
      quantity: 1,
      charges: [
        { type: 'recurring' as const, unitPrice: 100, description: 'Recurring charge', name: 'Servicio mensual' },
        { type: 'one_time' as const, amount: 50, description: 'One-time charge', name: 'Instalación única' },
      ],
    },
  ],
}

const createdDescriptions = () =>
  bulkCreateItems.mock.calls.flatMap(([, rows]) => (rows as Array<{ description: string }>).map((row) => row.description))

beforeEach(() => {
  bulkCreateItems.mockReset().mockResolvedValue([])
  updateItem.mockReset()
  findItemsBySubscription.mockReset().mockResolvedValue([{ id: 'bi-1', billAccountId: 'acc-1' }])
  findItemsBySubscriptionItem.mockReset().mockResolvedValue([])
})

it('keeps the generic text with the setting off', async () => {
  settingOn = false
  await handleAmended(payload)
  expect(createdDescriptions()).toEqual(['Fibra 300 - Recurring charge', 'Fibra 300 - One-time charge'])
})

it('uses the CPQ charge names with the setting on', async () => {
  settingOn = true
  await handleAmended(payload)
  expect(createdDescriptions()).toEqual(['Fibra 300 - Servicio mensual', 'Fibra 300 - Instalación única'])
})
