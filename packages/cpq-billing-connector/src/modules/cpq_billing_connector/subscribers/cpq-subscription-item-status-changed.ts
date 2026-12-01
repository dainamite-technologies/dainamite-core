import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { BillingApiClient, type Scope } from '../lib/billingApiClient'
import {
  planCancelledPeriods,
  planStatusWrites,
  type CancelledPeriod,
  type ChargeBehavior,
  type CpqItemStatus,
  type ExistingStatusPeriod,
  type StatusTargetItem,
} from '../lib/itemStatus'
import { resolveBillingItemKeys } from '../lib/subscriptionItemTargets'
import { billingSyncProblemDeps, reportBillingSyncProblems, type StatusNotAppliedProblem } from '../lib/billingSyncProblems'

/**
 * Subscriber: `cpq.subscription_item.status_changed` → billing line status
 * periods (spec `2026-11-26-billing-line-period-and-status.md` §4.3, D6,
 * contract C3).
 *
 * CPQ pauses, suspends, puts in grace or resumes a whole subscription or one
 * item (`cpqInventoryService.applyStatusAction`, emitted after commit). For
 * every Billing Item of the affected items (and of their devices) the
 * connector:
 *   - paused / suspended / grace → creates a status period from `fromDate`
 *     (to `toDate`, or open) with the charge behaviour and reason;
 *   - active (resume) → sets `toDate = fromDate − 1` on the open period.
 * The rules, including replay idempotency, live in `lib/itemStatus.ts`.
 *
 * Review #2: `cancelledScheduled` lists scheduled stops CPQ cancelled (a
 * resume dated on or before a future pause): their periods are removed first,
 * so a resume before a future pause no longer leaves billing paused. A change
 * billing cannot record (another status already starts in that range) is
 * logged with names and notified to the users who manage CPQ subscriptions.
 * The writes go through `billing.items.status_periods.*` with a system
 * context (`auth: null`): the only path billing accepts for CPQ lines.
 *
 * The Bill Run does the money: no-charge days not yet billed are skipped,
 * days already billed are credited on the next run (and re-charged when a
 * resume shortens a pause).
 */

export const metadata = {
  event: 'cpq.subscription_item.status_changed',
  persistent: true,
  id: 'cpq-billing-connector:subscription-item-status-changed',
}

export type StatusChangedPayload = {
  tenantId: string
  organizationId: string
  subscriptionId: string
  subscriptionItemIds: string[]
  status: CpqItemStatus
  /** YYYY-MM-DD; for a resume the first day running again. */
  fromDate: string
  toDate?: string | null
  chargeBehavior?: ChargeBehavior
  reason?: string | null
  /** Scheduled stops this action cancelled, per CPQ item. */
  cancelledScheduled?: Array<CancelledPeriod & { subscriptionItemId: string }>
}

const STATUSES: ReadonlySet<string> = new Set(['paused', 'suspended', 'grace', 'active'])
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

export type StatusBillingPort = Pick<
  BillingApiClient,
  'findItemsBySubscriptionItem' | 'findStatusPeriods' | 'createStatusPeriod' | 'updateStatusPeriod' | 'deleteStatusPeriod'
>

function isOverlap(err: unknown): boolean {
  const body = (err as { body?: { code?: unknown } } | null)?.body
  return body?.code === 'billing.item.status_period_overlap'
}

async function writeAll(billing: StatusBillingPort, scope: Scope, writes: ReturnType<typeof planCancelledPeriods>): Promise<void> {
  for (const write of writes) {
    if (write.kind === 'delete') await billing.deleteStatusPeriod(scope, write.id)
  }
}

/** Removes the billing periods of the scheduled stops CPQ cancelled. Exported for tests. */
export async function applyCancelledScheduled(
  billing: StatusBillingPort,
  scope: Scope,
  cancelled: NonNullable<StatusChangedPayload['cancelledScheduled']>,
  keysFor: (subscriptionItemId: string) => Promise<string[]>,
): Promise<void> {
  const byItem = new Map<string, CancelledPeriod[]>()
  for (const entry of cancelled) {
    if (!entry?.subscriptionItemId || !ISO_DAY.test(entry.fromDate ?? '') || !STATUSES.has(entry.status)) continue
    byItem.set(entry.subscriptionItemId, [...(byItem.get(entry.subscriptionItemId) ?? []), { status: entry.status, fromDate: entry.fromDate }])
  }
  for (const [subscriptionItemId, periods] of byItem) {
    const items: StatusTargetItem[] = []
    for (const key of await keysFor(subscriptionItemId)) items.push(...((await billing.findItemsBySubscriptionItem(scope, key)) as StatusTargetItem[]))
    if (items.length === 0) continue
    const existing = (await billing.findStatusPeriods(scope, items.map((item) => item.id))) as ExistingStatusPeriod[]
    await writeAll(billing, scope, planCancelledPeriods(items, existing, periods))
  }
}

