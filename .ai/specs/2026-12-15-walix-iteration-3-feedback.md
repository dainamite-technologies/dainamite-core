# Walix Iteration #3 feedback: grace visibility, funding label, customer Billing tab

**Date**: 2026-12-15
**Status**: Implemented
**Approval**: user, 2026-12-15 (`/implement-spec` after the approval request), including D1
**Last synced with code**: 2026-12-21, main
**Packages**: `@dainamite/billing` (B1 to B4), `@dainamite/cpq` (C1)
**Source**: Google Doc "261212 Walix Initial Build Feedback", tab "261215 Iteration #3", items 2, 3, 5, 7, 8
**Related**: [iteration 2](2026-12-15-walix-iteration-2-feedback.md), [prepaid funding lifecycle](2026-12-10-billing-prepaid-funding-lifecycle.md)

## TLDR

Operators cannot see an account's grace periods, how many grace days are left, or
that an "Active" account or subscription is in grace. A customer's invoices and
payments are also missing from the customer page. All changes are additive: no
schema change, migration, event or ACL feature.

| # | Doc item | Package | Change |
|---|---|---|---|
| B1 | 2 | billing | Account Overview shows installation and renewal grace, and whether each is the organization default |
| B2 | 3 | billing | Reservation panel shows the days left next to "Grace until" |
| B3 | 5 (review) | billing | Account header shows a funding label when the account is in grace or lapsed |
| B4 | 8 | billing | Customer tab "Billing accounts" becomes "Billing" with summary cards and sub-tabs Billing accounts, Invoices, Payments |
| C1 | 7 (review) | cpq | Subscription header shows how many items are in grace, suspended or paused |

Items 1, 4 and 6 are marked done in Walix and need nothing here.

## Decisions

| # | Decision | Source |
|---|---|---|
| D1 (item 3) | Before grace starts, the panel shows the expected end: "Grace until 17 Dec 2026 (expected)". Without it, the screen in the doc ("Not funded / Not reserved yet") would not change, because billing sets "Grace until" only at the first close or funding check | Recommendation, approved with the spec on 2026-12-15 |
| D2 (item 5) | Add the funding label to the billing account header | User, 2026-12-15 |
| D3 (item 7) | Keep the subscription status and add the item label | User, 2026-12-15 ("ok" to the proposal) |
| D4 (item 7) | The label appears in the subscription header and on the customer's Inventory tab, which already loads the items. Not in the full inventory list, which needs an extra query per page | Recommendation, with D3 |
| D5 (item 8) | The Billing tab has summary cards above the sub-tabs, as Inventory does | User, 2026-12-15 |

## Review of items 5 and 7

**Item 5: correct.** The green "Active" tag is `is_active` (the account is open).
Funding is a separate state. The accounts list already shows it (iteration 2, B1),
but the account page shows it only on the Balance & top-ups tab. B3 closes that gap.

**Item 7: correct, but the reason given in the doc is only partly right.**

- Right: a subscription-wide resume also resumes items stopped for other reasons
  (`alsoResumedItemNames`).
- Not right for grace: CPQ allows item actions while the subscription is `active`
  **or `grace`** (`cpqInventoryService.ts`, `subscription_not_running`). Only
  `paused` and `suspended` block them.
- Missing from the answer: Amend, Renew and Cancel are refused while the
  subscription is in `grace` (`cpqQuotingService.ts` accepts only `active` or
  `suspended`). Moving the whole subscription to grace would stop plan changes.

So the subscription status stays as it is, and C1 only adds a label.

## Proposed Solution

### B1. Grace periods on the account Overview

- Two fields for prepaid accounts: "Installation grace: 2 days (organization
  default)" and "Renewal grace: 6 days". Hidden when `prepaidFundingMode = off`,
  where grace has no effect.
- The server resolves the values with the existing `resolveGraceDays`. The page must
  not read billing settings: operators may lack `billing.settings.view`, and the call
  would show an "Access denied" toast.
- The Overview and the summary cards share one `/summary` request.

### B2. Days left in the Reservation panel

- "Grace until 21 Dec 2026 · 6 days left". `graceUntil` is the last day of service,
  so that day reads "last day". A later day reads "grace ended" until the funding
  check lapses the account.
