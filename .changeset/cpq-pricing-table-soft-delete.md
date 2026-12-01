---
"@dainamite/cpq": patch
---

The price engine no longer prices from soft-deleted or inactive pricing tables: such a charge is flagged `pricingUnavailable`, left out of totals, and makes the quote line incomplete with V-LINE-2 (`POST /api/cpq/quotes/price` lists it in `pricingErrors`); product charges can no longer be saved with a deleted pricing table (400 V-CHG-2).
