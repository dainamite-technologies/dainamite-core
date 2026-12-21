# Walix Initial Build feedback: customer names, reference labels, subscription seams, opt-in settings

**Date**: 2026-12-14
**Status**: Implemented
**Last synced with code**: 2026-12-21, main
**Approval**: scope set by the product owner (Kamil) on 2026-12-14 from the Walix "Initial Build Feedback" review of 2026-12-12; this spec records it and is reviewed with the PR.

**Packages**:
- `@dainamite/cpq`: C1 to C7.
- `@dainamite/billing`: B1 to B4.
- `@dainamite/cpq-billing-connector`: K1.

## TLDR

The Walix demo review found screens that show raw ids, buttons Walix does not
use, a change log that records device details as a change, and three rules
that do not fit a business where orders are keyed in after the installation.
This change fixes them in the packages, generically: names and links instead
of ids, a label convention for `reference` values, UMES handles to hide
buttons and cards, and three opt-in settings that default to today's
behavior. CPQ and billing still do not know each other; only the connector
links a subscription to its billing account.

## Scope

| # | Package | Change | Feedback item |
|---|---|---|---|
| C1 | cpq | Order, quote, asset and subscription responses return `customerName` and `customerKind` (`person` or `company`); the order and quote lists add both per row and show a Customer column; pages link the name to the person or company detail page | 5, 26 |
| C2 | cpq | `_referenceLabels` in a line configuration: `{ [attributeKey]: label }` written by the caller next to a `reference` value; views show the label instead of the id. The key is internal (never its own configuration entry) and is copied with the configuration to the order line, subscription item and asset. The label is a snapshot | 5 |
| C3 | cpq | The order page's refresh after Activate also reloads the linked subscription card | 1 |
| C4 | cpq | Fulfillment values captured by the activation that creates a subscription are added to its `created` change-log entry, found by (subscription, source order). Later captures keep their own `fulfillment` entry | 6 |
| C5 | cpq | `CPQ_SUBSCRIPTION_HEADER_ACTIONS.componentId` = `section:cpq.subscription.detail.header-actions`, with `actionIds` (amend, renew, cancel) and `statusActionIds` (pause, suspend, grace, resume, terminate) | 7 |
| C6 | cpq | Setting `subscriptionNaming`: `lines` (default, today's behavior) or `code` (a new subscription is named by its code) | 25 |
| C7 | cpq | Setting `allowActivationBeforeOrderDate` (default off): the activation date may be before the order date. The upper bound (today, or later with `allowFutureProcessingDates`) is unchanged. The activation dialog drops its lower bound when on | 18 |
| B1 | billing | `BILLING_PREPAID_BALANCE_CARD_HANDLE` = `section:billing.account.prepaid-balance` around the account's Prepaid balance card | 3 |
| B2 | billing | `externalReference` of `POST /api/billing/wallet-payments` is optional. Without it a payment gets a unique source reference and no duplicate check | 10 |
| B3 | billing | Setting `servicePeriodEndDisplay`: `last_day` (default) or `next_day` (the invoice PDF prints the day after the period's last day, "14 Dec - 14 Jan"). Display only: periods, amounts and admin screens do not change | 28 |
| B4 | billing | "Billing accounts" tab on the customer person and company pages (`billing.account.view`) | 9 |
| K1 | connector | "Billing account" header action on the CPQ subscription page, opening the billing account(s) of the subscription's billing items (`billing.item.view` and `billing.account.view`) | 8, 27 |

Out of scope: an address autocomplete (feedback 16), a "new account" button in
the billing tab, billing's older customer route links.

## Data and migrations

- `cpq_settings`: `allow_activation_before_order_date boolean not null default false`, `subscription_naming text not null default 'lines'` (`Migration20261214100000_cpq_settings_naming_activation`).
- `billing_settings`: `service_period_end_display text not null default 'last_day'` with a check constraint (`Migration20261214100000_billing_service_period_end_display`).

Both are additive and re-runnable; existing rows read the defaults.

## API contracts

- `GET/PUT /api/cpq/settings`: two new optional keys (strict partial PUT unchanged otherwise).
- `GET /api/billing/settings`, `PUT`: one new optional key.
- Response additions only (C1). `externalReference` relaxed from required to optional (B2): requests that send it behave as before.
- New UMES handles (C5, B1) and injection widgets (B4, K1) are additive.

Backward compatibility: no removed or renamed route, field, event or handle; defaults keep today's behavior (`BACKWARD_COMPATIBILITY.md`).

## Tests

- Unit: settings serialization and patch, activation bounds with the flag, C4 entry lookup (including another order's `created` entry), reference labels in views, customer refs, header action ids, wallet payment without a reference, PDF period end, connector account lookup, billing customer tab.
- Integration: `TC-CPQ-019` (activation before the order date with the flag), `TC-CPQ-020` (device details on the `created` entry), `TC-CPQ-027` (customer names, `_referenceLabels` copied to the order line, subscription named by its code).

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| C1 to C7, B1 to B4, K1 (one change set) | Implemented | PR #186 (merged `bac63d4b`) | 2026-12-14 | Migrations `Migration20261214100000_cpq_settings_naming_activation` (cpq) and `Migration20261214100000_billing_service_period_end_display` (billing); handles in `packages/cpq/src/modules/cpq/lib/detailHeaderActions.ts` and `packages/billing/src/modules/billing/lib/componentHandles.ts`; integration `TC-CPQ-019`, `TC-CPQ-020`, `TC-CPQ-027` |

## As-built notes

- **K1 replaced by a card (2026-12-15).** The "Billing account" header action on the subscription page was replaced by a "Billing account" card in the `cpq.subscription.detail:cards` spot (widget `packages/cpq-billing-connector/src/modules/cpq_billing_connector/widgets/injection/subscription-billing-account/`). See [iteration 2](2026-12-15-walix-iteration-2-feedback.md), K1.
- **B4 tab renamed "Billing" (2026-12-15).** The customer "Billing accounts" tab keeps its widget id and `groupId` but is now labelled "Billing", with summary cards and the sub-tabs Billing accounts, Invoices and Payments. See [iteration 3](2026-12-15-walix-iteration-3-feedback.md), B4.

## Changelog

| Date | Change |
|---|---|
| 2026-12-14 | Created with the implementation (PR #186); C4 lookup moved from `lastChangeLogId` to (subscription, source order) after review |
| 2026-12-21 | Weekly audit: Implementation Status table added; As-built notes record K1 and B4 as changed by iterations 2 and 3 |
