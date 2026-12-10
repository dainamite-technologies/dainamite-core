---
'@dainamite/billing': minor
---

Wallet reservation for funded prepaid accounts (spec `.ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md`, Phase 3, UC-B2).

New setting `prepaidFundingMode` (`off` by default, or `reserve`). With `off` nothing changes on any path: no new lock and no reservation writes. With `reserve` every prepaid account holds a reservation for its next period close: `reserved = min(requirement, max(balance, 0))`, where the requirement is the forecast of the next close's debit (same engine as the close) plus accepted increases. Every wallet debit clamps the reservation in the same statement as the balance change, every credit (wallet payment, top-up capture, convert-to-top-up, positive manual adjustment) refreshes it, and the period close settles the reserved part of its debit and releases the rest. Switching back to `off` releases open reservations.

New endpoints (features `billing.funding.view` and `billing.funding.manage`): `GET /api/billing/accounts/{id}/funding`, `POST /api/billing/accounts/{id}/reservation/increase` (idempotent on `idempotencyKey`; 409 `billing.reservation.insufficient_funds` with `shortfall` and no change), `POST /api/billing/accounts/{id}/reservation/release-increase` and the read-only `POST /api/billing/accounts/{id}/reservation/preview`. Matching commands `billing.reservations.increase` and `billing.reservations.release_increase`, and AI tools `billing.get_account_funding`, `billing.preview_reservation`, `billing.increase_reservation`, `billing.release_reservation_increase`. The settings page gets a funding mode switch and the prepaid account panel a read-only reservation view. New migration `Migration20261210020000_billing_reservation` (additive).
