---
"@dainamite/cpq": minor
---

Inactive and soft-deleted pricing tables no longer price: such a charge is flagged `pricingUnavailable` and left out of totals, the quote line turns incomplete with V-LINE-2, and the transitions to with_customer / accepted, conversion and activation refuse with 422 `PRICING_UNAVAILABLE` (`POST /api/cpq/quotes/price` lists it in `pricingErrors`); product charges can no longer be saved with a changed pricing table that is deleted (400 V-CHG-4). See MIGRATION.md.
