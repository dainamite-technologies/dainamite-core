/**
 * `billing.list_accounts` + `billing.get_account` + `billing.get_customer_summary`.
 *
 * Read-only wrappers over `GET /api/billing/accounts` (CRUD list, also used
 * with `?id=` by the account detail page) and
 * `GET /api/billing/accounts/:id/summary` (receivables + prepaid balance
 * summary shown on the account workspace), and over
 * `GET /api/billing/customers/:id/summary` (totals of all accounts of one
 * customer, shown on the customer's Billing tab).
 */
import { z } from 'zod'
import { defineAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-tool-definition'
import { defineApiBackedAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/api-backed-tool'
import {
  BILL_CYCLES,
  BILLING_MODES,
  CUSTOMER_KINDS,
  FUNDING_STATES,
} from '../data/validators'
import {
  asRecordArray,
  assertTenantScope,
  buildListQuery,
  failureMessage,
  isNotFound,
  listPaginationInput,
  mapPagedList,
  runBillingOperation,
  type PagedListOutput,
} from './_shared'
import { asBillingTool, type BillingAiToolDefinition } from './types'

export const ACCOUNT_VIEW_FEATURE = 'billing.account.view'

export const listAccountsInput = z.object({
  ...listPaginationInput,
  search: z.string().trim().max(200).optional().describe('Matches any column of the list: account or customer name, currency, status words, dates, amounts.'),
  customerId: z.string().trim().optional().describe('Restrict to accounts of this customer (CRM person or company id).'),
  customerKind: z.enum(CUSTOMER_KINDS).optional().describe('Customer type: company or person.'),
  currencyCode: z.string().trim().length(3).optional().describe('ISO 4217 currency code, e.g. EUR.'),
  billCycle: z.enum(BILL_CYCLES).optional().describe('Billing cycle of the account.'),
  billingMode: z
    .enum(BILLING_MODES)
    .optional()
    .describe('postpaid = invoiced after the fact; prepaid = charges debited from a balance.'),
  activeOnly: z.boolean().optional().describe('When true, only active accounts. Omit to include inactive ones.'),
  hasOverdue: z.boolean().optional().describe('When true, only accounts with at least one overdue invoice.'),
  fundingState: z
    .array(z.enum(FUNDING_STATES))
    .min(1)
    .optional()
    .describe(
      'Funding state of prepaid accounts in reserve mode: not_started, funded, grace (unfunded, still served until grace_until), lapsed (service stopped). Any of the given states.',
    ),
  hasShortfall: z
    .boolean()
    .optional()
    .describe('When true, only accounts whose open reservation holds less money than the next period needs.'),
  suspended: z
    .boolean()
    .optional()
    .describe('When true, only accounts with a live billing item suspended today (line status set from CPQ or by an operator).'),
  needsAttention: z
    .boolean()
    .optional()
    .describe('When true, only accounts that need attention: a shortfall, funding grace or lapsed, a suspended item, or an overdue invoice.'),
})

export type ListAccountsInput = z.infer<typeof listAccountsInput>

export const listAccountsTool = defineApiBackedAiTool<ListAccountsInput, unknown, PagedListOutput>({
  name: 'billing.list_accounts',
  displayName: 'List billing accounts',
  description:
    'List billing accounts (who is billed, in which currency, on which cycle). Returns { items, total, page, pageSize, totalPages }; ' +
    'each item carries id, name, customer_id, customer_kind, currency_code, bill_cycle, billing_mode, next_bill_date, ' +
    'last_bill_date, credit_limit, payment_terms_days, is_active, balance_due and overdue_amount (open receivables), ' +
    'funding_state (prepaid reserve mode, else null), grace_until, unfunded_from, shortfall (null without an open reservation) ' +
    'and suspended_items. Use needsAttention=true to find accounts with a problem (shortfall, grace, lapsed, suspended, overdue). ' +
    'The prepaid balance is not included: use billing.get_account.',
  inputSchema: listAccountsInput,
  requiredFeatures: [ACCOUNT_VIEW_FEATURE],
  toOperation: (input, ctx) => {
    assertTenantScope(ctx)
    return {
      method: 'GET',
      path: '/billing/accounts',
      query: buildListQuery(input, {
        search: input.search,
        customerId: input.customerId,
        customerKind: input.customerKind,
        currencyCode: input.currencyCode?.toUpperCase(),
        billCycle: input.billCycle,
        billingMode: input.billingMode,
        // The route coerces the query string with z.coerce.boolean, which reads
        // "false" as true: only the positive filter is safe to send.
        isActive: input.activeOnly === true ? 'true' : undefined,
        hasOverdue: input.hasOverdue === undefined ? undefined : String(input.hasOverdue),
        fundingState: input.fundingState?.length ? input.fundingState.join(',') : undefined,
        // Positive filters only: `false` means "do not filter".
        hasShortfall: input.hasShortfall === true ? 'true' : undefined,
        suspended: input.suspended === true ? 'true' : undefined,
        needsAttention: input.needsAttention === true ? 'true' : undefined,
      }),
    }
  },
  mapResponse: (response, input) => mapPagedList(response, input),
})

export const getAccountInput = z.object({
  accountId: z.string().uuid().describe('Billing account id (UUID).'),
})

export type GetAccountInput = z.infer<typeof getAccountInput>

export type GetAccountOutput =
  | { found: false; accountId: string }
  | { found: true; account: Record<string, unknown>; summary: Record<string, unknown> | null }

const GET_ACCOUNT = { name: 'billing.get_account', requiredFeatures: [ACCOUNT_VIEW_FEATURE] }

export const getAccountTool = defineAiTool<GetAccountInput, GetAccountOutput>({
  name: GET_ACCOUNT.name,
  displayName: 'Get billing account',
  description:
    'Fetch one billing account with its receivables summary: open / overdue amounts, last invoice, bill cycle and ' +
    'next bill date, and for prepaid accounts the current balance, balance status (ok / low / exhausted), credit ' +
    'limit, last statement and, in funded prepaid, the grace days in force (grace: installation_days / renewal_days, ' +
    'each with its source: account or organization default). Returns { found: false } when the account is missing or outside the caller scope.',
  inputSchema: getAccountInput,
  requiredFeatures: [ACCOUNT_VIEW_FEATURE],
  tags: ['read', 'billing'],
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    const input = getAccountInput.parse(rawInput)
    const listResponse = await runBillingOperation(ctx, GET_ACCOUNT, {
      method: 'GET',
      path: '/billing/accounts',
      query: { id: input.accountId, page: 1, pageSize: 1 },
    })
    if (!listResponse.success) {
      if (isNotFound(listResponse)) return { found: false, accountId: input.accountId }
      throw new Error(failureMessage(listResponse, `Failed to load billing account ${input.accountId}`))
    }
    const account = asRecordArray((listResponse.data as { items?: unknown } | undefined)?.items)[0]
    if (!account) return { found: false, accountId: input.accountId }

    const summaryResponse = await runBillingOperation<Record<string, unknown>>(ctx, GET_ACCOUNT, {
      method: 'GET',
      path: `/billing/accounts/${input.accountId}/summary`,
    })
    if (!summaryResponse.success && !isNotFound(summaryResponse)) {
      throw new Error(failureMessage(summaryResponse, `Failed to load summary of billing account ${input.accountId}`))
    }
    return {
      found: true,
      account,
      summary: summaryResponse.success ? (summaryResponse.data ?? null) : null,
    }
  },
})

export const getCustomerSummaryInput = z.object({
  customerId: z.string().trim().min(1).max(255).describe('CRM person or company id.'),
  customerKind: z.enum(CUSTOMER_KINDS).optional().describe('Customer type: company or person. Omit for either.'),
})

export type GetCustomerSummaryInput = z.infer<typeof getCustomerSummaryInput>

export const getCustomerSummaryTool = defineApiBackedAiTool<GetCustomerSummaryInput, unknown, unknown>({
  name: 'billing.get_customer_summary',
  displayName: 'Get customer billing summary',
  description:
    'Billing totals of one customer over all its billing accounts: accounts { total, active, needs_attention ' +
    '(shortfall, grace, lapsed, suspended or overdue) }; attention, those accounts with the reason { account_id, name, ' +
    'currency_code, funding_state (grace or lapsed), grace_until, shortfall, suspended_items, overdue_amount }; totals, one row per currency { currency_code, prepaid_balance ' +
    '(null without prepaid accounts), balance_due, overdue_amount }, never to be added across currencies; invoice_count ' +
    'and payment_count (null when the user may not read invoices or payments). A customer without billing accounts, or ' +
    'an unknown id, returns zeros and empty totals. For the records use billing.list_accounts, billing.list_invoices ' +
    'and billing.list_payments with the same customerId.',
  inputSchema: getCustomerSummaryInput,
  requiredFeatures: [ACCOUNT_VIEW_FEATURE],
  toOperation: (input, ctx) => {
    assertTenantScope(ctx)
    return {
      method: 'GET',
      path: `/billing/customers/${encodeURIComponent(input.customerId)}/summary`,
      query: input.customerKind ? { customerKind: input.customerKind } : {},
    }
  },
  mapResponse: (response) => response.data,
})

export const accountsAiTools: BillingAiToolDefinition[] = [
  asBillingTool(listAccountsTool),
  asBillingTool(getAccountTool),
  asBillingTool(getCustomerSummaryTool),
]

export default accountsAiTools
