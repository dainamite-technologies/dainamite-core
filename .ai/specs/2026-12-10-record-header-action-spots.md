# Header action spots on every CPQ and billing record page

**Date**: 2026-12-10
**Status**: Implemented
**Last synced with code**: 2026-12-21, main

**Packages**:
- `@dainamite/cpq` and `@dainamite/billing`: one new injection spot per record page, plus the `DetailHeaderActions` component that renders it.
- `@dainamite/cpq-billing-connector`: no change.

## TLDR

A customer app (or another package) can add a button to the header of any CPQ or
billing record page, in the SAME row as the page's own buttons and at a chosen
position. Each record page exposes `<module>.<entity>.detail:header-actions`; the
widgets on it are merged with the page's buttons and ordered by priority.

## Problem Statement

Open Mercato's `FormHeader mode="detail"` renders the shared spot
`form-header:detail` below the header, and `InjectionSpot` renders each widget as
its own block. A demo that injected "Download PDF" and "Configure DIA" into the
CPQ quote page therefore showed the header in three rows: the page's buttons,
then one row per injected button. `FormHeader` has no spot inside its action
row, and its `ActionsDropdown` takes no injected items, so a customer app cannot
fix this from outside. Our packages own their record pages, so they can.

## Proposed Solution

1. **Component.** `DetailHeaderActions` (one copy per package, the packages do not
   depend on each other) is passed as `FormHeader`'s `actionsContent`, or placed
   in the action container of a hand-made header. It takes the page's buttons as
   `{ id, priority, node }`, loads the widgets of `spotId` with
   `useInjectionWidgets`, sorts both together and returns a fragment, so all of
   them sit in FormHeader's one flex row. An optional `trailing` element (the
   "More actions" / "..." menu) is always last.
2. **Ordering.** Higher priority renders further left. Built-in buttons use fixed
   priorities, descending from the left (500, 400, ...; Delete 100). An injected
   widget takes `priority` from its injection-table entry (the standard Open
   Mercato field, default 0). On a tie the page's own button
   comes first. A widget without a priority lands after the page's buttons and
   before the trailing menu. A hidden built-in button (`node: null`) keeps its
   priority, so the positions stay stable for consumers.
3. **Context.** Widgets get `context = { recordId, record, reload?, sharedState }` and
   `data = record`, the same shape as Open Mercato's `InjectionSpot` (`sharedState`
   is the module's widget shared state). `reload` refetches the record without
   the page's full loading view, so the widget stays mounted and can await it.
4. **Contract.** Spot ids and built-in priorities live in
   `lib/detailHeaderActions.ts` of each package (`<MODULE>_<ENTITY>_HEADER_ACTIONS
   = { spotId, priorities }`) and in the README "Header action spots" tables.
5. **Keeping it complete.** A guard test in each package fails for a `[param]`
   record page that does not render `DetailHeaderActions` with a contract spot.
   The `record-header-actions` skill tells agents to add the spot to every new
   record page; AGENTS.md routes record-page work to it.

### Spots

