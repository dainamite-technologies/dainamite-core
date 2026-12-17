---
name: billing-item-schedules
description: "Billing Items in `@dainamite/billing` and how their dates and prices change over time: item create / update / delete / bulk create, `source_ref` idempotency, item types (one_time, recurring, usage) and rate shapes, bill start / end dates and the date guard, ending an item early and the required credit reason, change price from a date, charge timing and proration settings, net / gross price basis, own billing period per line, line status periods (paused / suspended / grace), price phases (trials, promotions, ramps), the item billing-state and status pills, and the service period printed on invoice lines. Load when a task touches `billing_items`, `billing_item_phases`, `billing_item_status_periods`, `/api/billing/items*`, `ItemForm`, `PhaseEditor`, or the account Items tab."
---

# Billing: Items, Dates and Price Changes

Read the parent [`billing`](../SKILL.md) skill first (invariants 3 and 11).
`BL` = `packages/billing/src/modules/billing`.

## Purpose

A Billing Item says what to charge, from when to when, at what price. This
sub-skill covers writing items and changing their schedule. The engine
that turns items into lines is in [`bill-runs`](../bill-runs/SKILL.md).

Own billing period per line, dated line status and price phases shipped in
billing 1.2.0 (PR #153) (operator manual:
[`manuals/billing-line-period-status-phases.md`](../../../../manuals/billing-line-period-status-phases.md),
API and engine notes at its end). CPQ feeds them through the connector
([`connector`](../connector/SKILL.md)).

## Canonical files

| Concern | File |
|---|---|
| Entity | `BL/data/entities.ts`: `BillingItem` (`bill_start_date`, `bill_end_date`, `billed_to_date`, `charge_timing`, `prorate`, `tax_rate`, `price_basis`, `rate_json`, `credit_reason`, `source_ref`, `billing_period_unit` / `billing_period_interval`, `phases_enabled`), `BillingItemPhase`, `BillingItemStatusPeriod` (`applied_from` / `applied_to` are engine-owned) |
| Validators | `BL/data/validators.ts` (item create / update / bulk / change price schemas) |
| Commands | `BL/commands/items.ts`: `billing.items.{create,update,delete,bulk_create,change_price}`; `BL/commands/itemStatusPeriods.ts`: `billing.items.status_periods.{create,update,delete,bulk_create}` (undoable) |
| Price phases: resolve, validate (max `MAX_PHASES_PER_ITEM = 12`), billed-day guard, remaining phases after a price change | `BL/lib/pricePhases.ts`, editor rows `BL/lib/phaseEditorRows.ts` |
| Status periods: overlap, charge behaviour, CPQ read-only (`isStatusWriteAllowed`) | `BL/lib/itemStatusPeriods.ts`, pills `BL/lib/itemStatusLabel.ts` |
| Loading phases / status periods per item (also the Bill Run chunk preload path) | `BL/lib/itemSchedules.ts` (`loadRecurringSchedules`) |
| Line pricing on the account or own grid, phase splits, no-charge days, status credits and re-charges | `BL/lib/servicePeriods.ts` (`computeRecurringLines`, shared with the prepaid period close) |
| Date guard (end not before start; `end = start - 1` means cancelled) | `BL/lib/itemDates.ts` |
| Change price from a date (end old item, copy with new price) | `BL/lib/itemPriceChange.ts` |
| Credit on early end: preview and required reason | `BL/lib/creditPreview.ts`, `BL/lib/creditReason.ts` |
| Billing-state pill (inactive, cancelled, metered, scheduled, awaiting_run, ...) | `BL/lib/itemBillingState.ts` |
| Service period on invoice lines (display) | `BL/lib/linePeriod.ts` |
| Net / gross amounts | `BL/lib/lineAmounts.ts`, `BL/lib/vat.ts` |
| Idempotency helper | `BL/lib/idempotency.ts` |
| Routes | `BL/api/items/route.ts`, `BL/api/items/bulk/route.ts`, `BL/api/items/change-price/route.ts`, `BL/api/items/status-periods/route.ts` (GET, POST, PUT, DELETE), `BL/api/items/status-periods/bulk/route.ts` (every recurring line of an account) |
| UI | `BL/backend/billing/items/` (list, `[id]`, `create`), `BL/components/ItemForm.tsx` (Rate and Billing settings sections), `ItemPriceField.tsx`, `PhaseEditor.tsx`, `ItemStatusDialog.tsx`, `ItemScheduleSections.tsx`, `ChangeItemPriceDialog.tsx`, `CreditReasonField.tsx`, `BL/components/account/` (account workspace tabs) |
| AI tools | `BL/ai-tools/items-usage-pack.ts` (`billing.list_items`, `billing.list_usage`), `BL/ai-tools/item-schedule-pack.ts` (`billing.list_item_status_periods`, `get_item_schedule`, `update_item_schedule`, `set_item_status`, `end_item_status`, `set_account_lines_status`) |

## Invariants

