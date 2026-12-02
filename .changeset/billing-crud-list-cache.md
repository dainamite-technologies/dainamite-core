---
"@dainamite/billing": patch
---

Billing writes made outside their CRUD routes now clear the cached CRUD API list pages (`ENABLE_CRUD_API_CACHE`): item and account commands (CPQ connector subscribers, `POST /api/billing/items/change-price`, AI tools), every Bill Run (items, accounts, runs, outcomes, ledger, usage, statements), deleting a test / dry run, the stale-run reaper, manual balance adjustments (the Transactions list key is `billing.account.transaction`, not the adjust route's `billing.transaction`), prepaid usage uploads (Transactions list too), top-up capture / failure / cancellation / expiry and payment-to-top-up conversion. Before, those lists kept serving the old page until the cache TTL: for example an item dropped at renewal still showed no end date. `reapStaleBillRuns`, `captureTopup` and `transitionTopupByPaymentId` take an optional cache container as their last argument. No consumer action needed.
