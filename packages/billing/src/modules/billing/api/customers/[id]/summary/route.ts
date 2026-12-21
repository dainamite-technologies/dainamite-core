import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { billingCustomerSummaryQuerySchema, customerIdSchema } from '../../../../data/validators'
import { getCustomerBillingSummary } from '../../../../lib/customerSummary'

/**
 * `GET /api/billing/customers/[id]/summary` (spec 2026-12-15 iteration 3, B4):
 * the cards and record counts of the customer's Billing tab, over all billing
 * accounts of one CRM person or company. Reads only; see
 * `lib/customerSummary.ts`.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['billing.account.view'] },
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const organizationId = resolveActiveOrganizationId(auth)
    if (!organizationId) return organizationScopeRequiredResponse()
    const customerId = customerIdSchema.parse((await params).id)
    const query = billingCustomerSummaryQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams.entries()))
    const scope = { tenantId: auth.tenantId, organizationId }

    // The counts belong to features of their own: without one, its count is null.
    const rbac = container.resolve<RbacService>('rbacService')
    const includeInvoices = await rbac.userHasAllFeatures(auth.sub, ['billing.invoice.view'], scope)
    const includePayments = await rbac.userHasAllFeatures(auth.sub, ['billing.payment.view'], scope)

    const em = (container.resolve('em') as EntityManager).fork()
    return NextResponse.json(
      await getCustomerBillingSummary(
        em,
        scope,
        { customerId, customerKind: query.customerKind },
        { includeInvoices, includePayments },
      ),
    )
  } catch (err) {
    if (err instanceof z.ZodError) return NextResponse.json({ error: 'Invalid query', issues: err.issues }, { status: 400 })
    console.error('[billing/customers/summary.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

const summaryResponseSchema = z.object({
  accounts: z.object({ total: z.number().int(), active: z.number().int(), needs_attention: z.number().int() }),
  attention: z.array(
    z.object({
      account_id: z.string().uuid(),
      name: z.string(),
      currency_code: z.string(),
      funding_state: z.enum(['grace', 'lapsed']).nullable(),
      grace_until: z.string().nullable(),
      shortfall: z.string().nullable(),
      suspended_items: z.number().int(),
      overdue_amount: z.string().nullable(),
    }),
  ),
  totals: z.array(
    z.object({
      currency_code: z.string(),
      prepaid_balance: z.string().nullable(),
      balance_due: z.string(),
      overdue_amount: z.string(),
    }),
  ),
  invoice_count: z.number().int().nullable(),
  payment_count: z.number().int().nullable(),
})

export const openApi = {
  methods: {
    GET: {
      tags: ['Billing'],
      summary: 'Get the billing summary of a customer',
      parameters: [
        { name: 'id', in: 'path', required: true, description: 'CRM person or company id', schema: { type: 'string' } },
      ],
      query: billingCustomerSummaryQuerySchema,
      description:
        'Totals over every billing account (not deleted) of one CRM person or company. `accounts` counts all, active ' +
        'and needing attention (shortfall, funding grace or lapsed, suspended item or overdue invoice: the same rule ' +
        'as `needsAttention` on the accounts list). `attention` lists those accounts with the reason: funding state ' +
        '`grace` or `lapsed` with `grace_until` (a lapsed account lapsed the day after), the open reservation ' +
        '`shortfall`, the count of `suspended_items` and the `overdue_amount` (null or 0 when not the reason); lapsed ' +
        'first, then grace, then by name. `totals` has one row per account currency, never added across ' +
        'currencies: `prepaid_balance` (null without a prepaid account in that currency), `balance_due` (outstanding ' +
        'of posted and partially paid receivables) and its `overdue_amount`, 4-decimal strings. `invoice_count` ' +
        '(test runs excluded) and `payment_count` are null when the caller lacks `billing.invoice.view` or ' +
        '`billing.payment.view`. A customer without billing accounts gets zeros and empty `totals`.',
      responses: [{ status: 200, description: 'Customer billing summary', schema: summaryResponseSchema }],
      errors: [{ status: 400, description: 'Invalid customerKind' }],
    },
  },
}
