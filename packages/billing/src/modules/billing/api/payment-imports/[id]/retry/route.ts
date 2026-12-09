import { z } from 'zod'
import { PAYMENT_IMPORT_STATUSES } from '../../../../data/validators'
import { runCommandRoute } from '../../../../lib/commandRoute'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'

/**
 * `POST /api/billing/payment-imports/{id}/retry` — queue a failed import
 * again (perf spec 2026-12-08, follow-up). Only a `failed` batch whose file
 * is still stored can be retried; processing resumes where it stopped (rows
 * already stored are kept). Answers 202 with the new progress job.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.payment.import'] },
}

const paramsSchema = z.object({ id: z.string().uuid() })
const bodySchema = z.object({})

const queuedResponseSchema = z.object({
  ok: z.literal(true),
  importId: z.string().uuid(),
  progressJobId: z.string().uuid().nullable(),
  fileName: z.string(),
  rowCount: z.number().int(),
  status: z.enum(PAYMENT_IMPORT_STATUSES),
})

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsedParams = paramsSchema.safeParse(await params)
  if (!parsedParams.success) {
    return Response.json({ error: 'Import not found', code: 'billing.payment_import.not_found' }, { status: 404 })
  }
  const importId = parsedParams.data.id
  return runCommandRoute(
    req,
    {
      commandId: 'billing.payments.import_retry',
      bodySchema,
      resourceKind: 'billing.payment_import',
      resourceId: () => importId,
      toInput: (_body, scope) => ({ ...scope, importId }),
      logLabel: 'billing/payment-imports/[id]/retry.POST',
      successStatus: 202,
    },
    {},
  )
}

export const openApi: OpenApiRouteDoc = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Retry a failed payment import',
      description:
        'Queues a failed import batch again with a new progress job. Processing resumes where it stopped: rows ' +
        'already stored are kept and not counted twice. Only a `failed` batch whose file is still stored can be ' +
        'retried (`file_stored` on `GET /api/billing/payment-imports/{id}`); the file of a failed batch is cleared ' +
        'after 30 days. No request body.',
      pathParams: paramsSchema,
      responses: [{ status: 202, description: 'Queued again', schema: queuedResponseSchema }],
      errors: [
        { status: 404, description: '`billing.payment_import.not_found`' },
        { status: 409, description: '`billing.payment_import.not_failed` or `billing.payment_import.file_purged`' },
        { status: 503, description: '`billing.payment_import.queue_unavailable`: the import is failed again, retry later' },
      ],
    },
  },
}
