import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { BillingAccount, BillingItem, BillingRun, BillingRunOutcome, BillingInvoice } from '../../data/entities'
import { toIsoDate } from '../../lib/dateOnly'
import { billingEntityIds } from '../../data/entityIds'
import {
  BILL_RUN_OUTCOME_STATUSES,
} from '../../data/validators'
import { crudSearchScope, searchFilter } from '../../lib/listSearch'
import { buildRunOutcomeSearch } from '../../lib/runOutcomeSearch'
import { createBillingCrudOpenApi, createPagedListResponseSchema } from '../openapi'

/**
 * `GET /api/billing/run-outcomes` — list per-account outcomes,
 * typically filtered by `billRunId` to populate the "show me what
 * happened in this run" detail panel.
 *
 * Read-only; outcomes are written by the engine itself, never by API
 * clients.
 */

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['billing.run.view'] },
}

export const metadata = routeMetadata

const listQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(50),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    billRunId: z.string().uuid().optional(),
    billAccountId: z.string().uuid().optional(),
    status: z.enum(BILL_RUN_OUTCOME_STATUSES).optional(),
    search: z.string().optional(),
  })
  .passthrough()

const billRunOutcomeListItemSchema = z.object({
  id: z.string().uuid(),
  billRunId: z.string().uuid(),
  billAccountId: z.string().uuid(),
  status: z.string(),
  errorMessage: z.string().nullable(),
  warnings: z.record(z.string(), z.unknown()).nullable(),
  draftInvoiceId: z.string().uuid().nullable(),
  // Spec A: one entry per bill date processed for the account (catch-up).
  cycles: z
    .array(
      z.object({
        bill_date: z.string(),
        period_start: z.string().nullable(),
        period_end: z.string().nullable(),
        // Spec F: `charged` = prepaid charges debited from the balance.
        status: z.enum(['invoiced', 'charged', 'previewed', 'empty', 'skipped_existing']),
        line_count: z.number(),
        total_net: z.string(),
        invoice_id: z.string().uuid().nullable(),
        invoice_number: z.string().nullable(),
        // Spec F (prepaid): what left the balance, and the period's statement.
        total_debit: z.string().optional(),
        statement_id: z.string().uuid().nullable().optional(),
      }),
    )
    .nullable(),
  bill_account_name: z.string().nullable(),
  /** Item descriptions by id, for the items the warnings name (`currency_mismatch_items`, `skipped_items[].item_id`). */
  item_names: z.record(z.string(), z.string()),
  invoice_number: z.string().nullable(),
  /** Spec F: mode and as-of date of the run this outcome belongs to. */
  run_mode: z.enum(['real', 'test', 'dry']).nullable(),
  run_as_of_date: z.string().nullable(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: BillingRunOutcome,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  list: {
    schema: listQuerySchema,
    entityId: billingEntityIds.runOutcome,
    fields: [
      'id',
      'bill_run_id',
      'bill_account_id',
      'status',
      'error_message',
      'warnings',
      'draft_invoice_id',
      'cycles',
      'organization_id',
      'tenant_id',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      createdAt: 'created_at',
    },
    buildFilters: async (query, ctx) => {
      const filters: Record<string, unknown> = {}
      if (typeof query.billRunId === 'string') filters.bill_run_id = { $eq: query.billRunId }
      if (typeof query.billAccountId === 'string') {
        filters.bill_account_id = { $eq: query.billAccountId }
      }
      if (typeof query.status === 'string') filters.status = { $eq: query.status }
      const search = await buildRunOutcomeSearch(query.search, crudSearchScope(ctx, query.billAccountId), {
        billRunId: query.billRunId,
        billAccountId: query.billAccountId,
      })
      return { ...filters, ...searchFilter(search) }
    },
  },
  hooks: {
    // Outcomes reference account, draft invoice and warned items by FK id
    // only. The run detail UI wants names: resolve them in bounded queries.
    afterList: async (payload: unknown, ctx: unknown) => {
      const items = ((payload as { items?: unknown[] } | null)?.items ?? []) as Array<
        Record<string, unknown>
      >
      if (items.length === 0) return
      const em = (ctx as { container: AwilixContainer }).container.resolve<EntityManager>('em')
      const accountIds = Array.from(
        new Set(
          items
            .map((row) => row.bill_account_id)
            .filter((v): v is string => typeof v === 'string' && v.length > 0),
        ),
      )
      const cycleInvoiceIds = (row: Record<string, unknown>): unknown[] =>
        Array.isArray(row.cycles)
          ? (row.cycles as Array<Record<string, unknown>>).map((cycle) => cycle?.invoice_id)
          : []
      const invoiceIds = Array.from(
        new Set(
          items
            .flatMap((row) => [row.draft_invoice_id, ...cycleInvoiceIds(row)])
            .filter((v): v is string => typeof v === 'string' && v.length > 0),
        ),
      )
      const warningItemIds = (row: Record<string, unknown>): unknown[] => {
        const warnings = (row.warnings ?? {}) as Record<string, unknown>
        const mismatched = Array.isArray(warnings.currency_mismatch_items) ? warnings.currency_mismatch_items : []
        const skipped = Array.isArray(warnings.skipped_items)
          ? (warnings.skipped_items as Array<Record<string, unknown>>).map((entry) => entry?.item_id)
          : []
        return [...mismatched, ...skipped]
      }
      const itemIds = Array.from(
        new Set(
          items
            .flatMap(warningItemIds)
            .filter((v): v is string => typeof v === 'string' && v.length > 0),
        ),
      )
      const runIds = Array.from(
        new Set(items.map((row) => row.bill_run_id).filter((v): v is string => typeof v === 'string' && v.length > 0)),
      )
      const [accounts, invoices, runs, warnedItems] = await Promise.all([
        accountIds.length
          ? em.find(BillingAccount, { id: { $in: accountIds } })
          : [],
        invoiceIds.length
          ? em.find(BillingInvoice, { id: { $in: invoiceIds } })
          : [],
        // Spec F: the run's mode and as-of date (account Bill runs tab).
        runIds.length ? em.find(BillingRun, { id: { $in: runIds } }) : [],
        itemIds.length ? em.find(BillingItem, { id: { $in: itemIds } }) : [],
      ])
      const itemName = new Map(warnedItems.map((item) => [String(item.id), item.description] as const))
      const runById = new Map(runs.map((run) => [String(run.id), run] as const))
      const accountName = new Map(
        accounts.map((a) => [String(a.id), a.name] as [string, unknown]),
      )
      const invoiceNumber = new Map(
        invoices.map((i) => [String(i.id), i.number] as [string, unknown]),
      )
      for (const row of items) {
        row.bill_account_name = accountName.get(String(row.bill_account_id)) ?? null
        const names: Record<string, string> = {}
        for (const id of warningItemIds(row)) {
          const name = typeof id === 'string' ? itemName.get(id) : undefined
          if (name) names[id as string] = name
        }
        row.item_names = names
        const run = runById.get(String(row.bill_run_id))
        row.run_mode = run ? (run.dryRun ? 'dry' : run.testMode ? 'test' : 'real') : null
        row.run_as_of_date = run?.asOfDate ? toIsoDate(run.asOfDate) : null
        row.invoice_number =
          typeof row.draft_invoice_id === 'string'
            ? invoiceNumber.get(row.draft_invoice_id) ?? null
            : null
        if (Array.isArray(row.cycles)) {
          row.cycles = (row.cycles as Array<Record<string, unknown>>).map((cycle) => ({
            ...cycle,
            invoice_number:
              typeof cycle?.invoice_id === 'string' ? invoiceNumber.get(cycle.invoice_id) ?? null : null,
          }))
        }
      }
    },
  },
})

export const GET = crud.GET

export const openApi = createBillingCrudOpenApi({
  resourceName: 'BillRunOutcome',
  pluralName: 'BillRunOutcomes',
  querySchema: listQuerySchema,
  listResponseSchema: createPagedListResponseSchema(billRunOutcomeListItemSchema),
})
