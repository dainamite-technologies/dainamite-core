import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { withScopedPayload } from '@open-mercato/shared/lib/api/scoped'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { BillingRun } from '../../data/entities'
import { billingEntityIds } from '../../data/entityIds'
import { buildListSearch, crudSearchScope, searchFilter, type SearchColumns } from '../../lib/listSearch'
import {
  billingRunListQuerySchema,
  billingRunTriggerSchema,
  BILL_RUN_STATUSES,
} from '../../data/validators'
import { createBillingCrudOpenApi, createPagedListResponseSchema } from '../openapi'

/**
 * `/api/billing/runs` — GET (history list) + POST (manual trigger).
 *
 * The triggered-by enum gate:
 *   - `trigger` feature is required for `real` mode (which mutates
 *     production state).
 *   - `dry_run` feature alone is enough for `mode=dry` (finance auditor
 *     persona). The route-level RBAC check on POST requires `trigger`,
 *     so dry-run callers must hold both `dry_run` AND `trigger` here —
 *     a deliberate tightening over what the spec persona table suggests.
 *
 *   If we ever want auditors to drive dry-runs without holding `trigger`,
 *   we split into two routes (POST `/runs` for real, POST `/runs/dry` for
 *   dry). Postponed until an operator actually asks.
 */

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['billing.run.view'] },
  POST: { requireAuth: true, requireFeatures: ['billing.run.trigger'] },
}

export const metadata = routeMetadata

// The list endpoint projects raw column names — snake_case.
const billRunListItemSchema = z.object({
  id: z.string().uuid(),
  triggered_by: z.string(),
  parent_run_id: z.string().uuid().nullable(),
  dry_run: z.boolean(),
  test_mode: z.boolean(),
  scoped_account_ids: z.array(z.string().uuid()).nullable(),
  as_of_date: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  status: z.string(),
  summary: z.record(z.string(), z.unknown()).nullable(),
  organization_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  created_at: z.string(),
  updated_at: z.string(),
})

const triggerResponseSchema = z.object({
  billRunId: z.string().uuid(),
  status: z.string(),
  outcomesCount: z.number().int().nonnegative(),
})

/** The columns of the bill runs list, for `?search=`. */
const RUN_SEARCH_COLUMNS: SearchColumns = {
  ids: ['id', 'parent_run_id'],
  days: ['as_of_date'],
  instants: ['started_at', 'finished_at'],
  labels: [
    {
      field: 'status',
      options: BILL_RUN_STATUSES.map((status) => [status, `billing.runs.status.${status}`, status.replace(/_/g, ' ')] as const),
    },
    {
      field: 'triggered_by',
      options: [['manual', 'billing.runs.trigger.manual', 'Manual'], ['schedule', 'billing.runs.trigger.schedule', 'Schedule']],
    },
    { field: 'dry_run', options: [[true, 'billing.runs.mode.dry_run', 'Dry-run']] },
    { field: 'test_mode', options: [[true, 'billing.runs.mode.test', 'Test']] },
  ],
}

const rawBodySchema = z.object({}).passthrough()

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: BillingRun,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  list: {
    schema: billingRunListQuerySchema,
    entityId: billingEntityIds.run,
    fields: [
      'id',
      'triggered_by',
      'parent_run_id',
      'dry_run',
      'test_mode',
      'scoped_account_ids',
      'as_of_date',
      'started_at',
      'finished_at',
      'status',
      'summary',
      'organization_id',
      'tenant_id',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      startedAt: 'started_at',
      finishedAt: 'finished_at',
      asOfDate: 'as_of_date',
      createdAt: 'created_at',
    },
    buildFilters: async (query, ctx) => {
      const filters: Record<string, unknown> = {}
      // `?id=<uuid>` narrows the list to one row — the detail page
      // reads a single Bill Run through this filter.
      if (typeof query.id === 'string' && query.id) {
        filters.id = { $eq: query.id }
      }
      if (typeof query.status === 'string') filters.status = { $eq: query.status }
      if (typeof query.triggeredBy === 'string') filters.triggered_by = { $eq: query.triggeredBy }
      if (typeof query.parentRunId === 'string') filters.parent_run_id = { $eq: query.parentRunId }
      if (query.mode === 'real') {
        filters.dry_run = { $eq: false }
        filters.test_mode = { $eq: false }
      } else if (query.mode === 'test') {
        filters.test_mode = { $eq: true }
      } else if (query.mode === 'dry') {
        filters.dry_run = { $eq: true }
      }
      if (query.asOfDateFrom instanceof Date) {
        filters.as_of_date = Object.assign(
          (filters.as_of_date as Record<string, unknown>) ?? {},
          { $gte: query.asOfDateFrom },
        )
      }
      if (query.asOfDateTo instanceof Date) {
        filters.as_of_date = Object.assign(
          (filters.as_of_date as Record<string, unknown>) ?? {},
          { $lte: query.asOfDateTo },
        )
      }
      // The list names a run `BILL_RUN_<as-of date>`: the date is what tells runs apart.
      const search = typeof query.search === 'string' ? query.search.trim().replace(/^bill_run_?/i, '') : ''
      return { ...filters, ...searchFilter(await buildListSearch(search, RUN_SEARCH_COLUMNS, crudSearchScope(ctx))) }
    },
  },
  actions: {
    create: {
      commandId: 'billing.runs.trigger',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const scoped = withScopedPayload(raw ?? {}, ctx, translate)
        return billingRunTriggerSchema.parse(scoped)
      },
      response: ({ result }) => ({
        billRunId: result?.billRunId ?? null,
        status: result?.status ?? null,
        outcomesCount: result?.outcomesCount ?? 0,
      }),
      status: 201,
    },
    // Runs are append-only — no update / delete on this surface. A
    // failed run is corrected by triggering a `retry-failed` (separate
    // route).
  },
})

const { POST } = crud
export { POST }
export const GET = crud.GET

export const openApi = createBillingCrudOpenApi({
  resourceName: 'BillRun',
  pluralName: 'BillRuns',
  querySchema: billingRunListQuerySchema,
  listResponseSchema: createPagedListResponseSchema(billRunListItemSchema),
  create: {
    schema: billingRunTriggerSchema,
    responseSchema: triggerResponseSchema,
    description:
      'Triggers a Bill Run. Every run bills **all due cycles** up to `asOfDate` — one ' +
      'draft invoice per bill date (no catch-up flag; a legacy `catchUp` field is ignored). ' +
      '`mode=real` (default) persists drafts and advances state; `mode=test` persists ' +
      'test-flagged drafts for every cycle without advancing state; `mode=dry` simulates ' +
      'every cycle in memory and persists nothing. Per-cycle results are on each outcome\'s ' +
      '`cycles`. The run row is written first with status `running` and the accounts are ' +
      'committed in chunks of 500, so `summary.progress { done, total }` and the outcomes ' +
      'are visible while it runs; on an error the run ends `failed` with `summary.error` and ' +
      'keeps the chunks already committed. Returns HTTP 409 (`billing.run.lock_busy`) when ' +
      'another run is in flight for the same tenant.',
  },
})
