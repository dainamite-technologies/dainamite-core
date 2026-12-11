---
"@dainamite/cpq": minor
"@dainamite/cpq-billing-connector": minor
---

Invoice lines can carry the CPQ charge name. CPQ now sends an optional `name` on each charge of the `cpq.subscription.activated` / `amended` / `renewed` payloads (the CPQ charge name, or several joined with " + "; absent when a contributing charge has no name), next to the unchanged generic `description`. The connector uses it as the Billing Item text (`Fibra 300 - Servicio mensual` instead of `Fibra 300 - Recurring charge`) when the new connector setting `invoice_line_charge_names` is on. The setting is off by default, so existing installations keep today's invoice text: turn it on with `yarn mercato cpq_billing_connector invoice-line-names --on [--tenant <id>]` or `setInvoiceLineChargeNames(container, true, { tenantId })`. Needs the Open Mercato `configs` module. Only Billing Items created after the switch change; `source_ref` keys stay the same.
