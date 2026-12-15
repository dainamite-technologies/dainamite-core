---
"@dainamite/cpq-billing-connector": patch
---

The subscription Billing account card formats money like its host CPQ subscription page (`en-US` currency format), so the page no longer mixes `COP 79,900` with `115.081 COP`; dates already follow the UI language through `formatDisplayDate`, as the page now does too.
