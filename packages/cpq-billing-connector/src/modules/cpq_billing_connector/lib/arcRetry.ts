import type { AwilixContainer } from 'awilix'
import type { BillingApiClient, Scope } from './billingApiClient'
import { endedReason, hasNewerArcChange, loadCpqSubscription } from './cpqSubscriptionState'
import type { CpqBillingOrderSetupService } from '../services/orderSetupService'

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

type ArcAccountBillingPort = Pick<BillingApiClient, 'findAccountById' | 'findAccountByCustomer'>
type SetupReader = Pick<CpqBillingOrderSetupService, 'findSetup'>

/** Where the subscription's activation stands in billing. */
export type ActivationInBilling =
  /** The activation recorded its billing account on the order setup. */
  | { state: 'applied'; accountId: string }
  /** CPQ created the subscription from an order, but its activation has not reached billing yet. */
  | { state: 'pending' }
  /** CPQ did not create it from an order (seeded, imported, API-created) or no longer has it: no activation will come. */
  | { state: 'none' }

/**
 * Whether the subscription's activation reached billing: the order setup of
 * the order that created it (`CpqInventorySubscription.sourceOrderId`)
 * carries `appliedBillingAccountId` once the activation picked its account
 * (also when every charge is free and no item was created). Throws when CPQ
 * cannot be read, so the caller's event is retried.
 */
export async function activationInBilling(
  container: Pick<AwilixContainer, 'resolve'>,
  billing: Pick<BillingApiClient, 'findAccountById'>,
  scope: Scope,
  subscriptionId: string,
): Promise<ActivationInBilling> {
  const loaded = await loadCpqSubscription(container, scope, subscriptionId)
  if (loaded.state === 'unknown') throw new Error(`CPQ subscription ${subscriptionId} could not be read`)
  if (loaded.state === 'missing') return { state: 'none' }
  const orderId = loaded.subscription.sourceOrderId
  if (!orderId) return { state: 'none' }
  const setups = container.resolve('cpqBillingOrderSetupService') as SetupReader
  const setup = await setups.findSetup(scope, orderId)
  const appliedId = setup?.appliedBillingAccountId ?? null
  const applied = appliedId ? await billing.findAccountById(scope, appliedId) : null
  return applied ? { state: 'applied', accountId: applied.id } : { state: 'pending' }
}

/**
 * The billing account an amend / renew writes to, or `null` when there is
 * none and none is coming.
 *
 *   1. The account of the subscription's own Billing Items.
 *   2. No items of its own and the activation reached billing: the account it
 *      recorded (a subscription whose charges are all free has no items).
 *   3. The activation has not reached billing yet (it may be waiting on the
 *      retry queue): throw `SubscriptionNotInBillingError`, so this event is
 *      retried after it. Taking the customer's account from another
 *      subscription instead would end nothing, put added lines on the wrong
 *      account, and let the late activation bill a removed line for good.
 *   4. No activation will come (not created from an order): the customer's
 *      account as before, else `null` (the caller returns quietly).
 */
export async function resolveArcAccountId(
  container: Pick<AwilixContainer, 'resolve'>,
  billing: ArcAccountBillingPort,
  scope: Scope,
  subscription: { subscriptionId: string; customerId: string },
  ownItems: Array<{ billAccountId?: string | null }>,
): Promise<string | null> {
  const own = ownItems.find((item) => item.billAccountId)?.billAccountId
  if (own) return own
  const activation = await activationInBilling(container, billing, scope, subscription.subscriptionId)
  if (activation.state === 'applied') return activation.accountId
  if (activation.state === 'pending') throw new SubscriptionNotInBillingError(subscription.subscriptionId)
  return (await billing.findAccountByCustomer(scope, subscription.customerId))?.id ?? null
}

/**
 * For line-level events (status change, item terminate) that found no
 * Billing Items: wait (throw `SubscriptionNotInBillingError`) while the
 * subscription's activation has not reached billing, so the event is applied
 * after the activation creates the items instead of being lost. Returns
 * normally when the activation is in billing or none will come.
 */
export async function waitForActivation(
  container: Pick<AwilixContainer, 'resolve'>,
  billing: Pick<BillingApiClient, 'findAccountById'>,
  scope: Scope,
  subscriptionId: string,
): Promise<void> {
  const activation = await activationInBilling(container, billing, scope, subscriptionId)
  if (activation.state === 'pending') throw new SubscriptionNotInBillingError(subscriptionId)
}
