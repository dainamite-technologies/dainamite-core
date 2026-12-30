/**
 * CPQ customer inventory tools: subscriptions, assets, a customer's whole
 * installed base, the renewal triage list and the ARC change log.
 *
 * API-backed (see `_shared.ts`). Inventory rows are written by order
 * activation, never by these tools. The one write is
 * `cpq.change_subscription_status` (D6: pause / suspend / grace / resume /
 * terminate), which goes through the approval card.
 */
import { z } from 'zod'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import {
  INVENTORY_BILLING_CYCLES,
  INVENTORY_SUBSCRIPTION_STATUSES,
  STATUS_CHARGE_BEHAVIORS,
  SUBSCRIPTION_STATUS_ACTIONS,
  SUBSCRIPTION_STATUS_ACTION_FROM,
  SUBSCRIPTION_STATUS_ACTION_TARGET,
  defaultChargeBehavior,
} from '../services/types'
import { inventoryStatusText, statusActionLabel } from '../lib/statusActionText'
import { STATUS_REASON_CODE_PATTERN } from '../lib/statusSchedule'
import { toolText, type ToolText } from './_i18n'
import {
  compactQuery,
  defineCpqApiTool,
  runAsTool,
  pageField,
  pageSizeField,
  responseRecord,
  seg,
  sortDirField,
  toPagedOutput,
  type CpqAiToolDefinition,
  type CpqPagedApiResponse,
} from './_shared'

const subscriptionStatus = z.enum(INVENTORY_SUBSCRIPTION_STATUSES)
const billingCycle = z.enum(INVENTORY_BILLING_CYCLES)

/* -------------------------------------------------------------------------- */
/*  cpq.list_subscriptions  ->  GET /api/cpq/inventory/subscriptions           */
/* -------------------------------------------------------------------------- */

export const listSubscriptionsInput = z.object({
  customerId: z.string().uuid().optional().describe('Customer entity id (UUID) from the customers module.'),
  statuses: z.array(subscriptionStatus).max(INVENTORY_SUBSCRIPTION_STATUSES.length).optional().describe('Only subscriptions in one of these statuses.'),
  billingCycle: billingCycle.optional().describe('Billing cycle filter.'),
  sourceOrderId: z.string().uuid().optional().describe('Only subscriptions created by this CPQ order.'),
  expiringWithinDays: z.number().int().min(1).max(365).optional().describe('Only subscriptions whose current term ends within this many days.'),
  search: z.string().trim().optional().describe('Matches any column of the list: code, name, customer name, status and billing cycle words, dates, amounts.'),
  sortField: z.enum(['createdAt', 'updatedAt', 'code', 'name', 'status', 'startDate', 'currentTermEnd']).optional().describe('Sort column (default createdAt).'),
  sortDir: sortDirField,
  page: pageField,
  pageSize: pageSizeField,
})
type ListSubscriptionsInput = z.infer<typeof listSubscriptionsInput>

const listSubscriptionsTool = defineCpqApiTool<ListSubscriptionsInput, CpqPagedApiResponse, ReturnType<typeof toPagedOutput>>({
  name: 'cpq.list_subscriptions',
  displayName: 'List customer subscriptions',
  description:
    'List customer subscriptions (the commercial wrapper created when a CPQ order is activated: contract term, billing cycle, status). Each row names its customer (customerName, customerKind). Returns { items, total, page, pageSize, totalPages }.',
  inputSchema: listSubscriptionsInput,
  requiredFeatures: ['cpq.inventory.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: '/cpq/inventory/subscriptions',
    query: compactQuery({
      customerId: input.customerId,
      status: input.statuses && input.statuses.length > 0 ? input.statuses.join(',') : undefined,
      billingCycle: input.billingCycle,
      sourceOrderId: input.sourceOrderId,
      expiringWithinDays: input.expiringWithinDays,
      search: input.search,
      sortField: input.sortField,
      sortDir: input.sortDir,
      page: input.page,
      pageSize: input.pageSize,
    }),
  }),
  mapResponse: (response, input) => toPagedOutput(response.data, input),
})

