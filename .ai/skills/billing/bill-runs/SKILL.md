---
name: billing-bill-runs
description: Bill Run engine of `@dainamite/billing`. Load when a task touches bill runs (real / test / dry), chunked commits and run progress, scheduled bill runs and billing scheduler entries, catch-up, the bill cycle ("every N unit on day", bill cycle day), `next_bill_date` / `last_bill_date`, charge timing (in advance / in arrears), proration and early-end credits, the `billed_to_date` watermark, usage rating (flat, volume, graduated, flat tier), run outcomes and cycles, retry-failed, posting a run's drafts, deleting test / dry runs, or the stale-run reaper.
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
| Orchestrator: tenant lock, chunked commits (`BILL_RUN_CHUNK_SIZE`), per-account SAVEPOINT, progress, modes, catch-up cap, guards | `BL/lib/billRunEngine.ts` |
| Chunk preload (accounts, items, phases, status periods, existing invoices; one query per table per chunk; `em.merge` targets) | `BL/lib/billRunPreload.ts` (`preloadBillRunChunk`), consumed by `loadRecurringSchedules` in `BL/lib/itemSchedules.ts` (`preloaded`) |
| Cycle definition "every N unit on day" | `BL/lib/billCycle.ts`, `BL/lib/billCyclePayload.ts` |
| Period math (month-end clamp, `deriveBillPeriod`, `advanceNextBillDate`, `isCycleDue`) | `BL/lib/billPeriod.ts` |
| Account create / realign rules for the cycle | `BL/lib/accountCycle.ts` |
| Recurring charges per bill date: advance / arrears, proration, credits, watermark | `BL/lib/servicePeriods.ts` |
| `one_time` item selection | `BL/lib/itemSelector.ts` |
| Usage aggregation and rating | `BL/lib/usageRunner.ts`, `BL/lib/usageRater.ts` |
| Draft writing (shared with documents) | `BL/lib/invoiceWriter.ts`, `BL/lib/lineAmounts.ts` |
| Tenant advisory lock (`withTenantLock`, `tryWithTenantLock`, `BILL_RUN_LOCK_NAME`) | `BL/lib/tenantLock.ts` |
| Scheduler entries (per-organization run row, per-tenant maintenance rows; queues, cron, stable ids, register / sync) | `BL/lib/billingSchedules.ts` |
| Scheduled Bill Run (opt-in check, once per day, lock retry, re-queue, skipped-run notification) | `BL/lib/scheduledBillRun.ts`, `BL/workers/run-scheduled-bill-run.ts`, `BL/notifications.ts` |
| CLI `mercato billing schedule [--run] [--tenant] [--org]` | `BL/cli.ts`, `BL/lib/scheduleCli.ts` |
| Test-run cleanup | `BL/lib/testRunCleanup.ts` |
| Commands (trigger, retry, delete, post drafts) | `BL/commands/runs.ts` |
| Routes | `BL/api/runs/route.ts` (GET list, POST trigger), `BL/api/runs/[id]/route.ts` (DELETE test / dry run), `BL/api/runs/[id]/post-drafts/route.ts`, `BL/api/runs/retry-failed/route.ts`, `BL/api/run-outcomes/route.ts`, `BL/api/test-invoices/wipe/route.ts` |
| UI | `BL/backend/billing/runs/` (list + `[id]`; the detail shows progress of a `running` run with a Refresh button and the `summary.error` of a `failed` one), `BL/components/RunCyclesSection.tsx`, `BL/components/TestRunActions.tsx`, `BL/components/PostRunDraftsButton.tsx` |
| AI tools | `BL/ai-tools/runs-pack.ts` (`billing.trigger_bill_run`, `list_bill_runs`, `get_bill_run`, `list_run_outcomes`) |
| Stale-run reaper (every 15 min, lock-checked) and prepaid reconciliation (daily) | `BL/workers/reap-stale-bill-runs.ts`, `BL/workers/reconcile-prepaid-balances.ts` |
| Tenant rows for tenants / organizations created in the admin UI; row removal when they are deleted | `BL/subscribers/directory-{tenant,organization}-{created,deleted}-schedules.ts` |
| Retries of that sync (queue `billing-schedule-sync`, 1 / 5 / 15 / 60 min, then a logged error) | `BL/lib/scheduleSync.ts`, `BL/workers/sync-directory-schedules.ts` |
| Schedule setting (switch + time) | `BL/commands/settings.ts`, `BL/api/settings/route.ts`, `BL/backend/config/billing/page.tsx` |

