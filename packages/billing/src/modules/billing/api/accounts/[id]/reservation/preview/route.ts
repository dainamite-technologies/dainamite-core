import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingAccount } from '../../../../../data/entities'
import { billingReservationPreviewSchema } from '../../../../../data/validators'
import { getBillingSettings } from '../../../../../lib/billingSettings'
import { readRequestBody } from '../../../../../lib/commandRoute'
import { previewReservation, RESERVATION_ERROR } from '../../../../../lib/reservation'

/**
 * `POST /api/billing/accounts/[id]/reservation/preview` (spec 2026-12-10,
 * UC-B2, rule 5): the requirement of the open period with proposed item
 * additions and endings, and what must still arrive. Writes nothing (a POST
 * only because the proposal is a body).
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.funding.view'] },
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const organizationId = resolveActiveOrganizationId(auth)
    if (!organizationId) return organizationScopeRequiredResponse()
    const parsed = billingReservationPreviewSchema.safeParse(await readRequestBody(req))
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request', code: 'billing.request.invalid', issues: parsed.error.issues },
        { status: 400 },
      )
    }
    const { id: accountId } = await params
    const scope = { tenantId: auth.tenantId, organizationId }
    const em = (container.resolve('em') as EntityManager).fork()
    const account = await em.findOne(BillingAccount, { id: accountId, ...scope, deletedAt: null } as never)
    if (!account) {
      return NextResponse.json({ error: 'Billing account not found', code: RESERVATION_ERROR.accountMissing }, { status: 404 })
    }
    if (account.billingMode !== 'prepaid') {
      return NextResponse.json(
        { error: 'Only prepaid accounts hold a reservation', code: RESERVATION_ERROR.notPrepaid },
        { status: 409 },
      )
    }
    const settings = await getBillingSettings(em, scope)
    return NextResponse.json(await previewReservation(em, account, settings, parsed.data))
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    console.error('[billing/accounts/reservation/preview.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Preview the wallet reservation after proposed item changes',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      description:
        'Computes, without writing, the requirement of the open period (what the next close debits) with ' +
        '`addItems` (item-create shape: `type`, `billStartDate`, `billEndDate?`, `rateJson`, `taxRate?`, ' +
        '`chargeTiming?`, `prorate?`, `priceBasis?`, own billing period; no phases) and `endItems` ' +
        '(`{ itemId, endDate }`). Returns `{ periodStart, periodEnd, requirement, requirementIncrease, reserved, ' +
        'available, total, amountNeeded }` (4-decimal strings). The requirement never drops below the current one ' +
        '(grow-only within the period); `requirementIncrease` is the amount to ask for in `reservation/increase`; ' +
        '`amountNeeded` is the money that must still arrive to cover the new requirement.',
      requestBody: { schema: billingReservationPreviewSchema },
      responses: [{ status: 200, description: 'Preview figures' }],
      errors: [
        { status: 400, description: '`billing.request.invalid`' },
        { status: 404, description: '`billing.reservation.account_missing` / `item_missing`' },
        { status: 409, description: '`billing.reservation.not_prepaid`' },
      ],
    },
  },
}