/* -------------------------------------------------------------------------- */
/*  cpq.get_subscription  ->  GET /api/cpq/inventory/subscriptions?id=         */
/* -------------------------------------------------------------------------- */

export const getSubscriptionInput = z.object({
  subscriptionId: z.string().uuid().describe('Subscription id (UUID).'),
})
type GetSubscriptionInput = z.infer<typeof getSubscriptionInput>

const getSubscriptionTool = defineCpqApiTool<GetSubscriptionInput, Record<string, unknown>, { subscription: Record<string, unknown> }>({
  name: 'cpq.get_subscription',
  displayName: 'Get customer subscription',
  description:
    'Fetch one subscription with its items (the services the customer pays for, with MRC / NRC) and linked assets. Returns { subscription }.',
  inputSchema: getSubscriptionInput,
  requiredFeatures: ['cpq.inventory.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: '/cpq/inventory/subscriptions',
    query: { id: input.subscriptionId },
  }),
  mapResponse: (response) => ({ subscription: responseRecord(response) }),
})

/* -------------------------------------------------------------------------- */
/*  cpq.list_assets  ->  GET /api/cpq/inventory/assets                         */
/* -------------------------------------------------------------------------- */

export const listAssetsInput = z.object({
  customerId: z.string().uuid().optional().describe('Customer entity id (UUID).'),
  subscriptionId: z.string().uuid().optional().describe('Only assets attached to this subscription.'),
  subscriptionItemId: z.string().uuid().optional().describe('Only assets attached to this subscription item.'),
  assetType: z.enum(['one_time', 'license', 'physical', 'logical']).optional().describe('Asset type filter.'),
  status: z.string().trim().optional().describe('Asset status filter, for example "active".'),
  search: z.string().trim().optional().describe('Matches any column of the list: code, name, type and status words, created day, price; or the exact value (case-insensitive) of a searchable device detail such as a serial number.'),
  attributeKey: z.string().trim().min(1).optional().describe('Code of a searchable device detail (fulfillment-time attribute), for example "serial". With attributeValue, only that attribute is matched.'),
  attributeValue: z.string().trim().min(1).optional().describe('Exact value (case-insensitive) of a searchable device detail, for example a serial number. Finds the device and, through its subscriptionId, its subscription.'),
  page: pageField,
  pageSize: pageSizeField,
})
type ListAssetsInput = z.infer<typeof listAssetsInput>

const listAssetsTool = defineCpqApiTool<ListAssetsInput, CpqPagedApiResponse, ReturnType<typeof toPagedOutput>>({
  name: 'cpq.list_assets',
  displayName: 'List customer assets',
  description:
    'List customer assets (hardware units, licenses, logical allocations, one-time items) from the installed base. Find a device by its serial with attributeValue (and attributeKey). Returns { items, total, page, pageSize, totalPages }.',
  inputSchema: listAssetsInput,
  requiredFeatures: ['cpq.inventory.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: '/cpq/inventory/assets',
    query: compactQuery({
      customerId: input.customerId,
      subscriptionId: input.subscriptionId,
      subscriptionItemId: input.subscriptionItemId,
      assetType: input.assetType,
      status: input.status,
      search: input.search,
      attributeKey: input.attributeKey,
      attributeValue: input.attributeValue,
      page: input.page,
      pageSize: input.pageSize,
    }),
  }),
  mapResponse: (response, input) => toPagedOutput(response.data, input),
})

/* -------------------------------------------------------------------------- */
/*  cpq.get_asset  ->  GET /api/cpq/inventory/assets?id=                       */
/* -------------------------------------------------------------------------- */

export const getAssetInput = z.object({
  assetId: z.string().uuid().describe('Asset id (UUID).'),
})
type GetAssetInput = z.infer<typeof getAssetInput>

