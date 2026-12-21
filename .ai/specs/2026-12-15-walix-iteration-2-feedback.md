# Walix Iteration #2 feedback: internal quotes, account issues list, billing account card, list and history polish

**Date**: 2026-12-15
**Status**: Implemented
**Last synced with code**: 2026-12-21, main
**Approval**: scope set by the product owner (Kamil) on 2026-12-15 ("do all package fixes") from the Walix "Iteration #2" review of 2026-12-14; this spec records it and is reviewed with the PR.

**Packages**:
- `@dainamite/cpq`: C1 to C4.
- `@dainamite/billing`: B1, B2.
- `@dainamite/cpq-billing-connector`: K1.

Follows [2026-12-14-walix-initial-build-feedback.md](2026-12-14-walix-initial-build-feedback.md).

## TLDR

The second Walix review found that the operator still meets the CPQ quote that
order entry creates in the background, that the billing accounts list cannot
show the accounts that need attention, that the subscription page only links to
its billing account without saying anything about it, and three display issues.
This change adds an `internal` marker for quotes created by an order-entry flow,
funding and suspension filters and columns on the accounts list, a card spot on
the subscription page that the connector fills with a billing account summary,
and the display fixes. Everything is additive and keeps today's behavior for
callers that do not opt in.

## Scope

