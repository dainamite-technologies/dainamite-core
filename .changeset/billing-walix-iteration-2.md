---
"@dainamite/billing": minor
---

Walix iteration 2 (spec `2026-12-15-walix-iteration-2-feedback`, B1 and B2).

**Accounts that need attention (B1).** `GET /api/billing/accounts` takes four new optional query parameters: `fundingState` (one or more of `not_started`, `funded`, `grace`, `lapsed`, comma-separated), `hasShortfall=true` (an open reservation that holds less than its requirement), `suspended=true` (a live item with a `suspended` status period covering today) and `needsAttention=true` (shortfall OR funding grace OR lapsed OR suspended OR overdue). They combine with each other, with `hasOverdue` and with `?id=`. Every row carries five new fields, filled per page with one query: `funding_state` (null without a funding row, that is outside prepaid `reserve` mode), `grace_until`, `unfunded_from`, `shortfall` (null without an open reservation) and `suspended_items`. The Billing Accounts page has the four filters and the columns Funding, Shortfall, Grace until (Suspended lines in the column chooser). The `billing.list_accounts` AI tool takes the same filters and returns the new fields. Writes that change these values (funding check, wallet payment, top-up capture and balance adjustment in `reserve` mode, line status periods, item writes) clear the cached account list pages. No schema change.

**Record ID (B2).** The account Overview no longer shows the record ID. The account detail header has a "Copy ID" action: `BILLING_ACCOUNT_HEADER_ACTIONS.priorities.copyId` (600), action id `copy-id`.