const getAssetTool = defineCpqApiTool<GetAssetInput, Record<string, unknown>, { asset: Record<string, unknown> }>({
  name: 'cpq.get_asset',
  displayName: 'Get customer asset',
  description: 'Fetch one customer asset with its status, type, subscription linkage and customer (`customerName`: the display name of a person or a company). Returns { asset }.',
  inputSchema: getAssetInput,
  requiredFeatures: ['cpq.inventory.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: '/cpq/inventory/assets',
    query: { id: input.assetId },
  }),
  mapResponse: (response) => ({ asset: responseRecord(response) }),
})

/* -------------------------------------------------------------------------- */
/*  cpq.get_customer_inventory  ->  GET /api/cpq/inventory/customer/:id        */
/* -------------------------------------------------------------------------- */

export const getCustomerInventoryInput = z.object({
  customerId: z.string().uuid().describe('Customer entity id (UUID) from the customers module.'),
  status: z.string().trim().optional().describe('Optional status filter applied to subscriptions and assets.'),
  includeTerminated: z.boolean().optional().describe('When true, also include terminated subscriptions (default false).'),
})
type GetCustomerInventoryInput = z.infer<typeof getCustomerInventoryInput>

const getCustomerInventoryTool = defineCpqApiTool<GetCustomerInventoryInput, Record<string, unknown>, { customerId: string; inventory: Record<string, unknown> }>({
  name: 'cpq.get_customer_inventory',
  displayName: 'Get customer installed base',
  description:
    'Fetch the whole installed base of one customer in a single call: subscriptions with their items plus stand-alone assets. Returns { customerId, inventory }.',
  inputSchema: getCustomerInventoryInput,
  requiredFeatures: ['cpq.inventory.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: `/cpq/inventory/customer/${seg(input.customerId)}`,
    query: compactQuery({
      status: input.status,
      includeTerminated: input.includeTerminated,
    }),
  }),
  mapResponse: (response, input) => ({ customerId: input.customerId, inventory: responseRecord(response) }),
})

/* -------------------------------------------------------------------------- */
/*  cpq.list_expiring_subscriptions  ->  GET /api/cpq/inventory/subscriptions/expiring */
/* -------------------------------------------------------------------------- */

export const listExpiringSubscriptionsInput = z.object({
  withinDays: z.number().int().min(1).max(365).optional().describe('Look-ahead window in days (default 30).'),
  customerId: z.string().uuid().optional().describe('Only this customer.'),
  billingCycle: billingCycle.optional().describe('Billing cycle filter.'),
  status: subscriptionStatus.optional().describe('Subscription status (default: active and grace).'),
  page: pageField,
  pageSize: pageSizeField,
})
type ListExpiringSubscriptionsInput = z.infer<typeof listExpiringSubscriptionsInput>

const listExpiringSubscriptionsTool = defineCpqApiTool<
  ListExpiringSubscriptionsInput,
  CpqPagedApiResponse,
  ReturnType<typeof toPagedOutput>
>({
  name: 'cpq.list_expiring_subscriptions',
  displayName: 'List expiring subscriptions',
  description:
    'Renewal triage: list subscriptions whose current term ends within the next N days (default 30; active and in grace unless a status is given). Each row names its customer (customerName, customerKind). Returns { items, total, page, pageSize, totalPages }.',
  inputSchema: listExpiringSubscriptionsInput,
  requiredFeatures: ['cpq.inventory.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: '/cpq/inventory/subscriptions/expiring',
    query: compactQuery({
      withinDays: input.withinDays,
      customerId: input.customerId,
      billingCycle: input.billingCycle,
      status: input.status,
      page: input.page,
      pageSize: input.pageSize,
    }),
  }),
  mapResponse: (response, input) => toPagedOutput(response.data, input),
})

/* -------------------------------------------------------------------------- */
/*  cpq.get_subscription_change_log  ->  GET /api/cpq/inventory/subscriptions/:id/change-log */
/* -------------------------------------------------------------------------- */

