import type { AwilixContainer } from 'awilix'
import { endedReason, hasNewerArcChange, loadCpqSubscription } from './cpqSubscriptionState'

/**
 * Retry rules shared by the ARC handlers that add or extend billing
 * (`amended`, `renewed`), for the connector retry queue
 * (`lib/connectorRetry.ts`).
 */

/**
 * The subscription has no billing account yet: its activation has not
 * reached billing (it may be waiting on the retry queue). Thrown so the
 * event is retried after the activation instead of being dropped.
 */
export class SubscriptionNotInBillingError extends Error {
  constructor(readonly subscriptionId: string) {
    super(`Subscription ${subscriptionId} has no billing account yet: its activation has not reached billing`)
    this.name = 'SubscriptionNotInBillingError'
  }
}

type ArcPayload = {
  tenantId?: string
  organizationId?: string
  subscriptionId?: string
  sourceOrderId?: string | null
}

/**
 * Stale check of an amend / renew retry. The change is overtaken when CPQ
 * shows the subscription ended (terminated, expired, superseded) or a newer
 * ARC change from another order: applying the older one now would undo the
 * newer (e.g. create a line a later amendment removed, or extend an end date
 * a later cancellation set). Unknown CPQ state means "go ahead".
 */
export async function arcRetryStaleReason(container: AwilixContainer, payload: ArcPayload): Promise<string | null> {
  if (!payload?.tenantId || !payload.organizationId || !payload.subscriptionId) return null
  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  const ended = endedReason(await loadCpqSubscription(container, scope, payload.subscriptionId))
  if (ended) return ended
  const newer = await hasNewerArcChange(container, scope, payload.subscriptionId, payload.sourceOrderId)
  return newer ? 'CPQ recorded a newer change on the subscription (another order) since the event.' : null
}
