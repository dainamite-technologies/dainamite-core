---
"@dainamite/cpq-billing-connector": minor
---

Subscription billing account card (spec `2026-12-15-walix-iteration-2-feedback`, K1). The "Billing account" button in the CPQ subscription header is replaced by a "Billing account" card under the subscription's detail cards: per billing account the name (link to the account), mode, active state, funding state, balance (prepaid, with its status) or balance due (postpaid), overdue amount and count, shortfall and grace end when billing sends them, next bill date and the last invoice. Same features as before (`billing.item.view`, `billing.account.view`); the account row and the account summary load independently, so one failing read never blanks the card.

**Consumer action.** The widget `cpq_billing_connector.injection.subscription-billing-account` moved from `cpq.subscription.detail:header-actions` to `cpq.subscription.detail:cards`, which `@dainamite/cpq` renders from 1.10.0. Upgrade `@dainamite/cpq` to 1.10.0 or later together with this release: with an older cpq the spot does not exist, so the subscription page shows neither the old button nor the card. An app that hid or replaced the widget in the header spot must move that override to the cards spot. Funding state, shortfall and grace end show with a `@dainamite/billing` that returns them on the accounts list; with an older billing the card leaves them out.
