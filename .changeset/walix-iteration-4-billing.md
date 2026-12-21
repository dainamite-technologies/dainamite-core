---
'@dainamite/billing': minor
'@dainamite/cpq': patch
---

Walix Iteration #4. The customer link on a billing account opens the customer page with the Billing and Inventory tabs (`people-v2` / `companies-v2`). The customer Billing and Inventory tabs have icons. `GET /api/billing/customers/{id}/summary` adds `attention[]` and the Needs attention card says why each account needs attention (grace until, lapsed since, shortfall, suspended lines, overdue). `POST /api/billing/accounts/{id}/reservation/increase` takes the optional `onShortfall: 'grace'` and `graceFrom`: without enough available money the increase is accepted, the wallet holds what it has and a funded account enters installation grace from `graceFrom`; releasing that increase ends the grace it started. Without `onShortfall` nothing changes.
