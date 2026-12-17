import { NextResponse } from 'next/server'
import { z } from 'zod'
import { PAYMENT_IMPORT_MAX_BYTES, PAYMENT_IMPORT_STATUSES } from '../../../data/validators'
import { readRequestBody, runCommandRoute } from '../../../lib/commandRoute'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'

/**
 * `POST /api/billing/payments/import` — bank CSV upload (Spec C, C-D4).
 * Accepts `multipart/form-data` (`file`) or JSON `{ fileName, content }`.
 * 413 over 2 MB. The file is parsed and stored here; the matching and
 * allocation run in the `billing-payment-imports` worker (perf spec
 * 2026-12-08, Phase 3b). Answers 202 with the batch id and its progress job;
 * `GET /api/billing/payment-imports/{id}` shows the status and, when
 * completed, the counts.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.payment.import'] },
}

const bodySchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  content: z.string().max(PAYMENT_IMPORT_MAX_BYTES),
})

const queuedResponseSchema = z.object({
  ok: z.literal(true),
  importId: z.string().uuid(),
  progressJobId: z.string().uuid().nullable(),
  fileName: z.string(),
  rowCount: z.number().int(),
  status: z.enum(PAYMENT_IMPORT_STATUSES),
})

async function readUpload(req: Request): Promise<unknown | Response> {
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (declared > PAYMENT_IMPORT_MAX_BYTES + 64 * 1024) {
    return NextResponse.json({ error: 'The file is larger than 2 MB', code: 'billing.payment_import.too_large' }, { status: 413 })
  }
  if ((req.headers.get('content-type') ?? '').includes('multipart/form-data')) {
    const form = await req.formData()
    const file = form.get('file')
    if (!file || typeof file === 'string') return { fileName: '', content: '' }
    if (file.size > PAYMENT_IMPORT_MAX_BYTES) {
      return NextResponse.json({ error: 'The file is larger than 2 MB', code: 'billing.payment_import.too_large' }, { status: 413 })
    }
    return { fileName: file.name || 'payments.csv', content: await file.text() }
  }
  return readRequestBody(req)
}

export async function POST(req: Request) {
  const body = await readUpload(req.clone())
  if (body instanceof Response) return body
  return runCommandRoute(
    req,
    {
      commandId: 'billing.payments.import',
      bodySchema,
      resourceKind: 'billing.payment_import',
      resourceId: () => null,
      logLabel: 'billing/payments/import.POST',
      successStatus: 202,
    },
    body,
  )
}

export const openApi: OpenApiRouteDoc = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Import bank payments from CSV',
      description:
        'CSV header `date,amount,currency,reference,payer_name,payer_account` (UTF-8, comma separated, ' +
        '"." decimals, amount > 0, ≤ 5,000 rows, ≤ 2 MB). Each new row becomes a payment, matched by the ' +
        'invoice number in `reference`; re-uploaded lines are counted as duplicates. Send multipart `file` or ' +
        'JSON `{ fileName, content }`. The file is checked and stored, then processed in the background: ' +
        'the answer is 202 with `importId` and `progressJobId`; read `GET /api/billing/payment-imports/{id}` ' +
        'for `status` (queued, processing, completed, failed) and, once completed, the counts and row errors.',
      requestBody: { schema: bodySchema },
      responses: [{ status: 202, description: 'Import queued', schema: queuedResponseSchema }],
      errors: [
        { status: 400, description: '`billing.payment_import.invalid_file` (header / empty / too many rows)' },
        { status: 413, description: '`billing.payment_import.too_large`' },
        { status: 503, description: '`billing.payment_import.queue_unavailable` (the batch is stored as failed)' },
      ],
    },
  },
}
