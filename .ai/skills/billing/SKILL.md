---
name: billing
description: Top-level orientation for Dainamite recurring billing (`@dainamite/billing`, XD-249) and the CPQ to billing glue (`@dainamite/cpq-billing-connector`). Load for any task touching `packages/billing/` or `packages/cpq-billing-connector/`, or when the user talks about billing accounts, billing items, bill runs (real / test / dry), chunked or parallel bill runs, catch-up, bill cycle / bill cycle day, charge timing (in advance / in arrears), proration, usage rating, bulk usage ingest, draft or posted invoices, posting a run's drafts, invoice numbering, VAT, invoice PDF or email, credit / debit memos, payments, CSV payment import (queued job, retry, file purge), allocation, account credit, prepaid balance, top-ups, statements, credit limit, item price change, item dates, own billing period, line status (pause / suspend / grace), price phases, credit reason, billing performance at 100k accounts, or CPQ subscription activation / amend / renew / cancel / item status reaching billing. Routes to the right sub-skill and lists canonical files, invariants and known gaps.
paths:
  - "packages/billing/**"
  - "packages/cpq-billing-connector/**"
  - "manuals/billing-*.md"
  - "manuals/cpq-billing-end-to-end.md"
---

# Billing: Module Overview

Two packages, both L2 (`@dainamite/*`, see
[SPEC-001](../../specs/SPEC-001-2026-04-23-module-distribution-architecture.md)):

| Package | Module id | Source |
|---|---|---|
| `@dainamite/billing` | `billing` | `packages/billing/src/modules/billing/` (called `BL/` below) |
| `@dainamite/cpq-billing-connector` | `cpq_billing_connector` | `packages/cpq-billing-connector/src/modules/cpq_billing_connector/` (called `CN/` below) |

Versions on `main` (2026-12-15 Version Packages): `@dainamite/billing`
**2.5.0** (last major 2.0.0: the queued payment import, see `MIGRATION.md`
"Performance at 100k accounts"), `@dainamite/cpq-billing-connector` **6.4.1**
(peers `@dainamite/billing ^2.0.0`, `@dainamite/cpq ^1.10.0`). Check
`packages/*/package.json` and pending `.changeset/*.md` before quoting a version.

Both are registered in `src/modules.ts` after `cpq`, connector last. Billing
does not import CPQ. The connector is the only place where CPQ and billing
meet, and it writes to billing only through billing's command bus
(`CN/lib/billingApiClient.ts`).

## Authority: which source wins

| Concern | Authority |
|---|---|
| Framework rules (tenant scoping, no cross-module ORM, openApi, `requireFeatures`, i18n, icons) | [`AGENTS.md`](../../../AGENTS.md), `node_modules/@open-mercato/core/AGENTS.md` |
| Generic engineering bar, scale-first | [`engineering-principles`](../engineering-principles/SKILL.md) |
| New or changed route ships with its AI tool | [`mcp-tools`](../mcp-tools/SKILL.md) |
| Unit test patterns (mock EM, error forms) | [`unit-tests`](../unit-tests/SKILL.md) |
| Playwright tests | [`integration-tests`](../integration-tests/SKILL.md) |
| Verified pitfalls | [`.ai/lessons/`](../../lessons/README.md): `billing.md`, `cpq.md`, `packaging.md`, `environment.md` |
| What the code does today | **The code.** Specs and READMEs drift (see "Known gaps"). When a doc disagrees with code, trust the code and say so. |
| Upgrade notes per release | [`packages/billing/MIGRATION.md`](../../../packages/billing/MIGRATION.md) (newest section first) |
| Operator behaviour | [`manuals/billing-ui-testing.md`](../../../manuals/billing-ui-testing.md), [`manuals/cpq-billing-end-to-end.md`](../../../manuals/cpq-billing-end-to-end.md), [`manuals/billing-ai-agent.md`](../../../manuals/billing-ai-agent.md) |
| Original design (partly stale) | [`specs/implementation/xd-249-billing-spec.md`](../../../specs/implementation/xd-249-billing-spec.md) plus the `.ai/specs/*billing*` specs |

## Vocabulary