| # | Package | Change | Feedback item |
|---|---|---|---|
| C1 | cpq | Internal quotes. `POST /api/cpq/quotes` accepts `internal: boolean` (default false). The flag is stored on `CpqQuoteConfiguration.isInternal`, mirrored into `SalesQuote.metadata.cpqInternal`, returned as `internal` on the quote, and cannot change after create. `GET /api/cpq/quotes` and the quote AI list tool leave internal quotes out unless `includeInternal=true`. Order, subscription, asset and change-log responses return `sourceQuoteInternal`; the order, subscription and asset pages hide the Source quote field / button and the change-history quote link when it is true. A clone of an internal quote is a standard quote | 3 |
| C2 | cpq | The inventory Subscriptions list rows carry `customerName` and `customerKind` (service level, so the AI tool gets them too); the table shows a Customer column linking to the person or company | 8 |
| C3 | cpq | Change history groups device values by asset: the asset name once, then one `{attribute}: {value}` (or `{attribute}: {from} → {to}`) line per attribute, for `created` and `fulfillment` rows | 9 |
| C4 | cpq | New injection spot `cpq.subscription.detail:cards` (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT`, exported from `@dainamite/cpq/header-actions` next to the header action contracts) rendered after the Subscription details / Pricing cards, context `{ recordId, record, reload }` | 2 |
| B1 | billing | Accounts list: filters `fundingState` (multi: `not_started`, `funded`, `grace`, `lapsed`), `hasShortfall` (open reservation with `requirement > reserved`), `suspended` (a live item with a `suspended` status period covering today) and `needsAttention` (shortfall OR grace OR lapsed OR suspended OR overdue). Row fields `funding_state`, `grace_until`, `unfunded_from`, `shortfall`, `suspended_items`, filled per page in `afterList`. Columns Funding, Shortfall, Grace until. Same filters on the `billing.list_accounts` AI tool. Writes that change these values clear the account list cache | 4 |
| B2 | billing | The account Overview no longer shows the record ID. A "Copy ID" header action (action id `copy-id`, priority `BILLING_ACCOUNT_HEADER_ACTIONS.priorities.copyId` = 600) copies it | 6 |
| K1 | connector | The subscription "Billing account" header button is replaced by a "Billing account" card in `cpq.subscription.detail:cards`: per account the name (link), mode, active state, funding state, balance (prepaid) or balance due, overdue amount and count, shortfall and grace end when present, next bill date. Same features as before (`billing.item.view`, `billing.account.view`); each read loads on its own so one failing read never blanks the card | 2 |

Out of scope: an order API without a quote (the quote remains the pricing and
adjustment carrier; see Decisions), marking quotes created before this change,
an account-level suspended state in billing.

## Decisions

- **Marker, not a quote-less order.** Pricing rules, bundle defaults, completeness
  checks and the whole price-adjustment model (keyed by quote configuration and
  quote line, read back by the order) are quote-bound. A direct order API would
  duplicate them. The marker hides the quote from operators and keeps one engine.
- **Core Sales quotes.** CPQ writes a core `SalesQuote`; the core quotes list cannot
  filter on metadata. An app that uses internal quotes revokes `sales.quotes.view`
  from its operators (Walix does). The metadata mirror lets a later core filter or
  interceptor find them.
- **"Suspended"** in the accounts list is the line status set from CPQ (connector),
  not the funding state `lapsed`; both are offered as filters.
- **Funding fields under `billing.account.view`.** The list and the connector card
  show funding state and shortfall to users who can view accounts, as
  `/summary` already shows the prepaid balance. The detailed reservation stays
  behind `billing.funding.view`.
- **Projected shortfall** (no open reservation yet) is not part of `hasShortfall`;
  lapsed accounts are found with `fundingState=lapsed`.

## Data and migrations

- `cpq_quote_configurations`: `is_internal boolean not null default false`, index
  `(organization_id, tenant_id, is_internal)` (`Migration20261215100000_cpq_quote_internal`).
  Additive; existing quotes read as not internal.
- Billing: no schema change. Optional indexes for `lapsed` and `suspended` lookups
  only if measured as needed.

## API contracts

- `POST /api/cpq/quotes`: new optional `internal`. `GET /api/cpq/quotes`: internal
  quotes excluded by default, `includeInternal=true` brings them back (behavior
  change only for quotes created with the new flag). Quote, order, subscription,
  asset and change-log responses: additive fields.
- `GET /api/cpq/inventory/subscriptions` list rows: additive `customerName`, `customerKind`.
- `GET /api/billing/accounts`: four new optional query params, five additive row fields.
- New public spot id `cpq.subscription.detail:cards`; new header action id
  `copy-id` (priority key `BILLING_ACCOUNT_HEADER_ACTIONS.priorities.copyId`) on billing accounts. The connector widget id
  `cpq_billing_connector.injection.subscription-billing-account` moves from the
  subscription header actions spot to the cards spot (no known consumer hides or
  replaces it).

Backward compatibility: no removed or renamed route, field, event or handle; new
inputs default to today's behavior (`BACKWARD_COMPATIBILITY.md`).

## Tests

- Unit: quote create with `internal` (config, metadata, response), list filter
  default and `includeInternal`, clone drops the flag, `sourceQuoteInternal` on
  order / inventory reads; subscription list customer refs; fulfillment grouping
  helper; billing filter SQL helpers and `buildFilters` id intersection, funding
  row enrichment, AI tool query mapping, account view without the ID; connector
  summary-to-rows mapping.
- Integration: TC-CONN-003 asserts the card (account link, balance label);
  a CPQ spec covers an internal quote missing from the list and its order without
  a Source quote.

## Changelog

| Date | Change |
|---|---|
| 2026-12-15 | Created with the implementation |
| 2026-12-15 | Synced with code: all scope items implemented on `feat/walix-iteration-2-feedback`; status Implemented, Implementation Status table added, header action id corrected to `copy-id` |
| 2026-12-15 | Follow-up: fixes for the operator UI test findings (U1-U5) on `fix/walix-iteration-2-ui-findings` |
| 2026-12-15 | Follow-up: saved view filters (U6) on `fix/billing-cpq-saved-view-filters` |
| 2026-12-21 | Weekly audit: all rows verified on main (PRs #188, #190, #192 merged) |

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| C1 internal quotes | Implemented | 42c2a8a5 | 2026-12-15 | Migration `Migration20261215100000_cpq_quote_internal`; unit `cpqQuotingService.test.ts`, `quoteCloneAdjustments.test.ts`, `sourceQuoteInternal.test.ts`, `cpqOrderService.test.ts`, `api/__tests__/internalQuoteRoutes.test.ts`, `api/quotes/__tests__/list-search.test.ts`, `__tests__/ai-tools/tools.test.ts`; integration `TC-CPQ-028` (passed on the ephemeral app) |
| C2 subscription list customer | Implemented | 42c2a8a5 | 2026-12-15 | Unit `subscriptionListCustomers.test.ts`, `api/__tests__/customerNameRoutes.test.ts` |
| C3 grouped device history | Implemented | 42c2a8a5 | 2026-12-15 | `lib/changeLogFulfillment.ts`; unit `lib/__tests__/changeLogFulfillment.test.ts` |
| C4 subscription cards spot | Implemented | 42c2a8a5 | 2026-12-15 | `lib/detailCards.ts`, re-exported by `public/headerActions.ts`; unit `public/__tests__/wizardAndHeaderEntries.test.ts` |
| B1 accounts list issue filters | Implemented | 64cb382f | 2026-12-15 | `lib/accountIssues.ts`; unit `__tests__/lib/accountIssues.test.ts`, `commands/itemStatusPeriods.test.ts`, `commands/listCache.test.ts`, `commands/walletPayments.test.ts`, `commands/transactions.test.ts`, `lib/fundingState.test.ts`, `lib/fundingReactivation.test.ts`, `ai-tools/billing-ai-tools.test.ts`; no integration spec |
| B2 Copy ID | Implemented | 64cb382f | 2026-12-15 | Unit `components/__tests__/CustomerDisplay.test.tsx` (Overview without the ID) |
| K1 billing account card | Implemented | bcfb0c1d | 2026-12-15 | `lib/billingAccountCard.ts`; unit `__tests__/lib/billingAccountCard.test.ts`; integration `TC-CONN-003` (changed) |
| U1-U5 UI test follow-up | Implemented | ea185aaa, 80f7fda1, 24760a2a | 2026-12-15 | See "UI test follow-up" below |
| U6 saved view filters | Implemented | 512c16e1 | 2026-12-15 | See "UI test follow-up" below; unit `lib/savedViewFilters` tests (billing, cpq); integration `TC-BILL-025` |

## As-built notes

### CPQ

- `includeInternal` filters every `GET /api/cpq/quotes` query, including an exact quote / customer id `search`: an internal quote is found only with `includeInternal=true`. List rows also carry `internal`.
- `sourceQuoteInternal` is resolved by one scoped read of `CpqQuoteConfiguration` ids (`services/sourceQuoteInternal.ts`); a missing quote reads false, a soft-deleted one keeps its flag (an internal quote stays internal). The order reads it from the source quote it already loads.
- The `cpq.create_quote` AI tool does not offer `internal`: the agent creates operator quotes only.
- C2 also enriches `GET /api/cpq/inventory/subscriptions/expiring` rows (same service type), so `cpq.list_expiring_subscriptions` names the customer too.
- C3: the i18n keys `...changeLog.fulfillmentInitialValue` / `...fulfillmentValue` are replaced by `...fulfillmentAttributeValue` / `...fulfillmentAttributeChange` (MIGRATION.md). Entries without any asset identity form one "Device" group.
- C4: the spot is exported from `lib/detailCards.ts` and re-exported by `@dainamite/cpq/header-actions`; the page renders `InjectionSpot` directly in its vertical stack (no wrapper), so it adds no space without widgets.
- Integration specs: `TC-CPQ-028` (new) and `TC-CONN-003` (rewritten) passed with the full suite (161 passed, 1 skipped) on the ephemeral app.

### Connector

- Funding state tags: `funded` (success), `grace` (warning), `lapsed` (error); `not_started` shows no tag. `suspended_items` is not shown on the card.
- Overdue shows on postpaid accounts always (red above zero) and on prepaid accounts only when above zero (billing's account summary shows it for postpaid only).
- The card also links the last invoice number (`/backend/billing/invoices/<id>`).
- States: no card while the billing items load, when there are none or when that read fails; per account a skeleton while its two reads run, and "Could not load the account details." when both fail.
- The connector's `@dainamite/cpq` peer range moves from `^1.1.0` to `^1.10.0` (the first cpq that renders `cpq.subscription.detail:cards`; with an older cpq the page would show neither the old button nor the card). The display model is `lib/billingAccountCard.ts`.

### Billing

- `fundingState` filters through a correlated EXISTS on `billing_account_funding` (the route's list `joins`, alias `funding`), not an id list, so a common state such as `funded` does not turn into a huge `id IN (...)`. `hasShortfall`, `suspended` and `needsAttention` are id lists (one indexed query each; `needsAttention` is one UNION of shortfall, grace / lapsed, suspended and overdue), intersected with each other, `hasOverdue` and `?id=` (`intersectIds`, `lib/accountIssues.ts`). No index added.
- "Live item" for `suspended` and `suspended_items`: not deleted, `is_active`, and `bill_end_date` null or not before today.
- `funding_state` is null for accounts without a funding row (postpaid, or `off` mode); the list shows no tag then. A new label `billing.funding.state.not_started` ("Not started").
- Columns: Funding and Shortfall and Grace until visible; Suspended lines (`suspended_items`) only in the column chooser. Shortfall shows a dash for null and for zero (like Overdue).
- Row enrichment is scoped by the tenant and every organization of the page's rows (the existing balance query still uses the first row's organization).
- Cache: the account list pages are cleared after the funding check (`runFundingCheck` option `cache`, passed by the command, the scheduled Bill Run and the CLI), the wallet payment, a top-up capture and a balance adjustment in `reserve` mode, the line status period commands (and their undo), and every item write (once per organization). Not added: `billing.reservations.increase` / `release_increase` (an increase is accepted only when covered, so the shortfall does not change) and the payment allocation paths (they change only `hasOverdue` / `needsAttention` membership, which already went stale there before this change, and overdue also changes with the date alone); those pages refresh at the cache TTL. The row fields themselves are recomputed on every cache hit (`afterList`).
- B2: the copy action reuses the items page pattern (icon button with tooltip), keys `billing.accounts.detail.copy_id*`. The spec first named the action id `copyId`; the code uses action id `copy-id` (as on the item page) and `copyId` only as the priority key (2026-12-15, spec corrected).

## UI test follow-up (operator role, Walix)

An operator UI test of the released packages (Walix employee role, fresh scope) found these bugs. Bug fixes only: no new route, schema, ACL feature or event.

| ID | Package | Finding | Fix |
|---|---|---|---|
| U1 | billing | Balance & top-ups tab for a role without `billing.credit.view` / `billing.settings.view`: "Access denied" toast and an uncaught `ForbiddenError` (the framework `apiFetch` toasts before the caller can catch) | Optional reads are skipped when the shell's granted features deny them (`lib/featureAccess.ts`, `useFeatureAccess`); without a feature list they go out with `x-om-forbidden-redirect: 0`. Settings hints only through `useOptionalBillingSettings`. Top up / Adjust buttons need `billing.topup.create` / `billing.balance.adjust`. The item page reads the account's funding for a prepaid account only (a postpaid one answered 409 `billing.reservation.not_prepaid`) |
| U2 | billing | A saved Perspective filter ("Needs attention") on the accounts list was overwritten by the earlier unfiltered response | Last-request-wins guard (`lib/requestSequence.ts`, `useLatestRequest`) on all 8 billing lists |
| U3 | billing, connector | Money as `91281.00 COP`; mixed formats on one page; lapsed funding label equal to the overdue word in es | `formatBillingMoney` with the UI locale on billing screens; the connector card on the CPQ page uses the CPQ page's `en-US` format; lapsed reads "Sin servicio" / "Przerwane" / "Unterbrochen". Days on billing screens (invoice header bill period / issued / due, payments, Bill Run cycles, statement breakdown) use `formatBillingDay` in the UI locale; the CPQ expired status reads "Expirado" in es (was "Vencido", the overdue word) |
| U4 | cpq | The core Sales order page showed the customer UUID (no customer snapshot on converted orders) | Conversion and ARC quotes write the core customer snapshot (`lib/salesCustomerSnapshot.ts`) |
| U5 | cpq | Raw status reason codes (`walix.funding.grace`); raw ISO dates; missing start date after activation | Labels from `cpq.statusReasonCodes.<reasonCode>` when a module ships the key; dates in the UI language on every CPQ screen; a subscription without a start date shows its activation day as the Start Date (display only, `lib/subscriptionStartDay.ts`; the stored start date stays null because the ARC rule `before_subscription_start` reads it) |
| U6 | billing, cpq | A saved Perspective lost its filters (Walix feedback #4: "billing accounts in grace or lapsed") | Lists save their filters as the v2 advanced-filter tree and map it back to their query params (`useSavedViewFilters`, `lib/savedViewFilters.ts`), see below |

Known limits: a role with `billing.topup.create` but without `billing.settings.view` gets no Top up button (the gateway capability lives in the settings route). Existing orders keep no customer snapshot (encrypted, no SQL backfill). Subscriptions without a start date need no backfill: the Start Date shown falls back to the activation day; sorting and filtering by start date use the stored column (null).

Saved view filters (U6, Walix feedback #4, branch fix/billing-cpq-saved-view-filters): a saved Perspective did not keep the filters of a billing or CPQ list. Those lists use flat `filterValues`; DataTable saved them, but `@open-mercato/core` `perspectiveService.maybeMigrateLegacyFilterValues` (0.9.0, 0.10.1 and develop) drops every flat shape on read and keeps only the v2 advanced-filter tree (`{ v: 2, root }`), and DataTable persists a tree only for a page that passes `advancedFilter`. Fixed without moving the lists to the advanced filter UI and without a route change:

- `BillingDataTable` (all 8 billing lists with filters and a perspective: accounts, items, runs, top-ups, transactions, statements, `InvoicesTable`, `PaymentsTable`) and the new `CpqDataTable` (used by `CpqListView` and the inventory subscriptions and assets tables) run the table props through `useSavedViewFilters`: the page's flat values go to DataTable as `advancedFilter.value` (an AND tree, one rule per set filter, fixed node ids), and `onApplyTree` maps a restored tree back to flat values, so the page builds the same query params as before. Picking a view, a reload with an active view and "No view" (empty tree) all go through `onApplyTree`. The page's `onFiltersApply` is not passed to DataTable: with `onApplyTree` set, DataTable calls `onFiltersApply({})` right after restoring a tree.
- Visible change: `externalPopover` hides DataTable's own filter builder and the FilterBar's filter button; the one "Filters" button (DataTable's, filled with a count when filters are active) opens the same FilterOverlay form as before, and the active filters show as the framework's `ActiveFilterChips` (one chip per filter, a multi-select reads "Funding state: Grace +1"; clicking a chip opens the form, its x removes the filter) instead of the FilterBar's chips.
- The mapping is one pure helper per package (`lib/savedViewFilters.ts` in billing and cpq; unit tests `__tests__/lib/savedViewFilters.test.ts`, `lib/__tests__/savedViewFilters.test.ts`): select `is` (multi-select `is_any_of`), text and combobox `is`, checkbox `is_true` / `is_false`, tags `is_any_of`, date range `between`. A tree the list's route cannot express (an OR of two or more nodes, an unknown field, another operator, two rules on one field) is refused as a whole: the list opens without filters and shows a warning (`billing.saved_views.unsupported_filters`, `cpq.savedViews.unsupportedFilters`). The list UI cannot build such a tree; only a view written by hand through the API can hold one. Nested AND groups and an OR with one node are accepted (they mean the same AND).
- Views saved before this fix lost their filters in core already (nothing to migrate); a flat `filterValues` snapshot in the browser's local storage is ignored by DataTable now and the view keeps its columns. Filters injected by widgets into the FilterBar (`data-table:<id>:filters`) are hidden with it; no billing or CPQ list has one.
- Integration `TC-BILL-025` (new): a view with "Needs attention" and funding "grace, lapsed" saved through `POST /api/perspectives/billing-accounts` keeps its tree on read; on the accounts page, picking it sends `needsAttention=true&fundingState=grace,lapsed` and shows the chips, a reload keeps it, "No view" clears it.
