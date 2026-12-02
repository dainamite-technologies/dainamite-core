---
"@dainamite/cpq": patch
---

CPQ writes to core `SalesQuote` / `SalesOrder` rows (quote create, ARC quote from a subscription, attaching a target subscription, every priced quote write and status change, conversion, order activation and status changes) now clear the cached core Sales list pages (`GET /api/sales/quotes`, `/api/sales/orders` and their line lists, `ENABLE_CRUD_API_CACHE`). Before, a CPQ quote or converted order stayed missing or stale there until the cache TTL. No consumer action needed.
