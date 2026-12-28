---
'@dainamite/billing': minor
'@dainamite/cpq': minor
---

Walix Iteration #5. Billing and CPQ order / quote / subscription lists search every visible column: names (account, customer), statuses and types by their label, dates and amounts; the transactions and statements lists have a search box. The Reservation panel has "Modify Period": it changes the last day of the grace an account is in now and the renewal grace of the following periods, and asks before a day that has already passed suspends the account (`POST /api/billing/accounts/{id}/funding/modify-grace`, event `billing.account.funding_grace_changed`, AI tool `billing.modify_grace`). The service period end setting (`next_day`: Dec 16 - Jan 16) applies to the back-office screens, not only to the documents. New `GET /api/billing/display-settings`. No migration.
