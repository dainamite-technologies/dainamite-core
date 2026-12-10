# CPQ: Dated Fulfillment Operations (installation date, device details at installation, dated amend, as-of status schedule)

**Date**: 2026-12-10
**Status**: Approved (2026-12-10, Kamil)
**Last synced with code**: not started (base: main ca0df5fa, cpq 1.5.0, connector 6.0.0)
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

## Changelog

| Date | Change |
|---|---|
| 2026-12-10 | Initial spec from the Walix Phase 1 register (UC-C1, C2, C5, C10) with the decisions of 2026-12-10 (CD1-CD6) |
