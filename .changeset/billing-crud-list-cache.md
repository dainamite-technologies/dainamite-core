---
"@dainamite/billing": patch
---

Billing item and account writes made outside their CRUD routes (the CPQ connector's subscribers, `POST /api/billing/items/change-price`, AI tools) and every Bill Run now clear the cached CRUD API list pages (`ENABLE_CRUD_API_CACHE`). Before, `GET /api/billing/items` kept serving the old page, so an item dropped at renewal (or amended, cancelled, re-priced) still showed no end date, and a run's `billed_to_date`, run rows and outcomes lagged until the cache TTL. No consumer action needed.
