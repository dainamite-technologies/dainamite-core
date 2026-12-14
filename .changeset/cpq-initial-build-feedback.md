---
"@dainamite/cpq": minor
---

Initial Build feedback.

- Customer name and link: order, quote, asset and subscription detail responses add `customerKind` next to `customerName`; the order and quote lists add `customerName` and `customerKind` per row and show a Customer column. Every page links the name to the person or company detail page.
- Reference attributes: a line configuration may carry `_referenceLabels` (attribute key to label); CPQ views show the label instead of the stored id.
- The order page's refresh also reloads the linked subscription card.
- Device details captured at activation are written into the subscription's `created` change log entry (its initial definition) instead of a separate `fulfillment` entry. Later captures still get their own entry.
- `CPQ_SUBSCRIPTION_HEADER_ACTIONS` gains `componentId` (`section:cpq.subscription.detail.header-actions`), `actionIds` (amend, renew, cancel) and `statusActionIds`, so a host can hide or replace the subscription page's buttons.
- New CPQ settings, both off by default: `subscriptionNaming` (`'lines'` or `'code'`, name new subscriptions by their code) and `allowActivationBeforeOrderDate` (accept an activation date before the order date). Migration `Migration20261214100000_cpq_settings_naming_activation` adds the columns.
