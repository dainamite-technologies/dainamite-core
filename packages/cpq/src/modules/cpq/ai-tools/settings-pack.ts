/**
 * CPQ settings and the status schedule run (spec 2026-12-10 CPQ dated
 * fulfillment operations, Phase 1: CD1, CD2, CD4, UC-C10).
 *
 * API-backed (see `_shared.ts`):
 *   - `cpq.get_settings`        -> GET /api/cpq/settings
 *   - `cpq.update_settings`     -> PUT /api/cpq/settings (approval card)
 *   - `cpq.run_status_schedule` -> POST /api/cpq/inventory/status-schedule/run (approval card)
 */
import { z } from 'zod'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { STATUS_SCHEDULE_TIME_PATTERN } from '../data/validators'
import { toolText } from './_i18n'
import { defineCpqApiTool, responseRecord, runAsTool, type CpqAiToolDefinition } from './_shared'

const SETTINGS_ENTITY = 'cpq:cpq_settings'

type SettingsView = {
  id?: string
  allowFutureProcessingDates?: boolean
  statusScheduleTime?: string
  allowActivationBeforeOrderDate?: boolean
  subscriptionNaming?: 'lines' | 'code'
  updatedAt?: string | null
}

type SettingsResponse = { settings?: SettingsView; capabilities?: { scheduler?: boolean } }

function settingsOutput(data: unknown): { settings: SettingsView; capabilities: { scheduler: boolean } } {
  const record = (data && typeof data === 'object' ? data : {}) as SettingsResponse
  const settings = record.settings ?? {}
  return {
    settings: {
      id: settings.id,
      allowFutureProcessingDates: settings.allowFutureProcessingDates === true,
      statusScheduleTime: settings.statusScheduleTime,
      allowActivationBeforeOrderDate: settings.allowActivationBeforeOrderDate === true,
      subscriptionNaming: settings.subscriptionNaming === 'code' ? 'code' : 'lines',
      updatedAt: settings.updatedAt ?? null,
    },
    capabilities: { scheduler: record.capabilities?.scheduler === true },
  }
}

/* -------------------------------------------------------------------------- */
/*  cpq.get_settings  ->  GET /api/cpq/settings                                */
/* -------------------------------------------------------------------------- */

export const getSettingsInput = z.object({}).strict()
type GetSettingsInput = z.infer<typeof getSettingsInput>

const getSettingsTool = defineCpqApiTool<GetSettingsInput, SettingsResponse, ReturnType<typeof settingsOutput>>({
  name: 'cpq.get_settings',
  displayName: 'Get CPQ settings',
  description:
    'Read the organization\'s CPQ settings: allowFutureProcessingDates (whether operator-chosen processing dates after today, UTC, are allowed), statusScheduleTime (HH:MM UTC, when the daily subscription status job runs), allowActivationBeforeOrderDate (whether an activation date may be before the order date) and subscriptionNaming (`lines`: new subscriptions are named by their offerings, `code`: by their code). Returns { settings: { id, allowFutureProcessingDates, statusScheduleTime, allowActivationBeforeOrderDate, subscriptionNaming, updatedAt }, capabilities: { scheduler } }.',
  inputSchema: getSettingsInput,
  requiredFeatures: ['cpq.settings.view'],
  toOperation: () => ({ method: 'GET', path: '/cpq/settings' }),
  mapResponse: (response) => settingsOutput(response.data),
})

/* -------------------------------------------------------------------------- */
/*  cpq.update_settings  ->  PUT /api/cpq/settings                             */
/* -------------------------------------------------------------------------- */

export const updateSettingsInput = z
  .object({
    allowFutureProcessingDates: z
      .boolean()
      .optional()
      .describe('Allow operator-chosen processing dates after today (UTC). Meant for demo instances; keep false in production.'),
    statusScheduleTime: z
      .string()
      .trim()
      .regex(STATUS_SCHEDULE_TIME_PATTERN, 'Expected HH:MM on a 24-hour clock')
      .optional()
      .describe('Time of the daily subscription status job, HH:MM on a 24-hour clock in UTC, for example 05:15. Saving it moves the schedule.'),
    allowActivationBeforeOrderDate: z
      .boolean()
      .optional()
      .describe('Allow an activation (installation) date before the day the order was entered, for orders entered after the installation.'),
    subscriptionNaming: z
      .enum(['lines', 'code'])
      .optional()
      .describe('How new subscriptions are named: `lines` (their offering names) or `code` (their code). Existing subscriptions keep their names.'),
  })
  .strict()
type UpdateSettingsInput = z.infer<typeof updateSettingsInput>

async function readSettings(tool: CpqAiToolDefinition, ctx: McpToolContext): Promise<SettingsView | null> {
  try {
    const response = await runAsTool<SettingsResponse>(tool, ctx, { method: 'GET', path: '/cpq/settings' })
    if (!response.success) return null
    return settingsOutput(response.data).settings
  } catch {
    return null
  }
}

