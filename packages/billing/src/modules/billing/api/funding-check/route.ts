import { billingFundingCheckSchema } from '../../data/validators'
import { readRequestBody, runCommandRoute } from '../../lib/commandRoute'

/**
 * `POST /api/billing/funding-check` (spec 2026-12-10, UC-B3, rule 15, BD9):
 * runs the funding check of the caller's organization on demand. See
 * `billing.funding.check` and `lib/fundingState.ts` `runFundingCheck`.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.funding.manage'] },
}

const bodySchema = billingFundingCheckSchema.omit({ tenantId: true, organizationId: true })

export async function POST(req: Request) {
  const raw = (await readRequestBody(req)) as Record<string, unknown> | null
  return runCommandRoute(
    req,
    {
      commandId: 'billing.funding.check',
      bodySchema,
      resourceKind: 'billing.account',
      resourceId: () => null,
      logLabel: 'billing/funding-check.POST',
    },
    raw && typeof raw === 'object' ? raw : {},
  )
}

export const openApi = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Run the prepaid funding check',
      description:
        'Funded prepaid (`prepaidFundingMode: reserve`). Looks at every prepaid account of the organization that is in ' +
        'grace or waits for its first funding decision, on `asOfDate` (YYYY-MM-DD, default today): an account still ' +
        'unfunded after `graceUntil` becomes `lapsed` (`billing.account.funding_lapsed`, `lapsedOn = graceUntil + 1 day`), ' +
        'one whose shortfall is covered becomes `funded` (`billing.account.funding_restored`), and an account never ' +
        'closed whose first billable item has started gets its activation decision (installation grace, ' +
        '`billing.account.funding_grace_started` with `trigger: activation`). Accounts whose due close has not run, ' +
        'and accounts whose latest funding decision is after `asOfDate`, are skipped. Idempotent: a rerun emits ' +
        'nothing new. `accountIds` limits the check to those accounts. In `off` mode nothing is read or written ' +
        '(`mode: off`, every count 0). The scheduled Bill Run runs the same check as its last step.',
      requestBody: { schema: bodySchema },
      responses: [
        {
          status: 200,
          description:
            '`{ mode, asOfDate, checked, lapsed, restored, graceStarted, skipped, failed, details[] }` ' +
            '(`details`: skipped or failed accounts with the reason, at most 200)',
        },
      ],
      errors: [{ status: 422, description: '`billing.processing_date.future_not_allowed` (`asOfDate` after today)' }],
    },
  },
}
