/**
 * Billing mutation tools: `billing.trigger_bill_run`, `billing.record_payment`,
 * `billing.bulk_create_usage`, `billing.import_payments`,
 * `billing.retry_payment_import` and `billing.post_bill_run_drafts`.
 *
 * Both follow the framework mutation approval contract (same shape as the core
 * catalog mutation pack):
 *
 * - `isMutation: true`: the agent runtime never runs the handler on a tool
 *   call. It calls `prepareMutation(...)`, which stores an `ai_pending_actions`
 *   row and streams a `mutation-preview-card` built from `loadBeforeRecord`.
 *   Only the operator's confirm runs the handler (through the pending-action
 *   executor). An agent switched to `mutationPolicy: 'read-only'` (a tenant
 *   override) never even sees these tools.
 * - `isDestructive: true`: the call is gated even under the
 *   `destructive-confirm-required` policy.
 * - The handler additionally refuses to run without `approvedPendingActionId`
 *   (only the pending-action executor sets it), so a direct call, e.g. an MCP
 *   client invoking the tool, fails closed instead of writing.
 * - The write itself goes through the existing REST route in-process, so the
 *   route RBAC, validation, command, audit log and events stay identical to a
 *   UI write.
 *
 * `billing.trigger_bill_run` accepts only `mode: 'dry' | 'test'`. A real run
 * advances account billing state and creates real draft invoices; the agent
 * can preview and test, a human triggers real runs from the Bill Runs page.
 *
 * `billing.post_bill_run_drafts` posts one batch of a real run's drafts per
 * approved call (cursor paging, like the Bill Run page's "Post all drafts").
 */
