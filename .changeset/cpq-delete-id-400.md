---
'@dainamite/cpq': patch
---

CPQ DELETE routes (specifications, offerings, attributes, charges, relationships, bundle slots, offering components, pricing tables and entries, price rules, wizards, inventory subscriptions, items and assets) answer 400 instead of 500 when the request has no JSON body, and also accept the id as `?id=`.
