# XD-249: Billing Module — Implementation Spec

**Status**: Implemented
**Last synced with code**: 2026-12-09, main f2607504 (billing 2.0.0)

> **Erratum (0.21.0):** invoices are no longer written to core `sales`. Billing owns
> its documents (`billing_invoices`), numbering and statuses. See
> [Spec 0 — standalone invoice ledger](../../.ai/specs/2026-11-14-billing-standalone-invoice-ledger.md).
> Sections below that describe `core/sales` invoices, the `sales.invoice_status`
> dictionary or core numbering are historical.

## Summary

Implement `@dainamite/billing` — a **lightweight recurring-billing
engine** for Open Mercato applications. The module collects items to
charge (`one_time`, `recurring`, `usage`), runs a scheduled **Bill
Run** that calculates totals and produces **draft invoices**, and
waits for human approval before posting. On "Post", a sequential
invoice number is assigned.

The package is **standalone-first**: any source (CSV import, CRM,
custom integration) can push Billing Items via REST API. When used
with CPQ, a separate **pre-built `@dainamite/cpq-billing-connector`**
package wires CPQ subscription events to billing API calls.

> **Date**: 2026-05-11
> **Status**: see the status block under the title, the Implementation Status table and the As-built notes at the end.
> **Owner**: Kamil
>
> **Distribution**: Published as `@dainamite/billing` on public
> npm.js. See [SPEC-001](../../.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md).
> **Repo location**: `packages/billing/` workspace in the
> `dainamite-core` monorepo, alongside `packages/cpq/`.
> **Reused from core**: `Invoice` + invoice lines from
> `@open-mercato/core/sales`; UoM dictionary from
> `@open-mercato/core/dictionaries`; tax service from `core/sales`;
> queue worker contract from `@open-mercato/queue`.
> **Companion package**: `@dainamite/cpq-billing-connector` in
> `packages/cpq-billing-connector/` — pre-built CPQ integration,
> shipped alongside billing v1.
> **Out of scope (v1)**: credit notes / storno, dunning, customer
> portal, payment collection, tax calculation, currency conversion,
> UoM conversion, trial periods as a feature, retention / auto-purge.

---

## Design assumptions *(non-negotiable)*

1. **Lightweight — no own product catalog.** A Billing Item carries
   a textual description and optional string FK to a product in
   another module. Billing does not know what a "product" is — only
   what appears on an invoice.
2. **Standalone-first; pre-built CPQ connector.** `@dainamite/billing`
   does not depend on CPQ. The companion package
   `@dainamite/cpq-billing-connector` ships in v1 and provides the
   ready-to-install CPQ integration.
3. **Charges calculate during Bill Run** for time-proportional
   (`recurring`) and metered (`usage`) items. **Pre-calculated**
   items (`one_time`, including proration values) carry their value
   in `rate_json` and Bill Run just copies them onto the draft.
4. **Draft → human verify → post.** Bill Run never auto-posts.
   Invoices land as `draft`; a finance operator manually approves
   ("Post") — sequence number and accounting events fire only then.
5. **Proration is supported but lightweight.** The integrator (CPQ
   connector or custom) computes the prorated value; billing stores it
   as a `one_time` Billing Item with a descriptive line. No
   dedicated proration audit tables.
6. **Lightweight usage handling.** External systems upload
   pre-aggregated usage to `Billing Account Usage`. Bill Run reads
   it and rates it according to the matching `type=usage` Billing
   Item. **UoM matching is exact** — no unit conversion.
7. **Bill Run is schedulable + self-healing.** Cron trigger per
   tenant (daily / weekly / monthly), plus manual trigger via UI or
   API. Each Billing Account is an independent transaction; failure
   on one does not block the others. Operators can **restart** the
   full run or **retry only failed** accounts.
8. **Idempotency-first.** A `source_ref` on Billing Items and Usage
   records prevents duplicate processing on retry. Bill Run skips
   accounts that already have an open draft for the same period.

---

## Data Model

All entities follow standard OM patterns: UUID primary keys,
multi-tenant scoping via `organization_id` + `tenant_id`,
soft-delete via `deleted_at`, JSONB for flexible payloads, no
MikroORM relation decorators across package boundaries.

### Entity 1: BillingAccount

A container per customer (typically one customer = one account).

