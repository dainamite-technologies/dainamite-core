# Billing performance at 100k accounts

**Status**: Implemented
**Last synced with code**: 2026-12-09, main f2607504 (billing 2.0.0)
**Released**: PR #172 merged 2026-12-09 (`a7b254aa`); published in `@dainamite/billing` 2.0.0 and `@dainamite/cpq-billing-connector` 6.0.0 (peer range bump only, no connector code change) by Version Packages PR #158 (`f2607504`)

## TLDR

The 100k-account load test (`scripts/perf/billing/README.md`) found that the
Bill Run and the payment import cost more per account the more accounts they
handle (MikroORM nested-transaction forks copy the whole identity map), and
that a Bill Run holds one transaction for its whole duration. A month-start
run of 36,560 accounts would take about 15 hours; a prototype that keeps the
EntityManager small did it in 14 minutes with identical results.

This spec fixes every finding of that test:

1. Bill Run: constant cost per account.
2. Bill Run: commits in chunks instead of one transaction.
3. Payment import: constant cost per row, run as a queued job.
4. Usage: a bulk ingestion command, route and AI tool.
5. Bill Run: batch loads per chunk where the profile shows round trips.
6. Indexes for the invoice and payment lists and number / name search.
7. Posting: PDF freeze moves out of the post request.
8. Prepaid reconcile: scans every balance, no 10,000 cap.
10. Bulk usage and Bill Run round trips (added 2026-12-09 after the rerun).
11. Posting a run's drafts in bulk (added 2026-12-09, user request).
12. Bill Run: chunks in parallel (added 2026-12-09, user request).

Then the load test runs again and the report is updated.

## Problem Statement

Measured on a generated tenant of 100,005 accounts, 874,666 invoices,
820,587 payments and 2.4 M usage records (report: claude.ai artifact
"Billing 100k: analiza wydajności"):

| Finding | Measured |
|---|---|
| Daily Bill Run, 1,902 due accounts | 456 s, 240 ms per account, SQL 12 s |
| Month-start run, 36,560 due accounts | stopped after 60 min at 2,722 accounts; projected about 15 h; rolled back, nothing saved |
| Cost per account grows with run size | 12.9 ms (175 accounts) to 46.3 ms (1,824 accounts) |
| CPU profile | 44% `UnitOfWork.computeChangeSets`, 28% waiting on the DB |
| Locks | 1,204 accounts row-locked for 24 min by one open transaction |
| Payment CSV import | 543 rows 8.5 s, 2,784 rows 132 s, 4,902 rows 372 s, one HTTP request |
| `billing.usage.create` | 21 SQL statements per record (query index and search tokens) |
| Posting | 43 to 50 ms and 38 SQL per invoice; a month-start batch is about 25 min |
| Invoice list, first page | 466 ms median (sequential scan and sort on `created_at`) |
| Invoice search by number | 453 to 989 ms (`ILIKE '%...%'` without a trigram index) |
| Prepaid reconcile worker | checks at most 10,000 balances a day, newest first |

Root cause of the two quadratic paths: the loop runs on one EntityManager that
holds every row loaded so far (all due accounts, all imported payments). Each
`em.transactional` (savepoint) forks it with `clear: false`, so the fork
copies the identity map, computes change sets over all of it on flush and
merges it back. Lesson: `.ai/lessons/mikro-orm-zod.md` (2026-12-08).

## Proposed Solution

### Phase 1. Bill Run: constant cost per account

`lib/billRunEngine.ts`:

- Select target account ids with one SQL query (same filter and order as
  today), not `em.find` of the entities.
- For each id: `em.clear()`, then load the account by id, process it as today
  inside its own savepoint, insert its outcome.
- Keep only plain data across accounts: a running summary (counters and the
  cycle statistics `buildRunSummary` needs) and, for the return value, a light
  outcome reference `{ id, billAccountId, status, draftInvoiceId, statementId }`.
  `RunBillRunResult.outcomes` changes type to these references; the callers
  read only `length`, `billAccountId`, `status` and `statementId`.
- Write the run row's final status and summary with `nativeUpdate`.

No behaviour change: drafts, account dates, item watermarks, usage rating and
the prepaid ledger stay identical (verified by the prototype on the 1,902
account daily run).

### Phase 2. Bill Run: commits in chunks

Today the whole run is one transaction that also holds the tenant advisory
lock. New shape:

- **Lock transaction.** `withTenantLock` keeps its transaction-scoped advisory
  lock, but the transaction does nothing else after the `precheck`: no row
  locks, no writes, so it holds no snapshot and blocks nothing. It ends after
  the last chunk. A crash still releases the lock.
- **Run row** is inserted and committed in its own transaction right after the
  precheck, with `status = 'running'` and
  `summary.progress = { done: 0, total: N }`. The Runs list shows it running.
- **Chunks.** Accounts are processed in chunks of `BILL_RUN_CHUNK_SIZE = 500`
  (constant, no setting). Each chunk is one transaction on a work
  EntityManager (another pool connection): every account keeps its savepoint,
  outcomes are inserted, and the run row's `summary.progress` is updated. The
  chunk commits before the next starts.
- **Events.** Prepaid statement and balance events of a chunk are emitted
  after that chunk commits (today: after the whole run). `billing.run.completed`
  stays once, after the last chunk.