export const getSubscriptionChangeLogInput = z.object({
  subscriptionId: z.string().uuid().describe('Subscription id (UUID).'),
  page: pageField,
  pageSize: pageSizeField,
})
type GetSubscriptionChangeLogInput = z.infer<typeof getSubscriptionChangeLogInput>

const getSubscriptionChangeLogTool = defineCpqApiTool<
  GetSubscriptionChangeLogInput,
  CpqPagedApiResponse,
  ReturnType<typeof toPagedOutput>
>({
  name: 'cpq.get_subscription_change_log',
  displayName: 'Get subscription change log',
  description:
    'List the amend / renew / cancel history of one subscription (which quote and order changed it, and how). Each entry has effectiveAt (when the change takes effect; an amendment can take effect on a later day), performedAt and the performer (performedByName, performedByEmail; null for system jobs). Device-detail entries carry valueLabel / previousValueLabel (the option label of a select value); show the label, not the raw value. A move_asset line change is a device kept on a plan change (moved under the new plan item). Returns { items, total, page, pageSize, totalPages }.',
  inputSchema: getSubscriptionChangeLogInput,
  requiredFeatures: ['cpq.arc.changelog.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: `/cpq/inventory/subscriptions/${seg(input.subscriptionId)}/change-log`,
    query: compactQuery({ page: input.page, pageSize: input.pageSize }),
  }),
  mapResponse: (response, input) => toPagedOutput(response.data, input),
})

/* -------------------------------------------------------------------------- */
/*  cpq.change_subscription_status -> POST /api/cpq/inventory/subscriptions/actions */
/* -------------------------------------------------------------------------- */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const changeSubscriptionStatusInput = z
  .object({
    subscriptionId: z.string().uuid().describe('Subscription id (UUID).'),
    subscriptionItemId: z.string().uuid().optional()
      .describe('One subscription item (UUID, from cpq.get_subscription items[].id). Omit to act on the whole subscription.'),
    action: z.enum(SUBSCRIPTION_STATUS_ACTIONS)
      .describe('pause (customer asked to stop), suspend (provider cut the service), grace (payment overdue, service on), resume (run again), terminate (end it).'),
    fromDate: isoDate.optional().describe('Effective date YYYY-MM-DD (default today). Resume: first day running again. Terminate: end date.'),
    toDate: isoDate.optional().describe('pause / suspend / grace only: inclusive last day YYYY-MM-DD. Omit for an open-ended stop.'),
    chargeBehavior: z.enum(STATUS_CHARGE_BEHAVIORS).optional()
      .describe('pause / suspend / grace only: charge or no_charge in billing. Default: pause → no_charge, suspend / grace → charge.'),
    reason: z.string().trim().max(500).optional().describe('Why the status changes (shown on the change log and billing credits).'),
    reasonCode: z.string().trim().regex(STATUS_REASON_CODE_PATTERN).optional()
      .describe('Structured reason beside `reason`, for integrations, e.g. "prepaid.insufficient_funds" (letters, digits, _ . : -; at most 64). Only when the operator or a process names one.'),
    keepLaterStops: z.boolean().optional()
      .describe('resume only: true ends only the stop in force on fromDate and keeps the stops scheduled after it. Omit (default) to cancel every scheduled stop dated on or after fromDate.'),
  })
  .strict()
type ChangeSubscriptionStatusInput = z.infer<typeof changeSubscriptionStatusInput>

type SnapshotItem = {
  id?: string
  name?: string
  status?: string
  statusFromDate?: string | null
  scheduledStatuses?: Array<{ action?: string; fromDate?: string }> | null
  children?: SnapshotItem[]
}

type SubscriptionSnapshot = {
  id?: string
  code?: string
  name?: string
  status?: string
  customerName?: string | null
  statusFromDate?: string | null
  scheduledStatuses?: Array<{ action?: string; fromDate?: string }> | null
  items?: SnapshotItem[]
}