| Column | Type | Nullable | Description |
|---|---|---|---|
| `id` | uuid | no | PK |
| `tenant_id`, `organization_id` | uuid | no | OM standard scoping |
| `customer_id` | text | no | String FK to `customers` module or external ID |
| `name` | text | no | Display name |
| `currency_code` | text | no | ISO 4217; single-currency per account |
| `bill_cycle` | text | no | `monthly` / `quarterly` / `annually` / `weekly` |
| `bill_cycle_anchor` | text | no | Day 1–28 (monthly/quarterly/annually) or `mon`–`sun` (weekly) |
| `invoice_email` | text | no | Email address invoices are sent to |
| `invoice_language` | text | no | ISO 639-1 code (`en`, `pl`, etc.) — used by mailer/template renderer |
| `tax_id` | text | yes | Tax / VAT identifier (NIP for PL, VATIN for EU). Nullable for individuals without a registered tax ID |
| `invoice_address` | jsonb | no | Multi-line address as structured JSON: `{ line1, line2?, city, postal_code, country }`. JSONB rather than separate columns because address structure differs across countries and we don't query by address fields |
| `next_bill_date` | date | no | Anchor date of the **next** period to bill. See [Bill Period semantics](#bill-period--cycle-semantics) |
| `last_bill_date` | date | yes | Anchor of the most recently billed period (nullable for new accounts). Advanced by Bill Run after each successful run |
| `created_at`, `updated_at`, `deleted_at` | timestamptz | std | OM defaults |

### Entity 2: BillingItem

A single line that will appear on an invoice.

| Column | Type | Nullable | Description |
|---|---|---|---|
| `id` | uuid | no | PK |
| `tenant_id`, `organization_id` | uuid | no | OM standard scoping |
| `bill_account_id` | uuid | no | FK to `BillingAccount` |
| `type` | text | no | `one_time` / `recurring` / `usage` |
| `bill_start_date` | date | no | When the item becomes eligible for billing |
| `bill_end_date` | date | yes | When the item stops (null = open-ended) |
| `description` | text | no | Text shown on the invoice line |
| `rate_json` | jsonb | no | Pricing definition — see [Rate Formats](#rate-formats) |
| `uom_code` | text | yes | Required for `type=usage`; ignored otherwise |
| `subscription_id` | text | yes | String FK to upstream subscription. **NULL is OK** for CSV imports, manual entries, non-subscription contexts |
| `subscription_item_id` | text | yes | String FK to upstream subscription item. NULL conditions same as above |
| `source_ref` | text | yes | Idempotency key, unique per `(tenant_id, bill_account_id, source_ref)`. Duplicate POST returns the existing row (HTTP 200) — never creates a duplicate |
| `currency_mismatch` | bool | no | Default `false`. Set when the integrator POSTed a value in a different currency than the account's `currency_code`. Operator sees warning in the UI on the draft and decides whether to edit or reject the line |
| `billed_to_date` | date | yes | The most recent bill period end date through which this Item has been included on a **posted or draft** invoice (real runs only — test runs do not update this). Nullable = never billed. Used as the anti-double-bill guard: <ul><li>For `one_time`: once set, the Item is never picked up again — guarantees one-shot semantics even after retries or catch-up</li><li>For `recurring`: Bill Run only emits a line when the next cycle's `bill_period_end > billed_to_date`</li><li>For `usage`: not used directly (Usage records have their own `rated_in_bill_run_id` guard); kept null</li></ul> |
| `created_at`, `updated_at`, `deleted_at` | timestamptz | std | OM defaults |

**`type` semantics:**

| Type | Used for | Bill Run behaviour |
|---|---|---|
| `one_time` | Activation fees, manual corrections, proration values (pre-calculated by connector) | Copies `rate_json.amount` onto the draft once **if `billed_to_date IS NULL`** and bill period overlaps `[bill_start_date, bill_end_date]`. On real-run post, sets `billed_to_date = bill_period_end`, guaranteeing single-shot semantics |
| `recurring` | MRC, subscription fees | Pays `rate_json.unit_price` for each **full cycle** the Item covers within the bill period, **only when `bill_period_end > billed_to_date`** (or `billed_to_date IS NULL`). On real-run, sets `billed_to_date = bill_period_end`. See [Mid-cycle items](#mid-cycle-recurring-items) |
| `usage` | Metered consumption | Sums matching Usage records' `quantity` × `rate_json` (simple or tiered). Anti-duplicate via `rated_in_bill_run_id` on Usage records, not `billed_to_date` |

> **CPQ integration note.** If a CPQ subscription item has both a
> one-time charge (e.g. activation) and a recurring charge (e.g. MRC),
> the connector creates **two separate Billing Items** (`type=one_time`
> + `type=recurring`) both pointing at the same
> `subscription_item_id`.

#### Rate Formats

`rate_json` is the **single pricing field**. Validated server-side
via Zod schemas in `data/validators.ts` — invalid shapes are
rejected at API ingress.

**`type=one_time` — pre-calculated value:**
```json
{ "amount": 99.00 }
```
Required key: `amount` (numeric ≥ 0; negative allowed for refunds /
credits). No other keys accepted.

**`type=recurring` — per-cycle unit price:**
```json
{ "unit_price": 49.99 }
```
Required key: `unit_price` (numeric ≥ 0). Multiplied by the number
of full cycles the Item covers in the bill period.

**`type=usage` — simple flat rate:**
```json
{ "unit_price": 0.001 }
```
Charged as `sum_of_usage_quantity × unit_price`.

**`type=usage` — tiered:**
```json
{
  "model": "graduated",
  "tiers": [
    { "up_to": 10000, "unit_price": 0 },
    { "up_to": null,  "unit_price": 0.001 }
  ]
}
```

Tier models:

| Model | Semantics |
|---|---|
| `volume` | Entire quantity priced at the unit_price of the tier its **total** falls into. E.g. 25k requests at `[{up_to:10000,unit_price:0},{up_to:50000,unit_price:0.001}]` → 25000 × 0.001 = 25 EUR |
| `graduated` | Each unit priced at its tier (most common for metered APIs). E.g. 25k → first 10k × 0 + next 15k × 0.001 = 15 EUR |
| `flat` | One flat fee for the **highest tier reached**. Tiers carry `flat_amount` instead of `unit_price`. E.g. tiers `[{up_to:10000,flat_amount:50},{up_to:50000,flat_amount:200}]` and 25k usage → 200 EUR |

Validation rules (Zod, enforced at API):
- `tiers` non-empty array
- Exactly one tier with `up_to: null` (the open-ended top tier)
- `up_to` values strictly increasing across the array
- **All tiers must use the same key consistent with the `model`:**
  - `volume` / `graduated` → every tier carries `unit_price`, none
    carries `flat_amount`
  - `flat` → every tier carries `flat_amount`, none carries
    `unit_price`
  - Mixing keys across tiers in a single rate_json is rejected with
    HTTP 422
- Numeric values must be non-negative (no negative rates; if a
  discount is needed, model it as a negative `one_time` Billing
  Item)

**Rounding policy.** When the engine computes line `amount`s
(recurring × cycles, usage × tier rates), the result is rounded to
**2 decimal places, half-up** (standard commercial rounding;
matches PL VAT practice). Connectors computing proration values
should follow the same convention for consistency on the draft.

### Entity 3: BillingAccountUsage

Bucket for pre-aggregated usage uploaded by external systems.

| Column | Type | Nullable | Description |
|---|---|---|---|
| `id` | uuid | no | PK |
| `tenant_id`, `organization_id`, `bill_account_id` | uuid | no | Standard scoping + FK |
| `uom_code` | text | no | Must exactly match `uom_code` on a matching `type=usage` Billing Item |
| `quantity` | numeric(18,4) | no | Amount consumed |
| `period_start`, `period_end` | timestamptz | no | The window over which this usage was aggregated |
| `line_description` | text | yes | Optional per-record description. When set, Bill Run emits **one invoice line per Usage record** with this description (e.g. "API key X — 753k input tokens, 2026-02-23..25"). When null, Bill Run aggregates all matching Usage records into a **single line** with the Billing Item's `description`. Enables breakdown reporting on the invoice |
| `source_ref` | text | yes | Idempotency key, unique per `(tenant_id, bill_account_id, source_ref)`. Duplicate POST returns existing row |
| `rated_in_bill_run_id` | uuid | yes | Set when this record is consumed; prevents double-rating on retry |
| `created_at`, `updated_at`, `deleted_at` | timestamptz | std | OM defaults |

**Bill Run selection rule:** For an account being billed up to
`bill_period_end`, the run picks all Usage records where:
- `bill_account_id` matches
- `uom_code` matches a corresponding `type=usage` Billing Item
- `period_end <= bill_period_end`
- `rated_in_bill_run_id IS NULL`

**Edge case — usage without a matching Item:** Bill Run records a
warning in the per-account outcome (`unmatched_usage_uoms`); record
is left un-rated (`rated_in_bill_run_id` stays NULL). Operator
adds the missing Billing Item and runs Retry. Account outcome is
`success_with_warnings`, not `failed`.

### Entity 4: BillRun

> **Class name:** `BillingRun` since `@dainamite/billing` 0.20.0, and
> `BillRunOutcome` is now `BillingRunOutcome`. Open Mercato resolves an entity
> id to its table by class name, so the class must match its id
> (`billing:billing_run`). Tables are unchanged. The prose below keeps the
> original names.

A single execution of the engine.

| Column | Type | Nullable | Description |
|---|---|---|---|
| `id` | uuid | no | PK |
| `tenant_id`, `organization_id` | uuid | no | Standard scoping |
| `triggered_by` | text | no | `schedule` / `manual` |
| `parent_run_id` | uuid | yes | Set when this run is a "retry failed" of a previous run |
| `dry_run` | bool | no | Default `false`. When `true`, engine computes everything but does NOT persist drafts, mark Usage as rated, or advance `next_bill_date`. Preview only — no side effects |
| `test_mode` | bool | no | Default `false`. When `true`, engine **persists drafts** (so operator can review the actual output) but flags them as test and does NOT advance `next_bill_date`, does NOT set `billed_to_date` on Items, does NOT mark Usage as rated. See [Test-bill-run mode](#test-bill-run-mode) |
| `catch_up` | bool | no | Default `false`. When `true` (manual triggers only), engine loops missed cycles per account in one run. See [Catch-up](#catch-up--missed-cycles) |
| `scoped_account_ids` | uuid[] | yes | Optional — when set, run processes only these accounts (manual single-account trigger, retry-failed) |
| `as_of_date` | date | no | The "today" the run uses. For schedule trigger = current date; for manual trigger = operator's choice (defaults to today). Used to find accounts where `next_bill_date <= as_of_date` |
| `started_at`, `finished_at` | timestamptz | yes | Lifecycle |
| `status` | text | no | `running` / `completed` / `partial_failure` / `failed` |
| `summary` | jsonb | yes | `{ accounts_processed, drafts_created, drafts_skipped_existing, accounts_failed, accounts_with_warnings, usage_records_rated }` |

**Per-account outcomes** are stored in a separate `BillRunOutcome`
table rather than as a JSONB array inside `BillRun.summary`. The
trade-off:

- **Standalone table (chosen)** — outcomes are queryable in SQL.
  Operator can answer "which accounts failed in the last 30 days
  across all runs?", "what's the failure rate per customer over
  time?", "show me the retry chain for account X" without writing
  JSON path queries. Plus foreign keys to `BillRun` + `BillingAccount`
  give referential integrity.
- **JSONB array in `BillRun.summary`** — fewer tables, but per-account
  queries require `jsonb_array_elements` + filters. Painful for
  retry-failed logic which needs `WHERE status='failed'`, and even
  more painful for operational dashboards.

For a lightweight module we still pay the cost of one extra table
because Bill Run outcomes are exactly the data operators reach for
when something goes wrong.

| Column | Type | Description |
|---|---|---|
| `id` | uuid | PK |
| `bill_run_id` | uuid | FK to `BillRun` |
| `bill_account_id` | uuid | FK to `BillingAccount` |
| `status` | text | `success` / `success_with_warnings` / `skipped_existing_draft` / `failed` |
| `error_message` | text | Populated when `status=failed` |
| `warnings` | jsonb | Populated when `status=success_with_warnings` — e.g. `{ unmatched_usage_uoms: ["api_request"] }` |
| `draft_invoice_id` | uuid | FK to `core/sales` invoice when `status=success` or `success_with_warnings` |

**Concurrency lock.** Implemented as a **Postgres transaction-scoped
advisory lock** keyed by `hash(tenant_id || 'billing-run')` —
acquired with `pg_try_advisory_xact_lock(...)` before the engine
sets `status='running'`. Advisory locks are released automatically
when the holding transaction ends (commit, rollback, or process
crash), so there is no lock-leak path even on kill -9.

If a Bill Run is already running for the tenant, a new trigger
returns HTTP 409 with reference to the running run.

**Crash recovery for the BillRun row.** The advisory lock vanishes
with the crashed process, but the `BillRun` row may be left at
`status='running'` forever ("zombie"). A reaper job
(`workers/reap-stale-bill-runs.ts`, scheduled every 15 min):
- Finds `BillRun` rows with `status='running'` AND `started_at`
  older than 1 hour AND no live advisory lock for that tenant
- Sets `status='failed'`, `finished_at=now()`,
  `error_message='Stale running run reaped after crash; advisory
  lock released'`
- Operator can then restart manually

> **As built (2026-12-08):** the engine commits the `running` row before any
> account and then one chunk of 500 accounts at a time, so a crash leaves the
> row `running` with the chunks it committed; the reaper marks it `failed`.
> See the As-built note "Bill Runs commit in chunks".

**Operations:**
- **Restart** — new `BillRun` covering the same `scoped_account_ids`
  (or all active accounts when scope was empty)
- **Retry failed** — new `BillRun` with `parent_run_id = X` and
  `scoped_account_ids` = failed outcomes from run X
- **Dry-run** — `dry_run=true`; engine runs but persists nothing,
  results visible in summary + outcomes

### Entity 5: DraftInvoiceEdit *(audit table)*

> **Class name:** `BillingDraftInvoiceEdit` since `@dainamite/billing` 0.20.0
> (id `billing:billing_draft_invoice_edit`, table unchanged).

Every operator edit on a draft invoice line is recorded for audit.

| Column | Type | Description |
|---|---|---|
| `id` | uuid | PK |
| `tenant_id`, `organization_id` | uuid | OM standard scoping |
| `invoice_id` | uuid | FK to `core/sales` invoice |
| `invoice_line_id` | uuid | Nullable — null for "add new line" / "remove line" |
| `user_id` | uuid | Operator who made the change |
| `action` | text | `line_added` / `line_removed` / `line_edited` |
| `before_json` | jsonb | Snapshot of the line before edit (null for `line_added`) |
| `after_json` | jsonb | Snapshot after edit (null for `line_removed`) |
| `created_at` | timestamptz | When the edit happened |

Records are append-only — never updated or deleted. Soft-delete on
the invoice does NOT delete the audit records (kept for compliance).

### Entity 6: Invoice *(reused from `@open-mercato/core/sales`)*

Billing does not invent its own invoice entity. It creates an
`Invoice` (status `draft`) in `core/sales` and links Billing Items
to invoice lines.

> **Phase 0 validation step.** Before Phase 1 starts, we verify
> that `core/sales` Invoice + InvoiceLine entities expose every
> field billing relies on:
> - `status` enum supporting `draft` / `posted` / `paid` / `void`
> - per-line `description`, `unit_price`, `quantity`, `amount`,
>   `vat_rate`
> - `metadata` JSONB on both invoice and line for billing's
>   back-references (`bill_period_*`, `bill_run_id`,
>   `billing_item_id`, `billing_type`, `test_run`,
>   `usage_tier_breakdown`)
> - Sequence number generator service that billing can call at post
>
> If any field is missing, billing extends via `metadata` JSONB
> (preferred) or proposes an upstream PR to `core/sales`. The
> trade-off is documented in the Phase 0 deliverable so the
> implementer doesn't get stuck silently.

**Status flow:**
- `draft` — created by Bill Run; mutable by operator (audited via
  `DraftInvoiceEdit`)
- `posted` — created by operator clicking "Post"; sequence number
  assigned, status frozen, event `billing.invoice.posted` fires
- `paid` — billing subscribes to the `payments.payment.completed`
  event from `@open-mercato/core/payment_gateways`; the event
  payload carries `invoice_id` (the `core/sales` invoice UUID).
  Billing's subscriber matches it to the invoice and forwards
  `core/sales` API to set the invoice status to `paid`. (Concrete
  payload schema confirmed against the
  `core/payment_gateways/events.ts` source during Phase 4
  implementation.)
- `void` — manual correction through `core/sales` (outside billing's
  scope for v1)

**On `draft`, operator CAN:** add lines, remove lines, edit line
description / quantity / unit_price / amount (each change recorded
in `DraftInvoiceEdit`).
**On `draft`, operator CANNOT:** change sequence number (assigned at
post), change tax rate (tax service owns), change currency (frozen
at account create time).

After post, the invoice is **frozen** — corrections go through
`core/sales` manual edit flow.

### BillingItem → InvoiceLine mapping

How a Billing Item materializes onto a `core/sales` invoice line at
Bill Run time:

| Billing Item field | InvoiceLine field | Notes |
|---|---|---|
| `description` | `description` | Direct copy |
| `type` | `metadata.billing_type` | Stored for traceability (filterable in UI) |
| `id` | `metadata.billing_item_id` | Back-reference for audit / retry / portal |

Per-type calculation:

| Type | InvoiceLine.unit_price | InvoiceLine.quantity | InvoiceLine.amount |
|---|---|---|---|
| `one_time` | `rate_json.amount` | `1` | `rate_json.amount` |
| `recurring` | `rate_json.unit_price` | `1` (bill period is exactly one cycle by definition; catch-up produces one draft per missed cycle, never combined) | `unit_price` |
| `usage` (simple) | `rate_json.unit_price` | sum of consumed `quantity` from Usage records (zero-usage → no line emitted) | `unit_price × quantity` |
| `usage` (tiered) | NULL (mixed rates) | sum of consumed `quantity` (zero-usage → no line emitted) | Computed via tier model; stored as line `amount`; per-tier breakdown stored in `metadata.usage_tier_breakdown` |

`vat_rate` is set by `core/sales` tax service per line, using the
account's `invoice_data.tax_id` / country + line type. Billing
passes the line through; it does not compute VAT.

---

## Bill Period & Cycle Semantics

### Bill period for a given Bill Run

For each account being billed, the **bill period** is computed
using **calendar units** (Postgres `interval`) — not raw day counts —
because months and quarters have variable length:

- `bill_period_end` = `next_bill_date - INTERVAL '1 day'` (inclusive
  of the whole previous cycle)
- `bill_period_start` = `next_bill_date - cycle_interval` where
  `cycle_interval` is:
  - `monthly` → `INTERVAL '1 month'`
  - `quarterly` → `INTERVAL '3 months'`
  - `annually` → `INTERVAL '1 year'`
  - `weekly` → `INTERVAL '7 days'`

Examples:

| `bill_cycle` | `next_bill_date` | `bill_period_start` | `bill_period_end` |
|---|---|---|---|
| `monthly` (anchor 1) | 2026-06-01 | 2026-05-01 | 2026-05-31 |
| `monthly` (anchor 1) | 2026-03-01 | 2026-02-01 | 2026-02-28 |
| `monthly` (anchor 1) | 2024-03-01 | 2024-02-01 | 2024-02-29 (leap year) |
| `quarterly` (anchor 1) | 2026-07-01 | 2026-04-01 | 2026-06-30 |
| `weekly` (anchor `mon`) | 2026-05-04 (Mon) | 2026-04-27 (Mon) | 2026-05-03 (Sun) |

After a successful run, `next_bill_date` advances by adding the
`cycle_interval` (calendar-aware) to the previous `next_bill_date`.

### Catch-up — missed cycles

If an account's `next_bill_date` is more than one cycle behind
`as_of_date` (e.g. paused account reactivated; bug; first-time
import), the engine has two modes:

**Default — one cycle per Bill Run.** Scheduled runs (`triggered_by='schedule'`)
always process **exactly one cycle** per account per run, advancing
`next_bill_date` by one cycle. Three missed monthly cycles produce
3 separate drafts over 3 consecutive daily runs. Operator gets one
draft per period — clean per-period reconciliation.

> **As built (Spec A, D11):** there is no one-cycle mode. Every run,
> scheduled included, bills every due bill date up to its as-of date, one
> draft per bill date, capped by `CATCH_UP_HARD_CAP`. See the As-built notes.

**Catch-up mode (manual only).** A manual trigger may set
`catch_up=true` on the `BillRun`. The engine then loops over each
account until `next_bill_date > as_of_date`, producing one draft
per missed cycle in a single run. Useful for a "let me catch up
that paused customer in one go" operator action. Always one draft
per period (never combined into one mega-invoice).

**Why two anti-duplicate guards (account-level + item-level).** The
account-level guard (`next_bill_date` advance + open-draft check)
prevents re-billing the **same period as a whole**. The item-level
guard (`billed_to_date` on `BillingItem`) prevents re-billing a
**specific item** even if it would otherwise qualify for the period.
These cover different failure modes:

- Account-level alone is not enough — if an item was added with
  `bill_start_date` mid-cycle and the connector retroactively
  changes its `bill_start_date` to an earlier date, the item could
  end up double-billed without item-level tracking.
- Item-level alone is not enough — an account being paused mid-cycle
  and resumed needs the period boundary tracking to know whether to
  catch-up or skip ahead.

Both run together: real runs advance both `next_bill_date` (account)
and `billed_to_date` (per item that contributed a line).

| Mode | Trigger | Cycles per run per account |
|---|---|---|
| Default | `triggered_by='schedule'` | exactly 1 |
| Catch-up | `triggered_by='manual'` AND `catch_up=true` | as many as missed |

### Run modes — dry-run vs test-bill-run vs real run

Three modes serve three different needs. Both `dry_run` and
`test_mode` are write-safe in different ways:

| Mode | Persists drafts? | Marks items as billed? | Advances `next_bill_date`? | Repeatable? | Use case |
|---|---|---|---|---|---|
| **Real run** (default) | ✅ | ✅ (via `billed_to_date` / Usage `rated_in_bill_run_id`) | ✅ | ❌ (subsequent runs skip already-billed) | Production |
| **Dry-run** (`dry_run=true`) | ❌ (computes in memory only) | ❌ | ❌ | ✅ | Quick preview, sanity check |
| **Test-bill-run** (`test_mode=true`) | ✅ flagged as test (invoice `metadata.test_run=true`) | ❌ | ❌ | ✅ | Acceptance testing, staging validation, side-by-side comparison |

**Test-bill-run** is for when an operator wants to **actually see the
draft invoice that would be produced** (with all line items, totals,
formatting) without the production side effects:

- Drafts get `metadata.test_run=true` on the `core/sales` invoice +
  reference to the originating `BillRun.id`
- Items that participate in a test run keep their `billed_to_date`
  unchanged → a follow-up test run produces the **same draft** (idempotent
  on test side, not on production state)
- Usage records are NOT marked `rated_in_bill_run_id` → same usage
  data flows into the next run, whether test or real
- `BillingAccount.next_bill_date` is NOT advanced

**Wipe-out for test drafts.** Operator can clean test invoices via a
dedicated endpoint `DELETE /api/billing/test-invoices?bill_run_id=X`
which removes the invoice + its lines from `core/sales` filtered by
the `metadata.test_run=true` flag. (Hard delete, not soft — test
data should not pollute production history.)

This is **not the same as dry-run**: dry-run gives you a JSON
summary; test-bill-run gives you the actual draft invoice the
operator would post in production, with the option to wipe it after.

### Mid-cycle recurring items

`recurring` Billing Items contribute one **full cycle** to a bill
period only when:
- `bill_start_date <= bill_period_start`
- AND (`bill_end_date IS NULL` OR `bill_end_date >= bill_period_end`)

If neither condition holds (the Item starts or ends mid-cycle), the
engine **skips it for that cycle**. The integrator (connector or
custom) is responsible for posting a `one_time` Billing Item with a
pre-calculated proration value covering the partial period.

Examples:
- New `recurring` Item with `bill_start_date: 2026-05-15`, billing
  May 2026 → **skipped** (not full cycle). June 2026 → **counted as
  full cycle** (bill_start_date ≤ June 1).
- Cancelled `recurring` Item with `bill_end_date: 2026-05-15`,
  billing May 2026 → **skipped** (not full cycle).
- Standard ongoing item — `bill_start_date: 2026-01-01,
  bill_end_date: null`, billing May 2026 → **counted as full
  cycle**.

The integrator's responsibility:
- On mid-cycle **add** (e.g. CPQ amend): create the `recurring`
  Item with `bill_start_date` = effective date, **plus** a
  `one_time` Item with `rate_json: {"amount": prorated_value}` and
  descriptive line ("Proration: <product> from <date> to <date>").
- On mid-cycle **remove** (e.g. CPQ cancel): set `bill_end_date` on
  the `recurring` Item, **plus** post a `one_time` credit Item with
  negative `amount` if a refund is owed (CPQ amend / connector owns
  this math).

### Open-draft check (anti-duplicate)

Before processing an account in a Bill Run, the engine checks for
an existing `core/sales` invoice in status `draft` for that account
covering the same bill period (matched via `metadata.bill_period_start`
+ `metadata.bill_period_end` on the invoice).

If one exists:
- The account's outcome is `skipped_existing_draft`
- `next_bill_date` is **not** advanced
- Operator must close (post or void) the existing draft, then
  re-run

This prevents retry / accidental re-trigger from producing duplicate
drafts.

---

## Configurable Elements

### Unit of Measure (UoM)

Configurable dictionary with global default codes plus tenant-
specific custom values. Managed via
`@open-mercato/core/dictionaries`.

**Global default codes** (seeded by `setup.ts` on module
installation):
- time: `hour`, `day`, `week`, `month`
- volume: `gb`, `tb`, `mb`
- requests / tokens: `request`, `api_request`, `token`,
  `input_token`, `output_token`
- seats: `seat`, `user`, `device`, `active_user`

Tenants can add custom codes. Exact match at Bill Run time — no
conversion.

### Invoice Sequence Number

**Per-organization** configurable invoice numbering, atomic at post.
Each `organization_id` within a tenant has its own sequence — so a
tenant with multiple branches (each registered as a separate
organization in OM) gets independent gap-free numbering per branch,
which is required when branches file VAT separately or operate
under different tax IDs.

A tenant with one organization gets one sequence (the common case);
a tenant with N organizations gets N sequences.

Each sequence has:
- `pattern` — e.g. `FV/{YEAR}/{MONTH}/{NNNN}` or `INV-{YYYY}-{0000000}`.
  Optional `{ORG}` placeholder lets the org code appear in the
  number (e.g. `FV/PL01/2026/0001`)
- `reset_cycle` — `yearly` / `monthly` / `never`
- `current_value` — integer, atomically incremented via SQL upsert

SQL upsert on `(tenant_id, organization_id)` guarantees uniqueness
and gaplessness under concurrent post (mandated by the Polish VAT
Act and EU Directive 2006/112/EC).

Default pattern seeded by `setup.ts` per organization at creation
time: `INV-{YYYY}-{0000001}`, `reset_cycle: yearly`.

### Bill Run Schedule (cron)

Per-tenant cron schedule for the auto-triggered Bill Run, stored in
`@open-mercato/core/configs` under namespace `billing`:

| Config key | Default | Description |
|---|---|---|
| `billing.cron_schedule` | `0 2 * * *` (daily at 02:00) | Standard 5-field cron expression. Examples: `0 2 * * *` (daily), `0 2 * * 1` (weekly Mondays), `0 2 1 * *` (monthly day 1) |
| `billing.cron_enabled` | `true` | Master switch; tenants can disable auto-runs entirely |

Manual triggers via API / UI work regardless of `cron_enabled`.

> **As built (decided 2026-12-01 by Kamil, delegated):** no cron expression and
> no `configs` keys. `billing_settings` has `scheduled_run_enabled` (default
> **false**, opt-in, so no tenant starts billing after an upgrade) and
> `scheduled_run_time` (`HH:MM`, UTC, default `02:00`); the schedule is daily.
> It is registered per organization in the optional `scheduler` module. See
> the As-built notes.

### Setup / Tenant Initialization

`packages/billing/src/modules/billing/setup.ts` registers per-tenant
defaults at module installation:
- Seeds UoM dictionary with the 16 global codes above
- Seeds default Invoice Sequence Number config
- Seeds default `billing.cron_schedule` (as built: no `configs` keys; `setup.ts` seeds
  `billing_settings` and registers the scheduler rows, see the As-built notes)
- Registers ACL features (see [ACL](#acl-features))
- Grants `admin` role all `billing.*` features
- Registers default `billing.admin`, `billing.finance_user`,
  `billing.usage_writer` roles

Tenants installed before this module skip nothing — the setup is
idempotent.

---

## Bill Run Flow

1. **Setup.** Operator (or connector) creates a Billing Account with
   cycle, anchor, currency, and invoice data.
2. **Items flow in.** Integrator POSTs Billing Items with optional
   `source_ref` for idempotency.
3. **Usage push (optional).** External system POSTs pre-aggregated
   usage with `source_ref`.
4. **Bill Run.** Cron fires at the configured schedule (or operator
   triggers manually).
   1. **Acquire per-tenant Postgres advisory lock.** If a run is
      already holding the lock, return HTTP 409 referencing the
      live `BillRun.id`.
   2. Create the `BillRun` row immediately (even if step 3 finds
      zero accounts — empty run still produces a `completed` row
      with `summary={accounts_processed: 0, ...}` for audit /
      observability).
   3. Select target accounts: `next_bill_date <= as_of_date` (no
      explicit `status` filter — soft-deleted accounts are already
      excluded by `deleted_at IS NULL`). Apply `scoped_account_ids`
      filter if set.
   4. For each account (independent transaction):
      a. Check for an existing open `draft` invoice covering this
         bill period — if found, record outcome
         `skipped_existing_draft`, **do not** advance
         `next_bill_date`, move on
      b. Collect relevant Billing Items per
         [mid-cycle rules](#mid-cycle-recurring-items)
      c. Collect relevant Usage records (`rated_in_bill_run_id IS NULL`,
         `period_end <= bill_period_end`)
      d. Compute totals per
         [InvoiceLine mapping](#billingitem--invoiceline-mapping)
      e. Create a `draft` Invoice in `core/sales` with
         `metadata.bill_period_start`, `bill_period_end`,
         `bill_run_id`
      f. Mark Usage records `rated_in_bill_run_id = this_run_id`
      g. Advance `last_bill_date = bill_period_end`,
         `next_bill_date` = next anchor (if `catch_up=true`, loop
         this step until `next_bill_date > as_of_date`)
      h. Record outcome: `success` / `success_with_warnings` /
         `failed` (with details)
   5. Release the lock; set final `status`:
      - `completed` — all outcomes `success` or
        `success_with_warnings`
      - `partial_failure` — some outcomes `failed`
      - `failed` — engine itself crashed (rare)

   > **As built (2026-12-08, perf/billing-100k):** the lock transaction holds
   > only the lock and the precheck. The run row is committed as `running`
   > (step 2) before the accounts, and the accounts (step 4) are processed
   > in chunks of 500, one committed transaction per chunk (each account
   > still in its own savepoint); since 2026-12-09 up to
   > `BILLING_RUN_CONCURRENCY` chunks (default 4) run at once. An engine
   > error ends the run `failed` with `summary.error` and keeps the chunks
   > already committed. See the As-built note "Bill Runs commit in chunks".
5. **Operator review.** Operator opens the draft list. Each draft
   shows lines, totals, customer, and any warnings flagged by the
   run (`currency_mismatch=true` on Items, `unmatched_usage_uoms`,
   etc.). Edits are recorded in `DraftInvoiceEdit`.
6. **Post.** "Post invoice" → sequence number assigned, status →
   `posted`, events fire:
   - `billing.invoice.posted` (to accounting / mailer)
   - `billing.invoice.line_posted` per line (to analytics)

   > **As built (2026-12-09, PR #172, billing 2.0.0):** besides the single
   > post, the run page's "Post drafts" (`POST /api/billing/runs/{id}/post-drafts`,
   > AI tool `billing.post_bill_run_drafts`) posts a real run's drafts in
   > batches of at most 100, each in one transaction with one number claim
   > (`lib/bulkPostDrafts.ts`), taking the drafts by bill date, then id, so
   > one account's numbers follow its bill dates. Same events per invoice.
   > The PDF is frozen by a queue worker after the post. See the As-built
   > note "Other changes from the performance spec".
7. **Retry on failure.** Operator clicks "Retry failed" → new run
   with `parent_run_id` set to the failed run's id and
   `scoped_account_ids` = failed accounts.
8. **Dry-run.** For sanity checks before a real run, operator
   triggers with `dry_run=true` — engine computes everything but
   persists nothing.

---

## Performance Considerations

Two workload shapes drive the engine's design:

**Shape A — many accounts, few items each** (typical B2B SaaS):
500,000 Billing Accounts × ~5 items each. Bill Run picks all
accounts where `next_bill_date <= today` (potentially hundreds of
thousands per day on busy month boundaries).

- **Required indexes:** `(tenant_id, next_bill_date)` partial index
  WHERE `deleted_at IS NULL` on `BillingAccount`;
  `(bill_account_id, type, status_eq_active)` on `BillingItem`
- **Strategy:** parallel per-account worker pool. Each account's
  per-account transaction is short (~5 items → ~5 invoice line
  inserts → 1 invoice draft) and independent — workers chew through
  the queue without lock contention.
- **Throughput target:** ~500 accounts/sec on a single beefy
  Postgres + 8-worker pool ≈ 17 min for 500k accounts.

**Shape B — few accounts, huge item count** (telco, infra):
20 Billing Accounts × 500,000 items each. One account's bill run
is now the heavy step (500k recurring items to evaluate per cycle,
millions of Usage records to aggregate).

- **Required indexes:** `(bill_account_id, type)` on `BillingItem`
  for the per-account filter;
  `(bill_account_id, uom_code, rated_in_bill_run_id, period_end)`
  on `BillingAccountUsage`
- **Strategy:** within a single account's transaction, batch SQL
  operations — single `INSERT ... SELECT FROM billing_items WHERE
  ... AND billed_to_date IS DISTINCT FROM bill_period_end` for
  recurring (no per-item loop in app code), single aggregate query
  for usage. Tiered rating computed in CTE or application-side from
  a single fetch.
- **Throughput target:** ~30 sec per account for 500k items;
  20 accounts × 30s ≈ 10 min total.

Both shapes must work; Phase 2 includes integration tests with
seeded data matching each shape, asserting end-to-end Bill Run
duration within target. If we hit limits, the per-account
transaction is split into batches (one invoice draft per batch of
N items) — but that's a documented escape hatch, not Phase 2
scope.

> **As built (2026-12-09, perf/billing-100k):** no per-account worker pool.
> One process bills accounts in chunks of 500, each committed on its own,
> with each chunk's accounts, items, phases, status periods and existing
> invoices read in one query each. Up to `BILLING_RUN_CONCURRENCY` chunks
> (default 4, 1 to 8) run at once, each on its own connection (performance
> spec Phase 12). Measured on a 100k-account tenant (`scripts/perf/billing/`)
> with chunks one at a time: 1,902 due accounts in 18.5 s, 36,560 due
> accounts in 382 s (about 10 ms per account); after later round-trip cuts
> and with 4 chunks at a time: 5.2 s and 61.8 s. See the As-built notes "Bill
> Runs commit in chunks" and "Bill Run reads per chunk, not per account".

---

## CPQ Integration

Shipped as a **separate pre-built package**
`@dainamite/cpq-billing-connector`, released alongside billing v1.
Source lives in `packages/cpq-billing-connector/` in this monorepo,
alongside `packages/billing/` and `packages/cpq/`.

The connector installs as a sibling module in the consumer app:

```typescript
// src/modules.ts
import billingModule from '@dainamite/billing'
import cpqModule from '@dainamite/cpq'
import cpqBillingConnector from '@dainamite/cpq-billing-connector'

export const modules = [billingModule, cpqModule, cpqBillingConnector]
```

The connector subscribes to CPQ lifecycle events and translates them
to billing API calls:

| CPQ event | Connector action |
|---|---|
| `cpq.subscription.activated` | Create Billing Account if missing; create Billing Items per charge (one-time + recurring split) |
| `cpq.subscription.amended` | Create new Billing Items for added subscription items; compute proration value for the partial cycle and post as `one_time` Billing Item; set `bill_end_date` on removed items |
| `cpq.subscription.renewed` | Extend `bill_end_date` on existing Billing Items; create new Items for any added subscription items |
| `cpq.subscription.cancelled` | Set `bill_end_date` on all Billing Items for this subscription; post final-period proration credit if applicable |
| `cpq.subscription.merged` | Move Billing Items from source subscriptions to the merged subscription (update `subscription_id`) |
| `cpq.subscription.superseded` | Set `bill_end_date` on all Billing Items for the superseded subscription |

### CPQ-side payload contracts

The connector expects each CPQ event to carry these fields:

**`cpq.subscription.activated`** *(NEW event — upstream PR in Phase 5)*
```typescript
{
  subscriptionId: string
  customerId: string
  currencyCode: string
  items: Array<{
    subscriptionItemId: string
    productName: string
    quantity: number
    charges: Array<{
      type: 'one_time' | 'recurring'
      amount?: number      // pre-calculated, for one_time
      unitPrice?: number   // for recurring
      description: string
    }>
  }>
}
```

**`cpq.subscription.amended`** *(existing event — payload extension)*
```typescript
{
  subscriptionId: string
  effectiveDate: string  // YYYY-MM-DD
  addedItems: Array<{ /* same shape as items.charges above */ }>
  removedSubscriptionItemIds: string[]
  proration: {
    daysInPeriod: number
    daysRemaining: number
    cycleStart: string
    cycleEnd: string
  }
}
```

Equivalent payloads exist for `renewed`, `cancelled`, `merged`,
`superseded`. Phase 5 upstream PR to CPQ formalizes these payloads.

### Reference subscriber implementation

Ships in the connector package under
`packages/cpq-billing-connector/src/modules/cpq_billing_connector/subscribers/`:

```typescript
// cpq-subscription-activated.ts
import type { EventSubscriberMetadata } from '@open-mercato/events'

export const metadata: EventSubscriberMetadata = {
  event: 'cpq.subscription.activated',
  queue: 'persistent',
}

export default async function handler(opts) {
  const billingApi = opts.container.resolve('billingApiClient')
  const account = await billingApi.accounts.getOrCreate({
    customerId: opts.payload.customerId,
    currencyCode: opts.payload.currencyCode,
    billCycle: 'monthly',
    billCycleAnchor: 1,
    sourceRef: `cpq-customer-${opts.payload.customerId}`,
  })

  for (const item of opts.payload.items) {
    for (const charge of item.charges) {
      await billingApi.items.create({
        billAccountId: account.id,
        type: charge.type,
        description: `${item.productName} — ${charge.description}`,
        rateJson: charge.type === 'one_time'
          ? { amount: charge.amount }
          : { unit_price: charge.unitPrice },
        subscriptionId: opts.payload.subscriptionId,
        subscriptionItemId: item.subscriptionItemId,
        sourceRef: `cpq-${opts.payload.subscriptionId}-${item.subscriptionItemId}-${charge.type}`,
        billStartDate: new Date().toISOString().slice(0, 10),
      })
    }
  }
}
```

For `amended` events the connector computes proration
(`unitPrice × quantity × daysRemaining / daysInPeriod`) and posts
it as a `one_time` Billing Item with
`rate_json: {"amount": <prorataValue>}`.

---

## Personas and ACL

| Persona | Activity |
|---|---|
| **Billing admin** | Verifies and posts drafts, retries failed runs, edits Billing Items / draft lines, triggers manual / test / catch-up runs |
| **Finance user** | Read-only access to invoices, Bill Run history, Billing Accounts. Can run **dry-run previews** (no side effects). Does not post, edit, or trigger real runs |
| **Integrator** | Writes / consumes connector code; receives scoped API key for `billing.item.manage` |
| **External usage system** | Autonomous POST to Usage endpoint via narrowly-scoped API key (`billing.usage.ingest` only) |

### ACL features

Defined in `acl.ts`:

| Feature | Grants |
|---|---|
| `billing.account.manage` | CRUD Billing Accounts |
| `billing.account.view` | Read-only |
| `billing.item.manage` | CRUD Billing Items |
| `billing.item.view` | Read-only |
| `billing.usage.ingest` | POST to Usage endpoint |
| `billing.usage.view` | Read access to Usage records |
| `billing.run.trigger` | Manual Bill Run / retry (creates real drafts) |
| `billing.run.dry_run` | Manual dry-run (no side effects). Strictly weaker than `trigger` — auditors get this to "see what would happen" without write access |
| `billing.run.view` | Read Bill Run history + outcomes |
| `billing.invoice.post` | "Post" a draft invoice |
| `billing.invoice.edit_draft` | Edit lines on a draft (audited via `DraftInvoiceEdit`) |
| `billing.invoice.view` | Read-only |

### Default role mappings (in `setup.ts`)

| Role | Features |
|---|---|
| `admin` | All `billing.*` |
| `billing.admin` | `account.manage`, `account.view`, `item.manage`, `item.view`, `usage.view`, `run.trigger`, `run.dry_run`, `run.view`, `invoice.post`, `invoice.edit_draft`, `invoice.view` — the day-to-day persona ("Billing admin") |
| `billing.finance_user` | All `.view` features + `run.dry_run` (preview without write) — no posting, no editing, no real trigger. The read-only persona ("Finance user") |
| `billing.usage_writer` | `usage.ingest` only — for external system API keys |

---

## End-to-end Stories

### Story 1 — new subscription with an activation fee

Integrator calls billing API: creates a Billing Account
(`currency_code: EUR`, `bill_cycle: monthly`, `bill_cycle_anchor: 1`)
plus two Billing Items:
- `recurring` MRC 49.99 EUR/mo (`rate_json: {"unit_price": 49.99}`,
  `bill_start_date: 2026-05-01`)
- `one_time` activation fee (`rate_json: {"amount": 99.00}`,
  `bill_start_date: 2026-05-01`)

On 1 June at 02:00 the cron-triggered Bill Run picks the account
(`next_bill_date=2026-06-01` ≤ as_of_date `2026-06-01`).
`bill_period = 2026-05-01..2026-05-31`. No existing draft. The
`recurring` Item is a full cycle (`bill_start_date ≤ period_start
AND bill_end_date IS NULL`) → 49.99. The `one_time` Item overlaps
the period → copies 99.00. Draft invoice: 148.99 EUR.

Operator opens draft, reviews, clicks "Post" — invoice gets number
`FV/2026/06/0123`, status `posted`, event
`billing.invoice.posted` fires.

### Story 2 — customer adds a product mid-cycle

On 15 May the customer buys an additional package (29 EUR/mo). The
connector POSTs:
1. New `recurring` Billing Item with `rate_json: {"unit_price": 29}`
   and `bill_start_date: 2026-05-15`
2. `one_time` Billing Item with `rate_json: {"amount": 15.90}`,
   `bill_start_date: 2026-05-15`, description "Proration: Package X
   from 2026-05-15 to 2026-05-31" — connector computed the prorated
   value (29 × 17/31)

On 1 June Bill Run for May:
- Old MRC 49.99 — full cycle → 49.99
- New `recurring` package — **skipped** (bill_start_date 2026-05-15
  is after period_start 2026-05-01)
- Proration `one_time` 15.90 — overlaps period → copied

Draft total: 49.99 + 15.90 = **65.89 EUR**.

On 1 July Bill Run for June: new package is now a full cycle
(bill_start_date 2026-05-15 ≤ period_start 2026-06-01) → 29 EUR
contribution.

### Story 3 — usage-based billing

Customer's plan: 49 EUR flat plus 0.001 EUR per API request beyond
10k (graduated tier). Two Billing Items:
- `recurring` 49 EUR (`rate_json: {"unit_price": 49}`)
- `usage` with `uom_code: api_request` and `rate_json: {"model":
  "graduated", "tiers": [{"up_to": 10000, "unit_price": 0},
  {"up_to": null, "unit_price": 0.001}]}`

Throughout May the external system POSTs daily Usage records (each
with `source_ref: metrics-2026-05-DD`). On 1 June Bill Run sums
matching records (`period_end <= 2026-05-31`,
`rated_in_bill_run_id IS NULL`): 53k requests. Graduated rating:
first 10k × 0 + remaining 43k × 0.001 = 43 EUR. Draft total: 49 +
43 = **92 EUR**. Run marks the consumed Usage records'
`rated_in_bill_run_id`. Operator posts.

---

## Compliance Notes

- **Atomic, gap-free invoice numbering** — Polish VAT Act and EU
  Directive 2006/112/EC requirement. Implemented via SQL upsert,
  never in-memory counter.
- **VAT** — `core/sales` tax service owns the rate calculation;
  billing passes line metadata through (account tax_id, line
  description, billing_type).
- **Audit trail** — every Bill Run logs per-account outcomes; every
  invoice post emits a persisted event; every draft edit is recorded
  in `DraftInvoiceEdit` (`who` / `when` / `what`).
- **Data residency** — billing stores everything in the customer's
  database. No external data dependencies (UoM, tax rates, sequence
  numbers all local).
- **GDPR portability** — `GET /api/billing/export/account/{id}`
  returns a full JSON dump of the account, its Items, Usage records,
  and associated invoices.
- **Idempotency-first** — `source_ref` on Billing Items and Usage
  records prevents double-charging on retry; duplicate POST returns
  the existing row.

**KSeF (PL e-invoicing mandate, 2027)** and **SAF-T / JPK_VAT** are
handled by `core/sales` (when OM adds the integration) or by a
separate `@dainamite/billing-ksef` package. Billing does not block
either.

---

## Delivery Plan

| Phase | Deliverable | Effort | Milestone |
|---|---|---|---|
| 0 | `packages/billing/` workspace scaffold; entity schema (6 billing-owned tables: BillingAccount, BillingItem, BillingAccountUsage, BillRun, BillRunOutcome, DraftInvoiceEdit — plus reused Invoice from `core/sales`); ACL features in `acl.ts` (12 features); `setup.ts` seeding UoM + sequence number + cron config + default roles; migrations; reaper worker stub | 1 week | Module registered, schema migrates, defaults seeded |
| 1 | REST API: BillingAccount + BillingItem CRUD + Usage ingest + idempotency via `source_ref`; Zod validators in `data/validators.ts` (including tier shape rules); per-tenant lock primitive | 2 weeks | curl walkthrough: register, push charges; duplicate POST safe |
| 2 | Bill Run engine: cron schedulable, processes `recurring` + `one_time`, creates `core/sales` draft invoices with proper line mapping, open-draft anti-duplicate, mid-cycle skip rules, catch-up loop, dry-run mode | 2-3 weeks | **First automatic drafts. "Shippable preview".** |
| 3 | Usage rating: tiered (volume/graduated/flat) and simple, exact UoM matching, `rated_in_bill_run_id` marking, `success_with_warnings` for unmatched UoMs | 1-2 weeks | Customer pushes usage → engine rates it |
| 4 | Admin UI: draft review + post + edit (audited via `DraftInvoiceEdit`), Bill Run history + outcomes + retry, manual triggers, dry-run preview, Account/Item CRUD UI, GDPR portability endpoint; `payments.payment.completed` subscriber from `core/payment_gateways` wires posted invoice → `paid` status | 2-3 weeks | **`@dainamite/billing` v1 release.** |
| 5 | `packages/cpq-billing-connector/` workspace: subscribers for the 6 CPQ events, upstream PR to CPQ adding `cpq.subscription.activated` event and formalizing payloads | 1-2 weeks | **`@dainamite/cpq-billing-connector` v1 release.** |

**Total:** 9-13 weeks solo. First "it works" moment after ~5-6
weeks (end of Phase 2).

**Post-v1 (separate packages):**
- `@dainamite/billing-dunning` — overdue tracking, reminders
- `@dainamite/billing-credit-notes` — corrections / storno flow
- `@dainamite/billing-portal` — customer self-service

---

## Risk Assessment

- **Technical risk: LOW.** All patterns (Bill Run as queue worker,
  atomic sequence via SQL upsert, draft invoice in sales,
  idempotency via `source_ref`) are standard in Open Mercato. No
  novel infrastructure.
- **Product risk: MEDIUM.** Draft → human verify is a deliberate
  choice — customers used to Stripe (full-auto) may ask "why the
  clicks?". Answer: compliance / finance teams value
  human-in-the-loop; B2C customers for whom this is overhead are
  outside our target market anyway.
- **Market risk: LOW-MEDIUM.** Polish / EU B2B with subscriptions +
  on-prem requirement is a clear niche; not competing with Stripe on
  their home turf.

---

## References

- [SPEC-001 — Module Distribution Architecture](../../.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md)
- [packages/cpq/MIGRATION.md](../../packages/cpq/MIGRATION.md) — first `@dainamite/*` package precedent
- [node_modules/@open-mercato/core/src/modules/sales/AGENTS.md](../../node_modules/@open-mercato/core/src/modules/sales/AGENTS.md) — invoice + sequence number patterns
- [node_modules/@open-mercato/core/AGENTS.md](../../node_modules/@open-mercato/core/AGENTS.md) — command pattern, `withAtomicFlush`, ACL
- [node_modules/@open-mercato/queue/AGENTS.md](../../node_modules/@open-mercato/queue/AGENTS.md) — worker contract, idempotency, for the Bill Run scheduler

---

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|-------|--------|-------------|------|-------|
| Phase 0: Scaffold | Done | PR #47 (`498dee7`) | 2026-05-19 | Workspace, 6 entities, 12 ACL features, setup.ts, reaper worker stub, initial migration, 76 unit tests passing |
| Phase 1: REST API | Done | PR #47 (`498dee7`) | 2026-05-19 | 3 CRUD routes via `makeCrudRoute`, lean command pattern (no undo yet), `source_ref` idempotency on items + usage, per-tenant advisory-lock primitive ready for Phase 2, 119 unit tests passing |
| Phase 2: Bill Run engine | Done (scheduled runs added 2026-12-01, see the next row) | PR #47 (`498dee7`) | 2026-05-19 | Bill Run orchestrator (lock + savepoints + dry/test/real + catch-up + open-draft check + item-level guard); calendar-aware period math (month-end clamp); item selector; invoice writer (creates `core/sales` drafts with full metadata); trigger + retry-failed commands; 3 new API routes; 166 unit tests passing |
| Phase 2 follow-up: scheduled Bill Run + scheduled maintenance workers | Done | feat/billing-scheduled-runs (`da127fb`, `97815fd`, follow-up) | 2026-12-01 | Decided 2026-12-01 by Kamil (delegated). Opt-in daily real run per organization (`billing_settings.scheduled_run_enabled` / `scheduled_run_time`, `Migration20261201000000_billing_scheduled_runs`), `triggeredBy: 'schedule'` through `runBillRun` and the tenant advisory lock, once per day checked under the lock; busy lock: re-queue every 15 min for 4 h, then notification `billing.scheduled_run.skipped`. Reaper (every 15 min, lock-checked) and prepaid reconciliation (daily) as one scheduler row per tenant. Rows from `setup.ts`, the settings command and `mercato billing schedule [--run]`. A third tenant row, `purge-import-files` (daily 04:00 UTC), came with PR #172 on 2026-12-09 (see the next-to-last row) |
| Phase 3: Usage rating | Done | PR #47 (`498dee7`) | 2026-05-19 | All four rate shapes (simple flat + volume / graduated / flat tier); usage runner aggregates records per `uom_code`, rates, emits one line per matched item; `rated_in_bill_run_id` marking via bulk update; `unmatched_usage_uoms` warning; per-tier breakdown in invoice-line metadata; 193 unit tests passing. Per-record `line_description` itemization deferred to Phase 4. |
| Phase 4a: Posting + payment subscriber | Done | PR #47 (`498dee7`) | 2026-05-19 | `billing.invoices.post` command + `POST /api/billing/invoices/post`; refuses non-draft + test-mode; fires `billing.invoice.posted` + per-line events. Payment-captured subscriber wires `paymentId == invoiceId` matches to `posted→paid`. Shared invoice-status resolver. 199 unit tests passing. Resolves Phase 0 deviation #2. |
| Phase 4b: Draft edit + GDPR (backend) | Done | PR #47 (`498dee7`) | 2026-05-19 | `billing.invoices.{edit,add,remove}_draft_line` commands writing `DraftInvoiceEdit` audit rows (`before_json` / `after_json` per spec entity contract); recompute invoice totals on edit; non-draft refusal. `billing.invoices.wipe_test` for test-mode invoice cleanup. `GET /api/billing/export/account/[id]` GDPR portability dump. 214 unit tests. Backend pages (UI) deferred to Phase 4c. |
| Phase 4c: Admin UI v1 | Done | PR #47 (`498dee7`) | 2026-05-19 | Three backend pages: `/backend/billing/runs` (list with status/mode tags + filters), `/backend/billing/runs/[id]` (detail with summary + outcomes table + Retry-failed button wired to `billing.runs.retry_failed`), `/backend/billing/accounts` (read-only list with search + filters). Sidebar group `Billing`. Draft-invoice review + inline line editing landed in 4c v2/v3; account/item editor pages in 4d/4e; locale files in 4h. |
| Phase 4d: Account CRUD UI | Done | PR #47 (`498dee7`) | 2026-05-19 | `components/AccountForm.tsx` shared create/edit form (9 scalars + 5 `invoice_address` sub-fields + `is_active`; `customer_id` / `currency_code` immutable on edit). New pages `/backend/billing/accounts/{create,[id]}`; in-place PUT edit + soft-delete `ConfirmDialog`; **New account** CTA + per-row Open link on the list. Migrated the runs/invoices pages off the silent `<Page title>` tooltip bug to `PageHeader`. 797 repo tests, 0 regressions. |
| Phase 4e: Item CRUD UI | Done | PR #47 (`498dee7`) | 2026-05-19 | `components/ItemForm.tsx` shared form with type-discriminated rate fields (`one_time` amount / `recurring` unit price / `usage` simple unit price + `uom_code` / `usage` tiered raw-JSON); type immutable on edit. New pages `/backend/billing/items/{create,[id]}`; create page honours `?billAccountId=` deep-link; detail surfaces read-only engine-managed badges (currency mismatch, billed-to-date, source ref). 797 repo tests, 0 regressions. |
| Phase 4f: Scale audit + bulk refactor | Done | PR #47 (`498dee7`) | 2026-05-19 | Closes two OOM risks on the usage hot path (spec "Shape B": few accounts × millions of usage rows): usage runner load-all → `SUM/COUNT … GROUP BY uom_code`; engine rated-marking id-list → `uom_code $in` predicate `UPDATE`. GDPR export gains a 12-month default window (`?since`/`?until` override) + 50k hard cap with a `window` block. Account detail → items deep-link. 797 repo tests, 0 regressions. |
| Phase 5: `@dainamite/cpq-billing-connector` | Done | PR #47 (`498dee7`) | 2026-05-19 | New `packages/cpq-billing-connector/` workspace. 6 subscribers (`activated` / `amended` / `renewed` / `cancelled` / `merged` / `superseded`). `chargeMapper` (CPQ charge → billing item payload, one_time + recurring split, deterministic `source_ref`), `prorationHelper` (linear-days, half-up 2dp), `billingApiClient` (commandBus-backed wrapper). 23 unit tests. CPQ-side event wiring completed in Phase 5b. |
| Phase 4g: Bulk item create | Done | PR #47 (`498dee7`) | 2026-05-20 | `billing.items.bulk_create` command + `POST /api/billing/items/bulk`; collapses the connector's per-item `createItem` loop into one batched write: single account `$in` validation, single idempotency query over all `source_ref`s, in-batch duplicate dedup, single `em.flush()`, per-entity side effects after commit. `activated` / `amended` / `renewed` subscribers switched to `bulkCreateItems`. 804 unit tests passing. |
| Phase 4h: Live-UI hardening | Done | PR #47 (`498dee7`) | 2026-05-20 | First admin-UI run against a live DB surfaced ~9 latent bugs in typecheck-only code paths: snake_case list payloads vs camelCase pages, `[id]` delivered as a page prop (not `useParams`), DELETE `{body,query}` envelope unwrap, unimplemented `?id=` list filter, bulk-create ids captured before `em.flush()` assigns them, `cloneAtMidnight` assuming `Date` (MikroORM returns `date` columns as strings), raw `?` JSONB operator colliding with `em.execute`'s placeholder (→ `jsonb_exists`). Detail pages moved to `FormHeader` detail mode; the four list toolbars unified CPQ-style (search box on all). Plus en/pl i18n (263 keys), Playwright integration tests TC-BILL-001..003, demo seed script + Polish UI testing manual. 804 unit tests passing, 0 regressions. |
| Phase 5b: CPQ→billing event wiring | Done | PR #47 (`498dee7`) | 2026-05-21 | Reconciled the CPQ ↔ connector event contract; until now CPQ never emitted `cpq.subscription.activated` and the 5 ARC events carried a payload too lean for the connector subscribers (which silently early-returned). `cpqOrderService` now emits all 6 events with the full payload each subscriber needs: `effectiveDate`, `addedItems` / `removedSubscriptionItemIds` (derived from the change-log `lineChanges` summary), top-level `newTermStart`/`newTermEnd`, corrected `mergedSubscriptionId` / `sourceSubscriptionIds` field names. Proration ownership moved to the connector; new `billPeriod.cycleContaining` helper; the `amended` subscriber derives the bill cycle from the account (CPQ does not own billing-cycle semantics). All 6 CPQ→billing flows functional end-to-end. 812 unit tests passing. |
| Performance at 100k accounts ([perf spec](../../.ai/specs/2026-12-08-billing-performance-100k.md)) | Done (unit tests, load test) | PR #172 (merge `a7b254aa`); released in `@dainamite/billing` 2.0.0 (PR #158, `f2607504`) | 2026-12-08, 2026-12-09 | Chunked Bill Run commits with chunk preload, up to `BILLING_RUN_CONCURRENCY` chunks in parallel, queued payment import (202) with retry and a 30-day file purge (third tenant schedule row), `POST /api/billing/usage/bulk` with batched indexing, PDF freeze worker, bulk post of a run's drafts ordered by bill date, uncapped reconcile, `Migration20261208000000_billing_performance`, AI tools `billing.bulk_create_usage`, `billing.import_payments`, `billing.get_payment_import`, `billing.retry_payment_import`, `billing.post_bill_run_drafts`. Breaking: the 202 import contract and `runBillRun` outcome refs (`packages/billing/MIGRATION.md`). See As-built notes |

### Phase 2 — Detailed Progress

- [x] `lib/billPeriod.ts` — calendar-aware cycle arithmetic.
      `deriveBillPeriod(nextBillDate, cycle) → { periodStart, periodEnd }`,
      `advanceNextBillDate(...)`, `isCycleDue(...)`. Hand-rolled
      month-end clamp (JS `setUTCMonth` overflows, doesn't clamp), so
      `Jan 31 + 1 month → Feb 29` (leap) and `Mar 31 - 1 month → Feb 28`
      match Postgres `+ interval '1 month'` semantics.
- [x] `lib/itemSelector.ts` — predicates the spec's
      "Mid-cycle recurring items" rule and the per-item `billed_to_date`
      guard. Skip reasons are surfaced for diagnostics. `usage` items
      route to the Phase 3 rater (not yet implemented; selector returns
      `reason: 'usage-handled-by-rater'`).
- [x] `lib/invoiceWriter.ts` — direct create of `core/sales`
      `SalesInvoice` + `SalesInvoiceLine` rows with the spec's
      `metadata` shape. Resolves the draft `DictionaryEntry` once per
      `(tenantId, organizationId)` and caches it. Builds invoice lines
      from items per the spec's per-type pricing rules. Test mode uses
      a `TEST-<uuid>` placeholder number so production sequences don't
      advance.
- [x] `lib/billRunEngine.ts` — full orchestrator:
      - Wraps in `withTenantLock(...)` (Phase 1 primitive) for at-most-
        one-run-per-tenant concurrency.
      - Creates `BillRun` row with `status='running'`.
      - Selects accounts where `next_bill_date <= as_of_date`,
        scoped by `scopedAccountIds` when set.
      - Each account runs inside an `em.transactional(...)` (PG
        SAVEPOINT) so per-account failure rolls back only that
        account's work.
      - Modes: `real` (persist + advance), `test` (persist as test,
        no advance), `dry` (compute only).
      - Catch-up loop on manual + `catch_up=true` (max 60 cycles
        safety cap).
      - Open-draft anti-duplicate via direct SQL on
        `sales_invoices.metadata->>'bill_account_id' / 'bill_period_*'`.
      - Item-level `billed_to_date` set on real-mode success.
      - Account `next_bill_date` + `last_bill_date` advance on
        real-mode success.
      - Aggregates outcomes into `BillRun.summary` with the spec's
        `{ accounts_processed, drafts_created, drafts_skipped_existing,
        accounts_failed, accounts_with_warnings, usage_records_rated }`
        shape.
      - Returns `partial_failure` when any outcome is `failed`, else
        `completed`.
- [x] Trigger + retry commands (`commands/runs.ts`):
      - `billing.runs.trigger` — manual trigger; `triggeredBy='manual'`
        injected by route layer (not client-controllable).
      - `billing.runs.retry_failed` — re-runs failed accounts of a
        parent run, inheriting `asOfDate` / `catch_up` and setting
        `parent_run_id`. Throws 409 if there are no failed outcomes.
      - Both map `TenantLockBusyError` to HTTP 409 with
        `code: 'billing.run.lock_busy'`.
- [x] REST routes:
      - `GET / POST /api/billing/runs` (list + manual trigger)
      - `POST /api/billing/runs/retry-failed`
      - `GET /api/billing/run-outcomes`
- [x] Unit tests: `billPeriod.test.ts` (16 cases — spec reference
      table + leap-year + chained drift), `itemSelector.test.ts` (15
      cases — every inclusion / skip path), `invoiceWriter.test.ts`
      (8 cases — per-type pricing, rounding edge cases, usage
      exclusion), `billRunEngine.test.ts` (8 cases — happy path,
      zero-accounts, open-draft skip, dry-run, test-mode, currency
      mismatch warnings, empty-items advance, multi-account summary).
- [x] Full validation gate green: `yarn workspace @dainamite/billing
      build`, `yarn generate` (routes auto-discovered in
      `api-routes.generated.ts`), `yarn typecheck`, `yarn test` (35
      suites, 726 total tests, 0 regressions).

### Phase 2 — Deviations from spec

1. **`SalesInvoice.invoice_number` is `NOT NULL` upstream** (vs the
   spec's "sequence number assigned at Post"). Real-mode drafts get a
   real number via `salesDocumentNumberGenerator.generate({ kind:
   'invoice' })` at draft-create time. Gap-free atomic SQL upsert
   semantics are preserved; only the timing differs from the spec
   wording. Phase 4 (post + status transition) does NOT re-assign the
   number — "Post" just transitions status `draft → posted`.

2. **Test-mode invoice numbers use a `TEST-<uuid>` placeholder** rather
   than the real sequence. Test runs stay idempotent and don't burn
   production numbers. The wipe-out endpoint
   (`DELETE /api/billing/test-invoices?bill_run_id=X` — Phase 4) can
   filter both by `metadata.test_run=true` and by the prefix.

3. **VAT not computed on drafts.** Per the spec, `core/sales` tax
   service owns `tax_rate` / `tax_amount`. The engine ships zeroes in
   those columns; gross == net for the draft. Phase 4 post operation
   will run the tax service.

### Phase 1 — Detailed Progress

- [x] `data/validators.ts` extended with CRUD payload schemas (account /
      item / usage create / update / list, all scoped via `scopedSchema`)
- [x] `lib/tenantLock.ts` — `withTenantLock(...)` + `TenantLockBusyError`
      + `buildLockKey(...)` helper exposed for tests. The Phase 2 Bill Run
      engine consumes this directly.
- [x] `lib/idempotency.ts` — shared `findBySourceRef(...)` helper
      (single chokepoint for the source-ref pre-check)
- [x] `commands/` directory with three files
      (`accounts.ts` / `items.ts` / `usage.ts`) plus `index.ts` barrel
      that side-effect-registers every command into the global
      `commandBus`. Imported from `index.ts` so the registrations run at
      module load.
- [x] `api/openapi.ts` — billing CRUD OpenAPI factory
- [x] `api/accounts/route.ts` — `/api/billing/accounts` GET/POST/PUT/DELETE
- [x] `api/items/route.ts` — `/api/billing/items` GET/POST/PUT/DELETE;
      POST returns `{ id, deduplicated }` with HTTP 200 always (idempotent
      semantics per spec — duplicate POST returns the existing row, never
      creates a duplicate)
- [x] `api/usage/route.ts` — `/api/billing/usage` GET/POST (append-only,
      idempotent on POST)
- [x] CLI patch extended again — `@open-mercato/cli`'s
      `parseExportedClassNamesFromFile` still doesn't recognize the
      compiled `let X = class {}` shape, so `E.billing.*` stays empty.
      Worked around with a local `data/entityIds.ts` const (single
      source of truth until upstream lands the fix). Captured at
      `.yarn/patches/@open-mercato-cli-npm-0.6.0-ef9f262596.patch`
      (removed in `8834b8b9` with the Open Mercato 0.6.7 upgrade, which
      made it obsolete): that patch already covers the resolver (Phase 0); the
      compiled-class detection is a deeper change deferred to the
      framework team.
- [x] Unit tests: `lib/tenantLock.test.ts` (6 cases), `lib/idempotency.test.ts`
      (4 cases), extended `validators.test.ts` with 33 new CRUD-schema
      cases — 43 new tests, 119 total for the package
- [x] Full validation gate green: `yarn workspace @dainamite/billing
      build`, `yarn generate`, `yarn typecheck`, `yarn test` (31 suites,
      679 total tests, 0 regressions)

### Phase 0 — Detailed Progress

- [x] `packages/billing/` workspace scaffold (`package.json` with peer-only deps, tsconfig pair, `build.mjs` / `watch.mjs` mirroring cpq)
- [x] Module skeleton at `packages/billing/src/modules/billing/` (`index.ts`, `acl.ts`, `events.ts`, `translations.ts`, `di.ts`, `ce.ts`)
- [x] 6 billing-owned entities in `data/entities.ts` with the spec's required indexes (`(tenant_id, next_bill_date)` partial, `(bill_account_id, type, is_active)` partial, `(bill_account_id, uom_code, rated_in_bill_run_id, period_end)` for the Bill Run hot path)
- [x] Zod validators in `data/validators.ts` covering all three `rate_json` shapes (one_time / recurring / usage simple) plus the discriminated tiered union (volume / graduated / flat) with progression + key-shape rules
- [x] 12 ACL features in `acl.ts`; default role mappings in `setup.ts` for `admin` (wildcard) + `billing_admin` / `billing_finance_user` / `billing_usage_writer`
- [x] `setup.ts` seeds: UoM dictionary (16 codes), `sales.invoice_status` dictionary (4 statuses, see deviation note), billing cron configs (`billing.cron_schedule`, `billing.cron_enabled`; historical, replaced on 2026-12-01 by `billing_settings.scheduled_run_*` and scheduler rows), billing invoice-number defaults (`billing.invoice_number.format`, `.reset_cycle`)
- [x] Reaper worker stub at `workers/reap-stale-bill-runs.ts` (full advisory-lock check lands with the engine in Phase 2)
- [x] Module registered in [`src/modules.ts`](../../src/modules.ts) as `{ id: 'billing', from: '@dainamite/billing' }`; `billing:watch` script added to root [`package.json`](../../package.json)
- [x] Initial migration `Migration20260519000000_billing.ts` — see "Hand-written migration" deviation below
- [x] Unit tests under `__tests__/`: rate_json shapes (44 cases), setup contract (15 cases), package isolation guard (6 cases including the no-`@ManyToOne`-across-packages rule)
- [x] `yarn install`, `yarn workspace @dainamite/billing build`, `yarn generate`, `yarn typecheck`, `yarn test` — all green

### Phase 0 — Deviations from spec (discovered during cross-check vs code)

These should be picked up by the implementer of the relevant phase.

1. **Invoice-line price split (Phase 2 impact).** The spec describes
   `InvoiceLine.unit_price` as a single column. In real code,
   `@open-mercato/core/sales` splits it into `unitPriceNet` +
   `unitPriceGross`, with line totals as `totalNetAmount` /
   `totalGrossAmount`. The Bill Run engine in Phase 2 must write both
   when creating draft invoice lines and source the rounded amount from
   `totalNetAmount`. Reflect this in `BillingItem → InvoiceLine` mapping
   when the engine is implemented.

2. **Payment-completed event (Phase 4 impact).** The spec's `paid`-status
   wiring assumes a `payments.payment.completed` event. The actual events
   exported by `@open-mercato/core/payment_gateways/events.ts` are
   `.authorized`, `.captured`, `.failed`, `.refunded`, `.cancelled` —
   no `.completed`. Phase 4 should either subscribe to `.captured` (and
   verify its payload carries `invoice_id`) or land an upstream PR that
   adds `payment.completed`. Either path is acceptable; pick whichever
   matches the gateway provider's actual capture semantics.

3. **Invoice-status dictionary seeding (handled in Phase 0).** The spec
   assumes the `core/sales` `Invoice` entity has the four statuses
   (`draft` / `posted` / `paid` / `void`) pre-seeded. Cross-check showed
   `core/sales` ships dictionaries for `order_status`,
   `order_line_status`, `shipment_status`, `payment_status`,
   `deal_loss_reasons`, `adjustment_kind` — but **not**
   `invoice_status`. Phase 0 seeds it under key `sales.invoice_status`
   in `setup.ts`. If `core/sales` later seeds the same key, the helper
   becomes a no-op (idempotent).

4. **Hand-written initial migration (Phase 0).** `yarn mercato db
   generate` does not currently discover entities for `@dainamite/*`
   workspaces in standalone-app mode — the resolver hard-codes
   `@open-mercato/*` scope and looks for `data/entities.ts` against the
   `dist` symlink which only contains `entities.js`. Phase 0 extends the
   existing `@open-mercato/cli` yarn patch
   (`.yarn/patches/@open-mercato-cli-npm-0.6.0-ef9f262596.patch`, removed
   in `8834b8b9` with the Open Mercato 0.6.7 upgrade)
   to teach the resolver about `@dainamite/*` (regex
   `/^(?:@open-mercato|@dainamite)\/(.+)$/`). The candidates-list /
   `.js`-source quirk still requires a deeper fix; until that lands
   upstream, billing migrations are hand-written following
   [`Migration20260519000000_billing.ts`](../../packages/billing/src/modules/billing/migrations/Migration20260519000000_billing.ts).
   No snapshot file is shipped — when CLI support lands, the first
   generate run produces a clean snapshot from the entity state and
   future runs use it normally.

   > **Update (Open Mercato 0.6.7, 2026-08-25).** The yarn patch referenced
   > above has been **removed** — both halves are obsolete. `@open-mercato/cli`
   > 0.6.7 replaced the hard-coded `GENERATED_MODULE_SPECIFIER_PREFIXES`
   > allow-list with `sanitizeGeneratedModuleSpecifier()`, which accepts any
   > valid npm scope, so `@dainamite/*` needs no special case. The
   > `resolver.ts` half only ever applied on the monorepo branch
   > (`isMonorepo === true`, i.e. `node_modules/@open-mercato/core` is a
   > symlink), which is never the case in this standalone app. `yarn generate`
   > resolves all three `@dainamite/*` packages unpatched. The links above are
   > kept for historical context and no longer resolve.

---

## As-built notes

Verified against feat/billing-scheduled-runs on 2026-12-01 (scheduling: `da127fb`, `97815fd` and the follow-up), plus fix/billing-schedule-followups on 2026-12-02 (directory subscribers, scheduler list index, `billing.run.completed`), plus perf/billing-100k on 2026-12-09 (chunked Bill Runs, chunk preload, bulk usage, PDF freeze worker, reconcile scan, queued payment import), plus main `f2607504` on 2026-12-09 (PR #172 merged, `@dainamite/billing` 2.0.0: bulk post, parallel chunks, import retry and file purge). Code: `packages/billing/src/modules/billing/`, `packages/cpq-billing-connector/src/modules/cpq_billing_connector/`. Much of this spec was replaced by the 2026-11 billing specs listed in [`.ai/specs/2026-11-14-billing-improvements-requirements.md`](../../.ai/specs/2026-11-14-billing-improvements-requirements.md); this list says where.

- **Invoices are billing-owned.** Entity 6 ("Invoice reused from `core/sales`"), the `sales.invoice_status` dictionary, `salesDocumentNumberGenerator` and Phase 2 deviations 1 and 3 are historical. Billing writes `billing_invoices` / `billing_invoice_lines`, numbers documents at post from `billing_document_sequences` with masks on `billing_settings`, and computes VAT per line (Spec 0 `Migration20261115000000_billing_invoice_ledger`, Spec B). `index.ts` requires `auth`, `directory`, `attachments`; `__tests__/package-isolation.test.ts` bans `sales`, `configs`, `dictionaries`, `payment_gateways` imports.
- **Invoice Sequence Number** per organization with `pattern` / `reset_cycle` became `BillingDocumentSequence` plus number masks per document type on `billing_settings` (Spec 0).
- **No UoM dictionary.** `setup.ts` seeds only `billing_settings` and role features; UoM codes are free text matched exactly (Spec 0, E-D4).
- **`catch_up` flag removed.** Every run bills every due cycle up to `asOfDate`, capped by `CATCH_UP_HARD_CAP` (Spec A). Recurring charges have `charge_timing` and `prorate`, and the cycle is unit x `bill_cycle_interval` re-pinned to `bill_cycle_day` ([`2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md)).
- **Proration is billing's job.** Phase 5 / 5b put proration in the connector (`prorationHelper`, `billPeriod.cycleContaining`). Spec A moved it into the Bill Run engine (`lib/servicePeriods.ts`); the connector posts no proration lines (`subscribers/cpq-subscription-amended.ts`). `cycleContaining` still exists in `lib/billPeriod.ts` but no connector code calls it. The CPQ Integration table's "post proration as `one_time`" and "final-period proration credit" rows are done by the engine (credit lines when an item ends inside a billed period).
- **Roles** are `billing_admin`, `billing_finance_user`, `billing_usage_writer` (underscore), not `billing.admin` etc. `billing_admin` gets every feature in `acl.ts`. The ACL grew from 12 to 29 features (`billing.run.delete`, invoice `send` / `correct`, payments, prepaid, settings, and since 2026-12-10 `billing.funding.view` / `billing.funding.manage` from the [prepaid funding lifecycle](../../.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md)).
- **Payment subscriber** listens to `payment_gateways.payment.captured` (`subscribers/payment-captured-to-paid.ts`), which resolves Phase 0 deviation 2. Post-v1 "billing-credit-notes" shipped inside billing as credit / debit memos ([Spec D](../../.ai/specs/2026-11-14-billing-credit-debit-memos.md)), not as a separate package.
- **Scheduled Bill Run: decided 2026-12-01 by Kamil (delegated), built.** Per organization and **opt-in**: `billing_settings.scheduled_run_enabled` (default false) and `scheduled_run_time` (`HH:MM`, UTC, default `02:00`), edited on `/backend/config/billing` and through `PUT /api/billing/settings`. Daily only, no cron expression and no `billing.cron_*` config keys. The scheduler row (`lib/billingSchedules.ts`, queue `billing-scheduled-bill-run`, one per organization, stable id sha256 of the organization id) exists only once the organization turned the schedule on; its enabled flag always follows the setting. It is created or updated by `billing.settings.update` when the switch or time changes (turning it on is refused with 422 when the `scheduler` module is missing or refuses the row), and by `setup.ts` / `mercato billing schedule [--run] [--tenant] [--org]` for organizations that opted in. The worker (`workers/run-scheduled-bill-run.ts`, `lib/scheduledBillRun.ts`) re-reads the setting, skips when a scheduled run with today's as-of date exists (once per organization per day; checked by the new `RunBillRunParams.precheck` hook right after the advisory lock is taken, on every attempt, since a check before the lock would let a duplicate job wait for a run in flight and then bill a second time; since 2026-12-08 a run of that day with status `failed` or `running` does not count, see "Bill Runs commit in chunks"), and runs a **real** run with `triggeredBy: 'schedule'` through `runBillRun`, so it takes the same tenant advisory lock as manual runs and the two never overlap; on a busy lock (decided 2026-12-01 by Kamil, delegated) the job retries 3 times 20 seconds apart, then re-queues itself every 15 minutes, keeping its as-of day and the in-lock check, until 4 hours after its first attempt; if it still cannot run it logs an error and sends the in-app notification `billing.scheduled_run.skipped` (`notifications.ts`) to the organization's users with `billing.run.trigger`. The next day's run catches up. It bills only accounts whose `next_bill_date` is due, with catch-up capped by `CATCH_UP_HARD_CAP` (D11), not "one cycle per scheduled run" as the Catch-up section above says. Clients still cannot send `triggeredBy`. Billing settings stay deliberately not agent-writable (`manuals/billing-ai-agent.md`).
- **CRUD list caches are cleared after every write outside a CRUD route (2026-12-02, fix/arc-renewal-billing-end).** With `ENABLE_CRUD_API_CACHE` on (ephemeral env, docker-compose), list GETs are cached until the route's own write or a command with `buildLog` clears them. Billing commands (items, accounts), `runBillRun`, run delete, the stale-run reaper, transaction adjustments, usage create, the prepaid top-up subscribers and `convert_to_topup` did neither, so lists showed stale rows (found by TC-CPQ-ARC-014: a renewal's end date never appeared). `lib/crudListCache.ts` (`invalidateBillingListCache`) now clears the affected lists after the commit (keys as `makeCrudRoute` derives them: `billing.item`, `billing.account`, `billing.run`, `billing.run.outcome`, `billing.account.transaction`, `billing.usage`, `billing.statement`, `billing.topup`), and nothing on rollback, dedup or a busy lock. `afterList` columns (account balances, an item's account name) are recomputed on every cache hit and need no clearing.
- **Maintenance workers are scheduled: decided 2026-12-01 by Kamil (delegated), built.** One tenant-scoped scheduler row per tenant each (`scopeType: 'tenant'`, stable id sha256 of the tenant id; the job covers every organization of the tenant): `workers/reap-stale-bill-runs.ts` every 15 minutes, `workers/reconcile-prepaid-balances.ts` daily at 03:30 UTC, and (2026-12-09, perf spec Phase 13) `workers/purge-payment-import-files.ts` daily at 04:00 UTC. Per tenant, so organizations created later in the admin UI (which never run `seedDefaults`) are covered, and a tenant with many organizations stays far below the scheduler's 100-active-rows limit. Registered by `setup.ts`, `mercato billing schedule`, lazily on any schedule settings change, and (2026-12-02) by the persistent subscribers on `directory.tenant.created` and `directory.organization.created` (`subscribers/directory-*-created-schedules.ts`), so a tenant or organization created in the admin UI (no `seedDefaults`, and `onTenantCreated` has no container) gets the rows right away. A failed registration (after every row was tried) is retried on billing's own queue, never by throwing: see the next note. Deleting a tenant removes its tenant rows (every row of `tenantScheduleRegistrations`) and the Bill Run row of each of its organizations (a tenant delete soft-deletes only the tenant and emits nothing for its organizations), and deleting an organization removes that organization's Bill Run row (`directory.tenant.deleted` / `directory.organization.deleted` subscribers, `schedulerService.unregister`, idempotent, same billing-owned retry; the tenant rows stay for the other organizations). `mercato billing schedule` skips the organizations of a deleted tenant, and a scheduled-run job for a deleted organization or tenant bills nothing (`scope_deleted`). Undoing an organization delete emits `updated`, so a restored organization gets its Bill Run row back on the next schedule save or `mercato billing schedule --org <id>`. Re-registration creates missing rows and refreshes cron / target / payload, but never changes their enabled flag, so an operator who paused them in the scheduler UI keeps that. After every register billing clears the cached `GET /api/scheduler/jobs` list pages that can show the row and emits `query_index.upsert_one` for it: `schedulerService.register()` in `@open-mercato/scheduler` 0.9.0 writes with the EM only, so with the CRUD API cache on (`ENABLE_CRUD_API_CACHE`) the scheduled-jobs page kept showing the old row (or none). The reaper now does what this spec intended: a run is stale only when it has been `running` for over 1 hour **and** its tenant's Bill Run lock is not held. It checks and reaps inside `tryWithTenantLock` (`lib/tenantLock.ts`), so a long legitimate run is never reaped and no run can start while it reaps. Since 2026-12-08 the engine commits the `running` row before the work and then each chunk of accounts, so a process that dies mid-run leaves the row `running` with its committed chunks, and the reaper is the normal way such a row ends `failed` (until then it read: the row is written inside the lock transaction and a crash rolls it back).
- **Directory schedule sync retries on a billing queue, not the event bus (2026-12-02).** The four persistent `directory.{tenant,organization}.{created,deleted}` subscribers never throw for a scheduler failure. A persistent subscriber that throws leaves the event job unstamped, and the events worker then re-runs every persistent subscriber of that event (workflow triggers, business rules, webhooks), so a billing scheduler hiccup could start a tenant's "organization created" workflow twice, and a permanent refusal (scheduler 422, the 100-active-rows limit) would retry until the event dead-letters. The subscriber tries the sync inline; on failure it enqueues `{ action, source, payload: { id, tenantId }, attempt }` on the billing queue `billing-schedule-sync` (`lib/scheduleSync.ts`, worker `workers/sync-directory-schedules.ts`, id `billing:sync-schedules`, concurrency 1, not `schedulerSafe`). The worker re-runs the idempotent register / unregister and re-enqueues itself after 1, 5, 15 and 60 minutes; after the last attempt it logs an error naming the tenant / organization and the fix (`yarn mercato billing schedule` for a registration, the scheduled jobs page for a removal) and does not throw, so nothing dead-letters (a queue-level retry would only repeat immediately). If even the enqueue fails, the subscriber logs the same kind of error. Separate worker processes need `yarn mercato queue worker billing-schedule-sync`; `queue worker --all` covers it. A retry acts only while the directory record is still in the state the event announced (`directoryRecordDeleted`): a register retry for a tenant or organization deleted meanwhile, or an unregister retry for one restored meanwhile, is skipped (`stale`). A scheduled-run job for a deleted organization or tenant (`scope_deleted`) logs a warning to remove its row.
- **`billing.run.completed` is emitted (2026-12-02).** It was declared but never emitted. `runBillRun` now emits it once per **real** run (manual, retry, scheduled, and the one-account run behind prepaid statement generation, `commands/statements.ts`) after the run commits (since 2026-12-08: after its last chunk), with `{ billRunId, tenantId, organizationId, status, mode, triggeredBy, asOfDate, parentRunId, summary }`. Status is `completed` or `partial_failure`. A run that ends `failed` emits nothing: the reaper does not emit, and since 2026-12-08 a run stopped by a code error is set `failed` and rethrows before the emit. Test and dry runs do not emit it: they change no billing state, and "run finished" alerts or workflows must not fire for previews. It is a broadcast domain event (`clientBroadcast`, so its tenant / organization become trusted scope): tenant workflow triggers and business rules can react to it, not only code subscribers. Every generated prepaid statement emits it with `triggeredBy: 'manual'`, indistinguishable from an operator's manual run, so a consumer that only wants scheduled runs (a nightly-run alert) filters on `triggeredBy === 'schedule'`.
- **Bill Runs commit in chunks (2026-12-08, perf/billing-100k; [`2026-12-08-billing-performance-100k.md`](../../.ai/specs/2026-12-08-billing-performance-100k.md), Phases 1 and 2).** Until then a whole run was one transaction that also held the tenant advisory lock (a 36,560-account run was projected at about 15 h and rolled back everything when stopped). Now `runBillRun` (`lib/billRunEngine.ts`) forks a work EntityManager before `withTenantLock` opens the lock transaction; the lock transaction runs only the lock and the `precheck` and is pinged with `SELECT 1` per chunk. On the work EM the run row is committed at once as `running` with `summary.progress = { done, total }`, then accounts (one id query, ordered by id) are processed in chunks of `BILL_RUN_CHUNK_SIZE = 500`, one transaction per chunk (one chunk at a time until 2026-12-09; since then up to `BILLING_RUN_CONCURRENCY` chunks, default 4, each on its own fork and connection, the run summary written under a mutex with the chunk's commit; performance spec Phase 12), each account in its own savepoint on a cleared EM. After each chunk commits: `summary` updated, the chunk's prepaid statement / balance events emitted, list caches cleared. An exception outside an account savepoint sets `failed` with `summary.error`, keeps the committed chunks, and rethrows (no `billing.run.completed`). Accounts not reached stay due and the next run catches them up; drafts already written are protected by the dedupe check and `billing_invoices_bill_date_uq`. The scheduled-run precheck (`findScheduledRunForDay`, `lib/scheduledBillRun.ts`) ignores that day's `failed` and `running` runs, so the queue retry bills what they left due (safe: every committed chunk already advanced its accounts' next bill date). `runBillRun` returns `RunOutcomeRef` `{ id, billAccountId, status, draftInvoiceId, statementId }` instead of outcome entities (breaking, `@dainamite/billing` major). The parallel per-account worker pool in "Performance Considerations" is still not built (chunks run in parallel, accounts inside a chunk one after another).
- **Bill Run reads per chunk, not per account (2026-12-09, perf/billing-100k; performance spec Phase 5).** `preloadBillRunChunk` (`lib/billRunPreload.ts`) reads, once per chunk of 500 accounts, the accounts, their live items (ordered by `bill_account_id`, `created_at`, `id`), the recurring items' price phases and status periods (`loadRecurringSchedules` in `lib/itemSchedules.ts` takes them as `preloaded`), and, outside dry runs, the invoices on file for each account's bill dates up to `asOfDate` with the run's test flag. The open-draft / bill-date dedupe check (step 4a, "Open-draft check") reads that map instead of one query per cycle; the filter is unchanged (any status, `document_type = 'invoice'`, not deleted), and a writer between the preload and the account's turn is still stopped by `billing_invoices_bill_date_uq`. Usage totals are still read inside the account's transaction, right before the rated-marking UPDATE. Lines on a draft now follow the items' `created_at`, then `id` (before: no `orderBy`, order unspecified); amounts are unchanged. Tests: `__tests__/lib/billRunPreload.test.ts`, `__tests__/lib/billRunEngine.test.ts` ("chunk preload").
- **Other changes from the performance spec (2026-12-08/09, PR #172, released in `@dainamite/billing` 2.0.0).** Details and measurements: [`2026-12-08-billing-performance-100k.md`](../../.ai/specs/2026-12-08-billing-performance-100k.md).
  - **Bulk usage:** `POST /api/billing/usage/bulk` (command `billing.usage.bulk_create`, feature `billing.usage.ingest`, 1 to 1,000 records, per-record results in input order, `api/usage/bulk/route.ts`, `lib/usageBulkInsert.ts`) and AI tool `billing.bulk_create_usage`. The single `POST /api/billing/usage` is unchanged.
  - **Post (Bill Run Flow step 6):** `billing.invoices.post` no longer renders the PDF; after the commit it queues the freeze on `billing-freeze-invoice-pdf` (`workers/freeze-invoice-pdf.ts`). A download or the auto-send that comes first renders and freezes it itself (`getInvoicePdf`), so `billing.invoice.posted` no longer guarantees a frozen PDF.
  - **Prepaid reconciliation** (`workers/reconcile-prepaid-balances.ts`) scans every balance by keyset on `id`, pages of 1,000; the 10,000-row cap is gone.
  - **Payment import** answers 202 and runs on the `billing-payment-imports` worker ([Spec C As-built notes](../../.ai/specs/2026-11-14-billing-payments.md)).
  - **Migration** `Migration20261208000000_billing_performance`: payment import status columns, `billing_invoices_created_idx`, `billing_payments_received_idx`, `pg_trgm` GIN indexes on invoice number and account name.
  - **Bulk post of a run's drafts (Phase 11):** `POST /api/billing/runs/{id}/post-drafts` (contract unchanged) posts each batch of at most 100 drafts in one transaction (`postDraftsInBulk`, `lib/bulkPostDrafts.ts`: locked re-read, one account read, `lockAccounts`, one `claimDocumentNumbers` upsert, one flush), then queues the PDF freezes on one connection and fires the same `billing.invoice.posted` / `line_posted` events per invoice (`lib/invoicePostEvents.ts`). Drafts are taken by `COALESCE(bill_date, '0001-01-01')`, then `id` (before: `id` only), and numbered in that order. `billing.credit.over_limit` / `near_limit` are checked per account, invoice by invoice, at most one of each per account and batch, with the account's final `creditUsed`. Falls back to one `billing.invoices.post` per draft when the bulk transaction fails or a command interceptor targets `billing.invoices.post`. New AI tool `billing.post_bill_run_drafts` (one approved batch per call).
  - **Payment import retry and file purge (Phase 13):** `POST /api/billing/payment-imports/{id}/retry` (`billing.payment.import`, 202) re-queues a `failed` batch whose file is still stored; AI tool `billing.retry_payment_import`; `GET /api/billing/payment-imports/{id}` returns `file_stored`. The third tenant scheduler row `purge-import-files` (queue `billing-purge-payment-import-files`, daily 04:00 UTC, `workers/purge-payment-import-files.ts`) clears the stored file of batches failed for 30 days or deleted.
  - **Bill Run detail page** re-reads a `running` run and its outcomes every 5 s (`backend/billing/runs/[id]/page.tsx`), since failed, test and dry runs emit no `billing.run.completed`. The account Runs tab shows the translated outcome status.
  - **`requires`** gains `query_index` (`index.ts`): the bulk usage route writes the query index in one batch through the framework's writer (`lib/usageBatchIndex.ts`).
  - **Deployment:** `BILLING_RUN_CONCURRENCY` (default 4, 1 to 8) and worker processes for the queues `billing-payment-imports`, `billing-freeze-invoice-pdf` and `billing-purge-payment-import-files` when workers run separately (`packages/billing/MIGRATION.md`, 2.0.0).
- **Later scope on top of this spec:** prepaid ([SPEC-002](../../.ai/specs/SPEC-002-2026-06-17-prepaid-billing.md)), manual usage entry (XD-301, PRs #62 and #64, `backend/billing/usage/create/page.tsx`), AI tools and agent (PR #110, `ai-tools/`), order billing setup in the connector ([`2026-11-15-cpq-billing-connector-order-billing-setup.md`](../../.ai/specs/2026-11-15-cpq-billing-connector-order-billing-setup.md)).
- **Later scope after billing 2.0.0 (verified 2026-12-21 on main).** Funded prepaid: wallet payments, VAT category, reservation, invoice at close, funding state and reactivation, six migrations `Migration20261210000000` to `Migration20261210050000` ([prepaid funding lifecycle](../../.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md), PR #177). Header action spots and component handles ([record header action spots](../../.ai/specs/2026-12-10-record-header-action-spots.md), [Walix upstream seams](../../.ai/specs/2026-12-11-walix-upstream-seams.md)). Optional wallet payment reference, `service_period_end_display` (`Migration20261214100000_billing_service_period_end_display`), customer tab ([Walix initial build feedback](../../.ai/specs/2026-12-14-walix-initial-build-feedback.md)). Accounts list funding and issue filters, Copy ID, saved view filters ([Walix iteration 2](../../.ai/specs/2026-12-15-walix-iteration-2-feedback.md)). Grace visibility, customer Billing tab and `GET /api/billing/customers/{id}/summary` ([Walix iteration 3](../../.ai/specs/2026-12-15-walix-iteration-3-feedback.md)). Run warnings and skipped items by name ([Spec F](../../.ai/specs/2026-11-15-billing-operator-feedback.md), PR #173). Invoice email delivery state `billing_invoices.delivery_status` (`Migration20261217100000_billing_invoice_delivery_status`) and the send-failed notification ([Spec B](../../.ai/specs/2026-11-14-billing-invoice-documents.md), PR #200).