- **Billing Account** (`BillingAccount`): the invoice anchor. Owns currency, `next_bill_date`, `last_bill_date`, `bill_cycle_day`, `billing_mode` (`postpaid` / `prepaid`), `credit_limit`, invoice language, address. `customer_id` is an FK string.
- **Billing Item** (`BillingItem`): a charge on an account. Type `one_time`, `recurring` or `usage`. Recurring items have `charge_timing` (`in_advance` default / `in_arrears`), `prorate`, `bill_start_date`, `bill_end_date`, the `billed_to_date` watermark, `tax_rate`, `price_basis`, `source_ref`.
- **Usage** (`BillingAccountUsage`): uploaded quantities per `uom_code`, rated by the usage item.
- **Bill Run** (`BillingRun` + `BillingRunOutcome` per account): one execution of the cycle for a tenant, mode `real` / `test` / `dry`, trigger `manual` / `schedule`.
- **Invoice** (`BillingInvoice` + `BillingInvoiceLine`): billing-owned documents. `document_type`: invoice, credit memo, debit memo, receipt. Draft, then posted (immutable).
- **Payment / Allocation / Payment import**: money in, moved onto receivables.
- **Balance / Transaction / Top-up / Statement**: the prepaid side (SPEC-002).
- **Settings** (`BillingSettings`): seller, bank, payment terms, default VAT, number masks, the opt-in scheduled Bill Run (`scheduledRunEnabled`, `scheduledRunTime` HH:MM UTC). Page: `/backend/config/billing`.

## Invariants and traps

