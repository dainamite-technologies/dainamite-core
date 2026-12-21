# Walix Iteration #4 feedback: customer link, tab icons, attention reasons, grace on a short change

**Date**: 2026-12-21
**Status**: Implemented, release pending
**Approval**: user, 2026-12-21 ("fix Iteration #4"; the doc marks items 1 to 3 "Upstream (billing)" and item 4 "Walix", which needs the billing change H4 below)
**Last synced with code**: 2026-12-21, fix/wx-iteration-4-billing
**Packages**: `@dainamite/billing` (B1, B3, B4), `@dainamite/cpq` (C1)
**Source**: Google Doc "261212 Walix Initial Build Feedback", tab "261215 Iteration #4", items 1 to 4
**Related**: [iteration 3](2026-12-15-walix-iteration-3-feedback.md), [prepaid funding lifecycle](2026-12-10-billing-prepaid-funding-lifecycle.md)

## TLDR

| # | Doc item | Package | Change |
|---|---|---|---|
| B1 | 1 | billing | The customer link on a billing account opens the `-v2` customer page (people-v2 / companies-v2), the one with the Billing and Inventory tabs |
| B2 / C1 | 2 | billing, cpq | Icons on the customer tabs: Billing `wallet`, Inventory `package` |
| B3 | 3 | billing | The customer Billing tab's "Needs attention" card lists the accounts and what each lacks: grace until, lapsed since, shortfall, suspended lines, overdue |
| B4 | 4 | billing | `reservation/increase` with `onShortfall: 'grace'`: a change on a funded account without the money is accepted and starts installation grace for the shortfall |

No schema change and no migration. Every API change is additive and opt-in.

## Decisions

| # | Decision | Source |
|---|---|---|
| D1 (item 4) | The grace is the account's funding grace (account-level), not a per-line grace: billing has one funding state per account, and Walix already suspends all lines of a lapsed account (App Spec W-04). The new line is covered because the whole account is | Recommendation; per-line funding needs a new model |
| D2 (item 4) | The grace is an installation grace (trigger `activation`, the account's installation grace days, else the organization default), from the day the change takes effect, as the doc asks ("installation grace should kick in") | Doc item 4 |
| D3 (item 4) | Opt-in per call: without `onShortfall` the increase is refused as before (409 `billing.reservation.insufficient_funds`) | Backward compatibility |
| D4 (item 4) | Releasing an increase that started a grace (the caller's activation failed) ends that grace, on its start day, when it is still the latest decision and the wallet covers the period | A failed change must leave no grace behind |
| D5 (item 4) | A change effective later is decided today: `lastDecisionDate` = min(trigger day, max(today, latest decision)), so a payment made before the change takes effect is not refused by rule 17 | Rule 17 would otherwise refuse today's payment |

## Proposed Solution

### B1. Customer link

`lib/customerLookup.ts` `customerDetailHref` points at `/backend/customers/people-v2/:id` and
`/backend/customers/companies-v2/:id`, like CPQ's `customerLinks.ts`. The v1 pages have no
injected tabs.

### B2 / C1. Tab icons

The injection-table entries of the customer tabs set `icon` (lucide names, resolved by the
host's `resolveInjectedIcon`): billing `wallet`, cpq `package`.

### B3. Why an account needs attention

`GET /api/billing/customers/{id}/summary` adds `attention[]`, one entry per account counted in
`needs_attention`:

```ts
{ account_id, name, currency_code,
  funding_state: 'grace' | 'lapsed' | null, grace_until,
  shortfall, suspended_items, overdue_amount }
```

Lapsed first, then grace, then by name. Read with the existing `fetchAccountFunding` (one query,
only for the flagged accounts; none when nothing needs attention) and the financials the summary
already reads. The card shows the count and up to three accounts, each a link with tags "Lapsed
since", "Grace until", "Short {amount}" (not for a grace account, whose shortfall is the grace),
"Suspended lines: N" and "{amount} overdue"; the rest is "+N more".

### B4. Installation grace on a short increase

`POST /api/billing/accounts/{id}/reservation/increase` body adds:

| Field | Type | Meaning |
|---|---|---|
| `onShortfall` | `'refuse'` (default) \| `'grace'` | What to do when `available < amount` |
| `graceFrom` | `YYYY-MM-DD`, optional | `grace`: the day the change takes effect (default today, UTC) |

With `grace` and not enough available money, under the account lock:

1. The requirement grows by `amount`; `reserved = min(requirement, max(balance, 0))`. The increase
   is recorded as usual (idempotent on the key).
2. `graceOnShortIncrease`: when the account is `funded` and has a shortfall, it enters grace,
   trigger `activation`, `triggerDate = max(graceFrom, lastDecisionDate)`,
   `graceUntil = triggerDate + installation grace days` (account, else organization default,
   0 to 27). Event `billing.account.funding_grace_started` after the commit. The transition key
   is stored on the increase (`graceKey`). An account already in grace keeps its grace.
3. The answer adds `funding { state, graceUntil, graceStarted }`.

From there the funding lifecycle is unchanged: a payment that clears the shortfall restores the
account (rule 14), the funding check lapses it after `graceUntil` (rule 15).

`release-increase` of such an increase: after the release, `endGraceOfReleasedIncrease` restores
the account (event `billing.account.funding_restored`, `restoredOn` = the day the grace was decided, never a later `graceFrom`, so rule 17 does not
refuse payments dated before a future change day) when
the account is still in that grace (`lastTransitionKey` = the stored `graceKey`) and has no
shortfall. Both commands clear the cached account list after the commit (the shortfall and the
funding state feed the `hasShortfall`, `fundingState` and `needsAttention` filters).

## API Contracts

| Route | Change |
|---|---|
| `GET /api/billing/customers/{id}/summary` | adds `attention[]` |
| `POST /api/billing/accounts/{id}/reservation/increase` | optional `onShortfall`, `graceFrom`; answer adds `funding` with `grace` |
| `POST /api/billing/accounts/{id}/reservation/release-increase` | may emit `billing.account.funding_restored` (D4) |

AI tool `billing.get_customer_summary`: description lists `attention`.

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| A caller that sends `onShortfall: 'grace'` lets a change through without money | Medium | Opt-in; the grace lapses the account at the end like any installation grace; the caller (Walix) shows the shortfall and the grace end before the operator confirms |
| A release after the grace started emits `funding_grace_started` then `funding_restored` | Low | Both on the same day; consumers already handle restore (Walix resumes its grace stops) |
| Grace is account-level: a lapse suspends the lines that were paid | Medium | D1; Walix's W-04 decision is "suspend both lines" |

## Implementation Status

| Item | Status | Evidence |
|---|---|---|
| B1 | Done | `__tests__/lib/customerLookup.test.ts`, `components/__tests__/CustomerDisplay.test.tsx` |
| B2 / C1 | Done | injection tables |
| B3 | Done | `__tests__/lib/customerSummary.test.ts`, `components/__tests__/CustomerBillingTab.test.tsx` |
| B4 | Done | `__tests__/lib/fundingState.test.ts` (short increase), `__tests__/commands/reservations.test.ts` (onShortfall grace) |

## Changelog

| Date | Change |
|---|---|
| 2026-12-21 | Created and implemented on `fix/wx-iteration-4-billing` |
