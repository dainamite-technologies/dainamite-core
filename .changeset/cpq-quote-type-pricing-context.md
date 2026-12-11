---
"@dainamite/cpq": minor
---

Add the documented pricing-context key `quote_type` (`new`, `amend`, `renew`, `cancel`). CPQ merges it into the pricing configuration of every quote line (add line, update line, recalculate), so a price rule, a charge applicability condition or a pricing-table dimension can depend on the quote's type, for example `quote_type` not equals `new`. A quote context value or attribute named `quote_type` still wins, so existing configurations price as before. The price rule form names the key. See the README section "Pricing context".