- **List caches** are invalidated after each chunk commit.
- **Failure in code** (an exception outside an account's savepoint): the
  current chunk rolls back, the run row is set to `failed` with
  `summary.error` in a new transaction, the error is rethrown. Earlier chunks
  stay committed.
- **Crash** (process killed): committed chunks stay, the row stays `running`,
  and the stale-run reaper marks it `failed` (it already requires the lock to
  be free and the run to be older than one hour).

Consequences, all safe by the existing guards:

- Accounts left after a failure are still due (`next_bill_date` not
  advanced). The next manual run, retry or the next day's scheduled run bills
  them; catch-up bills every missed bill date (Spec A).
- The scheduled run's once-per-day precheck finds the failed run and skips
  that day; the next day catches up (as today after a failed scheduled run).
- Drafts already written are protected by the existing dedupe check and the
  `billing_invoices_bill_date_uq` backstop.
- A run is no longer all-or-nothing. The Runs detail shows the outcomes
  written so far.

### Phase 3. Payment import: constant cost per row

`lib/paymentImport.ts`: after the batch and payments are created and flushed,
the settle step works from plain data (`paymentId`, `amount`,
`currencyCode`, decision) on a fresh fork, cleared after each account. The
allocation helpers already read the payment by id with SQL.

### Phase 3b. Payment import as a queued job

Decided 2026-12-08 (Open question 1): the import leaves the HTTP request.

> As built, the progress lives in the framework ProgressJob (no `progress`
> column), the 202 body adds `ok` and `progressJobId`, and a failed import
> keeps its file for the queue retry. See the As-built notes.

- `POST /api/billing/payments/import` (command `billing.payments.import`)
  parses the file as today, so a broken file still answers 400 at once. It then
  creates the `BillingPaymentImport` row with `status = 'queued'`, stores the
  file text on the row, enqueues a job on the new queue
  `billing-payment-imports` and answers **202**
  `{ importId, fileName, rowCount, status: 'queued' }`.
- Worker `workers/process-payment-import.ts` (concurrency 1, so two files never
  race on the duplicate guard): sets `processing`, runs the import (Phase 3),
  writes `counts`, `errors`, `progress = { done, total }` per account chunk,
  then `completed`, and clears the stored file text. On an exception:
  `failed` with `error_message`, payments already settled stay. Idempotent: a
  job for an import that is not `queued` or `processing` does nothing; a
  restarted job skips rows whose `source_ref` already exists (the existing
  duplicate guard), so a retry never doubles a payment.
- Events `billing.payment.created`, allocation effects and
  `billing.payment_import.completed` are emitted by the worker, after the
  writes commit, as the command does today.
- `BillingPaymentImport` gains `status` (`queued`, `processing`,
  `completed`, `failed`; existing rows `completed`), `progress` (jsonb),
  `error_message` (text) and `source_content` (text, null after processing).
  Hand-written migration.
- `GET /api/billing/payment-imports` and `/[id]` return `status`, `progress`
  and `error_message`.
- UI: the upload dialog closes on 202 and opens the import page, which shows
  the status and progress and refreshes until the import is `completed` or
  `failed`.
- AI tool `billing_payments_import` (new: the route had none) uploads JSON
  `{ fileName, content }` and returns the 202 body; the import list tool shows
  status.

### Phase 4. Usage: bulk ingestion

> As built, the route requires `billing.usage.ingest` (the feature of the
> single create; `billing.usage.manage` does not exist), the AI tool is
> `billing.bulk_create_usage`, and the response wraps the per-record results
> in `{ created, deduplicated, failed, results }`. See the As-built notes.

New command `billing.usage.bulk_create`, route `POST /api/billing/usage/bulk`
(feature `billing.usage.manage`, same as single create) and AI tool
`billing_usage_bulk_create`:

- Body: `{ tenantId, organizationId, records: [...] }`, 1 to 1,000 records,
  each validated by the existing single-record schema.
- Postpaid records: one query for existing `sourceRef`s of the call, one
  multi-row insert, query-index side effects queued per record and flushed
  once per call, one list-cache invalidation.
- Prepaid records: each goes through the existing atomic consume path, in
  input order.
- Response: one result per record in input order
  `{ index, id, deduplicated, error? }`; a record that fails validation or
  consume does not stop the others. `openApi` documented.

The single-record command stays as it is. The usage list keeps reading the
query index, so the index writes stay (decided again 2026-12-09: bulk usage
costs 4.1 ms and 14 statements per record with indexing on, about 2 minutes
for 25,000 records a day; dropping the index writes would need the usage list
to read the table directly, a separate change).

### Phase 5. Bill Run: batch loads per chunk

After phases 1 and 2, profile the month-start run. Load in one query per chunk
what the profile shows as per-account round trips worth removing; expected:
the items of the chunk's accounts and the existing drafts for their bill
dates. Pass the preloaded rows into `processAccount`. Results must stay
identical.

### Phase 6. Indexes

Hand-written package migration (`packages/billing/src/modules/billing/migrations/`)
plus snapshot:

- `billing_invoices (tenant_id, organization_id, created_at DESC) WHERE deleted_at IS NULL`
- `billing_payments (tenant_id, organization_id, created_at DESC) WHERE deleted_at IS NULL`
- `CREATE EXTENSION IF NOT EXISTS pg_trgm` (the core catalog module already
  requires it), GIN `gin_trgm_ops` on `billing_invoices.number` and
  `billing_accounts.name`.

Exact column lists are confirmed with `EXPLAIN` on the 100k database before
the migration is written. An estimated COUNT for long lists is framework code
(`makeCrudRoute`), out of scope here.

### Phase 7. Posting: PDF freeze off the request path

`billing.invoices.post` freezes the PDF after the commit, inside the request.
Measure its share of the 43 to 50 ms first. If it is the main cost, move the
freeze to a queue worker triggered after the post; `getInvoicePdf` already
renders and freezes on first download, so a download or the auto-send before
the worker ran still gets the PDF.

### Phase 8. Prepaid reconcile: no cap

`workers/reconcile-prepaid-balances.ts`: scan balances by keyset on `id` in
pages of 1,000 until the end, instead of the first 10,000 by `updated_at`.

### Phase 9. Load test again

Harness: a fresh request container per command (as each API request has), so
long simulations do not grow one EntityManager. Rerun: daily run, month-start
run, payment imports (543 / 2,784 / 4,902 rows), the 5-day simulation (usage
through the bulk route), the API benchmark. Update the report and the
lessons.

### Phase 10. Bulk usage indexing and Bill Run round trips

Added 2026-12-09 after the Phase 9 rerun, from its profile:

- Bulk usage: write the query index for the created rows of a call in one
  batch with the framework's reindexer writer instead of one
  `query_index.upsert_one` per record; a row the batch cannot index goes
  through the per-record path. Index rows, search tokens and coverage must
  match the per-record path.
- Bill Run: write the outcome rows once per chunk instead of one flush per
  account.
- Bill Run: read once per chunk which accounts have unrated usage and skip
  the usage aggregate query for the others.

Results must stay identical (drafts, account dates, item watermarks, prepaid
ledger).

### Phase 11. Posting a run's drafts in bulk

Added 2026-12-09 (the user picked it from the follow-up list). After Phase 7
a post still costs about 28 statements, a transaction and a new Redis
connection per invoice; the CPU profile of 500 posts is 64% idle (waiting on
round trips). `billing.runs.post_drafts` posts each batch (at most 100
drafts) in one transaction (`lib/bulkPostDrafts.ts`):

- drafts re-read and row-locked in one query, accounts in one query;
- the per-account locks in one statement, keys sorted (`lockAccounts`);
- numbers claimed with one upsert (`claimDocumentNumbers`), gap-free, in
  the order of the batch (bill date, then id; see the As-built note on
  numbering order) like the one-by-one loop;
- every field of a single post, one flush;
- after the commit: one queue connection for all PDF freeze jobs, the same
  events per invoice (`lib/invoicePostEvents.ts`, shared with the single
  post), the credit crossing per account, checked invoice by invoice in
  posting order. A failure after the commit is logged per invoice (or
  account) and never fails the call: the batch is already posted.

When the bulk transaction fails, or a command interceptor targets
`billing.invoices.post`, the batch is posted one by one through
`billing.invoices.post` as before. Incomplete seller settings keep the old
behaviour (first draft fails, the batch stops). The API contract is
unchanged. Posted invoices must be identical to the one-by-one path.

The route gets its AI tool `billing.post_bill_run_drafts` in the same PR
(`ai-tools/mutation-pack.ts`, agent allowlist, `manuals/billing-ai-agent.md`):
one approved batch per call, the approval card shows the run date, its mode
and the drafts waiting.

> As built, a draft deleted while the call runs is reported as
> `billing.invoice.not_draft` (the one-by-one path answered "Invoice not
> found" with `code: null`). See the As-built notes.

### Phase 12. Bill Run: chunks in parallel

Added 2026-12-09 (the user picked it from the follow-up list). The run is
mostly waiting on the database (SQL is about 11% of its time), so up to
`BILLING_RUN_CONCURRENCY` chunks (default 4, 1 to 8) run at once, each on
its own fork, connection and transaction. Chunks hold disjoint accounts; the
only shared row is the run row. Its summary write and the commit of a chunk
run under an in-process mutex, so the stored summary is always "committed
chunks + this one". After the first failure no new chunk starts; running
chunks finish and stay; the run ends `failed` with the committed summary.
`BILLING_RUN_CONCURRENCY=1` is the Phase 10 behaviour. Results must stay
identical.

## Data Models

One hand-written migration, `Migration20261208000000_billing_performance`
(`packages/billing/src/modules/billing/migrations/`), mirrored by
`data/entities.ts`:

- `billing_payment_imports` gains `status text not null default 'completed'`
  (`queued`, `processing`, `completed`, `failed`; the default backfills
  existing rows, new rows are written `queued`), `error_message text`,
  `source_content text` (lazy, never returned by the API, cleared on
  completion) and `progress_job_id uuid` (the framework ProgressJob). The
  planned `progress` jsonb column was not built (As-built notes).
- Indexes (Phase 6): `billing_invoices_created_idx`
  `(tenant_id, organization_id, created_at desc) where deleted_at is null`;
  `billing_payments_received_idx`
  `(tenant_id, organization_id, received_at desc, created_at desc) where deleted_at is null`;
  GIN `gin_trgm_ops` `billing_invoices_number_trgm_idx` and
  `billing_accounts_name_trgm_idx`; `pg_trgm` ensured by a guarded
  `create extension`.
- `BillingRun.summary` gains `progress: { done, total }` and, on failure,
  `error` (JSON, no column).

## API Contracts

- New: `POST /api/billing/usage/bulk` (Phase 4, feature `billing.usage.ingest`),
  with AI tool `billing.bulk_create_usage`.
- Changed (breaking): `POST /api/billing/payments/import` answers **202** with
  `{ ok, importId, progressJobId, fileName, rowCount, status: 'queued' }`
  (`progressJobId` is null without the progress module); 400 / 413 as before;
  new 503 `billing.payment_import.queue_unavailable` (the batch is stored as
  `failed`). Counts come from `GET /api/billing/payment-imports` and `/{id}`,
  which now return `status`, `error_message` and `progress_job_id` (Phase 3b).
  New AI tools `billing.import_payments` (mutation) and
  `billing.get_payment_import` (read).
- Commands: `billing.payments.import` (parse, store, open the progress job,
  enqueue; `enqueue: false` stores only) and `billing.payments.import_process`
  (the worker step).
- Changed behaviour, same contract: `POST /api/billing/runs` and retry still
  return `{ billRunId, status, outcomesCount }` after the run ends; the run row
  is visible as `running` with `summary.progress` while it works, and a run
  stopped by a code error ends `failed` with `summary.error`.
- Unchanged contract, changed behaviour (Phase 11):
  `POST /api/billing/runs/{id}/post-drafts` (command `billing.runs.post_drafts`,
  feature `billing.invoice.post`). Body `{ afterInvoiceId?, limit? }` (limit 1
  to 100, default 25), response `{ posted, failed[], nextCursor, remaining,
  stoppedReason }`, errors 404 / 409 / 422 and the `openApi` in
  `api/runs/[id]/post-drafts/route.ts` are as before; only the route's doc
  comment changed. Each posted invoice fires the same `billing.invoice.posted`
  and `billing.invoice.line_posted` events with the same payloads
  (`lib/invoicePostEvents.ts`) and queues one PDF freeze job. The
  `billing.credit.over_limit` / `near_limit` events are the same crossings,
  but one check per account and batch: at most one of each, in the order
  the invoices crossed them, carrying the account's final `creditUsed`
  (As-built notes, Phase 11). New AI tool
  `billing.post_bill_run_drafts` (Phase 11, added 2026-12-09; the route had
  none before): input `{ billRunId, afterInvoiceId?, limit? }` (strict, limit
  1 to 100), output the route response, `isMutation` + `isDestructive`, runs
  only with an approved pending action; features `billing.invoice.post` plus
  `billing.run.view` and `billing.invoice.view` for the approval card (run
  date, mode, drafts waiting, how many this batch posts). One approved batch
  per call; the agent asks before the next one. In the billing agent's
  `allowedTools`.
- New (Phase 13): `POST /api/billing/payment-imports/{id}/retry` (feature
  `billing.payment.import`, no body, 202 with the queued batch like the
  upload; 404 / 409 `not_failed` / 409 `file_purged` / 503), command
  `billing.payments.import_retry`, AI tool `billing.retry_payment_import`
  (mutation, destructive; features `billing.payment.import` plus
  `billing.payment.view` for the card; in the agent's `allowedTools`).
  `GET /api/billing/payment-imports/{id}` gains `file_stored` (boolean). New
  tenant schedule row `purge-import-files` on queue
  `billing-purge-payment-import-files`.
- New deployment setting (Phase 12): `BILLING_RUN_CONCURRENCY` (default 4,
  clamped 1 to 8, a value that is not a number means 4), documented in
  `.env.example` and `packages/billing/MIGRATION.md`.
- Internal, additive: `buildPostpaidCreditCrossingEvents` (`lib/accountStatus.ts`)
  also accepts a list of amounts; new helpers `claimDocumentNumbers`
  (`lib/numbering.ts`, `claimDocumentNumber` now calls it with 1),
  `lockAccounts` (`lib/accountLock.ts`), `queueInvoicePdfFreezes`
  (`lib/pdf/freezeQueue.ts`), `emitInvoicePostedEvents` / `postedEventId`
  (`lib/invoicePostEvents.ts`), `postDraftsInBulk` / `singlePostIsIntercepted`
  (`lib/bulkPostDrafts.ts`), `resolveBillRunConcurrency` (`lib/billRunEngine.ts`).
- Internal, breaking for package consumers: `runBillRun` returns
  `RunBillRunResult.outcomes` as `RunOutcomeRef`
  `{ id, billAccountId, status, draftInvoiceId, statementId }` instead of
  `BillingRunOutcome` entities (Phase 1).

## Acceptance Criteria

- Daily run (1,902 accounts) and month-start run (36,560 accounts) on the
  100k data produce the same drafts, account dates, item watermarks, rated
  usage and prepaid ledger as the current code (compared on the daily run;
  the month-start run is compared with the prototype).
- Month-start run finishes in under 20 minutes; cost per account does not grow
  with run size.
- During a run, no account is row-locked for longer than one chunk.
- 4,902-row payment import cost per row does not grow with file size; the
  upload request answers in under 2 s and the job finishes in the background.
- 1,000 usage records through the bulk route take under 5 s. (Met in the
  harness since Phase 10: 3.2 to 4.7 s per 1,000; see As-built notes "Bulk
  usage timing" and "Phase 10".)
- Invoice list first page and number search under 100 ms median.
- Reconcile checks every prepaid balance.
- Posting a run's drafts in bulk gives the same posted invoices (numbers,
  dates, snapshots, metadata), posted / line_posted events and PDF freeze
  jobs as the one-by-one path. (Met on the 31,143 month-start drafts, 462.7 s -> 196.6 s; Phase 11
  row.)
- Parallel chunks give the same drafts, account dates, item watermarks and
  ledger for `BILLING_RUN_CONCURRENCY` 1, 4 and 8, and the stored summary of
  a failed run counts only committed chunks. (Met: month-start run 216.0 s
  -> 61.8 s with 4; Phase 12 row.)
- Unit tests for chunking, failure handling, bulk usage, keyset scan, bulk
  post and parallel chunks; existing billing tests pass.

### Phase 13. Review follow-ups: import retry, file purge, run page

Added 2026-12-09 (the user picked them from the PR #172 bot review):

- **Retry a failed import.** `POST /api/billing/payment-imports/{id}/retry`
  (command `billing.payments.import_retry`, feature `billing.payment.import`)
  puts a `failed` batch whose file is still stored back to `queued`
  (`requeueFailedImport`, one guarded UPDATE), opens a new progress job and
  enqueues it (the same helper as the upload). Processing resumes: rows already
  stored are kept and not counted twice. 404 no batch, 409
  `billing.payment_import.not_failed` or `billing.payment_import.file_purged`,
  503 when the queue is down (the batch is failed again, the file stays).
  `GET /api/billing/payment-imports/{id}` gains `file_stored`. The import page
  shows "Retry import" (confirm dialog) for a failed batch with its file, and
  says to upload the file again when it is gone. AI tool
  `billing.retry_payment_import` (approval card: file, rows, failure reason,
  whether it can be retried).
- **Clear the files of dead imports.** A failed batch kept its CSV (payer
  names and bank accounts) forever. A daily tenant schedule
  (`purge-import-files`, queue `billing-purge-payment-import-files`, 04:00
  UTC, worker `workers/purge-payment-import-files.ts`) clears
  `source_content` of batches failed for more than
  `FAILED_IMPORT_FILE_RETENTION_DAYS` (30) days, and of deleted batches
  (`purgeFailedImportFiles`, one UPDATE). Such a batch can no longer be
  retried. Deleting a tenant now removes every tenant row billing registers
  (the list comes from `tenantScheduleRegistrations`, not a fixed pair).
- **Run page.** The Bill Run detail page refreshes every 5 s while the run is
  `running` (besides `billing.run.completed`, which a failed, test or dry run
  does not emit), so it no longer stays "running" after such a run ends.
- **Account Runs tab.** The run outcome status shows its label
  (`billRunOutcomeStatusLabel`) instead of the raw code.

## Open questions

None. Resolved: 1. Payment import as a queued job: yes, now (Phase 3b,
decided 2026-12-08).

## Implementation Status

All phases are in the code with unit tests (Phase 9 is the load test, harness
in `scripts/perf/billing/`). Checked 2026-12-09: `jest --config
jest.config.cjs packages/billing` passes, 111 suites, 1,490 tests (Phases 10
to 12 included). Every phase merged to main with PR #172 on 2026-12-09
(`a7b254aa`) and shipped in `@dainamite/billing` 2.0.0 (PR #158, `f2607504`;
`packages/billing/CHANGELOG.md` "2.0.0", `packages/billing/MIGRATION.md`
"Performance at 100k accounts (2026-12-08, 2.0.0)").

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| 1. Constant cost per account | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `lib/billRunEngine.ts` (`RunOutcomeRef`, `em.clear()` per account, `nativeUpdate` of the run row); `__tests__/lib/billRunEngine.test.ts` |
| 2. Chunked commits | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `BILL_RUN_CHUNK_SIZE = 500`, work EM forked before the lock transaction, `SELECT 1` per chunk; `billRunEngine.test.ts` "chunked commits", `__tests__/lib/scheduledBillRun.test.ts` (precheck ignores failed / running) |
| 3. Payment import | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `lib/paymentImport.ts` (set-based insert, settle per account on a fresh fork); `__tests__/lib/paymentImport.test.ts` |
| 3b. Import as a queued job | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `commands/payments.ts`, `workers/process-payment-import.ts`, `lib/progressJob.ts`, import page and upload dialog, AI tools; `__tests__/commands/paymentImportCommands.test.ts`, `__tests__/workers/processPaymentImport.test.ts`, `__tests__/ai-tools/billing-ai-tools.test.ts` |
| 4. Bulk usage | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `api/usage/bulk/route.ts`, `lib/usageBulkInsert.ts`; `__tests__/commands/usageBulk.test.ts` |
| 5. Batch loads per chunk | Done (unit tests, load test) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-09 | `lib/billRunPreload.ts` (`preloadBillRunChunk`), `loadRecurringSchedules` takes preloaded maps; `__tests__/lib/billRunPreload.test.ts`, `billRunEngine.test.ts` "chunk preload". Month-start run 425.8 s -> 382.2 s and 797,953 -> 585,632 statements; daily 20.5 s -> 18.5 s. Amounts identical, line order now explicit (As-built notes) |
| 6. Indexes | Done (unit test: migration shape, `__tests__/migrations/billingPerformance.test.ts`) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `Migration20261208000000_billing_performance`; plans checked with `EXPLAIN` on the 100k database (timings in the migration header) |
| 7. PDF freeze | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `workers/freeze-invoice-pdf.ts`, `lib/pdf/freezeQueue.ts`; `__tests__/workers/freezeInvoicePdf.test.ts`, `__tests__/commands/invoices.test.ts` |
| 8. Reconcile scan | Done (unit tests) | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08 | `workers/reconcile-prepaid-balances.ts`; `__tests__/workers/reconcilePrepaidBalances.test.ts` |
| 9. Load test again | Done | PR #172 (`1ed96127`, review fixes `908d64a9`) | 2026-12-08, 2026-12-09 | Numbers of the 2026-12-08 run (before Phase 5; the 2026-12-09 rerun with Phase 5 is in the Phase 5 row and its As-built note). 100k database, Redis queue: daily run 456 s -> 20.5 s, month-start peak (36,560 accounts) never finished (>= 14.8 h projected) -> 362 s, payment import of 4,911 rows 372 s -> 28.9 s (upload answers in 65 ms), 5-day simulation 12.4 -> 3.0 min per day, invoice list first page 466 -> 75 ms, number search 453 -> 64 ms. Drafts identical to the original code. Harness in `scripts/perf/billing/` |
| 10. Bulk usage indexing, Bill Run round trips | Done (unit tests, load test) | PR #172 (`43b1238e`, tests `1fd317d1`) | 2026-12-09 | `lib/usageBatchIndex.ts` (`indexUsageBatch`), `commands/usage.ts` (`batchIndexedUsageEvents`), outcome rows per chunk in `lib/billRunEngine.ts`, `hasUnratedUsage` in `lib/billRunPreload.ts` / `lib/usageRunner.ts`; `__tests__/lib/usageBatchIndex.test.ts`, `usageBulk.test.ts`, `billRunEngine.test.ts`, `billRunPreload.test.ts`. Same machine, same data, before / after: month-start run 344.7 s -> 286.9 s (585,632 -> 488,172 statements), daily 23.4 s -> 17.8 s (30,923 -> 25,856), bulk usage of 25,841 records 138.7 s -> 82 to 122 s (361,927 -> 55,316 statements). Drafts, accounts, items, ledger identical |
| 11. Bulk post of a run's drafts | Done (unit tests, load test) | PR #172 (`e4cf343f`; AI tool `b2ea9dd0`, `529cc459`; bill-date order `907f062b`; review fixes `74503eeb`, `9c5794b1`) | 2026-12-09 | `lib/bulkPostDrafts.ts`, `commands/runs.ts` (`postDraftsCommand`), `claimDocumentNumbers` in `lib/numbering.ts`, `lockAccounts` in `lib/accountLock.ts`, `queueInvoicePdfFreezes` in `lib/pdf/freezeQueue.ts`, `lib/invoicePostEvents.ts`, `buildPostpaidCreditCrossingEvents` takes per-invoice amounts; `__tests__/lib/bulkPostDrafts.test.ts`, `commands/runsPostDrafts.test.ts`, `lib/accountLock.test.ts`, `lib/pdf/freezeQueue.test.ts`, `numbering.test.ts`, `accountStatus.test.ts`; AI tool `billing.post_bill_run_drafts` (`ai-tools/mutation-pack.ts`, `__tests__/ai-tools/billing-ai-tools.test.ts`). Posting the 31,143 drafts of the month-start run: 462.7 s -> 196.6 s (873,586 -> 410,486 statements); the 31,143 posted invoices identical (numbers, dates, snapshots, metadata) |
| 12. Parallel chunks | Done (unit tests, load test) | PR #172 (`e4cf343f`) | 2026-12-09 | `executeRun` in `lib/billRunEngine.ts` (`resolveBillRunConcurrency`, `BILLING_RUN_CONCURRENCY`, mutex, `RunSummaryAccumulator.merge` / `snapshotWith`); `billRunEngine.test.ts` "parallel chunks". Month-start run 216.0 s (1 chunk at a time) -> 61.8 s (4) -> 47.3 s (8); daily 5.2 s (4). Drafts, accounts, items, ledger identical for 1, 4 and 8 |
| 13. Review follow-ups | Done (unit tests) | PR #172 (`72ebd773`, `db660f2f`, `130efd1f`) | 2026-12-09 | `requeueFailedImport` / `purgeFailedImportFiles` in `lib/paymentImport.ts`, `retryPaymentImportCommand` in `commands/payments.ts`, `api/payment-imports/[id]/retry/route.ts`, `workers/purge-payment-import-files.ts`, `lib/billingSchedules.ts` (third tenant row), import page Retry button, run page polling, `AccountRunsTab.tsx`; AI tool `billing.retry_payment_import`. Tests: `lib/paymentImport.test.ts`, `commands/paymentImportCommands.test.ts`, `api/queuedCommandRoutes.test.ts`, `api/paymentImportDetailRoute.test.ts`, `workers/purgePaymentImportFiles.test.ts`, schedule tests, `ai-tools/billing-ai-tools.test.ts` |

## As-built notes

- Numbering order (2026-12-09, decided by Kamil in PR #172): a run's drafts
  are posted by bill date, then id (`commands/runs.ts`, keyset on
  `(COALESCE(bill_date, '0001-01-01'), id)`; the cursor stays
  `afterInvoiceId`, its key is read first, and a cursor draft that no
  longer exists starts the scan over). Before, they went by id alone, so a
  catch-up account's December draft could get a lower number than its
  November one. In a batch the rows are still locked in id order (no
  lock-order deadlocks) and numbered in the batch order
  (`lib/bulkPostDrafts.ts`). No index added: the run filter
  (`billing_invoices_run_idx`) sorted by id before too. Request and
  response unchanged.

- Phase 5 (done 2026-12-09, after first being deferred on 2026-12-08):
  the 2026-12-08 profile of the month-start run (36,560 accounts,
  `perf_jan1_seed`, 362 s, 9.9 ms per account) was 75% idle: about 22 SQL
  round trips per account, ORM no longer the bottleneck. Kamil asked for the
  batch loads anyway. Built: `preloadBillRunChunk` (`lib/billRunPreload.ts`)
  reads, once per chunk of 500 accounts, the accounts, their live items
  (ordered by `bill_account_id`, `created_at`, `id`), the recurring items'
  price phases and status periods (deleted applied ones included, as before),
  and, outside dry runs, the invoices on file for `bill_date` from the
  earliest `next_bill_date` of the chunk to `asOfDate` with the run's test
  flag. Per account the engine `em.merge`s the account into the cleared chunk
  EM and the items and status periods into the account's SAVEPOINT EM, so a
  failed account's rows are never flushed by the outcome write; phases stay
  detached (read-only). `findExistingDraftForBillDate` is gone; the
  existing-invoice check reads the preloaded map (same filter: any status,
  `document_type = 'invoice'`, not deleted). A concurrent writer between the
  preload and the account's turn is caught by the unique index
  `billing_invoices_bill_date_uq` (the `writeDraftOnce` conflict path), as
  before for a writer between the old read and the insert. The prepaid path
  is unchanged.
  - Not preloaded: usage. Rating marks records with a predicate UPDATE
    (`rated_in_bill_run_id IS NULL AND period_end <= ...`), so totals read
    before the account's transaction could leave a record ingested in
    between marked rated but not billed. Totals and the UPDATE stay in the
    account's transaction (34,172 aggregate reads in the peak run).
  - Line order: the old item read had no `orderBy`, so the order of lines on
    a draft was whatever plan Postgres chose. It is now `created_at`, `id`.
    The load test seeds items with equal `created_at`, so 4,966 of 31,143
    peak drafts (and some daily ones) list the same lines in another order;
    amounts, periods, line counts and the set of lines are identical on all
    31,143 peak and 1,590 daily drafts, and accounts, items and transactions
    are byte-identical.
  - Measured 2026-12-09 on the same machine and data, Redis queue
    (baseline = the same code without phase 5, run the same morning): month
    start 425.8 s -> 382.2 s, 797,953 -> 585,632 statements, peak heap
    403 -> 453 MB; daily (1,902 accounts) 20.5 s -> 18.5 s, 41,854 -> 30,923
    statements. Wall time falls less than the statement count because the
    rest is JS, wire time and writes.
  - The largest remaining read is the framework's, not billing's: 181,254
    reads of `encryption_maps` (31% of statements), because the encryption
    policy memo in Open Mercato 0.9.0 (`@open-mercato/shared`
    `lib/encryption/policyMemo.ts`) lives one transaction context and one
    flush, and every per-account SAVEPOINT reads the policies again. Fixed
    upstream on `main` for issue #8990 (PRs #10675, #11548, #11456:
    request-scoped memo kept across flushes that write no map, worker jobs run
    in a request scope), not in a release yet (latest 0.10.1). Not filed
    again; tracked in Kamil's Open Mercato notes. Measure the peak again
    after the framework upgrade.

- Bulk usage timing (2026-12-09, before Phase 10, which batches the index work described here): one call of 1,000 records takes 3.8 to
  5.0 s in the harness with the Redis queue on a quiet machine (2026-12-08),
  7.0 to 7.6 s with the same code on a loaded one (2026-12-09), and 11.8 to
  15.4 s in the ephemeral app, which runs the local file queue (one
  persistent `billing.usage.created` per record rewrites the queue file). The
  billing part is 3 statements per call (dedupe read, account read, one
  insert); the rest is the framework's per-record query index work, about 14
  statements per record, and 70% of its SQL time is search tokens (25,841
  records wrote 1.1 million `search_tokens` rows, mostly `search_text` and
  `source_ref`). Billing cannot batch that from inside the package. Levers,
  not applied: `OM_SEARCH_FIELD_BLOCKLIST=billing:billing_account_usage@source_ref`
  (a deployment setting; usage would no longer be found by its source
  reference), or dropping the query index for usage (the usage list would
  read the table directly). Left for a product decision.
- Phase 10 (2026-12-09, after the user asked for every further speed-up):
  - Bulk usage indexing: `indexUsageBatch` (`lib/usageBatchIndex.ts`) reads
    the call's created rows once and writes them with the framework's batch
    writer `upsertIndexBatch` (the one its reindexer uses), applies one
    coverage adjustment, and emits the per-record `query_index.vectorize_one`
    and `search.index_record` events `upsert_one` would have emitted, plus
    the tenant-wide `query_index.coverage.refresh` at most once per 5 minutes
    (the data engine's own throttle). The per-record `billing.usage.created`
    events stay, with the framework's "index managed" payload mark so the
    query index CRUD bridge skips them. Ids the batch fails or cannot read
    go through the per-record indexer; a batch error sends all of them; a
    coverage error after a successful write only logs. These are deep imports
    of `@open-mercato/core` query index internals, so the module now
    `requires` `query_index` (MIGRATION.md). Checked on the 100k data:
    25,841 records give the same 25,841 index rows, 1,633,166 search tokens,
    the same document keys and coverage as the per-record path, with 2.1
    statements per record instead of 14.
  - Outcome rows: `processAndRecord` returns the row; the chunk writes all
    its outcome rows in one flush after its last account, after a `clear()`
    (so nothing an account left in the chunk EM is flushed with them).
  - Unrated usage: `preloadBillRunChunk` reads, in one `SELECT DISTINCT`,
    which of the chunk's accounts have any unrated live usage;
    `processUsageForAccount` skips the aggregate query for the others. The
    read only skips: a record ingested between it and the account's turn is
    not marked rated and is billed in the next cycle (before, it would have
    been billed in this run if it arrived before the account's turn).
  - Measured back to back on one machine and the same datasets (baseline =
    commit `908d64a9`): month-start 344.7 s -> 286.9 s, daily 23.4 s ->
    17.8 s, bulk usage 138.7 s -> 82 to 122 s for 25,841 records in 26
    calls (3.2 to 4.7 s per 1,000). Snapshots of drafts, account dates, item
    watermarks and ledger identical for both runs. Peak heap of the bulk
    harness rose from 426 to about 720 MB (no forced GC; the batch builds a
    call's index documents and tokens at once).
- Phase 11 (2026-12-09, the user picked it from the follow-up list):
  - A profile of 500 one-by-one posts was 64% idle: about 28 statements, a
    transaction and a new Redis connection (`createModuleQueue` + `close`
    per job) per invoice. `postDraftsInBulk` posts a batch in one
    transaction (locked re-read, one account read, `lockAccounts` with
    sorted keys, `claimDocumentNumbers` for the whole batch, one flush) and
    after the commit queues every PDF freeze on one queue, reads the lines
    once and fires the same events per invoice (`emitInvoicePostedEvents`,
    now shared with `billing.invoices.post`).
  - Failures after the commit never fail the call (the batch is posted):
    each invoice's events and each account's credit check is logged on
    error and the rest goes on, like the one-by-one loop that caught every
    post.
  - The credit crossing is checked per account, invoice by invoice in
    posting order (`buildPostpaidCreditCrossingEvents` takes the list of
    amounts): checking the batch sum once would miss
    `billing.credit.near_limit` when one invoice crosses the buffer and the
    next one the limit. The event payload carries the final `creditUsed`
    (one-by-one, each event carried the total after its own invoice), and an
    account gets at most one event of each kind per batch, in crossing order
    (near limit first when an earlier invoice crossed it; one invoice that
    crosses both keeps the single-post order, over then near).
  - The bulk path is skipped (one post per draft through
    `billing.invoices.post`, as before) when the bulk transaction fails, when
    a command interceptor targets `billing.invoices.post` (it would not see
    the posts) and when the seller settings are incomplete (the loop reports
    it on the first draft and stops, as before). The `limit` stays at most
    100 drafts a call: it also bounds how many account locks one transaction
    holds. `billing.runs.post_drafts` reads the billing settings once per
    call to make that choice.
  - A draft posted or deleted by someone else between the call's draft read
    and the locked re-read is reported as `billing.invoice.not_draft`
    ("Only draft invoices can be posted"); the one-by-one path reported a
    deleted draft as "Invoice not found" with `code: null`. The response
    shape is unchanged. Failures are listed in draft order, as before.
  - Measured on the month-start run's 31,143 drafts, same database copy,
    old code vs new: 462.7 s -> 196.6 s, 873,586 -> 410,486 statements, the
    same 31,143 PDF freeze jobs, the posted rows identical. Both numbers
    include the persistent `billing.invoice.posted` subscribers (credit
    auto-apply, auto-send), which the harness runs inline; in the app they
    run in the events worker, so the request itself gains more.
- Phase 12 (2026-12-09, the user picked it from the follow-up list):
  - Chunks run on `BILLING_RUN_CONCURRENCY` workers (default 4, clamped 1 to
    8; `1` is the Phase 10 order). Each chunk forks the work EM (own
    connection and transaction). Chunks hold disjoint accounts: no row is
    locked by two chunks except the run row, whose summary write is the last
    statement of a chunk and runs under an in-process mutex held until the
    commit, so the stored summary is "committed chunks + this one" (a
    summary computed before waiting would overwrite another chunk's counts).
    Invoice and outcome inserts take only `FOR KEY SHARE` on the run row,
    which does not conflict with the summary update.
  - The lock connection's keep-alive pings are chained so they never run
    concurrently. After the first chunk failure no new chunk starts; chunks
    already running finish and commit; the run ends `failed` with the
    committed summary and rethrows the first error. Outcome refs come back
    in chunk order.
  - With more than one chunk at a time, chunks commit in any order: the
    prepaid statement and balance events of a later chunk can go out before
    those of an earlier one, and after a failure the accounts left due are
    the failed chunk's and the unstarted ones, not only a tail of the id
    order. Both were already allowed by Phase 2 (events per chunk, catch-up
    of every account still due).
  - A `BILLING_RUN_CONCURRENCY` that is not a number falls back to 4
    (`resolveBillRunConcurrency`).
  - Measured on the month-start run (36,560 accounts) with the same build:
    216.0 s with 1 chunk at a time, 61.8 s with 4, 47.3 s with 8 (peak heap
    462 and 700 MB); daily run 5.2 s with 4. Drafts, account dates, item
    watermarks and ledger identical to Phase 10 for all three. The default
    stays 4: 8 gains 14 s on the largest run for twice the connections and
    1.5 times the heap.
- Review fixes before the PR (2026-12-09): a failed run now writes the
  summary of the last committed chunk, not counts that include the chunk that
  rolled back; the prepaid statement events of a chunk are emitted under a
  fresh fork's `TransactionContext`, so an inline subscriber that resolves
  `em` never writes into the idle lock transaction; a resumed payment import
  rebuilds the allocation effects of payments an earlier attempt settled (from
  `billing_allocations` and the invoices' current status), so their
  `billing.payment.allocated` / `billing.invoice.paid` events are not lost;
  `GET /api/billing/payment-imports/{id}` answers 404 for an id that is not a
  uuid, and the payment import and invoice lists answer 400 (not 500) for an
  invalid query such as `pageSize=500`.

- Phase 7 (done): `billing.invoices.post` (invoices, credit and debit memos)
  no longer renders the PDF; after the commit it enqueues
  `{ tenantId, organizationId, invoiceId }` on the new queue
  `billing-freeze-invoice-pdf` (`FREEZE_INVOICE_PDF_QUEUE` in
  `lib/billingSchedules.ts`, not a scheduler kind; enqueue in
  `lib/pdf/freezeQueue.ts`), consumed by `workers/freeze-invoice-pdf.ts`
  (`billing:freeze-invoice-pdf`, concurrency 2, idempotent). An enqueue
  failure is logged and never fails the post. The run's "post drafts" still
  enqueues one job per draft: since Phase 11 its bulk path queues them all on
  one queue connection (`queueInvoicePdfFreezes`), its fallback goes through
  the same command. The move was
  made without the per-post measurement the phase asked for (decided when the
  phases were assigned). **MIGRATION.md:** the new queue needs a worker
  process (`mercato queue worker --all`, or
  `yarn mercato queue worker billing-freeze-invoice-pdf`); without one, PDFs
  are still frozen on first download or auto-send. Race fix in
  `freezeInvoicePdf`: the loser of the conditional claim deletes the
  attachment it stored (`deleteAttachment` in `lib/pdf/attachmentStore.ts`)
  and returns the winner's id; `getInvoicePdf` then serves the winner's file.
  `billing.invoice.posted` no longer guarantees a frozen PDF (doc in
  `events.ts`). The "Post drafts" confirm copy ("frozen PDF") is unchanged:
  still true, a moment later.
- Phase 8 (done): `workers/reconcile-prepaid-balances.ts` scans every
  balance by keyset on `id`, pages of 1,000 (`RECONCILE_PAGE_SIZE`), each
  page on `em.fork({ clear: true })` and each account on its own fork; the
  10,000-row cap and its warning are gone. Scope filters unchanged.
- Phase 4 (done): `POST /api/billing/usage/bulk` requires
  `billing.usage.ingest` (the feature of the single create), not
  `billing.usage.manage`, which does not exist; no ACL or setup change. The AI
  tool is `billing.bulk_create_usage` (registry names must match
  `^billing\.[a-z_]+$`), a confirm-required mutation in
  `ai-tools/mutation-pack.ts`, max 1,000 records like the route. Response
  `{ created, deduplicated, failed, results }`; each result is
  `{ index, id, deduplicated, error?: { code, message } }`, plus the balance
  fields for prepaid records (no tier breakdown). The route body parses only
  the count (1 to 1,000, else 400); each record is parsed in the command with
  `billingUsageRecordSchema` (extracted from `billingUsageCreateSchema`, which
  keeps its behaviour). Postpaid: raw SQL in `lib/usageBulkInsert.ts` (one
  `source_ref` lookup, one insert with app-generated ids and
  `ON CONFLICT DO NOTHING RETURNING id`; a skipped row is looked up again and
  reported as `deduplicated` with the winner's id, or
  `billing.usage.source_ref_conflict` when only a deleted row holds the key).
  The query-index upsert and persistent `billing.usage.created` stay per
  created record, queued on the data engine and flushed by the command bus
  once after the command. Prepaid records run postpaid-first, then one by one
  in input order through `executePrepaidConsume` on a fresh fork each, with
  the per-record cache clear switched off; the call clears `billing.usage`
  (plus `billing.account.transaction` when a prepaid record was consumed) once,
  by scope.
- Phase 1 (done): target accounts are read with one `em.find` of `fields:
  ['id']` and `disableIdentityMap: true`, ordered by `id` (spec: "one SQL
  query, not `em.find`"; same effect, no managed entities, and the order is
  now explicit so chunks are deterministic). Before each account the chunk EM
  is cleared and the account loaded by id. `runBillRun` returns
  `RunOutcomeRef` `{ id, billAccountId, status, draftInvoiceId, statementId }`
  (`lib/billRunEngine.ts`), not `BillingRunOutcome` entities.
- Phase 2 (done): `runBillRun` forks the work EntityManager **before**
  `withTenantLock` opens the lock transaction (a fork inherits no transaction
  context, so its writes commit on their own connection). The lock
  transaction runs only the lock and the `precheck`, and is pinged with
  `SELECT 1` before each chunk, so `idle_in_transaction_session_timeout`
  cannot kill it and the run stops if it is gone. The run row is flushed with
  no open transaction (committed at once) as `running` with
  `summary.progress = { done: 0, total }`; chunks of `BILL_RUN_CHUNK_SIZE =
  500` each run in one `em.transactional`, write `summary` with
  `nativeUpdate` at the end of the chunk, then emit the chunk's prepaid events
  and clear the list caches. An exception outside an account savepoint
  writes `failed` with `summary.error` (the message) and rethrows; caches are
  cleared. The Runs detail page shows "Processing accounts: done of total"
  for a running run and reloads on `billing.run.completed`. Since Phase 13 it
  also re-reads the run and its outcomes every 5 s while the run is `running`
  (`RUNNING_POLL_MS` in `backend/billing/runs/[id]/page.tsx`), because a
  failed, test or dry run emits no `billing.run.completed`.
- Phase 2, `billing.run.completed`: still emitted once per real run after the
  last chunk, with status `completed` or `partial_failure`. A run that ends
  `failed` on a code error rethrows before the emit, so it emits nothing
  (like a run the reaper marks `failed`).
- Phase 2, scheduled-run precheck (differs from "Consequences" above, which
  says the precheck finds the failed run and skips that day):
  `findScheduledRunForDay` (`lib/scheduledBillRun.ts`) ignores runs with
  status `failed` or `running` (`status: { $nin: ['failed', 'running'] }`).
  Why: a failed run now commits its row, and a crashed one stays `running`
  until the reaper, so the queue retry of the same day would otherwise report
  `already_ran` and leave the accounts unbilled until tomorrow. A `running`
  row seen under the lock belongs to a dead process. The retry is safe
  because every committed chunk already advanced its accounts' next bill
  date. Test: `__tests__/lib/scheduledBillRun.test.ts` ("a failed / running
  run of today does not block the retry").
- Phase 3b, progress (differs from the plan): progress lives in the
  framework ProgressJob, not a `progress` jsonb column. The import row holds
  `progress_job_id uuid`. Billing resolves `progressService` from DI by name
  (`lib/progressJob.ts`, `resolveProgressService`) with a local type of the
  methods it calls: no deep import, and `progress` is not added to
  `metadata.requires` (`index.ts` still requires `auth`, `directory`,
  `attachments`). Without the service the import runs with no job and
  `progressJobId: null`. The job is created at upload, started on claim,
  updated every 25 accounts and at the end, completed with the counts, or
  failed with the message.
- Phase 3b, contract: 202 body `{ ok, importId, progressJobId, fileName,
  rowCount, status }` (spec: `{ importId, fileName, rowCount, status }`).
  Two commands: `billing.payments.import` (parse, store `queued` with the
  file, open the job, enqueue; `enqueue: false` stores only, used by the
  demo_acme seed in `src/modules/demo_acme/seeds/billing.ts`, which then runs
  the next command itself) and `billing.payments.import_process` (the worker
  step, events after commit). Queue `billing-payment-imports`
  (`PAYMENT_IMPORT_QUEUE`), worker `billing:process-payment-import`,
  concurrency 1. An enqueue failure marks the batch and the job `failed` and
  answers 503 `billing.payment_import.queue_unavailable`.
- Phase 3b, retry (differs from the plan): the claim accepts `queued`,
  `processing` and `failed` (spec: only `queued` or `processing`) when
  `source_content` is still there. On an exception the batch is set `failed`
  with `error_message` but keeps `source_content`, and the command rethrows,
  so the queue retry resumes the same batch (spec: "clears the stored file
  text" after processing; it is cleared only on completion). Rows a previous
  attempt stored under the same import are settled, not counted as
  duplicates.
- Phase 3, insert and settle: new rows go in with set-based `INSERT ...
  ON CONFLICT (tenant_id, organization_id, source_ref) WHERE deleted_at IS
  NULL DO NOTHING RETURNING id` (the partial unique index
  `billing_payments_source_ref_uq`); a row that loses a concurrent insert is
  counted as a duplicate. Settling reads the import's payments as plain rows
  and runs per account inside `withAccountLock` on a fresh `em.fork()`.
- Phase 3b, UI: the upload dialog shows the queued batch and opens its page
  (button or Cmd/Ctrl+Enter); the import page shows the status and reloads on
  the progress job's lifecycle events (`progress.job.*`, ticks ignored), no
  polling. Live progress shows in the framework top bar.
- Phase 3b, AI tools: `billing.import_payments` (confirm-required mutation in
  `ai-tools/mutation-pack.ts`, feature `billing.payment.import`, preview card
  with line counts and totals per currency) and `billing.get_payment_import`
  (read, `ai-tools/payments-ledger-pack.ts`, feature `billing.payment.view`),
  both on the agent allowlist (`ai-agents.ts`). Spec names
  `billing_payments_import` do not fit the registry pattern
  `^billing\.[a-z_]+$`.
- Phase 6 (done): the payment list index is `(tenant_id, organization_id,
  received_at desc, created_at desc) where deleted_at is null`
  (`billing_payments_received_idx`), matching the list's
  `ORDER BY p.received_at DESC, p.created_at DESC` (`api/payments/route.ts`);
  the spec planned `created_at desc` only. `pg_trgm` is created by a guarded
  block that raises a clear error with a hint when the role may not create
  it. No `.snapshot-open-mercato.json` exists for the billing package
  (`packages/billing/src/modules/billing/migrations/` has migrations only), so
  no snapshot was updated, despite "plus snapshot" above.
- Semver: `@dainamite/billing` major (`.changeset/billing-performance-100k.md`):
  the 202 import contract and the `runBillRun` outcome refs are breaking.
  Changesets also bumps `@dainamite/cpq-billing-connector`: its peer range
  `@dainamite/billing: ^1.1.0` goes out of range
  (`onlyUpdatePeerDependentsWhenOutOfRange` in `.changeset/config.json`).
- The `scripts/perf/billing/experiments/` prototype patch was removed: the
  shipped engine supersedes it.

## Changelog

- 2026-12-08: Draft from the 100k load test findings.
- 2026-12-08: Approved by Kamil; payment import moves to a queued job now.
- 2026-12-08: Synced with perf/billing-100k: phases 1, 2, 3, 3b, 4, 6, 7, 8
  built; 5 and 9 in progress. Data Models and API Contracts describe the
  code; As-built notes for the ProgressJob, the import contract and retry,
  the scheduled-run precheck, the index shape, semver.
- 2026-12-09: Phase 5 built after all (batch loads per chunk), load test
  rerun; usage indexing kept; encryption policy memo fixed upstream, not
  filed.
- 2026-12-09: spec-keeper sync with perf/billing-100k: Status Implemented
  (every phase in the code with tests, billing unit suite green); Phase 5
  note checked against `lib/billRunPreload.ts`, `lib/billRunEngine.ts` and
  `lib/itemSchedules.ts`; Phase 4 points to its As-built note; Phase 9 row
  dated for both load-test runs. Related specs synced: `xd-249-billing-spec.md`,
  `2026-11-14-billing-payments.md` (already), `2026-11-14-billing-invoice-documents.md`,
  `2026-11-14-billing-credit-debit-memos.md`, `SPEC-002-2026-06-17-prepaid-billing.md`,
  `2026-11-14-billing-improvements-requirements.md`.
- 2026-12-09: Phase 10 (bulk usage index batch, outcome rows per chunk,
  unrated-usage precheck) built and measured; bulk usage acceptance met in
  the harness.
- 2026-12-09: Phases 11 (bulk post of a run's drafts) and 12 (parallel
  chunks) built and measured; results identical, posting 2.4 times and the
  month-start run 3.5 times faster.
- 2026-12-09: spec-keeper sync with `e4cf343f`: commits in the
  Implementation Status table, post-drafts contract (unchanged) and
  `BILLING_RUN_CONCURRENCY` in API Contracts, acceptance criteria for Phases
  11 and 12, As-built notes on the `not_draft` report of a deleted draft,
  chunk commit order and the Phase 7 freeze path. Related: `xd-249-billing-spec.md`
  no longer says chunks run one at a time.
- 2026-12-09: AI tool `billing.post_bill_run_drafts` for
  `POST /api/billing/runs/{id}/post-drafts` (the user asked for it in PR #172):
  approval card, one batch per call, billing agent allowlist and manual.
- 2026-12-09: posting order of a run's drafts is bill date, then id (one
  account's numbers follow its bill dates); invoice status badge on the
  invoice detail translated (`lib/invoiceStatusLabel.ts`).
- 2026-12-09: bot review follow-ups: credit events in crossing order, a
  failed run's status write can no longer mask the run error, PDF freeze
  queue logs through the module logger, typed `openApi` on the payment
  import and post-drafts routes, AI card says "Failed to load run" on a 5xx.
- 2026-12-09: Phase 13 (bot review follow-ups picked by the user): retry of
  a failed payment import (route, command, page action, AI tool), daily purge
  of the files of imports failed for 30 days or deleted (third tenant
  schedule row; tenant delete removes every tenant row), Bill Run page polls
  while running, account Runs tab shows the outcome status label.
- 2026-12-09: post-drafts cursor key read scoped to the run (bot note): an
  `afterInvoiceId` that is not an invoice of this run starts over, like a
  deleted cursor draft, instead of shifting the keyset.
- 2026-12-09: a failure to open the import's progress job (upload or
  retry) now fails the batch with its file kept and answers 503, like a dead
  queue (bot note: the batch stayed `queued` with no job and no retry).
- 2026-12-09: spec-keeper sync with main `f2607504`: PR #172 merged
  (`a7b254aa`) and released in `@dainamite/billing` 2.0.0 (PR #158); status
  block, Implementation Status (commits of Phases 11 and 13), Phase 2 note on
  the run page (it polls while running since Phase 13). Related specs synced
  on the same day: `2026-11-14-billing-payments.md`,
  `2026-11-14-billing-invoice-documents.md`,
  `2026-11-14-billing-standalone-invoice-ledger.md`,
  `SPEC-002-2026-06-17-prepaid-billing.md`, `xd-249-billing-spec.md` and
  the other billing specs (status blocks).
