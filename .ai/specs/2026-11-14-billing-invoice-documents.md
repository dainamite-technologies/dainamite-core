# Billing — Invoice Documents: VAT, Numbering, Due Date, Overdue, Account Invoices, PDF and Email (Spec B)

**Status**: Implemented
**Last synced with code**: 2026-12-21, main

**Date**: 2026-11-14
**Owner**: Mac
**Target**: `@dainamite/billing` (minor bump, after Spec A), `@dainamite/cpq-billing-connector` (tax rate passthrough)
**Umbrella**: [`2026-11-14-billing-improvements-requirements.md`](2026-11-14-billing-improvements-requirements.md) (WS-2, WS-3, decisions D4, D7, D10, D13)
**Depends on**: [Spec A](2026-11-14-billing-cycle-semantics.md) (invoice `bill_date`, line service periods, proration/credit lines)

> **Amended by [Spec 0](2026-11-14-billing-standalone-invoice-ledger.md):** invoices are billing-owned (`billing_invoices`). Every reference below to `sales_invoices`, the core `salesDocumentNumberGenerator`, the `sales.invoice_status` dictionary or the core tax service is replaced by the billing equivalents described in Spec 0 ("Impact on Specs A–D"). Number formats move to the settings page.

---

## TLDR

Make billing invoices real, sendable documents:

1. **VAT**: a tax rate on every Billing Item, carried to each invoice line (net, rate, VAT, gross). Invoice totals and the PDF show a VAT summary by rate. *(Today every billing invoice is VAT-less. See Problem.)*
2. **Gap-free numbering**: drafts get a temporary `DRAFT-…` number. The real sequence number is assigned at **post**.
3. **Billing settings per organization**: seller details, bank account, logo, default payment terms, default tax rate.
4. **Due date and amounts at post**: `due_date = issue_date + payment terms`, `outstanding_amount = grand_total_gross`.
5. **Overdue** is computed (no stored status). It becomes an invoice-list filter plus columns. A `partially_paid` status is seeded for Spec C.
6. **Invoices section on the Billing Account** page, plus an AR summary.
7. **PDF**: one built-in branded template, en/pl by `invoice_language`, rendered with `pdf-lib`. Drafts get a watermarked preview. The posted PDF is frozen as an attachment.
8. **Email**: a "Send" button plus an `auto_send_invoice` account flag, via the standard `sendEmail()` (`@open-mercato/shared/lib/email/send`).

---

## Design Decisions

| # | Decision |
|---|---|
| B-D1 | The tax rate lives on the **Billing Item** (`tax_rate`, percent). It is snapshotted onto each invoice line as net / rate / VAT / gross. If an item is created without a rate, it takes `BillingSettings.default_tax_rate` **at creation time** (stored on the item, not looked up live, so changing the default never silently re-prices existing subscriptions). |
| B-D2 | VAT is calculated at **draft creation** (not at post), so drafts and previews show true totals. Rounding is **per line**, half-up to 2 dp. The invoice tax total is the sum of line VAT. The PDF shows a VAT summary grouped by rate. |
| B-D3 | Fixed inside this spec as Phase 1 (the PDF depends on it). |
| B-D4 *(delivered by Spec 0)* | Drafts get a `DRAFT-<short-uuid>` number. The real sequence number (core `salesDocumentNumberGenerator`) is assigned at **post**. Test drafts keep `TEST-…` and are never numbered. |
| B-D5 | Draft PDF preview is allowed, with a diagonal "DRAFT" watermark. Never stored. |
| B-D6 | Overdue is **computed**: `status ∈ {posted, partially_paid} AND due_date < today AND outstanding_amount > 0`. No worker until dunning. |
| B-D7 | Payments (Spec C) are **fully detached from core** `SalesPayment` / `SalesPaymentAllocation`. Billing owns its payment register and allocations, and maintains `paid_total_amount` / `outstanding_amount` / status on the `sales_invoices` rows it already owns. |
| B-D8 | Prepaid top-up receipts keep their existing rate source (`prepaid.topup_tax_rate` config). Prepaid is unchanged (D8). |
| B-D9 | **No customer-level tax treatment** (reverse charge, exempt, export) in this spec. The item rate is the only source. A customer needing 0% gets items at 0%. Known limitation, revisit when a B2B cross-border customer needs it. |