import { z } from 'zod'
import { defineAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-tool-definition'
import type { AiToolLoadBeforeSingleRecord } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import {
  asRecordArray,
  assertApprovedMutation,
  assertTenantScope,
  failureMessage,
  isoDateInput,
  MAX_LIST_LIMIT,
  runBillingOperation,
  isNotFound,
  viewContext,
  type ViewContext,
} from './_shared'
import { BILLING_USAGE_BULK_MAX_RECORDS, PAYMENT_IMPORT_MAX_BYTES } from '../data/validators'
import { parsePaymentCsv } from '../lib/paymentCsv'
import { billingEntityIds } from '../data/entityIds'
import { asBillingTool, type BillingAiToolDefinition } from './types'
import { INVOICE_VIEW_FEATURE } from './invoices-pack'
import { RUN_VIEW_FEATURE } from './runs-pack'
import { PAYMENT_VIEW_FEATURE } from './payments-ledger-pack'
import { billRunName } from '../lib/billRunLabel'
import { formatBillingDay } from '../lib/displayDate'

export const RUN_TRIGGER_FEATURE = 'billing.run.trigger'
export const PAYMENT_MANAGE_FEATURE = 'billing.payment.manage'
export const USAGE_INGEST_FEATURE = 'billing.usage.ingest'
export const PAYMENT_IMPORT_FEATURE = 'billing.payment.import'
export const INVOICE_POST_FEATURE = 'billing.invoice.post'

/** Run modes the agent may request. `real` is intentionally absent. */
export const AGENT_BILL_RUN_MODES = ['dry', 'test'] as const

/* ------------------------------------------------------------------------ */
/*  billing.trigger_bill_run                                                 */
/* ------------------------------------------------------------------------ */

export const triggerBillRunInput = z
  .object({
    mode: z
      .enum(AGENT_BILL_RUN_MODES)
      .describe(
        'dry = simulate every due cycle in memory, persist no invoices; test = persist test-flagged draft invoices ' +
          'for every due cycle without advancing account state. Real runs are not available to the agent.',
      ),
    asOfDate: isoDateInput
      .optional()
      .describe('YYYY-MM-DD: bill every cycle due up to this date. Default: today.'),
    scopedAccountIds: z
      .array(z.string().uuid())
      .min(1)
      .max(MAX_LIST_LIMIT)
      .optional()
      .describe('Restrict the run to these billing accounts. Omit to run for every due account.'),
  })
  .strict()

export type TriggerBillRunInput = z.infer<typeof triggerBillRunInput>

export type TriggerBillRunOutput = {
  billRunId: string | null
  status: string | null
  outcomesCount: number
  mode: TriggerBillRunInput['mode']
}

const TRIGGER_BILL_RUN = { name: 'billing.trigger_bill_run', requiredFeatures: [RUN_TRIGGER_FEATURE] }

function triggerBillRunPreview(input: TriggerBillRunInput): Record<string, unknown> {
  return {
    mode: input.mode,
    asOfDate: input.asOfDate ?? null,
    scopedAccountIds: input.scopedAccountIds ?? null,
  }
}

export const triggerBillRunTool = defineAiTool<TriggerBillRunInput, TriggerBillRunOutput>({
  name: TRIGGER_BILL_RUN.name,
  displayName: 'Trigger Bill Run (dry / test)',
  description:
    'Start a Bill Run in dry or test mode (never real). Every run bills all cycles due up to asOfDate. Requires the ' +
    'operator to approve the preview card before it runs. Returns { billRunId, status, outcomesCount, mode }; inspect ' +
    'the result with billing.get_bill_run. Fails with billing.run.lock_busy when another run is in progress.',
  inputSchema: triggerBillRunInput,
  requiredFeatures: [...TRIGGER_BILL_RUN.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = triggerBillRunInput.parse(rawInput)
    return {
      recordId: 'new-bill-run',
      entityType: billingEntityIds.run,
      recordVersion: null,
      before: {},
      after: triggerBillRunPreview(input),
      display: {
        fieldLabels: { mode: 'Run mode', asOfDate: 'As-of date', scopedAccountIds: 'Accounts' },
        after: {
          asOfDate: input.asOfDate ?? 'today',
          scopedAccountIds: input.scopedAccountIds ? `${input.scopedAccountIds.length} selected` : 'all due accounts',
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, TRIGGER_BILL_RUN.name)
    const input = triggerBillRunInput.parse(rawInput)
    const body: Record<string, unknown> = { mode: input.mode }
    if (input.asOfDate) body.asOfDate = input.asOfDate
    if (input.scopedAccountIds) body.scopedAccountIds = input.scopedAccountIds
    const response = await runBillingOperation<{
      billRunId?: string | null
      status?: string | null
      outcomesCount?: number
    }>(ctx, TRIGGER_BILL_RUN, { method: 'POST', path: '/billing/runs', body })
    if (!response.success) {
      throw new Error(failureMessage(response, `Failed to trigger a ${input.mode} Bill Run`))
    }
    return {
      billRunId: response.data?.billRunId ?? null,
      status: response.data?.status ?? null,
      outcomesCount: typeof response.data?.outcomesCount === 'number' ? response.data.outcomesCount : 0,
      mode: input.mode,
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.record_payment                                                   */
/* ------------------------------------------------------------------------ */

export const recordPaymentInput = z
  .object({
    receivedAt: isoDateInput.describe('YYYY-MM-DD: date the money was received.'),
    amount: z.number().finite().positive().describe('Amount received, in currencyCode (e.g. 120.5).'),
    currencyCode: z.string().trim().length(3).describe('ISO 4217 currency code, e.g. EUR.'),
    reference: z.string().trim().max(500).optional().describe('Bank transfer reference / title.'),
    payerName: z.string().trim().max(255).optional().describe('Name of the payer.'),
    billAccountId: z
      .string()
      .uuid()
      .optional()
      .describe(
        "Billing account the payment belongs to. When set, the payment is matched and applied to the account's open " +
          'invoices (oldest due first); otherwise it stays unmatched.',
      ),
    method: z
      .string()
      .trim()
      .max(32)
      .optional()
      .describe('How the money arrived, e.g. cash, bank_transfer, digital. Give it together with externalReference.'),
    externalReference: z
      .string()
      .trim()
      .max(255)
      .optional()
      .describe('Receipt or transaction reference. With method, recording the same reference again changes nothing.'),
  })
  .strict()

export type RecordPaymentInput = z.infer<typeof recordPaymentInput>

export type RecordPaymentOutput = {
  paymentId: string | null
  status: string | null
  unallocatedAmount: string | number | null
}

const RECORD_PAYMENT = { name: 'billing.record_payment', requiredFeatures: [PAYMENT_MANAGE_FEATURE] }

export const recordPaymentTool = defineAiTool<RecordPaymentInput, RecordPaymentOutput>({
  name: RECORD_PAYMENT.name,
  displayName: 'Record payment',
  description:
    'Record a manual payment received outside the bank import. With billAccountId the payment is matched and ' +
    "applied to that account's open invoices. Requires the operator to approve the preview card before it is saved. " +
    'Returns { paymentId, status, unallocatedAmount }.',
  inputSchema: recordPaymentInput,
  requiredFeatures: [...RECORD_PAYMENT.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = recordPaymentInput.parse(rawInput)
    return {
      recordId: 'new-payment',
      entityType: billingEntityIds.payment,
      recordVersion: null,
      before: {},
      after: {
        receivedAt: input.receivedAt,
        amount: input.amount,
        currencyCode: input.currencyCode.toUpperCase(),
        reference: input.reference ?? null,
        payerName: input.payerName ?? null,
        billAccountId: input.billAccountId ?? null,
      },
      display: {
        fieldLabels: {
          receivedAt: 'Received on',
          amount: 'Amount',
          currencyCode: 'Currency',
          reference: 'Reference',
          payerName: 'Payer',
          billAccountId: 'Billing account',
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, RECORD_PAYMENT.name)
    const input = recordPaymentInput.parse(rawInput)
    const body: Record<string, unknown> = {
      receivedAt: input.receivedAt,
      amount: input.amount,
      currencyCode: input.currencyCode.toUpperCase(),
    }
    if (input.reference) body.reference = input.reference
    if (input.payerName) body.payerName = input.payerName
    if (input.billAccountId) body.billAccountId = input.billAccountId
    if (input.method) body.method = input.method
    if (input.externalReference) body.externalReference = input.externalReference
    const response = await runBillingOperation<{
      paymentId?: string | null
      status?: string | null
      unallocatedAmount?: string | number | null
    }>(ctx, RECORD_PAYMENT, { method: 'POST', path: '/billing/payments', body })
    if (!response.success) {
      throw new Error(failureMessage(response, 'Failed to record the payment'))
    }
    return {
      paymentId: response.data?.paymentId ?? null,
      status: response.data?.status ?? null,
      unallocatedAmount: response.data?.unallocatedAmount ?? null,
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.record_wallet_payment                                            */
/* ------------------------------------------------------------------------ */

export const recordWalletPaymentInput = z
  .object({
    accountId: z.string().uuid().describe('Prepaid billing account that receives the money (resolve it with billing.list_accounts).'),
    amount: z.number().finite().positive().describe('Amount received, in currencyCode (e.g. 59900).'),
    currencyCode: z.string().trim().length(3).describe("ISO 4217 currency code; must be the account's currency."),
    receivedAt: isoDateInput.describe('YYYY-MM-DD: date the money was received.'),
    method: z.string().trim().min(1).max(32).describe('How the money arrived, e.g. cash, bank_transfer, digital.'),
    externalReference: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe('Receipt or transaction reference, optional. Recording the same reference again changes nothing; without one each call records a new payment.'),
    payerName: z.string().trim().max(255).optional().describe('Name of the payer.'),
    note: z.string().trim().max(1000).optional().describe('Internal note.'),
  })
  .strict()

export type RecordWalletPaymentInput = z.infer<typeof recordWalletPaymentInput>

export type RecordWalletPaymentOutput = {
  paymentId: string | null
  status: string | null
  topupId: string | null
  allocatedAmount: string | null
  creditedAmount: string | null
  replayed: boolean
}

const RECORD_WALLET_PAYMENT = { name: 'billing.record_wallet_payment', requiredFeatures: [PAYMENT_MANAGE_FEATURE] }

export const recordWalletPaymentTool = defineAiTool<RecordWalletPaymentInput, RecordWalletPaymentOutput>({
  name: RECORD_WALLET_PAYMENT.name,
  displayName: 'Record wallet payment',
  description:
    'Record a cash, bank transfer or digital payment on a prepaid account in one step: it settles open invoices ' +
    'oldest first and credits the rest to the wallet. Idempotent on (method, externalReference) when a reference is given. Requires the ' +
    'operator to approve the preview card before it is saved. Returns { paymentId, status, topupId, allocatedAmount, ' +
    'creditedAmount, replayed, funding? }. Funded prepaid: a payment that covers one full period plus the grace ' +
    'days (all unfunded days with the charge policy) reactivates a lapsed account and moves its cycle day to the payment day ' +
    '(funding.reactivated); otherwise funding.amountNeeded says what is still missing.',
  inputSchema: recordWalletPaymentInput,
  requiredFeatures: [...RECORD_WALLET_PAYMENT.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = recordWalletPaymentInput.parse(rawInput)
    return {
      recordId: 'new-wallet-payment',
      entityType: billingEntityIds.payment,
      recordVersion: null,
      before: {},
      after: {
        accountId: input.accountId,
        receivedAt: input.receivedAt,
        amount: input.amount,
        currencyCode: input.currencyCode.toUpperCase(),
        method: input.method,
        externalReference: input.externalReference ?? null,
        payerName: input.payerName ?? null,
      },
      display: {
        fieldLabels: {
          accountId: 'Billing account',
          receivedAt: 'Received on',
          amount: 'Amount',
          currencyCode: 'Currency',
          method: 'Method',
          externalReference: 'Reference',
          payerName: 'Payer',
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, RECORD_WALLET_PAYMENT.name)
    const input = recordWalletPaymentInput.parse(rawInput)
    const body: Record<string, unknown> = {
      accountId: input.accountId,
      amount: input.amount,
      currencyCode: input.currencyCode.toUpperCase(),
      receivedAt: input.receivedAt,
      method: input.method,
      ...(input.externalReference ? { externalReference: input.externalReference } : {}),
    }
    if (input.payerName) body.payerName = input.payerName
    if (input.note) body.note = input.note
    const response = await runBillingOperation<{
      paymentId?: string | null
      status?: string | null
      topupId?: string | null
      allocatedAmount?: string | null
      creditedAmount?: string | null
      replayed?: boolean
    }>(ctx, RECORD_WALLET_PAYMENT, { method: 'POST', path: '/billing/wallet-payments', body })
    if (!response.success) {
      throw new Error(failureMessage(response, 'Failed to record the wallet payment'))
    }
    return {
      paymentId: response.data?.paymentId ?? null,
      status: response.data?.status ?? null,
      topupId: response.data?.topupId ?? null,
      allocatedAmount: response.data?.allocatedAmount ?? null,
      creditedAmount: response.data?.creditedAmount ?? null,
      replayed: response.data?.replayed === true,
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.bulk_create_usage                                                */
/* ------------------------------------------------------------------------ */

export const bulkUsageRecordInput = z
  .object({
    billAccountId: z.string().uuid().describe('Billing account the usage belongs to (resolve it with billing.list_accounts).'),
    uomCode: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe('Unit of measure; must match the uomCode of a usage Billing Item of the account, e.g. GB.'),
    quantity: z.number().finite().nonnegative().describe('Quantity used in the period (0 or more).'),
    periodStart: isoDateInput.describe('YYYY-MM-DD: first day of the usage period.'),
    periodEnd: isoDateInput.describe('YYYY-MM-DD: last day of the usage period (on or after periodStart).'),
    lineDescription: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe('Optional invoice line text; when set the record is billed as its own line.'),
    sourceRef: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe('Optional idempotency key per account: a repeated sourceRef returns the existing record.'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.periodEnd < value.periodStart) {
      ctx.addIssue({ code: 'custom', path: ['periodEnd'], message: 'periodEnd must be on or after periodStart' })
    }
  })

export const bulkCreateUsageInput = z
  .object({
    records: z
      .array(bulkUsageRecordInput)
      .min(1)
      .max(BILLING_USAGE_BULK_MAX_RECORDS)
      .describe(`Usage records to ingest, 1 to ${BILLING_USAGE_BULK_MAX_RECORDS}.`),
  })
  .strict()

export type BulkCreateUsageInput = z.infer<typeof bulkCreateUsageInput>

export type BulkCreateUsageOutput = {
  created: number
  deduplicated: number
  failed: number
  results: Array<Record<string, unknown>>
}

const BULK_CREATE_USAGE = { name: 'billing.bulk_create_usage', requiredFeatures: [USAGE_INGEST_FEATURE] }

/** Approval-card summary: counts, units and the overall period, never raw ids. */
function bulkUsagePreview(input: BulkCreateUsageInput): Record<string, unknown> {
  const quantities = new Map<string, number>()
  let from = input.records[0].periodStart
  let to = input.records[0].periodEnd
  for (const record of input.records) {
    quantities.set(record.uomCode, (quantities.get(record.uomCode) ?? 0) + record.quantity)
    if (record.periodStart < from) from = record.periodStart
    if (record.periodEnd > to) to = record.periodEnd
  }
  return {
    records: input.records.length,
    accounts: new Set(input.records.map((record) => record.billAccountId)).size,
    quantities: Array.from(quantities, ([uom, total]) => `${uom}: ${total}`).join(', '),
    period: from === to ? from : `${from} to ${to}`,
    withSourceRef: input.records.filter((record) => record.sourceRef).length,
  }
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export const bulkCreateUsageTool = defineAiTool<BulkCreateUsageInput, BulkCreateUsageOutput>({
  name: BULK_CREATE_USAGE.name,
  displayName: 'Ingest usage records',
  description:
    `Ingest 1 to ${BILLING_USAGE_BULK_MAX_RECORDS} usage records (account, unit, quantity, period) in one call. ` +
    'Requires the operator to approve the preview card before anything is saved. Idempotent per account and ' +
    'sourceRef. Prepaid accounts are rated and debited at once. Returns { created, deduplicated, failed, results } ' +
    'with one result per record in input order ({ index, id, deduplicated, error? }); a failed record does not ' +
    'stop the others. Read the records back with billing.list_usage.',
  inputSchema: bulkCreateUsageInput,
  requiredFeatures: [...BULK_CREATE_USAGE.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = bulkCreateUsageInput.parse(rawInput)
    return {
      recordId: 'new-usage-batch',
      entityType: billingEntityIds.usage,
      recordVersion: null,
      before: {},
      after: bulkUsagePreview(input),
      display: {
        fieldLabels: {
          records: 'Usage records',
          accounts: 'Billing accounts',
          quantities: 'Total quantity per unit',
          period: 'Usage period',
          withSourceRef: 'Records with an idempotency key',
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, BULK_CREATE_USAGE.name)
    const input = bulkCreateUsageInput.parse(rawInput)
    const response = await runBillingOperation<{
      created?: number
      deduplicated?: number
      failed?: number
      results?: unknown
    }>(ctx, BULK_CREATE_USAGE, { method: 'POST', path: '/billing/usage/bulk', body: { records: input.records } })
    if (!response.success) {
      throw new Error(failureMessage(response, 'Failed to ingest the usage records'))
    }
    return {
      created: asCount(response.data?.created),
      deduplicated: asCount(response.data?.deduplicated),
      failed: asCount(response.data?.failed),
      results: asRecordArray(response.data?.results),
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.import_payments                                                  */
/* ------------------------------------------------------------------------ */

export const importPaymentsInput = z
  .object({
    fileName: z.string().trim().min(1).max(255).describe('Name to store the upload under, e.g. bank-2026-12-08.csv.'),
    content: z
      .string()
      .min(1)
      .max(PAYMENT_IMPORT_MAX_BYTES)
      .describe(
        'The bank CSV text: header date,amount,currency,reference,payer_name,payer_account, then one payment per ' +
          'line (YYYY-MM-DD dates, "." decimals, amount > 0, at most 5,000 lines).',
      ),
  })
  .strict()

export type ImportPaymentsInput = z.infer<typeof importPaymentsInput>

export type ImportPaymentsOutput = {
  importId: string | null
  status: string | null
  rowCount: number
}

const IMPORT_PAYMENTS = { name: 'billing.import_payments', requiredFeatures: [PAYMENT_IMPORT_FEATURE] }

/** Approval-card summary: file, line counts and totals per currency. */
function importPaymentsPreview(input: ImportPaymentsInput): Record<string, unknown> {
  const parsed = parsePaymentCsv(input.content)
  const totals = new Map<string, number>()
  for (const row of parsed.rows) totals.set(row.currency, (totals.get(row.currency) ?? 0) + Number(row.amount))
  return {
    fileName: input.fileName,
    rows: parsed.rows.length,
    rejectedRows: parsed.errors.length,
    totals: Array.from(totals, ([currency, total]) => `${total.toFixed(2)} ${currency}`).join(', '),
    fileError: parsed.fatal,
  }
}

export const importPaymentsTool = defineAiTool<ImportPaymentsInput, ImportPaymentsOutput>({
  name: IMPORT_PAYMENTS.name,
  displayName: 'Import bank payments (CSV)',
  description:
    'Upload a bank statement CSV: each new line becomes a payment, matched to an invoice by the invoice number in ' +
    'its reference and allocated automatically; lines imported before are counted as duplicates. Requires the ' +
    'operator to approve the preview card. The file is processed in the background: returns { importId, status, ' +
    'rowCount } with status queued. Check the result with billing.get_payment_import.',
  inputSchema: importPaymentsInput,
  requiredFeatures: [...IMPORT_PAYMENTS.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = importPaymentsInput.parse(rawInput)
    return {
      recordId: 'new-payment-import',
      entityType: billingEntityIds.paymentImport,
      recordVersion: null,
      before: {},
      after: importPaymentsPreview(input),
      display: {
        fieldLabels: {
          fileName: 'File',
          rows: 'Payment lines',
          rejectedRows: 'Lines that will be rejected',
          totals: 'Total per currency',
          fileError: 'File error',
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, IMPORT_PAYMENTS.name)
    const input = importPaymentsInput.parse(rawInput)
    const response = await runBillingOperation<{ importId?: string; status?: string; rowCount?: number }>(ctx, IMPORT_PAYMENTS, {
      method: 'POST',
      path: '/billing/payments/import',
      body: { fileName: input.fileName, content: input.content },
    })
    if (!response.success) {
      throw new Error(failureMessage(response, 'Failed to import the payments'))
    }
    return {
      importId: response.data?.importId ?? null,
      status: response.data?.status ?? null,
      rowCount: asCount(response.data?.rowCount),
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.retry_payment_import                                             */
/* ------------------------------------------------------------------------ */

export const retryPaymentImportInput = z
  .object({
    importId: z
      .string()
      .uuid()
      .describe('The failed payment import to queue again (from billing.import_payments or billing.get_payment_import).'),
  })
  .strict()

export type RetryPaymentImportInput = z.infer<typeof retryPaymentImportInput>

export type RetryPaymentImportOutput = ImportPaymentsOutput

const RETRY_PAYMENT_IMPORT = {
  name: 'billing.retry_payment_import',
  // payment.import for the write; payment.view for the approval-card preview read.
  requiredFeatures: [PAYMENT_IMPORT_FEATURE, PAYMENT_VIEW_FEATURE],
}

type ImportPreviewRecord = {
  file_name?: unknown
  row_count?: unknown
  status?: unknown
  error_message?: unknown
  file_stored?: unknown
}

/** Operator label of an import status (same keys as the import page). */
function importStatusLabel({ t }: ViewContext, status: unknown): string {
  switch (status) {
    case 'queued':
      return t('billing.payments.import.status.queued', 'Queued')
    case 'processing':
      return t('billing.payments.import.status.processing', 'Processing')
    case 'completed':
      return t('billing.payments.import.status.completed', 'Completed')
    case 'failed':
      return t('billing.payments.import.status.failed', 'Failed')
    default:
      return typeof status === 'string' ? status : ''
  }
}

/** Approval-card answer to "can it be retried": only a failed batch whose file is still stored. */
function retryableLabel({ t }: ViewContext, record: ImportPreviewRecord): string {
  if (record.status !== 'failed') {
    return t('billing.ai.retry_import.not_failed', 'No, only a failed import can be retried')
  }
  if (record.file_stored !== true) {
    return t('billing.ai.retry_import.file_purged', 'No, the file is no longer stored; upload it again')
  }
  return t('billing.ai.retry_import.yes', 'Yes')
}

export const retryPaymentImportTool = defineAiTool<RetryPaymentImportInput, RetryPaymentImportOutput>({
  name: RETRY_PAYMENT_IMPORT.name,
  displayName: 'Retry a failed payment import',
  description:
    'Queue a FAILED bank payment import again: its stored file is processed in the background, resuming where it ' +
    'stopped (rows already imported are kept and not counted twice). Only a failed import whose file is still ' +
    'stored can be retried; the file of a failed import is cleared after 30 days (then the CSV must be uploaded ' +
    'again with billing.import_payments). Requires the operator to approve the preview card. Returns { importId, ' +
    'status, rowCount } with status queued. Check the result with billing.get_payment_import.',
  inputSchema: retryPaymentImportInput,
  requiredFeatures: [...RETRY_PAYMENT_IMPORT.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = retryPaymentImportInput.parse(rawInput)
    const response = await runBillingOperation<{ import?: ImportPreviewRecord }>(ctx, RETRY_PAYMENT_IMPORT, {
      method: 'GET',
      path: `/billing/payment-imports/${input.importId}`,
    })
    const view = await viewContext()
    const { t } = view
    const record = response.success ? response.data?.import : undefined
    const fieldLabels = {
      fileName: t('billing.ai.card.payment_import', 'Payment import'),
      status: t('billing.payments.import.status.label', 'Status'),
      rows: t('billing.ai.card.payment_lines', 'Payment lines'),
      failureReason: t('billing.ai.card.failure_reason', 'Failure reason'),
      retryable: t('billing.ai.card.can_retry', 'Can be retried'),
    }
    if (!record) {
      // A 403 / 5xx on the read is not "not found": say the import could not be loaded.
      const missing = isNotFound(response)
        ? t('billing.payments.import.not_found', 'Import not found')
        : t('billing.payments.import.load_error', 'Could not load the import')
      return {
        recordId: input.importId,
        entityType: billingEntityIds.paymentImport,
        recordVersion: null,
        before: {},
        after: { fileName: missing },
        display: { fieldLabels },
      }
    }
    return {
      recordId: input.importId,
      entityType: billingEntityIds.paymentImport,
      recordVersion: null,
      before: { status: importStatusLabel(view, record.status) },
      after: {
        fileName: typeof record.file_name === 'string' ? record.file_name : '',
        status: importStatusLabel(view, 'queued'),
        rows: asCount(record.row_count),
        failureReason: typeof record.error_message === 'string' ? record.error_message : '',
        retryable: retryableLabel(view, record),
      },
      display: { fieldLabels },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, RETRY_PAYMENT_IMPORT.name)
    const input = retryPaymentImportInput.parse(rawInput)
    const response = await runBillingOperation<{ importId?: string; status?: string; rowCount?: number }>(
      ctx,
      RETRY_PAYMENT_IMPORT,
      { method: 'POST', path: `/billing/payment-imports/${input.importId}/retry`, body: {} },
    )
    if (!response.success) {
      throw new Error(failureMessage(response, 'Failed to retry the payment import'))
    }
    return {
      importId: response.data?.importId ?? input.importId,
      status: response.data?.status ?? null,
      rowCount: asCount(response.data?.rowCount),
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.post_bill_run_drafts                                             */
/* ------------------------------------------------------------------------ */

/** Default batch of `POST /api/billing/runs/{id}/post-drafts` when `limit` is omitted. */
export const POST_DRAFTS_DEFAULT_LIMIT = 25

export const postBillRunDraftsInput = z
  .object({
    billRunId: z
      .string()
      .uuid()
      .describe('The REAL Bill Run whose draft invoices to post (find it with billing.list_bill_runs).'),
    afterInvoiceId: z
      .string()
      .uuid()
      .optional()
      .describe('Cursor: the nextCursor of the previous batch. Omit for the first batch.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIST_LIMIT)
      .optional()
      .describe(`Drafts to post in this batch (default ${POST_DRAFTS_DEFAULT_LIMIT}, max ${MAX_LIST_LIMIT}).`),
  })
  .strict()

export type PostBillRunDraftsInput = z.infer<typeof postBillRunDraftsInput>

export type PostBillRunDraftsOutput = {
  posted: number
  failed: Array<Record<string, unknown>>
  nextCursor: string | null
  remaining: number
  stoppedReason: string | null
}

const POST_BILL_RUN_DRAFTS = {
  name: 'billing.post_bill_run_drafts',
  // invoice.post for the write; run.view and invoice.view for the approval-card preview reads.
  requiredFeatures: [INVOICE_POST_FEATURE, RUN_VIEW_FEATURE, INVOICE_VIEW_FEATURE],
}

/** Approval-card mode of the run: only a real run has drafts to post. */
function runModeLabel({ t }: ViewContext, run: Record<string, unknown> | undefined): string {
  if (!run) return t('billing.runs.detail.error.not_found', 'Bill Run not found')
  if (run.dry_run === true || run.test_mode === true) {
    const mode = run.dry_run === true ? t('billing.runs.mode.dry_run', 'Dry-run') : t('billing.runs.mode.test', 'Test')
    return t('billing.ai.post_drafts.nothing_to_post', '{mode} (nothing to post)', { mode })
  }
  return t('billing.runs.mode.real', 'Real')
}

export const postBillRunDraftsTool = defineAiTool<PostBillRunDraftsInput, PostBillRunDraftsOutput>({
  name: POST_BILL_RUN_DRAFTS.name,
  displayName: "Post a Bill Run's draft invoices",
  description:
    'Post the draft invoices of a REAL Bill Run, one batch per call (default 25, max 100): each gets its final ' +
    'number, issue and due date. Posting cannot be undone (correct with a credit memo). Requires the operator to ' +
    'approve the preview card for every batch. Returns { posted, failed, nextCursor, remaining, stoppedReason }; ' +
    'failed lists { invoiceId, number, error, code } per draft that was not posted. When remaining > 0 and the ' +
    'operator wants to continue, call again with afterInvoiceId = nextCursor. stoppedReason ' +
    'billing.settings.incomplete means the seller settings must be completed in the back office first.',
  inputSchema: postBillRunDraftsInput,
  requiredFeatures: [...POST_BILL_RUN_DRAFTS.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = postBillRunDraftsInput.parse(rawInput)
    const [runResponse, draftsResponse] = await Promise.all([
      runBillingOperation(ctx, POST_BILL_RUN_DRAFTS, {
        method: 'GET',
        path: '/billing/runs',
        query: { id: input.billRunId, page: 1, pageSize: 1 },
      }),
      runBillingOperation(ctx, POST_BILL_RUN_DRAFTS, {
        method: 'GET',
        path: '/billing/invoices',
        query: { billRunId: input.billRunId, status: 'draft', documentType: 'invoice', page: 1, pageSize: 1 },
      }),
    ])
    const run = runResponse.success
      ? asRecordArray((runResponse.data as { items?: unknown } | undefined)?.items)[0]
      : undefined
    // A 403 / 5xx on the run read is not "not found": say the run could not be loaded.
    const runUnreadable = !runResponse.success && !isNotFound(runResponse)
    const drafts = draftsResponse.success ? asCount((draftsResponse.data as { total?: unknown } | undefined)?.total) : 0
    const batch = input.limit ?? POST_DRAFTS_DEFAULT_LIMIT
    const view = await viewContext()
    const { t, locale } = view
    const asOf = typeof run?.as_of_date === 'string' ? run.as_of_date : null
    return {
      recordId: input.billRunId,
      entityType: billingEntityIds.run,
      recordVersion: null,
      before: {},
      after: {
        billRun: run
          ? `${billRunName(asOf)} (${formatBillingDay(asOf, locale)})`
          : runUnreadable
            ? t('billing.runs.detail.error.load', 'Failed to load run')
            : t('billing.runs.detail.error.not_found', 'Bill Run not found'),
        mode: runUnreadable ? t('billing.runs.detail.error.load', 'Failed to load run') : runModeLabel(view, run),
        draftsWaiting: drafts,
        toPost: Math.min(batch, drafts),
        continuesBatch: input.afterInvoiceId
          ? t('billing.ai.post_drafts.next_batch', 'Yes, next batch')
          : t('billing.ai.post_drafts.first_batch', 'No, first batch'),
      },
      display: {
        fieldLabels: {
          billRun: t('billing.ai.card.bill_run', 'Bill Run'),
          mode: t('billing.runs.detail.field.mode', 'Mode'),
          draftsWaiting: t('billing.ai.card.drafts_waiting', 'Draft invoices waiting'),
          toPost: t('billing.ai.card.to_post', 'Invoices to post now (at most)'),
          continuesBatch: t('billing.ai.card.continues_batch', 'Continues a previous batch'),
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, POST_BILL_RUN_DRAFTS.name)
    const input = postBillRunDraftsInput.parse(rawInput)
    const body: Record<string, unknown> = {}
    if (input.afterInvoiceId) body.afterInvoiceId = input.afterInvoiceId
    if (input.limit !== undefined) body.limit = input.limit
    const response = await runBillingOperation<{
      posted?: number
      failed?: unknown
      nextCursor?: string | null
      remaining?: number
      stoppedReason?: string | null
    }>(ctx, POST_BILL_RUN_DRAFTS, {
      method: 'POST',
      path: `/billing/runs/${input.billRunId}/post-drafts`,
      body,
    })
    if (!response.success) {
      throw new Error(failureMessage(response, 'Failed to post the draft invoices of the Bill Run'))
    }
    return {
      posted: asCount(response.data?.posted),
      failed: asRecordArray(response.data?.failed),
      nextCursor: response.data?.nextCursor ?? null,
      remaining: asCount(response.data?.remaining),
      stoppedReason: response.data?.stoppedReason ?? null,
    }
  },
})

export const mutationAiTools: BillingAiToolDefinition[] = [
  asBillingTool(triggerBillRunTool),
  asBillingTool(recordPaymentTool),
  asBillingTool(recordWalletPaymentTool),
  asBillingTool(bulkCreateUsageTool),
  asBillingTool(importPaymentsTool),
  asBillingTool(retryPaymentImportTool),
  asBillingTool(postBillRunDraftsTool),
]

export default mutationAiTools
