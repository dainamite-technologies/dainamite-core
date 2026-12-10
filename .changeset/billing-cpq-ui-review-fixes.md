---
'@dainamite/billing': patch
'@dainamite/cpq': patch
---

Browser UI review fixes for prepaid funding and dated CPQ operations. Billing: the account forms no longer save an out-of-range renewal or installation grace (for example 30) as the organization default; the value is sent as entered and refused with a translated field error (new i18n key `billing.validation.grace_days_range`, also used by the settings page). The item page shows the VAT category label in the UI language instead of the code. The settings switches have accessible names. `GET /api/billing/transactions` returns `invoice_id` (additive). CPQ: the activation and device details dialogs announce the button text instead of the shortcut, and the activation dialog clears a server error when an input changes.