---

## Problem Statement

Verified against v0.20.0:

| Today | Effect |
|---|---|
| `invoiceWriter` writes `tax_rate = 0` and gross = net. Its comment says the tax service runs on POST, but `billing.invoices.post` only flips the status. | **Every postpaid billing invoice is VAT-less.** It isn't a valid invoice in PL/EU, and the PDF would expose that. |
| The real sequence number is taken at draft creation. Deleting or wiping drafts leaves holes. | Gaps in invoice numbering, which PL accounting rules flag. |
| `due_date`, `paid_total_amount`, `outstanding_amount` are never set | No due date on documents, no overdue view, nothing for payments to reduce. |
| No seller data anywhere (`directory.Organization` has only `logo_url`) | Nothing to print in the seller block or payment instructions. |
| Invoice list: status and test-run filters only. Account page: no invoices. | Operators can't see what a customer owes. |
| No PDF, no email | Invoices can't reach customers. |

---

## Proposed Solution

### 1. VAT
- `BillingItem.tax_rate` numeric(7,4), not null. Validators: `0 ≤ rate ≤ 100`.
- `InvoiceLineDescriptor` gains `taxRate`. The writer computes `taxAmount = round(net × rate / 100)`, `gross = net + tax`, and `unitPriceGross` likewise. Line `tax_rate` / `tax_amount` / `total_gross_amount` are written to `sales_invoice_lines`. Invoice `tax_total_amount` and `grand_total_gross_amount` are summed.
- Usage lines use the usage item's rate. Proration and credit lines (Spec A) inherit their item's rate.
- Manual draft edits (`add-line` / `edit-line`) accept `taxRate`, defaulting to the org default.
- The CPQ connector passes the CPQ charge's tax rate when it has one. Otherwise the default applies.

### 2. Numbering
- Writer: real mode → `DRAFT-<8 hex>`. Test mode → `TEST-…` (unchanged).
- Post command: `salesDocumentNumberGenerator.generate({ kind: 'invoice' })` inside the same atomic flush as the status flip. The draft number is kept in `metadata.draft_number`.

### 3. Billing settings (per organization)

> The `BillingSettings` entity is created in **Spec 0** (it carries the prepaid settings, E-D2, and the number-series formats). This spec adds the seller / payment / PDF fields below.

| Field | Notes |
|---|---|
| `legal_name`, `address` (jsonb: line1, line2, city, postal_code, country) | Seller block |
| `tax_id` | Seller VAT ID |
| `bank_name`, `iban`, `bic` | Payment instructions |
| `invoice_footer` | Free text (registration court, share capital…) |
| `logo_attachment_id?` | Uploaded through `attachments`. Falls back to `directory.Organization.logo_url`. |
| `default_payment_terms_days` | int, default 14 |
| `default_tax_rate` | numeric, default 23 |
| `email_subject_template`, `email_body_template`? | **Not in v1.** Fixed i18n texts. |

Settings page: `backend/billing/settings/page.tsx`, `pageContext: 'settings'`, `navHidden: true`. A missing settings row is lazily created with defaults. Posting is **blocked** (409 `billing.settings.incomplete`) until `legal_name`, `address`, `tax_id` and `iban` are filled. A posted invoice must be printable.

### 4. Post flow (changed)
`draft → posted` in one atomic flush:
1. assign the real number
2. `issue_date = today`, `due_date = issue_date + (account.payment_terms_days ?? settings.default_payment_terms_days)`
3. `paid_total_amount = 0`, `outstanding_amount = grand_total_gross`
4. status → `posted`

