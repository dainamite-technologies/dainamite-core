---
"@dainamite/cpq": minor
---

Add two documented public entry points: `@dainamite/cpq/fulfillment` (fulfillment-time attribute helpers such as `activeFulfillmentAttributes`, `missingRequiredFulfillment`, `filledFulfillmentValues`, plus the refusal text helpers `activationDateErrorText` and `arcEffectiveDateErrorText` and their codes) and `@dainamite/cpq/fulfillment/editor` (the `FulfillmentValuesEditor` component, client only). Apps can now build their own activation or device-details screens on the same editor without deep imports. See the README section "Public entry points".
