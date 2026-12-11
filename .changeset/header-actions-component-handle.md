---
"@dainamite/cpq": minor
"@dainamite/billing": minor
---

Make every record page's header action row a UMES component handle: `section:<spot id with ':' turned into '.'>` (`detailHeaderActionsComponentId(spotId)`), for example `section:cpq.order.detail.header-actions`. A module's `widgets/components.ts` can now hide or replace a built-in header button by its id with a `propsTransform` (`hideHeaderActions(...ids)`, `replaceHeaderAction(id, render)`), or wrap or replace the whole row. The CPQ order page publishes its handle and button ids in `CPQ_ORDER_HEADER_ACTIONS.componentId` and `CPQ_ORDER_HEADER_ACTIONS.actionIds` (`activate`, `cancel`, `view-sales-order`, `source-quote`). Without an override every row renders as before.
