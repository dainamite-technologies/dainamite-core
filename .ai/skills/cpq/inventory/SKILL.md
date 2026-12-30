---
name: cpq-inventory
description: CPQ customer inventory in `packages/cpq` - what survives after a quote becomes an order. Subscriptions (commercial wrappers), subscription items (concrete services), assets (devices, licences), their statuses and transitions, the Expiring filter, and the customer-page inventory tab. Load when modifying `cpq_inventory_*` tables, `cpqInventoryService`, the inventory backend, or any flow that mutates installed-base data after order activation.
---

# CPQ - Customer Inventory

Paths are relative to `packages/cpq/src/modules/cpq/` unless they start at the repo root.

## Mental model

```
CpqInventorySubscription          commercial wrapper (term, billing cycle, currency, status, version)
        │
        └─ CpqInventorySubscriptionItem    one per service the customer pays for (charges, mrc / nrc)
                │
                └─ CpqInventoryAsset        device / licence (from specs with isAssetizable)
```

> This is *customer* inventory (installed base), not warehouse stock.

## Canonical files

| Concern | File |
|---|---|
| Inventory service | [`services/cpqInventoryService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqInventoryService.ts) |
| Entities | `data/entities.ts`: `CpqInventorySubscription`, `CpqInventorySubscriptionItem`, `CpqInventoryAsset`, `CpqSubscriptionChangeLog` |
| Statuses and transitions | `services/types.ts`: `INVENTORY_SUBSCRIPTION_STATUSES` + `INVENTORY_SUBSCRIPTION_TRANSITIONS`, `INVENTORY_SUBSCRIPTION_ITEM_STATUSES`, `INVENTORY_ASSET_STATUSES` + `INVENTORY_ASSET_TRANSITIONS`, `LIVE_ASSET_STATUSES` |
| API | `api/inventory/subscriptions/`, `subscriptions/status/`, `subscriptions/expiring/`, `subscriptions/[subscriptionId]/change-log/`, `subscription-items/`, `assets/`, `assets/status/`, `customer/[customerId]/`, `customer/[customerId]/parent-items/` |
| Backend pages | `backend/cpq/inventory/page.tsx` (`SubscriptionsTable.tsx` with the Expiring filter, `AssetsTable.tsx`), `subscriptions/[id]/page.tsx`, `assets/[id]/page.tsx`, labels in `shared.tsx` |
| Status badges | `components/statusMaps.ts`, `components/StatusPath.tsx` |
| Customer-page tab | `widgets/injection/customer-inventory/` |
| AI tools | `ai-tools/inventory-pack.ts` |
| Status actions (D6) | `lib/subscriptionStatusActions.ts`, `cpqInventoryService.applyStatusAction`, `api/inventory/subscriptions/actions/route.ts`, AI tool `cpq.change_subscription_status` |
| "1 of 3 items in grace period" next to a subscription status (subscription page, customer tab) | `lib/subscriptionItemStops.ts` (pure, item tree or flat list), `components/SubscriptionItemStopTags.tsx`. Shown while the items differ; when no item runs any more the subscription takes their status (`lib/subscriptionStatusRollup.ts`) |
| Charge billing period (D5) | `lib/chargeBillingPeriod.ts` |
| Card spot on the subscription page (public contract) | `lib/detailCards.ts` (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT` = `cpq.subscription.detail:cards`, re-exported by `@dainamite/cpq/header-actions`) |
| Change history device details grouped by asset | `lib/changeLogFulfillment.ts` (`groupFulfillmentEntries`) |
| Status texts on the subscription page (labels, reason, scheduled stops, action outcome / errors) | `lib/statusActionText.ts` (`statusReasonText`, `statusReasonCodeKey`, `changeLogStatusReasonCode`) |

## Mandatory reading

1. [`manuals/xd-215-customer-inventory.md`](../../../../manuals/xd-215-customer-inventory.md): operator model
2. [`specs/implementation/xd-215-customer-inventory.md`](../../../../specs/implementation/xd-215-customer-inventory.md): long-form spec

## Domain rules

- **Inventory is written by order activation** (`cpqOrderService.activateOrder`
  -> `createInventoryFromOrder`), not by quoting. A new-sale order creates
  **one subscription** (`billingCycle: 'monthly'`) with an item per
  non-assetizable line and an asset per line whose spec has `isAssetizable`.
- **New subscriptions start `pending`.** The operator activates them
  (`POST /api/cpq/inventory/subscriptions/status`, `targetStatus: 'active'`).
- **Status changes go through the transition tables**
  (`transitionSubscriptionStatus`, `transitionAssetStatus`), never by
  writing `status` directly.
