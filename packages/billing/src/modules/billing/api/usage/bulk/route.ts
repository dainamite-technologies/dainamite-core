import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import {
  BILLING_USAGE_BULK_MAX_RECORDS,
  billingUsageBulkBodySchema,
  billingUsageRecordSchema,
} from '../../../data/validators'
import { runCommandRoute } from '../../../lib/commandRoute'

/**
 * `POST /api/billing/usage/bulk`: ingest 1 to 1,000 usage records in one call
 * (perf spec 2026-12-08, Phase 4). Command `billing.usage.bulk_create`.
 *
 * Same feature as the single create (`billing.usage.ingest`), so a metering
 * API key needs nothing more. Each record is validated on its own; the
 * response carries one result per record in input order and is HTTP 200 even
 * when some records failed. Only a body that is not 1 to 1,000 records is a
 * 400.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.usage.ingest'] },
}

export async function POST(req: Request) {
  return runCommandRoute(req, {
    commandId: 'billing.usage.bulk_create',
    bodySchema: billingUsageBulkBodySchema,
    resourceKind: 'billing.usage',
    resourceId: () => null,
    operation: 'create',
    logLabel: 'billing/usage/bulk.POST',
  })
}

/** Documented body: the route parses `records[]` loosely and each record with this schema. */
const bulkRequestDocSchema = z.object({
  records: z.array(billingUsageRecordSchema).min(1).max(BILLING_USAGE_BULK_MAX_RECORDS),
})

const bulkResultSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().uuid().nullable(),
  deduplicated: z.boolean(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
  ratedAmount: z.string().optional(),
  currencyCode: z.string().optional(),
  balance: z.string().optional(),
  balanceStatus: z.enum(['ok', 'low', 'exhausted']).optional(),
  creditStatus: z.enum(['within_limit', 'near_limit', 'over_limit']).optional(),
  warning: z.string().nullable().optional(),
})

const bulkResponseSchema = z.object({
  created: z.number().int().nonnegative(),
  deduplicated: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  results: z.array(bulkResultSchema),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Billing',
  summary: 'Bulk usage ingest',
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Ingest up to 1,000 usage records',
      description:
        'Ingests 1 to 1,000 pre-aggregated usage records in one call. Each record has the shape of ' +
        '`POST /api/billing/usage` and is validated on its own. Idempotent per `(billAccountId, sourceRef)`: a ' +
        'record whose `sourceRef` already exists, or repeats one earlier in the same call, returns the existing ' +
        'id with `deduplicated: true`. Postpaid records are written in one statement; prepaid records are rated ' +
        'and debited one by one in input order and carry the balance fields (no tier breakdown). The response ' +
        'has one result per record in input order (`index` = position in `records`); a record that fails ' +
        '(`billing.usage.invalid`, `billing.usage.account_not_found`, a consume error) gets `error` and does not ' +
        'stop the others. Always HTTP 200 for 1 to 1,000 records.',
      requestBody: { schema: bulkRequestDocSchema },
      responses: [
        {
          status: 200,
          description: '`{ created, deduplicated, failed, results: [{ index, id, deduplicated, error? }] }`',
          schema: bulkResponseSchema,
        },
      ],
      errors: [
        {
          status: 400,
          description: '`billing.request.invalid`: `records` missing, empty or over 1,000; or no organization selected',
        },
        { status: 401, description: 'Not authenticated' },
        { status: 403, description: 'Missing `billing.usage.ingest`' },
        { status: 422, description: 'Blocked by a mutation guard' },
      ],
    },
  },
}
