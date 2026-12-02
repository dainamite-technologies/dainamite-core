---
name: billing-connector
description: "The CPQ to billing glue, `@dainamite/cpq-billing-connector` (module `cpq_billing_connector`). Load when a task touches how CPQ subscription lifecycle events reach billing: `cpq.subscription.activated` (account resolve or create, Billing Items per charge), `amended`, `renewed`, `cancelled`, `terminated`, `merged`, `superseded`, item status changes; the connector retry queue (`cpq-billing-connector-retry`, never-throw subscribers, stale retries); ARC end dates, re-rating on price change, bill start per line, earliest activation guard, the deterministic `source_ref` keys, the order billing setup (Billing tab on the CPQ order page, `cpq_billing_connector_order_setups`), or the `cpq_billing_connector.get_order_setup` AI tool."
---

# Billing: CPQ to Billing Connector

Read the parent [`billing`](../SKILL.md) skill first (invariants 13 and 14),
then the CPQ side: [`cpq/arc`](../../cpq/arc/SKILL.md),
[`cpq/inventory`](../../cpq/inventory/SKILL.md), [`cpq/orders`](../../cpq/orders/SKILL.md).
`CN` = `packages/cpq-billing-connector/src/modules/cpq_billing_connector`.

## Purpose

CPQ knows nothing about billing and billing knows nothing about CPQ. The
connector listens to CPQ events and writes Billing Accounts and Billing Items
through billing's command bus. Proration is billing's job (Spec A). The
connector only sets dates and prices.

## Canonical files

