---
'@dainamite/cpq-billing-connector': patch
---

The Billing account card on the CPQ subscription page reloads whenever the page reloads the subscription, not only when its status changes. After a plan change that keeps the subscription active but moves the account into grace, the card now shows Grace, the shortfall and the grace end without a page reload.
