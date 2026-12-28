# Billing: Prepaid Funding Lifecycle (reservation, grace, lapse, reactivation, invoice at close)

**Date**: 2026-12-10
**Status**: Implemented
**Approval**: 2026-12-10, Kamil
**Last synced with code**: 2026-12-21, main
**Package**: `@dainamite/billing` (no change in `@dainamite/cpq-billing-connector`)
**Jira**: none
**Related**:
- [SPEC-002 prepaid billing](SPEC-002-2026-06-17-prepaid-billing.md): the prepaid mode this spec extends
- [Line period and status](2026-11-26-billing-line-period-and-status.md): dated line status, decision D6 (status actions come from the CPQ subscription)
- [Billing payments](2026-11-14-billing-payments.md), [Cycle semantics](2026-11-14-billing-cycle-semantics.md)
- Sibling spec: [CPQ dated fulfillment operations](2026-12-10-cpq-dated-fulfillment-operations.md)
- Driver: Walix BSS Phase 1 App Spec and upstream change register (project-walix PR #4, `.ai/specs/2026-12-09-*`), items UC-B1, UC-B2, UC-B3, UC-B4, UC-B5, UC-B11

---

## TLDR

**Key points:**
- Add an opt-in **funded prepaid** mode for prepaid accounts that pay for a service period before they use it (an ISP's monthly internet), next to today's metered prepaid (SPEC-002).
- Billing **reserves** the money for the open period, decides at each close whether the next period is funded, gives the account **grace days** when it is not, **lapses** it when grace ends, and **reactivates** it, with a new cycle day, when a payment covers a full period.
- Billing **reports** every funding change as an event. It never suspends a line itself: the consumer (CPQ subscription status actions, or an app subscriber) does that, as decided in D6 of the line-period spec.
- Optional for the same accounts: the close issues **one fiscal invoice** settled from the wallet, instead of a statement plus fiscal top-up receipts.
- Two independent additions any account can use: a **one-step idempotent wallet payment**, and a **VAT category** next to the VAT rate.

**Scope (6 parts, one per phase):**
1. Idempotent wallet payment with a method and an external reference (UC-B5).
2. VAT category on items, invoice lines and VAT summaries (UC-B11).
3. Wallet reservation: total, reserved, available, shortfall, atomic increase and preview (UC-B2).
4. Invoice at prepaid close, settled from the wallet (UC-B1).
5. Funding state: renewal decision, grace days, funding check, events (UC-B3).
6. Reactivation: re-anchor of the cycle day, unfunded-window policy (UC-B4).

**Out of scope:**
- Suspending or resuming lines. CPQ status actions do it; for Walix an app subscriber maps the funding events (WX-17).
- Rules on what a change may cost ("funds before every change"). The app calls the reservation increase from its own guard (WX-18).
- Reconnection fees (Walix answered "none", W-09). An app that needs one adds a one-time item.
- Rounding to whole currency units (W-03 is still open). Amounts stay at 2 decimals.
- Dunning messages, notifications to customers, network signals.
- Bill-cycle-day overflow for days 29 to 31 (UC-B9, Phase 2). Days clamp as today.

---

## Decisions

| # | Decision | Source |
|---|---|---|
| BD1 | The new behavior is opt-in per organization with `prepaidFundingMode: 'off' \| 'reserve'` (default `off`). With `off`, every prepaid account behaves exactly as today, including SPEC-002's "usage is never rejected". | register UC-B2/B3, SPEC-002 assumption 1 |
| BD2 | Funding is decided **per billing account**, never per line. An account with two services and money for one is unfunded as a whole, so both lines are suspended by the consumer. | Walix W-04 ("suspend both") |
| BD3 | Grace days live on the **billing account** (`renewalGraceDays`, `installationGraceDays`, organization defaults). The line shows the `grace` status only through the consumer's status action. | D-06 |
| BD4 | Installation grace counts from the **activation date**, which billing reads as the start date of the account's first billable item (with CPQ, the installation date of UC-C1). A backdated activation whose grace has already passed lapses at the next funding check. | Walix N4 |
| BD5 | Reactivation needs **available funds after the payment** (balance after the payment, minus open invoice amounts) to cover one full period (plus the unfunded window with `charge`). Not the payment amount alone. | Walix Q3 |
| BD6 | The unfunded window `[unfundedFrom, reactivation date)` follows `unfundedDaysPolicy: 'charge' \| 'waive'` (default `charge`). With `waive`, billing writes an **account no-charge window** that the engine excludes for every item, whatever the line statuses say. Item and account timelines show it with its own label ("Not charged: unfunded, waived"), so an operator does not read grace days as billed. | D-05, Walix Q4 |
| BD7 | Invoice at close is a setting: `prepaidCloseDocument: 'statement' \| 'invoice'` (default `statement`). `invoice` implies VAT at consumption, and top-ups then produce **no fiscal receipt**: the payment and its ledger transaction are the record. The same money is never on two fiscal documents. | register UC-B1 |
| BD8 | `allowFutureProcessingDates` (default `false`) is a **billing** setting and governs only billing date inputs (`asOfDate`, `receivedAt`). CPQ has its own flag (sibling spec). | Walix Q1 |
| BD9 | The funding check runs as the **last step of the scheduled Bill Run** of the organization, after the due closes, and on demand (API, CLI) with an `asOfDate`. No second cron, so closes always come first. | register UC-B3 job order |
| BD10 | The VAT category never changes amounts. It is a classification next to the rate, with organization-defined codes and localized labels. | register UC-B11 |

---

## 1. Problem Statement

Billing 2.0.0 prepaid is built for metered consumption (SPEC-002): the balance goes down, billing reports low or exhausted, and the client throttles itself. A service provider that sells a monthly service paid in advance needs more:

- **No reservation.** Only `BillingAccountBalance.balance` exists, with no reserved / available split. Nothing tells whether next month is paid.
- **No funding decision.** Nothing decides at the bill date that the next period is unpaid, no grace exists, and nothing reports a lapse. `billing.balance.low` / `exhausted` fire on thresholds only.
- **No reactivation.** Changing the cycle day of a live account bills an alignment period (`lib/accountCycle.ts:63-91`), which is the wrong outcome after a lapse.
- **Not idempotent.** `POST /api/billing/payments` gives each call a random `sourceRef` (`commands/payments.ts:274`), so posting the same payment twice records it twice. Funding a wallet takes two calls (payment, then `convert_to_topup`).
- **No fiscal invoice at close.** The close writes a non-fiscal `BillingStatement`, and the only fiscal documents are receipts on each top-up (`lib/topupReceipt.ts:70`). A market that invoices the service period at its end cannot use it.
- **One VAT dimension.** Items and invoice lines carry only `taxRate`, so two 0 % treatments (exempt and excluded) merge on the invoice and in any export.

## 2. Current state (verified 2026-12-10, main ca0df5fa)

Paths are relative to `packages/billing/src/modules/billing/`.

| Area | Today | Anchor |
|---|---|---|
| Settings | `BillingSettings`, one row per organization. Pattern: entity property, `BILLING_SETTINGS_DEFAULTS`, serializer, zod, command assign, page | `data/entities.ts:1468-1583`, `lib/billingSettings.ts:17-29,80,122`, `data/validators.ts:1140-1186`, `commands/settings.ts:33-96`, `backend/config/billing/page.tsx` |
| Prepaid close | `processPrepaidAccount` / `closePrepaidPeriod` debit charges through `applyBalanceMovement` with deterministic `sourceRef` and `metadata.bill_date`, then write a statement | `lib/prepaidPeriodClose.ts:185,385,450-462,526-557` |
| Ledger | `applyBalanceMovement`: `sourceRef` dedupe + atomic balance update. Period close and top-up capture do not take the account advisory lock | `lib/balanceLedger.ts:124-202`, `lib/accountLock.ts:23-41` |
| Payments | `billing.payments.create`, random `sourceRef`, no method field; allocation oldest-due-first under the account lock | `commands/payments.ts:245-292`, `lib/allocation.ts:471` |
| Top-up | `captureTopup` credits the wallet and writes a fiscal receipt | `lib/topupCapture.ts:47-107`, `lib/topupReceipt.ts:53-70` |
| Line status | `BillingItemStatusPeriod` (paused, suspended, grace; charge / no_charge). No account-level window | `data/entities.ts:416-463`, `lib/servicePeriods.ts:420,556,652` |
| Tax | `taxRate`, `priceBasis` on items; invoice line snapshots rate and amounts; VAT summaries by rate only | `data/entities.ts:290,296,1394-1406`, `lib/prepaidTaxPoint.ts:58-76`, `lib/pdf/invoiceModel.ts:236-250` |
| Postpaid invoice path | `buildInvoiceLinesFromItems`, `writeDraftInvoice`, `billing.invoices.post` (numbering, PDF freeze, events) | `lib/invoiceWriter.ts:97,183,247`, `commands/invoices.ts:84-275` |
| Schedules | org Bill Run registration, per-tenant jobs | `lib/billingSchedules.ts:137,154,176-233` |
| Migrations | hand-written, no snapshot in this package; latest `Migration20261208000000_billing_performance.ts` | `migrations/` |

## 3. Business rules

Money is in the account currency with 2 decimals. Proration is by calendar days, as today.

### 3.1 Reservation (UC-B2), `prepaidFundingMode = reserve`

1. **Requirement** of a period = the expected charges of that service period: the forecast of `computeRecurringLines` for the period, plus uninvoiced one-time items, plus VAT (when the tax point is consumption).
2. Each account has **at most one open reservation**, for its open period: `reserved = min(requirement, balance)`, `shortfall = requirement - reserved`, `available = balance - reserved`.
3. **Grow-only within a period.** The reservation grows when the requirement rises (an added item, an upgrade) or money arrives. It is released only at close: a pause or a downgrade frees money at settlement.
4. **Atomic increase.** A caller asks for `amount` more under the account lock. If `available >= amount`, the reservation grows and the call returns the new figures. Otherwise nothing changes and the call returns `409 { shortfall }`. The call is idempotent on `idempotencyKey`, and `release-increase` with the same key undoes it (for a caller whose own transaction failed).
5. **Preview.** For proposed item additions and endings, billing returns the new requirement and the amount still needed, without writing anything.

### 3.2 Invoice at close (UC-B1), `prepaidCloseDocument = invoice`

6. The close writes **one invoice per account and bill date** from exactly the lines it debits (service period, phase splits, proration, VAT per line). The invoice is posted at once (gap-free number, PDF), and it links to its debit transactions (and they to it).
7. The invoice is **settled from the wallet**: the debit settles the reservation, and its amount is allocated to the invoice. If the balance is below the invoice gross, the wallet goes to zero and the rest stays open (`partially_paid`). The wallet never goes negative in this mode.
8. A later payment settles the **oldest open invoice first**, then funds the wallet (rule 14).
9. A rerun for the same (account, bill date) returns the existing invoice and debits.
10. Top-ups produce no fiscal receipt in this mode (BD7). With `statement`, everything is as today.

### 3.3 Funding state (UC-B3), `prepaidFundingMode = reserve`

11. States, derived from dates and stored as a read model per account:
    - `not_started`: no billable item yet;
    - `funded`: the open period's shortfall is 0;
    - `grace`: unfunded, processing date <= `graceUntil`;
    - `lapsed`: unfunded, processing date > `graceUntil`.
12. **Renewal decision at close** (after settlement): reserve the next period. If a shortfall remains, `graceUntil = billDate + renewalGraceDays` (with 0 days the service stays on through the bill date and lapses the next day), and emit `billing.account.funding_grace_started` with `trigger: 'close'`.
13. **First activation.** The first billable item on a `not_started` account that available funds do not cover starts installation grace: `graceUntil = activation date + installationGraceDays` (BD4), `trigger: 'activation'`.
14. **Payments during grace.** A payment with `receivedAt <= graceUntil` that clears the shortfall returns the account to `funded`, keeps the bill date and emits `billing.account.funding_restored`.
15. **Funding check** (BD9): every account past `graceUntil` and still unfunded becomes `lapsed` on `graceUntil + 1 day`, and billing emits `billing.account.funding_lapsed { lapsedOn, unfundedFrom, shortfall }`. The check skips an account whose due close has not run.
16. **Late payment.** A payment with `receivedAt > graceUntil` on an account the check has not lapsed yet applies the due lapse first, then rule 18.
17. **Date bounds.** `receivedAt` and `asOfDate` must be >= the account's latest funding decision date and <= today, unless `allowFutureProcessingDates` is on (BD8).

### 3.4 Reactivation (UC-B4)

18. A payment on a `lapsed` account reactivates it when **available funds after the payment** (open invoice amounts settled first) cover one full period, plus the unfunded window with `charge` (BD5). Otherwise the account stays `lapsed` and the read model shows the amount still needed.
19. **Re-anchor.** `billCycleDay` = the payment day, `nextBillDate` = payment date + 1 cycle, the new period starts on the payment date and is reserved. No alignment stub is billed. Days 29 to 31 clamp as today.
20. **Unfunded window** `[unfundedFrom, payment date)`: with `waive`, billing writes one account no-charge window (BD6); with `charge`, those days are billed at the next close.
21. Billing emits `billing.account.funding_reactivated { restoredOn, billCycleDay, nextBillDate, unfundedFrom, waivedFrom?, waivedTo? }`.

### 3.5 Wallet payment (UC-B5)

22. One command records a payment and credits the wallet in **one transaction**: `{ accountId, amount, currencyCode, receivedAt, method, externalReference, payerName?, note? }`. Allocation order: oldest open invoice first, then the wallet, then the funding rules (14, 16, 18).
23. Unique on (organization, method, `externalReference`). A repeat with the same data returns the original (200, same id) and changes nothing. A repeat with different data is refused (409).
24. `POST /api/billing/payments` accepts the same optional `method` + `externalReference` and the same idempotency, for postpaid accounts.

### 3.6 VAT category (UC-B11)

25. Billing items get an optional `taxCategory` code (`null` = taxed at the rate, as today). The organization keeps the list of codes with localized labels in settings (for example `exempt`, `excluded`, `zero_rated`, `reverse_charge`).
26. Invoice lines snapshot the code and the label. The VAT summary (invoice page, PDF, prepaid statement, JSON) groups by (rate, category).

## 4. User stories

- **Operator** records a cash or digital payment once, and a retry with the same reference changes nothing (3.5).
- **Operator** sees Total, Reserved, Available and Shortfall on the account, and the funding state with its dates (3.1, 3.3).
- **Integrator** blocks a change that is not funded by calling the reservation increase, and quotes the amount needed from the preview (3.1).
- **Consumer module** (CPQ app subscriber) suspends and resumes service lines from the funding events (3.3, 3.4).
- **Accountant** gets one fiscal invoice per account and bill date, settled from the wallet, with exempt and excluded lines told apart (3.2, 3.6).
- **Demo operator** runs a close and the funding check on a chosen processing date (3.3, BD8).

## 5. Data models

All new tables carry `id` (uuid), `tenant_id`, `organization_id`, `created_at`, `updated_at`, `deleted_at` where the package does so today. Cross-package links are ids only. Migrations are hand-written and additive.

### 5.1 `BillingSettings` (new columns)

| Column | Type | Default |
|---|---|---|
| `prepaid_funding_mode` | text `off` \| `reserve` | `off` |
| `prepaid_close_document` | text `statement` \| `invoice` | `statement` |
| `default_renewal_grace_days` | int 0-27 | 0 |
| `default_installation_grace_days` | int 0-27 | 0 |
| `unfunded_days_policy` | text `charge` \| `waive` | `charge` |
| `allow_future_processing_dates` | boolean | false |
| `tax_categories` | jsonb `[{ code, labels: { <locale>: text } }]` | `[]` |

Validation: `prepaid_close_document = invoice` requires `prepaid_tax_point = consumption`.

### 5.2 `BillingAccount` (new columns)

`renewal_grace_days` int null, `installation_grace_days` int null (null = organization default; 0-27).

### 5.3 `BillingAccountFunding` (new, one row per prepaid account in `reserve` mode)

`account_id` (unique), `state` (`not_started` \| `funded` \| `grace` \| `lapsed`), `grace_until` date null, `unfunded_from` date null, `last_decision_date` date null, `last_trigger` text null, `last_transition_key` text null. A separate row keeps job writes from bumping the account's `updated_at` (operators edit accounts with optimistic concurrency).

### 5.4 `BillingAccountReservation` (new)

`account_id`, `period_start`, `period_end`, `requirement`, `reserved`, `status` (`open` \| `settled` \| `released`), `settled_amount`, `released_amount`, `invoice_id` null, `increases` jsonb (`[{ key, amount, reason, at, released }]`). Partial unique index: one `open` row per account.

### 5.5 `BillingAccountNoChargeWindow` (new)

`account_id`, `from_date`, `to_date`, `reason` (`unfunded_waived`), `source_ref` (unique per account). The engine adds these days to the no-charge set of every item of the account (`lib/servicePeriods.ts:556`). Item and account timelines render them with the label of BD6.

### 5.6 `BillingPayment` (new columns)

`method` text null, `external_reference` text null. Partial unique index on (`organization_id`, `method`, `external_reference`) where both are set and the row is not deleted.

### 5.7 `BillingItem` and invoice lines (new columns)

`billing_items.tax_category` text null; invoice lines `tax_category_code` text null, `tax_category_label` text null. `BillingInvoice` gets `settled_from_wallet` boolean default false; `BillingAccountTransaction` gets `invoice_id` uuid null.

## 6. API contracts

Every route exports `openApi`, authorizes with `requireFeatures`, and ships its AI tool (`mcp-tools` skill). Errors use the package's coded error shape with i18n keys in `i18n/{en,de,es,pl}.json`.

| Route | Request | Response | Feature |
|---|---|---|---|
| `POST /api/billing/wallet-payments` | `{ accountId, amount, currencyCode, receivedAt, method, externalReference, payerName?, note? }` | `200/201 { payment, transaction, allocations[], funding }`; `409 { code: 'billing.payment.reference_conflict' }`; `422` date bounds | `billing.payment.manage` |
| `POST /api/billing/payments` (existing) | + optional `method`, `externalReference` | as today; replay returns the original | unchanged |
| `GET /api/billing/accounts/{id}/funding` | none | `{ state, graceUntil, unfundedFrom, reservation: { periodStart, periodEnd, requirement, reserved, available, shortfall }, amountNeeded }` | `billing.funding.view` |
| `POST /api/billing/accounts/{id}/reservation/increase` | `{ amount, reason, idempotencyKey, onShortfall?, graceFrom? }` | `200 { reserved, available, shortfall }`; `409 { code: 'billing.reservation.insufficient_funds', shortfall }`; with `onShortfall: 'grace'` no 409: accepted short, installation grace from `graceFrom` (2026-12-21, [iteration 4](2026-12-21-walix-iteration-4-feedback.md) B4) | `billing.funding.manage` |
| `POST /api/billing/accounts/{id}/reservation/release-increase` | `{ idempotencyKey }` | `200 { reserved, available }` | `billing.funding.manage` |
| `POST /api/billing/accounts/{id}/reservation/preview` | `{ addItems[], endItems[] }` (item-create shape; `{ itemId, endDate }`) | `{ requirement, reserved, available, amountNeeded }` | `billing.funding.view` |
| `POST /api/billing/funding-check` | `{ asOfDate?, accountIds? }` | `{ lapsed, restored, skipped }` | `billing.funding.manage` |
| Settings `GET/PUT /api/billing/settings` (existing) | + 5.1 fields | + 5.1 fields | unchanged |
| Accounts / items (existing) | + 5.2 / `taxCategory` | + same | unchanged |

**CLI:** `mercato billing funding-check [--as-of YYYY-MM-DD] [--tenant] [--org]`.

**Events** (declared in `events.ts`, emitted after commit, payloads with `tenantId`, `organizationId`, `accountId`):
- `billing.account.funding_grace_started { trigger: 'close' | 'activation', triggerDate, graceUntil, requirement, reserved, shortfall }`
- `billing.account.funding_restored { restoredOn }`
- `billing.account.funding_lapsed { lapsedOn, unfundedFrom, shortfall }`
- `billing.account.funding_reactivated { restoredOn, billCycleDay, nextBillDate, unfundedFrom, waivedFrom?, waivedTo? }`

Existing events keep their payloads (`billing.invoice.posted`, `paid`, `partially_paid`, `billing.payment.created`).

**ACL** (`acl.ts`): new `billing.funding.view`, `billing.funding.manage`, granted to the roles that hold `billing.balance.view` / `billing.balance.adjust` today (`setup.ts`).

## 7. Implementation plan

Each phase is one or more atomic commits with unit tests, plus an API integration test (`__integration__/TC-BILL-0xx.spec.ts`) where a route changes. Phases 1, 2 and 3 are independent; 4 follows 3; 5 follows 3 and 4; 6 follows 5.

### Phase 1: Wallet payment (UC-B5), 2 commits
1. Migration + entity: `billing_payments.method`, `external_reference`, partial unique index. Optional fields on `billing.payments.create` with replay / conflict. Tests: replay returns the original, different data answers 409, postpaid allocation unchanged.
2. Command `billing.wallet_payments.record` + route + AI tool: payment, allocation to open invoices, credit of the rest in one transaction under the account lock; date bounds (rule 17). Tests: posting `DEMO-DIG-001` twice credits once; balances after the second call equal those after the first.

### Phase 2: VAT category (UC-B11), 2 commits
1. Settings `tax_categories`, item `tax_category` (validators, API, item form, AI tools), invoice line snapshot columns. Tests: an item without a category behaves as today.
2. VAT summary by (rate, category) in the invoice page, PDF model, prepaid statement, JSON read. Tests: an invoice with an exempt 0 % line, an excluded 0 % line and a 19 % line lists three rows.

### Phase 3: Reservation (UC-B2), 4 commits
1. Settings `prepaid_funding_mode`; entity `BillingAccountReservation` + migration; requirement forecast reused from the close engine (`computeRecurringLines`).
2. Reservation upkeep: top-up and wallet payment grow it, close settles and releases it, all under `withAccountLock` in `reserve` mode.
3. Increase / release-increase / preview routes + AI tools. Tests: two concurrent increases that together exceed `available`: exactly one succeeds.
4. UI: Total / Reserved / Available / Shortfall in `PrepaidPanel` and the account summary (i18n, loading / empty / error states).

### Phase 4: Invoice at close (UC-B1), 3 commits
1. Settings `prepaid_close_document` + validation; transaction `invoice_id`, invoice `settled_from_wallet`.
2. Close in `invoice` mode: build lines with the postpaid line builders from the charges the close debits, write and post one invoice (number, PDF, events), allocate the debit, leave any shortfall open. Rerun returns the same invoice. Tests: the reference close gives one posted, paid invoice of 79,900.00 (59,900.00 service + 20,000.00 installation with VAT 3,193.28 at 19 % included), one linked debit, the same result on a rerun.
3. Top-ups in `invoice` mode write no fiscal receipt; payments settle the oldest open invoice first.

### Phase 5: Funding state (UC-B3), 3 commits
1. Settings grace defaults, `allow_future_processing_dates`; account grace fields; entity `BillingAccountFunding`; funding read route + AI tool; events declared.
2. Renewal decision at close (rule 12) and first-activation grace (rule 13), payments during grace (rule 14). Tests: zero grace, unfunded 5 Jan close: `graceUntil` = 5 Jan; grace 3 days: `graceUntil` = 8 Jan, a payment on 7 Jan restores and keeps the 5th.
3. Funding check: last step of the scheduled run, API, CLI with `asOfDate`, idempotent per (account, transition, trigger). Tests: the 6 Jan check lapses with `lapsedOn` 6 Jan and `unfundedFrom` 5 Jan; running it twice emits one event; a backdated activation past its grace lapses at the next check (BD4).

### Phase 6: Reactivation (UC-B4), 3 commits
1. Settings `unfunded_days_policy`; entity `BillingAccountNoChargeWindow`; the engine excludes its days for every item.
2. Reactivation on payment (rule 18) with re-anchor (rule 19), window (rule 20), event (rule 21). Tests: with `waive`, 59,900 paid on 6 Jan gives period 6 Jan to 5 Feb reserved, next bill date 6 Feb, and a 6 Feb invoice of 59,900; with `charge` the payment must be 61,832.26; with 30,000 in the wallet, a payment of 40,000 reactivates (BD5).
3. Timelines: the account and item status views show the waived window with its label (BD6).

## 8. Risks

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Close, top-up and consumption write the balance without the account advisory lock today; reservation upkeep adds a second writer | High | In `reserve` mode every wallet writer (close, payment, top-up, increase) takes `withAccountLock`; `off` mode keeps today's path | Lock wait on very busy accounts; measured with the 100k perf harness before merge |
| Bill Run chunks (parallel, `finalizeLock`) gain extra writes per account | Medium | Reservation and funding rows are written inside the account SAVEPOINT; events collected and emitted after the chunk commit, as today | Longer chunks |
| Invoice mode changes the fiscal story of SPEC-002 (VAT at top-up) | Medium | Opt-in per organization; validation forces VAT at consumption; no fiscal receipt in that mode | An organization switching modes mid-life: refused while open prepaid periods exist |
| Re-anchor double-bills or skips days | High | Watermarks stay the only double-billing guard; no alignment stub; acceptance tests for waive and charge | Days 29 to 31 clamp until UC-B9 |
| Events fire twice on reruns | Medium | Transition key per (account, transition, trigger id); one event per transition | none known |
| Backdated activation lapses at once (BD4) | Low | Accepted by the business; the event carries the dates | Operator may need to raise installation grace before activating |

## Changelog

| Date | Change |
|---|---|
| 2026-12-10 | Initial spec from the Walix Phase 1 register (UC-B1, B2, B3, B4, B5, B11) with the decisions of 2026-12-10 (BD1-BD10) |
| 2026-12-10 | Phase 3 (UC-B2, wallet reservation) implemented; status row and As-built notes added |
| 2026-12-10 | Phase 4 (UC-B1, invoice at close settled from the wallet) implemented; status row and As-built notes added |
| 2026-12-10 | Phase 5 (UC-B3, funding state: renewal decision at close, grace, funding check, events) implemented; status row and As-built notes added |
| 2026-12-10 | Phase 6 (UC-B4, reactivation with re-anchor and the unfunded window) implemented, with the product decision on Q4 (charged unfunded days on their own labeled line); top-up capture and convert-to-top-up now run the payment funding rules; status Implemented |
| 2026-12-10 | API integration tests `TC-BILL-014` to `TC-BILL-019` written for Phases 1 to 6; Implementation Status and As-built notes updated |
| 2026-12-10 | Browser UI review fixes: account grace days refused out of range instead of saved as the default, translated grace-days error, `invoice_id` in the transactions list; As-built notes added |
| 2026-12-10 | UI integration tests `TC-BILL-020` to `TC-BILL-023` for the settings, account, invoice and item screens; account form keeps the edits after a refused save; Implementation Status and As-built notes updated |
| 2026-12-21 | Weekly audit: status block normalized (approval on its own line), table points to PR #177, As-built row for the later read additions of iterations 2 and 3 |

## Design addendum after impact analysis (2026-12-10)

The impact analysis (`.ai/.verification/feat-prepaid-funding-and-dated-cpq/impact.md`) found gaps. These rules complete the spec and win over the sections above where they differ.

| # | Gap | Rule |
|---|---|---|
| A1 | Posting an invoice inside a Bill Run chunk holds the organization's number counter until the chunk commits, emits events before the commit, and dates the invoice today | In `invoice` mode the close writes a **draft** in the chunk, as postpaid does. After the chunk commits, billing posts those drafts with the existing bulk post (`postDraftsInBulk`, sorted account locks) and settles them from the wallet. The invoice date is the **bill date**, also on catch-up closes. |
| A2 | Usage and manual adjustments also debit the balance, so the reservation can exceed it | Every debit clamps the open reservation in the same statement: `reserved = LEAST(reserved, balance)`. Credits (wallet payment, top-up capture, convert-to-top-up) call one `refreshReservation` under the account lock: `reserved = min(requirement, balance)`. Usage stays "never rejected" in both modes. |
| A3 | An account no-charge window cannot track what it already credited | The window excludes only days **not yet billed** (after the item's `billed_to_date`). Days already charged in advance are not credited back. Funded prepaid accounts bill in arrears (the Walix connector default), so nothing is charged ahead. Documented limitation for in-advance items. |
| A4 | Unclear whether a close charges an unfunded or lapsed account for the next period | A close always invoices the days that were charged (lapsed days carry the consumer's `no_charge` suspension). A lapsed account gets no renewal reservation and stays lapsed. |
| A5 | Re-anchor must move `lastBillDate` too | Reactivation sets `lastBillDate = payment date - 1 day`, `billCycleDay` = payment day, `nextBillDate` = payment date + 1 cycle, so the next close bills exactly one period and no alignment stub. |
| A6 | Close and reactivation already update the account row | Kept as designed: `BillingAccountFunding` is a separate row, so the daily funding check never touches the account row. Close and reactivation still bump it, as today. |
| A7 | Rule 17 vs the Bill Run's `asOfDate` (TC-CONN-001 runs a future-dated run) | Rule 17 applies to payments (`receivedAt`) and the funding check (`asOfDate`) only. The Bill Run keeps its current date rules. |
| A8 | Invariant "a prepaid account never gets a payable invoice" (`.ai/skills/billing/prepaid/SKILL.md:13`) and C-D3 "a payment that resolves to a prepaid account is `unmatched`" (`2026-11-14-billing-payments.md:35`) | Both stay true in `statement` mode. In `invoice` mode a prepaid account can hold a `partially_paid` close invoice, and only the wallet payment route (`billing.wallet_payments.record`) settles it. The CSV matcher keeps C-D3. Phase 4 updates the prepaid skill and manual. |
| A9 | The invoice page has no VAT summary today | Phase 2 adds it (new UI), next to the PDF and the JSON read. |
| A10 | Lock held for a whole chunk | `withAccountLock` taken inside a chunk is held until the chunk commits (seconds). Payments for those accounts wait. Accepted, measured with the perf harness in Phase 3. |

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| 1. Wallet payment (UC-B5) | Done | PR #177 (merged `061c4458`) | 2026-12-10 | unit tests; API integration test `TC-BILL-014` |
| 2. VAT category (UC-B11) | Done | PR #177 (merged `061c4458`) | 2026-12-10 | unit tests (`__tests__/lib/vatCategory.test.ts`, `__tests__/commands/vatCategory.test.ts`); API integration test `TC-BILL-015`; UI integration tests `TC-BILL-020` (settings editor), `TC-BILL-022` (item label, invoice VAT summary); migration `Migration20261210010000_billing_vat_category` not yet applied |
| 3. Reservation (UC-B2) | Done | PR #177 (merged `061c4458`) | 2026-12-10 | unit tests (`__tests__/lib/reservation.test.ts`, `__tests__/lib/reservationWriters.test.ts`, `__tests__/commands/reservations.test.ts`, `__tests__/migrations/billingReservation.test.ts`, `components/__tests__/ReservationPanel.test.tsx`); API integration test `TC-BILL-016`; UI integration tests `TC-BILL-020` (funding mode switch), `TC-BILL-021` (reservation panel); perf harness measurement (A10) pending; migration `Migration20261210020000_billing_reservation` not yet applied |
| 4. Invoice at close (UC-B1) | Done | PR #177 (merged `061c4458`) | 2026-12-10 | unit tests (`__tests__/lib/prepaidInvoiceAtClose.test.ts`, `__tests__/lib/closeInvoiceSettlement.test.ts`, `__tests__/lib/invoiceAtCloseSettings.test.ts`, engine wiring in `__tests__/lib/billRunEngine.test.ts`); API integration test `TC-BILL-017`; UI integration tests `TC-BILL-020` (close document option), `TC-BILL-023` (invoice VAT summary, wallet allocation link); migration `Migration20261210030000_billing_invoice_at_close` not yet applied |
| 5. Funding state (UC-B3) | Done | PR #177 (merged `061c4458`) | 2026-12-10 | unit tests (`__tests__/lib/fundingState.test.ts`, `__tests__/lib/fundingStateWiring.test.ts`, `__tests__/commands/walletPaymentsFunding.test.ts`, panel and AI tool cases); API integration test `TC-BILL-018`; UI integration tests `TC-BILL-020` (grace days, unfunded days policy, future dates), `TC-BILL-021` (grace state, amount needed, account grace override refused); migration `Migration20261210040000_billing_funding_state` not yet applied |
| 6. Reactivation (UC-B4) | Done | PR #177 (merged `061c4458`) | 2026-12-10 | unit tests (`__tests__/lib/fundingReactivation.test.ts`, `__tests__/lib/fundingReactivationWiring.test.ts`, `__tests__/subscribers/prepaidTopupFunding.test.ts`, wallet payment, convert-to-top-up, panel and AI tool cases); API integration test `TC-BILL-019`; migration `Migration20261210050000_billing_reactivation` not yet applied |

## As-built notes

| Date | Spec said | Code does | Why |
|---|---|---|---|
| 2026-12-10 | 5.6: new columns `method` and `external_reference` with a new partial unique index | Only `method` is new. The reference goes to the existing `reference` column, and idempotency uses the deterministic `source_ref` `ref:<method>:<externalReference>` on the existing unique index `billing_payments_source_ref_uq` | Same guarantee without a second unique index on the table |
| 2026-12-10 | 5.1: `allow_future_processing_dates` arrives with Phase 5 | Added in Phase 1 | Wallet payments already check `receivedAt` (rule 17), and the demo needs January dates in December |
| 2026-12-10 | 3.5 rule 22: allocation, then the wallet, then the funding rules | Allocation and wallet credit are done; the funding rules (14, 16, 18) hook in with Phases 5 and 6 | Phase order |
| 2026-12-10 | Wallet payment response `200/201` | Always 200, with `replayed: true \| false` | One success shape for the first call and its replays |
| 2026-12-10 | A payment that both settles invoices and funds the wallet | Ends with status `converted_to_topup`; the allocated part is kept in `metadata.allocated_amount` and the allocations stay on the invoices | Existing payment statuses have no mixed value |
| 2026-12-10 | 5.1 `tax_categories`: `[{ code, labels }]` | Code `[a-z][a-z0-9_]{0,31}`, unique, at most 20 entries; labels only for the invoice languages (en, es, de, pl), empty ones dropped. A label falls back to English, then to the code. `PUT` replaces the whole list | Bounded, printable on every supported document language |
| 2026-12-10 | 3.6 rule 25 (silent on removal) | Removing a code still set on a not deleted item is refused with 409 `billing.settings.error.tax_category_in_use` (`codes[]`) | No item keeps a code the organization no longer defines; posted lines keep their own snapshot anyway |
| 2026-12-10 | 3.6 rule 26: lines snapshot code and label | Bill Run lines (recurring, one-time, usage, postpaid and the prepaid close breakdown / ledger metadata) snapshot from the item; memo lines copied from the corrected invoice keep its snapshot; operator lines (`add-line`, `edit-line`) accept an optional `taxCategory`; new memo lines and top-up receipt lines have none | Every line writer covered; manual memo lines stay plain to keep the memo form unchanged |
| 2026-12-10 | 3.6 rule 26: VAT summary by (rate, category) | One helper (`lib/vatSummary.ts`) for the PDF, the invoice page and the JSON read; the prepaid statement uses the same order. Order: rate descending, the row without a category first, then categories by code. Category rows add `category` / `categoryLabel`; other rows keep today's shape. The PDF prints the label next to the rate and under the line description. The invoice JSON gains `vat_summary[]` (and `billing.get_invoice` returns it as `vatSummary`) | A document without categories reads exactly as before |
| 2026-12-10 | Unknown item code: "coded 422" | Format errors are caught by the validator (400, message `billing.item.tax_category_unknown`); a well-formed code not in the list answers 422 `billing.item.tax_category_unknown` with `taxCategory` | Same i18n key on both paths |
| 2026-12-10 | 6: items API + AI tools | No item create / update AI tool exists today; `billing.list_items` and `billing.get_invoice` describe and return the new fields, `billing.update_item_schedule` sends a partial body and leaves the category alone | No new write tool in this phase |

| 2026-12-10 | 7 Phase 3.1: requirement forecast from `computeRecurringLines` | The requirement is the forecast of the **next close's** debit, computed by the close's own engine (`collectCycleCharges`, extracted from `prepaidPeriodClose.ts`, exposed as `forecastPrepaidRequirement`): bill date = `nextBillDate`, period = the period that close charges (an opening cycle: `[billDate, next bill date - 1]`), recurring, one-time and VAT as the close computes them, plus accepted increases. `refreshReservation` keeps `requirement = max(stored, forecast)` (grow-only, rule 3) | One engine for the forecast and the debit, so the reservation matches what the close takes |
| 2026-12-10 | 3.1 rule 2: `reserved = min(requirement, balance)` | `reserved = min(requirement, max(balance, 0))`; `available = balance - reserved`; `shortfall = requirement - reserved` | A negative wallet holds nothing |
| 2026-12-10 | 3.1: when the open reservation is created | Lazily: the first credit refresh or increase opens it (`billing_account_reservations`, status `open`). The close only settles and releases: `settled_amount = min(reserved at close, charged)`, `released_amount` = the rest, status `settled`, `settled_on` = bill date, `reserved` keeps the value at close. The close does not open the next period's reservation (that is the renewal decision, Phase 5). An open row whose period no longer matches the forecast (a cycle change) is released and a new one opened | Phase scope: renewal belongs to Phase 5 |
| 2026-12-10 | 5.4: `account_id` | Column `bill_account_id` (as every other billing table), plus `organization_id`, `tenant_id`, `settled_on`, `created_at`, `updated_at`; no `deleted_at`. Unique partial index `billing_account_reservations_open_uq` on (`tenant_id`, `bill_account_id`) where `status = 'open'`. No new entry in the entity id registry (the registry test pins 19 ids). `invoice_id` exists and stays null until Phase 4 | Repository naming; rows are settled or released, never deleted |
| 2026-12-10 | 6: `GET /funding` response | Adds `mode`, `total` and `reservation.status`. In `off` mode every funding field is null. Without an open row the figures are computed (`reservation.status = 'projected'`) and nothing is written. Phase 3 sets `state` to `not_started` (no recurring or one-time item yet), `funded` (no shortfall) or null; `graceUntil` and `unfundedFrom` stay null until Phase 5; `amountNeeded` = shortfall | A read never writes; Phase 5 owns the state machine |
| 2026-12-10 | 3.1 rule 4: increase idempotent on the key | A repeat with the same key and amount returns the current figures with `replayed: true` (and `released` when the increase was released since). The same key with another amount answers 409 `billing.reservation.key_conflict`. A released key stays spent: reusing it is a replay, not a new increase. The increase grows both `requirement` and `reserved` by `amount` and is appended to `increases` | A key names one request; the money reserved for a change must survive the next refresh |
| 2026-12-21 | 3.1 rule 4: an increase is all or nothing | Opt-in `onShortfall: 'grace'` accepts a short increase and starts installation grace for a funded account (`graceOnShortIncrease`); its release ends that grace (`endGraceOfReleasedIncrease`). See [iteration 4](2026-12-21-walix-iteration-4-feedback.md) B4 | Walix Iteration #4 item 4: a service added or upgraded without the money gets installation grace instead of a refusal |
| 2026-12-10 | 6: increase `409 { shortfall }` | 409 `billing.reservation.insufficient_funds` with `shortfall = requirement + amount - balance` (what must still be paid in), plus `reserved` and `available`; nothing is written | The caller can quote the amount to pay |
| 2026-12-10 | 6: release-increase | `requirement -= amount`, `reserved = min(reserved, requirement)`, entry marked `released` with `releasedAt`. A repeat replays; an unknown key answers 404 `billing.reservation.increase_missing` | Undo exactly once |
| 2026-12-10 | Increase / release in `off` mode or on a postpaid account (silent) | 409 `billing.reservation.mode_off` and 409 `billing.reservation.not_prepaid`; a missing account answers 404 `billing.reservation.account_missing` | Explicit refusal instead of a silent no-op |
| 2026-12-10 | 6: preview `{ requirement, reserved, available, amountNeeded }` | Works in `off` mode too and never writes. Adds `periodStart`, `periodEnd`, `requirementIncrease` and `total`; `requirement` is grow-only like the stored one; `amountNeeded = max(0, requirement - balance)`. Added items take the item-create shape without phases; usage items add nothing; an unknown `endItems[].itemId` answers 404 `billing.reservation.item_missing` | The integrator can price a change before the organization switches modes |
| 2026-12-10 | A2: credits that refresh (wallet payment, top-up capture, convert-to-top-up) | Also a positive manual balance adjustment. `captureTopup` takes the lock and refreshes for the three listed credit paths (the lock is re-entrant inside the wallet payment's lock). Manual adjustments run under `withAccountLock` in `reserve` mode and clamp when negative | Every credit path keeps the reservation in step |
| 2026-12-10 | 8 Risks: every wallet writer takes `withAccountLock` | Usage consumption clamps in the same statement (`BALANCE_MOVE_WITH_RESERVATION_CLAMP_SQL`) but takes no account lock. The close takes the lock with `lockAccountInTransaction` inside the chunk savepoint, then the balance row `FOR UPDATE`, then reads the reservation. Lock order everywhere: advisory lock, balance row, reservation row | Usage is high volume and never rejected; the single statement keeps A2 atomic without the lock |
| 2026-12-10 | BD1: switching the mode (silent) | Switching from `reserve` to `off` releases every open reservation of the organization in the settings command (status `released`, `released_amount = reserved`). Switching on writes nothing; reservations open lazily | `off` must hold no money |
| 2026-12-10 | 7 Phase 3.4: UI in `PrepaidPanel` and the account summary | Read-only `ReservationPanel` inside `PrepaidPanel` only, with loading, error (retry) and not-started states; hidden on 403, 404, 409 or in `off` mode. The settings page gets the funding mode switch. No i18n keys for the reservation error codes (no UI shows them, as in Phase 1) | The account summary cards show the balance only; the prepaid panel is where the wallet lives |
| 2026-12-10 | 5 ACL: roles that hold `billing.balance.view` / `billing.balance.adjust` | `billing_finance_user` gets `billing.funding.view` (it holds `balance.view`, not `balance.adjust`); `billing_admin` gets both through `ALL_BILLING_FEATURES`; admin has the wildcard | As specified |
| 2026-12-10 | Integration test (TC-BILL) for the reservation routes | Not written in this phase: covered by unit tests, including two concurrent increases (exactly one succeeds), the A2 clamp, idempotency and the `off` mode no-op | Written later: `TC-BILL-016` (see the integration tests row at the end) |
| 2026-12-10 | 3.2 rule 6: the invoice links to its debit transactions | ONE wallet debit per invoice, not one per line: new ledger type `invoice`, `invoice_id` = the invoice, `source_ref = close-invoice-{billDate}`, amount `-min(gross, max(balance, 0))`. The lines, their VAT and their category live on the invoice; the debit metadata keeps `bill_date`, `invoice_gross`, `invoice_net`, `open_after_debit`. No per-line debits and no statement in this mode | Rule 7 caps what leaves the wallet at the balance, which a set of per-line debits cannot do; matches the Phase 4 test ("one linked debit") |
| 2026-12-10 | 3.2 rule 7: the debit amount is allocated to the invoice | New allocation source type `wallet` (`source_id` = the debit transaction). It counts as paid in the receivable recompute, like a payment. It is written by the post only: `billing.payments.unallocate` refuses it (409 `billing.allocation.wallet_settlement`) because the money already left the wallet. Payment events (`billing.payment.allocated`) are not emitted for it; `billing.invoice.paid` / `partially_paid` are | Allocation rows keep `paid_total` recomputable when a later payment settles the rest |
| 2026-12-10 | A1: drafts in the chunk, bulk post after the commit | The close writes the draft (`settled_from_wallet = true`) and the debit inside the account savepoint and returns the draft; the engine posts the chunk's drafts after the commit and after the chunk's events (`lib/closeInvoices.ts` → `postDraftsInBulk`, batches of 100, bill date then id). `postDraftsInBulk` and `billing.invoices.post` date a `settled_from_wallet` invoice at its bill date (one number claim per issue date, in posting order) and allocate its debit in the same transaction; any other invoice posts exactly as before | One rule for the scheduled post and for a leftover draft posted later |
| 2026-12-10 | A1 (silent on failure) | Missing seller details, a command interceptor on `billing.invoices.post`, or a failed bulk transaction leave the drafts as drafts of the run (logged, never fails the committed run). The run's "post drafts" action (or a single post) then posts them with the bill date and the wallet settlement | Same fallback as postpaid drafts; nothing is lost |
| 2026-12-10 | BD7 / 5.1: `invoice` requires `prepaid_tax_point = consumption` | Checked by the settings command on the values after the update (422 `billing.settings.error.close_document_needs_consumption`, also when moving VAT back to top-up). The close and the top-up capture use the effective value (`closeDocumentOf`): a stored `invoice` with VAT at top-up reads as `statement`. The settings page disables the invoice option until VAT is at billing. Column with a check constraint | A fiscal invoice is never written over VAT-inclusive top-up money |
| 2026-12-10 | 3.2 (silent on locking when the funding mode is `off`) | A real close in `invoice` mode takes the account lock and the balance row (`FOR UPDATE`) whatever the funding mode, held to the chunk commit (A10). `invoice` mode does not require `reserve`; with `reserve` the debit also clamps and settles the reservation, which records `invoice_id` | The debit cap reads the balance; it must not move under it |
| 2026-12-10 | 3.2 rule 9: a rerun returns the existing invoice and debits | A bill date that already has its (non-test) invoice returns it and its debit (cycle status `skipped_existing`); a draft still unposted is posted again. If the rerun charges a line the invoice does not carry (item, service period), the account fails with an error instead of advancing past it | Fail closed: never charge twice, never skip a charge silently |
| 2026-12-10 | 3.2 (silent on the outcome) | Cycle status `invoiced` with `invoice_id` and `total_debit` = what left the wallet; the account outcome's `draftInvoiceId` is its last close invoice; the run summary counts the invoices in `drafts_created`. Test and dry runs preview the charge and write nothing (no TEST invoice), like the statement path | Existing summary keys, no new contract |
| 2026-12-10 | 3.2 (silent on the due date) | Due date = issue date (the bill date) + the account's payment terms, as for any posted invoice | Smallest change; a fully settled invoice is paid anyway |
| 2026-12-10 | 3.2 rule 10 / BD7: top-ups write no receipt | Every capture path (gateway capture, convert-to-top-up, wallet payment) skips the receipt in `invoice` mode; the top-up's `receipt_invoice_id` stays null and the gateway subscriber emits no receipt `billing.invoice.posted` (`kind: prepaid_topup`) | The same money is never on two fiscal documents |
| 2026-12-10 | 3.2 rule 8 / 7 Phase 4.3: payments settle the oldest open invoice first | Already done by Phase 1 (`billing.wallet_payments.record` → `applyAccountCredit`); Phase 4 adds the test: a `partially_paid` close invoice is paid first, the rest funds the wallet | No code change needed |
| 2026-12-10 | A8: only the wallet payment route settles the open close invoice | The CSV matcher keeps C-D3 (unchanged). No extra guard is added on manual allocation of a payment that an operator assigned to a prepaid account | No new refusal without a reported need |
| 2026-12-10 | 8 Risks: switching modes refused while open prepaid periods exist | Not implemented: a switch applies from the next close (each bill date is closed with the mode in force when it runs) | Every prepaid account always has an open period, so the refusal would block the switch entirely; recorded for review |
| 2026-12-10 | Integration test (TC-BILL) for the close invoice | Not written in this phase: covered by unit tests (reference 79,900.00 close, partial wallet, empty and negative wallet, rerun, mismatch rerun, reservation settlement, bulk and single post, wallet payment, refusal of unallocate, settings validation, no receipt) | Written later: `TC-BILL-017` |
| 2026-12-10 | 5.3: `account_id` (unique) | Table `billing_account_funding`, column `bill_account_id`, unique index `billing_account_funding_account_uq` on (`tenant_id`, `bill_account_id`), plus `organization_id`, `created_at`, `updated_at`; no `deleted_at`. `last_trigger` is `close`, `activation`, `payment` or `funding_check`. No entry in the entity id registry (as Phase 3) | Repository naming; one row per account, never deleted |
| 2026-12-10 | 5.1 / 5.2: grace days 0-27 | Organization defaults `default_renewal_grace_days`, `default_installation_grace_days` (default 0, DB check 0-27); account `renewal_grace_days`, `installation_grace_days` (null = default, zod 0-27). Settings page shows the defaults while funds are reserved; the account form shows both fields on prepaid accounts | As specified |
| 2026-12-10 | 3.3 rule 13 (silent on when the activation is decided) | The activation decision is taken by the first decision point that sees the account: the start of its first real close in `reserve` mode, or the funding check. Only an account that was never closed (`last_bill_date` null) and has no decision yet is eligible; the activation date is the earliest `bill_start_date` of its recurring and one-time items and must be <= the processing date. Covered: `funded` (no event); short: `grace`, `graceUntil = activation date + installation grace days`, `unfundedFrom` = activation date | An account billed before the organization switched to `reserve` gets its first decision at its next close (rule 12), so switching modes never lapses old accounts at once |
| 2026-12-10 | 3.3 rule 12 (silent on an account already in grace, and on catch-up) | The renewal decision runs after every closed cycle of a real close in `reserve` mode, after the account moved to the next bill date, under the account lock in the chunk savepoint. `lapsed`: nothing (A4). `grace` with `graceUntil` before the bill date: nothing, no reservation (the lapse is the funding check's, rule 15; the close never emits a lapse). `grace` still running: the next period is reserved; covered = `funded` with `funding_restored` (`restoredOn` = bill date), short = the running grace is kept (no second event). Otherwise covered = `funded`, short = renewal grace. In a catch-up, the reservation a renewal opens is the one the next cycle settles | One state machine for every close; no reservation for a period the account will not get |
| 2026-12-10 | 3.3 rule 12: `graceUntil = billDate + renewalGraceDays` | As specified: `unfundedFrom` = bill date; with 0 days `graceUntil` = bill date and the check lapses the account on the next day (`lapsedOn = graceUntil + 1`) | As specified |
| 2026-12-10 | 3.3 rules 14, 16 (silent on which credits) | Evaluated by the wallet payment (`billing.wallet_payments.record`) under its account lock: rule 17 and the due lapse (rule 16, shortfall as it was before the payment) BEFORE anything is written; the restore (rule 14, `restoredOn` = `receivedAt`) after the credit. Other credit paths (gateway top-up, convert-to-top-up, manual adjustment) do not decide; the next funding check restores such an account (`restoredOn` = its `asOfDate`) before judging a lapse | The wallet payment is the operator path with a `receivedAt`; the check catches every other credit |
| 2026-12-10 | Phase 6 seam | `fundingAfterPayment` keeps a `lapsed` account lapsed and marks where rule 18 (reactivation with re-anchor) hooks in; `funding_reactivated` is not declared yet | Phase scope |
| 2026-12-10 | 3.3 rule 17 for the funding check | `asOfDate` after today without `allowFutureProcessingDates`: 422 for the whole check. `asOfDate` before an account's `last_decision_date`: that account is skipped (`before_last_decision`), not the whole check. A payment before it answers 422 `billing.funding.date_before_decision`. `last_decision_date` = activation date, renewal bill date (funded or grace), `restoredOn` or `lapsedOn`. No i18n key for the new code (no UI shows it, as Phase 1) | One account's history must not block the organization's check |
| 2026-12-10 | 3.3 rule 15 (silent on which accounts the check reads) | Candidates: accounts in `grace`, and never-closed prepaid accounts with a started billable item and no decision. `funded` and `lapsed` accounts are not re-evaluated. Skipped: an account whose close is due (`next_bill_date <= asOfDate`, `close_due`) and rule 17 above. Chunks of 100 accounts, one transaction per chunk, one savepoint and account lock per account (A10); a failing account is counted `failed`, its writes and events are dropped, the others go on; events go out after the chunk commits | Bounded work per day; a lapse never precedes its close |
| 2026-12-10 | 6: funding check `{ lapsed, restored, skipped }` | `{ mode, asOfDate, checked, lapsed, restored, graceStarted, skipped, failed, details[] }` (counts; `details` lists skipped and failed accounts with the reason, at most 200). In `off` mode 200 with `mode: off` and every count 0, nothing read or written. Command `billing.funding.check`; AI tool `billing.run_funding_check` (mutation, approval card) in the funding pack | Counts stay small for 100k accounts; `off` is a no-op, not an error |
| 2026-12-10 | BD9: last step of the scheduled Bill Run | `runScheduledBillRun` runs the check for the run's as-of day after the run, also when the day's run already happened (a retried job; the check is idempotent). A failing check is logged and never fails the run; the outcome carries `funding` only in `reserve` mode, so `off` outcomes are unchanged. Manual Bill Runs do not run it (API, CLI `mercato billing funding-check [--as-of] [--tenant] [--org]`, AI tool) | No second cron (BD9) |
| 2026-12-10 | Risks: one event per (account, transition, trigger id) | `last_transition_key` = `grace:<trigger>:<date>`, `restored:<trigger>:<date>` or `lapsed:<trigger>:<lapsedOn>`; a transition whose key is already recorded emits nothing. Reruns also find the state already moved, so a second check emits nothing | Two guards, one per cause |
| 2026-12-10 | 6: event payloads | As specified, with `tenantId`, `organizationId`, `accountId`. Declared as lifecycle events with `clientBroadcast`; the close returns them with its statement events (emitted after the chunk commit), the wallet payment and the check emit them after their commits, persistent | Same path as the other prepaid events |
| 2026-12-10 | 6: `GET funding` returns full state | Adds `lastDecisionDate`. With a stored decision: `state`, `graceUntil`, `unfundedFrom` from the row and `amountNeeded` = the reservation shortfall. The state is the stored one: an account past `graceUntil` reads `grace` until the check lapses it. Without a decision, Phase 3's derivation (`not_started`, `funded`, or null) | A read never writes |
| 2026-12-10 | 6: wallet payment response `funding` | `funding: { state, graceUntil, unfundedFrom }` only in `reserve` mode once the account has a decision; absent otherwise and on a replay | `off` responses unchanged |
| 2026-12-10 | 7 Phase 5: UI | `ReservationPanel` shows the state (Funded, Grace, Lapsed), "Grace until", "Unfunded since" and "Amount needed" | As specified |
| 2026-12-10 | Integration test (TC-BILL) for the funding check | Not written in this phase: covered by unit tests (zero grace, 3-day grace, payment on 7 Jan restores and keeps the 5th, 6 Jan check lapses with `lapsedOn` 6 Jan and `unfundedFrom` 5 Jan, rerun emits once, backdated activation lapses at the next check, A4, events after the commit, `off` mode) | Written later: `TC-BILL-018` |
| 2026-12-10 | Phase 6 seam (Phase 5 note above) | Implemented: `fundingAfterPayment` on a `lapsed` account calls `reactivateOnPayment` (`lib/fundingState.ts`); `billing.account.funding_reactivated` is declared | Phase 6 |
| 2026-12-10 | Product decision Q4 (2026-12-10, product owner): with `charge`, the unfunded days appear on the invoice as a separate, clearly labeled line, not merged into the recurring line | The window is stored with reason `unfunded_charged`; the engine splits its days into their own line (`RecurringLine.unfundedWindow`), never grouped with the next line (also not with phases). Description `<item>: Unfunded days, charged · <from> - <to>` in the invoice language (key `billing.funding.window.charged_line`, en / de / es / pl); line metadata `unfunded_window { from_date, to_date, policy: 'charge' }`. Each line is rounded on its own | Product decision; the spec said only "billed at the next close" |
| 2026-12-10 | 5.5: `BillingAccountNoChargeWindow` with `account_id`, reason `unfunded_waived` | Table `billing_account_no_charge_windows`, column `bill_account_id`, plus `organization_id`, `tenant_id`, `created_at`, `updated_at`; no `deleted_at`. Reason `unfunded_waived` (excluded for every recurring item) or `unfunded_charged` (Q4 line). `source_ref = unfunded:<unfundedFrom>`, unique index `billing_account_no_charge_windows_ref_uq` on (`tenant_id`, `bill_account_id`, `source_ref`): one window per unfunded episode. Rows are never edited or deleted. No entry in the entity id registry (as Phases 3 and 5) | Repository naming; the charged window needs its dates for the label |
| 2026-12-10 | 3.4 rule 18 / BD5: available funds after the payment | `funds = balance after the credit - outstanding of the account's posted and partially paid invoices and debit memos` (`getPostpaidOutstanding`). The open reservation of the lapsed period does not reduce it: the reactivation releases it and opens the new one. The requirement is the forecast of the next close after the re-anchor, computed by the close's own engine with the window (`quoteReactivation` → `forecastPrepaidRequirement`): one full period, plus the unbilled window days with `charge`, plus pending one-time items and VAT at consumption, exactly what that close will debit | One engine for the quote and the debit (as the Phase 3 reservation) |
| 2026-12-10 | 3.4 rule 18 (silent on the consumer's suspension) | The quote treats every status period still open on the payment day as ending the day before (one starting that day is ignored), because the consumer resumes the lines on `funding_reactivated`. So a suspension the consumer has not ended yet never shrinks the amount to pay. The new reservation keeps that quoted requirement (`refreshReservation(..., { minRequirement })`) | Otherwise a suspended account would reactivate for almost nothing |
| 2026-12-10 | 3.4 rule 19 / A5: re-anchor | As specified: `billCycleDay` = the payment day in the stored shape (`cycleDayOf`), `nextBillDate = shiftCycles(payment date, 1)`, `lastBillDate` = payment date - 1; 29 to 31 clamp (31 Jan: next 28 Feb, then 31 Mar). A payment dated inside a period a later close already billed (a backdated payment entered after the next close of the lapsed account) starts the new period the day after that close's `lastBillDate` | Never re-open a closed period |
| 2026-12-10 | 3.4 rule 20 + A3 | The engine applies the windows in the charge path only, after the item's `billed_to_date`: billed days are never credited back. The close and the forecast read the windows in `reserve` mode only (every close mode, so test and dry runs agree); after a switch to `off` they are ignored, so `off` reads and bills exactly as before | A3; `off` unchanged |
| 2026-12-10 | 3.4 rule 21 | Payload as specified plus `tenantId`, `organizationId`, `accountId`; `waivedFrom` / `waivedTo` only with `waive`. Transition key `reactivated:payment:<restoredOn>`, `lastTrigger = payment`, `lastDecisionDate = restoredOn`. The state becomes `funded` with `graceUntil` / `unfundedFrom` cleared. A replayed wallet payment returns before any decision, so nothing is emitted twice | Same guards as Phase 5 |
| 2026-12-10 | 3.3 rules 14, 16 / 3.4 rule 18 (Phase 5 note: only the wallet payment decides) | Every credit the spec counts as a payment now decides, under the account lock, with events after the commit: the wallet payment (as before), the gateway top-up capture (`prepaid-topup-captured`, dated today) and convert-to-top-up (dated at the payment's `receivedAt`). `captureTopup` runs the same hooks (`fundingBeforePayment` non strict, then `fundingAfterPayment`) and returns `fundingEvents`; the wallet payment passes `funding: false`, so the hooks never run twice. For these two paths a date before the latest decision is moved to that decision day instead of refused (the money already arrived). Manual balance adjustments are not payments: they still only refresh the reservation; a lapsed account credited that way stays lapsed until a payment (the funding check does not re-evaluate lapsed accounts) | Closes the Phase 5 gap |
| 2026-12-10 | 6: `GET funding` for a lapsed account (rule 18: the read model shows the amount still needed) | Adds `reactivation` (lapsed only, else null): `{ reactivationDate, policy, billCycleDay, nextBillDate, periodStart, periodEnd, unfundedFrom, window, requirement, funds, amountNeeded }`, quoted for today, or the latest decision day when that is later (demo dates). `amountNeeded` of a lapsed account is the reactivation amount (before: the old period's shortfall). Adds `unfundedWindows[] { from, to, reason }` for every state. The wallet payment response's `funding` adds `reactivated { restoredOn, billCycleDay, nextBillDate }` or, when still lapsed, `amountNeeded` | A read never writes |
| 2026-12-10 | 5.1 `unfunded_days_policy` (silent on an account override) | Organization setting only (default `charge`, DB check), on the settings page next to the grace days while funds are reserved; no account field | 5.2 lists no override |
| 2026-12-10 | 7 Phase 6.3: account and item status views show the waived window (BD6) | `ReservationPanel` lists the account's windows (`Not charged: unfunded, waived` / `Charged: unfunded days`) and, for a lapsed account, "To reactivate: pay X: new period A - B, next bill date C". The item status card lists the account's windows under its status periods (read from `GET funding`, hidden without the feature, in `off` mode or on a postpaid account); they are not rows of the item status table | The window is an account fact, not an item status period |
| 2026-12-10 | A3: no-charge window and in-advance items | As documented: an in-advance item already charged for the window keeps that charge; only its unbilled days follow the window | Documented limitation |
| 2026-12-10 | Integration test (TC-BILL) for reactivation | Not written in this phase: covered by unit tests (spec numbers with `waive` and `charge`, BD5 existing balance, open invoices, payment too small, A3, A5, 29 to 31 clamps, separate labeled line, event once after commit, replay, top-up capture and convert-to-top-up, `off` mode) | Written later: `TC-BILL-019` |
| 2026-12-10 | 7: an API integration test per phase (`__integration__/TC-BILL-0xx.spec.ts`) | Written after Phase 6, against the real database through the API (shared fixtures in `__integration__/prepaidFixtures.ts`): `TC-BILL-014` wallet payment (one step credit, replay, 409 reference conflict, method in the key, 422 future date, postpaid refusal and the idempotent `POST /api/billing/payments`); `TC-BILL-015` VAT category (settings labels, 422 unknown / 400 malformed code, TEST draft lines and `vat_summary` with three rows, 409 code in use); `TC-BILL-016` reservation (funding read, increase, replay, key conflict, 409 insufficient funds with shortfall 30, release once, two concurrent increases with exactly one winner, preview without writes, 404 unknown item, not prepaid, `off` mode); `TC-BILL-017` invoice at close (422 without VAT at consumption, the 79,900.00 reference close posted at the bill date and paid by one linked wallet debit, rerun writes nothing, short wallet `partially_paid`, a later payment settles it first, no receipt); `TC-BILL-018` funding state (422 future check without the flag, 3-day grace and restore on 7 Jan keeping the 5th, lapse on 9 Jan once, 422 payment before the decision, zero grace, installation grace, backdated activation); `TC-BILL-019` reactivation with the worked numbers (`waive` 59,900 on 6 Jan and a 6 Feb close of 59,900; `charge` 59,900 leaves 1,932.26 needed, the second payment reactivates, 6 Feb close of 61,832.26 with the unfunded day on its own line). Processing dates in January use `allowFutureProcessingDates` and a future Bill Run `asOfDate`. The `billing.account.funding_*` events are not asserted: no API exposes emitted events, so the tests pin their effects (state, dates, check counts) | Integration coverage; the events stay covered by the unit tests |
| 2026-12-10 | BD4: "a backdated activation whose grace has already passed lapses at the next funding check" | The first check that sees the account starts the installation grace and lapses it in the same run (`graceStarted: 1`, `lapsed: 1`, decision date `graceUntil + 1`); pinned by `TC-BILL-018` | Matches the rule: that check is the next one after the activation |
| 2026-12-10 | 5.7: `BillingAccountTransaction.invoice_id` | Stored, but `GET /api/billing/transactions` does not return the column; the link is readable through the debit's `metadata.invoice_id` and the invoice's `wallet` allocation (`source_id` = the debit), which `TC-BILL-017` asserts | The list projection was not extended; no API contract named the field |
| 2026-12-10 | 5.7: `BillingAccountTransaction.invoice_id` (note above: not returned) | `GET /api/billing/transactions` now returns `invoice_id` (nullable uuid) in each item and in its OpenAPI list schema; additive, `TC-BILL-017` asserts it on the close debit | Browser UI review: the stored link should be readable without `metadata` |
| 2026-12-10 | 5.2 / BD3: account grace days 0-27, blank = organization default | The account create and edit forms send the value as entered (blank stays null); the validator refuses anything outside 0-27 with the i18n key `billing.validation.grace_days_range`, shown translated next to the field label. Before, the form turned an out-of-range value into null and saved it with a success message | Browser UI review: an operator typing 30 silently lost the override |
| 2026-12-10 | 7: integration tests, browser screens | UI integration tests written after the browser review, data set up through the API and asserted in the browser (`__integration__/uiHelpers.ts`): `TC-BILL-020` billing settings page (future dates switch, a VAT category with labels saved and reloaded, invoice close document disabled until VAT at billing, grace days and unfunded days policy only in reserve mode, 28 refused with the localized message and nothing saved); `TC-BILL-021` account page in reserve mode (reservation panel Funded with reserved / available / shortfall, Grace after a short close and after the funding check as of 3 Jan with the amount needed, account grace override 30 refused); `TC-BILL-022` item page shows the VAT category label, invoice VAT summary one row per rate and category; `TC-BILL-023` posted invoice at close: VAT summary by rate and the Wallet allocation linking to its debit. Each spec that changes organization settings holds the organization settings lock and restores them | Integration coverage of the screens checked by hand in the review |
| 2026-12-10 | 5.2 / BD3: a refused account save keeps what the operator typed | `TC-BILL-021` found that the account form reset itself to the stored row on every page re-render (its reset effect depended on the `initial` object, which the page rebuilds on each render), so after the 0-27 refusal the field was blank again. The form now resets only when the content of its initial values changes (`accountFormResetKey`, unit test in `__tests__/lib/accountRowGraceDays.test.ts`) | Bug fix; the refused value and the other edits stay in the form |
| 2026-12-15 | Later read additions (no rule change) | `GET /api/billing/accounts` gained `fundingState`, `hasShortfall`, `suspended` and `needsAttention` filters and funding columns ([Walix iteration 2](2026-12-15-walix-iteration-2-feedback.md), B1, `lib/accountIssues.ts`); `GET /api/billing/accounts/{id}/funding` gained `graceDaysLeft` and `expectedGraceUntil`, and the account summary `prepaid.grace` ([Walix iteration 3](2026-12-15-walix-iteration-3-feedback.md), B1 to B3, `lib/fundingState.ts`, `lib/accountSummary.ts`) | Operator feedback; additive, display only |
