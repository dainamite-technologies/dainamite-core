import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqContextError, resolveCpqRouteContext } from '../../../context'
import { handleArcError } from '../../../_helpers/handleArcError'
import { catalogRuleErrorDoc, catalogRuleErrorResponse } from '../../../_helpers/catalogRuleErrors'
import { cpqErrorDoc } from '../../../_helpers/quoteRouteOpenApi'
import { cpqStatusScheduleRunSchema } from '../../../../data/validators'
import { runStatusScheduleAsOf } from '../../../../lib/statusScheduleRun'
import type { DefaultCpqInventoryService } from '../../../../services/cpqInventoryService'

/**
 * `POST /api/cpq/inventory/status-schedule/run`: runs the daily subscription
 * status job now for the caller's organization, as of `asOfDate` (default
 * today, UTC). Spec 2026-12-10 dated fulfillment operations, UC-C10, rule 13.
 */
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['cpq.inventory.manage'] },
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const text = await req.text()
    const body = cpqStatusScheduleRunSchema.parse(text.trim() ? JSON.parse(text) : {})
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqInventoryService') as DefaultCpqInventoryService
    const result = await runStatusScheduleAsOf(ctx.em, service, scope, body.asOfDate)
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    return catalogRuleErrorResponse(err) ?? handleArcError(err, 'cpq/inventory/status-schedule/run.POST')
  }
}

const statusScheduleRunResponseSchema = z.object({
  asOfDate: z.string().describe('The day the run was made as of (YYYY-MM-DD)'),
  subscriptions: z.number().int().describe('Subscriptions with at least one change'),
  items: z.number().int().describe('Item status changes made: scheduled changes applied plus stops ended'),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Inventory',
  summary: 'Run the subscription status schedule',
  methods: {
    POST: {
      summary: 'Apply the subscription status changes due as of a day',
      description:
        'Runs the daily subscription status job now for the caller\'s organization: scheduled pause / suspend / grace / ' +
        'terminate actions dated on or before `asOfDate` are applied, and stops whose end date is before `asOfDate` end ' +
        '(items back to active), with the same change-log entries and events as the daily job. Idempotent: rows already ' +
        'processed are skipped. `asOfDate` defaults to today (UTC). A day after today is refused with 422 ' +
        '`cpq.status_schedule.future_not_allowed` (params `date`, `today`) unless `allowFutureProcessingDates` is on in the ' +
        'CPQ settings (`PUT /api/cpq/settings`); nothing is applied then.',
      requestBody: { schema: cpqStatusScheduleRunSchema },
      responses: [{ status: 200, description: '`{ asOfDate, subscriptions, items }`: the counts of the daily job', schema: statusScheduleRunResponseSchema }],
      errors: [
        cpqErrorDoc(400, 'Validation error, invalid JSON, or no organization selected'),
        cpqErrorDoc(401, 'Unauthorized'),
        catalogRuleErrorDoc(422, '`cpq.status_schedule.future_not_allowed`: `asOfDate` is after today and future processing dates are off'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