- The server counts the days from the UTC day, as the funding check does, so the
  panel and the lapse agree. In Colombia the count therefore changes at 19:00 local time.
- The expected date (D1) is the first billable item's start date plus the installation
  grace. It appears only for an account that was never closed,
  has a billable item and is not funded. It is display only and stores nothing.

### B3. Funding label in the account header

- `grace`: warning tag "Grace until {date}". `lapsed`: error tag "Lapsed since
  {date}", where the date is the day after `grace_until`. No tag for other states.
- The label does not say "Suspended" as the doc suggests. Billing never suspends a
  line; the consuming app does.
- It uses `funding_state` and `grace_until`, which the account row already carries.
  `PrepaidPanel` must tell the page to reload after a top-up or adjustment, or the
  tag goes stale.

### B4. Customer "Billing" tab

- The change applies to both person and company pages. The widget id, `groupId`
  (`billing-accounts`, used in `?tab=` links) and position stay the same. Only the
  label and content change.
- Invoices and Payments reuse `InvoicesTable` and `PaymentsTable` with a new customer
  filter, across all of the customer's accounts, with the Account column visible.
- A sub-tab is hidden without `billing.invoice.view` or `billing.payment.view`, and
  its route is then not called. Tables load when first opened.
- Each sub-tab shows its record count.
- Four summary cards, each hidden when it does not apply:

  | Card | Value |
  |---|---|
  | Active accounts | Number of active accounts |
  | Prepaid balance | Sum of the prepaid balances. Hidden without prepaid accounts |
  | Balance due | Sum of open invoices over all accounts, with the overdue part in red below it |
  | Needs attention | Accounts with a shortfall, in grace, lapsed, with a suspended item or overdue (the same rule as the accounts list filter) |

- Amounts are never added across currencies. A card shows one line per currency.
- Cards and counts come from one request to a new summary route, so the tab does not
  call the per-account summary for each account. If it fails, the cards are hidden and
  the sub-tabs still work.
- Payments not yet matched to an account do not appear, because they have no customer.

### C1. Item status label in the subscription header

- Next to the status tag: "1 of 1 items in grace period", with one tag per stop status
  (grace, suspended, paused). Shown only when the items' status differs from the
  subscription's.
- Counts top-level items. A child item counts only when its parent is not in the same
  status, so a bundle is not counted several times.
- Computed from the items the page already loads, in one pure helper.

## Data Models

No entity change and no migration. B4's customer filter uses the existing indexes on
`billing_accounts (organization, tenant, customer)` and on the account column of
invoices and payments.

## API Contracts

All changes are additive: new response fields, optional filters and one new read route.
Existing routes keep their required features.

| Route | Change | AI tool |
|---|---|---|
| `GET /api/billing/accounts/{id}/summary` | `prepaid.grace`: `{ installation_days, installation_source, renewal_days, renewal_source }`, source `account` or `organization`; null in `off` mode | `billing.get_account`: description |
| `GET /api/billing/accounts/{id}/funding` | `graceDaysLeft` (number or null); `expectedGraceUntil` (date or null) | `billing.get_account_funding`: description |
| `GET /api/billing/invoices` | `customerId`, `customerKind` filters | `billing.list_invoices`: same inputs |
| `GET /api/billing/payments` | `customerId`, `customerKind` filters | `billing.list_payments`: same inputs |
| `GET /api/billing/customers/{id}/summary?customerKind=` (new, `billing.account.view`) | `{ accounts: { total, active, needs_attention }, totals: [{ currency_code, prepaid_balance, balance_due, overdue_amount }], invoice_count, payment_count }` | New `billing.get_customer_summary` |

`customerKind` without `customerId` returns 400. The filter is scoped by tenant and
organization like the rest of each query.

The summary route runs a fixed number of grouped queries and excludes deleted accounts
and test-run documents. `prepaid_balance` is null for a currency without prepaid
accounts. `invoice_count` and `payment_count` are null when the caller lacks
`billing.invoice.view` or `billing.payment.view`. A customer without accounts gets
zeros and an empty `totals`.

## Implementation Plan