- **Status actions (spec 2026-11-26 line status, D6).** Statuses are
  `pending / active / paused / suspended / grace / terminated / expired /
  superseded`. Pause, suspend, grace, resume and terminate run on the whole
  subscription or one item through `applyStatusAction`, with `fromDate` /
  `toDate`, `chargeBehavior` (default paused -> no_charge, suspended / grace
  -> charge) and a reason. Each action emits
  `cpq.subscription_item.status_changed` (terminate:
  `cpq.subscription.terminated`) after the flush; the billing connector
  applies it. `transitionSubscriptionStatus` stays the event-free internal
  cascade (used by ARC cancel, which emits its own event). Item
  actions need a subscription that has started and not ended (409 otherwise).
- **A subscription takes the status of its items**
  (`lib/subscriptionStatusRollup.ts`, stored by `rollUpStatus`): active while
  a top-level item runs, else grace, suspended, paused. It runs after item
  actions, the daily job, ARC line changes and item deletes. A new path that
  changes an item's status must call it, after a flush. It emits no event.
- **Status planner rules (`lib/statusSchedule.ts`).** A resume cancels the
  scheduled stops dated on or after it unless `keepLaterStops: true`
  (opt-in, resume only): then only the stop in force ends and later
  scheduled stops stay (a stop starting on the resume date is still
  cancelled). A stop in force that starts on or after the resume date ends
  at once (never an end date before its start). `reasonCode` (optional,
  `STATUS_REASON_CODE_PATTERN`) is a structured reason beside `reason`: the
  row keeps the code of the period in force in `metadata.statusReasonCode`
  (read models: `statusReasonCode`), scheduled entries keep their own, events
  send `reasonCode`, change-log entries `statusReasonCode` (the log row's
  `reasonCode` stays the action). New optional keys are added only when set,
  so stored schedules and exact-equality tests stay as they were.
- **Reason code labels.** The page shows a stop's or a status entry's reason
  as the label of `cpq.statusReasonCodes.<reasonCode>` (code verbatim, dots
  included; `statusReasonText`), else the stored free text. The module that
  writes the code ships the key in its own dictionaries; CPQ ships none.
  `statusReasonCodeKey` concatenates on purpose: CPQ's i18n guard demands
  en.json entries for a template-literal key prefix (lessons, "CPQ").
- **Start Date falls back to the activation day, on screen only.** A
  subscription without `startDate` shows its activation day (UTC) as the
  Start Date (`subscriptionStartDay` in `lib/subscriptionStartDay.ts`; list,
  detail page, customer inventory widget). Do not write `startDate` on
  activation: the ARC rule `before_subscription_start` reads it and would
  refuse amend quotes (integration TC-CONN-002). Dates on every CPQ screen use
  `formatDisplayDate` / `formatDisplayDateTime` with `useLocale()`; a source
  guard (`__tests__/dateDisplayGuard.test.ts`) bans `toLocaleDateString(` /
  `toLocaleString(` in CPQ tsx.
- **Change log labels.** `GET .../change-log` adds `valueLabel` /
  `previousValueLabel` to `fulfillment` entries from the attribute options
  (`services/changeLogFulfillmentLabels.ts`, two batched reads); the page
  renders the device entries `add_asset` / `retire_asset` / `move_asset`
  (`assetChangeText` in `lib/viewText.ts`). `fulfillment` values on
  `created` and `fulfillment` rows are grouped by asset (`assetId`, else code,
  else name; no identity = one "Device" group): the asset once, then one
  `{attribute}: {value}` or `{attribute}: {from} → {to}` line each.
- **Charge billing period (D5).** Item `charges[].billingPeriod` (absent =
  every 1 month) is the period of an MRC price; `mrcAmount` is the monthly
  equivalent. Payloads split recurring charges per period
  (`lib/chargeBillingPeriod.ts`).
- **ARC changes live subscriptions** via `applyAmendment` / `applyRenewal` /
  `applyMergeRenewal` / `applyCancel` in this service, with a
  `CpqSubscriptionChangeLog` row and optimistic locking on `version`. Load
  [`../arc/SKILL.md`](../arc/SKILL.md) first.
- **Billing reacts to events, not to this service.** After commit,
  `cpqOrderService.activateOrder` emits the activation / ARC events, and this
  service emits `cpq.subscription_item.status_changed` /
  `cpq.subscription.terminated` (`applyStatusAction`, plus `terminated` from
  `deleteSubscription` / `deleteSubscriptionItem`); the billing connector
  consumes them (see [`../SKILL.md`](../SKILL.md)
  "Events and the billing connector").
