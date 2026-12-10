import { NextResponse } from 'next/server'
import { cpqContextError, resolveCpqRouteContext } from '../../../context'
import { cpqAmendMetaSchema } from '../../../../data/validators'
import { resolveQuotingService } from '../../../resolveQuotingService'
import { handleArcError } from '../../../_helpers/handleArcError'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqQuoteIdPathParams } from '../../../_helpers/quoteRouteOpenApi'

/**
 * POST /api/cpq/quotes/[quoteId]/amend-meta
 *
 * Set or clear the effective date of a `quote_type='amend'` quote (spec
 * 2026-12-10 CPQ dated fulfillment operations, UC-C5, CD3). Same shape as
 * `cancel-meta` and `merge-meta`.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['cpq.arc.amend.manage'] },
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ quoteId: string }> },
) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError
    const { quoteId } = await params
    const body = cpqAmendMetaSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = resolveQuotingService(ctx)
    const result = await service.setAmendMeta(quoteId, { effectiveDate: body.effectiveDate ?? null }, scope)
    return NextResponse.json(result)
  } catch (err) {
    return handleArcError(err, 'cpq/quotes/[quoteId]/amend-meta.POST')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ ARC',
  summary: 'CPQ amend quote meta',
  pathParams: cpqQuoteIdPathParams,
  methods: {
    POST: {
      summary: 'Set or clear the effective date of an amend quote',
      description:
        '`effectiveDate` (YYYY-MM-DD) is the day the amendment takes effect: the change log\'s `effectiveAt` and the ' +
        '`cpq.subscription.amended` event\'s `effectiveDate`, so billing switches on that day. It may not be before today ' +
        '(no backdating) or before the start of an attached target subscription, and a day after today needs ' +
        '`allowFutureProcessingDates` in the CPQ settings. `null` clears it: the amendment then takes effect on its ' +
        'activation day, as before. The date is copied to the order at conversion and checked again at activation. ' +
        'Returns the quote with `arcEffectiveDate`.',
      requestBody: { schema: cpqAmendMetaSchema },
      responses: [{ status: 200, description: 'Quote with the amend effective date stamped' }],
      errors: [
        cpqErrorDoc(400, 'Validation error'),
        cpqErrorDoc(404, 'Quote not found'),
        cpqErrorDoc(409, 'Quote is not an amend quote or is no longer editable'),
        cpqErrorDoc(422, 'The effective date is out of range (`{ error, code: cpq.arc.effective_date_out_of_range, params: { effectiveDate, reason, processingDate?, today, subscriptionId?, subscriptionCode?, subscriptionStartDate? } }`, `reason` `before_processing_date`, `after_today` or `before_subscription_start`); nothing is saved'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
