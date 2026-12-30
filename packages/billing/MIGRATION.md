# @dainamite/billing — migration notes

Schema changes ship as MikroORM migrations under
`src/modules/billing/migrations/`. After upgrading the package, run:

```bash
yarn mercato db migrate
```

Migrations are additive and tenant-safe — they never drop or rewrite existing
billing data.

---

## Charged grace, grace day count (2026-12-30, Walix iteration 6)

**No migration.** Two behaviour changes in funded prepaid (`reserve`):

- `unfundedDaysPolicy: 'waive'` waives only the lapsed days. The grace days
  `[unfundedFrom, graceUntil]` are charged, so the amount that reactivates an
  account is one full period plus those days, and one episode can have two rows
  in `billing_account_no_charge_windows` (`unfunded_charged`, then
  `unfunded_waived`). `waivedFrom` / `waivedTo` of
  `billing.account.funding_reactivated` are the lapsed days and are absent when
  there are none. `charge` does not change.
- The start day is the first grace day: `graceUntil = start + max(days, 1) - 1`.
  A consumer that computes the date itself must do the same. A grace that
  already runs keeps its stored last day.
- `GET /api/billing/accounts/{id}/funding` adds `reactivation.windows`.
- Items with `prorate: false` bill no partial period, so their grace days are
  not charged, as before with `charge`.

---

## List search, Modify Period, service period end on screens (2026-12-28, Walix iteration 5)

**No migration.** Additive.

- `search` on the billing lists matches every visible column, not only the
  description or a full UUID: names (account, customer), statuses and types by
  their label in any UI language, dates and amounts. `GET
  /api/billing/transactions` and `/statements` accept `search`.
- New `POST /api/billing/accounts/{id}/funding/modify-grace` (features
  `billing.funding.manage` and `billing.account.manage`): moves the last day of
  a running grace and / or sets `renewalGraceDays`. A last day that has passed
  answers 409 `billing.funding.grace_end_passed` until `confirmLapse: true` is
  sent; then the account lapses (`billing.account.funding_lapsed`).
- New event `billing.account.funding_grace_changed`
  (`previousGraceUntil`, `graceUntil`, `unfundedFrom`, `userId`). `lastTrigger`
  of a funding row can be `operator`.
- `GET /api/billing/accounts/{id}/funding` adds `renewalGraceDays` and
  `defaultRenewalGraceDays`.
- `servicePeriodEndDisplay = next_day` now applies to the back-office screens as
  well as to the documents. API values and calculations do not change.
- New `GET /api/billing/display-settings` (any signed-in user):
  `{ servicePeriodEndDisplay, allowFutureProcessingDates }`.

---

## Customer link, attention reasons, grace on a short increase (2026-12-21, Walix iteration 4)

**No migration.** Additive and opt-in.

- The customer link on a billing account (`CustomerLabel`, `customerDetailHref`)
  opens `/backend/customers/people-v2/:id` or `/backend/customers/companies-v2/:id`
  (it was the v1 page, which has no Billing tab). A test that expects the v1
  URL must follow.
- `GET /api/billing/customers/{id}/summary` adds `attention[]`: the accounts
  counted in `needs_attention`, each with `funding_state` (`grace` / `lapsed` /
  null), `grace_until`, `shortfall`, `suspended_items` and `overdue_amount`.
- `POST /api/billing/accounts/{id}/reservation/increase` accepts `onShortfall`
  (`refuse`, the default, or `grace`) and `graceFrom` (`YYYY-MM-DD`). With
  `grace` a short increase is accepted: the requirement grows, the wallet holds
  what it has, and a `funded` account enters installation grace from
  `graceFrom` (event `billing.account.funding_grace_started`, trigger
  `activation`). The answer adds `funding { state, graceUntil, graceStarted }`.
  `release-increase` of such an increase ends the grace it started (event
  `billing.account.funding_restored`). Callers that send nothing new see no
  change.

---

## Invoice email delivery visibility (2026-12-17)

**Migration:** `Migration20261217100000_billing_invoice_delivery_status`. Run
`yarn mercato db migrate`. It adds the nullable column
`billing_invoices.delivery_status` (`sent` / `failed` / null), backfills it from
the existing `metadata.deliveries` log and creates the index
`billing_invoices_delivery_idx`. Additive and idempotent. **Run it before the
new version serves traffic:** the entity maps the column, so every read of a
billing document (list, detail, post, send) fails until it exists.
With a rolling deploy, an old instance that sends a document after the
migration appends to the log without setting the column: rerun the backfill
UPDATE from the migration once the rollout ends (idempotent, touches only rows
with `delivery_status` null).

- `delivery_status` is written only by `sendInvoice` (`appendDelivery`), in the
  same UPDATE as the log entry. Code outside the package that appends to
  `metadata.deliveries` directly must set the column too, or the invoice list
  shows the old state.
