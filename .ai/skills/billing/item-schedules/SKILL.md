---
name: billing-item-schedules
description: "Billing Items in `@dainamite/billing` and how their dates and prices change over time: item create / update / delete / bulk create, `source_ref` idempotency, item types (one_time, recurring, usage) and rate shapes, bill start / end dates and the date guard, ending an item early and the required credit reason, change price from a date, charge timing and proration settings, net / gross price basis, the item billing-state pill, and the service period printed on invoice lines. Load when a task touches `billing_items`, `/api/billing/items*`, `ItemForm`, or the account Items tab."
---

# Billing: Items, Dates and Price Changes

Read the parent [`billing`](../SKILL.md) skill first (invariants 3 and 11).
`BL` = `packages/billing/src/modules/billing`.

## Purpose

A Billing Item says what to charge, from when to when, at what price. This
sub-skill covers writing items and changing their schedule. The engine
that turns items into lines is in [`bill-runs`](../bill-runs/SKILL.md).

**Not on `main` yet:** per-line billing periods, dated line status (pause /
suspend / grace) and price phases (trials, promotions, ramps). They were built
in PR #152 (`feat/billing-cpq-flex`), which merged into the `cez/e6d4d10e`
branch, not `main`. When that work lands, extend this sub-skill with it and
read its specs and manual from that branch.

## Canonical files

| Concern | File |
|---|---|
| Entity | `BL/data/entities.ts`: `BillingItem` (`bill_start_date`, `bill_end_date`, `billed_to_date`, `charge_timing`, `prorate`, `tax_rate`, `price_basis`, `rate_json`, `credit_reason`, `source_ref`) |
| Validators | `BL/data/validators.ts` (item create / update / bulk / change price schemas) |
| Commands | `BL/commands/items.ts`: `billing.items.{create,update,delete,bulk_create,change_price}` |
| Date guard (end not before start; `end = start - 1` means cancelled) | `BL/lib/itemDates.ts` |
| Change price from a date (end old item, copy with new price) | `BL/lib/itemPriceChange.ts` |
| Credit on early end: preview and required reason | `BL/lib/creditPreview.ts`, `BL/lib/creditReason.ts` |
| Billing-state pill (inactive, cancelled, metered, scheduled, awaiting_run, ...) | `BL/lib/itemBillingState.ts` |
| Service period on invoice lines (display) | `BL/lib/linePeriod.ts` |
| Net / gross amounts | `BL/lib/lineAmounts.ts`, `BL/lib/vat.ts` |
| Idempotency helper | `BL/lib/idempotency.ts` |
| Routes | `BL/api/items/route.ts`, `BL/api/items/bulk/route.ts`, `BL/api/items/change-price/route.ts` |
| UI | `BL/backend/billing/items/` (list, `[id]`, `create`), `BL/components/ItemForm.tsx`, `ItemPriceField.tsx`, `ChangeItemPriceDialog.tsx`, `CreditReasonField.tsx`, `BL/components/account/` (account workspace tabs) |
| AI tools | `BL/ai-tools/items-usage-pack.ts` (`billing.list_items`, `billing.list_usage`) |

## Invariants

- **Idempotent create.** The same `(tenant_id, bill_account_id, source_ref)` returns the existing item with `deduplicated: true`. The unique index is the real guard. The connector relies on this.
- **Bulk create validates the whole batch with one parse.** One bad entry fails every item in the call. Callers (the connector) must filter before sending.
- **Dates.** An item may not end before it starts. The guard (`assertItemDates`) is checked in create, bulk and update and returns 422 `billing.item.end_before_start`. `end = start - 1` is allowed and means the item never bills.
- **Ending early credits billed days.** If a new end date credits days already billed in advance, a credit reason is required (422 `billing.item.credit_reason_required`). It is stored on the item and frozen into the credit line's `metadata.credit_reason` at bill time. A reason is `text` (operator words) or `code` (from the connector, rendered per document language).
- **Change price** ends the item the day before `effectiveDate` and creates a copy with the new price, in one transaction. The copy has **no** `source_ref`, because that key belongs to the integration that created the original. Not undoable; reverse it by editing both items. Nothing is billed twice: with `prorate` on, the engine credits the unused days.
- **Timing and proration** apply to recurring items only (`billing.item.charge_timing_recurring_only`). Defaults: `in_advance`, `prorate = true`.
- **Price basis.** `gross` keeps the typed gross exact on documents. Tiered usage rates must be net (422).
- **`tax_rate`** is filled from settings at create if omitted, then never looked up again.
- **Line period display** comes only from the `service_period_start/end` columns. Prorated and credit lines also carry dates in their description, written at post time.

## Traps

- `charge_timing` and `prorate` can be changed after an item was billed, and the engine reads the current values. See [`bill-runs`](../bill-runs/SKILL.md) traps.
- Item deletes are soft deletes. The engine and lists must filter `deleted_at`.
- The billing-state pill is computed from today's date. Tests must pin the date.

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
```

Integration: `TC-BILL-002` (create and bulk create), `TC-BILL-013` (gross
basis). The change-price flow has no Playwright test.

## Related docs

- [`.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../../specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md) (Part 2: item date guard, credit reason)
- [`.ai/specs/2026-11-15-billing-operator-feedback.md`](../../../specs/2026-11-15-billing-operator-feedback.md) (F2 / F3 rate entry, net / gross)
- [`.ai/specs/2026-11-14-billing-cycle-semantics.md`](../../../specs/2026-11-14-billing-cycle-semantics.md) (charge timing, proration)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Credit reason + item date guard" section