const updateSettingsTool: CpqAiToolDefinition = defineCpqApiTool<UpdateSettingsInput, SettingsResponse, ReturnType<typeof settingsOutput>>({
  name: 'cpq.update_settings',
  displayName: 'Update CPQ settings',
  description:
    'Change the organization\'s CPQ settings: allowFutureProcessingDates, statusScheduleTime (HH:MM UTC; the daily status job moves to that time), allowActivationBeforeOrderDate and / or subscriptionNaming (`lines` or `code`). Read them first with cpq.get_settings. Goes through the operator approval card before anything is saved. Returns { settings, capabilities } after the save.',
  inputSchema: updateSettingsInput,
  // settings.view: the approval card reads the current settings.
  requiredFeatures: ['cpq.settings.manage', 'cpq.settings.view'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx) => {
    const input = updateSettingsInput.parse(rawInput)
    const current = await readSettings(updateSettingsTool, ctx)
    if (!current?.id) return null
    const { t } = await toolText()
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = {}
    if (input.allowFutureProcessingDates !== undefined) {
      before.allowFutureProcessingDates = current.allowFutureProcessingDates === true
      after.allowFutureProcessingDates = input.allowFutureProcessingDates
    }
    if (input.statusScheduleTime !== undefined) {
      before.statusScheduleTime = current.statusScheduleTime ?? null
      after.statusScheduleTime = input.statusScheduleTime
    }
    if (input.allowActivationBeforeOrderDate !== undefined) {
      before.allowActivationBeforeOrderDate = current.allowActivationBeforeOrderDate === true
      after.allowActivationBeforeOrderDate = input.allowActivationBeforeOrderDate
    }
    if (input.subscriptionNaming !== undefined) {
      before.subscriptionNaming = current.subscriptionNaming ?? 'lines'
      after.subscriptionNaming = input.subscriptionNaming
    }
    return {
      recordId: current.id,
      entityType: SETTINGS_ENTITY,
      recordVersion: current.updatedAt ?? null,
      before,
      after,
      display: {
        fieldLabels: {
          allowFutureProcessingDates: t('cpq.settings.futureDates.label', 'Allow processing dates after today'),
          statusScheduleTime: t('cpq.settings.statusSchedule.time', 'Daily run time (UTC)'),
          allowActivationBeforeOrderDate: t('cpq.settings.activationBeforeOrder.label', 'Allow activation dates before the order date'),
          subscriptionNaming: t('cpq.settings.subscriptionNaming.label', 'Name new subscriptions by their code'),
        },
      },
    }
  },
  toOperation: (input) => ({
    method: 'PUT',
    path: '/cpq/settings',
    body: {
      ...(input.allowFutureProcessingDates !== undefined ? { allowFutureProcessingDates: input.allowFutureProcessingDates } : {}),
      ...(input.statusScheduleTime !== undefined ? { statusScheduleTime: input.statusScheduleTime } : {}),
      ...(input.allowActivationBeforeOrderDate !== undefined ? { allowActivationBeforeOrderDate: input.allowActivationBeforeOrderDate } : {}),
      ...(input.subscriptionNaming !== undefined ? { subscriptionNaming: input.subscriptionNaming } : {}),
    },
  }),
  mapResponse: (response) => settingsOutput(response.data),
})

/* -------------------------------------------------------------------------- */
/*  cpq.run_status_schedule  ->  POST /api/cpq/inventory/status-schedule/run   */
/* -------------------------------------------------------------------------- */

export const runStatusScheduleInput = z
  .object({
    asOfDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
      .optional()
      .describe('Apply the subscription status changes due on or before this day (YYYY-MM-DD). Omit for today (UTC). A future day is refused unless allowFutureProcessingDates is on (cpq.get_settings).'),
  })
  .strict()
type RunStatusScheduleInput = z.infer<typeof runStatusScheduleInput>

type RunStatusScheduleOutput = { asOfDate: string | null; subscriptions: number; items: number }

const runStatusScheduleTool: CpqAiToolDefinition = defineCpqApiTool<RunStatusScheduleInput, Record<string, unknown>, RunStatusScheduleOutput>({
  name: 'cpq.run_status_schedule',
  displayName: 'Run the subscription status schedule',
  description:
    'Run the daily subscription status job now, as of a day: scheduled pauses, suspensions, grace periods and terminations dated on or before that day are applied, and stops whose end date passed end (items back to active). Billing follows through the emitted events. Safe to repeat: changes already applied are skipped. Goes through the operator approval card. Returns { asOfDate, subscriptions, items } (subscriptions changed, item status changes made).',
  inputSchema: runStatusScheduleInput,
  requiredFeatures: ['cpq.inventory.manage'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx) => {
    const input = runStatusScheduleInput.parse(rawInput)
    const { t, day } = await toolText()
    const today = new Date().toISOString().slice(0, 10)
    return {
      recordId: ctx.organizationId ?? 'organization',
      entityType: 'cpq:cpq_inventory_subscription',
      recordVersion: null,
      before: { asOfDate: null },
      after: { asOfDate: day(input.asOfDate ?? today) },
      display: {
        fieldLabels: { asOfDate: t('cpq.ai.statusSchedule.asOfDate', 'Status schedule run as of') },
      },
    }
  },
  toOperation: (input) => ({
    method: 'POST',
    path: '/cpq/inventory/status-schedule/run',
    body: input.asOfDate ? { asOfDate: input.asOfDate } : {},
  }),
  mapResponse: (response) => {
    const record = responseRecord(response)
    return {
      asOfDate: typeof record.asOfDate === 'string' ? record.asOfDate : null,
      subscriptions: typeof record.subscriptions === 'number' ? record.subscriptions : 0,
      items: typeof record.items === 'number' ? record.items : 0,
    }
  },
})

export const settingsAiTools: CpqAiToolDefinition[] = [getSettingsTool, updateSettingsTool, runStatusScheduleTool]

/** The settings and status schedule write tools (approval card; on the quoting assistant). */
export const CPQ_SETTINGS_WRITE_TOOL_NAMES: readonly string[] = ['cpq.update_settings', 'cpq.run_status_schedule']

export default settingsAiTools