## Invariants

- **Modes.** `real` persists drafts and advances `next_bill_date`, item `billed_to_date` and usage rated flags. `test` persists drafts with `test_run = true` for every cycle and advances nothing. `dry` persists nothing. Test drafts can never be posted (`billing.invoice.test_run`).
- **Catch-up always on.** One draft per due bill date, never combined, at most `CATCH_UP_HARD_CAP = 60` per account. `catchUp` was removed from the API and is ignored if sent.
- **Guards** (all modes except `dry`): an open draft for `(account, bill_date, test_run)` skips the cycle, and the item watermark prevents billing a period twice. A partial unique index on bill date backs this up.
- **Clients cannot send `triggeredBy`.** API triggers and retries are always `manual`. Only the scheduled worker sets `schedule`, by calling `runBillRun` directly.
- **Scheduled runs are opt-in** (xd-249, decided 2026-12-01). `billing_settings.scheduled_run_enabled` defaults to false; `scheduled_run_time` is `HH:MM` in **UTC**, daily only. The worker re-reads the setting at run time (the setting wins over a hand-toggled scheduler row), runs at most once per organization per day (a finished `schedule` run with today's as-of date skips the job; `findScheduledRunForDay` in `BL/lib/scheduledBillRun.ts`, checked by the `precheck` hook of `runBillRun` inside the lock transaction on every attempt, because a check before the lock would let a duplicate job wait for a run in flight and then bill again; a run of the day that ended `failed` or is still `running` under the lock (its process died) does not count, so the queue retry bills what it left due, which is safe because every committed chunk already advanced its accounts' `next_bill_date`), and runs a `real` run as of today (UTC midnight). The settings command re-registers the scheduler row when the switch or time changes, and refuses to turn it on (422) without the `scheduler` module or when the scheduler refuses the row.
- **Scheduler entries** (`lib/billingSchedules.ts`), `sourceType: 'module'`, `sourceModule: 'billing'`, stable sha256-based ids: the scheduled run is ONE row per opted-in ORGANIZATION (`billing-scheduled-bill-run`, enabled flag = setting, created only when turned on); the reaper (`billing-reap-stale-runs`, `*/15 * * * *`) and reconciliation (`billing-reconcile-prepaid-balances`, `30 3 * * *`) are ONE `scopeType: 'tenant'` row per TENANT each, the job covers every organization of the tenant. Registered by `setup.ts`, `mercato billing schedule` (run once after upgrading), lazily by `billing.settings.update` on a schedule change, and by the persistent `directory.tenant.created` / `directory.organization.created` subscribers (tenant rows only; after trying every row a failure is retried on billing's own `billing-schedule-sync` queue, see the next bullet, while setup / CLI / settings log and continue; `seedDefaults` never runs for tenants and organizations created in the admin UI, and `onTenantCreated` gets no container). Tenant rows are registered WITHOUT `isEnabled`: the scheduler then keeps the stored flag (an operator's pause survives re-runs of init / seed:defaults / the CLI / the subscribers) and starts new rows enabled. After each register billing clears the cached scheduled-jobs list pages that can show the row (`invalidateScheduledJobListCache`, CRUD API cache; a tenant row for every organization of the tenant) and emits `query_index.upsert_one` for it (`refreshScheduledJobIndex`), because `register()` skips what the scheduler's CRUD commands do (`@open-mercato/scheduler` 0.9.0). Removed by the persistent `directory.tenant.deleted` subscriber (the tenant's two rows plus the Bill Run row of each of its organizations: a tenant delete soft-deletes only the tenant and emits nothing for its organizations, so their daily real runs would keep firing; a failed organization lookup is retried like a failed removal) and `directory.organization.deleted` subscriber (that organization's Bill Run row; the tenant rows stay), through `schedulerService.unregister` (missing rows are fine), then the same list cache / index refresh (`query_index.delete_one`); same retry policy. `mercato billing schedule` skips deleted organizations and every organization of a deleted tenant (`resolveAllScopes`), and the scheduled-run job bills nothing for a deleted organization or tenant (`scope_deleted`, `scheduledScopeIsLive`), so a row left behind never bills a deleted tenant. Undoing an organization delete emits `updated`, so its Bill Run row comes back only on the next schedule save or `mercato billing schedule --org <id>`. The workers are not `schedulerSafe`: users cannot point their own schedules at these queues.
- **Directory sync retries are billing's own** (`BL/lib/scheduleSync.ts`, `BL/workers/sync-directory-schedules.ts`). The four `directory.*` subscribers NEVER throw for a scheduler failure: a throw leaves the event job unstamped and the events worker re-runs EVERY persistent subscriber of that event (workflow triggers, business rules, webhooks; `@open-mercato/events` AGENTS.md, "Failure on the inline path"), so a billing hiccup would start a tenant's "organization created" workflow twice, and a permanent refusal (scheduler 422, active-row limit) would retry until dead-letter. The subscriber tries the sync inline; on any failure (`ScheduleSyncError` or the organization lookup) it enqueues `{ action: 'register' | 'unregister', source: 'tenant' | 'organization', payload: { id, tenantId }, attempt: 1 }` on `billing-schedule-sync` and returns; if even the enqueue fails it logs an error. The worker (`billing:sync-schedules`, concurrency 1, not `schedulerSafe`, runs through a request container because the job context has no `hasRegistration`) re-runs the idempotent register / unregister and re-enqueues itself after 1, 5, 15, 60 minutes (`SCHEDULE_SYNC_RETRY_DELAYS_MS`), then logs an error naming the tenant / organization and the fix (`yarn mercato billing schedule` for a register, the scheduled jobs page for a removal). It never throws: billing's retry budget is spent, and a queue-level retry (immediate, 3 attempts) would only add a dead letter. `queue worker --all` covers the queue; separate worker processes need `yarn mercato queue worker billing-schedule-sync`. A retry acts only while the directory record is still in the state the event announced (`directoryRecordDeleted`): a register retry for a tenant or organization deleted meanwhile, or an unregister retry for one restored meanwhile, is skipped (`stale`). A scheduled-run job for a deleted organization or tenant (`scope_deleted`) logs a warning to remove its row.
- **Commits in chunks** (perf spec 2026-12-08). `runBillRun` forks a work EntityManager BEFORE taking the lock; the lock transaction (`withTenantLock`) holds only the advisory lock and the `precheck`, and is pinged with `SELECT 1` before each chunk. On the work fork: the run row commits first as `running` with `summary.progress { done, total }`; account ids are selected up front, then accounts run in chunks of `BILL_RUN_CHUNK_SIZE = 500`, one transaction per chunk, `em.clear()` before every account, one SAVEPOINT per account. Per chunk, `preloadBillRunChunk` (`lib/billRunPreload.ts`) reads in one query each: the accounts, their live items (ordered by account, `created_at`, `id`), the recurring items' price phases and status periods, and (not in dry runs) the invoices already on file for `bill_date` up to `asOfDate` with the run's test flag. Each account is `em.merge`d into the cleared chunk EM; its items and status periods into the account's SAVEPOINT EM (so a failed account's rows are never flushed by the outcome write); phases stay detached (read-only). Usage totals are NOT preloaded: rating marks records with a predicate UPDATE, so a record ingested after a preload would be marked rated without being billed. The preload only reads which of the chunk's accounts have any unrated usage (`hasUnratedUsage`, one `SELECT DISTINCT`), and `processUsageForAccount` skips the aggregate query for the others; a record ingested after that read is not marked and waits for the next cycle. The outcome rows are written once per chunk, after its last account (`tem.clear()`, one multi-row insert), not one flush per account, so nothing left in the chunk EM by an account is flushed with them. The prepaid path loads its own data. After each chunk commits: the summary (with progress) is written, prepaid statement events are emitted and the cached lists cleared. An error outside an account's savepoint rolls back the current chunk only, ends the run `failed` with `summary.error`, and rethrows; earlier chunks stay and the next run catches up the rest. A crash leaves the row `running` for the reaper. `runBillRun` returns `{ billRun, outcomes }` where `billRun` is detached (final status / summary mirrored on it) and `outcomes` are `RunOutcomeRef` (`{ id, billAccountId, status, draftInvoiceId, statementId }`), never entities.
- **Lock.** `withTenantLock` uses `pg_try_advisory_xact_lock` on `BILL_RUN_LOCK_NAME`, per **tenant** (not per organization). Manual, retry and scheduled runs share it, so they never overlap. A second manual run while one is in flight gets `TenantLockBusyError`, which becomes HTTP 409; a scheduled job retries 3 times 20 s apart, then re-queues itself every 15 minutes (same as-of day, same in-lock once-per-day check) until 4 hours after its first attempt, then logs an error and notifies users with `billing.run.trigger` (`billing.scheduled_run.skipped`, `BL/notifications.ts`). The next day's run catches up. One account failing rolls back only its SAVEPOINT. The outcome records the error, and `retry-failed` re-runs those accounts.
- **Reaper.** A run is stale only when `running` for over 1 hour AND the tenant lock is free; the reaper checks and reaps inside `tryWithTenantLock`, so a long legitimate run is never reaped. Since chunked commits a crashed run really does leave a committed `running` row, so the reaper is the path that ends it `failed`.
- **Charge timing.** `in_advance` (default) bills `[D, next D - 1]` at `D`. `in_arrears` bills the previous period. Usage is always in arrears for `[D - cycle, D - 1]`. When a multi-cycle test / dry run simulates usage, it uses an exclusive lower bound (`after`) so the same usage is not counted twice.
- **Proration.** Partial periods are prorated by calendar days when `prorate` is true. An in-advance item that ends early gets a credit line on the next invoice. If `prorate` is false, partial periods are skipped.
- **Bill cycle day.** A day past the end of a short month means the month's last day. `next_bill_date` is the start of the next advance period.
- **Events.** `billing.run.completed` fires once per REAL run (manual, retry, scheduled, and the one-account run behind prepaid statement generation in `BL/commands/statements.ts`, `triggeredBy: 'manual'`) after its last chunk commits and the run row is finished, from `runBillRun`: `{ billRunId, tenantId, organizationId, status, mode: 'real', triggeredBy, asOfDate, parentRunId, summary }`, status `completed` or `partial_failure` (also when every account failed). Test and dry runs, a busy lock, a precheck skip, a run stopped by an error (`failed`) and the reaper's `failed` rows emit nothing; an emit failure is logged, never thrown. It is a broadcast domain event (`clientBroadcast`, trusted tenant / organization scope), so tenant workflow triggers, business rules and the run detail page (it reloads on it, no polling) can react to it; because statement generation emits it with `triggeredBy: 'manual'`, consumers that only want scheduled runs filter on `triggeredBy === 'schedule'`. `billing.usage.rated` and `billing.usage.created` are excluded from workflow triggers (high volume).
- **Scale.** The usage runner aggregates with `SUM/COUNT` per `uom_code`. Never load all usage rows (xd-249 Phase 4f). Never hold many accounts in one EntityManager or one transaction: the identity map makes the run quadratic (lessons, "Billing" and "MikroORM / Zod"). Measure a change with the perf kit in [`scripts/perf/billing/`](../../../../scripts/perf/billing/README.md) (dataset generator, in-process `harness.mjs`, `api-bench.mjs`).

