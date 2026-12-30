---
name: billing-connector
description: "The CPQ to billing glue, `@dainamite/cpq-billing-connector` (module `cpq_billing_connector`). Load when a task touches how CPQ subscription lifecycle events reach billing: `cpq.subscription.activated` (account resolve or create, Billing Items per charge), `amended`, `renewed`, `cancelled`, `merged`, `superseded`, `terminated`, `cpq.subscription_item.status_changed` (billing line status periods); charge periods and price phases from CPQ, refused-charge and status-not-applied notifications; ARC end dates, re-rating on price change, bill start per line, earliest activation guard, the deterministic `source_ref` keys, the order billing setup (Billing tab on the CPQ order page, `cpq_billing_connector_order_setups`), or the `cpq_billing_connector.get_order_setup` AI tool."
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
| Charge to Billing Item mapping (own billing period, price phases, refusal of charges billing cannot hold), `source_ref` keys | `CN/lib/chargeMapper.ts` |
| CPQ item status to billing status periods (pure plan, replay-safe) | `CN/lib/itemStatus.ts` |
| Which Billing Items a status / terminate event hits (item plus its devices' asset ids, through `cpqInventoryService`) | `CN/lib/subscriptionItemTargets.ts` |
| What billing could not take: log with names, in-app notification to `cpq.inventory.manage` users | `CN/lib/billingSyncProblems.ts`, `CN/notifications.ts` (`cpq_billing_connector.charge_refused`, `cpq_billing_connector.status_not_applied`) |
| ARC end dates (day before the change, clamped to bill start) | `CN/lib/arcEndDate.ts` |
| Bill start for lines added by amend / renew | `CN/lib/arcBillStart.ts` |
| Re-rating on a changed recurring price (#126) | `CN/lib/arcRerate.ts` |
| Earliest activation date of an ARC order | `CN/lib/earliestActivation.ts` |
| Order references in descriptions / reasons | `CN/lib/orderReference.ts` |
| Order billing setup: resolution and form | `CN/lib/orderSetupResolution.ts`, `CN/lib/orderSetupForm.ts`, `CN/services/orderSetupService.ts`, `CN/commands/orderSetup.ts` |
| Mutation guard `activation-before-billing-start` | `CN/data/guards.ts` |
| Entity and validators | `CN/data/entities.ts`, `CN/data/validators.ts`, migration `CN/migrations/Migration20261115000000_cpq_billing_connector_order_setups.ts` |
| Subscribers (all `persistent: true`) | `CN/subscribers/cpq-subscription-{activated,amended,renewed,cancelled,merged,superseded,terminated,item-status-changed}.ts` |
| Route | `CN/api/order-setups/[orderId]/route.ts` (GET, PUT) |
| Billing tab widget | `CN/widgets/injection-table.ts`, `CN/widgets/injection/order-billing-setup/`, `CN/components/orderSetup/` |
| Subscription "Billing account" card (`cpq.subscription.detail:cards`, needs `@dainamite/cpq` 1.10.0+; a header button up to 6.3.0): items read for the accounts, then per account the list row and `/summary` loaded independently, and `/funding` for a lapsed account ("To reactivate") | `CN/widgets/injection/subscription-billing-account/`, `CN/lib/subscriptionBillingAccounts.ts`, `CN/lib/billingAccountCard.ts` (pure display model) |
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
| `superseded` | End items still open on the superseded subscription (usually finds none). |
| `subscription_item.status_changed` | paused / suspended / grace: a billing status period from `fromDate` (to `toDate` or open) with charge behaviour and reason; active (resume): closes the open period at `fromDate - 1`. Scheduled stops CPQ cancelled are removed first. Writes through `billing.items.status_periods.*` with `auth: null` (the only path billing accepts for CPQ lines). A conflict is logged and notified, the event still succeeds. |
| `terminated` | End items like `cancelled`: `wholeSubscription: true` ends all of the subscription's items, else only the listed items and their devices; already ended items are left alone. CPQ emits it from a terminate status action and from a subscription or item delete (effective today). |

## Invariants

- **Idempotent on redelivery.** `source_ref` is `cpq-<subId>-<subItemId>-<chargeType>`, so a re-fired event hits billing's `source_ref` guard. Recurring charges with a period other than every 1 month append `-<N><m|y>` (`...-recurring-1y`). Re-rated items carry the order id (or effective date) in their key. A replayed status event is a no-op (`lib/itemStatus.ts`).
- **Refuse, never trim.** A charge billing cannot hold (more than 12 phases, a period past billing's limits) is refused before `billing.items.bulk_create` (one bad entry would fail the whole batch) and reported through `billingSyncProblems.ts`; the other items still bill.
- **Bill start per line:** operator override, then CPQ service start, then the order's default bill start, then the activation (or event) date.
- **End dates** are the day before the change takes effect, but never more than one day before the item's own bill start (`arcEndDate.ts`).
- **An amend keeps an incurred one-time item** (Walix item 14): a removed `one_time` billing item whose bill start (its charge date) is on or before the effective date is not ended (`keepIncurredOneTime`, set only by the amended subscriber), so a plan change on the installation day still bills the installation. Cancel, supersede and terminate still end it at `start - 1` (never bills).
- **One-time charges are never re-billed** on re-rating.
- **Item text.** `mapCharge` writes `<productName> - <charge.description>`. CPQ sends an optional `charges[].name` (the CPQ charge name(s), `payloadChargeName` in CPQ `lib/chargeBillingPeriod.ts`). With the opt-in setting `invoice_line_charge_names` (module configs, per tenant with instance fallback, `lib/invoiceLineDescriptions.ts`, CLI `invoice-line-names`) the activated / amended / renewed subscribers replace the text with the name before mapping (`applyInvoiceLineSetting`, a copy: the event payload is not changed). Off = today's text. `source_ref` never depends on it.
- **Writes go only through billing commands**, never direct entity writes.
- **Errors propagate** to the persistent queue worker, which retries.
- **Package rules:** peers only (`@dainamite/billing`, `@dainamite/cpq`), FK strings only, register after `cpq` and `billing` in `src/modules.ts`. Release the connector together with any billing contract change (`packages/billing/MIGRATION.md`, Spec A: an older connector next to newer billing double-charged).
- **Seeds:** during `mercato init` the persistent subscribers do not run inline. Call the idempotent handler inline (lessons, "CPQ").

## Traps

- Proration is billing's, never the connector's (there is no `cycleContaining` call; an old README said so until 2026-12-09).
- The subscription card reads billing's account list row (`funding_state`, `grace_until`, `shortfall`, spec 2026-12-15 B1) and `/summary`; with an older billing those fields are absent and the card hides them (`lib/billingAccountCard.ts`). It shows only when the role has `billing.item.view` and `billing.account.view`, and needs `@dainamite/cpq` 1.10.0+ for its spot (peer range `^1.10.0`; with an older cpq neither the card nor the old button would show). Its money follows the host CPQ page, not billing: `formatAccountMoney` always uses `HOST_PAGE_MONEY_LOCALE` (`en-US`, as the subscription page writes MRC / NRC), dates use the UI locale (`formatDisplayDate`). Change it together with the CPQ page's money format.
- Rebuild with `yarn build:packages` after changing billing exports. The connector compiles against billing's `dist`.
- `cpq-subscription-merged.ts` has no unit test. Playwright specs: `CN/__integration__/TC-CONN-001.spec.ts` (phases, own annual period, line status, terminate, Bill Run), `TC-CONN-002.spec.ts` (activation guard), `TC-CONN-003.spec.ts` (subscription billing account card); the order billing setup flow has none.
- A billing major moves the connector's `@dainamite/billing` peer range, so changesets releases a connector major with it even without connector changes (6.0.0 with billing 2.0.0; lessons, "Packaging").

## Tests to run

```bash
yarn test packages/cpq-billing-connector
```

Main files: `CN/__tests__/subscribers/{activated,amended,accountSeed,arcBillStart,arcEndDates,renewedRemovals,itemStatusAndTerminate,terminatedScope}.test.ts`,
`CN/__tests__/lib/{chargeMapper,chargeMapperPeriodPhases,arcEndDate,arcRerate,billingAccountCard,billingSyncProblems,earliestActivation,orderSetupForm,orderSetupResolution,subscriptionBillingAccounts,subscriptionItemTargets}.test.ts`,
`CN/__tests__/e2e/cpqToInvoiceChain.test.ts` (pure CPQ payload to billing lines chain, no DB), `CN/__tests__/data/validators.test.ts`,
`CN/__tests__/services/`, `CN/__tests__/data/guards.test.ts`, `CN/__tests__/ai-tools/order-setup-ai-tool.test.ts`,
`CN/__tests__/package-isolation.test.ts`.

## Related docs

- [`.ai/specs/2026-11-15-cpq-billing-connector-order-billing-setup.md`](../../../specs/2026-11-15-cpq-billing-connector-order-billing-setup.md)
- [`.ai/specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md`](../../../specs/2026-11-16-billing-operator-polish-and-bill-cycle-day.md) (Part 2: ARC end dates, earliest activation, credit reasons)
- [`manuals/cpq-billing-end-to-end.md`](../../../../manuals/cpq-billing-end-to-end.md) (Polish, operator walk-through)
- [`manuals/xd-250-arc-flow.md`](../../../../manuals/xd-250-arc-flow.md)
- [`manuals/billing-line-period-status-phases.md`](../../../../manuals/billing-line-period-status-phases.md) (what the status and phase writes do in billing)
- [`packages/cpq-billing-connector/README.md`](../../../../packages/cpq-billing-connector/README.md)