- `GET /api/billing/invoices`: each row adds `delivery_status` (`not_sent`,
  `sent`, `failed`; null for drafts, test documents and top-up receipts) and the
  list takes the optional filter `delivery=not_sent|sent|failed` (any other value
  answers 400). Same filter on the AI tool `billing.list_invoices`.
- New in-app notification type `billing.invoice.send_failed` (users with
  `billing.invoice.send` of the organization) when an automatic document email
  fails; a later successful send removes it (a failure processed after that
  send is skipped). Errors meaning email is not set up
  at all (`EMAIL_TRANSPORT_NOT_CONFIGURED`, `EMAIL_FROM_NOT_CONFIGURED`,
  `SYSTEM_EMAIL_CHANNEL_NOT_CONFIGURED`, `SYSTEM_EMAIL_CHANNEL_UNAVAILABLE`)
  collapse into one notification per organization instead of one per document.
  Two new persistent subscribers
  (`billing-invoice-send-failed-notify`, `billing-invoice-sent-clear-notify`):
  deployments with separate event workers pick them up after the upgrade.

---

## Grace visibility, customer Billing tab (2026-12-15, Walix iteration 3)

**No migration.** Additive, with one label change on the customer page.

- **Customer tab renamed.** The tab injected into the person and company pages
  is now "Billing" (it was "Billing accounts") and has the sub-tabs Billing
  accounts, Invoices and Payments. The widget id
  (`billing.injection.customer-billing-accounts`), the group id used in
  `?tab=billing-accounts`, the label key (`billing.customerAccounts.tab`) and the
  priority are unchanged. If your app overrides that key, update the text; if a
  test finds the tab by its name, match "Billing" exactly.
- `GET /api/billing/invoices` and `GET /api/billing/payments`: new optional
  filters `customerId` (every billing account of one CRM person or company that
  is not deleted) and `customerKind` (`person`, `company`). `customerKind`
  without `customerId` now answers 400; before, both parameters were ignored and
  the list came back unfiltered.
- New `GET /api/billing/customers/{id}/summary?customerKind=`
  (`billing.account.view`): account counts, one `totals` row per currency, and
  `invoice_count` / `payment_count` (null without `billing.invoice.view` /
  `billing.payment.view`). New AI tool `billing.get_customer_summary`.
- `GET /api/billing/accounts/{id}/summary`: `prepaid.grace` with the grace days
  in force and their source; null unless `prepaidFundingMode` is `reserve`.
- `GET /api/billing/accounts/{id}/funding`: `graceDaysLeft` (0 = last day,
  negative = ended, waiting for the funding check) and `expectedGraceUntil`
  (before the first funding decision only). A consumer that validates these
  responses strictly must accept the new fields.

---

## Accounts that need attention, Copy ID (2026-12-15, Walix iteration 2)

**No migration.** Additive only; nothing to do unless you consume the new fields.

- `GET /api/billing/accounts`: new optional query parameters `fundingState`
  (comma-separated `not_started`, `funded`, `grace`, `lapsed`), `hasShortfall`,
  `suspended` and `needsAttention` (`true` to filter; anything else = no
  filter). `fundingState` filters through an EXISTS on
  `billing_account_funding` (the route declares a `funding` list join); the
  other three, like `hasOverdue`, resolve to account ids and are intersected
  with each other and with `?id=`.
- New row fields: `funding_state`, `grace_until`, `unfunded_from`, `shortfall`
  (money string like `balance_due`, null without an open reservation) and
  `suspended_items` (integer). They are computed per page in `afterList`, also
  on a CRUD cache hit. A consumer that validates the list rows strictly must
  accept them.
- `billing.list_accounts` (AI tool): new inputs `fundingState` (array),
  `hasShortfall`, `suspended`, `needsAttention`.
- Cache: the funding check (`billing.funding.check`, the scheduled Bill Run,
  `mercato billing funding-check`), the wallet payment, a top-up capture and a
  balance adjustment in `reserve` mode, line status period commands and item
  writes now clear the cached `/api/billing/accounts` pages. `runFundingCheck`
  takes an optional `cache` container for that; a caller that passes none
  keeps today's behavior (the list refreshes at the cache TTL).
- Header actions: `BILLING_ACCOUNT_HEADER_ACTIONS.priorities.copyId = 600`
  (action id `copy-id`), left of Run billing. The account Overview no longer
  has the ID field; an app that read the id from that field should use the
  action or the URL.

---

## Performance at 100k accounts (2026-12-08, 2.0.0)

**Migration:** `Migration20261208000000_billing_performance`. Run
`yarn mercato db migrate`.

- `billing_payment_imports` gains `status` (existing rows become
  `completed`), `error_message`, `source_content` (the uploaded file, kept
  until the batch completes, so a failed batch can be retried) and
  `progress_job_id`.
