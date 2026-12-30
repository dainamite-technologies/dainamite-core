# @dainamite/billing

## 2.9.0

### Minor Changes

- bf6b6df: Billing: with "Waive the days after the grace" (`unfundedDaysPolicy: waive`) the grace days are charged, because the service was on, and only the lapsed days after them are waived; a payment that reactivates the account must cover one full period and the grace days. The start day is now the first grace day: 7 days from 24 Dec end on 30 Dec. A grace that already runs keeps its last day. No migration.

  CPQ: a subscription takes the status of its items. When all of them are suspended, paused or in grace, so is the subscription, and the list, its status filter and the header say so. Item actions work on suspended and paused subscriptions, and amend, renew and cancel on a subscription in grace. A data-only migration brings stored subscriptions in line: run `yarn mercato db migrate`.

  CPQ billing connector: for a lapsed account the Billing account card on the subscription shows "To reactivate", the full payment with the charged grace days, instead of the shortfall of the period alone.

## 2.8.0

### Minor Changes

- 3376a40: Every list searches the columns it shows. New in CPQ: specifications, offerings (their charges too), price rules, pricing tables and wizards. New in billing: `search` on `GET /api/billing/usage` and `GET /api/billing/run-outcomes` (there with `billRunId` or `billAccountId`, otherwise 400), and a search box on the items, usage, statements, bill runs and balance transactions of an account and on the outcomes of a bill run. Text matches word by word, in any order and without regard to accents ("perez carlos" finds "Carlos Pérez"), now also on invoices, payments and all CPQ lists. "v2" finds a version. An amount is found as the list shows it: "33,796" finds 33,796.32 in a currency shown without cents. No migration.

## 2.7.0

### Minor Changes

- 96cb0fb: Walix Iteration #5. Billing and CPQ order / quote / subscription lists search every visible column: names (account, customer), statuses and types by their label, dates and amounts; the transactions and statements lists have a search box. The Reservation panel has "Modify Period": it changes the last day of the grace an account is in now and the renewal grace of the following periods, and asks before a day that has already passed suspends the account (`POST /api/billing/accounts/{id}/funding/modify-grace`, event `billing.account.funding_grace_changed`, AI tool `billing.modify_grace`). The service period end setting (`next_day`: Dec 16 - Jan 16) applies to the back-office screens, not only to the documents. New `GET /api/billing/display-settings`. No migration.

## 2.6.0

### Minor Changes

- 08a696a: Invoice email delivery is visible on the invoice list: a new "Email" column (Sent / Failed / Not sent) and an "Email delivery" filter, backed by `delivery_status` and the `delivery=not_sent|sent|failed` filter on `GET /api/billing/invoices` (also on the `billing.list_invoices` AI tool). A failed automatic document email now sends an in-app notification (`billing.invoice.send_failed`) to the organization's users with `billing.invoice.send`, linking to the document (one per organization when email is not set up at all); a later successful send removes it. Migration `Migration20261217100000_billing_invoice_delivery_status` adds the indexed `billing_invoices.delivery_status` column (backfilled from the delivery log): run `yarn mercato db migrate` before the new version serves traffic.
- 0c2d677: Walix Iteration #4. The customer link on a billing account opens the customer page with the Billing and Inventory tabs (`people-v2` / `companies-v2`). The customer Billing and Inventory tabs have icons. `GET /api/billing/customers/{id}/summary` adds `attention[]` and the Needs attention card says why each account needs attention (grace until, lapsed since, shortfall, suspended lines, overdue). `POST /api/billing/accounts/{id}/reservation/increase` takes the optional `onShortfall: 'grace'` and `graceFrom`: without enough available money the increase is accepted, the wallet holds what it has and a funded account enters installation grace from `graceFrom`; releasing that increase ends the grace it started. Without `onShortfall` nothing changes.

### Patch Changes

- 7bc7e81: Bill Run detail: the outcome warnings read as text (usage with no matching item, item currency differs from the account, draft total below zero, catch-up limit reached) instead of raw JSON, and items in warnings and in the skipped-items table show their description instead of their id. `GET /api/billing/run-outcomes` adds `item_names` (item description by id, for the items the warnings name). The billing account detail breadcrumb ends with the account's name.

## 2.5.0

### Minor Changes

- 16cb205: Grace periods are visible and the customer page has a full Billing tab (Walix iteration 3). The account Overview shows the installation and renewal grace days in force and whether each is the organization default; the Reservation panel shows the days left, and the expected end of grace before the first funding decision; the account header says "Grace until" or "Lapsed since". The customer tab "Billing accounts" is now "Billing": summary cards and the sub-tabs Billing accounts, Invoices and Payments. New route `GET /api/billing/customers/{id}/summary` and AI tool `billing.get_customer_summary`; `GET /api/billing/invoices` and `/payments` take `customerId` and `customerKind`. No migration.

## 2.4.2

### Patch Changes

- 512c16e: Saved views (Perspectives) of the billing lists keep their filters. The framework stores a view's filters only as an advanced-filter tree and drops the flat FilterBar values when it reads the view, so a view such as "accounts in grace or lapsed" came back without filters. `BillingDataTable` now saves the list's filters as that tree and maps it back to the list's own query params when a view is picked, after a reload, and clears them for "No view" (accounts, items, runs, top-ups, transactions, statements, invoices, payments). The filter form is unchanged; the active filters show as the framework's filter chips. A view whose tree the list cannot express (for example an OR) opens without filters and says so.

## 2.4.1

### Patch Changes

- ea185aa: Walix iteration 2 UI findings:

  - Balance tab for a role without `billing.credit.view` or `billing.settings.view`: credit-status, the settings read (online top-up capability) and the funding reads are no longer called when the shell's granted features say the role lacks them, so no "Access denied" toast and no uncaught `ForbiddenError`; only the dependent part is hidden. Without a feature list the read goes out with `x-om-forbidden-redirect: 0` and a 403 hides it quietly. The Top up and Adjust buttons show only for a role that may use them. The same quiet settings read (`useOptionalBillingSettings`) now backs the VAT category hints on the item page, item form and draft invoice page.
  - Billing lists (accounts, items, runs, top-ups, transactions, statements, invoices, payments) ignore stale responses: the last request issued wins, so a saved Perspective filter (e.g. "Needs attention") can no longer be overwritten by the earlier unfiltered answer.
  - Money on billing screens goes through one formatter in the UI language: the accounts list (Balance due, Overdue, Shortfall) no longer prints `91281.00 COP`, the invoice page no longer forces `en-US`, and the shared `formatMoney` callers pass the locale. Statement periods on the account's Statements tab use the billing date format instead of raw ISO days.
  - Funding state "lapsed" reads "Sin servicio" (es), "Przerwane" (pl) and "Unterbrochen" (de), no longer the word used for overdue invoices or expired top-ups.
  - Days on billing screens use the billing date format in the UI language instead of raw ISO days: the invoice page header (bill period, issued, due), the payment page and payments list (received), the allocate payment dialog (due), the Bill Run page (as-of date, cycle bill dates and service periods), the account's Bill Runs tab and the statement breakdown (service period).
  - The item page reads the account's funding (unfunded windows) only for a prepaid account, so a postpaid account no longer gets a 409 `billing.reservation.not_prepaid` from `GET /api/billing/accounts/<id>/funding`.
  - Account Bill runs tab shows bill dates in the UI language; bill run cycles format Net total and Charged to balance; the statement links its bill run by name instead of the run UUID; line type tags (invoice, statement, items list) are translated.

## 2.4.0

### Minor Changes

- 64cb382: Walix iteration 2 (spec `2026-12-15-walix-iteration-2-feedback`, B1 and B2).

  **Accounts that need attention (B1).** `GET /api/billing/accounts` takes four new optional query parameters: `fundingState` (one or more of `not_started`, `funded`, `grace`, `lapsed`, comma-separated), `hasShortfall=true` (an open reservation that holds less than its requirement), `suspended=true` (a live item with a `suspended` status period covering today) and `needsAttention=true` (shortfall OR funding grace OR lapsed OR suspended OR overdue). They combine with each other, with `hasOverdue` and with `?id=`. Every row carries five new fields, filled per page with one query: `funding_state` (null without a funding row, that is outside prepaid `reserve` mode), `grace_until`, `unfunded_from`, `shortfall` (null without an open reservation) and `suspended_items`. The Billing Accounts page has the four filters and the columns Funding, Shortfall, Grace until (Suspended lines in the column chooser). The `billing.list_accounts` AI tool takes the same filters and returns the new fields. Writes that change these values (funding check, wallet payment, top-up capture and balance adjustment in `reserve` mode, line status periods, item writes) clear the cached account list pages. No schema change.

  **Record ID (B2).** The account Overview no longer shows the record ID. The account detail header has a "Copy ID" action: `BILLING_ACCOUNT_HEADER_ACTIONS.priorities.copyId` (600), action id `copy-id`.

## 2.3.0

### Minor Changes

- ba221ea: Initial Build feedback.

  - The account's "Prepaid balance" card is a UMES component (`BILLING_PREPAID_BALANCE_CARD_HANDLE`, `section:billing.account.prepaid-balance`) that a host can hide or replace.
  - `POST /api/billing/wallet-payments`: `externalReference` is optional (an empty string counts as none). A payment without it gets a unique source reference and no gateway transaction id.
  - New billing setting `servicePeriodEndDisplay` (`'last_day'` by default, or `'next_day'`): customer documents can print the period end as the day after the last day. Display only. Migration `Migration20261214100000_billing_service_period_end_display` adds the column.
  - New "Billing accounts" tab on the customer person and company pages, listing the customer's billing accounts.

## 2.2.1

### Patch Changes

- 9534808: Prepaid wallet and transactions show money, not raw decimals.

  - The prepaid panel on the billing account page loads the balance and the credit status independently. A role allowed to see the balance but not the credit status (`billing.credit.view`) used to get "- COP" on the wallet card while the account header showed the balance; it now sees the balance and the credit row is hidden.
  - Balances, the low-balance threshold, credit used / limit and transaction amounts and balances are formatted as money in the account currency and the app locale ("COP 79,900" instead of "79900.0000"): prepaid panel, transactions list and detail, top-ups list and statement detail.

## 2.2.0

### Minor Changes

- 35985a6: Make every record page's header action row a UMES component handle: `section:<spot id with ':' turned into '.'>` (`detailHeaderActionsComponentId(spotId)`), for example `section:cpq.order.detail.header-actions`. A module's `widgets/components.ts` can now hide or replace a built-in header button by its id with a `propsTransform` (`hideHeaderActions(...ids)`, `replaceHeaderAction(id, render)`), or wrap or replace the whole row. The CPQ order page publishes its handle and button ids in `CPQ_ORDER_HEADER_ACTIONS.componentId` and `CPQ_ORDER_HEADER_ACTIONS.actionIds` (`activate`, `cancel`, `view-sales-order`, `source-quote`). Without an override every row renders as before.

## 2.1.1

### Patch Changes

- 50bf11e: Widen `@open-mercato/*` peer dependency ranges from `^0.9.0` to `>=0.9.0 <0.11.0` so apps on Open Mercato 0.10.x install without unmet-peer warnings.

## 2.1.0

### Minor Changes

