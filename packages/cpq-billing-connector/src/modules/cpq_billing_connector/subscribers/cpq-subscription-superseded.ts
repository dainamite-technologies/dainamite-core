import type { AwilixContainer } from 'awilix'
import { BillingApiClient, type Scope } from '../lib/billingApiClient'
import { buildArcEndDateUpdates, type ArcEndDateItem } from '../lib/arcEndDate'
import { resolveOrderReference } from '../lib/orderReference'
import { runConnectorEvent, type ConnectorEventHandler } from '../lib/connectorRetry'
import { loadCpqSubscription } from '../lib/cpqSubscriptionState'

/**
 * Subscriber: `cpq.subscription.superseded` → end-date items still
 * pointing at a superseded source.
 *
 * Per the spec's XD-250 ARC notes, merge-renewal produces a brand
 * new subscription (the "merge target") and transitions the source
 * subscriptions to `superseded`. The `merged` subscriber already
 * re-links Billing Items to the target — this subscriber is the
 * defense-in-depth net: if any items remain attached to the
 * superseded source (re-link missed them, race, manual fix-up),
 * end-date them the day before the supersession effective date
 * (clamped to `billStartDate − 1` for items that have not started,
 * `lib/arcEndDate.ts`) with the credit reason `subscription_superseded`,
 * so the engine stops billing them.
 *
 * In the steady-state "no race" path, this subscriber finds zero
 * items and is a no-op — which is fine.
 *
 * Never throws: a failure is retried on the connector's own retry queue
 * (`lib/connectorRetry.ts`). Safe to re-run and to run late: an end date is
 * only ever moved earlier.
 *
 * Ordering with `merged`: CPQ emits `merged` first. When the merge did not
 * reach billing yet (its handler waits on the retry queue), the source still
 * holds every item, and ending them would stop billing the merged
 * subscription's lines once the merge re-links them. So while CPQ shows the
 * source merged into another subscription and items are still on it, the
 * handler fails with `MergeNotInBillingError` and is retried after the merge.
 */

export const metadata = {
  event: 'cpq.subscription.superseded',
  persistent: true,
  id: 'cpq-billing-connector:subscription-superseded',
}

export type SupersededPayload = {
  tenantId: string
  organizationId: string
  /** The id that is being superseded (the OLD subscription). */
  subscriptionId: string
  /** YYYY-MM-DD; when the supersession took effect. */
  effectiveDate: string
  /** CPQ order id — resolves the order number shown in the credit reason. */
  sourceOrderId?: string
}

/**
 * End-date updates for the subscription's items: `effectiveDate − 1`, or
 * `billStartDate − 1` for an item that has not started yet, with the
 * generated credit reason `subscription_superseded`. Items already
 * ending on or before that date are left alone (idempotent on re-delivery). Pure.
 */
export function buildSupersededItemUpdates(
  items: ArcEndDateItem[],
  payload: Pick<SupersededPayload, 'effectiveDate'>,
  reference?: string,
) {
  return buildArcEndDateUpdates(items, {
    effectiveDate: payload.effectiveDate,
    code: 'subscription_superseded',
    reference,
  })
}

/** Items are still on a merge source: the merge has not reached billing yet. Retried after it. */
export class MergeNotInBillingError extends Error {
  constructor(readonly subscriptionId: string, readonly mergedIntoSubscriptionId: string) {
    super(`Billing Items are still on subscription ${subscriptionId}, which CPQ merged into ${mergedIntoSubscriptionId}: the merge has not reached billing yet`)
    this.name = 'MergeNotInBillingError'
  }
}

/** The billing work of `cpq.subscription.superseded`. Throws on failure. */
export async function applySubscriptionSuperseded(container: AwilixContainer, payload: SupersededPayload): Promise<void> {
  if (!payload?.tenantId || !payload.organizationId) return
  if (!payload.subscriptionId || !payload.effectiveDate) return

  const billingApi = new BillingApiClient(container)
  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }

  const stragglers = await billingApi.findItemsBySubscription(scope, payload.subscriptionId)
  if (stragglers.length === 0) return

  // Skip the order lookup when every item already ends early enough.
  if (buildSupersededItemUpdates(stragglers, payload).length === 0) return
  const cpq = await loadCpqSubscription(container, scope, payload.subscriptionId)
  const mergedInto = cpq.state === 'found' ? cpq.subscription.mergedIntoSubscriptionId : null
  if (mergedInto) throw new MergeNotInBillingError(payload.subscriptionId, mergedInto)
  const reference = await resolveOrderReference(container, scope, payload.sourceOrderId)
  for (const update of buildSupersededItemUpdates(stragglers, payload, reference)) {
    await billingApi.updateItem(scope, update)
  }
}

export const subscriptionSupersededHandler: ConnectorEventHandler<SupersededPayload> = {
  event: 'cpq.subscription.superseded',
  apply: applySubscriptionSuperseded,
  operatorFix:
    'Check the Billing Items still on the superseded subscription: when it was merged, move them to the merged subscription ' +
    '(edit each item\'s subscription); otherwise end them by hand the day before the supersession date.',
}

export default async function handle(payload: SupersededPayload): Promise<void> {
  await runConnectorEvent(subscriptionSupersededHandler, payload)
}
