import type { AwilixContainer } from 'awilix'
import { BillingApiClient, type Scope } from '../lib/billingApiClient'
import { buildArcEndDateUpdates, type ArcEndDateItem } from '../lib/arcEndDate'
import { resolveBillingItemKeys } from '../lib/subscriptionItemTargets'
import { runConnectorEvent, type ConnectorEventHandler } from '../lib/connectorRetry'
import { waitForActivation } from '../lib/arcRetry'

/**
 * Subscriber: `cpq.subscription.terminated` → end the Billing Items, exactly
 * like `cpq.subscription.cancelled` (contract C3; closes the gap where a
 * terminate from the CPQ inventory left billing running).
 *
 * Same end-date rule and credit reason as cancel (`lib/arcEndDate.ts`):
 * `bill_end_date = effectiveDate − 1`: or `billStartDate − 1` for an item
 * that has not started yet: with the generated reason
 * `subscription_cancelled`; items already ending on or before that date are
 * left alone (idempotent on re-delivery; never pushes an end later). The
 * Bill Run prorates / credits as for a cancel.
 *
 * Scope comes from the event's `wholeSubscription` flag, which CPQ decides at
 * emit time from the action's scope (`!itemLevel` in `applyStatusAction`):
 * `true` only for a subscription-wide terminate → every Billing Item of the
 * subscription ends, as for cancel; `false` / absent for an item-level
 * terminate, also when it ends the last live item (CPQ then terminates the
 * subscription too, but billing ends only the listed items and their
 * devices, which are all that is still running). The subscriber never reads CPQ's current subscription status: a
 * replayed or late item-level terminate must not end the other items once the
 * subscription was terminated later.
 *
 * Never throws: a failure is retried on the connector's own retry queue
 * (`lib/connectorRetry.ts`). Safe to re-run and to run late: an end date is
 * only ever moved earlier. A line-level terminate for a subscription with no
 * Billing Items whose activation has not reached billing yet fails with
 * `SubscriptionNotInBillingError` and is retried after the activation.
 */

export const metadata = {
  event: 'cpq.subscription.terminated',
  persistent: true,
  id: 'cpq-billing-connector:subscription-terminated',
}

export type TerminatedPayload = {
  tenantId: string
  organizationId: string
  subscriptionId: string
  subscriptionItemIds: string[]
  /** YYYY-MM-DD; the first day no longer billed. */
  effectiveDate: string
  reason?: string | null
  /** The whole subscription is terminated by this event (decided by CPQ at emit time). */
  wholeSubscription?: boolean
}

/** End-date updates, the cancel rule with the `subscription_cancelled` reason. Pure. */
export function buildTerminatedItemUpdates(items: ArcEndDateItem[], payload: Pick<TerminatedPayload, 'effectiveDate'>) {
  return buildArcEndDateUpdates(items, { effectiveDate: payload.effectiveDate, code: 'subscription_cancelled' })
}

export type TerminateBillingPort = Pick<BillingApiClient, 'findItemsBySubscription' | 'findItemsBySubscriptionItem' | 'updateItem'>

/** The Billing Items a terminate ends. Exported for tests. */
export async function terminatedItems(
  billing: TerminateBillingPort,
  scope: Scope,
  payload: TerminatedPayload,
  target: { wholeSubscription: boolean; keys: string[] },
): Promise<ArcEndDateItem[]> {
  if (target.wholeSubscription) return (await billing.findItemsBySubscription(scope, payload.subscriptionId)) as ArcEndDateItem[]
  const byId = new Map<string, ArcEndDateItem>()
  for (const key of target.keys) {
    for (const item of (await billing.findItemsBySubscriptionItem(scope, key)) as ArcEndDateItem[]) byId.set(item.id, item)
  }
  return [...byId.values()]
}

export async function applyTermination(
  billing: TerminateBillingPort,
  scope: Scope,
  payload: TerminatedPayload,
  target: { wholeSubscription: boolean; keys: string[] },
): Promise<void> {
  const items = await terminatedItems(billing, scope, payload, target)
  for (const update of buildTerminatedItemUpdates(items, payload)) {
    await billing.updateItem(scope, update)
  }
}

/** The billing work of `cpq.subscription.terminated`. Throws on failure. */
export async function applySubscriptionTerminated(container: AwilixContainer, payload: TerminatedPayload): Promise<void> {
  if (!payload?.tenantId || !payload.organizationId) return
  if (!payload.subscriptionId || !payload.effectiveDate) return

  const billingApi = new BillingApiClient(container)
  const scope: Scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  const itemIds = Array.isArray(payload.subscriptionItemIds) ? payload.subscriptionItemIds.filter(Boolean) : []

  const whole = payload.wholeSubscription === true
  if (!whole && itemIds.length === 0) return
  // A line-level terminate with no Billing Items yet waits while the
  // activation has not reached billing, so the late activation does not
  // create the terminated line without an end date. A whole-subscription
  // terminate does not wait: the activation retry is skipped anyway (the
  // subscription is terminated in CPQ).
  if (!whole && (await billingApi.findItemsBySubscription(scope, payload.subscriptionId)).length === 0) {
    await waitForActivation(container, billingApi, scope, payload.subscriptionId)
  }
  const keys = whole ? [] : await resolveBillingItemKeys(container, scope, payload.subscriptionId, itemIds)
  await applyTermination(billingApi, scope, payload, { wholeSubscription: whole, keys })
}

export const subscriptionTerminatedHandler: ConnectorEventHandler<TerminatedPayload> = {
  event: 'cpq.subscription.terminated',
  apply: applySubscriptionTerminated,
  operatorFix:
    'End the Billing Items of the terminated lines (or of the whole subscription) by hand: ' +
    'bill end date the day before the termination date.',
}

export default async function handle(payload: TerminatedPayload): Promise<void> {
  await runConnectorEvent(subscriptionTerminatedHandler, payload)
}