- f43fe5b: Funding state for funded prepaid accounts (`prepaidFundingMode: 'reserve'`, spec 2026-12-10 UC-B3). Each account has a funding read model (`not_started`, `funded`, `grace`, `lapsed`, table `billing_account_funding`). Each real close reserves the next period: a shortfall starts renewal grace (`graceUntil = bill date + renewal grace days`, 0 lapses the next day), a lapsed account gets no renewal reservation. A never-closed account gets installation grace from its first item's start date. A wallet payment in grace that clears the shortfall restores the account; one after `graceUntil` applies the due lapse first, and payments dated before the latest decision are refused (422 `billing.funding.date_before_decision`). The new funding check (`POST /api/billing/funding-check`, CLI `mercato billing funding-check`, AI tool `billing.run_funding_check`, and the last step of the scheduled Bill Run) lapses accounts past their grace and restores funded ones, idempotently. New events `billing.account.funding_grace_started`, `funding_restored` and `funding_lapsed`, emitted after commit. New settings `defaultRenewalGraceDays` / `defaultInstallationGraceDays` and account fields `renewalGraceDays` / `installationGraceDays` (0-27). `GET /api/billing/accounts/{id}/funding` returns the full state. Migration `Migration20261210040000_billing_funding_state` (additive). `off` mode is unchanged.
- 0e5ec8e: Invoice at prepaid close, settled from the wallet (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 4, UC-B1).

  New setting `prepaidCloseDocument` (`statement` by default, or `invoice`). `invoice` needs `prepaidTaxPoint = consumption`: the settings update answers 422 `billing.settings.error.close_document_needs_consumption` for any other pair. With `statement` nothing changes on any path.

  With `invoice`, each prepaid close writes one draft invoice per account and bill date from exactly the lines it charges (service periods, proration, phases, VAT rate and VAT category snapshot), and one wallet debit (new ledger type `invoice`, `invoice_id` set, `source_ref = close-invoice-{billDate}`) of `min(gross, max(balance, 0))`, so the wallet never goes negative in this mode; no statement and no per-line debits. The debit clamps and settles the open reservation (funding mode `reserve`), which now records the invoice. After the Bill Run chunk commits, the drafts are posted through the existing bulk post: dated at the bill date, numbered per issue date, and settled from the wallet by a `wallet` allocation (`paid`, or `partially_paid` with the rest open). A later wallet payment settles that rest first. A rerun of the same bill date returns the existing invoice and debit. Top-ups write no fiscal receipt in this mode. A `wallet` allocation cannot be removed (409 `billing.allocation.wallet_settlement`); a leftover close draft posted on its own (`billing.invoices.post` or the run's post drafts) gets the same date and settlement.

  New migration `Migration20261210030000_billing_invoice_at_close` (additive): `billing_settings.prepaid_close_document`, `billing_account_transactions.invoice_id`, `billing_invoices.settled_from_wallet`.

- a4f6908: Reactivation of lapsed funded prepaid accounts (`prepaidFundingMode: 'reserve'`, spec 2026-12-10 UC-B4). A payment on a lapsed account reactivates it when the available funds after the payment (balance minus open invoice amounts) cover one full period, plus the unfunded days with the new `unfundedDaysPolicy: 'charge'` (default); with `'waive'` one full period is enough. The cycle is re-anchored on the payment day (`billCycleDay` = payment day, `nextBillDate` = payment date + 1 cycle, `lastBillDate` = payment date - 1, days 29 to 31 clamp as today), the new period is reserved, and no alignment stub is billed. The unfunded window is recorded per account (table `billing_account_no_charge_windows`): waived days are excluded for every recurring item (days not billed yet only), charged days are billed at the next close on their own line labeled "Unfunded days, charged" (en, de, es, pl). New event `billing.account.funding_reactivated { restoredOn, billCycleDay, nextBillDate, unfundedFrom, waivedFrom?, waivedTo? }`, emitted after commit, once per payment day. A payment too small leaves the account lapsed; `GET /api/billing/accounts/{id}/funding` and the wallet payment response show the amount still needed (`reactivation`, `amountNeeded`) and the account's unfunded windows. Gateway top-up captures and convert-to-top-up now run the same funding rules as the wallet payment (restore in grace, lapse first when late, reactivation), under the account lock, with events after commit. The settings page has the new policy; the reservation panel and the item status card show the windows. Migration `Migration20261210050000_billing_reactivation` (additive). `off` mode is unchanged.
- e8ad798: Wallet reservation for funded prepaid accounts (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 3, UC-B2).

  New setting `prepaidFundingMode` (`off` by default, or `reserve`). With `off` nothing changes on any path: no new lock and no reservation writes. With `reserve` every prepaid account holds a reservation for its next period close: `reserved = min(requirement, max(balance, 0))`, where the requirement is the forecast of the next close's debit (same engine as the close) plus accepted increases. Every wallet debit clamps the reservation in the same statement as the balance change, every credit (wallet payment, top-up capture, convert-to-top-up, positive manual adjustment) refreshes it, and the period close settles the reserved part of its debit and releases the rest. Switching back to `off` releases open reservations.

  New endpoints (features `billing.funding.view` and `billing.funding.manage`): `GET /api/billing/accounts/{id}/funding`, `POST /api/billing/accounts/{id}/reservation/increase` (idempotent on `idempotencyKey`; 409 `billing.reservation.insufficient_funds` with `shortfall` and no change), `POST /api/billing/accounts/{id}/reservation/release-increase` and the read-only `POST /api/billing/accounts/{id}/reservation/preview`. Matching commands `billing.reservations.increase` and `billing.reservations.release_increase`, and AI tools `billing.get_account_funding`, `billing.preview_reservation`, `billing.increase_reservation`, `billing.release_reservation_increase`. The settings page gets a funding mode switch and the prepaid account panel a read-only reservation view. New migration `Migration20261210020000_billing_reservation` (additive).

- 19da9de: VAT category on items, invoice lines and VAT summaries (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 2, UC-B11). Opt-in; a category never changes an amount, and items without one bill exactly as before.

  New setting `taxCategories` (`[{ code, labels: { en, es, de, pl } }]`, default `[]`, max 20, code `[a-z][a-z0-9_]{0,31}`), edited in the billing settings page. `PUT /api/billing/settings` replaces the list; removing a code still set on an item answers 409 `billing.settings.error.tax_category_in_use`. Billing items get an optional `taxCategory` (create, update, bulk create, the item form, `billing.list_items`); a code not in the list answers 422 `billing.item.tax_category_unknown`. A price change copies it to the new item.

  Invoice lines snapshot `tax_category_code` and `tax_category_label` (label in the account's invoice language, then English, then the code): Bill Run lines (recurring, one-time, usage), operator lines (`add-line` / `edit-line` accept `taxCategory`) and memo lines copied from the corrected invoice. The VAT summary groups by (rate, category) in the PDF (label next to the rate, and on the line), on the invoice page (new VAT summary table), in `GET /api/billing/invoices/{id}` (new `vat_summary[]`, also returned by `billing.get_invoice` as `vatSummary`) and in the prepaid statement `vat_summary`. Category rows carry the additive keys `category` / `categoryLabel`; rows without a category keep their shape and order. New migration `Migration20261210010000_billing_vat_category` (additive).

- 0961cdd: Idempotent wallet payments (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 1, UC-B5).

  New `POST /api/billing/wallet-payments` (command `billing.wallet_payments.record`, AI tool `billing.record_wallet_payment`, feature `billing.payment.manage`): records a cash, bank transfer or digital payment on a prepaid account in one step, under the account lock and in one transaction. The payment settles the account's open invoices oldest first and the rest is credited to the wallet as a captured top-up (same ledger transaction and receipt as `convert-to-topup`). It is idempotent on (method, externalReference): the same reference with the same amount, currency, date and account returns the original payment with `replayed: true` and writes nothing; different data answers 409 `billing.payment.reference_conflict`.

  `POST /api/billing/payments` (and the AI tool `billing.record_payment`) accepts the same optional `method` + `externalReference` pair with the same idempotency; without them nothing changes. Payments get a `method` column. New setting `allowFutureProcessingDates` (default off): without it a wallet payment dated after today answers 422 `billing.processing_date.future_not_allowed`. New migration `Migration20261210000000_billing_wallet_payments` (additive).

- 319eaf0: Injection spots for buttons in the header action row of every record page (`<module>.<entity>.detail:header-actions`).

  Open Mercato's `form-header:detail` spot renders below the header, so an injected button always got its own row. Now every CPQ and billing record page renders its header buttons through a new `DetailHeaderActions` component, which merges the page's own buttons with the widgets on the page's spot into one row. Order comes from `priority` in the injection table: higher renders further left, the page's built-in buttons use fixed priorities (500, 400, ...; Delete 100), a widget without a priority goes after them, and a "More actions" / "..." menu always stays last. Widgets get `context = { recordId, record, reload? }` and `data = record`.

  New spots, CPQ: `cpq.quote.detail`, `cpq.order.detail`, `cpq.subscription.detail`, `cpq.asset.detail`, `cpq.offering.detail`, `cpq.specification.detail`, `cpq.price_rule.detail`, `cpq.pricing_table.detail`, `cpq.wizard_definition.detail` (each `:header-actions`). Billing: `billing.account.detail`, `billing.invoice.detail`, `billing.item.detail`, `billing.payment.detail`, `billing.payment_import.detail`, `billing.bill_run.detail`, `billing.statement.detail`, `billing.topup.detail`, `billing.transaction.detail` (each `:header-actions`). Spot ids and built-in priorities: `lib/detailHeaderActions.ts` in each package and the README's "Header action spots" table.

  With nothing injected the pages render the same buttons in the same order as before. No migration.

### Patch Changes

- c82aba8: The billing account edit form keeps what the operator typed when a save is refused (for example a renewal grace of 30). Before, the form reset itself to the stored account on every page re-render, so the refused value and the other edits were gone after the error message.
- 532f183: Browser UI review fixes for prepaid funding and dated CPQ operations. Billing: the account forms no longer save an out-of-range renewal or installation grace (for example 30) as the organization default; the value is sent as entered and refused with a translated field error (new i18n key `billing.validation.grace_days_range`, also used by the settings page). The item page shows the VAT category label in the UI language instead of the code. The settings switches have accessible names. `GET /api/billing/transactions` returns `invoice_id` (additive). CPQ: the activation and device details dialogs announce the button text instead of the shortcut, and the activation dialog clears a server error when an input changes.

## 2.0.0

### Major Changes

- 1ed9612: Performance at 100k billing accounts (spec `.ai/specs/2026-12-08-billing-performance-100k.md`).

  **Breaking:** `POST /api/billing/payments/import` now answers **202** with `{ ok, importId, progressJobId, fileName, rowCount, status: 'queued' }` instead of 200 with the counts: the file is checked and stored, then matched and allocated by the new `billing-payment-imports` worker (a progress job shows in the top bar). Read the result from `GET /api/billing/payment-imports/{id}` (`status` queued / processing / completed / failed, `error_message`, `progress_job_id`, counts once completed). The `billing.payments.import` command returns the queued batch; the new `billing.payments.import_process` command does the processing (resume-safe, idempotent). `runBillRun` returns light outcome refs (`{ id, billAccountId, status, draftInvoiceId, statementId }`) instead of the outcome entities.

  Also: Bill Runs commit in chunks of 500 accounts (the run row is visible as `running` with `summary.progress`; an error ends the run `failed` with `summary.error` and keeps the committed chunks) and keep the cost per account constant, reading each chunk's accounts, items, price phases, status periods and existing invoices in one query each (daily run of 1,902 accounts: 456 s to about 18 s; month-start run of 36,560 accounts completes in about 5 minutes instead of timing out), writes the outcome rows once per chunk and skips the usage query for accounts without unrated usage. Lines on a draft now follow the items' `created_at`, then `id` (before, the order was unspecified). New `POST /api/billing/usage/bulk` (1 to 1,000 records, feature `billing.usage.ingest`; the created records are written to the query index in one batch, about 2 statements a record instead of 14) and AI tool `billing.bulk_create_usage`; the module now requires `query_index`; AI tools `billing.import_payments` and `billing.get_payment_import`. Posting an invoice queues its PDF freeze on the new `billing-freeze-invoice-pdf` worker. Posting a run's drafts (`POST /api/billing/runs/{id}/post-drafts`) posts each batch in one transaction (same numbers, fields and events, contract unchanged) and has a new AI tool `billing.post_bill_run_drafts` (one approved batch per call); a run's drafts are now posted by bill date, then id, so the numbers of one account follow its bill dates (before: by id), and Bill Run chunks run up to 4 at a time on their own connections (`BILLING_RUN_CONCURRENCY`, 1 to 8). The prepaid reconciliation checks every balance (keyset pages, no cap). New migration `Migration20261208000000_billing_performance` (import status columns, invoice / payment list indexes, `pg_trgm` search indexes). Deployments that run queue workers separately must add `billing-payment-imports` and `billing-freeze-invoice-pdf`. A failed payment import whose file is still stored can be retried (`POST /api/billing/payment-imports/{id}/retry`, command `billing.payments.import_retry`, "Retry import" on the import page, AI tool `billing.retry_payment_import`; the detail gains `file_stored`), and a new daily tenant schedule (queue `billing-purge-payment-import-files`) clears the stored file of imports failed for over 30 days or deleted. The Bill Run page refreshes while a run is running, and the account Runs tab shows the outcome status label. `GET /api/billing/payment-imports/{id}` answers 404 for an id that is not a uuid, and the invoice and payment import lists answer 400 for an invalid query (was 500).

### Minor Changes

- ebae7e0: Scheduled job follow-ups and the `billing.run.completed` event. Tenants and organizations created in the admin UI now get their billing maintenance rows (stale-run reaper, prepaid reconciliation) right away, from new persistent subscribers on `directory.tenant.created` and `directory.organization.created` (idempotent, an operator's enabled flag is kept); deleting a tenant (including its organizations' scheduled Bill Run rows) or an organization removes its billing scheduler rows (`directory.tenant.deleted` / `directory.organization.deleted`). These subscribers never throw for a scheduler failure (a throw would re-run every persistent subscriber of the directory event, workflow triggers and business rules included): a failed register / unregister is retried on the new `billing-schedule-sync` queue (worker `billing:sync-schedules`) after 1, 5, 15 and 60 minutes, then logged as an error with the operator fix. Deployments that run queue workers separately must add `yarn mercato queue worker billing-schedule-sync`. A retry acts only while the directory record is still in the state the event announced (`directoryRecordDeleted`): a register retry for a tenant or organization deleted meanwhile, or an unregister retry for one restored meanwhile, is skipped (`stale`). A scheduled-run job for a deleted organization or tenant (`scope_deleted`) logs a warning to remove its row. `mercato billing schedule` no longer re-registers rows for the organizations of a deleted tenant, and a scheduled Bill Run job never bills a deleted organization or tenant (new outcome `scope_deleted`). Every billing scheduler registration now clears the cached scheduled-jobs list pages that can show the row (CRUD API cache) and pushes the row to the query index, so the scheduled-jobs page no longer shows stale billing rows (workaround for `@open-mercato/scheduler` 0.9.0). `billing.run.completed`, declared but never emitted, now fires once per real Bill Run (including the run behind prepaid statement generation) after the run commits, with `{ billRunId, tenantId, organizationId, status, mode, triggeredBy, asOfDate, parentRunId, summary }`; test and dry runs do not emit it. It is a broadcast domain event, so workflow triggers and business rules can react to it; statement generation emits it with `triggeredBy: 'manual'`, so consumers that only want scheduled runs filter on `triggeredBy === 'schedule'`. No migration.
- 8e6f5e4: Opt-in scheduled Bill Run (xd-249): billing settings gain `scheduledRunEnabled` (default off) and `scheduledRunTime` (HH:MM, UTC); a daily real run with `triggeredBy: 'schedule'` runs through the same engine and tenant lock as a manual run. A scheduled run that cannot get the tenant lock re-queues itself every 15 minutes for up to 4 hours, then notifies users with `billing.run.trigger` (new notification type `billing.scheduled_run.skipped`). The stale-run reaper (every 15 minutes, now lock-checked) and the prepaid balance reconciliation (daily) are scheduled as one row per tenant. New migration `Migration20261201000000_billing_scheduled_runs`; run `yarn mercato billing schedule` once after upgrading to register the scheduler entries for existing organizations.

### Patch Changes

- 5859a15: Comments only: credit status and invoice-language notes describe the billing-owned invoice ledger instead of core sales. No behaviour change.
- ff7c6f4: Billing writes made outside their CRUD routes now clear the cached CRUD API list pages (`ENABLE_CRUD_API_CACHE`): item and account commands (CPQ connector subscribers, `POST /api/billing/items/change-price`, AI tools), every Bill Run (items, accounts, runs, outcomes, ledger, usage, statements), deleting a test / dry run, the stale-run reaper, manual balance adjustments (the Transactions list key is `billing.account.transaction`, not the adjust route's `billing.transaction`), prepaid usage uploads (Transactions list too), top-up capture / failure / cancellation / expiry and payment-to-top-up conversion. Before, those lists kept serving the old page until the cache TTL: for example an item dropped at renewal still showed no end date. `reapStaleBillRuns`, `captureTopup` and `transitionTopupByPaymentId` take an optional cache container as their last argument. No consumer action needed.

## 1.2.0

### Minor Changes

- b400a7f: Own billing period per line, dated line status and price phases (2026-11-26 specs).

  - **Own billing period**: a recurring item can bill every N days / weeks / months / years counted from its start
    (`billingPeriodUnit` / `billingPeriodInterval`; null = follow the account cycle). In advance it is invoiced on the
    account bill date on or before each period start, in arrears on the first bill date after it ends; short periods on a
    longer account cycle are grouped into one invoice line (quantity × price per period).
  - **Line status**: new `BillingItemStatusPeriod` (paused / suspended / grace, from-to, charge behaviour, reason) with
    undoable `billing.items.status_periods.*` commands, REST `/api/billing/items/status-periods` (+ `/bulk` for every line
    of an account). Paused days are not charged; a late pause credits the already-billed days ("Paused 10 Jan to 19 Jan").
    CPQ lines are read-only (the connector writes them with a system context).
  - **Price phases**: new `BillingItemPhase` child records + `phasesEnabled` (free / fixed / % off / amount off; back to
    back from the start; ≤ 12). Lines split on the exact phase date; the phase name is printed on the line. Edits refuse to
    re-price invoiced days (`billing.item.phase_edit_billed`); change-price keeps remaining phases on their dates.
  - Shared engine for the postpaid Bill Run and the prepaid period close; the `billed_to_date` watermark stays the only
    double-billing guard.
  - Bulk status (`/bulk`) skips usage lines (`not_recurring`: usage is always billed) next to `read_only`, `overlap` and
    `ended`; every skipped line carries its `description`, so the UI and the AI tools name it.
  - AI tools: `billing.list_item_status_periods`, `billing.get_item_schedule` (new read: one line's period, phases and
    statuses with labels), `billing.update_item_schedule`, `billing.set_item_status`, `billing.end_item_status`,
    `billing.set_account_lines_status`. Approval cards and results show names (line, account), translated labels, money
    with currency and localized dates, never ids or raw codes. `billing.update_item_schedule` refuses an unsupported billing
    period (past every 24 months / 5 years) or an invalid phase schedule before the approval card, with a readable reason.
  - Unnamed phases get one fallback name everywhere (item screens, invoice lines, AI tools): "Free period" for a phase that
    charges nothing (free, a fixed price of 0 or 100% off), else "Phase N". Invoice lines print it in the invoice language,
    as "Internet: Free period · ...".
  - Admin UI: API errors are translated (the client reads `err.code`; billed-through dates in the message); invoiced phase
    rows and an invoiced item's billing period are locked in the item form; switching phases on for an invoiced item starts
    with a read-only row that keeps the invoiced days at the regular price, so the first save is accepted; status periods
    can be edited (dates, charging, reason); status pills show the period, charging and reason as a tooltip; audit labels
    are translated; money and dates use the operator's locale (also the gross / net hint); counted texts ("every 3 months",
    "2 lata", "5 lat") use the locale's plural forms (`Intl.PluralRules`).
  - Migration `Migration20261126000000_billing_item_period_status_phases`: run `yarn mercato db migrate` after upgrading.

### Patch Changes

- 0643b9b: Billing item form: the price phases now sit with the price in a **Rate** section, and charge timing, prorate and billing period move to a new **Billing settings** section (recurring items only). Fields, validation and payloads are unchanged. New i18n key `billing.items.form.billing_settings.title` (en/es/de/pl). The billing period and duration unit pickers agree with the number typed next to them ("1 month", "5 months"; Polish "1 miesiąc", "5 miesięcy").

## 1.1.2

### Patch Changes

- f960e81: Invoices table: the Period column no longer gets squeezed. It keeps the whole date range on one line and uses the same billing date format as the Issued and Due columns.

## 1.1.1

### Patch Changes

- 99e2411: Billing screens show every date in one format (#129).

  - All billing pages and panels (transactions, top-ups, payments, invoices, statements, accounts, items, runs, the prepaid panel) format dates with the platform's `formatDisplayDate` / `formatDisplayDateTime` in the app locale, the same as `DataTable` date columns. `NEXT_PUBLIC_OM_DATE_FORMAT` / `NEXT_PUBLIC_OM_DATE_TIME_FORMAT` now apply to billing too. Before, some spots used the browser locale (`toLocaleString()`), so one screen could show three formats.
  - The service period stored at the end of a prorated or credit line description (`Fee · 2026-11-16 – 2026-12-11`) is shown in the viewer's date format on the invoice page, transaction lists and the prepaid panel, and in the document locale on the invoice PDF. Stored data is unchanged.
  - New helpers: `formatBillingDay` / `formatBillingDateTime` (`lib/displayDate`) and `localizeDescriptionPeriod` (`lib/linePeriod`). `formatDateOnly` is deprecated.

- ff0f7da: Balance transaction lists (the prepaid panel on the account page and `/backend/billing/transactions`) and the transaction detail page show the service period of recurring charges under the description, in the viewer's locale (#130). Full-period charges used to show only the item name, so rows for different periods looked identical. The period comes from the transaction's stored `metadata.service_period_start/end`. Prorated and credit charges, whose description already contains the dates, are unchanged. No API change.

## 1.1.0

### Minor Changes

- dc9a79d: Credit reasons and item date guards (spec `2026-11-16-billing-operator-polish-and-bill-cycle-day`, Part 2).

  - **Credit reason.** An item ended inside its billed window (price change, earlier end date) with proration on credits the billed days. `PUT /api/billing/items` and `POST /api/billing/items/change-price` then require a reason: `creditReason` (operator text, at most 500 characters) or `creditReasonCode` + `creditReasonParams` (generated). Without one they return 422 `billing.item.credit_reason_required`. The reason is stored on the item (`credit_reason` jsonb, migration `Migration20261122000000_billing_item_credit_reason`), frozen into the credit line's `metadata.credit_reason`, and printed under the line on the PDF (in the invoice language) and on the invoice page.
  - **The price-change dialog and item form** show how far the item is billed and warn before a credit. They ask for the reason only when one is needed.
  - **Breaking: an item can no longer end before it starts.** An end date more than one day before the start returns 422 `billing.item.end_before_start` on create, bulk create and update. `end = start − 1` is allowed: the item was cancelled before it started and never bills.
  - **A new item state, "Cancelled before start"**, appears on the account Items tab.

- dc9a79d: Bill cycle day, every-N cycles and operator polish.

  - **Breaking — bill cycle.** `billCycleAnchor` / `bill_cycle_anchor` is replaced by `billCycleDay` / `bill_cycle_day` (`1`–`31` for monthly / annually, `mon`–`sun` for weekly, `null` for daily) plus `billCycleInterval` / `bill_cycle_interval` (every N units, default 1). Units are now `daily | weekly | monthly | annually`; `quarterly` is gone (use `monthly` × 3). No alias is kept. Migration `Migration20261121000000_billing_cycle_day` renames the column and converts quarterly rows.
  - **Billing uses the bill cycle day.** `nextBillDate` is optional on create (defaults to the first cycle day on or after today). Bill Runs and prepaid period close re-pin every advance to the day, so a 31st no longer drifts to the 28th. Changing the cycle on a live account moves the next bill date to the next occurrence of the new day; that run bills one short alignment period and prorates in-advance charges. The arrears period now starts the day after `last_bill_date`.
  - **Every N days.** For example, `billCycle: 'daily', billCycleInterval: 30`.
  - **Invoice lines** show their service period under the description on the admin invoice page (it was shown only on prorated and credit lines).
  - **Payment back navigation.** A payment opened from an account returns to that account's Payments tab.
  - **Billing Accounts list.** A Billing pill ("Billed through …", "Due since …", "Not billed yet") replaces the Last bill column. The Cycle column reads "Monthly on day 15" or "Every 30 days".

## 1.0.1

### Patch Changes

- 55e5fbe: The `billing.operator_assistant` description no longer says "Read-only by default". The agent uses `mutationPolicy: 'confirm-required'`: it can start dry or test Bill Runs and record manual payments, and every write goes through the approval card.

## 1.0.0

### Major Changes

- 478c144: First stable release: `1.0.0`. No code or API changes against `@dainamite/billing@0.22.0` and `@dainamite/cpq@0.8.0`.

  From now on the packages follow semver in the 1.x line: new features bump the minor version, fixes bump the patch version, and only breaking changes bump the major version. Upgrade by changing your range to `^1.0.0`.

### Minor Changes

- 9370e52: Billing is now usable by AI agents. The package ships an AI tool pack (`ai-tools.ts`) and a `billing.operator_assistant` agent (`ai-agents.ts`) for the Open Mercato AI assistant: the in-app chat and MCP clients see the same tools.

  - 14 read tools (`billing.list_accounts`, `billing.get_account`, `billing.list_items`, `billing.list_usage`, `billing.list_invoices`, `billing.get_invoice`, `billing.list_payments`, `billing.get_payment`, `billing.list_transactions`, `billing.list_statements`, `billing.get_statement`, `billing.list_bill_runs`, `billing.get_bill_run`, `billing.list_run_outcomes`). Each one calls the existing `/api/billing/*` route, so it needs the same permission as the matching back-office page and sees only the caller's organization.
  - 2 write tools, `billing.trigger_bill_run` (dry and test mode only, never a real run) and `billing.record_payment`. They run only after the operator approves the preview card in the AI chat. A direct call without that approval, for example from an MCP client, is refused.
  - The agent uses `mutationPolicy: 'confirm-required'`: every write needs the operator's confirmation. A tenant can switch it to `read-only` in the AI assistant settings.

  No new permissions and no migration. **New required peer dependency (breaking):** `@open-mercato/ai-assistant` `^0.9.0`, and the `ai_assistant` module must be enabled. It ships in the 1.0.0 major. See `MIGRATION.md`. After upgrading, run `yarn generate` so the agent and the tools are registered. See `manuals/billing-ai-agent.md`.

### Patch Changes

- c49d3f6: List filters `isActive` (accounts, items) and `rated` (usage) read the query string literally. `?isActive=false` used to be parsed as `true`, so the accounts page filter "Inactive" showed active accounts. Now `false` returns inactive accounts and unrated usage.

## 0.22.0

### Minor Changes

- 34d3ac4: Spanish and German for the billing UI and billing documents.

  - **Billing screens in Spanish and German.** New `i18n/es.json` and `i18n/de.json` (all 878 keys). Operators whose UI locale is `es` or `de` now see billing in their language, consistent with the core modules.
  - **Invoice languages `es` and `de`.** `invoiceLanguage` on `POST`/`PUT /api/billing/accounts` now accepts `en | es | de | pl` (additive). Invoices, credit and debit memos, receipts and the invoice email render in the account's language, with `es-ES` / `de-DE` money and date formats. One neutral wording per language (e.g. ES _Factura rectificativa_, _IVA_, _NIF_; DE _Rechnungskorrektur_, _USt._, _USt-IdNr._). The payment transfer title still carries the invoice number.
  - **Fix:** adding a language no longer falls back to English silently. `lib/invoiceLanguages.ts` is the single source for the picklist, the validator, the `Intl` locale and the document translator, and a test fails if a supported language has no dictionary or a translation drops a `{placeholder}`.
  - **Fix (pl):** the weekly cycle-anchor placeholder showed `pon | wt | … | nd`, which the validator rejects. It now shows the accepted values `mon | tue | … | sun`.

  No migration. After upgrading run `yarn generate` so the app picks up the new dictionaries.

## 0.21.0

### Minor Changes

- d126be2: Billing accounts for persons (B2C), an invoice-language picklist, and pages that return to their billing account.

  **`@dainamite/billing`**

  - **B2C accounts.** `BillingAccount.customer_kind` (`company` | `person`, default `company`) records which customers collection `customer_id` points into. It is set on create (`customerKind`) and immutable afterwards, like `customerId`. `GET /api/billing/accounts` returns `customer_kind` and accepts a `customerKind` filter. Migration `Migration20261114000000_billing_customer_kind` adds the column (additive; existing rows become `company`). Run `yarn mercato db migrate`.
  - **Account form.** A Company / Person switch picks the customer lookup (`/api/customers/companies` or `/api/customers/people`). Picking a customer prefills name, invoice email and the primary address into empty fields only. Prefill that the operator has not edited is rolled back when they pick another customer.
  - **Account list and detail** show the customer's name with a company / person icon (one batched lookup per kind per page) and add a Customer type filter. The detail links to the customer record. If the customers module is unavailable, the raw id is shown.
  - **Invoice language** is now a picklist of the languages the invoice template supports (`en`, `pl`).
    **Behaviour change:** `invoiceLanguage` values other than `en` / `pl` are now rejected with 400 on create and update. On create, `invoiceLanguage` is optional and defaults to `en`.
  - **Navigation.** Item pages opened from a billing account return to that account (back link, after delete). Creating an item from an account returns to the account after save or cancel. Items opened from the global Items list (`?from=items`) still return to the list.

  **`@dainamite/cpq-billing-connector`**

  - Passes an optional `customerKind` from `cpq.subscription.activated` to the billing account it creates.
  - Normalises `invoiceLanguage` and falls back to `en` for languages billing does not support, so onboarding never fails on an unsupported code.

- 486db4d: Bill runs catch up on every due cycle, bill recurring items in advance or in arrears, and prorate partial periods (billing Spec A).

  **`@dainamite/billing`**

  - **Every run catches up.** Manual or scheduled, in real, test or dry mode, a run bills every due bill date up to `asOfDate`, with one draft per bill date (capped at 60 per account). Test and dry runs simulate every cycle in memory without changing the account. **Breaking:** the `catchUp` trigger flag and the `catch_up` run column/response field are removed. A `catchUp` sent by an old client is ignored.
  - **Charge timing per item.** Recurring items carry `chargeTiming` (`in_advance` by default, or `in_arrears`). **Behaviour change:** recurring items are now billed in advance by default, so `next_bill_date` marks the start of the period billed.
  - **Proration per item.** `prorate` defaults to `true`. A partial period (the item starts or ends mid-cycle) is charged by calendar days instead of being skipped. An in-advance item that ends after it was billed gets a negative credit line for the unused days. With `prorate: false`, partial periods are skipped and reported.
  - **Run outcomes** carry `cycles` (bill date, service period, status, lines, net, invoice). `warnings.skipped_items` lists items that were not billed and why. The run summary adds `cycles_processed`. The run detail page shows a Cycles table and a Skipped items table.
  - **Draft invoices** carry `metadata.bill_date`, the de-duplication key, together with `test_run`. Test drafts and real drafts never block each other. Lines carry `service_period_start` / `service_period_end`, plus `proration` and `credit_for` where they apply.
  - **Item form** gets Charge timing and Prorate partial periods fields. The items list gets a Timing column.
  - **Migration** `Migration20261114100000_billing_cycle_semantics`. Run `yarn mercato db migrate`. See `MIGRATION.md`; reseeding is recommended.

  **`@dainamite/cpq-billing-connector`**

  - **Proration moves to billing.** `cpq.subscription.amended` no longer posts `one_time` proration items, because the billing engine prorates. Release together with billing: an older connector would double-charge.
  - **First bill date.** New billing accounts start billing on the activation date (they used to start one month later), so the first period is billed in advance.
  - Removes `lib/prorationHelper` and the runtime import of billing's `cycleContaining`.

- c8a1bf7: Billing invoices become real VAT documents with a PDF and email delivery (billing Spec B).

  - **VAT per line.** Billing items carry `taxRate` (filled from the new organization default, 23 %, when omitted). Every invoice line gets net / VAT / gross; proration and credit lines inherit the item rate; manual lines accept `taxRate`. Existing items are migrated at 0 % (no silent re-pricing).
  - **Seller settings.** Settings → Billing adds the seller block, bank / IBAN (checksum validated) / BIC, default payment terms and VAT rate, invoice footer and logo. **Posting is refused with 409 `billing.settings.incomplete` until legal name, address, tax id and IBAN are filled.**
  - **Due dates and overdue.** Posting sets `due_date` (account terms or the default). The invoice list filters by `overdue`, `dueFrom`, `dueTo` and shows days overdue; the account page gets an Invoices section and `GET /api/billing/accounts/{id}/summary`.
  - **PDF.** `GET /api/billing/invoices/{id}/pdf` — built-in A4 template in the account's invoice language (en / pl), frozen as an attachment at post; drafts are watermarked previews.
  - **Email.** `POST /api/billing/invoices/{id}/send` (feature `billing.invoice.send`) and automatic sending per account (`autoSendInvoice`), through the platform `sendEmail()`. Deliveries are logged on the invoice; events `billing.invoice.sent` / `billing.invoice.send_failed`.
  - **Dependencies:** `requires` adds `attachments`; new dependencies `pdf-lib` and `@pdf-lib/fontkit`.
  - Connector: `ItemCreatePayload` accepts an optional `taxRate` (unused until CPQ exposes a per-charge rate).
  - Run `yarn mercato db migrate` (`Migration20261116000000_billing_invoice_documents`).

- 6c138f8: Billing owns its documents. Invoices, credit / debit memos and top-up receipts are no longer written to Open Mercato core `sales` (billing Spec 0).

  - **New tables:** `billing_invoices`, `billing_invoice_lines`, `billing_document_sequences`, `billing_settings`. Run `yarn mercato db migrate`. No data is migrated: reseed, or see `MIGRATION.md` for removing old billing rows from `sales_invoices`.
  - **Numbering at post.** Drafts carry `DRAFT-…`, and the series number is claimed when the invoice is posted (gap-free, inside the post transaction). A mask per series is set on the new **Billing settings** page (`/backend/config/billing`), using `{YYYY} {YY} {MM} {DD}` plus one counter token: `{SEQUENCE_NUM}` (never resets), `{SEQUENCE_NUM_YEAR}` or `{SEQUENCE_NUM_MONTH}`, with an optional `:N` zero-pad. The default is `INV/{YYYY}/{MM}/{SEQUENCE_NUM_MONTH:4}`. A mask that repeats an issued number fails the post with 409 `billing.invoice.number_conflict`.
  - **Breaking:**
    - Invoice API fields are renamed to billing names (`number`, `total_gross`, `outstanding`, `bill_date`, `period_start`, …). The full map is in `MIGRATION.md`.
    - The `void` status is removed. Statuses are now `draft | posted | partially_paid | paid | credited`.
    - The account export moves to `schemaVersion: 3`.
  - **Top-up receipts** are billing documents (`document_type = 'receipt'`, `RC/…` series). VAT is split by billing's own `lib/vat.ts`.
  - **Prepaid settings** move from core `configs` to per-organization billing settings (same defaults).
  - **Dependencies:** `requires` is now `['auth', 'directory']`. `payment_gateways` is optional: without it, online top-ups return 501 `billing.topup.gateway_unavailable` and the Top up button is hidden. The unused `billing.uom` dictionary seed is removed. An isolation test fails the build if billing imports core `sales`, `configs`, `dictionaries` or `payment_gateways`.
  - **New permissions:** `billing.settings.view` and `billing.settings.manage`.

- 418d67c: Credit and debit memos (billing Spec D): posted invoices are corrected only by referenced corrective documents.

  - Invoice page: **Create credit memo** (pick lines, edit quantity / unit net, "Full credit", required reason) and **Create debit memo**; draft memos can be deleted, posted ones never (no void). A Corrections section lists the memos of an invoice.
  - Posting a credit memo (`CN/…` series) settles the corrected invoice through the allocation model; any remainder becomes account credit applied to the oldest open invoice. An invoice settled entirely by credit becomes `credited`. Debit memos (`invoice` series) are payable: due date, overdue, matched by number in bank imports.
  - Guard: total credits on an invoice never exceed its gross plus its posted debit memos (409 `billing.memo.exceeds_invoice`).
  - PDF memo variant ("Corrects invoice X of DATE", reason, settlement text); list Type filter / column (credit memo totals shown negative).
  - Events `billing.credit_memo.posted`, `billing.debit_memo.posted`, `billing.invoice.credited`; `billing.invoice.posted` fires for invoices only. New permission `billing.invoice.correct`.
  - Run `yarn mercato db migrate` (`Migration20261118000000_billing_memos`).

- 3dc3fa5: Operator feedback round 1 (billing Spec F) and the Billing Account workspace (Spec E phases 2–3).

  - Bill Runs: **Delete run** for test and dry runs (removes the run, its outcomes and its test invoices; real runs are never deleted — `DELETE /api/billing/runs/{id}`, permission `billing.run.delete`). "Wipe test invoices" moved to the run page; runs list gets a Mode filter and a row action.
  - Items: the account currency is shown next to every price; a **Net | Gross** switch stores the price as typed (`priceBasis`) and the invoice reproduces a typed gross exactly. Fixed: editing an item's VAT rate is saved again.
  - Prepaid: one run closes every due bill date (also in test / dry); recurring items honour in advance / in arrears and proration; run outcomes show prepaid cycles and skipped items; an existing statement no longer blocks the account.
  - Prepaid VAT: new setting **When is VAT charged** — at top-up (default; item amounts debited as entered) or at billing (receipts without VAT, debits gross at the item rate, statement VAT summary).
  - Account workspace: summary cards, deep-linkable tabs (Overview, Items, Usage, Invoices, Payments / Balance & top-ups, Statements, Bill runs), **Run billing** dialog with inline results; account list Balance due / Overdue columns and Has overdue filter.
  - Settings → Billing is listed in the Settings sidebar; number-mask help explains `:N` zero-padding.
  - Run `yarn mercato db migrate` (`Migration20261119000000_billing_operator_feedback`) and `yarn mercato auth sync-role-acls`.

- 418d67c: Billing payments (Spec C): a billing-owned payment register with bank CSV import, auto-matching by invoice number, allocations and account credit.

  - New **Billing → Payments** page: upload a bank CSV (`date,amount,currency,reference,payer_name,payer_account`) or record a payment; each payment shows its match outcome, allocations and actions (assign to account, allocate, un-allocate, ignore / restore, convert to a prepaid top-up). Upload batches keep counts and row errors.
  - Invoices move `posted → partially_paid → paid` from allocations (always recomputed); overpayments become account credit that is applied to the oldest open invoice, on import and when an invoice is posted.
  - Gateway captures (`payment_gateways.payment.captured`) now create a payment and allocate it instead of flipping the invoice status directly.
  - Invoice detail shows a Payments section; the account page shows its payments and the unapplied credit.
  - New permissions `billing.payment.view`, `billing.payment.manage`, `billing.payment.import`; CLI `mercato billing payments-sample` builds a demo bank file from posted invoices.
  - Run `yarn mercato db migrate` (`Migration20261117000000_billing_payments`).

## 0.20.0

### Minor Changes

- 924c8b6: Ship the entity-id registry and declare the CRUD events, so billing records are
  indexed on Open Mercato 0.9.

  **What was broken.** A standalone app's `mercato generate` found no billing
  entity ids: the package shipped no `generated/entities.ids.generated.*`, and the
  compiled `dist/.../data/entities.js` exports its classes with `export { … }`,
  which the CLI's class scanner does not see. The app's registry therefore held
  `"billing": {}`, and:

  - every billing account, item, top-up, usage record and balance transaction
    written through a command was saved but not indexed. Each write logged
    `QueryIndexScopeError: Query index entity type is not registered`, added a row
    to `indexer_error_logs`, and wrote no `entity_indexes` row;
  - `mercato entities install` (or `mercato init` with examples) registered the
    billing ids as virtual custom entities, after which `GET /api/billing/*`
    returned no rows;
  - the CRUD events (`billing.account.created`, …) logged "Emitting undeclared
    event".

  **What changed.**

  - The package now ships `generated/entities.ids.generated.ts` (all 10
    `billing:*` ids) plus one column file per entity under
    `generated/entities/<key>/`. The build generates them from
    `data/entityIds.ts` and `data/entities.ts`
    (`scripts/generate-entity-registry.mjs`), and a unit test fails if the
    committed files drift.
  - `events.ts` declares the CRUD events the commands emit:
    `billing.account.{created,updated,deleted}`,
    `billing.item.{created,updated,deleted}`, `billing.topup.created`,
    `billing.transaction.created` and `billing.usage.created`. Like
    `billing.usage.rated`, `billing.usage.created` fires once per usage upload and
    is excluded from workflow triggers.
  - **Renamed entity classes:** `BillRun` → `BillingRun`, `BillRunOutcome` →
    `BillingRunOutcome`, `DraftInvoiceEdit` → `BillingDraftInvoiceEdit`. Open
    Mercato maps an entity id to its table by class name, and its table-name
    fallback never matches on 0.9 with MikroORM 7. So `billing:billing_run`,
    `billing:billing_run_outcome` and `billing:billing_draft_invoice_edit`
    resolved to no table. Tables, columns, ids, API routes and OpenAPI schema
    names are unchanged; no migration. The old names remain as deprecated
    **type-only** aliases. Code that used them as values (`em.find(BillRun, …)`)
    must switch to the new names.

  **After upgrading:**

  1. Run `yarn generate`, then restart the app. `.mercato/generated/entities.ids.generated.ts`
     should list the 10 `billing:*` ids.
  2. Index the rows written while the ids were unregistered:
     `yarn mercato query_index reindex --entity billing:billing_account` (add
     `--tenant <id>` to limit it to one tenant), then the same for
     `billing:billing_item`, `billing:billing_account_usage`,
     `billing:billing_account_transaction` and `billing:billing_topup`.
  3. If you ran `mercato entities install` (or `mercato init` with examples) on an
     affected version, the billing lists recover on their own once the ids are
     registered. To remove the leftover virtual-entity rows, run:

     ```sql
     update custom_entities set is_active = false where entity_id like 'billing:%';
     ```

- d7ce539: Require Open Mercato `0.9.0`. Peer ranges move from `^0.6.7` to `^0.9.0` for
  `@open-mercato/core`, `shared`, `ui`, `events` and `queue`, and the MikroORM
  peers from `^7.1.5` to `^7.1.14`. Consumers on Open Mercato `0.6.x`–`0.8.x`
  must upgrade before taking these versions.

  `@dainamite/cpq` and `@dainamite/billing` now peer on `@tanstack/react-table`
  `^9.0.0` (was `^8.0.0 || ^9.0.0`): Open Mercato 0.7 moved its `DataTable` to
  TanStack Table v9, and list pages now import `LegacyColumnDef` from
  `@tanstack/react-table/legacy`, which v8 does not have.

  `@dainamite/cpq` also fixes CPQ quote and order API routes answering `500`
  instead of the service's typed status (e.g. `404 Quote not found`). Next
  bundles the package once per server layer and the DI container is shared, so
  the route could catch a `QuotingError` / `OrderError` from the other copy of
  the class and `instanceof` failed. Both classes now carry a `Symbol.for`
  brand; new `isQuotingError` / `isOrderError` guards are exported alongside
  them and should be used instead of `instanceof` in route handlers.

## 0.19.0

### Minor Changes

- 8834b8b: Require Open Mercato `0.6.7`. Peer ranges move from `^0.6.0` to `^0.6.7` for
  `@open-mercato/core`, `shared`, `ui`, `events` and `queue`, and the MikroORM
  peers from `^7.0.0` to `^7.1.5` (7.1 split the SQL layer into
  `@mikro-orm/sql`, so a shared 7.1 instance is required).

  No package source changes — this only narrows the supported framework range.
  Consumers on Open Mercato `0.6.0`–`0.6.6` must upgrade before taking these
  versions.

  Note for consumers running commands with a system identity (`ctx.auth: null`):
  `0.6.7` hardened `ensureTenantScope` / `ensureOrganizationScope`. Those calls
  are still no-ops with `auth: null`, but an unscoped organization command now
  logs a warning and will throw `403` if `OM_ENFORCE_ORG_SCOPE_STRICT=true`.

## 0.18.0

### Minor Changes

- f8210ac: Prepaid billing mode (SPEC-002 / XD-304). Adds an additive `prepaid` billing
  mode alongside the existing postpaid recurring engine: top-up balance,
  real-time atomic usage debit (never rejects usage), append-only transaction
  ledger, prepaid period-close statements, manual balance adjustments, and the
  prepaid admin UI (balance panel, Transactions / Top-ups / Statements lists +
  detail pages). Postpaid behaviour is unchanged.

## 0.18.0 — Prepaid balance billing (SPEC-002, XD-304, unreleased)

Adds a second billing **mode** to the package: `prepaid`. A customer tops up
a monetary **balance**, then consumes a metered product; each usage upload is
rated in real time, debited from the balance, and the API returns the
remaining balance. Usage is **never rejected** — low/exhausted is reported and
the client throttles itself. Postpaid accounts are completely unaffected.

- **Schema (additive).** `billing_accounts.billing_mode` (`postpaid`|`prepaid`,
  immutable) + `credit_limit`. New tables: `billing_account_balances` (1:1
  running-balance cache), `billing_account_transactions` (append-only ledger,
  `balance = SUM(amount)`), `billing_topups` (registered top-up lifecycle),
  `billing_statements` (period close). `billing_run_outcomes.statement_id`.
- **Real-time consume.** `POST /api/billing/usage` on a prepaid account rates
  synchronously (reusing `lib/usageRater`), debits atomically
  (`UPDATE … RETURNING` + paired transaction), and returns `ratedAmount`,
  `balance`, `balanceStatus`, `creditStatus`, `tierBreakdown`. Idempotent on
  `sourceRef` (no double-debit). `GET …/balance`, `GET /transactions`.
- **Top-ups.** `POST /api/billing/accounts/{id}/topups` registers a
  `BillingTopup` (pending) and opens a `core/payment_gateways` session; the
  `payment.captured` subscriber idempotently credits the balance, issues a
  **posted+paid VAT receipt** in `core/sales` (VAT at top-up), and flips the
  top-up to captured. Sibling subscribers handle failed/cancelled/expired.
- **Period close.** The Bill Run still runs for prepaid accounts, charging
  `recurring`/`one_time` items to the **balance** (deterministic `source_ref`,
  `billed_to_date` guard) and rolling them into a non-fiscal
  **`BillingStatement`** instead of a payable invoice.
- **Credit limit (both modes).** Report-only `creditStatus` + `GET …/credit-status`
  (prepaid `max(0,−balance)`; postpaid Σ posted-unpaid outstanding) +
  `billing.credit.over_limit`. Billing **never blocks**.
- **Admin UI.** Account Prepaid panel (balance, status, credit, top-up,
  transactions), top-ups + statements list/detail pages, account create/edit
  mode + credit fields; en/pl i18n.
- **Hardening.** GDPR export extended (balance/transactions/top-ups/statements);
  optional reconciliation worker; manual balance adjustments
  (`POST /transactions/adjust`, audited).
- **Deviation.** The top-up receipt is created **posted+paid** (not draft) —
  money already received has nothing to review (mirrors the xd-249 deviation
  convention). VAT rate resolves from `prepaid.topup_tax_rate` config (the
  postpaid path resolves no rate today).

## 0.17.0 — Bill Run + invoices live fixes, CPQ-style list views (unreleased)

Continued live-database shakedown — running an actual Bill Run and
opening the invoice screens surfaced two more bugs, plus a UI
consistency pass on the list views.

- **Bill Run crashed on every account.** `billPeriod.ts`'s
  `cloneAtMidnight` called `date.getTime()`, but MikroORM returns
  `date`-typed columns (`next_bill_date` etc.) as `'YYYY-MM-DD'`
  strings, not Date objects — so every account outcome failed with
  "date.getTime is not a function". `cloneAtMidnight` now coerces
  `Date | string | number`, making all period math input-tolerant
  (same approach `itemSelector` already used).
- **Invoice list + detail returned 500.** Both invoice GET endpoints
  filtered with the raw-SQL JSONB operator `metadata ? 'bill_run_id'`,
  but `em.execute` treats a literal `?` as a positional parameter
  placeholder — the binding count never matched. Switched to the
  function form `jsonb_exists(metadata, 'bill_run_id')`.
- **List views aligned to the CPQ layout.** The account / item /
  invoice / Bill Run lists rendered their title in a separate
  `PageHeader` above the table; CPQ (and OM core) render it inside the
  `DataTable` card. All four now pass `title` / `actions` /
  `refreshButton` / `columnChooser` / `perspective` to `DataTable`
  directly and drop the standalone header — matching the CPQ look
  (billing can't import `CpqListView` across the package boundary, so
  it uses the same shared `DataTable` props). The item and Bill Run
  lists also gained a search box so all four toolbars render the same
  single integrated row — items search by description, Bill Runs by
  pasted run id (`?search=` is now wired into those two list routes'
  `buildFilters`).

Validation: yarn typecheck + 804 unit tests + 15 Playwright tests all
green; verified end to end against a live database (5 demo accounts,
10 items, a completed test Bill Run, 3 draft invoices).

## 0.16.0 — admin UI + CRUD API end-to-end fixes (unreleased)

First run of the billing admin against a live database surfaced a set
of bugs in code paths that had only ever been typechecked. All found
and fixed; covered by new Playwright integration tests.

- **List read casing.** The list endpoints (`accounts` / `items` /
  `runs`) project raw column names, so responses are snake_case — but
  the account / item / Bill Run list and detail pages were written
  against camelCase keys, so every non-name column rendered blank and
  the detail edit forms loaded empty. Pages now read the snake_case
  keys the API actually returns (matching the already-correct invoice
  pages); the routes' OpenAPI list-item schemas were camelCase too and
  are corrected to match.
- **Detail pages couldn't read their own id.** OM serves backend
  pages through a catch-all route — the dynamic `[id]` segment arrives
  as a page prop, not via `useParams()`. The four detail pages only
  read `useParams().id`, so they hung on "Loading…" forever. They now
  read `props.params?.id` with `useParams()` as the fallback.
- **`DELETE` returned 500.** The CRUD factory hands a delete action a
  `{ body, query }` envelope as `raw`; the accounts/items delete
  `mapInput` read `raw.id` directly, never found it, and threw
  "id is required". `mapInput` now unwraps the envelope.
- **`?id=` list filter was a no-op.** `GET /api/billing/{accounts,
items,runs}?id=<uuid>` is how the detail pages fetch one record,
  but `buildFilters` never handled `id`, so the endpoint returned an
  unrelated row. `id` is now an indexed filter on all three list
  routes (and added to the list query schemas).
- **`billing.items.bulk_create` reported empty ids.** The result
  entries captured `item.id` before `em.flush()` assigned the
  DB-generated UUID, so every created/in-batch-deduped entry came back
  with `id: ''`. Ids are now backfilled after the flush. The unit-test
  mock was assigning ids at `create()` time, hiding the bug — it now
  mirrors MikroORM and assigns at `flush()`.

Validation: yarn typecheck + 804 unit tests + 15 Playwright
integration tests (`TC-BILL-001..003`) all green.

## 0.15.0 — detail pages on FormHeader (unreleased)

UI consistency pass against the CPQ module and the Open Mercato core
reference modules. Both render entity detail pages through
`FormHeader` in `detail` mode — a documented non-negotiable ("Detail
uses FormHeader in detail mode"). The billing detail pages had
shipped with an ad-hoc `PageHeader` + custom card header instead.

- **Account / Item / Invoice / Bill Run detail pages** now render
  their header via `FormHeader mode="detail"` — back link, entity
  type label, entity title, status badge and action buttons in the
  framework's standard slots. The page body keeps the field grid /
  totals / edit form / outcomes table unchanged.
- No behaviour change to actions — Post / Wipe / Retry / Soft delete /
  View items / Add item keep their existing handlers, relocated into
  the header's `actionsContent` slot.
- Loading and 404/error states keep their `PageHeader` fallback
  (there is no entity to title yet).

Validation: yarn typecheck + test green; 804 tests, 0 regressions.
UI not exercised in a browser — local PostgreSQL was unavailable so
the dev server could not be started.

## 0.14.0 — i18n locale files (unreleased)

Phase 4c deferred the admin-UI locale files — the pages shipped with
inline English `useT()` fallbacks only. This adds the real
dictionaries so the Billing admin renders in Polish (the target
market) as well as English.

- **`i18n/en.json` + `i18n/pl.json`** — 263 keys covering every
  `t('billing.…')` call across the account / item / invoice / Bill
  Run list, detail, create and form surfaces. The framework's
  generator auto-discovers `src/modules/billing/i18n/<lang>.json`
  and wires them into the module's `translations` map; no manual
  registration needed.
- **Split `billing.items.type.*` into two key sets.** The same key
  was used with two different fallbacks — the list filter wanted the
  short label ("One-time"), the create form wanted the descriptive
  one ("One-time charge"). Since a locale value resolves a key
  globally, the form selector now uses a dedicated
  `billing.items.form.type.*` set; the filter keeps the short
  `billing.items.type.*`.

Validation: yarn generate (i18n imports confirmed in the registry) +
typecheck + test all green; 804 tests, 0 regressions.

## 0.13.0 — Phase 4g — bulk item create (unreleased)

The CPQ connector created Billing Items one command-bus round-trip at
a time — a subscription with N charges meant N account lookups, N
idempotency queries and N flushes. For a multi-line enterprise order
that is N× the work it needs to be. Phase 4g adds a single batched
write path.

- **`billing.items.bulk_create` command.** New command accepting
  `{ tenantId, organizationId, items: [...] }` (1–500 entries). It:
  - validates every referenced account in **one** `id: { $in: [...] }`
    query over the distinct account ids — a missing account throws the
    same `404 { billAccountId }` shape as the single-item command;
  - runs **one** idempotency query over all `source_ref`s in the batch
    (`sourceRef: { $in }` + `billAccountId: { $in }`) instead of one
    per item;
  - dedups `source_ref`s repeated _within_ the same payload (first
    wins — the unique index would reject the rest on flush anyway);
  - `em.create` + `persist`s every new row, then issues a **single**
    `em.flush()` for the whole batch;
  - emits per-entity CRUD side effects (`markOrmEntityChange` +
    events) only after the flush commits.
  - Returns `{ created, deduplicated, items: [{ sourceRef, id,
deduplicated }] }` so callers can map results back to inputs.
- **`POST /api/billing/items/bulk`** — REST surface for the command,
  gated by `billing.item.manage`, `openApi` documented.
- **Validators.** `billingItemBulkEntrySchema` (per-item, no scope,
  full `rate_json` discriminated-union validation) and
  `billingItemBulkCreateSchema` (scoped wrapper, `items` 1–500).
- **CPQ connector switched to bulk.** `activated` / `amended` /
  `renewed` subscribers now make one `bulkCreateItems` call instead
  of an N-item `createItem` loop; `amended` folds its proration
  `one_time` line into the same batch.
- **Fix: detail-page headings silently missing.** The invoice,
  account and Bill Run detail pages passed `title` straight to
  `<Page>` on their main render path. `Page` only spreads
  `HTMLAttributes`, so `title` landed as a `<div title>` tooltip
  instead of an `<h1>` — the heading rendered on the loading/error
  branches but vanished once data arrived. All three now render the
  heading through `<PageHeader>`.

Validation: yarn typecheck + test all green; 804 repo tests
(7 new in `__tests__/commands/itemsBulk.test.ts`), 0 regressions.

## 0.12.0 — Phase 4f — scale audit + bulk refactor (unreleased)

Audit of hot paths against the spec's Performance Considerations
(Shape A: many accounts × few items; Shape B: few accounts × millions
of usage records). Two real OOM risks closed; one UI deep-link added
on the way through.

- **Usage runner: load-all-records → SQL aggregate.** Pre-Phase-4f the
  per-account usage path did `em.find(BillingAccountUsage, {…})` with
  no limit, materialising every row in JS memory before summing. For
  a telco account with 1M usage records per cycle this OOMs. New
  implementation does a single `SELECT uom_code, SUM(quantity),
COUNT(*) FROM billing_account_usage WHERE … GROUP BY uom_code` —
  result set is `O(distinct uom_codes)` (typically 1-20) regardless
  of record count. Index `(bill_account_id, uom_code,
rated_in_bill_run_id, period_end)` already exists from Phase 0.
- **Engine rated-marking: id list → predicate update.** The
  follow-up "mark consumed records" step used to take a `consumedUsageIds`
  array and issue `UPDATE … WHERE id IN (millions of UUIDs)`. New
  shape: the runner returns `matchedUoms` (small) and the engine does
  `UPDATE … WHERE uom_code IN (matchedUoms) AND <account scope>
AND rated_in_bill_run_id IS NULL AND period_end <= ?` — no ID list
  ever leaves Postgres. Memory-bounded regardless of how many records
  the predicate touches.
- **GDPR export: time window + hard cap.** The
  `GET /api/billing/export/account/[id]` endpoint used to do
  unbounded `em.find` against usage / outcomes / invoices —
  pathological for telco accounts with millions of usage rows. Now:
  defaults to the last 12 months (regulator lifetime requests
  override via `?since=1970-01-01&until=...`), every collection
  capped by `EXPORT_HARD_LIMIT = 50_000`, response carries the
  `window: { since, until, hardLimit }` block so the operator
  knows what was sliced. Lifetime dumps for outlier accounts need
  a follow-up chunked NDJSON background job — documented in the
  endpoint's OpenAPI description.
- **Account detail UI: "View items" + "Add item" deep-link** buttons
  that pass `?billAccountId=<id>` to the items list and items create
  pages. Items list pre-fills the filter on mount when the param is
  present.

Engine tests updated to mock the new aggregate path
(`em.execute(SELECT … GROUP BY uom_code)` + `em.nativeUpdate` with
the `uomCode: { $in: [...] }` predicate). All 12 billing test suites
still green (214 cases).

Validation: yarn build + generate + typecheck + test all green; 797
repo tests, 0 regressions.

## 0.11.0 — Phase 4e — item create + edit UI (unreleased)

Billing Item management from the admin closes the last UI gap.
Operators can now hand-create one-off charges (e.g. manual
adjustments, custom proration credits) or inspect what the CPQ
connector created — without dropping to `curl`.

- `components/ItemForm.tsx` — shared form (create + edit). Renders
  account picker (create-only), type selector (create-only,
  immutable on edit per `billingItemUpdateSchema`), bill dates,
  description, **type-discriminated rate fields**:
  - `one_time`: single `amount` input (negative allowed for
    refunds / credits).
  - `recurring`: `unit_price` input.
  - `usage` (simple): `unit_price` + required `uom_code`.
  - `usage` (tiered): raw-JSON textarea for the advanced shape.
    Server validators (Phase 0 Zod) reject malformed structures;
    the textarea includes the canonical example as placeholder.
    Plus optional `subscriptionId` / `subscriptionItemId` external
    references. UX matches `AccountForm` (Cmd/Ctrl+Enter submit, Kbd
    footer hint, no raw HTML buttons).
- `/backend/billing/items` — list with filters (type, account,
  subscription, active) + per-row "Open" link. **New item** CTA in
  the page header.
- `/backend/billing/items/create` — pre-loads the account picker,
  supports `?billAccountId=<id>` deep-link for future "Add item from
  account detail" CTAs. POSTs `/api/billing/items`, navigates to
  detail on success.
- `/backend/billing/items/[id]` — detail + edit. Read-only badges
  at the top surface engine-managed state the operator can't change
  (`currencyMismatch`, `billedToDate`, `sourceRef`). Account ID is
  a deep-link back into `/backend/billing/accounts/[id]`. **Soft
  Delete** button with `ConfirmDialog` gate.

Validation: yarn build + generate + typecheck + test all green;
797 repo tests, 0 regressions; all 10 billing backend pages now
auto-discovered (3 accounts + 3 items + 2 runs + 2 invoices).

Deferred to follow-up:

- Locale files (en, pl) — UI ships with inline English fallbacks.
- "Add item" button on the account detail page (uses the deep-link
  parameter the create page already supports).

## 0.10.0 — Phase 4d — account create + edit UI (unreleased)

Account management from the admin — no more REST-only onboarding.

- `components/AccountForm.tsx` — shared form (create + edit modes).
  Renders 9 scalar fields + 5 `invoiceAddress` sub-fields + an
  `isActive` switch (edit-only). On `mode='edit'`, `customerId` and
  `currencyCode` are disabled with explanatory copy — both fields are
  immutable per `billingAccountUpdateSchema`. UX per OM convention:
  `Cmd/Ctrl + Enter` submits, footer hint via `Kbd` / `KbdShortcut`.
- `/backend/billing/accounts/create` — POSTs `/api/billing/accounts`.
  On success, navigates to the new account's detail page.
- `/backend/billing/accounts/[id]` — loads via `GET /api/billing/accounts?id=<id>`
  (saves a dedicated `[id]` route). Form in edit mode for in-place
  updates via PUT. **Soft Delete** button at the top-right with a
  `ConfirmDialog` gate; on success, navigates back to the list.
- List page (`/backend/billing/accounts`) now has a **New account**
  CTA in the page header + an **Open** row link per account row.
- **Bonus fix**: every existing backend page (`runs`, `runs/[id]`,
  `invoices`, `invoices/[id]`) used `<Page title="…">` which silently
  passed `title` as an HTML attribute (a tooltip), so no visible
  title rendered. All migrated to the proper `PageHeader` wrapper.

Validation: yarn build + generate + typecheck + test all green; 797
repo tests, 0 regressions; all 7 backend pages auto-discovered.

Deferred to follow-up:

- Item create / edit pages (items are typically integration-driven —
  the REST API at `/api/billing/items` covers operator-side needs).
- Locale files (en, pl).

## 0.9.0 — Phase 4c v3 — inline line editing (unreleased)

Closes the last operator-UX gap on the draft-review surface — line
edits no longer require `curl`.

- **`components/LineFormDialog.tsx`** — shared add / edit form. Fields:
  description (Textarea), quantity, unit_price_net, and an optional
  `totalNetAmount` override (operator "I know better than
  qty × unit_price" path; pre-shows the computed total as a
  placeholder). UX per OM convention: `Cmd/Ctrl + Enter` submits,
  `Escape` cancels (Radix Dialog handles cancel for free).
  Footer hint row uses `Kbd` / `KbdShortcut` (no raw `<span>`).
- **Per-line row actions** on the detail page (visible only when
  `invoice.status === 'draft'`): Edit (opens the dialog pre-filled
  from the row) and Remove (opens `ConfirmDialog` then calls
  `billing.invoices.remove_draft_line`).
- **"+ Add line" button** next to the Lines header (draft-only).
  Opens the same dialog in `mode='add'`.
- **`ConfirmDialog` replaces `window.confirm`** for both the wipe-
  test-invoices flow and the line-remove flow, satisfying the
  UI AGENTS.md MUST rule.
- All writes go through the existing `billing.invoices.{edit,add,
remove}_draft_line` commands — every line mutation is still
  audited via `DraftInvoiceEdit` with before/after snapshots, and
  invoice totals are recomputed by the engine on each write.

Validation: yarn build + generate + typecheck + test all green;
797 repo tests, 0 regressions; 6 billing API routes + 5 backend
pages + 1 shared component.

Deferred to follow-up:

- Account / item editor pages
- Locale files (en, pl)

## 0.8.0 — Phase 4c v2 — invoice review UI (unreleased)

The "I want to see and post drafts from the UI" workflow. Closes the
biggest remaining operator UX gap — drafts no longer require `curl`
to review or post.

- `GET /api/billing/invoices` — billing-managed invoices list. Filters
  by `metadata->>'bill_run_id'` presence so non-billing invoices
  (sales orders, etc.) never appear on this surface. Supports
  status / billRunId / billAccountId / testRun / search filters.
- `GET /api/billing/invoices/[id]` — invoice detail with all lines.
  Hand-rolled because the filter predicate (`metadata ? 'bill_run_id'`)
  doesn't map onto `makeCrudRoute`'s where shape, and the entity
  itself is owned by `core/sales`.
- `/backend/billing/invoices` — list page. Shows invoice number with
  TEST tag for `metadata.test_run`, status (draft / posted / paid /
  void), bill-period range, gross total, outstanding amount, issue
  date. Filters on status + test-run inclusion.
- `/backend/billing/invoices/[id]` — detail page. Header card with
  status + period + metadata refs, four-tile totals (subtotal /
  grand total / paid / outstanding), lines DataTable with billing-type
  tag per line (`one_time` / `recurring` / `usage`), operator-added
  flag. Two operator actions:
  - **Post invoice** — visible only for `draft` non-test invoices.
    POSTs `billing.invoices.post`. Refresh on success.
  - **Wipe test invoices for this run** — visible only for
    `metadata.test_run=true`. Hard-deletes every test invoice from
    the same `bill_run_id` via `billing.invoices.wipe_test`. `window
.confirm` gate (will move to `ConfirmDialog` in a follow-up to
    match the OM UX convention).

Sidebar entry under the `Billing` group at order 30.

Validation: yarn build + generate + typecheck + test all green; 797
repo tests, 0 regressions. 6 billing API routes total now (post,
add-line, edit-line, remove-line, invoices list, invoices detail);
5 backend pages.

Deferred to follow-up:

- Inline line edit / add / remove dialogs on the detail page (REST
  endpoints already exist from Phase 4b).
- ConfirmDialog instead of `window.confirm` for the wipe action.
- Account / item editor pages.

## 0.7.0 — Phase 4c admin UI v1 (unreleased)

Three operator-facing backend pages — the minimum viable shell so
operators can drive billing from the admin without `curl`:

- `/backend/billing/runs` — Bill Runs list. Status / mode tags
  (running / completed / partial_failure / failed + dry-run / test /
  catch-up flags), as-of date, accounts processed / drafts created /
  failed counts, started + finished timestamps. Filter on status +
  triggered-by. Open into detail.
- `/backend/billing/runs/[id]` — Bill Run detail. Header card with
  status badges, full summary (accounts processed / drafts / skipped
  / warnings / failed / usage records rated), "Retry failed accounts
  (N)" button (POSTs `billing.runs.retry_failed`, enabled only when
  N > 0). Outcomes table below: per-account status / draft invoice
  id / error message / warnings JSON.
- `/backend/billing/accounts` — Billing Accounts list. Read-only for
  v1 (CRUD lives at `/api/billing/accounts` — admin edit UI ships
  in a follow-up). Filters on bill cycle / currency / active; search
  on name. Status badges from the shared OM `Tag` primitive
  (`success` / `default`).

Sidebar nav: each page declares `pageGroup: 'Billing'` /
`pageGroupKey: 'billing.nav.group'` so all three appear under one
collapsible Billing group; detail page sets `navHidden: true`.

All i18n keys default to inline English fallbacks (`t('key',
'English')` shape). Locale files ship in a follow-up — operators
running the dev server see correct copy out of the box.

Validation: yarn build + generate + typecheck + test all green;
797 repo tests, 0 regressions; routes registered in
`.mercato/generated/backend-routes.generated.ts`.

Deferred to a follow-up:

- Account / item / usage / draft-invoice editor pages
- Triggers (manual Bill Run / dry-run preview) as buttons in the
  list page
- Locale files (en/pl)

## 0.6.0 — Phase 4b backend slice (unreleased)

Draft-edit audit pipeline + GDPR portability + test-invoice wipe.
The Admin UI half of Phase 4 (backend pages) is intentionally
deferred to its own dedicated effort — every command shipped here is
fully usable from the REST surface today.

- **Three draft-edit commands**, each writing a `DraftInvoiceEdit`
  audit row with the spec's before/after snapshot contract:
  - `billing.invoices.edit_draft_line` — change `description`,
    `quantity`, `unit_price`, or an explicit `totalNetAmount`
    override. Recomputes invoice totals from the surviving lines.
    Audit row carries both `before_json` and `after_json`.
  - `billing.invoices.add_draft_line` — operator-added line (e.g.
    one-off adjustment). `before_json` is `null` per spec.
  - `billing.invoices.remove_draft_line` — hard delete with the
    pre-removal snapshot preserved in `before_json`. `after_json`
    and `invoice_line_id` are `null`.
- All three refuse non-draft invoices with `HTTP 409 +
billing.invoice.not_draft` and require the
  `billing.invoice.edit_draft` feature.
- **Test-invoice wipe command** `billing.invoices.wipe_test`:
  hard-deletes invoices flagged `metadata.test_run=true`, optionally
  scoped to a single `billRunId`. Test data never pollutes production
  history. Gated by `billing.run.trigger`.
- **GDPR portability endpoint** `GET /api/billing/export/account/[id]`:
  returns a single-account JSON dump covering the account itself,
  every Billing Item, every Usage record, every BillRunOutcome
  referencing the account, every emitted `core/sales` invoice
  (matched via `metadata`), and every `DraftInvoiceEdit` audit row
  for those invoices. Tenant- + organization-scoped via the caller's
  auth — 404 for cross-tenant UUIDs.
- New REST routes:
  - `POST /api/billing/invoices/edit-line`
  - `POST /api/billing/invoices/add-line`
  - `POST /api/billing/invoices/remove-line`
  - `POST /api/billing/test-invoices/wipe`
  - `GET /api/billing/export/account/[id]`
- 15 new unit tests covering the command contract: non-draft
  refusal, audit row before/after population, totals recompute
  (unit_price × quantity + explicit override path), null
  invoice/line resolution, wipe scope safety (with vs without
  `billRunId`).

Deferred to **Phase 4c** (UI dedicated effort):

- Backend pages (DataTable + CrudForm) for accounts / items / usage /
  bill runs / draft invoice review.
- Sidebar navigation + page metadata.

## 0.5.0 — Phase 4a posting + payment subscriber (unreleased)

- **Post invoice command** `billing.invoices.post`:
  - Asserts the invoice is currently `draft` (refuses with HTTP 409 +
    `billing.invoice.not_draft` otherwise).
  - Refuses test-mode invoices (`metadata.test_run=true`) with HTTP
    409 + `billing.invoice.test_run` — operators wipe test drafts
    through a dedicated endpoint (Phase 4b), never by posting them.
  - Resolves the `posted` `DictionaryEntry` once via the shared
    cache, flips `status` + `status_entry_id`.
  - Emits `billing.invoice.posted` once + one
    `billing.invoice.line_posted` per line. Events carry the
    spec-mandated traceability payload (`billRunId`, `billAccountId`,
    `billPeriodStart` / `End`, line metadata).
  - Invoice number is **not** re-assigned at post (Phase 2 deviation:
    `SalesInvoice.invoice_number` is `NOT NULL` upstream → numbers
    are issued at draft-create via `salesDocumentNumberGenerator`).
- **Post API route** `POST /api/billing/invoices/post`. RBAC-gated by
  the new `billing.invoice.post` feature (already declared in
  `acl.ts` since Phase 0). Returns
  `{ invoiceId, invoiceNumber, status: 'posted', lineCount }`.
- **Payment-captured subscriber**
  `subscribers/payment-captured-to-paid.ts`:
  - Listens to `payment_gateways.payment.captured` (the actual
    upstream event — the spec's `payments.payment.completed` doesn't
    exist; this resolves the Phase 0-flagged deviation #2).
  - Matches `payload.paymentId` against `SalesInvoice.id` scoped by
    tenant + organization. Foreign payments (non-billing invoices) →
    silent no-op. Idempotent re-fire on already-paid invoices.
  - Sets `paidTotalAmount = grand_total_gross`, `outstanding = 0`,
    `status = 'paid'`, `status_entry_id = <paid entry>`.
- **Shared invoice-status resolver** in `lib/invoiceStatus.ts` —
  factored out of `invoiceWriter`'s previously-private cache so the
  draft/posted/paid lookups share one chokepoint. Per-tenant +
  per-status cache.
- 6 new unit tests for the resolver (199 total for billing).

Deferred to **Phase 4b**:

- Draft-edit endpoint + `DraftInvoiceEdit` audit row writing.
- GDPR-portability `GET /api/billing/export/account/{id}`.
- Admin UI (backend pages for accounts / items / runs / draft review).

## 0.4.0 — Phase 3 usage rating (unreleased)

- **Usage rater** in `lib/usageRater.ts` — pure functions for all four
  spec-mandated rate shapes:

  - Simple flat (`{ unit_price }`): `quantity × unit_price`.
  - Volume tier (`{ model: 'volume', tiers }`): entire quantity at the
    `unit_price` of the tier its total falls into.
  - Graduated tier (`{ model: 'graduated', tiers }`): per-unit pricing
    by tier, the canonical "metered API" model.
  - Flat tier (`{ model: 'flat', tiers }`): one `flat_amount` for the
    highest tier reached.

  Returns `{ amount, breakdown }` where `breakdown` is the per-tier
  audit trail persisted into `SalesInvoiceLine.metadata
.usage_tier_breakdown`. Half-up rounding to 2dp on the amount;
  unit prices preserve sub-cent precision via the dedicated
  `formatUnitPrice` helper (e.g. `0.001 → "0.0010"` instead of being
  rounded to zero).

- **Usage runner** in `lib/usageRunner.ts` — per-account processor:

  - Selects unrated usage records (`rated_in_bill_run_id IS NULL`,
    `period_end <= bill_period_end`).
  - Groups by `uom_code`, matches against the account's `type=usage`
    Billing Items (exact match — NO conversion per spec).
  - Aggregates quantity per uom, rates, emits ONE invoice line per
    matched item with the breakdown in metadata.
  - Surfaces `unmatched_usage_uoms` for usage records that have no
    matching Billing Item — operator's `success_with_warnings`
    signal to add the missing item then trigger retry-failed.

- **Engine integration** in `lib/billRunEngine.ts`:

  - Per-cycle loop now combines `buildInvoiceLinesFromItems` (one_time
    - recurring) with `processUsageForAccount` (usage) into a single
      `SalesInvoice` write.
  - Real-mode commits mark consumed usage records'
    `rated_in_bill_run_id` via a single `nativeUpdate` (scales to
    accounts with thousands of records per cycle).
  - `AccountWarnings` now carries `unmatched_usage_uoms` alongside
    `currency_mismatch_items`; both raise the outcome status to
    `success_with_warnings`.
  - `BillRun.summary.usage_records_rated` is populated by summing the
    per-account totals — the spec's required summary key, previously
    a hard-coded zero.

- **Per-record `line_description` itemization** (emitting one invoice
  line per Usage record when `line_description` is set) is
  intentionally deferred to Phase 4 (admin UI iteration). Phase 3
  ships one aggregated line per matched usage item — sufficient for
  correct billing; richer invoice presentation lands when there's a
  UI to show it.

- 27 new unit tests (193 total for the package):
  - `usageRater` covers every spec example end-to-end (`25k vs
[10k=0, ∞=0.001]` graduated → 15 EUR, `25k vs [10k=0,
50k=0.001, ∞=0.0005]` volume → 25 EUR, `25k vs
[10k=50, 50k=200, ∞=1000]` flat → 200 EUR) plus boundary
    conditions and the `1.005 → 1.01` half-up edge case.
  - Engine integration: graduated 25k → 15 EUR end-to-end, unmatched
    UoM warning + un-rated guard, simple-flat unit_price emission,
    test-mode does NOT mark records, mixed recurring + usage line
    aggregation (49.99 + 12.00 = 61.99).

## 0.3.0 — Phase 2 Bill Run engine (unreleased)

- **Bill Run engine** in `lib/billRunEngine.ts` — the heart of the
  module. Handles cron-schedulable + manual triggers, dry-run / test /
  real modes, catch-up looping (manual only), per-tenant Postgres
  advisory lock (Phase 1 primitive), per-account independent
  transactions via savepoint, open-draft anti-duplicate check (queries
  `core/sales` invoices by `metadata->>'bill_period_*'`), item-level
  `billed_to_date` advance on real-mode commit, final summary
  aggregation, and four-way outcome reporting (success /
  success_with_warnings / skipped_existing_draft / failed).
- **Calendar-aware bill-period math** in `lib/billPeriod.ts` — clamps
  month-end edge cases (`Jan 31 + 1 month → Feb 29` in 2024,
  `Mar 31 - 1 month → Feb 28` in 2026) so periods match the spec's
  Postgres-interval semantics exactly. Replaces the naive
  `setUTCMonth(±1)` which overflows.
- **Item selector** in `lib/itemSelector.ts` — predicates the spec's
  "Mid-cycle recurring items" + `billed_to_date` guard rules; emits
  diagnostic skip reasons. `usage` items are routed to the (future)
  Phase 3 rater.
- **Invoice writer** in `lib/invoiceWriter.ts` — creates the
  `core/sales` `SalesInvoice` + `SalesInvoiceLine` rows with the
  spec-mandated `metadata` (`bill_run_id`, `bill_account_id`,
  `bill_period_start`, `bill_period_end`, `test_run`); resolves the
  draft `DictionaryEntry` once per scope and caches it. Per-line
  pricing follows the spec's `BillingItem → InvoiceLine` table:
  `one_time → amount × 1`, `recurring → unit_price × 1`. Half-up
  rounding survives JS floating-point edge cases (`1.005 → 1.01`).
- **Trigger / retry commands** — `billing.runs.trigger` and
  `billing.runs.retry_failed`; lock-busy condition is mapped to
  HTTP 409 with discriminator `code: 'billing.run.lock_busy'`.
- **REST surface**:
  - `GET / POST /api/billing/runs` (list + manual trigger)
  - `POST /api/billing/runs/retry-failed` (re-runs failed accounts
    of a parent run; sets `parent_run_id` on the new run)
  - `GET /api/billing/run-outcomes` (paginated outcomes list,
    filterable by `billRunId` / `billAccountId` / `status`)
- 47 new unit tests (166 total for billing):
  - `billPeriod` calendar math: every cell of the spec's reference
    table + leap-year + chained-advance drift cases.
  - `itemSelector` predicates: every inclusion / skip path.
  - `invoiceWriter.buildInvoiceLinesFromItems`: per-type pricing,
    rounding, negative amounts, malformed rate-shape defense.
  - `billRunEngine` orchestration with thin EM mock: happy path,
    zero-accounts, open-draft skip, dry-run, test-mode, currency
    mismatch warnings, empty-items advance, summary aggregation.

**Deviations from spec** (documented in `xd-249-billing-spec.md`
Phase 2 deviations):

1. `SalesInvoice.invoice_number` is NOT NULL upstream — drafts get a
   real number assigned at draft-create time via
   `salesDocumentNumberGenerator.generate({ kind: 'invoice' })`. The
   spec's "sequence number assigned at Post" intent (gap-free, atomic
   SQL upsert) is preserved; only the timing differs.
2. Test-mode invoices use a `TEST-<timestamp>-<uuid>` placeholder
   number so test runs don't burn production numbers and stay
   idempotent.
3. VAT not computed on drafts — `core/sales` tax service runs at
   POST. Draft totals reflect net amounts only; gross == net.

## 0.2.0 — Phase 1 REST API (unreleased)

- REST API surface for the three integrator-facing resources:
  - `GET / POST / PUT / DELETE /api/billing/accounts` (Billing Accounts CRUD)
  - `GET / POST / PUT / DELETE /api/billing/items` (Billing Items CRUD with
    `source_ref` idempotency on POST — duplicate `(tenant, account,
sourceRef)` returns the existing row with `deduplicated: true`)
  - `GET / POST /api/billing/usage` (append-only usage ingest; idempotent
    by `source_ref`; no update / delete by design)
- Lean command pattern (no undo / snapshot yet — Phase 4 adds those):
  - `billing.accounts.create / update / delete`
  - `billing.items.create / update / delete`
  - `billing.usage.create`
- New helpers under `lib/`:
  - `withTenantLock(em, { tenantId, lockName }, fn)` — per-tenant
    Postgres transaction-scoped advisory lock; throws
    `TenantLockBusyError` on busy. Used by the Phase 2 Bill Run engine
    to enforce at-most-one concurrent run per tenant.
  - `findBySourceRef(em, Entity, { tenantId, billAccountId, sourceRef })`
    — the single source-ref pre-check helper shared by items and usage.
- Zod CRUD payload schemas added to `data/validators.ts`:
  - `billingAccount(Create|Update|Delete|ListQuery)Schema`
  - `billingItem(Create|Update|Delete|ListQuery)Schema`
  - `billingUsage(Create|ListQuery)Schema`
- 43 new unit tests (119 total for the package).
- Migration not required — Phase 1 uses the existing Phase 0 schema.

## 0.1.0 — Phase 0 scaffold (unreleased)

- Initial workspace scaffold mirroring `@dainamite/cpq`.
- Six billing-owned entities: `BillingAccount`, `BillingItem`,
  `BillingAccountUsage`, `BillRun`, `BillRunOutcome`, `DraftInvoiceEdit`.
- 12 ACL features (`billing.*`) and three default roles
  (`billing.admin` / `billing.finance_user` / `billing.usage_writer`).
- Tenant setup seeds the global UoM dictionary (16 codes), invoice statuses
  (`draft` / `posted` / `paid` / `void`), per-organization invoice sequence
  configs, and the cron schedule defaults.
- Reaper worker stub for stale `BillRun` rows.
