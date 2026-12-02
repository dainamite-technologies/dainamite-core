import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BillingApiClient, type Scope } from '../lib/billingApiClient'
import {
  billingItemCreateFields,
  mapSubscriptionItemsToBillingItems,
  type CpqSubscriptionItem,
  type RejectedCharge,
} from '../lib/chargeMapper'
import { arcItemBillStart, loadArcBillStartSetup, markArcSetupApplied } from '../lib/arcBillStart'
import type { BillStartSetup } from '../lib/orderSetupResolution'
import { applyRerates } from '../lib/arcRerate'
import { reportRefusedCharges } from '../lib/billingSyncProblems'
import { buildArcEndDateUpdates, type ArcEndDateItem } from '../lib/arcEndDate'
import { resolveOrderReference } from '../lib/orderReference'
import { toIsoDate } from '../lib/orderSetupResolution'
import { runConnectorEvent, type ConnectorEventHandler } from '../lib/connectorRetry'
import { arcRetryStaleReason, resolveArcAccountId } from '../lib/arcRetry'

/**
 * Subscriber: `cpq.subscription.renewed` → extend term + add items.
 *
 * On renewal the existing items either:
 *   - Stay active (no `bill_end_date` set, so the engine keeps
 *     billing them as recurring) — connector touches nothing.
 *   - Had a previously-set `bill_end_date` (e.g. fixed-term
 *     subscription) — connector clears or extends it to the new
 *     term's end (`newTermEnd` from the payload).
 *
 * New items added at renewal (e.g. upsell at renewal time) are created
 * on the subscription's own account, same shape as activation. Bill start
 * per added line (order billing setup, D7): line override → CPQ service
 * start → the order's default bill start → `newTermStart`.
 *
 * Items dropped at renewal (`removedSubscriptionItemIds`) end the day before
 * `newTermStart`, like an amendment removal. Only items still billing up to
 * the old term end get their end date extended: an item ended earlier (by an
 * amendment, a cancellation or an operator) is not revived, and neither is
 * one dropped at this renewal.
 *
 * Items whose recurring price changed at renewal (`changedItems`, #126) are
 * re-rated from `newTermStart`: the old recurring Billing Items end the day
 * before and a new one starts at the new price (`lib/arcRerate.ts`).
 *
 * The connector does NOT post a proration line for renewals — by
 * definition renewal happens at the cycle boundary (or it's an early
 * renewal, which the integrator should issue as `amend` + `renew`
 * via the spec's ARC flow rather than this single event).
 *
 * Never throws: a failure is retried on the connector's own retry queue
 * (`lib/connectorRetry.ts`); a renewal that adds, drops or re-prices lines
 * of a subscription whose activation has not reached billing yet fails with
 * `SubscriptionNotInBillingError` and is retried after it (one CPQ did not
 * create from an order falls back to the customer's account, else is skipped
 * quietly). Safe to re-run:
 * an extended item no longer ends on the old term end, removals and
 * re-rates never move an end later, added items dedupe on `source_ref`. A
 * retry is skipped (error for the operator) once CPQ shows a newer ARC
 * change or the subscription ended (`lib/arcRetry.ts`): extending end dates
 * now could undo a later cancellation.
 */

const logger = createLogger('cpq_billing_connector')

export const metadata = {
  event: 'cpq.subscription.renewed',
  persistent: true,
  id: 'cpq-billing-connector:subscription-renewed',
}

export type RenewedPayload = {
  tenantId: string
  organizationId: string
  subscriptionId: string
  customerId: string
  newTermStart: string
  newTermEnd?: string | null
  addedItems?: CpqSubscriptionItem[]
  /** Subscription items (and devices) dropped at renewal. */
  removedSubscriptionItemIds?: string[]
  /** #126: items whose recurring price changed (new price in `charges`). */
  changedItems?: CpqSubscriptionItem[]
  /** CPQ order id — the key of the order billing setup. */
  sourceOrderId?: string
}

/** Billing Item payloads for the items added at renewal. */
export function buildRenewedItemPayloads(
  billAccountId: string,
  payload: RenewedPayload,
  setup: BillStartSetup | null = null,
  rejectedOut?: RejectedCharge[],
) {
  return mapSubscriptionItemsToBillingItems({
    subscriptionId: payload.subscriptionId,
    items: payload.addedItems ?? [],
    billStartDate: payload.newTermStart,
    billStartDateFor: (item) => arcItemBillStart(item, setup, payload.newTermStart),
    event: 'cpq.subscription.renewed',
    rejectedOut,
  }).map((item) => ({
    billAccountId,
    ...billingItemCreateFields(item),
  }))
}

