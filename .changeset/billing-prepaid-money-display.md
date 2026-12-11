---
"@dainamite/billing": patch
---

Prepaid wallet and transactions show money, not raw decimals.

- The prepaid panel on the billing account page loads the balance and the credit status independently. A role allowed to see the balance but not the credit status (`billing.credit.view`) used to get "- COP" on the wallet card while the account header showed the balance; it now sees the balance and the credit row is hidden.
- Balances, the low-balance threshold, credit used / limit and transaction amounts and balances are formatted as money in the account currency and the app locale ("COP 79,900" instead of "79900.0000"): prepaid panel, transactions list and detail, top-ups list and statement detail.
