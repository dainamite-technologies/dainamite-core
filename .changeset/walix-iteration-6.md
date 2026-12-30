---
'@dainamite/billing': minor
'@dainamite/cpq': minor
'@dainamite/cpq-billing-connector': patch
---

Billing: with "Waive the days after the grace" (`unfundedDaysPolicy: waive`) the grace days are charged, because the service was on, and only the lapsed days after them are waived; a payment that reactivates the account must cover one full period and the grace days. The start day is now the first grace day: 7 days from 24 Dec end on 30 Dec. A grace that already runs keeps its last day. No migration.

CPQ: a subscription takes the status of its items. When all of them are suspended, paused or in grace, so is the subscription, and the list, its status filter and the header say so. Item actions work on suspended and paused subscriptions, and amend, renew and cancel on a subscription in grace. A data-only migration brings stored subscriptions in line: run `yarn mercato db migrate`.

CPQ billing connector: for a lapsed account the Billing account card on the subscription shows "To reactivate", the full payment with the charged grace days, instead of the shortfall of the period alone.
