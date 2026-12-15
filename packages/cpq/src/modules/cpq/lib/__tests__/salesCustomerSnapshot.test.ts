import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import { SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import {
  buildSalesCustomerSnapshot,
  loadSalesCustomerSnapshot,
  resolveOrderCustomerReference,
} from '../salesCustomerSnapshot'

const SCOPE = { tenantId: 't1', organizationId: 'o1' }

const person = {
  id: 'cust-person',
  kind: 'person',
  displayName: 'Ana Gómez',
  primaryEmail: 'ana@example.com',
  primaryPhone: null,
  personProfile: { id: 'pp1', firstName: 'Ana', lastName: 'Gómez', preferredName: null },
  companyProfile: null,
}

function mockEm(rows: { quote?: unknown; customer?: unknown }) {
  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === SalesQuote) return rows.quote ?? null
    if (entity === CustomerEntity) return rows.customer ?? null
    return null
  })
  return { em: { findOne } as never, findOne }
}

describe('buildSalesCustomerSnapshot', () => {
  it('writes the shape core sales reads (kind, displayName, email, profiles)', () => {
    expect(buildSalesCustomerSnapshot(person)).toEqual({
      customer: {
        id: 'cust-person',
        kind: 'person',
        displayName: 'Ana Gómez',
        primaryEmail: 'ana@example.com',
        primaryPhone: null,
        personProfile: { id: 'pp1', firstName: 'Ana', lastName: 'Gómez', preferredName: null },
        companyProfile: null,
      },
      contact: null,
    })
  })
})

describe('loadSalesCustomerSnapshot', () => {
  it('reads the customer with its profiles in the tenant', async () => {
    const { em, findOne } = mockEm({ customer: person })
    const snapshot = await loadSalesCustomerSnapshot(em, 'cust-person', SCOPE)
    expect(snapshot).toMatchObject({ customer: { kind: 'person', displayName: 'Ana Gómez' } })
    expect(findOne).toHaveBeenCalledWith(
      CustomerEntity,
      { id: 'cust-person', tenantId: 't1' },
      { populate: ['personProfile', 'companyProfile'] },
    )
  })

  it('is null without an id or a customer', async () => {
    const { em, findOne } = mockEm({})
    await expect(loadSalesCustomerSnapshot(em, null, SCOPE)).resolves.toBeNull()
    expect(findOne).not.toHaveBeenCalled()
    await expect(loadSalesCustomerSnapshot(em, 'gone', SCOPE)).resolves.toBeNull()
  })
})

describe('resolveOrderCustomerReference (B4: CPQ order without a customer snapshot)', () => {
  const quoteSnapshot = { customer: { id: 'cust-person', kind: 'person', displayName: 'Ana (at quote time)' }, contact: null }
  const billing = { addressLine1: 'Calle 1', city: 'Bogotá', country: 'CO' }

  it('copies the quote snapshot, contact and addresses like the core conversion', async () => {
    const quote = {
      customerEntityId: 'cust-person',
      customerContactId: 'contact-1',
      customerSnapshot: quoteSnapshot,
      billingAddressId: 'addr-b',
      shippingAddressId: null,
      billingAddressSnapshot: billing,
      shippingAddressSnapshot: null,
    }
    const { em, findOne } = mockEm({ quote, customer: person })
    const ref = await resolveOrderCustomerReference(em, { salesQuoteId: 'sq1', customerId: 'cust-person' }, SCOPE)
    expect(ref).toEqual({
      customerContactId: 'contact-1',
      customerSnapshot: quoteSnapshot,
      billingAddressId: 'addr-b',
      shippingAddressId: null,
      billingAddressSnapshot: billing,
      shippingAddressSnapshot: null,
    })
    // A copy: the order never shares a JSON object with the quote.
    expect(ref.customerSnapshot).not.toBe(quoteSnapshot)
    expect(ref.billingAddressSnapshot).not.toBe(billing)
    expect(findOne).toHaveBeenCalledWith(SalesQuote, { id: 'sq1', organizationId: 'o1', tenantId: 't1' }, undefined)
    expect(findOne).not.toHaveBeenCalledWith(CustomerEntity, expect.anything(), expect.anything())
  })

  it('builds the snapshot from the customer when the quote has none (ARC quotes before the fix)', async () => {
    const { em } = mockEm({ quote: { customerEntityId: 'cust-person', customerSnapshot: null }, customer: person })
    const ref = await resolveOrderCustomerReference(em, { salesQuoteId: 'sq1', customerId: 'cust-person' }, SCOPE)
    expect(ref.customerSnapshot).toMatchObject({ customer: { id: 'cust-person', kind: 'person', displayName: 'Ana Gómez' } })
  })

  it('never takes snapshot or addresses from a quote of another customer', async () => {
    const quote = { customerEntityId: 'other', customerSnapshot: { customer: { displayName: 'Other' } }, billingAddressId: 'x', billingAddressSnapshot: billing }
    const { em } = mockEm({ quote, customer: person })
    const ref = await resolveOrderCustomerReference(em, { salesQuoteId: 'sq1', customerId: 'cust-person' }, SCOPE)
    expect(ref.customerSnapshot).toMatchObject({ customer: { displayName: 'Ana Gómez' } })
    expect(ref.billingAddressId).toBeNull()
    expect(ref.billingAddressSnapshot).toBeNull()
  })

  it('leaves everything null when neither the quote nor the customer is found', async () => {
    const { em } = mockEm({})
    await expect(resolveOrderCustomerReference(em, { salesQuoteId: 'sq1', customerId: 'gone' }, SCOPE)).resolves.toEqual({
      customerContactId: null,
      customerSnapshot: null,
      billingAddressId: null,
      shippingAddressId: null,
      billingAddressSnapshot: null,
      shippingAddressSnapshot: null,
    })
  })
})
