import type { CustomerKind } from '../data/validators'

/**
 * Invoices and payments of one customer (spec 2026-12-15 iteration 3, B4):
 * both lists carry only `bill_account_id`, so the filter goes through the
 * customer's billing accounts. Tenant and organization are repeated inside the
 * subquery, deleted accounts are left out, and `customer_id` is compared as
 * text (a CRM id is not required to be a uuid). Uses
 * `billing_accounts_customer_idx`.
 */
export function customerAccountsClause(
  column: string,
  scope: { tenantId: string; organizationId: string },
  customer: { customerId?: string; customerKind?: CustomerKind },
): { sql: string; params: unknown[] } | null {
  if (!customer.customerId) return null
  const kindSql = customer.customerKind ? ' AND ca.customer_kind = ?' : ''
  return {
    sql:
      `${column} IN (SELECT ca.id FROM billing_accounts ca WHERE ca.tenant_id = ? AND ca.organization_id = ?` +
      ` AND ca.customer_id = ?${kindSql} AND ca.deleted_at IS NULL)`,
    params: [
      scope.tenantId,
      scope.organizationId,
      customer.customerId,
      ...(customer.customerKind ? [customer.customerKind] : []),
    ],
  }
}
