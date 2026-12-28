# @dainamite/billing

Lightweight recurring-billing engine for Open Mercato applications.

Collects items to charge (`one_time`, `recurring`, `usage`), runs a **Bill
Run** (on demand, or as an opt-in daily schedule) that calculates totals and
writes **draft invoices** into billing's own invoice ledger
(`billing_invoices`), and waits for human approval before posting. It does
**not** replace your accounting system: it prepares billing documents and
hands drafts to a human.

## Status

Published on npm; versions and changes in [`CHANGELOG.md`](CHANGELOG.md),
upgrade steps in [`MIGRATION.md`](MIGRATION.md) (2.0.0 made the bank CSV
import a queued job: read it before upgrading).

See [`specs/implementation/xd-249-billing-spec.md`](../../specs/implementation/xd-249-billing-spec.md)
for the full implementation plan.

## What's inside

- **Billing Items**: the charge backlog (`one_time`, `recurring`, `usage`),
  each scoped to a Billing Account with a bill start/end window.
- **Bill Runs**: on demand or on a schedule, a run rates usage, catches up
  every due bill date and writes one **draft invoice** per account and bill
  date (prepaid accounts get ledger charges and a statement instead). Runs
  are tenant-locked and idempotent, commit in chunks of 500 accounts (the run
  shows its progress while `running`), and bill up to
  `BILLING_RUN_CONCURRENCY` chunks in parallel (default 4, 1 to 8). Stale runs
  are reaped by a worker. The daily scheduled run is opt-in per organization
  (billing settings page); run `yarn mercato billing schedule` once after
  upgrading to register the scheduler entries for existing tenants (new
  tenants and organizations get them automatically).
- **Draft invoice approval**: invoices land in `draft`; a human reviews and
  **posts** them (a guarded ACL action, one by one or all drafts of a run in
  batches). Posting assigns a gap-free number; the PDF is frozen by a queue
  worker. Corrections are credit / debit memos.
- **Usage rating**: metered items are rated at run time from ingested usage
  (`POST /api/billing/usage`, or up to 1,000 records per call on
  `POST /api/billing/usage/bulk`).
- **Payments**: manual payments and bank CSV import (a queued job with
  progress, retry of a failed import, failed files purged after 30 days),
  invoice-number matching, allocation, account credit.
- **Prepaid**: balance ledger, top-ups with receipts, statements, credit
  limit.
- **Line period, status and price phases**: a recurring line can bill on its
  own period (yearly mobile on a monthly account), be paused / suspended / in
  grace for dated periods, and carry price phases (trials, promotions, ramps).
  See [`manuals/billing-line-period-status-phases.md`](../../manuals/billing-line-period-status-phases.md).
- **Admin UI** under `/backend/billing/*`: Accounts, Items, Bill Runs,
  Invoices, Payments, Top-ups, Statements, Transactions (list + detail
  pages), a usage upload page, settings at `/backend/config/billing`.
- **Commands** for every write (accounts, items, runs, invoices, memos,
  payments, usage, top-ups, statements), validated with Zod.
- **AI tools and agent** for the Open Mercato AI assistant (in-app chat and
  MCP): read tools over the billing API; dry / test Bill Runs, manual
  payments, bulk usage, bank CSV import and its retry, line schedules and
  statuses, and posting a real run's drafts, all behind the approval card;
  the `billing.operator_assistant` agent (writes need confirmation). See
  [`manuals/billing-ai-agent.md`](../../manuals/billing-ai-agent.md).

## Installation

`@dainamite/billing` is an Open Mercato module. Install it and register it in
your host app's `src/modules.ts`:

```bash
yarn mercato module add @dainamite/billing   # installs + registers
# …or: yarn add @dainamite/billing  then add { id: 'billing', from: '@dainamite/billing' }
```

```bash
yarn generate
yarn mercato db migrate
```

### Required Open Mercato modules

`metadata.requires`: `auth`, `directory`, `attachments` (frozen invoice PDFs
and the document logo) and `query_index` (bulk usage writes the query index
in one batch; since 2.0.0). Optional, resolved at runtime: `scheduler`
(scheduled Bill Run and maintenance jobs), `payment_gateways` (online
top-ups), `progress` (progress bar of a payment import). Billing does not use
`sales`. Background work runs on queue workers (`yarn mercato queue worker
--all`, or one process per queue as listed in `MIGRATION.md`). Engines:
**Node ≥ 24**. The AI tools and agent import `@open-mercato/ai-assistant`
(peer dependency, enable the `ai_assistant` module).

## CPQ integration

To bill subscriptions sold through CPQ, add
[`@dainamite/cpq-billing-connector`](../cpq-billing-connector): it subscribes
to CPQ subscription lifecycle events and creates/updates Billing Accounts and
Items automatically. Register it **after** both `cpq` and `billing`.

