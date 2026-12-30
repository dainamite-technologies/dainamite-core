# Walix Iteration #6 feedback: charged grace, grace day count, subscription status from its items

**Date**: 2026-12-30
**Status**: implemented and verified, release pending
**Approval**: user, 2026-12-30 ("iteration 6 weź napraw zgloszenia")
**Last synced with code**: 2026-12-30, fix/walix-iteration-6
**Packages**: `@dainamite/billing` (B1, B2), `@dainamite/cpq` (C1, C2), `@dainamite/cpq-billing-connector` (D12)
**Source**: Google Doc "261212 Walix Initial Build Feedback", tab "Iteration #6", items 1 to 4
**Related**: [prepaid funding lifecycle](2026-12-10-billing-prepaid-funding-lifecycle.md), [iteration 5](2026-12-28-walix-iteration-5-feedback.md)

## TLDR

| # | Doc item | Package | Change |
|---|---|---|---|
| B1 | 2 | billing | `unfundedDaysPolicy = waive` charges the grace days and waives only the lapsed days after them |
| B2 | 3 | billing | The start day is the first grace day: 7 days from 24 Dec end on 30 Dec (was 31 Dec) |
| C1 | 4 | cpq | A subscription takes the status of its items: all suspended means suspended |
| C2 | 1 | cpq | The raw `statusReasonCode` is no longer listed as metadata (its label is shown as the reason) |
| - | 1 | Walix | The service address is shown instead of its id |

One data-only CPQ migration. No billing migration, no new setting.

## Decisions

| # | Decision | Source |
|---|---|---|
| D1 (item 2) | `waive` changes its meaning instead of a third policy value: "grace is charged normally, suspended periods are not counted" is the only reading a consumer asked for | Doc item 2 |
| D2 (item 2) | The reactivation amount is one full period plus the grace days. They are billed at the next close on their own line ("Unfunded days, charged"), as with `charge` | Rule 18, Q4 |
| D3 (item 2) | An episode has one or two rows in `billing_account_no_charge_windows`: `unfunded_charged` from `unfundedFrom`, `unfunded_waived` from the first lapsed day. `waivedFrom` / `waivedTo` of `billing.account.funding_reactivated` are the lapsed days, absent when there are none. Stored rows of earlier reactivations are not changed | Rule 20 |
| D4 (item 2) | With 0 grace days the trigger day is a day of service and is charged | Follows from D1 |
| D5 (item 3) | `graceUntil = start + max(days, 1) - 1`, for installation and renewal grace. 0 and 1 both end on the start day; the account lapses the next day | Doc item 3 |
| D6 (item 3) | A grace that already runs keeps its stored last day. "Modify Period" moves it. Its bound stays `[unfundedFrom, unfundedFrom + 27]` | No silent change of a date a customer was told |
| D7 (item 4) | The rule: live top-level items count, a child follows its parent, a pending item says nothing. The status in which the most still runs wins: active, grace, suspended, paused | Doc item 4 |
| D8 (item 4) | The status is stored on the subscription, so the list, its filter and search work unchanged | Existing list |
| D9 (item 4) | Item actions work on any subscription that has started and not ended, otherwise a rolled-up suspension could not be ended item by item. The code `subscription_not_running` now means not started or ended | Follows from D7 |
| D10 (item 4) | Amend, renew, cancel and merge accept `grace` too. `paused` stays refused | A rolled-up grace must not block a plan change that worked |
| D11 (item 4) | No event for the roll-up: billing holds periods per item and got the item event | Contract C2 |
| D12 (item 2) | For a lapsed account the connector's Billing account card shows "To reactivate" (`amountNeeded` of the funding read). The accounts list column "Shortfall" stays the shortfall of the open period: the grace days are owed on top of it and are shown on the account | One amount to ask the customer for |

## Contract changes

| Contract | Change |
|---|---|
| `GET /api/billing/accounts/{id}/funding` | `reactivation.windows`: `window` split into charged and waived days |
| `POST /api/cpq/inventory/subscriptions/actions` | item actions accepted on suspended and paused subscriptions; the answer carries the rolled-up subscription status |
| `POST /api/cpq/quotes/from-subscription` | accepts `grace` |
| Customer inventory summary | `activeSubscriptions` and `totalMrc` count subscriptions in grace |
| Expiring subscriptions without a `status` filter | active and in grace |

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| A customer in grace at the upgrade has to pay more than the screen said before | Medium | The new amount is shown at once in "To reactivate"; release note |
| Accounts whose grace starts after the upgrade lapse one day earlier | Medium | Asked for in item 3; help text gives an example |
| A consumer that skips item actions on a subscription that is not active or in grace leaves lines suspended after a payment | High | Walix `fundingSync/plan.ts` changes in the same delivery; MIGRATION note |
| The migration changes stored statuses | Medium | Only `active` / `grace` rows with no running item; idempotent; no event |

## Implementation Status

| Item | Status | Evidence |
|---|---|---|
| B1 | Done | `__tests__/lib/{graceDates,fundingReactivation}.test.ts`, `__integration__/TC-BILL-019.spec.ts` |
| B2 | Done | `__tests__/lib/{graceDates,fundingState}.test.ts`, `__integration__/TC-BILL-018`, `021`, `027` |
| D12 | Done | connector `__tests__/lib/billingAccountCard.test.ts` |
| C1 | Done | `lib/__tests__/subscriptionStatusRollup.test.ts`, `services/__tests__/cpqInventoryService.{statusActions,statusRollup}.test.ts`, `data/__tests__/subscription-status-from-items-migration.test.ts`, `__integration__/TC-CPQ-029.spec.ts` |
| C2 | Done | `lib/__tests__/statusActionText.test.ts` |

## Changelog

| Date | Change |
|---|---|
| 2026-12-30 | Created and implemented on `fix/walix-iteration-6` |
| 2026-12-30 | After review: the roll-up also runs after whole-subscription actions (a whole pause leaves items stopped in another way as they are), and the expiring list without `status` really returns `active` and `grace` |