## Traps

- `BL/commands/items.ts` accepts `charge_timing` and `prorate` changes after an item was billed, and `servicePeriods.ts` reads the current values. Changing them on a billed item can make later credits or charges cover the wrong days. Guard it before relying on it.
- The bill-date backstop is the partial unique index `billing_invoices_bill_date_uq`. It lives only in the hand-written `Migration20261115000000_billing_invoice_ledger.ts`, not in the entity decorators.
- Deleting a run is only for `test` / `dry` (`billing.run.delete`). Real drafts are deleted per invoice, see [`documents`](../documents/SKILL.md).
- `dry` results exist only in the response and the outcome `cycles`. Do not look for drafts.
- A run is NOT one transaction any more: the `running` row and each committed chunk (drafts, outcomes, advanced `next_bill_date`) are visible while the run goes on, and a `failed` run keeps them. Code that reads a run's results must check `status`, and a retry or a new run must rely on the guards (watermark, open draft, `next_bill_date`), not on a rollback (lessons, "Billing").
- The lock transaction stays idle in transaction for the whole run (only the per-chunk `SELECT 1` touches it). A connection pooler or `idle_in_transaction_session_timeout` shorter than the gap between chunks kills it; the next ping then fails the run.
- Pass ids and plain values between steps, never an entity loaded on another EntityManager: the work EM is cleared per account and the outcome refs are plain objects for that reason.
- Two organizations of one tenant whose scheduled runs fire at the same time contend for the one tenant lock; the second waits (retries) in its worker. The job re-queues itself for up to 4 hours, so keep that window in mind before changing the retry constants (`SCHEDULED_RUN_*` in `lib/scheduledBillRun.ts`).

