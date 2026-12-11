---
"@dainamite/cpq": minor
---

Walix manual-test findings.

- Order and asset pages name a person customer (the order and asset GET responses add `customerName`, read from the customers module for companies and people alike) instead of showing the id.
- An item added by an Amend or Renew is named after its offering, like on a new sale ("Walix Plus 900 Mbps", not the specification name).
- A plan change keeps the loaned device: when an amend cancels the item a delivered or active device belongs to and adds a device of the same kind under the new plan's bundle, the device moves to the new item with its status, serial and billing (change log entry `move_asset`). A device swap under a kept bundle still returns the old device.
- The subscription name follows a plan change: a removed item's name in the subscription name is replaced by the added item's name (operator-edited names stay).
- The subscription change log shows option labels for device details (`valueLabel` / `previousValueLabel` on `fulfillment` entries) and renders device entries (added, taken back, kept).
- A resume dated on or before the start of the stop in force ends it at once (it used to get an end date before its start, "Grace period from 11 Jan until 10 Jan"); such stored rows read "cancelled by the resume from ...".
- New public entries `@dainamite/cpq/wizard` (`WizardRunner`, built-in step types and components, `defineWizardStepType`, step type registry and types) and `@dainamite/cpq/header-actions` (header action spots and helpers of every CPQ record page).
- Wizard definitions: `POST /api/cpq/wizards` refuses a step type outside letters, digits, `_` and `-` (the rule of `defineWizardStepType`) with 400; `PUT` refuses it only for a step type the definition did not already store, so existing definitions keep saving.
- Status actions take an optional structured `reasonCode` beside `reason` (kept as `statusReasonCode` on the rows, per scheduled change, in the change log and as `reasonCode` in `cpq.subscription_item.status_changed` and `cpq.subscription.terminated`).
- Resume takes an opt-in `keepLaterStops: true`: it ends only the stop in force and keeps the stops scheduled after the resume date. The default is unchanged.
- The wizard run page `/backend/cpq/wizards/<code>` uses the full content width.
