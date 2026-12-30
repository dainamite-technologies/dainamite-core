import { billingReservationIncreaseSchema } from '../../../../../data/validators'
import { readRequestBody, runCommandRoute } from '../../../../../lib/commandRoute'

/**
 * `POST /api/billing/accounts/[id]/reservation/increase` (spec 2026-12-10,
 * UC-B2, rule 4): grows the open reservation of a prepaid account under the
 * account lock, or answers 409 with the shortfall and changes nothing. See
 * `billing.reservations.increase`.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.funding.manage'] },
}

const bodySchema = billingReservationIncreaseSchema.omit({ tenantId: true, organizationId: true })

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const raw = (await readRequestBody(req)) as Record<string, unknown>
  return runCommandRoute(
    req,
    {
      commandId: 'billing.reservations.increase',
      bodySchema,
      resourceKind: 'billing.account',
      resourceId: (body) => body.accountId,
      logLabel: 'billing/accounts/[id]/reservation/increase.POST',
    },
    { ...(raw && typeof raw === 'object' ? raw : {}), accountId: id },
  )
}

export const openApi = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Increase the wallet reservation of a prepaid account',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      description:
        'Funded prepaid (`prepaidFundingMode: reserve`). Asks for `amount` more on the open reservation of the ' +
        'account. When the available money (balance minus reserved) covers it, the reservation and its requirement ' +
        'grow by `amount`. Otherwise nothing changes and the call answers 409 `billing.reservation.insufficient_funds` ' +
        'with `shortfall` (money that must arrive first). With `onShortfall: \'grace\'` the increase is accepted ' +
        'anyway: the requirement grows by `amount`, the wallet holds what it can, and a `funded` account enters ' +
        'installation grace from `graceFrom` (default today; never before its latest funding decision) until ' +
        'the last of its installation grace days, `graceFrom` being the first (event `billing.account.funding_grace_started`); the answer adds ' +
        '`funding { state, graceUntil, graceStarted }`. Releasing such an increase ends the grace it started when ' +
        'that grace is still the latest decision and the wallet covers the period. Idempotent on `idempotencyKey` within the open period: a ' +
        'repeat returns the current figures with `replayed: true`; the same key with another amount answers 409 ' +
        '`billing.reservation.key_conflict`. Undo with `reservation/release-increase`.',
      requestBody: { schema: bodySchema.omit({ accountId: true }) },
      responses: [
        {
          status: 200,
          description:
            '`{ reserved, available, shortfall, requirement, total, replayed, released }` (4-decimal strings); ' +
            'with `onShortfall: \'grace\'` also `funding { state, graceUntil, graceStarted }`',
        },
      ],
      errors: [
        { status: 404, description: '`billing.reservation.account_missing`' },
        {
          status: 409,
          description:
            '`billing.reservation.insufficient_funds` (`shortfall`, `reserved`, `available`) / `key_conflict` / ' +
            '`not_prepaid` / `mode_off`',
        },
      ],
    },
  },
}
