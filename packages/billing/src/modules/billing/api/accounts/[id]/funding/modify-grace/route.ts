import { billingModifyGraceSchema } from '../../../../../data/validators'
import { readRequestBody, runCommandRoute } from '../../../../../lib/commandRoute'

/**
 * `POST /api/billing/accounts/[id]/funding/modify-grace` (Walix iteration 5,
 * item 3): changes the last day of the running grace and / or the renewal
 * grace days of the following periods. See `billing.accounts.modify_grace`.
 */

export const metadata = {
  // The renewal grace days are an account field, so the account feature is needed too.
  POST: { requireAuth: true, requireFeatures: ['billing.funding.manage', 'billing.account.manage'] },
}

const bodySchema = billingModifyGraceSchema
  .omit({ tenantId: true, organizationId: true })
  .refine((body) => body.graceUntil !== undefined || body.renewalGraceDays !== undefined, {
    message: 'graceUntil or renewalGraceDays is required',
  })

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const raw = (await readRequestBody(req)) as Record<string, unknown>
  return runCommandRoute(
    req,
    {
      commandId: 'billing.accounts.modify_grace',
      bodySchema,
      resourceKind: 'billing.account',
      resourceId: (body) => body.accountId,
      logLabel: 'billing/accounts/[id]/funding/modify-grace.POST',
    },
    { ...(raw && typeof raw === 'object' ? raw : {}), accountId: id },
  )
}

export const openApi = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Change the grace of a prepaid account, now and for the following periods',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      description:
        'Funded prepaid (`prepaidFundingMode: reserve`). `graceUntil` moves the last day of the grace the account is ' +
        'in now, from the first unfunded day to 27 days after it (event `billing.account.funding_grace_changed`). A ' +
        'day before today (or before the latest funding decision, when that is later) answers 409 ' +
        '`billing.funding.grace_end_passed` and changes nothing; with `confirmLapse: true` the account lapses from the ' +
        'day after `graceUntil` (event `billing.account.funding_lapsed`), or is restored when the wallet covers the ' +
        'period by now. `renewalGraceDays` (0 to 27, null = the organization default) applies from the next close on ' +
        'and never changes the running grace. `expectedGraceUntil` is the last day the caller saw. Send at least one ' +
        'of `graceUntil` and `renewalGraceDays`; both are saved together or not at all.',
      requestBody: { schema: billingModifyGraceSchema.omit({ tenantId: true, organizationId: true, accountId: true }) },
      responses: [{ status: 200, description: '`{ state, graceUntil, renewalGraceDays, outcome }`' }],
      errors: [
        { status: 400, description: 'Neither field given, or grace days outside 0 to 27' },
        { status: 404, description: '`billing.reservation.account_missing`' },
        {
          status: 409,
          description:
            '`billing.funding.grace_end_passed` (`params.graceUntil`, `params.lapsedOn`) / `not_in_grace` / ' +
            '`grace_changed` (`params.graceUntil`), `billing.reservation.not_prepaid` / `mode_off`',
        },
        { status: 422, description: '`billing.funding.grace_out_of_range` (`params.from`, `params.to`)' },
      ],
    },
  },
}
