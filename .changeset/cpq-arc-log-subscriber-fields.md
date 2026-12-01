---
'@dainamite/cpq': patch
---

ARC log subscribers read the fields the subscription events really carry (effective date, term, item counts, merged subscription id) instead of fields removed when the payloads were reshaped for billing; log lines no longer print `undefined`.
