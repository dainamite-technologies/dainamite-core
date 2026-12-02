import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BillingApiClient, type ItemCreatePayload, type Scope } from '../lib/billingApiClient'
import {
  billingItemCreateFields,
  mapSubscriptionItemsToBillingItems,
  type CpqSubscriptionItem,
  type RejectedCharge,
} from '../lib/chargeMapper'
import { arcItemBillStart, loadArcBillStartSetup, markArcSetupApplied } from '../lib/arcBillStart'
import type { BillStartSetup } from '../lib/orderSetupResolution'
import { arcItemEndDate, buildArcEndDateUpdates, type ArcEndDateItem } from '../lib/arcEndDate'
import { resolveOrderReference } from '../lib/orderReference'
import { applyRerates } from '../lib/arcRerate'
import { reportRefusedCharges } from '../lib/billingSyncProblems'
import { runConnectorEvent, type ConnectorEventHandler } from '../lib/connectorRetry'
import { arcRetryStaleReason, resolveArcAccountId } from '../lib/arcRetry'

/**
 * Subscriber: `cpq.subscription.amended` → mid-cycle add / remove.
 *
 * CPQ's amended event carries `addedItems`, `removedSubscriptionItemIds`
 * and the `effectiveDate` of the amendment. The connector:
 *   1. Creates a Billing Item for every added charge on the subscription's
 *      own account. Bill start per added line (order billing setup, D7):
 *      line override → CPQ service start → the order's default bill start
 *      → `effectiveDate`.
 *   2. End-dates every Billing Item of each removed subscription item at
 *      `effectiveDate - 1 day`, clamped to `billStartDate - 1 day` for an
 *      item that has not started yet (`lib/arcEndDate.ts`), with the
 *      generated credit reason `subscription_amended`. A returned device
 *      (asset) arrives here too, keyed by its asset id.
 *   3. Re-rates every changed item (`changedItems`, #126): its recurring
 *      Billing Items end the day before `effectiveDate` and a new one at the
 *      new price starts on it (`lib/arcRerate.ts`).
 *
 * Proration is billing's job (billing Spec A): the Bill Run engine prorates
 * the partial period of an item that starts mid-cycle, and credits the
 * unused days of an item billed in advance that ends mid-cycle. The
 * connector therefore no longer posts its own `one_time` proration lines —
 * doing both would double-charge the customer. A "no refund, end at period
 * end" policy is expressed by CPQ choosing an `effectiveDate` on the period
 * boundary.
 *
 * Never throws: a failure is retried on the connector's own retry queue
 * (`lib/connectorRetry.ts`). An amendment of a subscription with no items
 * of its own whose activation has not reached billing yet (it may be waiting
 * for a retry) fails with `SubscriptionNotInBillingError` and is retried
 * after it; one CPQ did not create from an order (no activation will come)
 * falls back to the customer's account, else is skipped quietly. Safe to re-run:
 * added items dedupe on `source_ref`, end dates never move later, re-rated
 * items carry the order id in their key. A retry is skipped (error for the
 * operator) once CPQ shows a newer ARC change or the subscription ended
 * (`lib/arcRetry.ts`).
 */

const logger = createLogger('cpq_billing_connector')

export const metadata = {
  event: 'cpq.subscription.amended',
  persistent: true,
  id: 'cpq-billing-connector:subscription-amended',
}

export type AmendedPayload = {
  tenantId: string
  organizationId: string
  subscriptionId: string
  customerId: string
  /** YYYY-MM-DD; the date the amend takes effect mid-cycle. */
  effectiveDate: string
  addedItems?: CpqSubscriptionItem[]
  removedSubscriptionItemIds?: string[]
  /** #126: items whose recurring price changed (new price in `charges`). */
  changedItems?: CpqSubscriptionItem[]
  /** CPQ order id — the key of the order billing setup. */
  sourceOrderId?: string
}

/** Billing Item payloads for the added charges — pure, no proration lines. */
export function buildAddedItemPayloads(
  billAccountId: string,
  payload: AmendedPayload,
  setup: BillStartSetup | null = null,
  rejectedOut?: RejectedCharge[],
): ItemCreatePayload[] {
  return mapSubscriptionItemsToBillingItems({
    subscriptionId: payload.subscriptionId,
    items: payload.addedItems ?? [],
    billStartDate: payload.effectiveDate,
    billStartDateFor: (item) => arcItemBillStart(item, setup, payload.effectiveDate),
    event: 'cpq.subscription.amended',
    rejectedOut,
  }).map((item) => ({
    billAccountId,
    ...billingItemCreateFields(item),
  }))
}