function flattenItems(items: SnapshotItem[] | undefined, out: SnapshotItem[] = []): SnapshotItem[] {
  for (const item of items ?? []) {
    out.push(item)
    flattenItems(item.children, out)
  }
  return out
}

function findItem(items: SnapshotItem[] | undefined, id: string): SnapshotItem | null {
  return flattenItems(items).find((item) => item.id === id) ?? null
}

async function readSubscription(tool: CpqAiToolDefinition, ctx: McpToolContext, id: string): Promise<SubscriptionSnapshot | null> {
  try {
    const response = await runAsTool<SubscriptionSnapshot>(tool, ctx, { method: 'GET', path: '/cpq/inventory/subscriptions', query: { id } })
    return response.success && response.data && typeof response.data.id === 'string' ? response.data : null
  } catch {
    return null
  }
}

const STOP = new Set(['paused', 'suspended', 'grace'])
const TERMINAL = new Set(['terminated', 'expired', 'superseded'])

/**
 * The items a whole-subscription action would touch (the service decides on
 * save; this is the operator's preview): resume = stopped items or with a stop
 * scheduled; other actions = live items whose status allows it.
 */
export function previewAffectedItems(sub: SubscriptionSnapshot, action: ChangeSubscriptionStatusInput['action']): SnapshotItem[] {
  const live = flattenItems(sub.items).filter((item) => !TERMINAL.has(String(item.status)))
  if (action === 'resume') return live.filter((item) => STOP.has(String(item.status)) || (item.scheduledStatuses ?? []).some((entry) => entry.action !== 'terminate'))
  const from: readonly string[] = SUBSCRIPTION_STATUS_ACTION_FROM[action]
  return live.filter((item) => from.includes(String(item.status)))
}

const MAX_LISTED_NAMES = 20