| Package | Spot (`:header-actions` suffix omitted) | Built-in buttons (priority) |
|---|---|---|
| cpq | `cpq.quote.detail` | View Sales Quote 500, Go to order / Cancel / Add Offering 400, Modify Subscription 300, Convert to Order 200, More actions menu last |
| cpq | `cpq.order.detail` | View Sales Order 500, Source Quote 400, Activate 300, Cancel 200 |
| cpq | `cpq.subscription.detail` | Status actions 500, Amend 400, Renew 300, Cancel 200 |
| cpq | `cpq.asset.detail` | none |
| cpq | `cpq.offering.detail` | Edit 500, Delete 100 |
| cpq | `cpq.specification.detail` | Edit 500, Delete 100 |
| cpq | `cpq.price_rule.detail` | Activate / Deactivate 500, Edit 400, Delete 100 |
| cpq | `cpq.pricing_table.detail` | Export 500, Import 400, Edit 300, Delete 100 |
| cpq | `cpq.wizard_definition.detail` | none, "..." menu last |
| billing | `billing.account.detail` | Copy ID 600 (added 2026-12-15), Run billing 500, Add item 400, Add usage 300, Edit 200, Soft delete 100 |
| billing | `billing.invoice.detail` | Post 500, PDF 400, Send 300, Credit memo 200, Debit memo 150, Delete draft 100 |
| billing | `billing.item.detail` | Copy id 500, Change price 400, Edit 300, Delete 100 |
| billing | `billing.payment.detail` | Assign / Allocate 500, Convert to top-up 400, Unassign 300, Ignore / Restore 200 |
| billing | `billing.payment_import.detail` | none |
| billing | `billing.bill_run.detail` | Retry failed 500, Post drafts 400, test-run cleanup 100 |
| billing | `billing.statement.detail` | View account 500 |
| billing | `billing.topup.detail` | View account 500 |
| billing | `billing.transaction.detail` | View account 500 |

Buttons separated by "/" never show together and share a priority.

## Data Models

None. No entity, migration, event or ACL change.

## API Contracts

No route change. The new public contract is UI-only: the 18 spot ids above, the
built-in priorities, and the widget context `{ recordId, record, reload? }`.
Removing a spot or changing a built-in priority is breaking (MIGRATION.md entry);
adding one is a minor change.

## Acceptance Criteria

- [x] Every CPQ and billing record page renders its header buttons through `DetailHeaderActions` with its own spot (guard test in each package).
- [x] With nothing injected, each page shows the same buttons, in the same order, as before.
- [x] A widget with `priority: 450` on `cpq.quote.detail:header-actions` renders between "View Sales Quote" and "Add Offering"; one without a priority renders after the page's buttons and before the "More actions" menu (unit test).
- [x] Widgets are filtered by their `metadata.features` (Open Mercato's `useInjectionWidgets`).
- [x] Spot ids and priorities documented in the package READMEs and a changeset (minor, cpq + billing).
- [x] Verified in the browser on the quote, order and invoice pages: same buttons and order, no console errors; a test widget with priority 450 rendered between "View Sales Quote" and "Add Offering", and one without a priority after the invoice's own buttons, all in one row.

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| 1. Spots, component, guard, docs | Done | PR #175 (merged `e11b674a`) | 2026-12-10 | 9 cpq + 9 billing pages; review fixes: sharedState in widget context, silent reload, widget onLoad |

## As-built notes

- Written after the code (as-built) and approved by the user on 2026-12-10, before the PR.
- Hand-made CPQ headers (offerings, specifications, price rules, pricing tables) now use `flex-wrap` on their action container, so buttons wrap on narrow screens instead of overflowing.
- Bill run: `TestRunActions` renders two buttons and a dialog as one component, so it is one action (priority 100). `PostRunDraftsButton` is also one action.
- Open Mercato core record pages (sales, customers) are out of scope: their action row has no spot, and injected buttons still go to `form-header:detail` below the header.
- **Billing account Copy ID (2026-12-15).** The account page gained a Copy ID button at priority 600 (`BILLING_ACCOUNT_HEADER_ACTIONS.priorities.copyId` in `packages/billing/src/modules/billing/lib/detailHeaderActions.ts`), left of Run billing. Additive: no existing priority changed. See [Walix iteration 2](2026-12-15-walix-iteration-2-feedback.md), B2.
- **Component handles (2026-12-11).** Each spot's row is also a UMES component handle (`section:<spot id>`), see [Walix upstream seams](2026-12-11-walix-upstream-seams.md), Item 2.

## Changelog

| Date | Change |
|------|--------|
| 2026-12-10 | Initial spec (as-built), approved |
| 2026-12-21 | Weekly audit: billing account spot lists Copy ID 600; As-built notes link the later seams |