- **Idempotent create.** The same `(tenant_id, bill_account_id, source_ref)` returns the existing item with `deduplicated: true`. The unique index is the real guard. The connector relies on this.
- **Bulk create validates the whole batch with one parse.** One bad entry fails every item in the call. Callers (the connector) must filter before sending.
- **Dates.** An item may not end before it starts. The guard (`assertItemDates`) is checked in create, bulk and update and returns 422 `billing.item.end_before_start`. `end = start - 1` is allowed and means the item never bills.
- **Ending early credits billed days.** If a new end date credits days already billed in advance, a credit reason is required (422 `billing.item.credit_reason_required`). It is stored on the item and frozen into the credit line's `metadata.credit_reason` at bill time. A reason is `text` (operator words) or `code` (from the connector, rendered per document language).
- **Change price** ends the item the day before `effectiveDate` and creates a copy with the new price, in one transaction. The copy has **no** `source_ref`, because that key belongs to the integration that created the original. Not undoable; reverse it by editing both items. Nothing is billed twice: with `prorate` on, the engine credits the unused days.
- **Timing and proration** apply to recurring items only (`billing.item.charge_timing_recurring_only`). Defaults: `in_advance`, `prorate = true`.
- **Price basis.** `gross` keeps the typed gross exact on documents. Tiered usage rates must be net (422).
- **`tax_rate`** is filled from settings at create if omitted, then never looked up again.
- **Own billing period** (`billing_period_unit` + `billing_period_interval`; null = follow the account cycle) counts from the line's start, no stub. In advance it is invoiced on the bill date on or before each period start, in arrears on the first bill date after it ends; short periods on a longer account cycle are grouped into one line (quantity x price per period). It cannot change once the item is invoiced (`billing.item.billing_period_change_billed`).
- **Price phases** run back to back from the bill start, up to 12, and split a line on the exact date. Only days not yet invoiced can be re-priced (`billing.item.phase_edit_billed`, with `billedToDate`). Change price keeps the remaining phases on their dates; ending an item drops later phases.
- **Status periods** (paused / suspended / grace) never overlap on one line (`billing.item.status_period_overlap`), recurring lines only. Paused defaults to no charge, suspended and grace keep charging. A pause recorded after the days were billed in advance is credited on the next invoice; shortening it re-charges. `billed_to_date` stays the only double-billing guard; `applied_from` / `applied_to` make a late pause credit once. The accounts list counts and filters live items suspended today (`suspended`, `suspended_items`, parent skill invariant 17), so the status-period commands (and their undo) and every item write also clear the `billing.account` list cache.
- **CPQ lines are read-only.** An item with a `subscription_id` accepts status writes only with a system context (`auth: null`, the connector); billing UI and REST callers are refused (`billing.item.status_period_read_only`).
- **Line period display** comes only from the `service_period_start/end` columns. Prorated and credit lines also carry dates in their description, written at post time.

## Traps

- `charge_timing` and `prorate` can be changed after an item was billed, and the engine reads the current values. See [`bill-runs`](../bill-runs/SKILL.md) traps.
- Item deletes are soft deletes. The engine and lists must filter `deleted_at`.
- The billing-state pill is computed from today's date. Tests must pin the date.
- A `prorate` change on an invoiced item is still accepted, and status-period credits work out the uncharged days from the CURRENT grid and flag (lessons, "Billing"). Guard it before relying on late pauses on such items.
- The connector refuses a CPQ charge billing cannot hold (more than 12 phases, a period past every 24 months / 5 years) before the bulk write, because one bad entry fails the whole `bulk_create` (lessons, "Billing").

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/commands/itemsBulk.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/itemsUpdate.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/itemDates.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/itemPriceChange.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/itemBillingState.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/creditReason.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/creditPreview.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/linePeriod.test.ts
yarn test packages/billing/src/modules/billing/__tests__/validators.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/itemPhasesPeriod.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/itemStatusPeriods.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/servicePeriodsFlex.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/servicePeriodsStatusCredits.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/invoiceWriterFlex.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/itemSchedules.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/itemStatusLabel.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/phaseEditorRows.test.ts
```

Integration: `TC-BILL-002` (create and bulk create), `TC-BILL-013` (gross
basis), `TC-CONN-001` (CPQ phases, own annual period, line status, terminate,
Bill Run). The change-price flow has no Playwright test.

## Related docs

- [`.ai/specs/2026-11-26-billing-line-period-and-status.md`](../../../specs/2026-11-26-billing-line-period-and-status.md), [`.ai/specs/2026-11-26-billing-price-phases-ramp-deals.md`](../../../specs/2026-11-26-billing-price-phases-ramp-deals.md) (merged in PR #153, billing 1.2.0)
- [`manuals/billing-line-period-status-phases.md`](../../../../manuals/billing-line-period-status-phases.md)
- [`.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../../specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md) (Part 2: item date guard, credit reason)
- [`.ai/specs/2026-11-15-billing-operator-feedback.md`](../../../specs/2026-11-15-billing-operator-feedback.md) (F2 / F3 rate entry, net / gross)
- [`.ai/specs/2026-11-14-billing-cycle-semantics.md`](../../../specs/2026-11-14-billing-cycle-semantics.md) (charge timing, proration)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Credit reason + item date guard" section