- **Deleting a subscription deletes its items and assets** (same
  `deletedAt`, one flush; assets of the subscription or of one of its items).
  A rule that counts items or assets must still only count those under a live
  subscription (rows left live by deletes before 2026-12-02 are cleaned up
  by the data migration
  `Migration20261202120000_cpq_orphaned_rows_cleanup`, but other paths may
  still write such rows). Deleting one item
  leaves its assets and child items alone.
- **A delete ends billing.** `deleteSubscription` emits a whole-subscription
  `cpq.subscription.terminated` after its flush, `deleteSubscriptionItem` an
  item-level one, both effective today. The connector ends the Billing Items
  as for a terminate (already ended items stay as they are). An item already
  terminated, expired or superseded emits nothing: after an ARC merge the
  merged Billing Items still carry the superseded source item's id, so the
  connector would end the live merged billing. Before 2026-12-02
  a delete emitted nothing and billing kept running.
- **Cross-module ids are strings** (`customerId`, `sourceQuoteId`,
  `sourceOrderId`). The customer tab reads `api/inventory/customer/[customerId]/`.
  `sourceQuoteId` is the `CpqQuoteConfiguration` id. Reads by id (subscription,
  asset) and change-log rows add `sourceQuoteInternal`; the pages hide the
  source-quote link of an internal quote ([`../quoting/SKILL.md`](../quoting/SKILL.md)).
- **List rows name the customer.** `listSubscriptions` and
  `findExpiringSubscriptions` return `SubscriptionListRow` (`customerName`,
  `customerKind`, one batched read per page, `withCustomerRefs`), so the
  Subscriptions table and the AI tools show a name, never the id.
- **Card spot.** The subscription page renders `cpq.subscription.detail:cards`
  after its details and pricing cards with `{ recordId, record, reload }`; a
  widget renders one full-width card (`rounded-lg border bg-card p-4`). The
  billing connector's "Billing account" card lives there. The spot id is a
  public contract (changeset + `MIGRATION.md`).

## Common tasks

### Add a subscription status

1. Add it to `INVENTORY_SUBSCRIPTION_STATUSES` and
   `INVENTORY_SUBSCRIPTION_TRANSITIONS` (and the item list if items share
   it), and for an operator action `lib/subscriptionStatusActions.ts`;
   extend `services/__tests__/types.test.ts`.
2. Update the badge (`components/statusMaps.ts`), the label
   (`backend/cpq/inventory/shared.tsx`) and the detail page's
   `ALLOWED_TRANSITIONS` (`subscriptions/[id]/page.tsx`).
3. If billing must react, emit a declared event after commit and update the
   connector in the same PR.

### Add an asset kind or asset rule

1. Extend the asset fields / validators.
2. Decide the creation rule in `cpqOrderService.createInventoryFromOrder`
   (and ARC mirroring if devices move with amendments).
3. Show it on `assets/[id]/page.tsx`.

### Show inventory on another page

Reuse the pattern of `widgets/injection/customer-inventory/widget.ts`
(injection slot + fetch from `api/inventory/customer/[customerId]/`). Do not
import the inventory service from outside CPQ.

## Required detail pages

| Entity | List | Detail |
|---|---|---|
| `CpqInventorySubscription` | `backend/cpq/inventory/page.tsx` | `backend/cpq/inventory/subscriptions/[id]/page.tsx`: items, assets, change history |
| `CpqInventorySubscriptionItem` | inline on subscription detail | inline |
| `CpqInventoryAsset` | inventory page assets tab | `backend/cpq/inventory/assets/[id]/page.tsx` |

## Tests

| Test file | Covers |
|---|---|
| `services/__tests__/cpqInventoryService.test.ts` | subscription / asset transitions, create, list, customer inventory |
| `services/__tests__/cpqInventoryService.arc.test.ts`, `arcAddedItems.test.ts` | ARC apply paths |
| `services/__tests__/types.test.ts` | inventory transition tables |
| `services/__tests__/cpqOrderService.test.ts` | creation on activation |
| `services/__tests__/subscriptionListCustomers.test.ts`, `sourceQuoteInternal.test.ts`, `lib/__tests__/changeLogFulfillment.test.ts` | list customer refs, internal source quote, grouped device history |
| `lib/__tests__/statusActionText.test.ts` | status texts, reason code labels and fallback |
| `api/__tests__/inventoryRouteErrors.test.ts` | route error shapes |
| `__integration__/TC-CPQ-ARC-*.spec.ts` | subscription page, Expiring filter, change history |
| `__integration__/TC-CPQ-029.spec.ts` | item stop label on the subscription page and the customer Inventory tab |

## Self-review checklist

- [ ] Inventory created only on activation paths
- [ ] Statuses / transitions only in `services/types.ts`; badge, label and detail page updated together
- [ ] Billing-relevant change emits a declared event after commit; connector updated
- [ ] Customer tab still renders after a shape change
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
