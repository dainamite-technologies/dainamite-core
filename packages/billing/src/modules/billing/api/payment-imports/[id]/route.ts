import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'

/** `GET /api/billing/payment-imports/[id]` — one upload batch with its row errors (Spec C). */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['billing.payment.view'] },
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const organizationId = resolveActiveOrganizationId(auth)
    if (!organizationId) return organizationScopeRequiredResponse()
    const { id } = await params
    // Not a uuid: no such import (Postgres would reject the cast with a 500).
    if (!z.string().uuid().safeParse(id).success) {
      return NextResponse.json({ error: 'Import not found' }, { status: 404 })
    }
    const em = (container.resolve('em') as EntityManager).fork()
    const rows = (await em.execute(
      `SELECT id, file_name, row_count, status, error_message, progress_job_id, counts, errors, user_id, created_at, updated_at,
              (source_content IS NOT NULL) AS file_stored
         FROM billing_payment_imports
        WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL`,
      [id, auth.tenantId, organizationId],
    )) as unknown as Array<Record<string, unknown>>
    if (!rows?.length) return NextResponse.json({ error: 'Import not found' }, { status: 404 })
    return NextResponse.json({ import: rows[0] })
  } catch (err) {
    console.error('[billing/payment-imports/[id].GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  methods: {
    GET: {
      tags: ['Billing'],
      summary: 'Get a payment import batch',
      description:
        'Status (queued, processing, completed, failed), the failure reason, the progress job id, counts per outcome ' +
        'and the row errors (line number + message, capped at 200). The stored file content is never returned; ' +
        '`file_stored` says whether it is still kept, so a failed batch can be retried ' +
        '(`POST /api/billing/payment-imports/{id}/retry`).',
      responses: [{ status: 200, description: '`{ import }`' }],
      errors: [{ status: 404, description: 'Import not found' }],
    },
  },
}
