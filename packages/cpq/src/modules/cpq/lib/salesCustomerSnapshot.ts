import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import { SalesQuote } from '@open-mercato/core/modules/sales/data/entities'

type TenantScope = { organizationId: string; tenantId: string }

type SnapshotCustomer = {
  id: string
  kind?: string | null
  displayName?: string | null
  primaryEmail?: string | null
  primaryPhone?: string | null
  personProfile?: {
    id: string
    firstName?: string | null
    lastName?: string | null
    preferredName?: string | null
  } | null
  companyProfile?: {
    id: string
    legalName?: string | null
    brandName?: string | null
    domain?: string | null
    websiteUrl?: string | null
  } | null
}

/**
 * The `customer_snapshot` the core sales module stores on its own quotes and
 * orders (`resolveCustomerSnapshot` in core `sales/commands/documents.ts`,
 * which is not exported). The sales document page reads the name and the
 * person / company kind from it, and the "New orders" / "New quotes"
 * dashboard widgets read the name; without it they show the raw id, a company
 * icon for a person, and "No customer".
 */
export function buildSalesCustomerSnapshot(customer: SnapshotCustomer): Record<string, unknown> {
  return {
    customer: {
      id: customer.id,
      kind: customer.kind,
      displayName: customer.displayName,
      primaryEmail: customer.primaryEmail ?? null,
      primaryPhone: customer.primaryPhone ?? null,
      personProfile: customer.personProfile
        ? {
            id: customer.personProfile.id,
            firstName: customer.personProfile.firstName ?? null,
            lastName: customer.personProfile.lastName ?? null,
            preferredName: customer.personProfile.preferredName ?? null,
          }
        : null,
      companyProfile: customer.companyProfile
        ? {
            id: customer.companyProfile.id,
            legalName: customer.companyProfile.legalName ?? null,
            brandName: customer.companyProfile.brandName ?? null,
            domain: customer.companyProfile.domain ?? null,
            websiteUrl: customer.companyProfile.websiteUrl ?? null,
          }
        : null,
    },
    contact: null,
  }
}

/**
 * Reads the customer (person or company, one shared entity) and builds the
 * sales snapshot. Same lookup as `createQuote` (tenant only: the customer's
 * organization may differ from the CPQ scope), decrypted, profiles populated
 * within the customers module (no relation from CPQ). Null when the id is
 * empty or the customer is gone.
 */
export async function loadSalesCustomerSnapshot(
  em: EntityManager,
  customerId: string | null | undefined,
  scope: TenantScope,
): Promise<Record<string, unknown> | null> {
  if (!customerId) return null
  const customer = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: customerId, tenantId: scope.tenantId },
    { populate: ['personProfile', 'companyProfile'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  return customer ? buildSalesCustomerSnapshot(customer as unknown as SnapshotCustomer) : null
}

/** The customer reference fields a core quote → order conversion copies onto the order. */
export type OrderCustomerReference = {
  customerContactId: string | null
  customerSnapshot: Record<string, unknown> | null
  billingAddressId: string | null
  shippingAddressId: string | null
  billingAddressSnapshot: Record<string, unknown> | null
  shippingAddressSnapshot: Record<string, unknown> | null
}

function cloneJson<T>(value: T): T {
  return value == null ? value : (JSON.parse(JSON.stringify(value)) as T)
}

function hasSnapshotCustomer(snapshot: unknown): snapshot is Record<string, unknown> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false
  const customer = (snapshot as Record<string, unknown>).customer
  return !!customer && typeof customer === 'object'
}

type QuoteCustomerSource = {
  customerEntityId?: string | null
  customerContactId?: string | null
  customerSnapshot?: Record<string, unknown> | null
  billingAddressId?: string | null
  shippingAddressId?: string | null
  billingAddressSnapshot?: Record<string, unknown> | null
  shippingAddressSnapshot?: Record<string, unknown> | null
}

/**
 * Customer fields for the sales order a CPQ quote converts into. Like the core
 * conversion, they are copied from the sales quote (snapshot frozen at quote
 * time, contact, billing / shipping address). The quote's values are used
 * only when the quote belongs to the same customer; a quote without a
 * customer snapshot (an ARC quote written by an older CPQ, or a quote created
 * outside CPQ) gets one built from the customer record now.
 */
export async function resolveOrderCustomerReference(
  em: EntityManager,
  input: { salesQuoteId: string | null | undefined; customerId: string | null | undefined },
  scope: TenantScope,
): Promise<OrderCustomerReference> {
  const quote: QuoteCustomerSource | null = input.salesQuoteId
    ? ((await findOneWithDecryption(
        em,
        SalesQuote,
        { id: input.salesQuoteId, organizationId: scope.organizationId, tenantId: scope.tenantId },
        undefined,
        scope,
      )) as QuoteCustomerSource | null) ?? null
    : null
  const sameCustomer = !!quote && !!input.customerId && quote.customerEntityId === input.customerId
  const quoteSnapshot = sameCustomer && hasSnapshotCustomer(quote?.customerSnapshot) ? quote!.customerSnapshot! : null
  return {
    customerContactId: sameCustomer ? quote!.customerContactId ?? null : null,
    customerSnapshot: quoteSnapshot
      ? cloneJson(quoteSnapshot)
      : await loadSalesCustomerSnapshot(em, input.customerId, scope),
    billingAddressId: sameCustomer ? quote!.billingAddressId ?? null : null,
    shippingAddressId: sameCustomer ? quote!.shippingAddressId ?? null : null,
    billingAddressSnapshot: sameCustomer ? cloneJson(quote!.billingAddressSnapshot ?? null) : null,
    shippingAddressSnapshot: sameCustomer ? cloneJson(quote!.shippingAddressSnapshot ?? null) : null,
  }
}