/**
 * `bill_end_date` for an item of a removed subscription item: the day before
 * the effective date, or the day before the item's own start when it has not
 * started yet.
 */
export function removedItemEndDate(effectiveDate: string, billStartDate?: Date | string | null): string {
  return arcItemEndDate(effectiveDate, billStartDate)
}

/** End-date updates (with the `subscription_amended` reason) for removed items. */
export function buildRemovedItemUpdates(
  items: ArcEndDateItem[],
  payload: Pick<AmendedPayload, 'effectiveDate'>,
  reference?: string,
) {
  return buildArcEndDateUpdates(items, {
    effectiveDate: payload.effectiveDate,
    code: 'subscription_amended',
    reference,
  })
}

/** The billing work of `cpq.subscription.amended`. Throws on failure. */
export async function applySubscriptionAmended(container: AwilixContainer, payload: AmendedPayload): Promise<void> {
  if (!payload?.tenantId || !payload.organizationId) return
  if (!payload.subscriptionId || !payload.effectiveDate) return

  const added = payload.addedItems ?? []
  const removed = payload.removedSubscriptionItemIds ?? []
  const changed = payload.changedItems ?? []
  if (added.length === 0 && removed.length === 0 && changed.length === 0) return

  const billingApi = new BillingApiClient(container)
  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }

  // The subscription's account is the one its existing items bill to (the
  // customer may have several accounts: order billing setup spec, D7), else
  // the one its activation recorded. An activation that has not reached
  // billing yet throws `SubscriptionNotInBillingError`, so this amendment is
  // retried after it (`resolveArcAccountId`).
  const existingItems = await billingApi.findItemsBySubscription(scope, payload.subscriptionId)
  const accountId = await resolveArcAccountId(container, billingApi, scope, payload, existingItems)
  if (!accountId) {
    logger.info('Amendment not applied to billing: the subscription has no billing account and no activation is coming', {
      subscriptionId: payload.subscriptionId,
      sourceOrderId: payload.sourceOrderId,
    })
    return
  }

  // 1. New Billing Items for every added charge (the engine prorates the stub).
  const setup = added.length > 0 ? await loadArcBillStartSetup(container, scope, payload.sourceOrderId) : null
  const rejected: RejectedCharge[] = []
  const itemsToCreate = buildAddedItemPayloads(accountId, payload, setup, rejected)
  await reportRefusedCharges(container, scope, metadata.event, rejected)
  if (itemsToCreate.length > 0) {
    await billingApi.bulkCreateItems(scope, itemsToCreate)
    const account = await billingApi.findAccountById(scope, accountId)
    await markArcSetupApplied(container, scope, {
      sourceOrderId: payload.sourceOrderId,
      customerId: payload.customerId,
      currencyCode: account?.currencyCode ?? '',
      billingAccountId: accountId,
    })
  }

  if (removed.length === 0 && changed.length === 0) return
  const reference = await resolveOrderReference(container, scope, payload.sourceOrderId)

  // 2. End-date every Billing Item of each removed subscription item.
  for (const removedSubItemId of removed) {
    const items = await billingApi.findItemsBySubscriptionItem(scope, removedSubItemId)
    for (const update of buildRemovedItemUpdates(items, payload, reference)) {
      await billingApi.updateItem(scope, update)
    }
  }

  // 3. Re-rate the items whose recurring price changed.
  await applyRerates(billingApi, scope, accountId, changed, {
    subscriptionId: payload.subscriptionId,
    effectiveDate: payload.effectiveDate,
    sourceOrderId: payload.sourceOrderId,
    code: 'subscription_amended',
    reference,
  }, metadata.event, (refused) => reportRefusedCharges(container, scope, metadata.event, refused, { rerate: true }))
}

export const subscriptionAmendedHandler: ConnectorEventHandler<AmendedPayload> = {
  event: 'cpq.subscription.amended',
  apply: applySubscriptionAmended,
  staleReason: arcRetryStaleReason,
  operatorFix:
    'Compare the CPQ subscription with its Billing Items and apply the amendment by hand: ' +
    'create the added lines, end the removed ones the day before the effective date, and re-rate changed prices.',
}

export default async function handle(payload: AmendedPayload): Promise<void> {
  await runConnectorEvent(subscriptionAmendedHandler, payload)
}
