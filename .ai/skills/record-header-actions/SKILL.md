---
name: record-header-actions
description: Keep every record (detail) page of a @dainamite/* package open for injected header buttons that sit in the SAME row as the page's own buttons, in a chosen order. Load automatically, without being asked, when you add or change a record / detail page (`backend/**/[id]/page.tsx` or any page showing one record) in packages/cpq, packages/billing, packages/cpq-billing-connector or a new @dainamite package; when you add, remove or reorder a header button on such a page; or when a customer app wants to add a button to a CPQ or billing record header ("add a button next to ...", "button in the same line", "przycisk w tej samej linii").
---

# Record header actions

Open Mercato's own spot `form-header:detail` renders BELOW `FormHeader`, so a
button injected there always gets its own row. Our packages fix that: every
record page renders its header buttons through `DetailHeaderActions`, which
merges the page's buttons with the widgets injected on the page's
`<module>.<entity>.detail:header-actions` spot into one row, sorted by priority.

| Package | Component | Contract (spot ids + built-in priorities) |
|---|---|---|
| `@dainamite/cpq` | `packages/cpq/src/modules/cpq/components/DetailHeaderActions.tsx` | `packages/cpq/src/modules/cpq/lib/detailHeaderActions.ts` |
| `@dainamite/billing` | `packages/billing/src/modules/billing/components/DetailHeaderActions.tsx` | `packages/billing/src/modules/billing/lib/detailHeaderActions.ts` |

The two components are copies (the packages do not depend on each other).
Change both, and both tests, together.

Cards, not buttons: the CPQ subscription page also has a card spot
`cpq.subscription.detail:cards` (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT`, exported
from `public/headerActions.ts`, declared in `lib/detailCards.ts`) for full-width
cards under the Subscription Details / Pricing cards, with the same context. The
connector's "Billing account" card uses it. It is a contract like the header
spots (rule 8).

## Rules

1. **Every record page uses it.** A new record page renders its header buttons
   only through `DetailHeaderActions`, also when it has no buttons of its own
   (`actions={[]}`). The guard test `detailHeaderActionsCoverage.test.ts` in
   each package fails for a `[id]` page without it.
2. **One spot per entity**: `<module>.<entity>.detail:header-actions`, entity in
   singular snake_case (`cpq.price_rule.detail:header-actions`). Declare it as
   `<MODULE>_<ENTITY>_HEADER_ACTIONS = { spotId, priorities } as const` in the
   package's `lib/detailHeaderActions.ts`; the page reads both from there.
3. **Priorities.** Higher renders further left. Own buttons go down from the
   left: 500, 400, 300, 200 (an in-between value such as 150 when a page has
   more buttons); a Delete button last gets 100. Buttons
   that never show together may share a value. A `.map` group shares one value
   (ties keep array order). A widget without priority gets 0, so it lands
   after the page's buttons. On a tie the page's own button comes first.
4. **Menus trail.** A "More actions" dropdown or a "..." menu goes into
   `trailing`, never into `actions`: it always stays the last element.
5. **Conditions live in `node`.** Keep a button's visibility rule in its entry
   (`node: canActivate ? <Button/> : null`), not by leaving the entry out, so
   the ids and priorities stay stable for consumers.
6. **Context** is `{ recordId, record, reload? }`: the route id, the record as
   the page loaded it, and a refetch when the page has one (declare it with
   `useCallback` before any early return). `reload` must not switch the page to
   its full loading view (that unmounts the widget): pass a silent refetch, e.g.
   `() => load({ silent: true })`. The widget also gets `record` as `data` and
   the module's `sharedState`, as with Open Mercato's `InjectionSpot`.
7. **Non-buttons stay outside.** Hidden file inputs, dialogs and spinners render
   next to `DetailHeaderActions`, not inside `actions`.
8. **Contract.** A new spot, a removed spot, or a changed built-in priority goes
   in a changeset (`.changeset/*.md`) and the package README's
   "Header action spots" table. Removing a spot or changing a priority is
   breaking: add a `MIGRATION.md` entry too.

## Page side (inside the package)

```tsx
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { DetailHeaderActions } from '../../../../components/DetailHeaderActions'
import { CPQ_ORDER_HEADER_ACTIONS } from '../../../../lib/detailHeaderActions'

<FormHeader
  mode="detail"
  title={order.orderNumber}
  actionsContent={
    <DetailHeaderActions
      spotId={CPQ_ORDER_HEADER_ACTIONS.spotId}
      context={{ recordId: cpqOrderId, record: order, reload: reloadOrder }}
      actions={[
        { id: 'view-sales-order', priority: CPQ_ORDER_HEADER_ACTIONS.priorities.viewSalesOrder, node: <Button ...>...</Button> },
        { id: 'activate', priority: CPQ_ORDER_HEADER_ACTIONS.priorities.activate, node: canActivate ? <Button ...>...</Button> : null },
      ]}
      trailing={<MoreActionsDropdown items={...} />}
    />
  }
/>
```

Pages with a hand-made header (no `FormHeader`) put `DetailHeaderActions`
inside their own `flex flex-wrap items-center gap-2` action container.

## Consumer side (a customer app or another package)

```ts
// src/modules/<app_module>/widgets/injection-table.ts
import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'cpq.quote.detail:header-actions': [
    // View Sales Quote is 500, Add Offering 400: 450 puts it between them.
    { widgetId: '<app_module>.injection.quote-pdf', priority: 450 },
  ],
}
export default injectionTable
```

The widget (`widgets/injection/quote-pdf/widget.ts` + `widget.client.tsx`)
renders ONE inline element, a `Button` from `@open-mercato/ui/primitives/button`,
no wrapper `div`, no helper text (use `title` for a hint). It reads
`context.recordId` / `context.record` and calls `context.reload?.()` after it
changes the record. Gate it with `metadata.features`. Run `yarn generate`
after adding the widget.

## Hiding or replacing a built-in button (UMES component handle)

`DetailHeaderActions` resolves its row through `useRegisteredComponent` with the
handle `detailHeaderActionsComponentId(spotId)`:
`section:<module>.<entity>.detail.header-actions` (the spot id, `:` turned into
`.`). A consumer's `widgets/components.ts` adds a `propsTransform` override on
that handle; `hideHeaderActions(...ids)` and `replaceHeaderAction(id, render)` in
the package's `lib/detailHeaderActions.ts` build it. The ids are the `id` of
each `actions` entry. A page whose ids are a public contract lists them in its
constant's `actionIds` (CPQ order and subscription pages today) and uses them in the page; a
removed or renamed listed id is breaking (changeset + `MIGRATION.md`). Keep the
row a module-level component (the hook needs a stable fallback).

## Checklist for a new record page

- [ ] Constant `<MODULE>_<ENTITY>_HEADER_ACTIONS` in `lib/detailHeaderActions.ts`
- [ ] Header buttons go through `DetailHeaderActions`, menus in `trailing`
- [ ] Context `{ recordId, record, reload? }`
- [ ] Spot listed in the package README "Header action spots" table
- [ ] Changeset names the new spot
- [ ] `detailHeaderActionsCoverage.test.ts` passes