## Tests to run

```bash
yarn test packages/billing/src/modules/billing/__tests__/lib/billRunEngine.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/billRunPreload.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/servicePeriods.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/billPeriod.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/billCycle.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/accountCycle.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/usageRater.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/runsDelete.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/runsPostDrafts.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/billingSchedules.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/scheduledBillRun.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/scheduleCli.test.ts
yarn test packages/billing/src/modules/billing/__tests__/workers
yarn test packages/billing/src/modules/billing/__tests__/subscribers/directorySchedules.test.ts
yarn test packages/billing/src/modules/billing/__tests__/lib/scheduleSync.test.ts
yarn test packages/billing/src/modules/billing/__tests__/events.test.ts
yarn test packages/billing/src/modules/billing/__tests__/commands/settingsSchedule.test.ts
```

Integration: `TC-BILL-005` (catch-up), `TC-BILL-012` (delete test / dry
runs), `TC-BILL-011` (prepaid period close). `usageRunner.ts` has no unit
test: add one when you touch it.

## Related docs

- [`.ai/specs/2026-11-14-billing-cycle-semantics.md`](../../../specs/2026-11-14-billing-cycle-semantics.md) (Spec A)
- [`.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../../specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md)
- [`.ai/specs/2026-11-15-billing-operator-feedback.md`](../../../specs/2026-11-15-billing-operator-feedback.md) (Spec F: F1 test run deletion, F4 / F4b prepaid catch-up)
- [`.ai/specs/2026-12-08-billing-performance-100k.md`](../../../specs/2026-12-08-billing-performance-100k.md) (chunked commits, progress, PDF freeze queue, reconcile scan)
- [`specs/implementation/xd-249-billing-spec.md`](../../../../specs/implementation/xd-249-billing-spec.md) (original engine design; the scheduled run is built as an opt-in daily time, see its As-built notes)
- [`packages/billing/MIGRATION.md`](../../../../packages/billing/MIGRATION.md) "Spec A" and "Bill cycle day" sections