/**
 * Applies the status change to the Billing Items keyed by `keys`. Exported for
 * tests. Returns the conflicts (changes billing could not record) for the
 * caller to report.
 */
export async function applyStatusChange(
  billing: StatusBillingPort,
  scope: Scope,
  payload: StatusChangedPayload,
  keys: string[],
): Promise<StatusNotAppliedProblem | null> {
  const byId = new Map<string, StatusTargetItem>()
  for (const key of keys) {
    for (const item of (await billing.findItemsBySubscriptionItem(scope, key)) as StatusTargetItem[]) byId.set(item.id, item)
  }
  const items = [...byId.values()]
  if (items.length === 0) return null
  const periods = (await billing.findStatusPeriods(scope, items.map((item) => item.id))) as ExistingStatusPeriod[]
  const plan = planStatusWrites(items, periods, payload)

  const conflictItemIds = new Set<string>()
  for (const conflict of plan.conflicts) {
    console.error('[cpq-billing-connector] status period not created: another status already starts in that range', {
      event: metadata.event,
      subscriptionId: payload.subscriptionId,
      requestedStatus: payload.status,
      requestedFromDate: payload.fromDate,
      ...conflict,
    })
    if (conflict.subscriptionItemId && payload.subscriptionItemIds.includes(conflict.subscriptionItemId)) conflictItemIds.add(conflict.subscriptionItemId)
  }

  for (const write of plan.writes) {
    if (write.kind === 'update') await billing.updateStatusPeriod(scope, { id: write.id, toDate: write.toDate })
    else if (write.kind === 'delete') await billing.deleteStatusPeriod(scope, write.id)
    else {
      const { kind: _kind, ...input } = write
      try {
        await billing.createStatusPeriod(scope, input)
      } catch (err) {
        // A concurrent delivery got there first: billing's overlap check is
        // the backstop of the replay rule, not a failure of the event.
        if (!isOverlap(err)) throw err
        console.warn('[cpq-billing-connector] status period already present (overlap), skipped', {
          billingItemId: write.billingItemId,
          status: write.status,
          fromDate: write.fromDate,
        })
      }
    }
  }
  if (plan.conflicts.length === 0 || payload.status === 'active') return null
  return {
    kind: 'status_not_applied',
    subscriptionId: payload.subscriptionId,
    // A device's billing item carries the asset id: name the event's items then.
    subscriptionItemIds: conflictItemIds.size > 0 ? [...conflictItemIds] : payload.subscriptionItemIds,
    requestedStatus: payload.status,
    fromDate: payload.fromDate,
  }
}

export default async function handle(payload: StatusChangedPayload): Promise<void> {
  if (!payload?.tenantId || !payload.organizationId || !payload.subscriptionId) return
  if (!STATUSES.has(payload.status) || !ISO_DAY.test(payload.fromDate ?? '')) return
  const itemIds = Array.isArray(payload.subscriptionItemIds) ? payload.subscriptionItemIds.filter(Boolean) : []
  if (itemIds.length === 0) return

  const container = await createRequestContainer()
  const billingApi = new BillingApiClient(container)
  const scope: Scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  if (Array.isArray(payload.cancelledScheduled) && payload.cancelledScheduled.length > 0) {
    await applyCancelledScheduled(billingApi, scope, payload.cancelledScheduled, (itemId) =>
      resolveBillingItemKeys(container, scope, payload.subscriptionId, [itemId]))
  }
  const keys = await resolveBillingItemKeys(container, scope, payload.subscriptionId, itemIds)
  const problem = await applyStatusChange(billingApi, scope, payload, keys)
  if (problem) await reportBillingSyncProblems([problem], scope, metadata.event, await billingSyncProblemDeps(container, scope))
}
