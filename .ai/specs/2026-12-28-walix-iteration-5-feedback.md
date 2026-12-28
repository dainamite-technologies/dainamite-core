# Walix Iteration #5 feedback: list search, Modify Period, service period end on screens

**Date**: 2026-12-28
**Status**: Implemented, verification and release pending
**Approval**: user, 2026-12-28 ("fix iteration 5 in the package and in Walix", with the solution for items 2 and 3)
**Last synced with code**: 2026-12-28, fix/wx-iteration-5
**Packages**: `@dainamite/billing` (B1 to B3), `@dainamite/cpq` (C1)
**Source**: Google Doc "261212 Walix Initial Build Feedback", tab "Iteration #5", items 1 to 4
**Related**: [iteration 4](2026-12-21-walix-iteration-4-feedback.md), [prepaid funding lifecycle](2026-12-10-billing-prepaid-funding-lifecycle.md)

## TLDR

| # | Doc item | Package | Change |
|---|---|---|---|
| B1 / C1 | 2 | billing, cpq | List search matches every visible column |
| B2 | 3 | billing | "Modify Period" on the Reservation panel: the running grace and the following periods |
| B3 | 4 | billing | `servicePeriodEndDisplay` applies to the screens; `GET /api/billing/display-settings` |
| - | 1 | Walix | The Record payment dialog offers dates after today when the organization allows them (reads B3's route) |

No schema change and no migration.

## Decisions

| # | Decision | Source |
|---|---|---|
| D1 (item 3) | The account form's renewal grace keeps its meaning: following periods only. The running grace changes only through "Modify Period" | User, 2026-12-28 |
| D2 (item 3) | A new last day that has passed suspends the account after a confirmation; without it the server refuses (409) and saves nothing | User, 2026-12-28 |
| D3 (item 3) | "Passed" = before the later of today (UTC) and the latest funding decision. A bill run early on Jan 16 keeps a grace moved to Jan 18 | Same day rule as `graceDaysLeft` |
| D4 (item 3) | Moving the last day is not a funding decision: `lastDecisionDate` stays, so payments dated before today are still accepted | Rule 17 |
| D5 (item 3) | The last day is bounded to `[unfundedFrom, unfundedFrom + 27]` | BD3 |
| D6 (item 3) | A confirmed passed day restores the account instead when the wallet covers the period by then | Rule 14 |
| D7 (item 2) | Labels match in every UI language: the list cache key has no locale | CRUD cache |
| D8 (item 2) | Not searched: plain counters (drafts, days overdue, suspended lines) and the CPQ catalog lists | Numbers without a meaning of their own; catalog out of scope |
| D9 (item 4) | Display only, on every billing screen that shows a service period. API values stay the last service day. Raw usage records keep their own dates, and the two item-form messages that say "only after that day" keep the last day, because the rule is about that day | Doc item 4 |

## API Contracts

| Route | Change |
|---|---|
| `GET /api/billing/{accounts,items,topups,transactions,statements,runs,invoices,payments}` | `search` covers the visible columns (new on transactions and statements) |
| `GET /api/cpq/{orders,quotes,inventory/subscriptions,inventory/assets}` | the same |
| `POST /api/billing/accounts/{id}/funding/modify-grace` | new: `graceUntil?`, `expectedGraceUntil?`, `renewalGraceDays?` (0 to 27, null = organization default), `confirmLapse?`; answers `{ state, graceUntil, renewalGraceDays, outcome }` |
| `GET /api/billing/accounts/{id}/funding` | adds `renewalGraceDays`, `defaultRenewalGraceDays` |
| `GET /api/billing/display-settings` | new, any signed-in user: `{ servicePeriodEndDisplay, allowFutureProcessingDates }` |

Errors of `modify-grace`: 409 `billing.funding.grace_end_passed`, `not_in_grace`, `grace_changed`; 422
`grace_out_of_range`. Event `billing.account.funding_grace_changed`. AI tool `billing.modify_grace`
(approval card). `display-settings` has no AI tool: it carries screen settings only.

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| An operator suspends a customer by a wrong date | High | Inline warning, confirmation dialog, server refuses without `confirmLapse` |
| The grace changed while the dialog was open | Medium | `expectedGraceUntil`, account lock |
| Invoice search is an OR the number index cannot serve alone; not measured at 100k accounts | Medium | Scoped by organization; measure with `scripts/perf/billing` before a tenant of that size |
| Text of the query-engine lists is matched in SQL and passed on as stored values, at most 10,000 different texts per column; money and funding state of accounts give at most 10,000 accounts | Medium | A list narrowed to one account reads only its texts. An organization with more matches (usage lines carry their quantity) sees an incomplete list for a broad term; needs a correlated condition before a tenant of that size. Accepted by the owner for this PR on 2026-12-28, the full fix is a separate task |
| Dates are searched by UTC day, screens show timestamps and "due" by the viewer's day; the whole Billing text of an account ("Billed through Nov 14, 2026") finds nothing, its words or its day do | Low | Search the day before or after near midnight |
| Account names are matched without accents, which the trigram index does not serve: about 0.5 s at 100k names (synthetic data) | Low | A trigram index on the same expression, in a later migration |
| With "All organizations" selected, names of accounts and customers and computed columns match nothing | Low | Fails closed; pick an organization |
| Modify Period does not check for a due close that has not run (the payment path has the same gap) | Low | Run the bill run first |
| A term too short for the token index ("03") does not find a customer by name | Low | Customer names are encrypted; account names, texts, dates and amounts are still searched |
| Broader search returns more rows than before | Low | Labels need 3 characters and match from the start of a word |

## Implementation Status

| Item | Status | Evidence |
|---|---|---|
| B1 / C1 | Done | `__tests__/lib/{searchTerm,listSearch,accountIssues}.test.ts`, `__tests__/api/customerFilterRoutes.test.ts`, cpq `lib/__tests__/listSearch.test.ts`, `services/__tests__/cpqOrderService.test.ts` |
| B2 | Done | `__tests__/commands/modifyGrace.test.ts`, `components/__tests__/{ModifyPeriodDialog,ReservationPanel}.test.*`, `__tests__/ai-tools/billing-ai-tools.test.ts`, `__integration__/TC-BILL-028.spec.ts` |
| B3 | Done | `__tests__/api/displaySettingsRoute.test.ts`, `components/__tests__/ReservationPanel.test.tsx` |

## Changelog

| Date | Change |
|---|---|
| 2026-12-28 | Created and implemented on `fix/wx-iteration-5` |
