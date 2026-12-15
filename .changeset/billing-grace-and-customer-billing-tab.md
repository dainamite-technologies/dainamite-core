---
"@dainamite/billing": minor
---

Grace periods are visible and the customer page has a full Billing tab (Walix iteration 3). The account Overview shows the installation and renewal grace days in force and whether each is the organization default; the Reservation panel shows the days left, and the expected end of grace before the first funding decision; the account header says "Grace until" or "Lapsed since". The customer tab "Billing accounts" is now "Billing": summary cards and the sub-tabs Billing accounts, Invoices and Payments. New route `GET /api/billing/customers/{id}/summary` and AI tool `billing.get_customer_summary`; `GET /api/billing/invoices` and `/payments` take `customerId` and `customerKind`. No migration.
