---
'@dainamite/billing': patch
---

Billing item form: the price phases now sit with the price in a **Rate** section, and charge timing, prorate and billing period move to a new **Billing settings** section (recurring items only). Fields, validation and payloads are unchanged. New i18n key `billing.items.form.billing_settings.title` (en/es/de/pl). The billing period and duration unit pickers agree with the number typed next to them ("1 month", "5 months"; Polish "1 miesiąc", "5 miesięcy").