| Concern | File |
|---|---|
| Billing facade: reads through the EM, writes only through billing commands, `auth: null` system context | `CN/lib/billingApiClient.ts` |
| Charge to Billing Item mapping, `source_ref` keys | `CN/lib/chargeMapper.ts` |
| ARC end dates (day before the change, clamped to bill start) | `CN/lib/arcEndDate.ts` |
| Bill start for lines added by amend / renew | `CN/lib/arcBillStart.ts` |
| Re-rating on a changed recurring price (#126) | `CN/lib/arcRerate.ts` |
| Earliest activation date of an ARC order | `CN/lib/earliestActivation.ts` |
| Order references in descriptions / reasons | `CN/lib/orderReference.ts` |
| Order billing setup: resolution and form | `CN/lib/orderSetupResolution.ts`, `CN/lib/orderSetupForm.ts`, `CN/services/orderSetupService.ts`, `CN/commands/orderSetup.ts` |
| Mutation guard `activation-before-billing-start` | `CN/data/guards.ts` |
| Entity and validators | `CN/data/entities.ts`, `CN/data/validators.ts`, migration `CN/migrations/Migration20261115000000_cpq_billing_connector_order_setups.ts` |
| Subscribers (all `persistent: true`, never throw) | `CN/subscribers/cpq-subscription-{activated,amended,renewed,cancelled,terminated,merged,superseded,item-status-changed}.ts`. Each exports its handler object (`subscription<Event>Handler`: `apply`, optional `staleReason`, `operatorFix`) and an `apply<Event>` function that throws; the default export only calls `runConnectorEvent` |
| Retry queue (own retries, never throw): guard, job, worker side | `CN/lib/connectorRetry.ts` (queue `cpq-billing-connector-retry`, delays 1, 5, 15, 60 min) |
| Event name to handler map (one map, no duplicated logic) | `CN/lib/connectorEventHandlers.ts` |
| Retry worker | `CN/workers/connector-retry.ts` (id `cpq_billing_connector:retry-event`, concurrency 1, not `schedulerSafe`) |
| CPQ state for stale checks and the subscription label (code and name) in logs | `CN/lib/cpqSubscriptionState.ts`, `CN/lib/arcRetry.ts` |
| Route | `CN/api/order-setups/[orderId]/route.ts` (GET, PUT) |
| Billing tab widget | `CN/widgets/injection-table.ts`, `CN/widgets/injection/order-billing-setup/`, `CN/components/orderSetup/` |
| AI tool and agent extension | `CN/ai-tools.ts` (`cpq_billing_connector.get_order_setup`), `CN/ai-agents.ts` |
| ACL | `CN/acl.ts`: `cpq_billing_connector.order_setup.view`, `.manage` |

## Event contract

| CPQ event | Connector action |
|---|---|
| `activated` | Resolve the account: one already used by an earlier delivery of this event, else the operator's order setup choice, else the customer's newest active account in the order currency, else create one. Record it on the setup row (`applied_at`) **before** creating items. Then one Billing Item per charge (one-time and recurring split). |
| `amended` | Create items for added lines on the subscription's own account. End removed lines. Re-rate lines whose recurring price changed. |
| `renewed` | Extend `bill_end_date` on items running to the old term end, end removed lines the day before the new term, create added lines, re-rate changed lines. |
| `cancelled` | Set `bill_end_date` on the subscription's items from `effectiveDate`. CPQ owns the cancellation policy. |
| `merged` | Re-link items from the source subscriptions to the merged subscription. |
| `superseded` | End items still open on the superseded subscription (usually finds none). While CPQ shows the source merged into another subscription and items are still on it, fail (`MergeNotInBillingError`) so the event is retried after the merge. |
| `terminated` | End the listed items (or all, `wholeSubscription`) like a cancel. |
| `subscription_item.status_changed` | Status periods on the items (pause, suspend, grace, resume), `lib/itemStatus.ts`. |

## Invariants

- **Idempotent on redelivery.** `source_ref` is `cpq-<subId>-<subItemId>-<chargeType>`, so a re-fired event hits billing's `source_ref` guard. Re-rated items carry the order id (or effective date) in their key.
- **Bill start per line:** operator override, then CPQ service start, then the order's default bill start, then the activation (or event) date.
- **End dates** are the day before the change takes effect, but never more than one day before the item's own bill start (`arcEndDate.ts`).
- **One-time charges are never re-billed** on re-rating.
- **Writes go only through billing commands**, never direct entity writes.
- **Never throw from a subscriber; the connector owns its retries.** A persistent subscriber that throws makes the events worker re-run every persistent subscriber of the event (workflow triggers, business rules, webhooks: lessons, "framework"). `runConnectorEvent` runs the handler inline in a guard (container build included); on failure it enqueues `{ event, payload, attempt: 1, firstAttemptAt }` on `cpq-billing-connector-retry`. The worker re-runs the same handler by event name, re-queues after 5, 15, 60 minutes, then logs an error naming the subscription (`SUB-0042 (name)`) and the handler's `operatorFix`, and returns. An enqueue failure is logged the same way. Separate worker processes need `yarn mercato queue worker cpq-billing-connector-retry`.
- **Idempotent after a partial failure, not only on redelivery.** Activation records the account on the setup row before items; a retry in "new account" mode reuses an account created since the failed run started (`reuseCreatedSince`), so a failure between `billing.accounts.create` and `markApplied` never makes a second account. Amend / renew without any billing account (activation not in billing yet) throw `SubscriptionNotInBillingError` and are retried after it, instead of being dropped.
- **A late retry never overrides a newer state.** Before a retry the worker runs the handler's `staleReason`; a stale retry is skipped with an error for the operator: activation once CPQ shows the subscription `terminated` / `expired` / `superseded` (or gone); amend / renew after a newer ARC change from another order (`listChangeLog`) or the end; a stop status (pause, suspend, grace) CPQ no longer holds on the items, current or scheduled. Cancel, terminate, superseded and merge need no check: end dates only move earlier and a re-link finds nothing left. A resume never touches a later period. Unreadable CPQ means "go ahead".
- **Package rules:** peers only (`@dainamite/billing`, `@dainamite/cpq`), FK strings only, register after `cpq` and `billing` in `src/modules.ts`. Release the connector together with any billing contract change (`packages/billing/MIGRATION.md`, Spec A: an older connector next to newer billing double-charged).
- **Seeds:** during `mercato init` the persistent subscribers do not run inline. Call the handler itself inline, `applySubscriptionActivated(container, payload)` (it throws), not the subscriber default export (which would queue a retry and hide the failure) (lessons, "CPQ").

## Traps

- `packages/cpq-billing-connector/README.md` still says proration lives in the connector via `cycleContaining`. It does not. The amended subscriber's comment is right: billing prorates.
- Rebuild with `yarn build:packages` after changing billing exports. The connector compiles against billing's `dist`.
- The connector has no `__integration__` spec. The order billing setup spec still lists its Playwright scenario as pending.
- Inline subscribers and the retry worker are separate processes: a retry and a newer inline event of the same subscription can run at the same time. The stale checks cover a retry that runs after the newer event, not one racing it.
- An amendment that adds items while the customer already has another billing account, and this subscription's activation is still waiting on the retry queue, goes to that other account (the `findAccountByCustomer` fallback). Pre-existing; rare.

## Tests to run

```bash
yarn test packages/cpq-billing-connector
```

Main files: `CN/__tests__/subscribers/{activated,amended,accountSeed,arcBillStart,arcEndDates,renewedRemovals,retryQueue}.test.ts`, `CN/__tests__/lib/connectorRetry.test.ts`,
`CN/__tests__/lib/{chargeMapper,arcEndDate,arcRerate,earliestActivation,orderSetupForm,orderSetupResolution}.test.ts`,
`CN/__tests__/services/`, `CN/__tests__/data/guards.test.ts`, `CN/__tests__/ai-tools/order-setup-ai-tool.test.ts`,
`CN/__tests__/package-isolation.test.ts`.

## Related docs

- [`.ai/specs/2026-11-15-cpq-billing-connector-order-billing-setup.md`](../../../specs/2026-11-15-cpq-billing-connector-order-billing-setup.md)
- [`.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../../specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md) (Part 2: ARC end dates, earliest activation, credit reasons)
- [`manuals/cpq-billing-end-to-end.md`](../../../../manuals/cpq-billing-end-to-end.md) (Polish, operator walk-through)
- [`manuals/xd-250-arc-flow.md`](../../../../manuals/xd-250-arc-flow.md)
- [`packages/cpq-billing-connector/README.md`](../../../../packages/cpq-billing-connector/README.md) (see trap above)