After commit: render the PDF and store it as an attachment (`createAttachmentFromBuffer`, entity `sales:sales_invoice`, record = invoice id), set `metadata.pdf_attachment_id`, then emit `billing.invoice.posted`. If rendering fails, the post is **not** rolled back: the PDF is rendered lazily on the first download and the failure is logged.

### 5. Email
- `POST /api/billing/invoices/{id}/send` (posted only): loads the frozen PDF and calls `sendEmail({ to: account.invoice_email, subject, react: <InvoiceEmail/>, attachments: [{ filename: '<number>.pdf', content: base64, contentType: 'application/pdf' }], tenantId, organizationId })`.
- Subscriber `billing.invoice.posted` → auto-send when `account.auto_send_invoice`. It is persistent and idempotent (skips if `deliveries` already has a `sent` entry for that number).
- Each attempt appends `metadata.deliveries[] = { at, to, status: 'sent'|'failed', error? , trigger: 'manual'|'auto' }`. The invoice detail shows the delivery history and a "Resend" button.
- Emits `billing.invoice.sent` / `billing.invoice.send_failed`.
- Placeholder emails (`@invalid.local`, created by the connector) are refused with 422 `billing.invoice.email_invalid`.

### 6. PDF template (built-in, `lib/pdf/invoiceTemplate.ts`)
A4, single template, `pdf-lib` with an embedded Unicode font (Polish diacritics). Sections: logo + seller block | buyer block (`invoice_address`, `tax_id`) | number, issue date, due date, bill date and service period | lines table (description incl. service period, qty, unit net, VAT %, net, VAT, gross) | VAT summary by rate | totals | payment instructions (IBAN, BIC, "Title: <invoice number>", which Spec C's matcher relies on) | footer | page numbers. Labels come from billing i18n by `invoice_language` (en, pl, falling back to en). Money and dates use `Intl` with that locale. Tests check structure (text extraction via `pdfjs-dist`), not pixels.

### 7. Invoice list and account page
- `GET /api/billing/invoices` adds the filters `overdue=true`, `dueFrom`, `dueTo`, `billAccountId` (exists), and `status` gains `partially_paid`. Response adds `due_date`, `outstanding_amount`, `days_overdue`.
- Invoice list: an Overdue filter preset, columns for due date / outstanding / days overdue (red when > 0), and a PDF download row action.
- Account detail (postpaid): an **Invoices** section (DataTable, paginated, linked to the invoice detail), plus an AR summary card from `GET /api/billing/accounts/{id}/ar-summary` → `{ open_amount, overdue_amount, overdue_count, credit_amount }`. `credit_amount` is 0 until Spec C.
- Account form: `payment_terms_days`, `auto_send_invoice`.
- Item form: `tax_rate` (prefilled with the org default).

---

## Data Models

### BillingSettings (new): table `billing_settings`
Standard columns (`id`, `organization_id`, `tenant_id`, `created_at`, `updated_at`, `deleted_at`) + the fields in §3. Unique `(tenant_id, organization_id)` where `deleted_at is null`.

### BillingItem (+)
`tax_rate numeric(7,4) not null default 0` (the application layer always sets it from settings at create).

### BillingAccount (+)
`payment_terms_days int null`, `auto_send_invoice boolean not null default false`.

### Invoice metadata (+, on `sales_invoices.metadata`)
`draft_number`, `pdf_attachment_id`, `deliveries[]`.

### Dictionary
Seed `partially_paid` into `sales.invoice_status` in `setup.ts` (idempotent).

---

## API Contracts

| Method + path | Feature | Notes |
|---|---|---|
| `GET /api/billing/settings` | `billing.settings.view` | Current org. Lazily created with defaults. |
| `PUT /api/billing/settings` | `billing.settings.manage` | Zod-validated. IBAN checksum validated. |
| `GET /api/billing/invoices` | `billing.invoice.view` | + `overdue`, `dueFrom`, `dueTo`. + response fields. |
| `GET /api/billing/invoices/{id}/pdf` | `billing.invoice.view` | `application/pdf`. Frozen attachment if posted, live watermarked render if draft. |
| `POST /api/billing/invoices/{id}/send` | `billing.invoice.send` (new) | 409 if draft. 422 on invalid email. |
| `POST /api/billing/invoices/post` | existing | + numbering, due date, outstanding, settings-completeness guard |
| `POST /api/billing/invoices/add-line`, `edit-line` | existing | + `taxRate` |
| `POST/PUT /api/billing/items` | existing | + `taxRate` |
| `POST/PUT /api/billing/accounts` | existing | + `paymentTermsDays`, `autoSendInvoice` |
| `GET /api/billing/accounts/{id}/ar-summary` | `billing.account.view` | new. **Superseded by Spec E** `GET /api/billing/accounts/{id}/summary`. |

Every route exports `openApi`. New ACL features are added in `acl.ts` and granted to admin in `setup.ts`.

---

## Implementation Plan

### Phase 1: VAT + numbering
1. `BillingItem.tax_rate`, migration. Validators and their tests.
2. Writer: per-line VAT, totals, `DRAFT-` numbers. Add/edit-line tax. Unit tests: rounding, mixed rates, 0% items, credit lines with VAT.
3. Post: real number assignment. Unit test: no number consumed by deleted drafts.
4. Connector: tax rate passthrough. Demo seeds: rates on all items (incl. one 0% item).

### Phase 2: Settings + due date + overdue
1. `BillingSettings` entity, API, settings page. ACL.
2. Post: due date, outstanding, completeness guard. `partially_paid` dictionary seed.
3. Invoice list filters/columns. AR summary API. Account Invoices section. Account/item form fields.
4. Tests: due-date math, overdue predicate, settings validation.

### Phase 3: PDF
1. `lib/pdf/invoiceTemplate.ts` + font embedding. i18n labels en/pl.
2. PDF route (frozen vs draft preview). Attachment on post.
3. Tests: text-extraction assertions for both languages, a 3-page invoice.

### Phase 4: Email
1. Send route, auto-send subscriber, delivery log, events.
2. Invoice detail: Download / Send / Resend, delivery history.
3. Integration test with `OM_TEST_MODE` email capture (`open-mercato-email-capture.jsonl`).
4. Manuals: `billing-ui-testing.md` sections for settings, PDF, sending.

---

## Risks

| Risk | Mitigation |
|---|---|
| Wrong VAT on live subscriptions after a default-rate change | The rate is snapshotted on the item (B-D1). The default only affects new items. |
| Per-line rounding differs from per-rate-total rounding by 0.01 | Both methods are permitted in PL/EU. Documented. The VAT summary is the sum of line VAT, so the PDF stays internally consistent. |
| Email transport not configured on an instance | `sendEmail` throws `EMAIL_TRANSPORT_NOT_CONFIGURED`. This is logged as a `failed` delivery and surfaced in the UI. Posting is unaffected. |
| PDF font size or Unicode coverage | Embed one subsetted TTF (e.g. Noto Sans) in the package. |
| Posting blocked for orgs without settings | A clear 409 with a link to the settings page. The demo seed fills settings for every demo org. |

---

## Changelog
- 2026-11-14 — Skeleton. VAT gap and numbering gap found.
- 2026-11-14 — B-Q1..B-Q5 resolved (B-D1..B-D8). Full draft.
- 2026-11-14 — B-Q6 dropped: no customer-level tax treatment (B-D9).
- 2026-11-14 — Amended by Spec 0 (billing-owned invoice ledger).
- 2026-11-14 — B-D4 (draft numbers, real number at post) delivered by Spec 0 with configurable masks; Spec B keeps VAT, due date, PDF, email and seller settings.
- 2026-12-09: As-built note: the posted PDF is frozen by a queue worker after the post (performance spec, Phase 7).
- 2026-12-09: spec-keeper sync with main `f2607504` (billing 2.0.0): As-built notes on the bulk post of a Bill Run's drafts (numbering order by bill date, batch number claim) and the translated invoice status label.
- 2026-12-17: Email delivery visibility (Walix feedback, Maciej): delivery state column + filter on the invoice list, AI tool filter, in-app notification for a failed automatic send. See As-built note "Email delivery visibility".

---

## Implementation Status

Plan: [`.ai/runs/2026-11-14-billing-invoice-documents/PLAN.md`](../runs/2026-11-14-billing-invoice-documents/PLAN.md)

| Phase | Status | PR / commit | Date | Notes |
|-------|--------|-------------|------|-------|
| Phase 1: VAT | Done | PR #97 (`c8a1bf7`) | 2026-11-14 | Item `tax_rate` (default filled at create from `billing_settings.default_tax_rate`), per-line VAT in the writer / dry & test runs, manual lines, demo seeds. `lib/vat.ts` + `__tests__/lib/vat.test.ts` |
| Phase 2: Settings, due date, overdue | Done | PR #97 (`c8a1bf7`) | 2026-11-14 | Seller / bank / terms / VAT default on `/backend/config/billing`, post guard, `lib/dueDate.ts`, `lib/overdue.ts`, `GET /api/billing/accounts/{id}/summary` + Invoices section |
| Phase 3: PDF | Done | PR #97 (`c8a1bf7`) | 2026-11-14 | `lib/pdf/invoiceModel.ts`, `invoiceTemplate.ts`, `invoicePdf.ts` (pdf-lib, Noto Sans subset), frozen attachment at post, watermarked drafts. Tests in `__tests__/lib/pdf/` |
| Phase 4: Email | Done | PR #97 (`c8a1bf7`) | 2026-11-14 | `POST /api/billing/invoices/{id}/send`, `subscribers/invoice-auto-send.ts`, `lib/invoiceDelivery.ts`, events `billing.invoice.sent` / `send_failed` |
| Follow-up: Email delivery visibility | Done | PR #200 (merged `0e591364`) | 2026-12-17 | `delivery_status` column (`Migration20261217100000_billing_invoice_delivery_status`), `lib/invoiceDeliveryStatus.ts`, `delivery=` list filter, `subscribers/invoice-send-failed-notify.ts`, `subscribers/invoice-sent-clear-notify.ts`; see As-built note "Email delivery visibility" |

Deviations from the text above (all agreed in the plan, P-D1..P-D5):
- Billing-owned tables (Spec 0): `sales_invoices` → `billing_invoices`, `metadata.pdf_attachment_id` → column, attachment entity `billing:billing_invoice`; no dictionary seed (`partially_paid` is a status of the billing enum).
- Settings live at `/backend/config/billing` (framework settings convention).
- AR summary ships as Spec E's `GET /api/billing/accounts/{id}/summary`.
- Email bodies are plain text + HTML built from billing i18n (no React email component).
- Tests assert the pure document model plus a pdf-lib load / page-count smoke test instead of `pdfjs-dist` text extraction (not loadable in Jest).
- Integration tests `__integration__/TC-BILL-007.spec.ts` and `TC-BILL-008.spec.ts` exist and run in the CI `integration-tests` job (status as of 2026-12-01).

## As-built notes

Verified against main (bafe00d) on 2026-12-01; the posting notes re-verified against main `f2607504` (billing 2.0.0) on 2026-12-09.

- **Connector tax rate passthrough is a no-op.** The spec says the connector passes the CPQ charge's tax rate. CPQ subscription items carry no tax rate, so the connector sends none and billing applies `billing_settings.default_tax_rate`. Only an optional `taxRate` field exists on the connector's item payload (`packages/cpq-billing-connector/src/modules/cpq_billing_connector/lib/billingApiClient.ts`); `lib/chargeMapper.ts` never sets it. Recorded in `.ai/runs/2026-11-14-billing-invoice-documents/PLAN.md` step 1.4.
- **PDF and email languages** grew from `en, pl` to `en, es, de, pl` ([`2026-11-15-billing-multi-language.md`](2026-11-15-billing-multi-language.md)).
- **The PDF is frozen by a queue worker, not at post (2026-12-08, perf/billing-100k; [performance spec](2026-12-08-billing-performance-100k.md), Phase 7).** Phase 3 froze the attachment inside the post request. Now `billing.invoices.post` (invoices and memos) queues `{ tenantId, organizationId, invoiceId }` on `billing-freeze-invoice-pdf` after the commit (`lib/pdf/freezeQueue.ts`), and `workers/freeze-invoice-pdf.ts` (concurrency 2, idempotent) calls `freezeInvoicePdf`. `GET /api/billing/invoices/{id}/pdf` and the send / auto-send still get the frozen file: `getInvoicePdf` (`lib/pdf/invoicePdf.ts`) renders and freezes it when the worker has not run yet; the loser of a concurrent freeze deletes its own attachment and the winner's file is served. An enqueue failure is logged and never fails the post. Why: posting cost 43 to 50 ms and 38 SQL per invoice on the 100k load test. Deployments with separate queue workers must run `billing-freeze-invoice-pdf` (`packages/billing/MIGRATION.md`). Tests: `__tests__/workers/freezeInvoicePdf.test.ts`, `__tests__/commands/invoices.test.ts`, `__tests__/lib/pdf/invoicePdfService.test.ts`.
- **Invoice lines show the service period** on every recurring and usage line, from the stored columns (`lib/linePeriod.ts`; [`2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](2026-11-16-billing-operator-polish-and-bill-cycle-day.md) Phase 1, later fixes in PR #141). Credit lines can print a reason (same spec, Part 2).
- **A Bill Run's drafts are posted in bulk, by bill date (2026-12-09, PR #172; released in billing 2.0.0; [performance spec](2026-12-08-billing-performance-100k.md), Phase 11 and the As-built note "Numbering order").** §4 describes one post. The single post (`POST /api/billing/invoices/post`, `billing.invoices.post`) is unchanged. `POST /api/billing/runs/{id}/post-drafts` (`billing.runs.post_drafts`, `commands/runs.ts`) now posts each batch of at most 100 drafts in one transaction (`postDraftsInBulk`, `lib/bulkPostDrafts.ts`): the same fields as a single post (number, `metadata.draft_number`, issue date, due date, buyer / seller snapshots, `paid_total = 0`, `outstanding = total_gross`, status `posted`), numbers claimed with one upsert (`claimDocumentNumbers`, `lib/numbering.ts`; still gap-free, a rollback releases them all), then the same `billing.invoice.posted` / `line_posted` events per invoice and one PDF freeze job each. **Numbering order:** a run's drafts are taken by `COALESCE(bill_date, '0001-01-01')`, then `id` (before 2.0.0: by `id` alone, so a catch-up account's later bill date could get the lower number); rows are locked in id order and numbered in that bill-date order. The request and response are unchanged (`{ afterInvoiceId?, limit? }` -> `{ posted, failed[], nextCursor, remaining, stoppedReason }`). The bulk path falls back to one post per draft through `billing.invoices.post` when its transaction fails or a command interceptor targets `billing.invoices.post`; incomplete seller settings still stop the batch on the first draft (`stoppedReason: 'billing.settings.incomplete'`). AI tool: `billing.post_bill_run_drafts` (one approved batch per call). Tests: `__tests__/lib/bulkPostDrafts.test.ts`, `__tests__/commands/runsPostDrafts.test.ts`, `__tests__/lib/numbering.test.ts`.
- **Invoice status is shown translated** on the invoice list and the invoice detail header (`lib/invoiceStatusLabel.ts`, `components/InvoicesTable.tsx`, `backend/billing/invoices/[id]/page.tsx`; keys `billing.invoices.status.*` in en / es / de / pl), never as the raw code (2026-12-09, PR #172).
- **Email delivery visibility (2026-12-17, branch `feat/billing-invoice-delivery-visibility`, merged in PR #200).** §5 kept the delivery log on the invoice detail only, so an operator could not see which documents were never emailed or failed, and a failed automatic send was silent. Now:
  - New column `billing_invoices.delivery_status` (`sent` / `failed` / null): the rollup of `metadata.deliveries`, written by `appendDelivery` in the same UPDATE as the log entry, backfilled and indexed (`billing_invoices_delivery_idx`) by `Migration20261217100000_billing_invoice_delivery_status` (`metadata` stays a free-form field, never a query key).
  - `GET /api/billing/invoices` returns `delivery_status` per row from that column (`lib/invoiceDeliveryStatus.ts`): `sent` when any attempt was accepted by the email provider (a later failed resend does not undo it), `failed` when every attempt failed, `not_sent` for a posted real document without attempts, `null` for drafts, test documents and top-up receipts (never emailed: auto-send skips receipts and their detail has no Send). New query filter `delivery=not_sent|sent|failed` (those never match; any other value is 400). The invoice status (`status`) is unchanged: it stays the payment lifecycle, delivery is a separate dimension.
  - The invoice list (`components/InvoicesTable.tsx`) shows an "Email" column (Sent / Failed / Not sent tag) and an "Email delivery" filter. The AI tool `billing.list_invoices` takes the same `delivery` filter.
  - `subscribers/invoice-send-failed-notify.ts` (persistent) on `billing.invoice.send_failed` with `trigger: 'auto'` sends the in-app notification `billing.invoice.send_failed` (`notifications.ts`, severity error) to users with `billing.invoice.send` of the invoice's organization, linking to the document (invoice, credit or debit memo), with number, recipient and the provider error. One active notification per document (`groupKey`); a later successful send deletes it (`subscribers/invoice-sent-clear-notify.ts` on `billing.invoice.sent`, `deleteBySource` on the `billing:invoice_delivery` source). Errors meaning email is not set up at all (`EMAIL_TRANSPORT_NOT_CONFIGURED`, `EMAIL_FROM_NOT_CONFIGURED`, `SYSTEM_EMAIL_CHANNEL_NOT_CONFIGURED`, `SYSTEM_EMAIL_CHANNEL_UNAVAILABLE`) collapse into ONE notification per organization (source `billing:invoice_email_setup`, linking to the invoice list), so a Bill Run with auto-send on an instance without email raises one notification, not one per document; any successful send removes it. Manual sends are not notified: the operator who clicked sees the result. The subscriber never throws (a throwing persistent subscriber re-runs every persistent subscriber of the event).
  - Not covered: `sent` means accepted by the provider, not delivered to the inbox. Bounces / complaints arrive later from the provider and are not tracked: Open Mercato's `sendEmail()` drops the provider message id and its Resend channel is outbound-only. Raised upstream with Open Mercato; billing can record the id and react to the delivery events once that ships.
  - Tests: `__tests__/lib/invoiceDeliveryStatus.test.ts`, `__tests__/lib/invoiceDelivery.test.ts` (rollup in the append UPDATE), `__tests__/subscribers/invoiceSendFailedNotify.test.ts` (notify, never throw, clear on sent), `__tests__/api/customerFilterRoutes.test.ts`, `__tests__/migrations/billingInvoiceDeliveryStatus.test.ts`, `__tests__/ai-tools/billing-ai-tools.test.ts`, integration `TC-BILL-008` (list state and filter around a send). The migration was run twice on a throwaway database (backfill of sent-after-failed and failed-only logs, idempotent).