1. **Every run catches up.** A run bills every due bill date up to `asOfDate`, one draft per bill date, capped at `CATCH_UP_HARD_CAP = 60` per account (`BL/lib/billRunEngine.ts`, `BL/lib/prepaidPeriodClose.ts`).
2. **Only `real` runs advance state** (`next_bill_date`, `billed_to_date`, usage marked rated). `test` persists drafts with `test_run = true` and can be repeated. `dry` persists nothing.
3. **Anti-duplicate guards:** an open draft for the same `(account, bill_date, test_run)`, plus the per-item `billed_to_date` watermark. Items and usage are idempotent on `source_ref` (`BL/lib/idempotency.ts`). Bulk usage (`POST /api/billing/usage/bulk`, `billing.usage.bulk_create`, 1 to 1,000 records, feature `billing.usage.ingest`) keeps that per record: one query for stored keys, dedupe inside the call, one multi-row insert with `ON CONFLICT DO NOTHING` (a lost race reports the winner as `deduplicated`, `BL/lib/usageBulkInsert.ts`); prepaid records go through the single consume one by one in input order. The created postpaid rows are written to the query index in one batch (`BL/lib/usageBatchIndex.ts`, the framework's reindexer writer; their `billing.usage.created` payloads carry the framework's "index managed" mark so the CRUD bridge does not index them again); a row the batch could not index goes through the per-record indexer. This is why `index.ts` requires `query_index`. Each record gets its own result; a bad one never fails the call.
4. **`next_bill_date` is the START of the period billed in advance**, not the day after an arrears period (`packages/billing/MIGRATION.md`, Spec A).
5. **Concurrency:** one run per tenant (`BL/lib/tenantLock.ts`, busy maps to HTTP 409), one SAVEPOINT per account. A run commits in chunks of 500 accounts, so its `running` row, progress and finished chunks are visible while it runs, and a run stopped by an error ends `failed` keeping them. Up to `BILLING_RUN_CONCURRENCY` chunks (default 4, 1..8; `1` = one after another) run at once, each on its own fork and connection: chunks hold disjoint accounts and the run row is the only shared row, written under an in-process mutex together with the chunk commit ([`bill-runs`](bill-runs/SKILL.md)). Posting and allocation take the per-account advisory lock (`BL/lib/accountLock.ts`; the bulk post takes all of a batch's keys sorted in one statement, `lockAccounts`).
6. **Post is one transaction:** it claims a gap-free number (`BL/lib/numbering.ts`), freezes buyer and seller snapshots, sets issue and due dates. After commit it enqueues the PDF freeze (queue `billing-freeze-invoice-pdf`, worker `BL/workers/freeze-invoice-pdf.ts`; the first download or auto-send freezes it if it comes first, `BL/lib/pdf/invoicePdf.ts`) and emits `billing.invoice.posted`. Test-run drafts and incomplete seller settings are refused (`BL/commands/invoices.ts`). Posting a run's drafts (`billing.runs.post_drafts`) does the same for a whole batch in one transaction (`BL/lib/bulkPostDrafts.ts`, one number claim `claimDocumentNumbers`, same fields and events) and falls back to one `billing.invoices.post` per draft when that transaction fails or a command interceptor targets `billing.invoices.post`; a change to the single post must be mirrored there ([`documents`](documents/SKILL.md)).
7. **Posted documents are immutable.** Corrections are credit or debit memos, never edits.
8. **Receivable totals are recomputed** from active allocations, never incremented (`BL/lib/allocation.ts`). Money is handled as integer cents internally.
9. **Prepaid ledger is append-only:** `balance == SUM(amount) == latest.balance_after` (`BL/lib/balanceLedger.ts`). `billing_mode` cannot change after create.
10. **Prepaid statements attribute charges by `metadata.bill_date`, never `created_at`** (lessons, "Billing").
11. **`tax_rate` is snapshotted** on the item at create and on every line. A default change never re-prices existing items.
12. **Events fire after commit.** Declare every `(entity, action)` a command emits in `BL/events.ts`, or `BL/__tests__/events.test.ts` fails. The same test fails when a declared lifecycle event has no emitter in the source (`billing.run.completed` had none until 2026-12-02).
13. **The connector is idempotent** through deterministic `source_ref` keys `cpq-<subId>-<subItemId>-<chargeType>` (`CN/lib/chargeMapper.ts`).
14. **During `mercato init`, persistent subscribers (the connector) do not run inline** (lessons, "CPQ"). Seeds call the handler inline.
15. **Background work needs a queue worker.** The bank CSV import (queue `billing-payment-imports`, upload answers 202, [`payments`](payments/SKILL.md)) and the PDF freeze after post (`billing-freeze-invoice-pdf`) run in queue workers, besides the scheduler queues (`billing-scheduled-bill-run`, `billing-reap-stale-runs`, `billing-reconcile-prepaid-balances`, `billing-purge-payment-import-files`) and the directory sync retries (`billing-schedule-sync`). `mercato queue worker --all` covers them; separate worker processes must list each queue (`MIGRATION.md` lists the commands).
16. **Scale to 100k accounts.** Loops over accounts or rows keep the EntityManager small (ids first, `em.clear()` or a fresh fork per account, chunked commits, plain data between steps) and read in keyset pages, never one transaction or one identity map for everything (lessons, "Billing"). Hand-written list SQL needs an index per sort and search: `Migration20261208000000_billing_performance` adds invoices by `created_at` and number trigram, payments by `received_at`, account name trigram (requires the `pg_trgm` extension; the migration raises a hint when the role cannot create it). Measure with the perf kit [`scripts/perf/billing/`](../../../scripts/perf/billing/README.md).
17. **Accounts list "needs attention" (spec 2026-12-15 B1, `BL/lib/accountIssues.ts`).** `GET /api/billing/accounts` filters `fundingState` (csv, through the route's `joins` on `billing_account_funding`, an EXISTS, never an id list), `hasShortfall` (open reservation with `requirement > reserved`), `suspended` (a live item, i.e. not deleted, `is_active`, `bill_end_date` null or not before today, with a `suspended` status period covering today) and `needsAttention` (one UNION of shortfall, grace / lapsed, suspended, overdue). The id-list filters and `hasOverdue` are intersected with each other and `?id=` (`intersectIds`); no tenant or organization scope = no match. Row fields `funding_state`, `grace_until`, `unfunded_from`, `shortfall`, `suspended_items` come from `afterList` (one query per page) and are never stored on the account (A6). `billing.list_accounts` takes the same filters. For a known set of accounts use `fetchNeedsAttentionAmong` (same rule, narrowed in SQL), never the organization-wide id list. Filter membership is cached with the page: see the cache bullet in "Known gaps".
18. **Backoffice screens (fix/walix-iteration-2-ui-findings, U1 to U3; guarded by `BL/__tests__/uiConsistency.test.ts`).** (a) Never call a route the role lacks: the framework's `apiFetch` toasts "Access denied" and throws `ForbiddenError` on a feature 403 before the caller can catch it. Gate optional reads on `useFeatureAccess(feature)` (`BL/components/useFeatureAccess.ts`, from the shell's `grantedFeatures`, no request; pure logic `featureAccessOf` / `mayCall` in `BL/lib/featureAccess.ts`); with no feature list (`unknown`) send `QUIET_FORBIDDEN_HEADERS`. `/api/billing/settings` as a hint (VAT, gateway capability) only through `useOptionalBillingSettings`. (b) Every list loader is last-request-wins: `useLatestRequest()` (`BL/components/useLatestRequest.ts`, pure `BL/lib/requestSequence.ts`), `begin()` per load, pass `signal`, apply rows / errors / `loading` only while `isCurrent()` (a saved Perspective fires an unfiltered and a filtered request). (c) Money only through `formatBillingMoney(value, currency, locale)` (`BL/lib/displayMoney.ts`) with the UI locale; no own `Intl.NumberFormat`, no `toFixed` + code. Documents use `formatDocumentMoney` (`BL/lib/pdf/invoiceModel.ts`, invoice language). (d) Lists render `BillingDataTable`, never the framework `DataTable`: with `perspective` and `filters` it saves the filters in saved views as the v2 advanced-filter tree core keeps and maps them back (`BL/components/useSavedViewFilters.tsx`, `BL/lib/savedViewFilters.ts`); core drops flat `filterValues` on read.
19. **Customer Billing tab (spec 2026-12-15 iteration 3, B4).** `BL/widgets/injection/customer-billing-accounts/` (id and `groupId` keep their old names) renders `BL/components/customer/` cards and the sub-tabs Billing accounts / Invoices / Payments. `GET /api/billing/customers/{id}/summary` (`BL/lib/customerSummary.ts`) is one fixed set of grouped queries: never call the per-account summary per account, never add amounts across currencies. Its counts must equal the lists filtered by `customerId` (`customerAccountsClause`, `BL/lib/customerAccountsFilter.ts`): deleted accounts and test-run documents are out on both sides. `customer_id` is text, not a uuid.

## ACL feature prefixes

Billing (`BL/acl.ts`): `billing.account.*`, `billing.item.*`, `billing.usage.*`,
`billing.run.*` (`trigger`, `dry_run`, `view`, `delete`), `billing.invoice.*`
(`post`, `edit_draft`, `view`, `send`, `correct`), `billing.payment.*`
(`view`, `manage`, `import`), `billing.balance.*`, `billing.topup.*`,
`billing.statement.*`, `billing.funding.*`, `billing.credit.view`, `billing.settings.*`.
Connector (`CN/acl.ts`): `cpq_billing_connector.*`. Do not invent new prefixes.
After adding a feature, add it to `setup.ts` `defaultRoleFeatures` and run
`yarn mercato auth sync-role-acls`.

## Commands

| Goal | Command |
|---|---|
| Rebuild packages (dev server and generator read `dist`) | `yarn build:packages` |
| Regenerate registries (after building) | `yarn generate` |
| Typecheck one package | `yarn workspace @dainamite/billing typecheck` (or `@dainamite/cpq-billing-connector`). It excludes tests; CI runs the root `yarn typecheck`, which includes them. |
| Billing unit tests | `yarn test packages/billing` |
| Connector unit tests | `yarn test packages/cpq-billing-connector` |
| Integration tests | `yarn test:integration` (discovers `__integration__/TC-*.spec.ts`). Billing specs: `BL/__integration__/TC-BILL-*.spec.ts` (001 to 026); connector: `CN/__integration__/TC-CONN-001.spec.ts` to `TC-CONN-003.spec.ts` (see [`connector`](connector/SKILL.md) "Traps"). TC-BILL-009 needs a queue worker (queued import). A single spec: `npx playwright test --config .ai/qa/tests/playwright.config.ts <path>` |
| Demo data | `yarn mercato billing seed [--reset]` (`BL/cli.ts`) |
| Register billing scheduler rows for existing tenants and organizations (after an upgrade that adds a row kind, e.g. the import file purge in 2.0.0) | `yarn mercato billing schedule [--run] [--tenant <id>] [--org <id>]` |
| Performance at scale (throwaway Postgres only) | [`scripts/perf/billing/README.md`](../../../scripts/perf/billing/README.md): 100k-account dataset (`generate-history.sql`), in-process `harness.mjs`, `api-bench.mjs` |

## Migrations for `@dainamite/*` packages

`yarn mercato db generate` writes **no** migration for package modules, even
after a build (lessons, "Packaging and release"). Hand-write the migration in
`BL/migrations/` (or `CN/migrations/`) in the generator's style, mirroring
`data/entities.ts` 1:1, and update the module's
`migrations/.snapshot-open-mercato.json` in the same PR if it has one (billing
has none on `main` today; CPQ does). A shape test under `BL/__tests__/migrations/` (additive, `if not exists`, `down()` mirrors `up()`) pins a hand-written migration (`billingPerformance.test.ts`). Confirm with the user before
`yarn mercato db migrate`. Add a section to `packages/billing/MIGRATION.md`.

## Definition of Done (billing additions)

- [ ] Before a change to an entity, event, ACL feature, validator, route contract, AI tool or subscriber, or one spanning billing and the connector: run [`impact-analysis`](../impact-analysis/SKILL.md).
- [ ] Entity change: hand-written migration (+ snapshot if present), `data/validators.ts`, `MIGRATION.md` section.
- [ ] Changeset in `.changeset/` for each touched package. A billing contract change usually needs a connector release too.
- [ ] Every new or changed route: `openApi`, `requireFeatures`, and its AI tool in `BL/ai-tools/*-pack.ts` with tests, per [`mcp-tools`](../mcp-tools/SKILL.md). If a write is deliberately not exposed, say so in the PR.
- [ ] Events declared in `events.ts`. i18n keys in `BL/i18n/` (en, pl, plus the others present), checked by `BL/__tests__/i18n/dictionaries.test.ts`.
- [ ] Unit tests for every changed `lib/` and command. Integration test (`TC-BILL-*` / connector) for a new operator flow.
- [ ] Manual updated (`manuals/billing-*.md` or `manuals/cpq-billing-end-to-end.md`) when operator behaviour changes.
- [ ] A new verified pitfall goes into `.ai/lessons/` ([`lessons`](../lessons/SKILL.md)).
- [ ] `yarn build:packages`, root `yarn typecheck`, `yarn test`, then run `/pre-pr-verify` ([`pre-pr-verify`](../pre-pr-verify/SKILL.md)) before opening the PR.

## Routing

| Task | Sub-skill |
|---|---|
| Bill runs, cycles, catch-up, proration, usage rating, test / dry runs, scheduled runs, reaper, scheduler entries | [`bill-runs`](bill-runs/SKILL.md) |
| Invoices, drafts, posting, numbering, VAT, PDF, email, credit / debit memos, settings | [`documents`](documents/SKILL.md) |
| Payments, CSV import (queued job, retry, file purge), matching, allocation, account credit | [`payments`](payments/SKILL.md) |
| Prepaid balance, usage consume, top-ups, statements, credit limit | [`prepaid`](prepaid/SKILL.md) |
| Accounts list filters (needs attention, funding state, shortfall, suspended lines), account detail header (Copy ID, `copy-id`) | invariant 17 above, [`prepaid`](prepaid/SKILL.md) (funding state), `BL/lib/accountIssues.ts`, `BL/lib/detailHeaderActions.ts` |
| Backoffice screens: optional reads behind ACL features (Access denied toasts), list loaders (stale rows after a filter), money format | invariant 18 above, `.ai/lessons/billing.md` |
| Customer "Billing" tab (cards, sub-tabs Billing accounts / Invoices / Payments), `GET /api/billing/customers/{id}/summary`, `billing.get_customer_summary`, `customerId` / `customerKind` on invoice and payment lists | invariant 19 above, `BL/lib/customerSummary.ts`, `BL/components/customer/`, `BL/widgets/injection/customer-billing-accounts/`, `BL/__integration__/TC-BILL-026.spec.ts` |
| Item dates, price change, credit reason, own billing period, line status periods, price phases, line periods on invoices, item billing state | [`item-schedules`](item-schedules/SKILL.md) |
| CPQ subscription events (incl. item status and terminate) to billing, order billing setup tab | [`connector`](connector/SKILL.md) |
| Performance at 100k accounts (measure before and after) | [`scripts/perf/billing/README.md`](../../../scripts/perf/billing/README.md), [perf spec](../../specs/2026-12-08-billing-performance-100k.md), invariant 16 |
| AI tools and agent | [`mcp-tools`](../mcp-tools/SKILL.md), `BL/ai-tools/`, `BL/ai-agents.ts`, `manuals/billing-ai-agent.md` |

## Known gaps (do not trust the docs listed here)

**Untested code** (no unit test of its own; checked 2026-12-09):
- lib: `balanceEvents.ts`, `paymentGateway.ts`, `billRunLabel.ts`; only mocked: `allocationEvents.ts`, `prepaidConfig.ts`; only through a caller's test: `usageBulkInsert.ts` (`usageBulk.test.ts`), `invoicePostEvents.ts` (post tests), `itemStatusPeriods.ts` (`commands/itemStatusPeriods.test.ts`), `commandRoute.ts` (`api/queuedCommandRoutes.test.ts`), `documentParties.ts` (the oracle in `bulkPostDrafts.test.ts`). `usageRunner.ts` (203 lines): only the unrated-usage skip is tested (`usageRunner.test.ts`), not the aggregate and the rated UPDATE.
- commands: `settings.ts` (only the scheduled-run part, `settingsSchedule.test.ts`), `statements.ts`, the single `billing.usage.create` in `usage.ts` (only its list-cache clearing, `usageListCache.test.ts`; `billing.usage.bulk_create` has `usageBulk.test.ts`).
- subscribers: `credit-memo-auto-send`, `debit-memo-auto-send`, `debit-memo-apply-credit`; the four `prepaid-topup-*` only for their cache wiring (`prepaidTopupListCache.test.ts`). Connector: `cpq-subscription-merged`, `lib/arcBillStart.ts` and `lib/orderReference.ts` only through the subscriber tests.
- API routes: only `payment-imports` (list, `[id]`), `payments/import`, `payment-imports/[id]/retry` and `usage/bulk` have route tests (`BL/__tests__/api/`); every other route is tested only through its command.
- No Playwright coverage for top-ups, statements, item price change, account export, convert-to-topup, payment import retry, bulk usage, posting a run's drafts or the accounts list issue filters. The connector has `TC-CONN-001` to `TC-CONN-003`.

**Routes without an AI tool:** single invoice post (a real run's drafts have
`billing.post_bill_run_drafts`) / send / memos / draft line edits, the single
usage create (ingest goes through `billing.bulk_create_usage`), account create /
update, item create / delete / change price, run retry-failed / delete,
payment allocate / assign / ignore, top-ups, statements generate,
settings (deliberately: the scheduled Bill Run switch must not be agent-writable,
see `manuals/billing-ai-agent.md`), export, transaction adjust.

**Framework workarounds (keep until upstream is fixed):**
- Billing's commands have no `buildLog`, so the command bus never clears the CRUD API list cache for them. Every write that changes a cached billing list outside its `makeCrudRoute` handler clears the affected lists through `invalidateBillingListCache` (`BL/lib/crudListCache.ts`, keys in `BILLING_CACHE_RESOURCES`): item and account commands, `runBillRun` after each chunk commit and when the run ends (`BILL_RUN_CACHE_RESOURCES`), `billing.runs.delete`, the stale-run reaper, `billing.transactions.adjust`, `billing.usage.create`, `billing.usage.bulk_create` (once per call, scope only), `captureTopup` / `transitionTopupByPaymentId` (top-up subscribers, convert to top-up). The accounts list is also cleared (spec 2026-12-15 B1) by the funding check (`runFundingCheck` option `cache`: command, scheduled Bill Run, CLI), the wallet payment, a `reserve` top-up capture or balance adjustment, the status-period commands and their undo, and every item write (once per organization). A new write path (connector, action route, worker, AI tool, raw SQL) must do the same, or its list shows the old row while the cache is on. Columns added in `afterList` (accounts' balance due and funding fields, items' account name) are recomputed on each cache hit and need nothing, but `buildFilters` is not re-run on a hit: which accounts a filter such as `needsAttention`, `suspended` or `hasOverdue` returns stays as cached until a clear or the TTL. Payment allocations, reservation increase / release and the date alone (a period starting today, an invoice falling overdue) do not clear it (lessons, "framework" and "billing"; TC-CPQ-ARC-014).
- `schedulerService.register()` (`@open-mercato/scheduler` 0.9.0) skips the side effects of the scheduler's CRUD commands, so every billing registration clears the cached scheduled-jobs list pages itself (`invalidateScheduledJobListCache`, CRUD API cache) and pushes the row to the query index (`refreshScheduledJobIndex`), both in `BL/lib/billingSchedules.ts` (lessons, "framework"). The scheduler's own worker updates `last_run_at` / `next_run_at` without clearing the cache either, so with the CRUD API cache on those columns can lag in the list.

**Docs that disagree with the code:**
- `xd-249-billing-spec.md` says invoices reuse core `sales` and runs follow a per-tenant cron expression. Billing owns `billing_invoices` (Spec 0), and the schedule is an opt-in daily time per organization (`billing_settings.scheduled_run_enabled` / `scheduled_run_time`), see its As-built notes.
- The SPEC-002 section of `packages/billing/MIGRATION.md` says `payment_gateways` is required. It is optional (`BL/lib/paymentGateway.ts`); `BL/index.ts` requires `auth`, `directory`, `attachments`, `query_index` (the last since 2.0.0).