- New indexes: `billing_invoices_created_idx`, `billing_payments_received_idx`
  (list ordering) and `gin_trgm_ops` indexes on `billing_invoices.number` and
  `billing_accounts.name` (search). The migration creates the `pg_trgm`
  extension when it is missing (the core catalog module already needs it).
  If the database role may not create extensions, the migration stops with
  a hint: run `CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA public` as a
  superuser, then migrate again.
- The index builds are plain `CREATE INDEX`, so they lock writes to these
  tables while they build. On a large database that can take minutes:
  migrate in a quiet window.

**Breaking API change: the bank CSV import is a queued job.**

- `POST /api/billing/payments/import` answers **202** with
  `{ ok, importId, progressJobId, fileName, rowCount, status: 'queued' }`.
  It no longer returns the counts. A 400 for a bad file is unchanged; a new
  503 (`billing.payment_import.queue_unavailable`) means the queue was down
  and the batch is stored as failed.
- Read the result from `GET /api/billing/payment-imports/{id}`: `status`
  (`queued`, `processing`, `completed`, `failed`), `error_message`,
  `progress_job_id`, and the counts and row errors once `completed`.
  `GET /api/billing/payment-imports` returns the same fields. The stored file
  is never returned.
- Commands: `billing.payments.import` stores and queues the batch (pass
  `enqueue: false` to store only); `billing.payments.import_process`
  (`{ importId }`) processes it. Code that ran `billing.payments.import` and
  read the counts from its result must run `billing.payments.import_process`
  after it (see `src/modules/demo_acme/seeds/billing.ts`).
- `billing.payment.created`, the allocation events and
  `billing.payment_import.completed` now fire from the worker, after the
  batch commits.

**Bill Runs commit in chunks.** The run row is written first with status
`running` and `summary.progress { done, total }`; accounts commit in chunks
of 500. An error ends the run `failed` with `summary.error` and keeps the
committed chunks (retry the failed accounts as before); a crash leaves the
run `running` until the stale-run reaper marks it failed. `runBillRun`
returns `outcomes` as light refs `{ id, billAccountId, status,
draftInvoiceId, statementId }`; load `BillingRunOutcome` rows for the rest.

