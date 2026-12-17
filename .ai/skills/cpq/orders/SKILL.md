---
name: cpq-orders
description: CPQ quote-to-order conversion and order lifecycle in `packages/cpq` - conversion guards, `CpqOrderConfiguration` / line rows, order statuses, order activation (new sale and ARC), the `cpq.subscription.*` events that feed billing, the CPQ order pages and the order tab on the sales order. Load when modifying `cpqOrderService`, `api/orders/*`, the `cpq_order_*` tables, or anything that happens on activation.
---

# CPQ - Orders and Quote-to-Order

Paths are relative to `packages/cpq/src/modules/cpq/` unless they start at the repo root.

## Canonical files

| Concern | File |
|---|---|
| Order service | [`services/cpqOrderService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqOrderService.ts): `convertQuoteToOrder`, `transitionOrderStatus`, `activateOrder`, `createInventoryFromOrder`, event emitters |
| Order pricing summary | `services/orderPricingSummary.ts` (quote-style waterfall from stored line charges) |
| Inventory service (called on activation) | `services/cpqInventoryService.ts` |
| Event payload helpers | `lib/activatedEventCustomer.ts` |
| Customer on the core sales order (snapshot, contact, addresses) | `lib/salesCustomerSnapshot.ts` (`resolveOrderCustomerReference`) |
| Entities | `data/entities.ts`: `CpqOrderConfiguration`, `CpqOrderLineConfiguration` |
| APIs | `api/orders/` (list, convert), `api/orders/[orderId]/`, `api/orders/[orderId]/status/`, `api/orders/[orderId]/activate/` |
| Backend pages | `backend/cpq/orders/page.tsx`, `backend/cpq/orders/[id]/page.tsx` (extra tabs via `lib/orderDetailInjection.ts`) |
| Shared pricing UI | `components/PricingSummaryCard.tsx`, `components/ChargeBreakdownTable.tsx`, `components/ArcLineDiff.tsx` (also used by the quote page) |
| Order tab on the sales order | `widgets/injection/order-cpq-tab/` |
| AI tools | `ai-tools/orders-pack.ts` |
| Statuses | `services/types.ts`: `CPQ_ORDER_STATUSES` (`draft`, `pending_activation`, `active`, `cancelled`, `fulfilled`) + `CPQ_ORDER_TRANSITIONS` |

## Mandatory reading

1. [`manuals/cpq-quote-to-order-conversion.md`](../../../../manuals/cpq-quote-to-order-conversion.md): happy path and edge cases
2. [`manuals/cpq-billing-end-to-end.md`](../../../../manuals/cpq-billing-end-to-end.md): what billing does after activation

## Domain rules

- **Order = sales order header + `CpqOrderConfiguration`.** Conversion
  creates `SalesOrder` / `SalesOrderLine` with `em.create` (number from
  `salesDocumentNumberGenerator`) and copies the quote's CPQ lines into
  `CpqOrderLineConfiguration`; the quote stays as it was.
- **Write what core sales would derive.** Because conversion bypasses the
  core sales commands, CPQ itself copies the sales quote's `customerSnapshot`,
  contact and billing / shipping address onto the order
  (`resolveOrderCustomerReference`; only when the quote has the same customer;
  no quote snapshot = one built from the customer record). The core Sales
  order page and the "New orders" widget read the customer from it. Orders
  converted by cpq 1.10.0 or older have none (encrypted, no SQL backfill). A new field
  on a created `SalesOrder`: check what the core command fills (lessons, "CPQ").
- **Conversion guards** (`OrderError`): quote status not blocked (409), not
  already converted (409), at least one line (422), no invalid stored price
  adjustment (`422 ADJUSTMENT_INVALID`), complete bundles
  (`422 BUNDLE_INCOMPLETE`), sellable top-level lines. Conversion copies the
  stored prices and never re-prices.
- **Internal source quote.** `sourceQuoteId` is the `CpqQuoteConfiguration`
  id. The order read model answers `sourceQuoteInternal` from the source quote
  it already loads, and the order page hides the Source quote header button
  when it is true (order-entry flows, [`../quoting/SKILL.md`](../quoting/SKILL.md)
  "Internal quotes"). Conversion and activation treat internal quotes like any
  other.
- **Activation** runs only from `draft` or `pending_activation` (otherwise
  409), so a second activate cannot duplicate inventory. New sale: creates
  the subscription (status `pending`), items and assets. ARC quote: routes to
  `applyAmendment` / `applyRenewal` / `applyMergeRenewal` / `applyCancel`,
  each idempotent per (order, subscription) through the change log, with
  optimistic locking on the subscription `version`.
- **Events after commit.** `activateOrder` is the only emitter of
  `cpq.subscription.activated` (new sale) and `amended` / `renewed` /
  `merged` / `cancelled` / `superseded` (ARC). The billing connector
  (`packages/cpq-billing-connector`) onboards and updates billing from them.
  Payload changes are a public contract: update the connector in the same
  PR and record it in `packages/cpq/MIGRATION.md`. See
  [`../SKILL.md`](../SKILL.md) "Events and the billing connector" and
  [`../../billing/SKILL.md`](../../billing/SKILL.md).

## Common tasks

### Add an order status

1. Extend `CPQ_ORDER_STATUSES` and `CPQ_ORDER_TRANSITIONS` in
   `services/types.ts`; extend `services/__tests__/types.test.ts`.
2. Update the status badge (`components/statusMaps.ts`) and the order page.
3. If activation must accept it, update the guard in `activateOrder`.

### Change what activation creates

1. Change `createInventoryFromOrder` (new sale) or `buildArcLineChange` /
   the `apply*` call (ARC).
2. Keep event emission after commit; extend the payload only additively.
3. Check the connector's subscriber and mapper
   (`packages/cpq-billing-connector/src/modules/cpq_billing_connector/`).

## Anti-patterns to flag in review

- Writing sales order rows outside `cpqOrderService`.
- Activation paths that bypass `cpqInventoryService`.
- Emitting `cpq.subscription.*` from inside the transaction, or the
  activation / ARC events from anywhere other than `activateOrder`
  (`terminated` and `subscription_item.status_changed` come from
  `cpqInventoryService`: status actions and deletes).
- Hardcoded status strings outside `services/types.ts`.

## Required detail pages

| Entity | List | Detail |
|---|---|---|
| CPQ order | `backend/cpq/orders/page.tsx` | `backend/cpq/orders/[id]/page.tsx` |
| Sales order | sales pages | CPQ adds `widgets/injection/order-cpq-tab/` |
| `CpqOrderLineConfiguration` | inline on order detail | inline |

## Tests

| Test file | Covers |
|---|---|
| `services/__tests__/cpqOrderService.test.ts` | conversion guards, state machine, activation guards, list / get (incl. `sourceQuoteInternal`), stored adjustment baseline, incomplete bundles |
| `services/__tests__/orderPricingSummary.test.ts` | order waterfall summary |
| `services/__tests__/types.test.ts` | `CPQ_ORDER_TRANSITIONS` |
| `lib/__tests__/activatedEventCustomer.test.ts` | activation event customer fields |
| `lib/__tests__/salesCustomerSnapshot.test.ts` | core sales customer snapshot, order customer reference |
| `__integration__/TC-CPQ-*.spec.ts` | quote to order to activation |

## Self-review checklist

- [ ] Conversion copies CPQ rows and stored prices; quote rows untouched
- [ ] Activation guarded by status; inventory only through `cpqInventoryService`
- [ ] Events after commit, payload additive or versioned, connector checked
- [ ] Order tab on the sales order still renders
- [ ] [`manuals/cpq-quote-to-order-conversion.md`](../../../../manuals/cpq-quote-to-order-conversion.md) updated if the flow changed
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
