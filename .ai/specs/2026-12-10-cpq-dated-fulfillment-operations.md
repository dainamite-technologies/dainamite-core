# CPQ: Dated Fulfillment Operations (installation date, device details at installation, dated amend, as-of status schedule)

**Date**: 2026-12-10
**Status**: Implemented (approved 2026-12-10, Kamil)
**Last synced with code**: 2026-12-10, feat/prepaid-funding-and-dated-cpq (Phase 1 in 8926d907, Phase 2 in c56a7adb, Phase 3 in 286a9be4, Phase 4 in 3818b1cc, Phase 4 follow-up uncommitted; base: main ca0df5fa, cpq 1.5.0, connector 6.0.0)
**Package**: `@dainamite/cpq` (+ `@dainamite/cpq-billing-connector`: one guard and one subscriber read)
**Jira**: none
**Related**:
- [XD-215 customer inventory](../../specs/implementation/xd-215-customer-inventory.md): subscriptions, items, assets, status actions
- [Line period and status](2026-11-26-billing-line-period-and-status.md): D6, status actions come from the CPQ subscription
- [Connector order billing setup](2026-11-15-cpq-billing-connector-order-billing-setup.md)
- Sibling spec: [Billing prepaid funding lifecycle](2026-12-10-billing-prepaid-funding-lifecycle.md)
- Driver: Walix BSS Phase 1 App Spec and upstream change register (project-walix PR #4), items UC-C1, UC-C2, UC-C5, UC-C10

---

## TLDR

**Key points:**
- Field services (an ISP installing internet at a home) happen **after** the sale and are entered **after** they happen. CPQ today stamps "now" on activation and amendments, captures device details only at sale, and runs the status schedule only for the real date.
- This spec adds dates and fulfillment data chosen by the operator, all optional and backward compatible:
  1. **Activate an order with an installation date**, and optionally activate the subscription in the same step (UC-C1).
  2. **Device details captured at installation** on assets: a third attribute resolution time, plus unique and searchable attributes (UC-C2).
  3. **Amend with an effective date** chosen by the operator, and the performer recorded on every ARC change log (UC-C5).
  4. **Status schedule as of a date**, and a configurable daily time (UC-C10).
- A small **CPQ settings** record holds the two organization options these need: `allowFutureProcessingDates` and `statusScheduleTime`.

**Out of scope:**
- Anything about money: funding, suspension rules, reservation. Billing reports funding (sibling spec); the app maps it to CPQ status actions.
- An upper bound for the amend date tied to billing periods. CPQ does not know billing periods; the app guard enforces it.
- Device swap and assignment history (UC-C9, later).

---

## Decisions

| # | Decision | Source |
|---|---|---|
| CD1 | CPQ gets its **own** `CpqSettings` (one row per organization) instead of reading billing settings. CPQ and billing are separate packages joined only by the connector. | Walix Q1 |
| CD2 | `allowFutureProcessingDates` (default `false`): without it, every operator-chosen date in this spec must be <= today (UTC). | register UC-C1/C5/C10 |
| CD3 | The amend effective date must be >= the processing date (today, or a future date with CD2) and >= the start date of each affected subscription item. **No backdating.** CPQ sets no upper bound. | Walix N5 (decided: from the processing date) |
| CD4 | `statusScheduleTime` (HH:MM UTC, default `00:15`, today's cron) is per organization; saving it re-registers the schedule. | register UC-C10, Walix Q2 (Walix sets 05:15) |
| CD5 | Fulfillment-time attribute values are captured on the **asset**, never on the sale line. Design-time and run-time values on the asset stay as copied at sale. | register UC-C2 |
| CD6 | The activation date replaces "today" everywhere activation stamps a date: `activatedAt`, the event's `activationDate`, the subscription's `activatedAt` when activated in the same step, and the connector's activation guard. | register UC-C1 |

---

## 1. Problem Statement

- **Activation is "now".** The activate route reads no body (`api/orders/[orderId]/activate/route.ts:37-38`); `activatedAt = new Date()` (`services/cpqOrderService.ts:444`) and the event's `activationDate` is today (`:1365`). An installation done on 5 Dec and entered on 9 Dec starts billing on 9 Dec.
- **The subscription stays `pending`.** Order activation creates it `pending` (`services/cpqInventoryService.ts:478,504`) and nothing moves it; the operator needs a second action (lesson 2026-11-27).
- **Device details only at sale.** Asset `configuration` is copied from the sale line's run-time values (`cpqInventoryService.ts:2159-2177`). `updateAsset` cannot change it (`:1298-1314`). The resolution time is `design_time` or `run_time` (`data/validators.ts:152`). No attribute can be unique, and assets cannot be searched by attribute value (`api/inventory/assets/route.ts:20-62`).
- **Amend is "now", with no author.** Every change log stamps `effectiveAt: new Date()` (`cpqInventoryService.ts:2381`) and ARC rows carry `performedByUserId: null` (`cpqOrderService.ts:557,571,599,625`). The amended event says so: "No operator-chosen amend date today" (`:1519`). The connector already honors `payload.effectiveDate` (`cpq-subscription-amended.ts:74-108`).
- **Status schedule is "today".** `applyDueStatusChanges(scope, today = todayIso())` (`cpqInventoryService.ts:898`); the worker and the CLI (`cli.ts:133-155`) never pass a date, and the cron is fixed at `15 0 * * *` UTC (`setup.ts:31`).
- **No CPQ settings exist** (no entity, route or page).

## 2. Business rules

### 2.1 Settings (CD1, CD2, CD4)

1. `CpqSettings`: `allowFutureProcessingDates` (false), `statusScheduleTime` ('00:15'). Read through a getter that creates the row with defaults, like `getBillingSettings`.

### 2.2 Activate with an installation date (UC-C1)

2. The activate call takes an optional body `{ activationDate?, activateSubscription?, fulfillmentValues? }`. Without a body, behavior is unchanged.
3. `activationDate` must be >= the order's creation date and <= today (or later with CD2). It sets `orderConfig.activatedAt`, the event's `activationDate`, and (with `activateSubscription`) the subscription's and items' `activatedAt`.
4. `activateSubscription: true` moves the new subscription and its items `pending -> active` in the same transaction (new sales only; ARC orders already act on an active subscription).
5. Mutation guards receive `activationDate` in their payload. The connector guard `activation-before-billing-start` compares the bill start with `activationDate` instead of today (`cpq-billing-connector/data/guards.ts:59-90`).

### 2.3 Device details at installation (UC-C2)

6. Attribute `resolutionTime` gains `fulfillment_time`, allowed only on assetizable specifications. These attributes are not asked at sale.
7. Values are captured (a) in the activate body, `fulfillmentValues: { [orderLineId]: { [attributeKey]: value } }`, for the assets it creates, and (b) later through the asset update, which accepts a `configuration` patch limited to `fulfillment_time` keys. Each capture writes a change-log entry.
8. Values are validated against the attribute definition (type, options, required at fulfillment). A required fulfillment attribute missing at activation refuses the activation; nothing is created.
9. Attribute flags: `isUnique` (unique among the organization's live assets for that attribute key) and `isSearchable` (asset list filter by value). Returned or cancelled assets free their unique values. A duplicate is refused naming the asset and subscription that hold the value.

### 2.4 Amend with an effective date (UC-C5)

10. Amend quotes and orders carry an optional `effectiveDate` (CD3). Without it, behavior is unchanged (today).
11. The amend activation uses it as the change log's `effectiveAt`, and the amended event carries it as `effectiveDate`.
12. Every ARC change-log row (amend, cancel, renew, merge) records `performedByUserId` from the authenticated user, and `performedAt`.

### 2.5 Status schedule as of a date (UC-C10)

13. `applyDueStatusChanges` takes an `asOfDate`. The CLI gets `--as-of YYYY-MM-DD`; a new API trigger runs it for the caller's organization. A date after today needs CD2.
14. The daily job runs at `statusScheduleTime` for each organization (CD4).

## 3. User stories

- **Operator** activates an installation done on 5 Dec on 9 Dec, with the ONT serial, and the subscription is active since 5 Dec and billed from 5 Dec (2.2, 2.3).
- **Operator** is told the serial is already installed elsewhere, and nothing is activated (2.3).
- **Support** finds the subscription of a device by its serial (2.3).
- **Operator** upgrades a plan effective 20 Dec; the change log names them (2.4).
- **Demo operator** applies the suspensions scheduled for 6 Jan on demand (2.5).

## 4. Data models

Migrations are hand-written in `packages/cpq/src/modules/cpq/migrations/` and the snapshot `.snapshot-open-mercato.json` is updated with them.

- **`CpqSettings`** (new, table `cpq_settings`): `id`, `tenant_id`, `organization_id` (unique), `allow_future_processing_dates` boolean false, `status_schedule_time` text '00:15', `created_at`, `updated_at`.
- **`CpqProductAttribute`**: `resolution_time` accepts `fulfillment_time`; new `is_unique` boolean false, `is_searchable` boolean false.
- **`CpqAssetAttributeValue`** (new, table `cpq_asset_attribute_values`): `id`, `tenant_id`, `organization_id`, `asset_id`, `attribute_key`, `value_normalized`, `is_unique` boolean, `released_at` null, `created_at`. Partial unique index on (`organization_id`, `attribute_key`, `value_normalized`) where `is_unique` and `released_at is null`; index for search. Written only for unique or searchable attributes.
- **`CpqQuoteConfiguration`** and **`CpqOrderConfiguration`**: `arc_effective_date` date null.
- Change log rows: `performed_by_user_id` already exists; `performed_at` timestamptz null (new).

## 5. API contracts

Every route exports `openApi`, authorizes with `requireFeatures`, and ships its AI tool. Refusals use coded errors (`CpqCatalogRuleError` / `OrderError` with `code` and `params`) and i18n keys in `i18n/{en,de,es,pl}.json`.

| Route | Change | Feature |
|---|---|---|
| `GET/PUT /api/cpq/settings` (new) | `{ allowFutureProcessingDates, statusScheduleTime }`; PUT re-registers the schedule | `cpq.settings.view` / `cpq.settings.manage` (new) |
| `POST /api/cpq/orders/{orderId}/activate` | optional body `{ activationDate?, activateSubscription?, fulfillmentValues? }`; `422` codes `cpq.order.activation_date_out_of_range`, `cpq.asset.attribute_value_taken`, `cpq.asset.fulfillment_value_required` | `cpq.orders.manage` |
| `PUT /api/cpq/inventory/assets/{id}` (existing update) | + `configuration` patch (fulfillment keys only) | `cpq.inventory.manage` |
| `GET /api/cpq/inventory/assets` | + `attributeKey` + `attributeValue` filter (searchable attributes) | `cpq.inventory.view` |
| `POST /api/cpq/quotes/from-subscription`, amend quote update | + `effectiveDate` for `type: amend`; `422 cpq.arc.effective_date_out_of_range` | `cpq.arc.amend.manage` |
| `POST /api/cpq/inventory/status-schedule/run` (new) | `{ asOfDate? }` → `{ applied, expired }` | `cpq.inventory.manage` |
| Product attribute create/update | + `fulfillment_time`, `isUnique`, `isSearchable` | unchanged |

**CLI:** `mercato cpq status-schedule --run [--as-of YYYY-MM-DD]`.

**Events:** `cpq.subscription.activated.activationDate` carries the chosen date (value semantics only, same field). `cpq.subscription.amended.effectiveDate` carries the chosen date. No new event; the asset capture writes a change log.

**Connector:** `activation-before-billing-start` reads `activationDate` from the guard payload (rule 5). The activated subscriber already uses `payload.activationDate` (`cpq-subscription-activated.ts:188`) and the amended subscriber `payload.effectiveDate`.

## 6. Implementation plan

Unit tests next to the code (`__tests__/`); API integration tests `__integration__/TC-CPQ-0xx.spec.ts` and `TC-CONN-0xx.spec.ts`.

### Phase 1: Settings + status schedule as of a date (UC-C10), 2 commits
1. `CpqSettings` entity, migration, getter, route, settings page (CrudForm), ACL, i18n, AI tool.
2. `asOfDate` through `applyDueStatusChanges`, CLI `--as-of`, run route; schedule registration from `statusScheduleTime`. Tests: with `--as-of 2027-01-06`, a suspension scheduled from 6 Jan is applied; a future date without the flag is refused.

### Phase 2: Activate with an installation date (UC-C1), 2 commits
1. Activate body, bounds, `activatedAt` and event date, `activateSubscription`; guard payload. Tests: activating on 9 Dec with `activationDate` 5 Dec gives an active subscription since 5 Dec; no body behaves as today.
2. Connector guard uses `activationDate`. Test: TC-CONN case with a backdated activation and bill start on the same day.

### Phase 3: Device details at installation (UC-C2), 3 commits
1. `fulfillment_time`, `isUnique`, `isSearchable` on attributes (validators, product UI); `CpqAssetAttributeValue` + migration.
2. Capture in the activate body and in the asset update, validation, change log, unique enforcement under the existing locking rules (lesson 2026-12-02). Tests: serial `ZTEG1234` stored on the ONT asset; a second activation with the same serial is refused and activates nothing.
3. Asset list filter and asset page display. Test: searching by `ZTEG1234` finds the asset.

### Phase 4: Amend with an effective date (UC-C5), 2 commits
1. `effectiveDate` on amend quote and order, bounds (CD3), used as `effectiveAt` and in the event. Test: an upgrade effective 20 Dec reaches the connector as old line to 19 Dec, new line from 20 Dec.
2. `performedByUserId` / `performedAt` on every ARC change log; change-log UI shows the operator.

## 7. Risks

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| A backdated activation creates assets with today's `purchaseDate` | Low | Use `activationDate` for `purchaseDate` too | none |
| Future-dated amend changes CPQ items now while billing switches later | Medium | CPQ keeps today's item replacement at activation; only `effectiveAt` and the event date move; documented in the manual | The subscription page shows the new plan before its effective date |
| Unique values race between two activations | Medium | Partial unique index is the final guard; the service check gives the coded error | none |
| Re-registering the schedule leaves a stale row | Low | Stable schedule id per organization (`setup.ts:9`), updated in place | none |

## Design addendum after impact analysis (2026-12-10)

These rules complete the spec and win over the sections above where they differ.

| # | Gap | Rule |
|---|---|---|
| CA1 | Activation saves several times and opens no transaction, so "nothing is activated" on a refusal cannot hold | Phase 2 wraps `activateOrder` (inventory creation, assets, status move, fulfillment values) in one `em.transactional`. Events are emitted after the commit, as today. |
| CA2 | The connector guard `activation-before-billing-start` only checks amend and cancel orders (`lib/earliestActivation.ts:20-27`), so passing `activationDate` for new sales changes nothing | Rule 5 moves to Phase 4: the guard payload carries the amend `effectiveDate`, and the guard compares against it instead of today. New sales need no connector change. |
| CA3 | The asset update route is `PUT /api/cpq/inventory/assets` with the id in the body | Section 5 means that route. |
| CA4 | `applyDueStatusChanges` already takes a date and returns `{ subscriptions, items }` | Phase 1 passes `asOfDate` through and keeps the return shape; the new run route returns the same counts. |

## Implementation Status

| Phase | Status | Notes |
|---|---|---|
| Phase 1: Settings + status schedule as of a date (UC-C10) | Done (2026-12-10, feat/prepaid-funding-and-dated-cpq); integration test `TC-CPQ-018` | `CpqSettings`, `GET/PUT /api/cpq/settings`, `/backend/config/cpq`, `POST /api/cpq/inventory/status-schedule/run`, CLI `--as-of`, schedule at `statusScheduleTime`, AI tools `cpq.get_settings`, `cpq.update_settings`, `cpq.run_status_schedule` |
| Phase 2: Activate with an installation date (UC-C1) | Done (2026-12-10, feat/prepaid-funding-and-dated-cpq; step 2, the connector guard, moved to Phase 4 by CA2); integration test `TC-CPQ-019` | Activate body `{ activationDate?, activateSubscription? }`, 422 `cpq.order.activation_date_out_of_range`, one transaction for the whole activation (CA1), `activationDate` in the guard payload, activation dialog on `/backend/cpq/orders/{id}` |
| Phase 3: Device details at installation (UC-C2) | Done (2026-12-10, feat/prepaid-funding-and-dated-cpq); integration test `TC-CPQ-020` | `fulfillment_time`, `isUnique`, `isSearchable` on attributes (400 `cpq.attribute.fulfillment_time_not_assetizable`, `cpq.attribute.flags_not_supported`), `CpqAssetAttributeValue` + `Migration20261210100000_cpq_fulfillment_attributes`, activate body `fulfillmentValues` inside the activation transaction, `configuration` patch on `PUT /api/cpq/inventory/assets`, 422 `cpq.asset.fulfillment_value_required`, `cpq.asset.fulfillment_value_invalid`, `cpq.asset.attribute_value_taken`, change-log type `fulfillment`, asset list `attributeKey` + `attributeValue` filter (also in `cpq.list_assets`), device fields in the activation dialog, Device details on the asset page, flags on the specification page |
| Phase 4: Amend with an effective date (UC-C5) | Done (2026-12-10, feat/prepaid-funding-and-dated-cpq); integration tests `TC-CPQ-021`, `TC-CONN-002` | `arc_effective_date` on quote and order configurations, `performed_at` on change logs (`Migration20261210110000_cpq_arc_effective_date`), `effectiveDate` on `POST /api/cpq/quotes/from-subscription` (amend only), new `POST /api/cpq/quotes/{quoteId}/amend-meta`, 422 `cpq.arc.effective_date_out_of_range`, checked again at activation, the date as the amend change log's `effectiveAt` and the amended event's `effectiveDate`, performer and `performedAt` on every change log the activation writes, `performedByName` / `performedByEmail` on the change-log API, guard payload `effectiveDate`, connector guard compares it (CA2), Effective date step in the ARC drawer, effective date on the quote banner and the activation dialog, performer in Change History; follow-up: `effectiveDate` override on the activate body (amend only) with a date field in the activation dialog, Billing tab hint on the effective date |

## As-built notes

- **Phase 1, settings row (rule 1, section 4).** `cpq_settings` also has `deleted_at` (package convention); the one-row-per-organization rule is the partial unique index `cpq_settings_org_uq` on (`tenant_id`, `organization_id`) where `deleted_at is null`, which the getter's `INSERT ... ON CONFLICT DO NOTHING` relies on (`lib/cpqSettings.ts`, `getCpqSettings`). `setup.seedDefaults` creates the row for every new organization.
- **Phase 1, settings write.** `PUT /api/cpq/settings` writes the entity directly in the route (no command, no undo), like a configuration toggle; it is a partial update with `cpqSettingsPatchSchema` (strict). A `statusScheduleTime` in the body re-registers the schedule first (same stable id, updated in place, CD4); when the scheduler refuses the row the route answers 422 `cpq.settings.schedule_rejected` and saves nothing. Without the scheduler module the time is saved (`capabilities.scheduler: false` tells the UI). Features `cpq.settings.view` / `cpq.settings.manage` are granted to `admin` only.
- **Phase 1, run route (rule 13, CA4).** `POST /api/cpq/inventory/status-schedule/run` returns `{ asOfDate, subscriptions, items }` (the counts of `applyDueStatusChanges`, plus the day it ran as of), not `{ applied, expired }`. The future-date check (CD2) lives in `lib/statusScheduleRun.ts` (`runStatusScheduleAsOf`), shared by the route and the CLI; the refusal is a `CpqCatalogRuleError` with code `cpq.status_schedule.future_not_allowed`, status 422 and params `{ date, today }`. The settings are read only when the day is after today. The daily worker still passes no date.
- **Phase 1, CLI.** `mercato cpq status-schedule --run --as-of YYYY-MM-DD`; `--as-of` without `--run` is refused. Each organization is registered at its own `statusScheduleTime`, and a refusal for one organization does not stop the others (exit code 1).
- **Phase 1, AI tools.** `cpq.get_settings` (read), `cpq.update_settings` and `cpq.run_status_schedule` (approval card) are on `cpq.quoting_assistant`, which allowlists every CPQ tool except the catalog writes; each tool keeps its own feature check (`cpq.settings.*`, `cpq.inventory.manage`).
- **Phase 1, not built.** No backoffice button to run the status schedule as of a day (API, CLI and AI tool only), so `cpq.status_schedule.future_not_allowed` has no i18n key yet: the English `error` names it for API and AI callers. Add the key with the first UI that calls the route.
- **Phase 2, bounds (rule 3, CD2).** `lib/activationDate.ts` (`resolveActivationDate`). The lower bound "order's creation date" is the UTC day of `CpqOrderConfiguration.createdAt` (set at conversion, the same moment as the sales order); the order date itself is allowed. Both bounds answer one code, `cpq.order.activation_date_out_of_range` (422, `CpqCatalogRuleError`), with params `{ activationDate, orderDate, today, reason }` and `reason` `before_order_date` or `after_today`; the future check does not reuse `cpq.status_schedule.future_not_allowed`, because section 5 names one code for this route. The settings are read only for a day after today. The date is checked before anything is written, right after the order status check.
- **Phase 2, what the date stamps (CD6).** Default (no date): `activatedAt` is now and every day is today (UTC), as before. A chosen date stamps `activatedAt` at midnight UTC of that day (now when it is today), the event's `activationDate`, the new assets' `purchaseDate` (risk table) and, with `activateSubscription`, the subscription's `activatedAt`. Not moved: the sales order's `placedAt` (when the order was placed in the system, still the real time), the event's `timestamp` (emission time), and the subscription and item `startDate` (from the order lines, as before). Subscription items have no `activatedAt` column, so rule 3's "items' `activatedAt`" means their status only: no schema change in this phase.
- **Phase 2, activate subscription (rule 4).** `activateSubscription: true` calls `transitionSubscriptionStatus(id, 'active', scope, { activatedAt })` inside the activation transaction: the subscription, its items and its non-retired assets become active, exactly like the separate pending to active move (no event, as before). It is silently ignored for ARC orders and for a new sale that creates no subscription (nothing billable and no device). On ARC orders `activationDate` only stamps the order's `activatedAt`; the ARC change logs keep today until Phase 4 adds the amend `effectiveDate`.
- **Phase 2, transaction (CA1).** `activateOrder` runs its writes in `em.transactional(..., { clear: true })` on a service bound to the transaction (`boundTo`, with `DefaultCpqInventoryService.withEntityManager`), so subscription, items, assets, ARC primitives, status moves and the order update commit or roll back together. Cache invalidation and every lifecycle event run after the commit, from the outer service. The proof is a unit test with a mocked transaction (no database in the unit suite): a refusal from `createAsset` after the subscription was created rejects the transaction callback, the outer EntityManager sees no write, and nothing is emitted.
- **Phase 2, API.** The body is parsed with `cpqOrderActivateSchema` (not strict: unknown keys are ignored, as the route ignored the whole body before); a malformed date or invalid JSON answers 400 before guards run. The guard payload carries `activationDate` only when one is sent (rule 5; the connector guard reads it in Phase 4, CA2).
- **Phase 2, AI tool.** None: order activation is deliberately not an AI tool (`ai-tools/orders-pack.ts`: activation materializes inventory and is an operator decision), so no tool was added or changed.
- **Phase 2, UI.** The Activate button on the order page opens `ActivateOrderDialog`: the activation date (default the operator's today, `min` the order date) and, for new sales, "Activate the subscription now" (off by default). The date is sent only when changed from the default, so an unchanged dialog activates on the server's today (no local versus UTC mismatch). Refusals of the date are shown translated (`lib/activationDateText.ts`).

- **Phase 3, attribute rules (rules 6, 9).** `services/assetFulfillment.ts` (`assertAttributeFulfillmentConfig`), called by the attribute create and update routes. `fulfillment_time` needs an assetizable specification: 400 `cpq.attribute.fulfillment_time_not_assetizable`. `isUnique` and `isSearchable` are allowed only on `fulfillment_time` attributes of type text, number, select, enum or reference (values that normalize to one string): 400 `cpq.attribute.flags_not_supported` with params `{ reason: 'not_fulfillment_time' | 'attribute_type', attributeType? }`. Status 400, not 422, because these are definition errors like the other attribute validations. An update is checked only when it changes the specification, resolution time, type or a flag. Turning a flag on later does not backfill the index: only values captured afterwards are indexed.
- **Phase 3, capture at activation (rules 7a, 8).** `createInventoryFromOrder` calls `captureFulfillmentValues(asset, fulfillmentValues[orderLineId] ?? {}, scope, { requireAll: true, ... })` for every asset it creates, inside the Phase 2 transaction, so a required fulfillment attribute is enforced even when the body has no `fulfillmentValues`; a refusal rolls back the whole activation and nothing is emitted. Keys of `fulfillmentValues` that are not order lines creating an asset are refused before any write: 422 `cpq.asset.fulfillment_value_invalid` with `reason: 'not_asset_line'`. ARC orders (amend, renew, cancel) do not capture at activation: a non-empty `fulfillmentValues` is refused the same way, and devices added by an amendment get their details through the asset update. One order line creates one asset (with the line quantity), so the values of a line belong to that one asset.
- **Phase 3, validation (rule 8).** `planFulfillmentCapture` accepts only active `fulfillment_time` attributes of the asset's specification (otherwise `cpq.asset.fulfillment_value_invalid`, `reason: 'not_fulfillment_attribute'`), runs the catalog value checks of V-OFF-4 (`checkValueType`, `checkNumberConstraints`) and the static options (failures `reason: 'check'` with the check's params), trims strings and turns number strings into numbers. Dynamic option sources are not resolved at fulfillment (static options only). A missing required value answers 422 `cpq.asset.fulfillment_value_required` with params `{ attributeKey, attributeName, assetName, orderLineId? }`. The code `cpq.asset.fulfillment_value_invalid` is not named in section 5; it was added because section 5 has no code for a wrong value.
- **Phase 3, asset update (rule 7b).** The existing route is `PUT /api/cpq/inventory/assets` with the id in the body (section 5 writes `/assets/{id}`); it accepts `configuration` (fulfillment keys only), and the other fields and the capture run in one transaction. `null` or an empty value clears an optional value; clearing a required one is refused with `cpq.asset.fulfillment_value_required`; other required values that are still empty are not enforced on update (the device may have been activated before the attribute existed). The change log's `performedByUserId` is the authenticated actor; at activation it stays null until Phase 4 adds `performed_at` and the actor.
- **Phase 3, uniqueness (rule 9).** Values are normalized (trimmed, lower-cased; numbers by value), so uniqueness and search are case-insensitive. The scope is the organization plus the attribute code, across specifications. Under `pg_advisory_xact_lock(hashtextextended('cpq-asset-attr:<org>:<key>:<value>', 0))` taken in sorted order (lesson 2026-12-02), the capture releases the asset's own previous rows for the changed keys, then looks for a row held by another asset: if that asset is live (pending, delivered or active, not deleted) the capture is refused with 422 `cpq.asset.attribute_value_taken` and params `{ attributeKey, attributeName, value, assetId, assetCode, assetName, subscriptionId, subscriptionCode, subscriptionName }` (a concurrent claim caught by the index has only the first three); otherwise the old row gets `released_at` and the new asset claims the value. So freeing is lazy: a returned, cancelled or deleted asset keeps its row until another asset claims the value, and no status path was touched. The partial unique index is the last guard; a unique violation from a concurrent claim maps to the same code.
- **Phase 3, index and search.** `cpq_asset_attribute_values` gets rows only for unique or searchable attributes (one row per asset and attribute, `is_unique` copied from the attribute). `GET /api/cpq/inventory/assets?attributeKey=&attributeValue=` matches the normalized value exactly among rows without `released_at` (at most 500 assets per value); `attributeValue` alone searches every attribute, `attributeKey` alone lists the assets that have a current value for it. The free-text `search` also matches indexed values exactly. A returned device stays findable until its value is claimed again.
- **Phase 3, change log.** One `CpqSubscriptionChangeLog` row of the new type `fulfillment` per capture that changes something, on the asset's subscription (assets without a subscription log nothing). `sourceOrderId` is null because the `(sourceOrderId, subscriptionId)` unique index already holds the activation's `created` row; the order id, order line, asset and every changed key with previous and new value are in `lineChanges`. The subscription's `lastChangeLogId` is not moved. The subscription page shows these rows as "Device details".
- **Phase 3, not covered.** Manual asset creation (`POST /api/cpq/inventory/assets`) neither validates nor indexes `configuration`, as before. No AI write tool: activation is not an AI tool (Phase 2) and no asset update tool exists; `cpq.list_assets` gained `attributeKey` and `attributeValue`. The plan's cases (serial `ZTEG1234` stored, second activation refused and nothing activated, search finds it) are covered by unit tests with a mocked transaction and EntityManager, and against the real database by `TC-CPQ-020` (see the integration tests note below).
- **Phase 3, UI.** The activation dialog shows a Device details block per order line that creates an asset with active fulfillment attributes (loaded from the line's specification) and keeps Activate disabled while a required value is empty. The asset page shows Device details (the fulfillment attributes, kept out of the Configuration list) with an Edit dialog that sends the `configuration` patch. The specification page offers the `fulfillment_time` resolution only for assetizable specifications and shows Unique and Searchable for it; leaving `fulfillment_time` resets both flags.

- **Phase 4, bounds (rule 10, CD2, CD3).** `lib/arcEffectiveDate.ts` (`assertAmendEffectiveDateAllowed`). The processing date is today (UTC), or the order's activation date when that is a later day (a future activation with CD2); a backdated activation date does not lower it. The date must be on or after the processing date and, after today, needs `allowFutureProcessingDates` (CD2 taken literally: without the flag only today is accepted, which is the same as no date). Every refusal is one code, 422 `cpq.arc.effective_date_out_of_range` (`CpqCatalogRuleError`), with params `{ effectiveDate, reason, processingDate?, today, subscriptionId?, subscriptionCode?, subscriptionStartDate? }` and `reason` `before_processing_date`, `after_today` or `before_subscription_start`. The settings are read only for a day after today. The date is checked when it is set (from-subscription, amend-meta: processing date today) and again at activation, before any ARC write, so a date that went stale between quote and activation refuses the activation and nothing changes.
- **Phase 4, item start (CD3).** CPQ subscription items have no start-date column, so "on or after the start date of each affected subscription item" is enforced as on or after the `startDate` of every target subscription (the start of the items sold with it; a null start is skipped). Items added by an earlier amendment have no CPQ start of their own; their billing start is covered by the connector guard, which now compares the effective date with the bill start of the target subscriptions (CA2).
- **Phase 4, API (section 5).** "Amend quote update" is a new route, `POST /api/cpq/quotes/{quoteId}/amend-meta` `{ effectiveDate: 'YYYY-MM-DD' | null }` with `cpq.arc.amend.manage`, the same shape as `cancel-meta` and `merge-meta` (editable amend quotes only, otherwise 409; `null` clears). `POST /api/cpq/quotes/from-subscription` keeps its feature `cpq.quotes.manage` (unchanged authorization, not `cpq.arc.amend.manage` as section 5 lists) and accepts `effectiveDate` for `type: amend` only (400 otherwise). The quote result and the order result carry `arcEffectiveDate` (`YYYY-MM-DD` or null). `handleArcError` now answers every coded `CpqCatalogRuleError` of the ARC routes with `{ error, code, params }`.
- **Phase 4, order.** Conversion copies the quote's date to `CpqOrderConfiguration.arc_effective_date` (amend quotes only; other types store null), and activation reads the order's value. Since the follow-up below, the activate body can replace it, so a stale date no longer needs a cancelled order and a new quote.
- **Phase 4 follow-up, date override at activation (approved by the product owner, 2026-12-10).** `POST /api/cpq/orders/{orderId}/activate` takes an optional `effectiveDate` (`YYYY-MM-DD` or `null`, `cpqOrderActivateSchema`) for amend orders. Omitted keeps the order's date (unchanged behavior); a date replaces it for this activation; `null` clears it (the amendment takes effect on the activation day, no bounds check and no settings read). The value goes through the same `assertAmendEffectiveDateAllowed` call as the order's date (same code and reasons, processing date = today or a later activation date) before any ARC write, and only once accepted is it stored on `CpqOrderConfiguration.arcEffectiveDate`, inside the activation transaction: a refusal activates nothing and keeps the order's date. It then stamps the change log's `effectiveAt`, the amended event's `effectiveDate` and the guard payload's `effectiveDate` (the route sends the override, or the order's date when none is sent; `null` sends none). A non-null `effectiveDate` on a new, renew or cancel order answers 400 `{ error: 'Validation error', details: { fieldErrors: { effectiveDate } } }` before the guards run (the route reads the quote type through `getActivationGuardContext`); the service refuses it too (`OrderError` 400) as defence in depth. `null` on such an order is ignored, like `from-subscription`, whose refine also only refuses a non-null date. The quote's own date is not changed (the quote is converted and no longer editable). The activation dialog of an amend order shows an "Effective date" field (`min` today or the later activation date) prefilled with the order's date, empty = the activation day; it sends `effectiveDate` only when the field differs from the order's date (empty sends `null`) and says when the prefilled date has passed.
- **Phase 4 follow-up, Billing tab hint (CA2).** `activationHintDate` compares the earliest billing start with the same day as the guard: the amend order's effective date when it has one, otherwise today (cancel orders and undated amendments). A dated amendment effective on or after the billing start shows no hint even when today is earlier; one effective before it shows the hint even when today is later, with its own message (`cpq_billing_connector.orderSetup.earliestEffectiveDate`). The order-setup view (`GET /api/cpq_billing_connector/order-setups/{orderId}`) adds `effectiveDate` from CPQ's order `arcEffectiveDate` (amend orders only, otherwise null; an older CPQ without the field gives null, so today, as before). The hint reflects the order's stored date, not a date typed in the activation dialog; the guard still decides on the date actually sent. The guard's dated refusal now says the date can be changed "on the quote or when activating".
- **Phase 4, what the date stamps (rule 11).** The amend change log's `effectiveAt` is midnight UTC of the chosen day (now when it is today or when no date is set, as before), and the `cpq.subscription.amended` event's `effectiveDate` is that day, so the connector ends the old lines the day before and starts the new ones on it (its amended subscriber already honors `payload.effectiveDate`). As the risk table says, the subscription items are still replaced at activation, and the order's `activatedAt` stays the activation moment. Renew, cancel and merge keep `effectiveAt` = now.
- **Phase 4, performer (rule 12).** The activate route passes `resolveAuditActor(ctx.auth)` (null for an API key without a user) as `performedByUserId`, recorded on every change log the activation writes: `created` (new sales), `fulfillment` (device details captured at activation, the Phase 3 gap), `amend`, `renew`, `cancel`, `merge-source` and `merge-result`. `createChangeLog` stamps `performedAt` = now on every new row, the status schedule's `status` rows included (their performer stays null: a system job). Rows written before the migration keep `performed_at` null. The change-log route adds `performedByName` and `performedByEmail` with one batched read of `auth` users in the tenant (`services/changeLogPerformers.ts`, no cross-module relation), so the UI and the AI tool show a name, not an id.
- **Phase 4, guard and connector (CA2, rule 5).** Before the guards run, the activate route reads the order's quote type and date (`getActivationGuardContext`) and adds `effectiveDate` to the guard payload for amend orders that have one (`{ action: 'activate', orderId, activationDate?, effectiveDate? }`; a missing order adds nothing and is answered 404 by the activation). The connector guard compares `payload.effectiveDate` (when it is a `YYYY-MM-DD` string) with the earliest billing start instead of today; cancel orders and undated amendments are still compared with today, and the new-sale `activationDate` is not read (CA2). A refusal of a dated amendment has the same code, `cpq_billing_connector.activation_before_billing_start`, plus `effectiveDate` in the body and its own message (`cpq_billing_connector.errors.effectiveDateBeforeBillingStart`). The Billing tab's "can be activated from" hint compares the same day since the follow-up below.
- **Phase 4, UI.** The ARC drawer has an "Effective date" step for amend quotes (empty = the activation day, `min` today; refusals translated by `lib/arcEffectiveDateText.ts`); the quote's ARC banner and the activation dialog of an amend order say when the amendment takes effect; the subscription's Change History shows the time it was performed, "by {name}" and, when the change takes effect on another day, "Effective {date}". The subscription page's Amend button still creates the quote without a date (the date is set in the drawer).
- **Phase 4, not built.** No AI write tool for amend-meta (the other ARC quote meta routes, cancel-meta and merge-meta, have none either); `cpq.get_subscription_change_log` returns the performer and `cpq.get_order` returns `arcEffectiveDate`. The plan's case (an upgrade effective 20 Dec reaches the connector with 20 Dec) is covered by unit tests on the activation (event `effectiveDate` 2026-12-20, `effectiveAt` midnight UTC) and on the guard; the connector's split at `effectiveDate - 1` is covered by its existing amended-subscriber tests. Integration tests: `TC-CPQ-021` and `TC-CONN-002` (see the note below).

- **Integration tests (API, written after Phase 4).** Numbering starts at `TC-CPQ-018`: `TC-CPQ-017` is reserved by the approved person-customers spec (`2026-11-15-cpq-person-customers.md`). Shared fixtures in `__integration__/_helpers/cpqDatedFixtures.ts`; dates are relative to the run day (UTC), and every test that needs a later day turns `allowFutureProcessingDates` on and restores the value it found. `TC-CPQ-018` (Phase 1): settings read, strict partial `PUT` (400 for a bad time or an unknown key), `statusScheduleTime` saved; a suspension scheduled from today + 3 stays pending on today's run, the run as of today + 3 answers 422 `cpq.status_schedule.future_not_allowed` without the flag and applies it with the flag. `TC-CPQ-019` (Phase 2): no body activates as before (subscription `pending`); 422 `cpq.order.activation_date_out_of_range` for yesterday (`before_order_date`) and for today + 3 without the flag (`after_today`), 400 for `effectiveDate` on a new sale, nothing activated; with the flag today + 3 and `activateSubscription` stamp the order and the subscription `activatedAt` at midnight UTC, the device `purchaseDate`, and the connector bills from that day. `TC-CPQ-020` (Phase 3): definition refusals (400 `fulfillment_time_not_assetizable`, `flags_not_supported`), 422 `fulfillment_value_required` and `fulfillment_value_invalid` (`not_asset_line`) with nothing activated, the trimmed serial on the asset and a `fulfillment` change log with the performer, a second sale with the same serial (other case) refused with 422 `cpq.asset.attribute_value_taken` naming the holder and activating nothing, search by `attributeKey` + `attributeValue`, `attributeValue` alone and `search`, a new serial through the asset update frees the old one for the second sale. `TC-CPQ-021` (Phase 4): `from-subscription` bounds (`before_processing_date`, `after_today`, 400 on renew), `amend-meta` set / refuse / clear, the order carries the quote's date, an activation override refused without the flag activates nothing and keeps the order's date, with the flag the override is stored and the amend change log has `effectiveAt` at midnight UTC, `performedByUserId` = the caller, `performedByEmail` and `performedAt`. `TC-CONN-002` (CA2): a sale activated on today + 10 bills from today + 10; an amendment dated today + 5 and the same amendment undated (`effectiveDate: null`) are refused by `activation-before-billing-start` (the dated refusal carries `effectiveDate`), the order-setup view reports the earliest activation and the order's date; an override of today + 10 activates while today is still before the billing start, and the added line bills from today + 10. The order date of a test order is the run day, so the "activated on 9 Dec, installed on 5 Dec" story cannot be replayed with a past date; the future date with the flag proves the same stamping. `cpq.subscription.activated` / `amended` events are not read directly (no API exposes them); their effect on the connector (billing start dates) is asserted.

## Changelog

| Date | Change |
|---|---|
| 2026-12-10 | Initial spec from the Walix Phase 1 register (UC-C1, C2, C5, C10) with the decisions of 2026-12-10 (CD1-CD6) |
| 2026-12-10 | Phase 1 implemented (settings, status schedule as of a date): status In progress, Implementation Status and As-built notes added |
| 2026-12-10 | Phase 2 implemented (activate with an installation date, one activation transaction): Implementation Status and As-built notes |
| 2026-12-10 | Phase 3 implemented (device details at installation, unique and searchable attribute values): Implementation Status and As-built notes |
| 2026-12-10 | Phase 4 implemented (amend with an effective date, performer on every change log, connector guard on the effective date): status Implemented, Implementation Status and As-built notes |
| 2026-12-10 | Phase 4 follow-up (approved by the product owner): `effectiveDate` override on the activate body for amend orders (stored on the order, same bounds, 400 for other types), date field in the activation dialog; the connector Billing tab hint compares a dated amendment on its effective date, like the guard. As-built notes updated |
| 2026-12-10 | API integration tests `TC-CPQ-018` to `TC-CPQ-021` and `TC-CONN-002` written for Phases 1 to 4; As-built notes updated |