**Bill Run chunks run in parallel.** Up to 4 chunks are billed at the same
time, each on its own database connection (plus the run's lock connection).
Set `BILLING_RUN_CONCURRENCY` (1 to 8) to change it; `1` bills one chunk
after another. Keep it well below `DB_POOL_MAX` (default 20). Results do not
depend on it.

**Posting a run's drafts is a bulk operation.** `POST
/api/billing/runs/{id}/post-drafts` (`billing.runs.post_drafts`) posts each
batch in one transaction with the same numbers, fields and events as before;
the request and response are unchanged. It no longer runs
`billing.invoices.post` once per draft unless the bulk transaction fails or
a command interceptor targets `billing.invoices.post`: an interceptor on that
command keeps seeing every post.

**New queues.** If you run queue workers as separate processes (not
`yarn mercato queue worker --all`), add:

```bash
yarn mercato queue worker billing-payment-imports
yarn mercato queue worker billing-freeze-invoice-pdf
```

Without the first, uploads stay `queued`. Without the second, a posted
invoice's PDF is rendered and frozen on its first download or send instead.

**Failed imports: retry and file purge.** A failed import whose file is
still stored can be queued again (`POST
/api/billing/payment-imports/{id}/retry`, the "Retry import" action on the
import page, AI tool `billing.retry_payment_import`). A new daily tenant
schedule clears the stored CSV (payer names and bank accounts) of imports
failed for more than 30 days, or deleted; such an import can no longer be
retried. Register the new schedule row once per tenant (setup and
`seed:defaults` do it; for existing tenants run `yarn mercato billing
schedule`), and with separate workers add:

```bash
yarn mercato queue worker billing-purge-payment-import-files
```

**New, additive:** `POST /api/billing/usage/bulk` (1 to 1,000 records,
feature `billing.usage.ingest`), AI tools `billing.bulk_create_usage`,
`billing.import_payments` and `billing.get_payment_import`. The prepaid
reconciliation now checks every balance (no 2,000 cap).

**New required module:** `query_index` (`@open-mercato/core`) is now in the
billing module's `requires`, because bulk usage writes the query index in one
batch with the framework's own writer. The standard app template enables it
already; an app that removed it must add
`{ id: 'query_index', from: '@open-mercato/core' }` to `src/modules.ts`.

---

## Schedule follow-ups and `billing.run.completed` (2026-12-02)

**No migration.** No schema change.

**Behaviour:**

- **New tenants and organizations get their maintenance rows right away.**
  Two new persistent subscribers, on `directory.tenant.created` and
  `directory.organization.created`, register the tenant's stale-run reaper and
  prepaid reconciliation rows when a tenant or organization is created in the
  admin UI (those never run `seedDefaults`). Same registration as setup and
  the CLI: idempotent, and an existing row's enabled flag is never changed.
  Deleting a tenant removes its two rows and its organizations' scheduled Bill
  Run rows, and deleting an organization removes
  its scheduled Bill Run row (new subscribers on `directory.tenant.deleted` /
  `directory.organization.deleted`).
  The scheduled Bill Run row stays opt-in per organization. Tenants created
  before this release still need `yarn mercato billing schedule` once (see the
  2026-12-01 section), if that was not run yet.
- **New queue `billing-schedule-sync` (billing owns its retries).** The four
  directory subscribers never throw for a scheduler failure: a throw would
  make the events worker re-run every persistent subscriber of the directory
  event (workflow triggers, business rules, webhooks), so a tenant's
  "organization created" workflow could start twice. Instead a failed
  register / unregister is queued on `billing-schedule-sync` (worker
  `billing:sync-schedules`, concurrency 1) and retried after 1, 5, 15 and 60
  minutes. After the last attempt billing logs an error (logger `billing`)
  naming the tenant / organization: run `yarn mercato billing schedule
  [--tenant <id>]` for a missing registration, or remove the rows on the
  scheduled jobs page for a failed removal. **If you run queue workers as
  separate processes** (not `yarn mercato queue worker --all`, which dev and
  `AUTO_SPAWN_WORKERS` use), add one for the new queue:
  `yarn mercato queue worker billing-schedule-sync`.
- **Deleted tenants are never scheduled or billed.** `yarn mercato billing
  schedule` skips deleted organizations and every organization of a deleted
  tenant (tenant rows included). A scheduled Bill Run job whose organization
  or tenant was deleted bills nothing and ends with the new outcome
  `scope_deleted` (`ScheduledRunOutcome` in `lib/scheduledBillRun.ts`; a
  consumer that switches over the outcome must handle it).
- **Scheduler list shows billing rows as they are.** After each registration
  billing clears the cached `GET /api/scheduler/jobs` list pages that can show
  the row (CRUD API cache, `ENABLE_CRUD_API_CACHE`) and emits
  `query_index.upsert_one` for it, so the scheduled-jobs page shows new rows
  and changed times / enabled flags at once. Workaround for
  `@open-mercato/scheduler` 0.9.0, whose `register()` skips what the
  scheduler's CRUD commands do. Lists cached before the upgrade clear on the
  next registration (`yarn mercato billing schedule`, a schedule settings
  save) or when the cache is purged.
- **`billing.run.completed` is now emitted** (it was declared but never
  fired). Once per **real** Bill Run (manual, retry-failed, scheduled, and the
  one-account run behind prepaid statement generation), after
  the run transaction commits, persistent, broadcast to the browser. Payload:
  `{ billRunId, tenantId, organizationId, status, mode: 'real', triggeredBy,
  asOfDate (YYYY-MM-DD), parentRunId, summary }`; `status` is `completed` or
  `partial_failure`. Test and dry runs do not emit it. Workflows or
  subscribers listening to it start receiving events after the upgrade. It is
  a broadcast domain event, so tenant workflow triggers and business rules can
  react to it. Every generated prepaid statement emits it with
  `triggeredBy: 'manual'`; a consumer that only wants scheduled runs (a
  nightly-run alert) must filter on `triggeredBy === 'schedule'`.
- `@dainamite/cpq-billing-connector` needs no change.

---

## Scheduled Bill Run and scheduled maintenance jobs (2026-12-01)

**Migration:** `Migration20261201000000_billing_scheduled_runs.ts` adds
`billing_settings.scheduled_run_enabled boolean not null default false` and
`billing_settings.scheduled_run_time text not null default '02:00'`. Additive,
hand-written like the earlier billing migrations; no data changes.

**Upgrade steps:**

1. `yarn mercato db migrate`.
2. Run once, for the organizations that existed before this release:

   ```bash
   yarn mercato billing schedule            # every active organization
   yarn mercato billing schedule --org <id> # or one organization (--tenant <id> also works)
   ```

   It registers, per tenant, one stale-run reaper row (every 15 minutes) and
   one prepaid balance reconciliation row (daily, 03:30 UTC), each covering
   every organization of the tenant, plus a scheduled Bill Run row for each
   organization that already turned the schedule on (none right after the
   upgrade). Idempotent: it creates missing rows and refreshes cron / target /
   payload, but never changes the enabled flag of an existing reaper or
   reconciliation row, so a row an operator paused in the scheduler UI stays
   paused. `yarn mercato seed:defaults --module billing` and `mercato init` do
   the same. Organizations created later in the admin UI never run
   `seedDefaults`: they are covered by their tenant's rows, and get their Bill
   Run row when the schedule is turned on in billing settings (which also
   registers the tenant rows when missing). Since 2026-12-02 a tenant or
   organization created in the admin UI also gets the tenant rows at once (see
   above). Needs the optional
   `@open-mercato/scheduler` module; without it nothing is registered and
   manual runs work as before.

**Behaviour:**

- **Nothing bills on its own after the upgrade.** The scheduled Bill Run is
  opt-in: an operator turns it on, with a time (`HH:MM`, UTC), on the billing
  settings page (`/backend/config/billing`) or with
  `PUT /api/billing/settings { scheduledRunEnabled: true, scheduledRunTime: "02:00" }`.
  It is a real run with `triggeredBy: 'schedule'`, once per organization per
  day, through the same engine and tenant lock as a manual run. If another run
  holds the tenant lock, the job re-queues itself every 15 minutes for up to
  4 hours; if it still cannot run, users with `billing.run.trigger` get the
  in-app notification `billing.scheduled_run.skipped` (new notification type)
  and the worker logs an error.
- **API:** `GET /api/billing/settings` returns `settings.scheduledRunEnabled`,
  `settings.scheduledRunTime` and `capabilities.scheduledRuns`. `PUT` accepts
  both fields; a bad time is 400 (`billing.settings.error.schedule_time_invalid`),
  turning it on without the scheduler module or when the scheduler refuses the
  entry is 422 (`billing.settings.error.scheduler_unavailable` /
  `billing.settings.error.schedule_rejected`) and saves nothing.
- **Reaper:** a run is reaped only when it has been `running` for over an hour
  AND no run holds its tenant's lock (was: age only, and never scheduled).
- `@dainamite/cpq-billing-connector` needs no change.

---

## Credit reason + item date guard (2026-11-16)

**Migration:** `Migration20261122000000_billing_item_credit_reason.ts` adds
`billing_items.credit_reason jsonb null`. It is additive and changes no data.

- **API behaviour change:**
  - Ending a prorated recurring item before its `billed_to_date` now requires
    `creditReason`, or `creditReasonCode` + `creditReasonParams`. Without one the
    request returns 422 `billing.item.credit_reason_required`.
  - An end date more than one day before the start date returns 422
    `billing.item.end_before_start`.
  - `@dainamite/cpq-billing-connector` sends generated reasons and keeps end
    dates in range from the release that pairs with this one.

---

## Bill cycle day + every-N cycles (2026-11-16)

**Migration:** `Migration20261121000000_billing_cycle_day.ts`. It renames
`billing_accounts.bill_cycle_anchor` to `bill_cycle_day` (now nullable), adds
`bill_cycle_interval integer not null default 1`, and converts `quarterly` rows
to `monthly` × 3. It is hand-written like the earlier billing migrations.

- **Breaking API change:** `billCycleAnchor` is removed (no alias). Send
  `billCycleDay` + `billCycleInterval` instead. `billCycle: 'quarterly'` is
  rejected; use `monthly` with `billCycleInterval: 3`.
- Existing rows get `bill_cycle_day` from their `next_bill_date` (day of month,
  or weekday for weekly cycles), not from the old anchor. The anchor was never
  read, so no account's bill dates move, and legacy values such as `Mon` or a
  day number on a weekly cycle cannot fail the new validation.

---

## AI tools and agent (2026-11-16)

**New required peer (breaking for consumers):** `@open-mercato/ai-assistant` `^0.9.0`.
The package ships `ai-tools.ts` / `ai-agents.ts`, which the framework generator imports
statically, and the tools build on `defineApiBackedAiTool` at load time. Install and enable
the AI assistant module, then run `yarn generate`. Ships in the same major as the 1.0.0
release. No migration and no new permission.

- 14 read tools and 2 write tools (`billing.trigger_bill_run`, dry / test runs only;
  `billing.record_payment`) over the existing routes, and the `billing.operator_assistant`
  agent (`mutationPolicy: 'confirm-required'`). Writes run only after the operator confirms
  the preview card; over MCP they are refused. See `manuals/billing-ai-agent.md`.

---

## Spec F — Operator feedback round 1

**Migration:** `Migration20261119000000_billing_operator_feedback.ts` (additive:
`billing_items.price_basis` default `'net'`, `billing_settings.prepaid_tax_point` default
`'topup'`, `billing_statements.vat_summary`). Run `yarn mercato auth sync-role-acls` for the
new `billing.run.delete` permission.

**Migration:** `Migration20261120000000_billing_allocation_scope_indexes.ts` (index-only:
the `billing_allocations` source / invoice / account indexes now lead with
`tenant_id, organization_id`, like the package's other tables). No data change.

- **Item price basis.** Prices are stored as typed with `priceBasis` (`net` | `gross`);
  lines are computed with `lib/lineAmounts.ts`, so a typed gross is the invoice gross.
  Tiered usage rates are always net (422 `billing.item.gross_tiered_unsupported`).
  Internal: `InvoiceLineDescriptor.totalNetAmount` / `unitPriceNet` became `lineAmount` /
  `unitPrice` + `priceBasis` (the writer derives `unit_price_net`).
- **Prepaid period close reworked.** Recurring items honour `charge_timing` and `prorate`
  (same `computeRecurringLines` as postpaid); one-time items use the postpaid window;
  test / dry simulate every due cycle; outcomes carry `cycles` (`charged` / `previewed` /
  `empty` / `skipped_existing`, `total_debit`, `statement_id`) and `skipped_items`. An
  existing statement no longer blocks the account: the run skips the statement, applies
  (idempotent) charges and advances. Charge `source_ref` format changed to
  `recurring-{item}-{charge|credit}-{start}-{end}` / `one_time-{item}` — reseed (D14);
  the `billed_to_date` watermark remains the primary guard.
- **Prepaid tax point.** `prepaidTaxPoint = 'topup'` (default, today's behaviour made
  explicit): receipts carry VAT at `topupTaxRate`, debits are the item amount. `'consumption'`:
  receipts VAT 0, debits are gross at the item rate (period close and real-time usage);
  transactions carry `metadata.{net,tax,tax_rate,tax_point}`; statements get `vat_summary`.
  Prepaid usage `ratedAmount` (API + event) is now the amount debited.
- **Runs.** `DELETE /api/billing/runs/{id}` deletes test / dry runs with their test
  invoices and outcomes (real runs: 422). `GET /api/billing/runs?mode=`. The wipe also
  deletes draft-edit audit rows. New event `billing.run.deleted`.
- **Accounts.** `GET /api/billing/accounts` rows gain `balance_due`, `overdue_amount`
  and a `hasOverdue=true` filter; `GET /api/billing/accounts/{id}/summary` gains
  `billing_mode`, `bill_cycle`, `next_bill_date`, `last_invoice`, `prepaid`.
- **Settings page** is listed in the Settings sidebar (no `navHidden`).

## Spec D — Credit and debit memos

**Migration:** `Migration20261118000000_billing_memos.ts` (additive:
`billing_invoices.corrects_invoice_number`, `corrects_issue_date`).

- **Corrections are documents.** From a posted / partially paid / paid invoice:
  `POST /api/billing/invoices/{id}/memos` creates a draft credit or debit memo (reason
  required, printed). Credit memos without lines = full credit; copied lines keep the
  original VAT rate. Drafts can be deleted (`POST /api/billing/invoices/delete-draft`);
  posted documents never are (no void).
- **Posting** (`POST /api/billing/invoices/post`): credit memos use the `credit_memo`
  series (`CN/…`), have no due date and are allocated to the corrected invoice
  (`billing_allocations.source_type = 'credit_memo'`); any remainder is account credit.
  An invoice settled entirely by credit memos becomes `credited`. Debit memos use the
  `invoice` series, get a due date and are paid like invoices (matched by number).
- **Guard:** Σ posted credit memos ≤ invoice gross + Σ posted debit memos → otherwise
  409 `billing.memo.exceeds_invoice` (checked at creation and, under the account lock, at post).
- **Events:** `billing.credit_memo.posted`, `billing.debit_memo.posted`,
  `billing.invoice.credited`. `billing.invoice.posted` now fires for invoices only.
- **New permission:** `billing.invoice.correct`.

## Spec C — Payments (register, CSV import, allocation, credit)

**Migration:** `Migration20261117000000_billing_payments.ts` (additive: `billing_payments`,
`billing_allocations`, `billing_payment_imports`).

- **Single path to "paid".** Invoice `paid_total` / `outstanding` / status (`posted →
  partially_paid → paid`, and `credited` for Spec D) are recomputed from active
  allocations. The `payment_gateways.payment.captured` subscriber no longer flips the
  status: it records a `BillingPayment` (`source = gateway`, idempotent on the
  transaction id) and allocates it.
- **CSV upload** on **Billing → Payments** (`POST /api/billing/payments/import`, header
  `date,amount,currency,reference,payer_name,payer_account`, ≤ 5,000 rows / 2 MB).
  Matching uses only invoice numbers in the reference; overpayments become account
  credit, applied to the oldest open invoice (also when an invoice is posted).
- **Manual actions:** record, assign to account / unassign, allocate / un-allocate,
  ignore / restore, convert to top-up (prepaid accounts). Each runs under a per-account
  advisory lock.
- **Account summary:** `credit_amount` is now the account's unapplied credit.
- **New permissions:** `billing.payment.view`, `billing.payment.manage`,
  `billing.payment.import` (run `yarn mercato auth sync-role-acls` for existing tenants).
- **Demo:** `yarn mercato billing payments-sample [--org <id>] [--out file.csv]` writes a
  bank CSV from your posted invoices that shows every matching outcome.

## Spec B — Invoice documents (VAT, due date, PDF, email)

**Migration:** `Migration20261116000000_billing_invoice_documents.ts` (additive)

- `billing_items.tax_rate` (`numeric(7,4)`, default `0`). **Existing items get
  0 %** — the migration never back-fills a rate, so live subscriptions are not
  silently re-priced. New items take the organization default
  (`billing_settings.default_tax_rate`, 23 % unless changed) when created
  without `taxRate`, including items created by the CPQ connector. Set rates on
  existing items, or reseed demo data.
- `billing_accounts.payment_terms_days` (null = organization default) and
  `auto_send_invoice` (default `false`).
- `billing_settings`: `legal_name`, `seller_address`, `tax_id`, `bank_name`,
  `iban`, `bic`, `invoice_footer`, `logo_attachment_id`,
  `default_payment_terms_days` (14), `default_tax_rate` (23).

### Behaviour changes

- **Posting needs seller details.** `POST /api/billing/invoices/post` returns
  409 `billing.settings.incomplete` (with `missing[]`) until legal name,
  address, tax id and IBAN are filled on **Settings → Billing**. No number is
  consumed. The demo seed fills them for demo organizations.
- **VAT per line** from the item rate (drafts and dry / test runs included);
  proration and credit lines inherit it. Manual lines accept `taxRate`.
- **Post** also sets `due_date`, freezes the seller block in `seller_snapshot`
  and keeps the replaced `DRAFT-…` number in `metadata.draft_number`.
- **PDF:** `GET /api/billing/invoices/{id}/pdf`. Posted documents are frozen as
  an attachment (`pdf_attachment_id`) right after the post; drafts are
  watermarked previews. Labels follow the account's invoice language (en / pl).
- **Email:** `POST /api/billing/invoices/{id}/send` (new feature
  `billing.invoice.send`) and an auto-send subscriber for accounts with
  `auto_send_invoice`. Attempts are logged in `metadata.deliveries`; events
  `billing.invoice.sent` / `billing.invoice.send_failed`.
- **Overdue** is computed: `GET /api/billing/invoices?overdue=true|false`,
  `dueFrom`, `dueTo`; rows add `days_overdue`.
  `GET /api/billing/accounts/{id}/summary` returns open / overdue amounts.
- Account export moves to `schemaVersion: 4`.

### Dependencies

- `requires` adds **`attachments`** (platform module; stores frozen PDFs and
  the logo).
- New regular dependencies: `pdf-lib`, `@pdf-lib/fontkit`. The PDF font (Noto
  Sans, SIL OFL 1.1, subset to Latin + Latin Extended-A) is embedded in
  `lib/pdf/fonts/embeddedFonts.ts`; regenerate it with
  `node scripts/embed-pdf-fonts.mjs` after changing the TTFs.

---

## Spec 0 — Standalone invoice ledger (no core sales)

**Migration:** `Migration20261115000000_billing_invoice_ledger.ts`

Creates `billing_invoices`, `billing_invoice_lines`, `billing_document_sequences`
and `billing_settings`. **Billing no longer writes core `sales_invoices`**, and
it no longer depends on core `sales`, `configs` or `dictionaries`
(`requires: ['auth', 'directory']`). `payment_gateways` is optional: without it,
online top-ups return 501 `billing.topup.gateway_unavailable` and the Top up
button is hidden.

### Behaviour changes

- **Numbering at post.** Real drafts carry a temporary `DRAFT-…` number. The
  series number is claimed when the invoice is posted (gap-free). Masks are set per
  organization on the Billing settings page (`/backend/config/billing`).
  The default mask is `INV/{YYYY}/{MM}/{SEQUENCE_NUM_MONTH:4}` (credit memos use `CN/…`,
  top-up receipts `RC/…`). Sequence tokens are `{SEQUENCE_NUM}` (never resets),
  `{SEQUENCE_NUM_YEAR}` and `{SEQUENCE_NUM_MONTH}`.
- **Statuses:** `draft | posted | partially_paid | paid | credited`. **`void` is
  removed.** A posted document is only corrected with a credit memo.
- **Top-up receipts** are billing documents (`document_type = 'receipt'`,
  status `paid`), and `billing_topups.receipt_invoice_id` points to them.
- **Prepaid settings** move from core `configs` rows (tenant-wide) to
  `billing_settings` (per organization, same defaults). Any values you changed in
  `configs` must be re-entered on the settings page.
- **No data migration.** Billing rows already in `sales_invoices` are left
  untouched (D14: reseed). To remove them on an instance:
  `DELETE FROM sales_invoice_lines WHERE invoice_id IN (SELECT id FROM sales_invoices WHERE jsonb_exists(metadata, 'bill_account_id'));`
  then the same predicate on `sales_invoices`.

### Invoice API field map (`GET /api/billing/invoices`, `/invoices/{id}`)

| Before (core sales names) | Now |
|---|---|
| `invoice_number` | `number` |
| `subtotal_net_amount` | `subtotal_net` |
| `tax_total_amount` | `tax_total` |
| `grand_total_gross_amount` | `total_gross` |
| `paid_total_amount` | `paid_total` |
| `outstanding_amount` | `outstanding` |
| `metadata.bill_account_id` / `bill_run_id` / `bill_date` / `test_run` | `bill_account_id` / `bill_run_id` / `bill_date` / `test_run` |
| `metadata.bill_period_start` / `_end` | `period_start` / `period_end` |
| line `total_net_amount` / `total_gross_amount` | `net_amount` / `gross_amount` |
| line `metadata.billing_type` / `service_period_*` | `billing_type` / `service_period_*` |
| — | new: `document_type`, `series`, `credited_total`, `bill_account_name`, `buyer_snapshot`, `seller_snapshot`, `corrects_invoice_id` |

The account export (`GET /api/billing/export/account/{id}`) is `schemaVersion: 3`
with the same names.

---

## Spec A — Billing cycle semantics

**Migration:** `Migration20261114100000_billing_cycle_semantics.ts`

- Adds `billing_items.charge_timing` (`in_advance` default) and
  `billing_items.prorate` (default `true`), plus `billing_run_outcomes.cycles`.
- **Drops `billing_runs.catch_up`.** Every run now catches up on all due cycles.

### Behaviour changes — reseed or review existing data

- **Recurring items are billed in advance by default.** An account's
  `next_bill_date` now marks the START of the period billed in advance (it
  used to mark the day after the period billed in arrears). On existing data,
  the first run after upgrading bills the coming period. Items created before
  the upgrade get `in_advance` too. Per the billing improvements decision D14,
  instances are reseeded instead of migrated.
- **Every run catches up**, whether manual or scheduled, in real, test or dry
  mode: one draft per due bill date up to `asOfDate`, capped at 60 per account.
  `catchUp` is gone from the API; if a client still sends it, it is ignored.
- **Partial periods are prorated, not skipped.** An in-advance item that ends
  after it was billed gets a credit line on the next invoice.
- **Release with `@dainamite/cpq-billing-connector`.** The connector stops
  posting `one_time` proration items. An older connector next to this billing
  version would double-charge mid-cycle additions.

---

## Spec E Phase 1 — B2C billing accounts

**Migration:** `Migration20261114000000_billing_customer_kind.ts`

Additive only. Adds `billing_accounts.customer_kind text not null default
'company'`. Every existing account becomes `company`, which is what it was:
the account form could only pick companies before this release.

### Notes

- Hand-written like the earlier billing migrations: `yarn mercato db
  generate` only diffs `@app` modules, so it does not reach this package
  module. The column mirrors `data/entities.ts` 1:1.
- **API behaviour change:** `invoiceLanguage` is now validated against the
  languages the invoice template supports (`en`, `pl`). Before upgrading, check
  that no integration sends other codes. The CPQ connector falls back to `en`.

---

## SPEC-002 — Prepaid balance billing (XD-304)

**Migration:** `Migration20260619000000_billing_prepaid.ts`

Additive only. Existing (postpaid) accounts are untouched:
`billing_mode` defaults to `'postpaid'`, `credit_limit` to `0`.

### What it adds

| Change | Detail |
|---|---|
| `billing_accounts.billing_mode` | `text not null default 'postpaid'` — `postpaid` \| `prepaid`, immutable after create |
| `billing_accounts.credit_limit` | `numeric(18,4) not null default 0` — credit line (both modes), reported never enforced |
| `billing_run_outcomes.statement_id` | `uuid null` — prepaid analogue of `draft_invoice_id` |
| `billing_account_balances` | 1:1 running-balance cache (the atomic-decrement row); unique `(tenant_id, bill_account_id)` |
| `billing_account_transactions` | append-only ledger, `balance = SUM(amount)`; unique `(tenant_id, bill_account_id, source_ref)` |
| `billing_topups` | registered top-up lifecycle; unique `(tenant_id, payment_id)` |
| `billing_statements` | non-fiscal period-close summary; unique `(tenant_id, bill_account_id, period_start, period_end)` |

### New dependency

The package now `requires` the core **`payment_gateways`** module (top-up
payment sessions). Ensure it is installed/enabled in the app before upgrading.

### New tenant configs (seeded idempotently on `mercato init`)

- `billing.prepaid.low_balance_threshold_default` (default `0` — off)
- `billing.prepaid.topup_provider` (default `stripe`)
- `billing.prepaid.statement_enabled` (default `true`)
- `billing.prepaid.topup_tax_rate` (default `0` — VAT percent on top-up receipts)
- `billing.credit.near_limit_buffer_default` (default `0`)

### New ACL features → sync roles

After upgrade run:

```bash
yarn mercato auth sync-role-acls
```

New features: `billing.balance.view`, `billing.balance.adjust`,
`billing.topup.create`, `billing.topup.view`, `billing.statement.view`,
`billing.statement.generate`, `billing.credit.view`.

### Notes

- The migration is hand-written (mirrors the Phase 0 initial migration) so its
  index/constraint names match `data/entities.ts` 1:1 — a later
  `yarn mercato db generate` diffs clean. Future schema changes go through the
  generator.
- The reconciliation invariant `balance == SUM(amount) == latest.balance_after`
  is asserted in unit tests and by the optional
  `billing-reconcile-prepaid-balances` worker.
