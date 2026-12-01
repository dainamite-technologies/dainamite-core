---
"@dainamite/cpq": minor
---

Billing period per recurring charge and subscription status actions (spec 2026-11-26 line period & status, D5 + D6).

- Product charges get `billingPeriodUnit` (`month` | `year`) and `billingPeriodInterval` (default every 1 month; migration `Migration20261126100000_cpq_charge_billing_period`). The price is per that period; the offering charge editor and catalog show it ("480,000 / year"). Only MRC charges can have a non-monthly period (V-CHG-2).
- Billing period limit (V-CHG-3): up to every 24 months, 36, 48 or 60 months (whole years), or up to every 5 years, the periods billing can bill. Create and update answer 400 otherwise, also an update that sends only the unit or only the interval (checked on the resulting charge).
- Resolved charges carry `billingPeriod` (absent = monthly); quote, order and subscription item charges inherit it. MRC totals and deal value use the monthly equivalent; charge tables show the price per period and the monthly equivalent.
- `cpq.subscription.activated` and ARC `addedItems` / `changedItems` emit one recurring charge per distinct period, priced per period, with `billingPeriod` (omitted for every 1 month).
- New statuses `paused` and `grace` for subscriptions and items (XD-215 state machine updated). New `POST /api/cpq/inventory/subscriptions/actions` pauses, suspends, puts in grace, resumes or terminates a whole subscription or one item, with dates, charge behaviour and reason (migration `Migration20261126110000_cpq_inventory_status_periods`).
- New events `cpq.subscription_item.status_changed` and `cpq.subscription.terminated`, emitted after commit. The legacy status route now runs these moves as actions, so suspend / terminate from the inventory reach billing.
- Effective dates: an action dated after today is scheduled (`scheduledStatuses` on the subscription and its items; the status changes on that day) and billing gets the event at once. The response carries `effect` (`now` | `scheduled` | `dates_only`). A resume dated on or before a scheduled stop cancels it; the `cpq.subscription_item.status_changed` event lists it in `cancelledScheduled`. A subscription or item that ends (terminate, ARC cancel, ARC item cancel, merge renew, expiry) drops its scheduled changes. Refusals are 409 with a `code` (`action_not_allowed`, `subscription_not_running`, `nothing_to_resume`).
- Daily worker `cpq:apply-scheduled-statuses` (queue `cpq-inventory-status-schedule`, scheduled per organization at 00:15 UTC) applies the changes whose date has come and resumes stops whose end date passed, with a change-log entry and the same events. **Upgrade step:** new tenants get the schedule from `setup.ts`; for existing tenants run `yarn mercato cpq status-schedule` once (add `--run` to apply due changes at once).
- New AI tool `cpq.change_subscription_status` (approval card in the operator's language), allowlisted on the quoting assistant. Inventory detail page gets status action dialogs.
- `cpq.subscription.activated`: an order without a customer snapshot (e.g. created through the API) now names its customer from the customer record (`customerName`), never by id.
