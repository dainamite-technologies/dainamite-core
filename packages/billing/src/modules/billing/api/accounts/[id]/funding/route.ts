import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { BillingAccount } from '../../../../data/entities'
import { getBillingSettings } from '../../../../lib/billingSettings'
import { readFunding, RESERVATION_ERROR } from '../../../../lib/reservation'

/**
 * `GET /api/billing/accounts/[id]/funding` (spec 2026-12-10, UC-B2 / 3.3):
 * the wallet reservation of a prepaid account (total, requirement, reserved,
 * available, shortfall) and the funding state as far as Phase 3 knows it.
 * Reads only. See `lib/reservation.ts` `readFunding`.
 */

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['billing.funding.view'] },
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const organizationId = resolveActiveOrganizationId(auth)
    if (!organizationId) return organizationScopeRequiredResponse()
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
    return NextResponse.json(await readFunding(em, account, settings))
  } catch (err) {
    console.error('[billing/accounts/funding.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    GET: {
      tags: ['Billing'],
      summary: 'Get the funding and wallet reservation of a prepaid account',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      description:
        'Returns `{ mode, state, graceUntil, unfundedFrom, reservation, amountNeeded }`. With `mode: off` everything ' +
        'else is null. With `mode: reserve`, `reservation` is `{ periodStart, periodEnd, total, requirement, reserved, ' +
        'available, shortfall, status }` (4-decimal strings): `status: open` is the stored reservation, `projected` ' +
        'means none is open yet and shows what the next credit would reserve. `requirement` is what the next close ' +
        'debits plus accepted increases; `reserved = min(requirement, balance)`; `available = balance - reserved`; ' +
        '`shortfall = requirement - reserved` (= `amountNeeded`). `state` is `not_started` (no billable item), ' +
        '`funded` (no shortfall) or null (unfunded; grace and lapse are reported by a later phase). ' +
        '`graceUntil` / `unfundedFrom` are null until then.',
      responses: [{ status: 200, description: 'Funding view' }],
      errors: [
        { status: 404, description: '`billing.reservation.account_missing`' },
        { status: 409, description: '`billing.reservation.not_prepaid`' },
      ],
    },
  },
}
