import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { handleArcError } from '../_helpers/handleArcError'
import { catalogRuleErrorDoc, catalogRuleErrorResponse } from '../_helpers/catalogRuleErrors'
import { cpqErrorDoc } from '../_helpers/quoteRouteOpenApi'
import { cpqSettingsPatchSchema } from '../../data/validators'
import { effectiveStatusScheduleTime, getCpqSettings, serializeCpqSettings } from '../../lib/cpqSettings'
import { CpqCatalogRuleError } from '../../services/catalogRuleError'
import { registerStatusSchedule } from '../../setup'

/**
 * `GET /api/cpq/settings`: the caller organization's CPQ settings (created
 * with the defaults on first read) plus `capabilities.scheduler`.
 * `PUT /api/cpq/settings`: partial update. A `statusScheduleTime` in the
 * body re-registers the organization's daily status job at that time
 * (stable schedule id, updated in place) before the settings are saved.
 *
 * Spec 2026-12-10 CPQ dated fulfillment operations, CD1 / CD2 / CD4.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cpq.settings.view'] },
  PUT: { requireAuth: true, requireFeatures: ['cpq.settings.manage'] },
}

/** Code of a refused schedule move: the scheduler rejected the new row; nothing was saved. */
const SCHEDULE_REJECTED = 'cpq.settings.schedule_rejected'

type SchedulerContainer = { hasRegistration?: (name: string) => boolean }

function schedulerAvailable(container: unknown): boolean {
  const c = container as SchedulerContainer | undefined
  return typeof c?.hasRegistration === 'function' && c.hasRegistration('schedulerService') === true
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError
    const settings = await getCpqSettings(ctx.em, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
    return NextResponse.json({
      settings: serializeCpqSettings(settings),
      capabilities: { scheduler: schedulerAvailable(ctx.container) },
    })
  } catch (err) {
    return handleArcError(err, 'cpq/settings.GET')
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const patch = cpqSettingsPatchSchema.parse(await req.json())
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const settings = await getCpqSettings(ctx.em, scope)

    if (patch.statusScheduleTime !== undefined) {
      const time = effectiveStatusScheduleTime(patch.statusScheduleTime)
      try {
        await registerStatusSchedule(ctx.container as never, scope.tenantId, scope.organizationId, time, { throwOnError: true })
      } catch (err) {
        throw new CpqCatalogRuleError(
          SCHEDULE_REJECTED,
          `The scheduler refused the status schedule at ${time} UTC (${err instanceof Error ? err.message : 'unknown error'}). Nothing was saved.`,
          422,
          undefined,
          { time },
        )
      }
      settings.statusScheduleTime = time
    }
    if (patch.allowFutureProcessingDates !== undefined) {
      settings.allowFutureProcessingDates = patch.allowFutureProcessingDates
    }
    if (patch.allowActivationBeforeOrderDate !== undefined) {
      settings.allowActivationBeforeOrderDate = patch.allowActivationBeforeOrderDate
    }
    if (patch.subscriptionNaming !== undefined) {
      settings.subscriptionNaming = patch.subscriptionNaming
    }
    await ctx.em.flush()

    return NextResponse.json({
      settings: serializeCpqSettings(settings),
      capabilities: { scheduler: schedulerAvailable(ctx.container) },
    })
  } catch (err) {
    if (err instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    return catalogRuleErrorResponse(err) ?? handleArcError(err, 'cpq/settings.PUT')
  }
}

const cpqSettingsViewSchema = z.object({
  id: z.string().uuid(),
  allowFutureProcessingDates: z.boolean().describe('Operator-chosen processing dates after today (UTC) are allowed'),
  statusScheduleTime: z.string().describe('Daily status schedule time, HH:MM 24-hour UTC'),
  allowActivationBeforeOrderDate: z.boolean().describe('An activation (installation) date may be before the day the order was entered'),
  subscriptionNaming: z.enum(['lines', 'code']).describe('How a new subscription is named: by its offering names or by its code'),
  updatedAt: z.string().nullable(),
})

const settingsResponseSchema = z.object({
  settings: cpqSettingsViewSchema,
  capabilities: z.object({
    scheduler: z.boolean().describe('The scheduler module is installed, so the daily status schedule runs'),
  }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Settings',
  summary: 'CPQ settings',
  methods: {
    GET: {
      summary: 'Get the CPQ settings',
      description:
        'CPQ settings of the caller organization: `allowFutureProcessingDates` (default false: operator-chosen processing ' +
        'dates, such as the status schedule run as of a day, must be on or before today in UTC) and `statusScheduleTime` ' +
        '(`HH:MM`, 24-hour, UTC, default `00:15`: when the daily subscription status job runs). ' +
        '`capabilities.scheduler` tells whether the scheduler module is installed. The row is created with the defaults on first read.',
      responses: [{ status: 200, description: '`{ settings, capabilities }`', schema: settingsResponseSchema }],
      errors: [
        cpqErrorDoc(400, 'No organization selected'),
        cpqErrorDoc(401, 'Unauthorized'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update the CPQ settings',
      description:
        'Partial update; an omitted field keeps its value. A `statusScheduleTime` (HH:MM, 24-hour, UTC) moves the ' +
        'organization\'s daily subscription status job to that time (the same schedule row, updated in place) before ' +
        'saving; when the scheduler refuses the row the answer is 422 `cpq.settings.schedule_rejected` and nothing is ' +
        'saved. Without the scheduler module the time is saved and used once it is installed. A malformed time gives 400 ' +
        'with `cpq.settings.errors.timeInvalid` in `details`.',
      requestBody: { schema: cpqSettingsPatchSchema },
      responses: [{ status: 200, description: '`{ settings, capabilities }` after the save', schema: settingsResponseSchema }],
      errors: [
        cpqErrorDoc(400, 'Validation error, invalid JSON, or no organization selected'),
        cpqErrorDoc(401, 'Unauthorized'),
        catalogRuleErrorDoc(422, '`cpq.settings.schedule_rejected`: the scheduler refused the schedule at the new time (for example its active schedule limit); nothing was saved'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
