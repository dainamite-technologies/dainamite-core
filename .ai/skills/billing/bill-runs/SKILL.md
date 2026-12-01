---
name: billing-bill-runs
description: Bill Run engine of `@dainamite/billing`. Load when a task touches bill runs (real / test / dry), catch-up, the bill cycle ("every N unit on day", bill cycle day), `next_bill_date` / `last_bill_date`, charge timing (in advance / in arrears), proration and early-end credits, the `billed_to_date` watermark, usage rating (flat, volume, graduated, flat tier), run outcomes and cycles, retry-failed, posting a run's drafts, deleting test / dry runs, or the stale-run reaper.
---

# Billing: Bill Runs

Read the parent [`billing`](../SKILL.md) skill first (invariants 1 to 5).
`BL` = `packages/billing/src/modules/billing`.

## Purpose

One run bills every due cycle of every account in a tenant (or a scoped list
of accounts) up to `asOfDate`, writing one draft invoice per account per bill
date (postpaid) or one ledger charge set per bill date (prepaid, see
[`prepaid`](../prepaid/SKILL.md)).

## Canonical files

| Concern | File |
|---|---|
| Orchestrator: tenant lock, per-account SAVEPOINT, modes, catch-up cap, guards | `BL/lib/billRunEngine.ts` |
| Cycle definition "every N unit on day" | `BL/lib/billCycle.ts`, `BL/lib/billCyclePayload.ts` |
| Period math (month-end clamp, `deriveBillPeriod`, `advanceNextBillDate`, `isCycleDue`) | `BL/lib/billPeriod.ts` |
| Account create / realign rules for the cycle | `BL/lib/accountCycle.ts` |
| Recurring charges per bill date: advance / arrears, proration, credits, watermark | `BL/lib/servicePeriods.ts` |
| `one_time` item selection | `BL/lib/itemSelector.ts` |
| Usage aggregation and rating | `BL/lib/usageRunner.ts`, `BL/lib/usageRater.ts` |
| Draft writing (shared with documents) | `BL/lib/invoiceWriter.ts`, `BL/lib/lineAmounts.ts` |
| Tenant advisory lock | `BL/lib/tenantLock.ts` |
| Test-run cleanup | `BL/lib/testRunCleanup.ts` |
| Commands (trigger, retry, delete, post drafts) | `BL/commands/runs.ts` |
| Routes | `BL/api/runs/route.ts` (GET list, POST trigger), `BL/api/runs/[id]/route.ts` (DELETE test / dry run), `BL/api/runs/[id]/post-drafts/route.ts`, `BL/api/runs/retry-failed/route.ts`, `BL/api/run-outcomes/route.ts`, `BL/api/test-invoices/wipe/route.ts` |
| UI | `BL/backend/billing/runs/` (list + `[id]`), `BL/components/RunCyclesSection.tsx`, `BL/components/TestRunActions.tsx`, `BL/components/PostRunDraftsButton.tsx` |
| AI tools | `BL/ai-tools/runs-pack.ts` (`billing.trigger_bill_run`, `list_bill_runs`, `get_bill_run`, `list_run_outcomes`) |
| Reaper worker (never enqueued, see parent "Known gaps") | `BL/workers/reap-stale-bill-runs.ts` |

## Invariants

- **Modes.** `real` persists drafts and advances `next_bill_date`, item `billed_to_date` and usage rated flags. `test` persists drafts with `test_run = true` for every cycle and advances nothing. `dry` persists nothing. Test drafts can never be posted (`billing.invoice.test_run`).
- **Catch-up always on.** One draft per due bill date, never combined, at most `CATCH_UP_HARD_CAP = 60` per account. `catchUp` was removed from the API and is ignored if sent.
- **Guards** (all modes except `dry`): an open draft for `(account, bill_date, test_run)` skips the cycle, and the item watermark prevents billing a period twice. A partial unique index on bill date backs this up.
- **Clients cannot send `triggeredBy`.** API triggers are always `manual`. There is no scheduler today.
- **Lock.** `withTenantLock` uses `pg_try_advisory_xact_lock`. A second run while one is in flight gets `TenantLockBusyError`, which becomes HTTP 409. One account failing rolls back only its SAVEPOINT. The outcome records the error, and `retry-failed` re-runs those accounts.
- **Charge timing.** `in_advance` (default) bills `[D, next D - 1]` at `D`. `in_arrears` bills the previous period. Usage is always in arrears for `[D - cycle, D - 1]`. When a multi-cycle test / dry run simulates usage, it uses an exclusive lower bound (`after`) so the same usage is not counted twice.
- **Proration.** Partial periods are prorated by calendar days when `prorate` is true. An in-advance item that ends early gets a credit line on the next invoice. If `prorate` is false, partial periods are skipped.
- **Bill cycle day.** A day past the end of a short month means the month's last day. `next_bill_date` is the start of the next advance period.
- **Events.** `billing.run.completed` fires once per run after all accounts (status `completed`, `partial_failure` or `failed`). `billing.usage.rated` and `billing.usage.created` are excluded from workflow triggers (high volume).
- **Scale.** The usage runner aggregates with `SUM/COUNT` per `uom_code`. Never load all usage rows (xd-249 Phase 4f).

## Traps

- `BL/commands/items.ts` accepts `charge_timing` and `prorate` changes after an item was billed, and `servicePeriods.ts` reads the current values. Changing them on a billed item can make later credits or charges cover the wrong days. Guard it before relying on it.
- The bill-date backstop is the partial unique index `billing_invoices_bill_date_uq`. It lives only in the hand-written `Migration20261115000000_billing_invoice_ledger.ts`, not in the entity decorators.
- Deleting a run is only for `test` / `dry` (`billing.run.delete`). Real drafts are deleted per invoice, see [`documents`](../documents/SKILL.md).
- `dry` results exist only in the response and the outcome `cycles`. Do not look for drafts.

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/lib/billRunEngine.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/servicePeriods.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/billPeriod.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/billCycle.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/accountCycle.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/usageRater.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/runsDelete.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/runsPostDrafts.test.ts
```

Integration: `TC-BILL-005` (catch-up), `TC-BILL-012` (delete test / dry
runs), `TC-BILL-011` (prepaid period close). `usageRunner.ts` has no unit
test: add one when you touch it.

## Related docs

- [`.ai/specs/2026-11-14-billing-cycle-semantics.md`](../../../specs/2026-11-14-billing-cycle-semantics.md) (Spec A)
- [`.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../../specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md)
- [`.ai/specs/2026-11-15-billing-operator-feedback.md`](../../../specs/2026-11-15-billing-operator-feedback.md) (Spec F: F1 test run deletion, F4 / F4b prepaid catch-up)
- [`specs/implementation/xd-249-billing-spec.md`](../../../../specs/implementation/xd-249-billing-spec.md) (original engine design; cron parts are not built)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Spec A" and "Bill cycle day" sections
