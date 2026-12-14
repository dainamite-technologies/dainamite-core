---
"@dainamite/billing": minor
---

Initial Build feedback.

- The account's "Prepaid balance" card is a UMES component (`BILLING_PREPAID_BALANCE_CARD_HANDLE`, `section:billing.account.prepaid-balance`) that a host can hide or replace.
- `POST /api/billing/wallet-payments`: `externalReference` is optional (an empty string counts as none). A payment without it gets a unique source reference and no gateway transaction id.
- New billing setting `servicePeriodEndDisplay` (`'last_day'` by default, or `'next_day'`): customer documents can print the period end as the day after the last day. Display only. Migration `Migration20261214100000_billing_service_period_end_display` adds the column.
- New "Billing accounts" tab on the customer person and company pages, listing the customer's billing accounts.
