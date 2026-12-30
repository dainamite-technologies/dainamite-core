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
import { RESERVATION_ERROR } from '../../../../lib/reservation'
import { readFundingState } from '../../../../lib/fundingState'

/**
 * `GET /api/billing/accounts/[id]/funding` (spec 2026-12-10, UC-B2 / 3.3):
 * the wallet reservation of a prepaid account (total, requirement, reserved,
 * available, shortfall) and its funding state (UC-B3: grace, lapse, dates).
 * Reads only. See `lib/fundingState.ts` `readFundingState`.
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
    return NextResponse.json(await readFundingState(em, account, settings))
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
        'Returns `{ mode, state, graceUntil, unfundedFrom, lastDecisionDate, graceDaysLeft, expectedGraceUntil, reservation, ' +
        'amountNeeded }`. With ' +
        '`mode: off` everything else is null. With `mode: reserve`, `reservation` is `{ periodStart, periodEnd, total, ' +
        'requirement, reserved, available, shortfall, status }` (4-decimal strings): `status: open` is the stored ' +
        'reservation, `projected` means none is open yet and shows what the next credit would reserve. `requirement` is ' +
        'what the next close debits plus accepted increases; `reserved = min(requirement, balance)`; `available = ' +
        'balance - reserved`; `shortfall = requirement - reserved` (= `amountNeeded`, the money still to pay in). ' +
        '`state` is `not_started` (no billable item), `funded`, `grace` (unfunded, service on through `graceUntil`), ' +
        '`lapsed` (unfunded since the day after `graceUntil`), or null while an unfunded account waits for its first ' +
        'funding decision. `unfundedFrom` is the first unfunded day (grace and lapsed). `lastDecisionDate` is the day ' +
        'of the latest decision: payments and funding checks dated before it are refused (rule 17). `graceDaysLeft` ' +
        '(`grace` only) is the number of days until `graceUntil`, from today (UTC) or the latest decision day when that ' +
        'is later: 0 = the last day, negative = ended, waiting for the next funding check. `expectedGraceUntil` is the ' +
        'last day of installation grace an unfunded account would get, while it waits for its first decision. For a `lapsed` ' +
        'account `reactivation` quotes what a payment must bring to reactivate it (rule 18): `{ reactivationDate, policy, ' +
        'billCycleDay, nextBillDate, periodStart, periodEnd, unfundedFrom, window, windows, requirement, funds, amountNeeded }`, ' +
        'dated today or the latest decision day when that is later; `amountNeeded` then equals it. `windows` splits `window` ' +
        'into the days charged and the days waived: `charge` charges all of them, `waive` charges the grace days through ' +
        '`graceUntil` and waives the lapsed days after it. `unfundedWindows` lists ' +
        'the unfunded windows of past reactivations (`unfunded_waived`: not charged; `unfunded_charged`: billed on their own line).',
      responses: [{ status: 200, description: 'Funding view' }],
      errors: [
        { status: 404, description: '`billing.reservation.account_missing`' },
        { status: 409, description: '`billing.reservation.not_prepaid`' },
      ],
    },
  },
}