function nameList(text: ToolText, names: string[]): string {
  if (names.length <= MAX_LISTED_NAMES) return names.join(', ')
  const { t } = text
  return t('cpq.ai.statusTool.namesAndMore', '{names} and {count} more', { names: names.slice(0, MAX_LISTED_NAMES).join(', '), count: names.length - MAX_LISTED_NAMES })
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * Review #4: the approval card in the operator's language, with names only:
 * customer, subscription, the affected items (named and counted), the status
 * before and after, the concrete date (today when omitted), the charge
 * behaviour the server will apply (pause defaults to no charge) and whether
 * the change is scheduled.
 */
export async function buildStatusChangePreview(input: ChangeSubscriptionStatusInput, sub: SubscriptionSnapshot, text: ToolText) {
  const { t, day } = text
  const itemFallback = t('cpq.inventory.subscriptions.detail.changeLog.item', 'Item')
  const item = input.subscriptionItemId ? findItem(sub.items, input.subscriptionItemId) : null
  const affected = input.subscriptionItemId ? (item ? [item] : []) : previewAffectedItems(sub, input.action)
  const names = affected.map((entry) => entry.name ?? itemFallback)
  const target = SUBSCRIPTION_STATUS_ACTION_TARGET[input.action]
  const today = todayIso()
  const fromDate = input.fromDate ?? today
  const scheduled = fromDate > today
  const isStop = input.action === 'pause' || input.action === 'suspend' || input.action === 'grace'
  const chargeBehavior = isStop ? input.chargeBehavior ?? defaultChargeBehavior(target as 'paused' | 'suspended' | 'grace') : null
  const currentStatus = (item ? item.status : sub.status) ?? ''
  const after = inventoryStatusText(t, target)
  const keepsLaterStops = input.action === 'resume' && input.keepLaterStops === true
  const empty = t('cpq.ai.statusTool.none', 'None')
  const common = {
    customer: sub.customerName ?? t('cpq.ai.statusTool.unknownCustomer', 'Not available'),
    subscription: sub.name ?? t('cpq.inventory.subscriptions.detail.entityType', 'Subscription'),
  }
  const itemsLine = names.length > 0
    ? t('cpq.ai.statusTool.itemsCount', '{count}: {names}', { count: names.length, names: nameList(text, names) })
    : empty
  return {
    target: item?.name ?? sub.name ?? itemFallback,
    names,
    before: {
      ...common,
      items: itemsLine,
      status: currentStatus ? inventoryStatusText(t, currentStatus) : empty,
      fromDate: empty,
      toDate: empty,
      chargeBehavior: empty,
      reason: empty,
    },
    after: {
      ...common,
      items: itemsLine,
      status: keepsLaterStops
        ? t('cpq.ai.statusTool.keepLaterStops', '{status}; the stops scheduled after {date} stay', { status: after, date: day(fromDate) })
        : scheduled
          ? t('cpq.ai.statusTool.scheduledStatus', '{status} from {date} (scheduled; the status stays until then)', { status: after, date: day(fromDate) })
          : after,
      fromDate: day(fromDate),
      toDate: isStop && input.toDate ? day(input.toDate) : isStop ? t('cpq.ai.statusTool.openEnded', 'Open-ended') : empty,
      chargeBehavior: chargeBehavior === 'no_charge'
        ? t('cpq.inventory.statusActions.charge.noCharge', 'No charge for these days')
        : chargeBehavior === 'charge' ? t('cpq.inventory.statusActions.charge.charge', 'Keep charging') : empty,
      reason: input.reason && input.reasonCode
        ? `${input.reason} (${input.reasonCode})`
        : input.reason ?? input.reasonCode ?? empty,
    },
    fieldLabels: {
      customer: t('cpq.ai.statusTool.fields.customer', 'Customer'),
      subscription: t('cpq.inventory.subscriptions.detail.entityType', 'Subscription'),
      items: t('cpq.ai.statusTool.fields.items', 'Items affected'),
      status: t('cpq.inventory.subscriptions.detail.fields.status', 'Status'),
      fromDate: input.action === 'resume'
        ? t('cpq.inventory.statusActions.fields.resumeDate', 'Running again from')
        : input.action === 'terminate'
          ? t('cpq.inventory.statusActions.fields.effectiveDate', 'Effective date')
          : t('cpq.inventory.statusActions.fields.fromDate', 'From'),
      toDate: t('cpq.inventory.statusActions.fields.toDate', 'To (optional)'),
      chargeBehavior: t('cpq.inventory.statusActions.fields.chargeBehavior', 'Billing'),
      reason: t('cpq.inventory.statusActions.fields.reason', 'Reason'),
    },
  }
}

/** Review #4: the tool result with names and labels (no raw route response, no codes). */
export function mapStatusChangeResult(
  response: { subscription?: { id?: string; name?: string; status?: string }; subscriptionItemIds?: string[]; effect?: string },
  input: ChangeSubscriptionStatusInput,
  before: SubscriptionSnapshot | null,
  after: SubscriptionSnapshot | null,
  text: ToolText,
) {
  const { t, day } = text
  const itemFallback = t('cpq.inventory.subscriptions.detail.changeLog.item', 'Item')
  const fromDate = input.fromDate ?? todayIso()
  const effect = response.effect === 'scheduled'
    ? t('cpq.ai.statusTool.effect.scheduled', 'Scheduled from {date}; the status changes on that day', { date: day(fromDate) })
    : response.effect === 'dates_only'
      ? t('cpq.ai.statusTool.effect.datesOnly', 'Dates updated: the stop ends or the scheduled stop is cancelled')
      : t('cpq.ai.statusTool.effect.now', 'Changed now')
  const items = (response.subscriptionItemIds ?? []).map((id) => {
    const was = before ? findItem(before.items, id) : null
    const now = after ? findItem(after.items, id) : null
    return {
      id,
      name: now?.name ?? was?.name ?? itemFallback,
      fromStatus: was?.status ? inventoryStatusText(t, was.status) : null,
      toStatus: now?.status ? inventoryStatusText(t, now.status) : null,
    }
  })
  return {
    subscription: {
      id: response.subscription?.id ?? input.subscriptionId,
      name: after?.name ?? response.subscription?.name ?? before?.name ?? t('cpq.inventory.subscriptions.detail.entityType', 'Subscription'),
      status: inventoryStatusText(t, after?.status ?? response.subscription?.status ?? ''),
    },
    customer: after?.customerName ?? before?.customerName ?? null,
    action: statusActionLabel(t, input.action),
    effect,
    fromDate: day(fromDate),
    items,
  }
}

/** The subscription read before the write, per tool input (same object reaches `toOperation` and `mapResponse`). */
const beforeWrite = new WeakMap<object, SubscriptionSnapshot | null>()

let changeSubscriptionStatusTool: CpqAiToolDefinition
changeSubscriptionStatusTool = defineCpqApiTool<ChangeSubscriptionStatusInput, Record<string, unknown>, Record<string, unknown>>({
  name: 'cpq.change_subscription_status',
  displayName: 'Change subscription status',
  description:
    'Pause, suspend, put in grace, resume or terminate a whole subscription or one of its items, with dates, the billing charge behaviour, a reason and an optional structured reasonCode. A fromDate after today schedules the change (the status changes on that day); a resume dated on or before a scheduled stop cancels it, unless keepLaterStops is true (then only the stop in force ends and the stops scheduled after the resume date stay). Billing follows through the emitted event (no charge while paused by default; a terminate ends the billing items). Goes through the operator approval card before anything is saved. Returns { subscription: { id, name, status }, customer, action, effect, fromDate, items: [{ id, name, fromStatus, toStatus }] } with labels in the operator\'s language.',
  inputSchema: changeSubscriptionStatusInput,
  requiredFeatures: ['cpq.inventory.manage', 'cpq.inventory.view'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx) => {
    const input = changeSubscriptionStatusInput.parse(rawInput)
    const sub = await readSubscription(changeSubscriptionStatusTool, ctx, input.subscriptionId)
    if (!sub) return null
    const preview = await buildStatusChangePreview(input, sub, await toolText())
    return {
      recordId: input.subscriptionId,
      entityType: 'cpq:cpq_inventory_subscription',
      recordVersion: null,
      before: preview.before,
      after: preview.after,
      display: { fieldLabels: preview.fieldLabels },
    }
  },
  toOperation: async (input, ctx) => {
    beforeWrite.set(input as object, await readSubscription(changeSubscriptionStatusTool, ctx, input.subscriptionId))
    return {
      method: 'POST',
      path: '/cpq/inventory/subscriptions/actions',
      body: {
        subscriptionId: input.subscriptionId,
        action: input.action,
        ...(input.subscriptionItemId ? { subscriptionItemId: input.subscriptionItemId } : {}),
        ...(input.fromDate ? { fromDate: input.fromDate } : {}),
        ...(input.toDate ? { toDate: input.toDate } : {}),
        ...(input.chargeBehavior ? { chargeBehavior: input.chargeBehavior } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
        ...(input.action === 'resume' && input.keepLaterStops ? { keepLaterStops: true } : {}),
      },
    }
  },
  mapResponse: async (response, input, ctx) => {
    const before = beforeWrite.get(input as object) ?? null
    beforeWrite.delete(input as object)
    const after = await readSubscription(changeSubscriptionStatusTool, ctx, input.subscriptionId)
    return mapStatusChangeResult(responseRecord(response) as never, input, before, after, await toolText())
  },
})

export const inventoryAiTools: CpqAiToolDefinition[] = [
  listSubscriptionsTool,
  getSubscriptionTool,
  listAssetsTool,
  getAssetTool,
  getCustomerInventoryTool,
  listExpiringSubscriptionsTool,
  getSubscriptionChangeLogTool,
  changeSubscriptionStatusTool,
]

/** D6: the inventory write tools (approval card; on the quoting assistant). */
export const CPQ_INVENTORY_WRITE_TOOL_NAMES: readonly string[] = ['cpq.change_subscription_status']

export default inventoryAiTools
