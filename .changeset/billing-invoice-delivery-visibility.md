---
"@dainamite/billing": minor
---

Invoice email delivery is visible on the invoice list: a new "Email" column (Sent / Failed / Not sent) and an "Email delivery" filter, backed by `delivery_status` and the `delivery=not_sent|sent|failed` filter on `GET /api/billing/invoices` (also on the `billing.list_invoices` AI tool). A failed automatic document email now sends an in-app notification (`billing.invoice.send_failed`) to the organization's users with `billing.invoice.send`, linking to the invoice.