function dayBefore(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

type RenewableItem = ArcEndDateItem & { subscriptionItemId?: string | null }

/**
 * Items whose `bill_end_date` moves to the new term end: those with an end
 * date on or after the old term end (`newTermStart - 1`). Items that ended
 * earlier, and items dropped at this renewal, keep their end date.
 */
export function selectItemsToExtend<T extends RenewableItem>(
  items: T[],
  payload: Pick<RenewedPayload, 'newTermStart' | 'removedSubscriptionItemIds'>,
): T[] {
  const oldTermEnd = dayBefore(payload.newTermStart)
  const removed = new Set(payload.removedSubscriptionItemIds ?? [])
  return items.filter((item) => {
    const end = toIsoDate(item.billEndDate)
    if (!end || end < oldTermEnd) return false
    return !(item.subscriptionItemId && removed.has(item.subscriptionItemId))
  })
}

/** End-date updates for the Billing Items of items dropped at renewal. */
export function buildRenewalRemovedItemUpdates(
  items: ArcEndDateItem[],
  payload: Pick<RenewedPayload, 'newTermStart'>,
  reference?: string,
) {
  return buildArcEndDateUpdates(items, {
    effectiveDate: payload.newTermStart,
    code: 'subscription_amended',
    reference,
  })
}

/** The billing work of `cpq.subscription.renewed`. Throws on failure. */
export async function applySubscriptionRenewed(container: AwilixContainer, payload: RenewedPayload): Promise<void> {
  if (!payload?.tenantId || !payload.organizationId) return
  if (!payload.subscriptionId || !payload.newTermStart) return

  const billingApi = new BillingApiClient(container)
  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }

  const existingItems = await billingApi.findItemsBySubscription(scope, payload.subscriptionId)

  // Extend the bill_end_date on fixed-term items that run to the old term
  // end. Items without an end date are open-ended; nothing to do.
  for (const item of selectItemsToExtend(existingItems, payload)) {
    await billingApi.updateItem(scope, {
      id: item.id,
      billEndDate: payload.newTermEnd ?? null,
    })
  }

  // End the Billing Items of the items dropped at renewal.
  const removed = payload.removedSubscriptionItemIds ?? []
  const changed = payload.changedItems ?? []
  const reference =
    removed.length > 0 || changed.length > 0
      ? await resolveOrderReference(container, scope, payload.sourceOrderId)
      : undefined
  for (const removedSubItemId of removed) {
    const items = await billingApi.findItemsBySubscriptionItem(scope, removedSubItemId)
    for (const update of buildRenewalRemovedItemUpdates(items, payload, reference)) {
      await billingApi.updateItem(scope, update)
    }
  }

  // Add new items at the renewal boundary. A plain renewal of a subscription
  // with no items has nothing left to do (activation sets no end dates).
  const added = payload.addedItems ?? []
  if (existingItems.length === 0 && added.length === 0 && removed.length === 0 && changed.length === 0) return
  // The account of its own items, else the one its activation recorded; an
  // activation not in billing yet throws `SubscriptionNotInBillingError`, so
  // this renewal is retried after it (`resolveArcAccountId`).
  const accountId = await resolveArcAccountId(container, billingApi, scope, payload, existingItems)
  if (!accountId) {
    logger.info('Renewal not applied to billing: the subscription has no billing account and no activation is coming', {
      subscriptionId: payload.subscriptionId,
      sourceOrderId: payload.sourceOrderId,
    })
    return
  }

  // Re-rate the items whose recurring price changed. Runs after the end-date
  // extension above, so a re-delivered event still ends the old price.
  if (changed.length > 0) {
    await applyRerates(billingApi, scope, accountId, changed, {
      subscriptionId: payload.subscriptionId,
      effectiveDate: payload.newTermStart,
      sourceOrderId: payload.sourceOrderId,
      code: 'subscription_amended',
      reference,
    }, 'cpq.subscription.renewed', (refused) => reportRefusedCharges(container, scope, 'cpq.subscription.renewed', refused, { rerate: true }))
  }

  if (added.length === 0) return
  const setup = await loadArcBillStartSetup(container, scope, payload.sourceOrderId)
  const rejected: RejectedCharge[] = []
  const newPayloads = buildRenewedItemPayloads(accountId, payload, setup, rejected)
  await reportRefusedCharges(container, scope, 'cpq.subscription.renewed', rejected)
  if (newPayloads.length === 0) return
  await billingApi.bulkCreateItems(scope, newPayloads)
  const account = await billingApi.findAccountById(scope, accountId)
  await markArcSetupApplied(container, scope, {
    sourceOrderId: payload.sourceOrderId,
    customerId: payload.customerId,
    currencyCode: account?.currencyCode ?? '',
    billingAccountId: accountId,
  })
}

export const subscriptionRenewedHandler: ConnectorEventHandler<RenewedPayload> = {
  event: 'cpq.subscription.renewed',
  apply: applySubscriptionRenewed,
  staleReason: arcRetryStaleReason,
  operatorFix:
    'Compare the CPQ subscription with its Billing Items and apply the renewal by hand: ' +
    'move end dates that stop at the old term end to the new term end, end the dropped lines, create the added ones, re-rate changed prices.',
}

export default async function handle(payload: RenewedPayload): Promise<void> {
  await runConnectorEvent(subscriptionRenewedHandler, payload)
}