## Header action spots

Every billing record page renders its header buttons through
`DetailHeaderActions`. A module can add a button to the same row, in a chosen
place, by mapping a widget to the page's spot. Higher `priority` renders
further left; a widget without one goes after the page's buttons.

| Page | Spot | Built-in buttons (priority) |
|---|---|---|
| Account | `billing.account.detail:header-actions` | Run billing 500, Add item 400, Add usage 300, Edit 200, Soft delete 100 |
| Invoice | `billing.invoice.detail:header-actions` | Post 500, PDF 400, Send 300, Credit memo 200, Debit memo 150, Delete draft 100 |
| Item | `billing.item.detail:header-actions` | Copy id 500, Change price 400, Edit 300, Delete 100 |
| Payment | `billing.payment.detail:header-actions` | Assign / Allocate 500, Convert to top-up 400, Unassign 300, Ignore / Restore 200 |
| Payment import | `billing.payment_import.detail:header-actions` | none |
| Bill run | `billing.bill_run.detail:header-actions` | Retry failed 500, Post drafts 400, test-run cleanup 100 |
| Statement | `billing.statement.detail:header-actions` | View account 500 |
| Top-up | `billing.topup.detail:header-actions` | View account 500 |
| Transaction | `billing.transaction.detail:header-actions` | View account 500 |

```ts
// widgets/injection-table.ts of your module
'billing.invoice.detail:header-actions': [
  { widgetId: '<your_module>.injection.invoice-export', priority: 350 }, // between PDF and Send
],
```

The widget renders one `Button` (no wrapper, no helper text) and gets
`context = { recordId, record, reload? }` and `data = record`. Source of truth:
`src/modules/billing/lib/detailHeaderActions.ts`.

Each row is also a UMES component handle,
`section:<spot id with ':' turned into '.'>` (for example
`section:billing.invoice.detail.header-actions`, from
`detailHeaderActionsComponentId(spotId)`). A `propsTransform` override in your
module's `widgets/components.ts` can hide or replace a built-in button by its
id with `hideHeaderActions(...ids)` / `replaceHeaderAction(id, render)` from the
same file, or wrap or replace the whole row. Without an override every row
renders as before.

## Host app options

- **Prepaid balance card**: the account's "Prepaid balance" card is the UMES
  component `BILLING_PREPAID_BALANCE_CARD_HANDLE`
  (`section:billing.account.prepaid-balance`, from `lib/componentHandles`).
  Override it with `replacement: () => null` to hide it, or with your own card
  (props `balance`, `credit`, `currencyCode`).
- **Service period end on documents and screens**: billing setting
  `servicePeriodEndDisplay`, `'last_day'` (default) or `'next_day'`. With
  `'next_day'` invoice and statement PDFs print a November period as 01/11 to
  01/12. The back-office screens follow the setting too. Display only: stored periods,
  API values and charges keep the last day.
- **Wallet payment reference**: `externalReference` of
  `POST /api/billing/wallet-payments` is optional. Without it the payment is not
  deduplicated by reference; with it a repeat stays idempotent.
- **Customer tab**: the person and company detail pages get a "Billing" tab
  (`billing.injection.customer-billing-accounts`, feature
  `billing.account.view`) with summary cards and the customer's billing
  accounts, invoices (`billing.invoice.view`) and payments
  (`billing.payment.view`).

## Distribution rules (per SPEC-001)

- **`peerDependencies`, never `dependencies`** for `@open-mercato/*` and
  sibling `@dainamite/*`: one shared instance in `node_modules`.
- **No ORM relations across packages**: cross-module references are FK
  strings (`customer_id`, the connector's subscription ids); CPQ and billing
  talk only through events and the connector.
- **Ships its own migrations** under `src/modules/billing/migrations/`.
- Ships `src/` (types) + `dist/` (runtime JS); no `.d.ts` emitted.
- **Ships its entity-id registry** in `generated/` (see below).

## Entity ids and `generated/`

A host app's `yarn generate` registers billing's entity ids (`billing:billing_account`,
…) from `generated/entities.ids.generated.ts`, which ships with the package. The
query index rejects unregistered ids, and `mercato entities install` treats them
as virtual custom entities, so **run `yarn generate` after every upgrade**.

`generated/` is derived. Never edit it by hand. The build regenerates it from
`src/modules/billing/data/entityIds.ts` (ids) and `data/entities.ts` (columns),
using `scripts/generate-entity-registry.mjs`. Commit the result; a unit test
fails when it drifts. Each id suffix must be the snake_case of its entity class
name (`billing:billing_run` → `BillingRun`), or the build fails.

## License

MIT.
