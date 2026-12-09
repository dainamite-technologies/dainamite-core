/**
 * Line period, price phases and line status tools (2026-11-26 specs):
 *
 *   billing.list_item_status_periods   read   GET  /billing/items/status-periods
 *   billing.get_item_schedule          read   GET  /billing/items?id= (period, phases, statuses)
 *   billing.update_item_schedule       write  PUT  /billing/items (period + phases)
 *   billing.set_item_status            write  POST /billing/items/status-periods
 *   billing.end_item_status            write  PUT  /billing/items/status-periods (resume)
 *   billing.set_account_lines_status   write  POST /billing/items/status-periods/bulk
 *
 * Writes follow the billing mutation contract (`mutation-pack.ts`):
 * `isMutation` + `isDestructive`, a preview card from `loadBeforeRecord`, and
 * the handler refuses without `approvedPendingActionId`. Every call goes
 * through the REST route in-process, so RBAC, validation, the undoable
 * commands and the D6 rule (CPQ lines are read-only) apply unchanged.
 *
 * Cards and results name things: line description, account name, translated
 * status / charging / period / phase labels, money with currency, localized
 * dates (`itemScheduleView.ts`, in the operator's language). Results keep
 * the ids next to the names for follow-up calls.
 */
import { z } from 'zod'
import { defineAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-tool-definition'
import { defineApiBackedAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/api-backed-tool'
import type { AiToolLoadBeforeSingleRecord } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { BILL_CYCLES, billingPeriodIssue } from '../data/validators'
import { billingEntityIds } from '../data/entityIds'
import { MAX_PHASES_PER_ITEM, PHASE_DURATION_UNITS, PHASE_PRICE_TYPES, validatePhaseSchedule } from '../lib/pricePhases'
import { billingPeriodMessage, phaseIssueMessage } from '../lib/itemErrorMessages'
import { fallbackLabelTranslate } from '../lib/documentTranslator'
import { ITEM_STATUSES, STATUS_CHARGE_BEHAVIORS } from '../lib/itemStatusPeriods'
import { formatBillingDay } from '../lib/displayDate'
import { bulkSkipReasonLabel, chargeBehaviorLabel, dayRangeLabel, ownPeriodLabel, statusLabel } from '../lib/itemLabels'
import { shiftIsoDay } from '../lib/itemStatusLabel'
import {
  asRecordArray,
  assertApprovedMutation,
  assertTenantScope,
  buildListQuery,
  failureMessage,
  isoDateInput,
  listPaginationInput,
  mapPagedList,
  runBillingOperation,
  type PagedListOutput,
} from './_shared'
import {
  accountName,
  itemScheduleReadout,
  lineName,
  phaseCardValue,
  proposedPhases,
  statusReadout,
  type ItemScheduleReadout,
  type ViewContext,
} from './itemScheduleView'
import { asBillingTool, type BillingAiToolDefinition, type BillingToolContext } from './types'

export const ITEM_VIEW_FEATURE = 'billing.item.view'
export const ITEM_MANAGE_FEATURE = 'billing.item.manage'
export const ACCOUNT_VIEW_FEATURE = 'billing.account.view'

/** The operator's language for cards and results. */
/** Translator and locale of the current request, for approval cards in the operator's language. */
export async function viewContext(): Promise<ViewContext> {
  const { translate, locale } = await resolveTranslations()
  return { t: (key, fallback, params) => translate(key, fallback, params), locale }
}

/* ------------------------------------------------------------------------ */
/*  billing.list_item_status_periods                                         */
/* ------------------------------------------------------------------------ */

export const listItemStatusPeriodsInput = z.object({
  ...listPaginationInput,
  billingItemId: z.string().uuid().optional().describe('Restrict to the status periods of one billing item.'),
  status: z.enum(ITEM_STATUSES).optional().describe('paused | suspended | grace.'),
})
export type ListItemStatusPeriodsInput = z.infer<typeof listItemStatusPeriodsInput>

export const listItemStatusPeriodsTool = defineApiBackedAiTool<ListItemStatusPeriodsInput, unknown, PagedListOutput>({
  name: 'billing.list_item_status_periods',
  displayName: 'List line status periods',
  description:
    'List dated line status periods (paused / suspended / grace) of billing items. Returns { items, total, page, ' +
    'pageSize, totalPages }; each item carries id, billing_item_id and line (the line description), status with ' +
    'statusLabel, from_date / to_date (null = open-ended) with datesLabel, charge_behavior with chargeLabel, reason, ' +
    'summary (one readable sentence) and applied_from / applied_to (days the Bill Run already left uncharged or ' +
    'credited). Show the operator the labels and the line name, not the ids or codes. For one line with its phases ' +
    'use billing.get_item_schedule.',
  inputSchema: listItemStatusPeriodsInput,
  requiredFeatures: [ITEM_VIEW_FEATURE],
  toOperation: (input, ctx) => {
    assertTenantScope(ctx)
    return {
      method: 'GET',
      path: '/billing/items/status-periods',
      query: buildListQuery(input, { billingItemId: input.billingItemId, status: input.status }),
    }
  },
  mapResponse: async (response, input) => {
    const page = mapPagedList(response, input)
    const view = await viewContext()
    return {
      ...page,
      items: page.items.map((row) => {
        const readout = statusReadout(view, row)
        return {
          ...row,
          line: typeof row.billing_item_description === 'string' && row.billing_item_description
            ? row.billing_item_description
            : view.t('billing.ai.unknown_line', 'Unknown line'),
          statusLabel: readout.statusLabel,
          datesLabel: readout.datesLabel,
          chargeLabel: readout.chargeLabel,
          summary: readout.summary,
        }
      }),
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  shared                                                                   */
/* ------------------------------------------------------------------------ */

async function loadItem(
  ctx: BillingToolContext,
  tool: { name: string; requiredFeatures: string[] },
  id: string,
): Promise<Record<string, unknown> | null> {
  const response = await runBillingOperation<{ items?: unknown }>(ctx, tool, {
    method: 'GET',
    path: '/billing/items',
    query: { id, page: 1, pageSize: 1 },
  })
  if (!response.success) return null
  return asRecordArray(response.data?.items)[0] ?? null
}

/* ------------------------------------------------------------------------ */
/*  billing.get_item_schedule                                                */
/* ------------------------------------------------------------------------ */

export const getItemScheduleInput = z.object({
  id: z.string().uuid().describe('Billing item id (from billing.list_items).'),
})
export type GetItemScheduleInput = z.infer<typeof getItemScheduleInput>

const GET_SCHEDULE = { name: 'billing.get_item_schedule', requiredFeatures: [ITEM_VIEW_FEATURE] }

export const getItemScheduleTool = defineAiTool<GetItemScheduleInput, ItemScheduleReadout>({
  name: GET_SCHEDULE.name,
  displayName: 'Get a billing line schedule',
  description:
    'Read one billing line\'s schedule: description, account (id + name), currency, regular price (amount + label ' +
    'with currency), own billing period (unit, interval, label such as "every 3 months" or "Same as account"), ' +
    'billedToDate (last invoiced day) with a label, phasesEnabled, phases[] in order (position, name and displayName ' +
    '(fallback "Free period" / "Phase N"), duration or untilDate with lengthLabel, startDate / endDate with ' +
    'datesLabel, priceType with priceTypeLabel, value, priceLabel, summary), regularPriceFrom (first day after the ' +
    'last phase) and statusPeriods[] with labels. Use it before and after billing.update_item_schedule to show a ' +
    'trial, promotion or ramp deal; quote the labels, not the codes.',
  inputSchema: getItemScheduleInput,
  requiredFeatures: [...GET_SCHEDULE.requiredFeatures],
  tags: ['read', 'billing'],
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    const input = getItemScheduleInput.parse(rawInput)
    const row = await loadItem(ctx, GET_SCHEDULE, input.id)
    if (!row) throw new Error('Billing item not found or not visible to this user.')
    return itemScheduleReadout(await viewContext(), row)
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.update_item_schedule                                             */
/* ------------------------------------------------------------------------ */

const phaseInput = z
  .object({
    name: z
      .string()
      .trim()
      .max(120)
      .optional()
      .describe('Printed on the invoice line, e.g. "Free trial", "Promo 50%", "Year 1". Unnamed: "Free period" / "Phase N".'),
    durationUnit: z.enum(PHASE_DURATION_UNITS).optional().describe('day | week | month | year, with durationCount. Omit when endDate is given.'),
    durationCount: z.number().int().min(1).optional().describe('How many durationUnit the phase lasts, counted from the phase start (e.g. 3 with month).'),
    endDate: isoDateInput.optional().describe('YYYY-MM-DD inclusive last day, instead of durationUnit + durationCount.'),
    priceType: z
      .enum(PHASE_PRICE_TYPES)
      .describe(
        'free (nothing charged) | fixed (value = the price per billing period) | percent_off (value = 0-100 off the ' +
          'regular price) | amount_off (value = amount off the regular price, in the account currency).',
      ),
    value: z.number().finite().nonnegative().optional().describe('The fixed price, the percentage or the amount off. Omit for free.'),
  })
  .strict()

export const updateItemScheduleInput = z
  .object({
    id: z.string().uuid().describe('Billing item id (a recurring item).'),
    billingPeriodUnit: z
      .enum(BILL_CYCLES)
      .nullable()
      .optional()
      .describe("Own billing period unit (daily | weekly | monthly | annually); null = follow the account's cycle."),
    billingPeriodInterval: z.number().int().min(1).nullable().optional().describe('Every N units, with billingPeriodUnit.'),
    phasesEnabled: z
      .boolean()
      .optional()
      .describe('The "price changes over time" switch. Send true together with phases, or the schedule is saved but not applied.'),
    phases: z
      .array(phaseInput)
      .max(MAX_PHASES_PER_ITEM, `A line can have at most ${MAX_PHASES_PER_ITEM} price phases. Merge or shorten some phases.`)
      .optional()
      .describe(
        `Replaces the whole phase schedule (max ${MAX_PHASES_PER_ITEM}). Phases run back to back from the item's bill ` +
          'start date in this order; after the last one the regular price (the item unit price) applies.',
      ),
  })
  .strict()
  .superRefine((input, ctx) => {
    // The items route's own limits, so an unsupported request never reaches an approval card.
    if (input.billingPeriodUnit && input.billingPeriodInterval !== undefined) {
      const issue = billingPeriodIssue(input.billingPeriodUnit, input.billingPeriodInterval)
      if (issue) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [issue.path],
          message: billingPeriodMessage(fallbackLabelTranslate, input.billingPeriodUnit, input.billingPeriodInterval, 'en') ?? issue.message,
        })
      }
    }
    if (input.phases) {
      const issue = validatePhaseSchedule(null, input.phases)
      if (issue) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['phases', issue.index, issue.path], message: phaseIssueMessage(fallbackLabelTranslate, issue) })
    }
  })
export type UpdateItemScheduleInput = z.infer<typeof updateItemScheduleInput>

const UPDATE_SCHEDULE = { name: 'billing.update_item_schedule', requiredFeatures: [ITEM_MANAGE_FEATURE, ITEM_VIEW_FEATURE] }

function scheduleBody(input: UpdateItemScheduleInput): Record<string, unknown> {
  const body: Record<string, unknown> = { id: input.id }
  if (input.billingPeriodUnit !== undefined) body.billingPeriodUnit = input.billingPeriodUnit
  if (input.billingPeriodInterval !== undefined) body.billingPeriodInterval = input.billingPeriodInterval
  if (input.phasesEnabled !== undefined) body.phasesEnabled = input.phasesEnabled
  if (input.phases !== undefined) body.phases = input.phases
  return body
}

/**
 * Refuses before the approval card what the items route would refuse at
 * confirm: an own billing period past billing's limit (with the item's stored
 * unit when only the interval changes) and a phase schedule that does not
 * resolve from the item's start date. The message is in the operator's language.
 */
function refuseUnsupportedSchedule(
  view: ViewContext,
  row: Record<string, unknown>,
  unit: string | null,
  interval: number | null,
  phases: UpdateItemScheduleInput['phases'],
): void {
  const { t, locale } = view
  const problems: string[] = []
  const periodProblem = billingPeriodMessage(t, unit, interval, locale)
  if (periodProblem) problems.push(periodProblem)
  if (phases) {
    const start = typeof row.bill_start_date === 'string' ? row.bill_start_date.slice(0, 10) : null
    const issue = validatePhaseSchedule(start, phases)
    if (issue) problems.push(phaseIssueMessage(t, issue))
  }
  if (problems.length > 0) throw new Error(t('billing.ai.not_proposed', 'Not proposed: {problem}', { problem: problems.join(' ') }))
}

export type UpdateItemScheduleOutput = { ok: boolean; id: string; schedule: ItemScheduleReadout | null }

export const updateItemScheduleTool = defineAiTool<UpdateItemScheduleInput, UpdateItemScheduleOutput>({
  name: UPDATE_SCHEDULE.name,
  displayName: 'Update item billing period / price phases',
  description:
    'Set a recurring billing item\'s own billing period (e.g. every 1 year on a monthly account) and/or its price ' +
    'phases: a free trial, a promotion or a ramp deal. Read the line first with billing.get_item_schedule. Phases run ' +
    'back to back from the item start, each for a duration (durationUnit + durationCount) or until an endDate, priced ' +
    'free / fixed / percent_off / amount_off; after the last phase the regular price (the item unit price) applies. ' +
    'Send phasesEnabled: true with the phases. Examples, regular price 79,900 / month: first month free = ' +
    '[{name:"Free trial",durationUnit:"month",durationCount:1,priceType:"free"}]; free month then 50% for 2 months = ' +
    'add {name:"Promo 50%",durationUnit:"month",durationCount:2,priceType:"percent_off",value:50}. Ramp 100 / 110 / ' +
    '120 per year on an item whose regular price is 120 = [{name:"Year 1",durationUnit:"year",durationCount:1,' +
    'priceType:"fixed",value:100},{name:"Year 2",durationUnit:"year",durationCount:1,priceType:"fixed",value:110}]. ' +
    'Only periods not yet invoiced can change: the route refuses with billing.item.phase_edit_billed when invoiced ' +
    'days would be re-priced (correct those with a credit memo), and billing.item.billing_period_change_billed when ' +
    'the billing period changes after the item was first invoiced (end it and add a new item instead); both carry ' +
    'billedToDate. Requires the operator to approve the preview card. Returns { ok, id, schedule } with the saved ' +
    'schedule in the billing.get_item_schedule shape.',
  inputSchema: updateItemScheduleInput,
  requiredFeatures: [...UPDATE_SCHEDULE.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = updateItemScheduleInput.parse(rawInput)
    const view = await viewContext()
    const { t } = view
    const row = (await loadItem(ctx, UPDATE_SCHEDULE, input.id)) ?? {}
    const current = itemScheduleReadout(view, row)
    const unit = input.billingPeriodUnit !== undefined ? input.billingPeriodUnit : current.billingPeriod.unit
    const interval = input.billingPeriodInterval !== undefined ? input.billingPeriodInterval : unit ? (current.billingPeriod.interval ?? 1) : null
    refuseUnsupportedSchedule(view, row, unit, interval, input.phases)
    const enabledAfter = input.phasesEnabled ?? current.phasesEnabled
    const phasesAfter = input.phases ? proposedPhases(view, row, input.phases) : current.phases
    return {
      recordId: input.id,
      entityType: billingEntityIds.item,
      recordVersion: typeof row.updated_at === 'string' ? row.updated_at : null,
      before: {
        billingPeriod: current.billingPeriod.label,
        phases: phaseCardValue(view, current.phasesEnabled, current.phases),
      },
      after: {
        // Context (shown once, no "before"): which line, which account, the price after the phases.
        line: current.description,
        account: current.account.name,
        regularPrice: current.regularPrice.label,
        billedThrough: current.billedThroughLabel,
        billingPeriod: ownPeriodLabel(t, unit, interval, view.locale),
        phases: phaseCardValue(view, enabledAfter, phasesAfter),
      },
      display: {
        fieldLabels: {
          line: t('billing.ai.card.line', 'Line'),
          account: t('billing.ai.card.account', 'Account'),
          regularPrice: t('billing.items.phases.regular', 'Regular price'),
          billedThrough: t('billing.items.detail.field.billed_to', 'Billed through'),
          billingPeriod: t('billing.items.period.title', 'Billing period'),
          phases: t('billing.items.phases.title', 'Price phases'),
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, UPDATE_SCHEDULE.name)
    const input = updateItemScheduleInput.parse(rawInput)
    const response = await runBillingOperation(ctx, UPDATE_SCHEDULE, { method: 'PUT', path: '/billing/items', body: scheduleBody(input) })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to update the item schedule'))
    const saved = await loadItem(ctx, UPDATE_SCHEDULE, input.id)
    return { ok: true, id: input.id, schedule: saved ? itemScheduleReadout(await viewContext(), saved) : null }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.set_item_status                                                  */
/* ------------------------------------------------------------------------ */

const statusFields = {
  status: z.enum(ITEM_STATUSES).describe('paused (no charge by default) | suspended (keeps charging by default) | grace (flag only).'),
  fromDate: isoDateInput.describe('YYYY-MM-DD first day of the status.'),
  toDate: isoDateInput.nullable().optional().describe('YYYY-MM-DD last day; omit / null = open-ended (resume later).'),
  chargeBehavior: z.enum(STATUS_CHARGE_BEHAVIORS).optional().describe('Override the default billing effect: charge | no_charge.'),
  reason: z.string().trim().max(500).optional().describe('Shown on a credit line when already-billed days are credited.'),
}

type StatusFields = { status: string; fromDate: string; toDate?: string | null; chargeBehavior?: string; reason?: string }

/** Card rows of a new status: translated status, dates, charging, reason. */
function statusCardRows(view: ViewContext, input: StatusFields): Record<string, unknown> {
  const { t, locale } = view
  return {
    status: statusLabel(t, input.status),
    dates: dayRangeLabel(t, input.fromDate, input.toDate ?? null, locale),
    charging: chargeBehaviorLabel(t, input.status, input.chargeBehavior ?? null),
    reason: input.reason?.trim() ? input.reason.trim() : t('billing.ai.card.no_reason', 'No reason given'),
  }
}

function statusFieldLabels(view: ViewContext): Record<string, string> {
  const { t } = view
  return {
    line: t('billing.ai.card.line', 'Line'),
    account: t('billing.ai.card.account', 'Account'),
    lines: t('billing.ai.card.lines', 'Lines'),
    status: t('billing.items.status.field.status', 'Status'),
    dates: t('billing.items.status.col.period', 'Period'),
    charging: t('billing.items.status.field.charge', 'Charging'),
    reason: t('billing.items.status.col.reason', 'Reason'),
    currentStatus: t('billing.ai.card.current_status', 'Current status'),
    lastDay: t('billing.ai.card.last_day', 'Last day of the status'),
    resumesOn: t('billing.items.status.field.resume_on', 'Resumes on'),
  }
}

export const setItemStatusInput = z
  .object({ billingItemId: z.string().uuid().describe('Billing item id.'), ...statusFields })
  .strict()
export type SetItemStatusInput = z.infer<typeof setItemStatusInput>

const SET_STATUS = { name: 'billing.set_item_status', requiredFeatures: [ITEM_MANAGE_FEATURE, ITEM_VIEW_FEATURE] }

export type SetItemStatusOutput = { id: string | null; billingItemId: string; line: string; statusLabel: string; summary: string }

export const setItemStatusTool = defineAiTool<SetItemStatusInput, SetItemStatusOutput>({
  name: SET_STATUS.name,
  displayName: 'Pause / suspend a billing line',
  description:
    'Put one recurring billing line in a dated status: paused, suspended or grace period. Paused days are not charged ' +
    '(prorated); already-billed paused days are credited on the next Bill Run. Refused for CPQ lines (status comes ' +
    'from the CPQ subscription), usage and one-time lines, and periods overlapping another status of the line. ' +
    'Requires the operator to approve the preview card. Returns { id, billingItemId, line, statusLabel, summary }.',
  inputSchema: setItemStatusInput,
  requiredFeatures: [...SET_STATUS.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = setItemStatusInput.parse(rawInput)
    const view = await viewContext()
    const item = await loadItem(ctx, SET_STATUS, input.billingItemId)
    const current = asRecordArray(item?.statusPeriods).map((p) => statusReadout(view, p).summary)
    return {
      recordId: 'new-status-period',
      entityType: billingEntityIds.itemStatusPeriod,
      recordVersion: null,
      // Context rows only in `after`: the card shows each once (a row equal on both sides is hidden).
      before: {},
      after: {
        line: lineName(view, item),
        account: accountName(view, item),
        currentStatus: current.length > 0 ? current : view.t('billing.common.active', 'Active'),
        ...statusCardRows(view, input),
      },
      display: { fieldLabels: statusFieldLabels(view) },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, SET_STATUS.name)
    const input = setItemStatusInput.parse(rawInput)
    const response = await runBillingOperation<{ id?: string | null }>(ctx, SET_STATUS, {
      method: 'POST',
      path: '/billing/items/status-periods',
      body: { ...input },
    })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to set the line status'))
    const view = await viewContext()
    const item = await loadItem(ctx, SET_STATUS, input.billingItemId)
    const readout = statusReadout(view, { ...input, id: response.data?.id ?? null })
    return {
      id: response.data?.id ?? null,
      billingItemId: input.billingItemId,
      line: lineName(view, item),
      statusLabel: readout.statusLabel,
      summary: readout.summary,
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.end_item_status (resume)                                         */
/* ------------------------------------------------------------------------ */

export const endItemStatusInput = z
  .object({
    id: z.string().uuid().describe('Status period id (from billing.list_item_status_periods or billing.get_item_schedule).'),
    toDate: isoDateInput.describe('YYYY-MM-DD last day of the status; the line runs again the next day.'),
  })
  .strict()
export type EndItemStatusInput = z.infer<typeof endItemStatusInput>

const END_STATUS = { name: 'billing.end_item_status', requiredFeatures: [ITEM_MANAGE_FEATURE, ITEM_VIEW_FEATURE] }

async function loadStatusPeriod(ctx: BillingToolContext, id: string): Promise<Record<string, unknown> | null> {
  const response = await runBillingOperation<{ items?: unknown }>(ctx, END_STATUS, {
    method: 'GET',
    path: '/billing/items/status-periods',
    query: { id, page: 1, pageSize: 1 },
  })
  return response.success ? (asRecordArray(response.data?.items)[0] ?? null) : null
}

export type EndItemStatusOutput = { ok: boolean; id: string; line: string; statusLabel: string; resumesOn: string; resumesOnLabel: string }

export const endItemStatusTool = defineAiTool<EndItemStatusInput, EndItemStatusOutput>({
  name: END_STATUS.name,
  displayName: 'Resume a billing line',
  description:
    'Resume a paused / suspended line: set the last day of its status period. Days the Bill Run left uncharged after ' +
    'that day are charged on the next run. Requires the operator to approve the preview card. Returns { ok, id, line, ' +
    'statusLabel, resumesOn, resumesOnLabel }.',
  inputSchema: endItemStatusInput,
  requiredFeatures: [...END_STATUS.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = endItemStatusInput.parse(rawInput)
    const view = await viewContext()
    const { t, locale } = view
    const row = await loadStatusPeriod(ctx, input.id)
    const toDate = typeof row?.to_date === 'string' ? row.to_date.slice(0, 10) : null
    return {
      recordId: input.id,
      entityType: billingEntityIds.itemStatusPeriod,
      recordVersion: typeof row?.updated_at === 'string' ? row.updated_at : null,
      before: { lastDay: toDate ? formatBillingDay(toDate, locale) : t('billing.items.status.open_ended', 'open-ended') },
      after: {
        line: typeof row?.billing_item_description === 'string' ? row.billing_item_description : t('billing.ai.unknown_line', 'Unknown line'),
        status: statusLabel(t, typeof row?.status === 'string' ? row.status : null),
        lastDay: formatBillingDay(input.toDate, locale),
        resumesOn: formatBillingDay(shiftIsoDay(input.toDate, 1), locale),
      },
      display: { fieldLabels: statusFieldLabels(view) },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, END_STATUS.name)
    const input = endItemStatusInput.parse(rawInput)
    const response = await runBillingOperation(ctx, END_STATUS, {
      method: 'PUT',
      path: '/billing/items/status-periods',
      body: { id: input.id, toDate: input.toDate },
    })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to resume the line'))
    const view = await viewContext()
    const row = await loadStatusPeriod(ctx, input.id)
    const resumesOn = shiftIsoDay(input.toDate, 1)
    return {
      ok: true,
      id: input.id,
      line: typeof row?.billing_item_description === 'string' ? row.billing_item_description : view.t('billing.ai.unknown_line', 'Unknown line'),
      statusLabel: statusLabel(view.t, typeof row?.status === 'string' ? row.status : null),
      resumesOn,
      resumesOnLabel: formatBillingDay(resumesOn, view.locale),
    }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.set_account_lines_status (bulk)                                  */
/* ------------------------------------------------------------------------ */

export const setAccountLinesStatusInput = z
  .object({ billAccountId: z.string().uuid().describe('Billing account whose lines get the status.'), ...statusFields })
  .strict()
export type SetAccountLinesStatusInput = z.infer<typeof setAccountLinesStatusInput>

const BULK_STATUS = {
  name: 'billing.set_account_lines_status',
  // item.view + account.view: the preview names the account and counts its lines.
  requiredFeatures: [ITEM_MANAGE_FEATURE, ITEM_VIEW_FEATURE, ACCOUNT_VIEW_FEATURE],
}

type BulkLine = { billingItemId: string; description: string }
export type BulkStatusOutput = {
  account: string
  statusLabel: string
  created: number
  createdLines: BulkLine[]
  skipped: Array<BulkLine & { reason: string; reasonLabel: string }>
  summary: string
}

async function loadAccountName(ctx: BillingToolContext, view: ViewContext, accountId: string): Promise<string> {
  const response = await runBillingOperation<{ items?: unknown }>(ctx, BULK_STATUS, {
    method: 'GET',
    path: '/billing/accounts',
    query: { id: accountId, page: 1, pageSize: 1 },
  })
  const row = response.success ? asRecordArray(response.data?.items)[0] : undefined
  return typeof row?.name === 'string' && row.name ? row.name : view.t('billing.ai.unknown_account', 'Unknown account')
}

export const setAccountLinesStatusTool = defineAiTool<SetAccountLinesStatusInput, BulkStatusOutput>({
  name: BULK_STATUS.name,
  displayName: 'Pause / suspend every line of an account',
  description:
    'Set the same dated status (paused / suspended / grace) on every active recurring line of a billing account, e.g. ' +
    'suspend a customer for non-payment. Usage lines (always billed from usage), CPQ lines (status comes from CPQ), ' +
    'lines with an overlapping status and lines ended before fromDate are skipped and reported; one-time charges are ' +
    'left out. Requires the operator to approve the preview card. Returns { account, statusLabel, created, ' +
    'createdLines[], skipped[] (billingItemId, description, reason, reasonLabel), summary }.',
  inputSchema: setAccountLinesStatusInput,
  requiredFeatures: [...BULK_STATUS.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = setAccountLinesStatusInput.parse(rawInput)
    const view = await viewContext()
    const account = await loadAccountName(ctx, view, input.billAccountId)
    const lines = await runBillingOperation<{ total?: unknown }>(ctx, BULK_STATUS, {
      method: 'GET',
      path: '/billing/items',
      query: { billAccountId: input.billAccountId, type: 'recurring', isActive: true, page: 1, pageSize: 1 },
    })
    const total = lines.success && typeof lines.data?.total === 'number' ? lines.data.total : null
    return {
      recordId: input.billAccountId,
      entityType: billingEntityIds.account,
      recordVersion: null,
      before: {},
      after: {
        account,
        lines:
          total === null
            ? view.t('billing.ai.card.lines_unknown', 'Every active recurring line; lines that cannot take the status are skipped')
            : view.t('billing.ai.card.lines_count', 'Active recurring lines: {count}; lines that cannot take the status are skipped', { count: total }),
        ...statusCardRows(view, input),
      },
      display: { fieldLabels: statusFieldLabels(view) },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, BULK_STATUS.name)
    const input = setAccountLinesStatusInput.parse(rawInput)
    const response = await runBillingOperation<{
      created?: Array<{ billingItemId?: string; description?: string }>
      skipped?: Array<{ billingItemId?: string; description?: string; reason?: string }>
    }>(ctx, BULK_STATUS, { method: 'POST', path: '/billing/items/status-periods/bulk', body: { ...input } })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to set the status on the account lines'))
    const view = await viewContext()
    const unknown = view.t('billing.ai.unknown_line', 'Unknown line')
    const line = (entry: { billingItemId?: string; description?: string }): BulkLine => ({
      billingItemId: entry.billingItemId ?? '',
      description: entry.description?.trim() ? entry.description : unknown,
    })
    const createdLines = (response.data?.created ?? []).map(line)
    const skipped = (response.data?.skipped ?? []).map((entry) => ({
      ...line(entry),
      reason: entry.reason ?? 'other',
      reasonLabel: bulkSkipReasonLabel(view.t, entry.reason ?? 'other'),
    }))
    const status = statusLabel(view.t, input.status)
    return {
      account: await loadAccountName(ctx, view, input.billAccountId),
      statusLabel: status,
      created: createdLines.length,
      createdLines,
      skipped,
      summary: view.t('billing.ai.bulk.summary', 'Lines set to {status}: {created}; skipped: {skipped}', {
        status,
        created: createdLines.length,
        skipped: skipped.length,
      }),
    }
  },
})

export const itemScheduleAiTools: BillingAiToolDefinition[] = [
  asBillingTool(listItemStatusPeriodsTool),
  asBillingTool(getItemScheduleTool),
  asBillingTool(updateItemScheduleTool),
  asBillingTool(setItemStatusTool),
  asBillingTool(endItemStatusTool),
  asBillingTool(setAccountLinesStatusTool),
]

export default itemScheduleAiTools
