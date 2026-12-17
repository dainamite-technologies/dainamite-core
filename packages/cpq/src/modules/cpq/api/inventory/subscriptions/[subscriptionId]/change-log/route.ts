import { NextResponse } from 'next/server'
import { cpqContextError, resolveCpqRouteContext } from '../../../../context'
import { cpqChangeLogQuerySchema } from '../../../../../data/validators'
import type { DefaultCpqInventoryService } from '../../../../../services/cpqInventoryService'
import { withPerformers } from '../../../../../services/changeLogPerformers'
import { withFulfillmentLabels } from '../../../../../services/changeLogFulfillmentLabels'
import { withSourceQuoteInternal } from '../../../../../services/sourceQuoteInternal'
import { handleArcError } from '../../../../_helpers/handleArcError'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc } from '../../../../_helpers/quoteRouteOpenApi'

/**
 * GET /api/cpq/inventory/subscriptions/[subscriptionId]/change-log
 *
 * Paginated CpqSubscriptionChangeLog timeline for a subscription
 * (most recent first).
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cpq.arc.changelog.view'] },
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ subscriptionId: string }> },
) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError
    // A malformed id is a 400, not a database error (500).
    const subscriptionId = z.string().uuid().parse((await params).subscriptionId)
    const url = new URL(req.url)
    const query = cpqChangeLogQuerySchema.parse({
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
    })
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqInventoryService') as DefaultCpqInventoryService
    const result = await service.listChangeLog(
      subscriptionId,
      { page: query.page, pageSize: query.pageSize },
      scope,
    )
    // UC-C5 rule 12: the performer's name, not only the id. Device details
    // read with their option labels (Walix item 6).
    // Internal source quotes (spec 2026-12-15, C1): the page hides their link.
    const items = await withSourceQuoteInternal(
      ctx.em,
      await withFulfillmentLabels(ctx.em, await withPerformers(ctx.em, result.items, scope), scope),
      scope,
    )
    return NextResponse.json({ ...result, items })
  } catch (err) {
    return handleArcError(err, 'cpq/inventory/subscriptions/[subscriptionId]/change-log.GET')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ ARC',
  summary: 'CPQ subscription change log',
  pathParams: z.object({ subscriptionId: z.string().uuid() }),
  methods: {
    GET: {
      summary: 'List the ARC change-log timeline of a subscription',
      description:
        'Paginated history of ARC changes applied to the subscription, most recent first. Each row carries ' +
        '`effectiveAt` (when the change takes effect: an amendment may take effect on a later, operator-chosen day), ' +
        '`performedAt` (when it was performed; null on rows written before 2026-12-10) and the performer: ' +
        '`performedByUserId`, `performedByName`, `performedByEmail` (null for system jobs). ' +
        'Device-detail entries (`changeType: fulfillment`, `lineChanges[].action: fulfillment`) carry `valueLabel` / ' +
        '`previousValueLabel` when a select option names the stored value (e.g. `zte` reads "ZTE"). ' +
        'Status entries (`changeType: status`) carry the free-text reason in `reasonText` and, when the caller gave one, ' +
        'the structured code in `lineChanges[].statusReasonCode`; the page shows the label of i18n key `cpq.statusReasonCodes.<code>` when a module ships it, else the text. ' +
        '`sourceQuoteInternal` is true when the row\'s source quote is internal (created by an order-entry flow); the page then shows no quote link.',
      query: cpqChangeLogQuerySchema,
      responses: [{ status: 200, description: 'Paginated change-log entries' }],
      errors: [cpqErrorDoc(400, 'Validation error'), cpqErrorDoc(500, 'Internal error')],
    },
  },
}
