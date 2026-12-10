import { billingReservationReleaseSchema } from '../../../../../data/validators'
import { readRequestBody, runCommandRoute } from '../../../../../lib/commandRoute'

/**
 * `POST /api/billing/accounts/[id]/reservation/release-increase` (spec
 * 2026-12-10, UC-B2, rule 4): undoes one accepted increase, once. See
 * `billing.reservations.release_increase`.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.funding.manage'] },
}

const bodySchema = billingReservationReleaseSchema.omit({ tenantId: true, organizationId: true })

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const raw = (await readRequestBody(req)) as Record<string, unknown>
  return runCommandRoute(
    req,
    {
      commandId: 'billing.reservations.release_increase',
      bodySchema,
      resourceKind: 'billing.account',
      resourceId: (body) => body.accountId,
      logLabel: 'billing/accounts/[id]/reservation/release-increase.POST',
    },
    { ...(raw && typeof raw === 'object' ? raw : {}), accountId: id },
  )
}

export const openApi = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Release a reservation increase',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      description:
        'Funded prepaid (`prepaidFundingMode: reserve`). Undoes the increase made with `idempotencyKey` on the open ' +
        'reservation: the requirement drops by its amount and the reserved money follows. Runs once; a repeat ' +
        'returns the current figures with `replayed: true`. For a caller whose own transaction failed after the increase.',
      requestBody: { schema: bodySchema.omit({ accountId: true }) },
      responses: [
        {
          status: 200,
          description: '`{ reserved, available, shortfall, requirement, total, replayed, released }` (4-decimal strings)',
        },
      ],
      errors: [
        { status: 404, description: '`billing.reservation.account_missing` / `increase_missing`' },
        { status: 409, description: '`billing.reservation.not_prepaid` / `mode_off`' },
      ],
    },
  },
}