1. **Grace and funding (B1, B2, B3)**: API fields, Overview, panel, header tag.
   Unit tests: default and own value, 0 days, `off` mode, days left before / on / after
   the last day, expected date, header tag per state, reload after a top-up.
2. **Customer Billing tab (B4)**: route filters, summary route, AI tools, cards,
   sub-tabs. Unit tests: filters and tenant scope, totals in two currencies, needs
   attention, counts without the feature, hidden sub-tabs. Integration test: a customer
   with two accounts sees correct cards and both accounts' invoices and payments, and no other customer's.
3. **Subscription label (C1)**: helper, header, Inventory tab.
   Unit tests: mixed statuses, bundle children, all items running.

Each phase includes en, pl, es and de texts. The PR includes minor changesets for
billing and cpq, and manual updates.

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| An app overrides the tab label key and keeps the old name | Low | Note in `MIGRATION.md` |
| The expected grace date differs from the later decision, for example after a change to the default | Low | Marked "(expected)"; same calculation as `decideActivation` |
| Integration tests or apps look for the "Billing accounts" tab by its text | Low | Update `TC-BILL-*`; note in `MIGRATION.md` |

Impact analysis: done on 2026-12-15 before the first code edit. No High risk; the five
Medium risks are settled in the As-built notes below.

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| 1. Grace and funding (B1, B2, B3) | Implemented | PR #194 (`16cb2054`, merged `3ec49552`) | 2026-12-15 | `lib/fundingState.ts`, `lib/accountSummary.ts`, `lib/accountFundingLabel.ts`, account page, `ReservationPanel` |
| 2. Customer Billing tab (B4) | Implemented | PR #194 (`16cb2054`, merged `3ec49552`) | 2026-12-15 | `lib/customerSummary.ts`, `lib/customerAccountsFilter.ts`, `api/customers/[id]/summary`, `components/customer/`, AI tools, TC-BILL-024 updated, TC-BILL-026 new (restricted role included) |
| 3. Subscription label (C1) | Implemented | PR #194 (`16cb2054`, merged `3ec49552`) | 2026-12-15 | `lib/subscriptionItemStops.ts`, `components/SubscriptionItemStopTags.tsx`, TC-CPQ-029 new |

Checks on 2026-12-15: 4,872 unit tests, type check, and the full integration suite on
the ephemeral app (168 passed, 1 skipped: TC-CPQ-014, not part of this change).

## As-built notes

All from 2026-12-15.

- **Header tag only in `reserve` mode (B3).** The stored funding state stays after an
  organization switches back to `off`. The tag therefore also needs `prepaid.grace`
  from the summary. The accounts list still shows the stored state in that case;
  that was so before and is not changed here.
- **Reload after a balance change (B3).** `PrepaidPanel` reports a top-up or adjustment
  through `onChanged`. The page re-reads the account and the summary without
  remounting the tab. If that background read fails, the page keeps what it shows.
- **Days left (B2)** count from the later of today (UTC) and the latest decision day, so
  demo instances with future processing dates read correctly. A negative
  `graceDaysLeft` means the grace ended and the funding check has not run yet.
- **Counts equal the tables (B4).** Deleted accounts and test-run documents are left out of
  the summary and of the customer filter. The Invoices sub-tab always sends
  `testRun=false` and has no test-run filter.
- **`customerKind` is optional** on the summary route. Without the shell's feature list, a
  sub-tab is shown only when the summary returned its count.
- **Billing accounts sub-tab is paged** (25 rows). The old tab stopped at 100 accounts.
- **Customer without billing accounts (B4)**: no cards, the empty text stays.
- **Item label (C1)**: ended items are not counted. `total` is the live top-level items plus
  the children counted on their own, so one stopped child of a single bundle reads
  "1 of 2".

## Changelog

| Date | Change |
|---|---|
| 2026-12-15 | Initial draft with open questions Q1 to Q4 |
| 2026-12-15 | Answers applied: labels for items 5 and 7, summary cards on the Billing tab (new customer summary route). Open questions replaced by Decisions |
| 2026-12-15 | Approved by the user, D1 included |
| 2026-12-15 | All three phases coded; Implementation Status and As-built notes added |
| 2026-12-21 | Weekly audit: PR #194 merged to main; status Implemented, table points to the merge |
