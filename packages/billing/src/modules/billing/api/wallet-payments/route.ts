import { billingWalletPaymentRecordSchema } from '../../data/validators'
import { runCommandRoute } from '../../lib/commandRoute'

/**
 * `POST /api/billing/wallet-payments`: one-step cash or digital payment on a
 * prepaid account (spec 2026-12-10, UC-B5). Settles open invoices oldest
 * first, credits the rest to the wallet, idempotent on (method,
 * externalReference) when a reference is given. See
 * `billing.wallet_payments.record`.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['billing.payment.manage'] },
}

const bodySchema = billingWalletPaymentRecordSchema.omit({ tenantId: true, organizationId: true })

export async function POST(req: Request) {
  return runCommandRoute(req, {
    commandId: 'billing.wallet_payments.record',
    bodySchema,
    resourceKind: 'billing.payment',
    resourceId: () => null,
    operation: 'create',
    logLabel: 'billing/wallet-payments.POST',
  })
}

export const openApi = {
  methods: {
    POST: {
      tags: ['Billing'],
      summary: 'Record a wallet payment on a prepaid account',
      description:
        'Records a cash, bank transfer or digital payment on a prepaid account in one step: the payment settles the ' +
        "account's open invoices oldest first and the rest is credited to the wallet as a captured top-up. " +
        'With an `externalReference` (optional) it is idempotent on (method, externalReference): the same reference with the same amount, currency, date and ' +
        'account returns the original payment with `replayed: true` and changes nothing; without one every call records a new payment. `receivedAt` after today ' +
        'needs the `allowFutureProcessingDates` setting. Funded prepaid (`reserve` mode): a payment in grace that ' +
        'covers the shortfall restores the account; a payment on a lapsed account reactivates it when the available ' +
        'funds (balance minus open invoices) cover one full period plus the grace days (with the `charge` policy, all unfunded days).',
      requestBody: { schema: bodySchema },
      responses: [
        {
          status: 200,
          description: '`{ paymentId, status, topupId, allocatedAmount, creditedAmount, replayed, funding }`; `funding` is ' +
            '`{ state, graceUntil, unfundedFrom }` in `reserve` mode (absent in `off` mode, before the first funding decision and on a replay). ' +
            'A payment that reactivated a lapsed account adds `reactivated: { restoredOn, billCycleDay, nextBillDate }` (the cycle ' +
            'day moves to the payment day); one too small to reactivate it adds `amountNeeded`',
        },
      ],
      errors: [
        { status: 404, description: '`billing.payment.account_missing`' },
        { status: 409, description: '`billing.payment.not_prepaid` / `currency_mismatch` / `reference_conflict`' },
        {
          status: 422,
          description: '`billing.processing_date.future_not_allowed` / `billing.funding.date_before_decision` (rule 17)',
        },
      ],
    },
  },
}
