---
name: cpq
description: Orientation and router for the Dainamite CPQ package `@dainamite/cpq` (code in `packages/cpq/src/modules/cpq/`). Load for any work on CPQ - quote, quote line, offering, bundle, specification, attribute, charge, pricing table, price rule, tier, price adjustment (negotiated price, waterfall), wizard / configurator, customer inventory, subscription, asset, ARC amend / renew / cancel, quote-to-order conversion, order activation, CPQ events feeding billing, CPQ AI tools, or releasing the package. Routes to the right sub-skill and lists CPQ-only invariants.
paths:
  - "packages/cpq/**"
  - "manuals/xd-*.md"
  - "manuals/cpq-*.md"
---

# CPQ - Module Overview

CPQ is the workspace package **`@dainamite/cpq`**. Code lives in
[`packages/cpq/src/modules/cpq/`](../../../packages/cpq/src/modules/cpq/) and
the app registers it in [`src/modules.ts`](../../../src/modules.ts) as
`{ id: 'cpq', from: '@dainamite/cpq' }`. It is published to npm through
changesets (see [`packaging/SKILL.md`](packaging/SKILL.md)).

In this skill and its sub-skills, a bare path such as `services/types.ts`
is relative to `packages/cpq/src/modules/cpq/`.

Two consequences you hit on day one:

- **The app runs CPQ from `dist`.** `yarn dev` and `yarn generate` read the
  built package. After a source change run `yarn build:packages` (all
  `@dainamite/*` together), then `yarn generate` if you touched an
  auto-discovered file. Watch mode: `yarn cpq:watch`.
- **CPQ must stay installable on its own.** No imports from
  `src/modules/*`, no ORM relations to other modules, no customer-specific
  code. Demo / customer code lives in `src/modules/demo_*` (L3) and talks to
  CPQ through its seed API, REST and events. Isolation is checked by
  `__tests__/package-isolation.test.ts`.

## Authority - what this skill does NOT restate

| Concern | Authority |
|---|---|
| Engineering bar (senior mindset, API-first, list + detail pages, unit tests) | Root [`CLAUDE.md`](../../../CLAUDE.md) "Engineering bar" |
| Tenant scoping, FK strings, DI, `openApi`, `useT`, lucide icons, `pageSize <= 100`, `requireFeatures` only | [`AGENTS.md`](../../../AGENTS.md) "Architecture Rules" |
| Generic components, decomposition, scale-first, extracted utilities | [`../engineering-principles/SKILL.md`](../engineering-principles/SKILL.md) |
| Mock-EM patterns, error-throw forms, `getBaseCurrencyCode` gotcha | [`../unit-tests/SKILL.md`](../unit-tests/SKILL.md) |
| Playwright suites | [`../integration-tests/SKILL.md`](../integration-tests/SKILL.md) |
| Every route ships with its MCP / AI tool | [`../mcp-tools/SKILL.md`](../mcp-tools/SKILL.md) |
| Entity design, migrations, jsonb | [`../data-model-design/SKILL.md`](../data-model-design/SKILL.md) |
| `CrudForm` / `DataTable` / `FormHeader`, list + detail layout | [`../backend-ui-design/SKILL.md`](../backend-ui-design/SKILL.md) |
| UMES (enrichers, interceptors, widgets, guards) | [`../system-extension/SKILL.md`](../system-extension/SKILL.md) |
| L1 / L2 / L3 placement | [`../dainamite-layering/SKILL.md`](../dainamite-layering/SKILL.md) |
| Review workflow and CI gate | [`../code-review/SKILL.md`](../code-review/SKILL.md) |
| Known pitfalls (CPQ, MikroORM, packaging sections) | [`.ai/lessons/`](../../lessons/README.md) (`cpq.md`, `mikro-orm-zod.md`, `packaging.md`) |

## When to load which sub-skill

| Task touches | Load |
|---|---|
| Pricing tables, charges, price rules, tiers, calculate-price API | [`pricing/SKILL.md`](pricing/SKILL.md) |
| Negotiated price adjustments, price waterfall, deal value / discount depth | [`price-adjustments/SKILL.md`](price-adjustments/SKILL.md) |
| Quotes, quote lines, wizards, configurator, clone, delete | [`quoting/SKILL.md`](quoting/SKILL.md) |
| Specifications, offerings, attributes, bundles, components, relationships | [`products/SKILL.md`](products/SKILL.md) |
| Customer inventory: subscriptions, subscription items, assets | [`inventory/SKILL.md`](inventory/SKILL.md) |
| Quote to order conversion, order activation, order status | [`orders/SKILL.md`](orders/SKILL.md) |
| Amend / Renew / Cancel a live subscription via quote (ARC, XD-250) | [`arc/SKILL.md`](arc/SKILL.md) |
| CPQ events, what billing does with them | "Events and the billing connector" below |
| Versioning, publishing, package migrations, MIGRATION.md | [`packaging/SKILL.md`](packaging/SKILL.md) |
| Where new code lives (L1 / L2 / L3) | [`../dainamite-layering/SKILL.md`](../dainamite-layering/SKILL.md) |

## Module anatomy

```
packages/cpq/src/modules/cpq/
├── index.ts          module metadata (`requires`: auth, directory, catalog, sales, customers, dictionaries, feature_toggles)
├── acl.ts            features (list below), wired to roles in setup.ts `defaultRoleFeatures`
├── setup.ts          tenant init + role features (no demo data; see "Seeds")
├── di.ts             service registrations
├── events.ts         typed CPQ events (see "Events and the billing connector")
├── ce.ts             custom-field entity registrations
├── cli.ts            `yarn mercato cpq ...` commands
├── ai-tools.ts       registers ai-tools/*-pack.ts; ai-agents.ts declares `cpq.quoting_assistant`, `cpq.catalog_assistant`
├── commands/         undoable commands (price adjustments) + command interceptors (sales.quotes.delete)
├── data/             entities.ts, validators.ts, price-adjustments.ts, charge-pricing.ts
├── api/              Next.js-style `<resource>/route.ts`; `_helpers/` (guards, error mapping, OpenAPI docs)
├── backend/cpq/      admin UI: inventory, offerings, orders, price-rules, pricing, quotes, specifications, wizards
├── components/       UI shared by quote and order pages (pricing summary, charge breakdown, ARC diff, status maps)
├── services/         cpq*Service.ts, priceAdjustments/, ARC helpers, types.ts (statuses + transitions)
├── lib/              pure helpers (line completeness, date columns, permissions, view models) + lib/seeds/
├── widgets/injection/ customer-inventory, order-cpq-tab, quote-configurator
├── workflows/        wizard runner, engine, step registry, steps/
├── subscribers/      ARC change-log handlers
├── migrations/       package migrations + .snapshot-open-mercato.json
├── i18n/             translations
└── __integration__/  Playwright TC-CPQ-* and TC-CPQ-ARC-*
```

Look at the folder for current counts; do not trust numbers in docs.

## CPQ hard rules

- **Statuses and transitions live in `services/types.ts`**: `CPQ_STATUSES` +
  `ALLOWED_TRANSITIONS` (quote), `INVENTORY_SUBSCRIPTION_STATUSES` +
  `INVENTORY_SUBSCRIPTION_TRANSITIONS`, `INVENTORY_ASSET_STATUSES` +
  `INVENTORY_ASSET_TRANSITIONS`, `CPQ_ORDER_STATUSES` +
  `CPQ_ORDER_TRANSITIONS`. Extend there, never inline; cover them in
  `services/__tests__/types.test.ts`.
- **Charges are unique per offering** (`migrations/Migration20260331000000_cpq_charge_unique_per_offering.ts`).
  Guard it before persisting a `CpqProductCharge`.
- **CPQ writes the sales header and lines itself.** `cpqQuotingService`
  creates `SalesQuote` / `SalesQuoteLine` with `em.create` (numbers from the
  injected `salesDocumentNumberGenerator`) and writes the header totals after
  recalculation; `cpqOrderService` does the same for `SalesOrder` /
  `SalesOrderLine` on conversion. Keep these writes inside the CPQ service
  that owns the flow, in the same flush as the CPQ configuration rows. The
  one exception is delete: `DELETE /api/cpq/quotes/{quoteId}` runs the sales
  command `sales.quotes.delete`, and `commands/interceptors.ts` keeps the CPQ
  side in step (blocks terminal quotes, soft-deletes / restores the
  configuration on execute / undo). Do not add new direct writes to other
  `sales_*` tables (payments, shipments, invoices); use sales commands or events.
  Because these writes skip the sales commands, each one clears the cached
  core Sales lists after it committed (`invalidateSalesListCache`,
  `lib/salesListCache.ts`: `withQuotePricingWrite`, `createQuote`,
  `createQuoteFromSubscription`, `attachTargetSubscription`, order activation
  and status changes). A new direct `SalesQuote` / `SalesOrder` write must do
  the same, or `/api/sales/quotes` / `/api/sales/orders` serve the old page
  while `ENABLE_CRUD_API_CACHE` is on (lessons, "framework").
  These writes must also fill what the core commands derive: the
  `customerSnapshot` (and on conversion contact and addresses) from
  `lib/salesCustomerSnapshot.ts`, or the core pages show the raw customer id
  (lessons, "CPQ").
- **Status reason code labels** are i18n keys `cpq.statusReasonCodes.<reasonCode>`
  shipped by the module that writes the code, never by CPQ
  (`lib/statusActionText.ts`, [`inventory/SKILL.md`](inventory/SKILL.md)).
- **List search covers every visible column** (`lib/listSearch.ts`, `lib/searchTerm.ts`; orders,
  quotes, subscriptions, assets). A new visible column needs an entry in the list's `SearchColumns`.
  `searchTerm.ts` is a copy of the billing one; a billing test keeps the two equal.
- **Lists with Perspectives and filters render `CpqDataTable`** (`components/CpqDataTable.tsx`, used by `CpqListView`), never the raw `DataTable`: core drops flat filters when it reads a saved view, and `useSavedViewFilters` stores them as a v2 tree (`lib/savedViewFilters.ts`). See `.ai/lessons/cpq.md`.
- **Routes**: CPQ uses `api/<resource>/route.ts` (Next.js style). Every
  route calls `cpqContextError(ctx)` (from `api/context.ts`) for the
  organization context and exports `openApi` (checked by
  `__tests__/openapi-coverage.test.ts`). Custom write routes run
  `runRouteMutationGuards` from `@open-mercato/shared/lib/crud/route-mutation-guard`
  and its `runAfterSuccess()`; see `api/_helpers/quoteMutationGuard.ts`. The
  older `validateCrudMutationGuard` pair is deprecated.
- **Errors**: ARC and quote routes map errors with `api/_helpers/handleArcError.ts`
  (duck-types `QuotingError`; `instanceof` fails across module copies).
- **DI** (`di.ts`): factories with several dependencies resolve them with
  `container.resolve(...)` inside the factory; single-`em` factories
  destructure `{ em }`. Match that style.
- **Feature checks at runtime** use `matchFeature` / `hasAllFeatures` from
  `@open-mercato/shared/lib/auth/featureMatch`, never `.includes()` (wildcard
  grants such as `cpq.*` would fail).
- **Writes then events**: events fire after the transaction commits, never
  from inside `withAtomicFlush`.

## ACL features (do not invent new prefixes)

```
cpq.quotes.{view,manage}
cpq.quotes.adjust_price          # with cpq.quotes.manage: negotiated price adjustments
cpq.pricing.{view,manage}
cpq.products.{view,manage}
cpq.specifications.{view,manage}
cpq.offerings.{view,manage}
cpq.wizards.{view,manage}
cpq.orders.{view,manage}
cpq.inventory.{view,manage}      # view also covers the Expiring filter + expiring API
cpq.arc.{amend,renew,cancel}.manage
cpq.arc.changelog.view
```

`__tests__/acl-consistency.test.ts` checks `acl.ts` against
`setup.ts` `defaultRoleFeatures`.

## Events and the billing connector

`events.ts` declares the CPQ events. They fire **after** commit:

| Event | Emitted by | Consumed by |
|---|---|---|
| `cpq.subscription.activated` | `cpqOrderService.activateOrder` (new-sale order) | connector: billing onboarding (account + items) |
| `cpq.subscription.amended` / `renewed` / `merged` / `cancelled` / `superseded` | `cpqOrderService.activateOrder` (ARC order) | connector: updates billing items (re-rate, end, supersede); CPQ `subscribers/*-log.ts` |
| `cpq.subscription_item.status_changed` / `cpq.subscription.terminated` | `cpqInventoryService.applyStatusAction` (status actions); `terminated` also from `deleteSubscription` / `deleteSubscriptionItem`, effective today | connector: line status periods; ends billing items |
| `cpq.quote.pricing_changed` / `cpq.quote.status_changed` | `withQuotePricingWrite` (`services/priceAdjustments/quotePricingWrite.ts`), `cloneQuote` | no subscriber in this repo; available to workflows and notifications |

- The bridge is the separate package `@dainamite/cpq-billing-connector`
  ([`packages/cpq-billing-connector/`](../../../packages/cpq-billing-connector/)),
  subscribers in `packages/cpq-billing-connector/src/modules/cpq_billing_connector/subscribers/cpq-subscription-*.ts`.
  CPQ never imports billing; the connector reads CPQ events and calls the
  billing API.
- **An event payload is a public contract.** Adding an optional field is a
  minor change; renaming or removing one breaks the connector: update it in
  the same PR and record it in `packages/cpq/MIGRATION.md`.
- New subscriptions from activation start `pending`; the operator activates
  them (`POST /api/cpq/inventory/subscriptions/status`).
- Billing-side rules: [`../billing/SKILL.md`](../billing/SKILL.md). End-to-end
  operator flow: [`manuals/cpq-billing-end-to-end.md`](../../../manuals/cpq-billing-end-to-end.md).

## Seeds and demo tenants (XD-276)

CPQ ships **no demo data**. `lib/seeds.ts` (`seedCpqDefaults`) is a kept
no-op. Vertical demo data lives in app modules: `src/modules/demo_gix` and
`src/modules/demo_puffin` register a use case with `registerCpqUseCase` from
`lib/seeds/api.ts` (tenant spec, `seedDefaults`, examples), and
`src/modules/demo_tenants` provisions one tenant per use case.
`src/modules/demo_acme` seeds the primary tenant. Example: the GIX wizards are in `src/modules/demo_gix/seeds/wizards.ts`.
Spec: [`specs/implementation/xd-276-cpq-data-seed.md`](../../../specs/implementation/xd-276-cpq-data-seed.md).

## Reference reading order

1. [`manuals/cpq-quote-to-order-conversion.md`](../../../manuals/cpq-quote-to-order-conversion.md): end-to-end happy path
2. [`manuals/xd-186-pricing-tables.md`](../../../manuals/xd-186-pricing-tables.md) + [`manuals/xd-188-price-rules.md`](../../../manuals/xd-188-price-rules.md): money model
3. [`manuals/cpq-price-adjustments.md`](../../../manuals/cpq-price-adjustments.md): list / standard / offer prices
4. [`manuals/xd-188-quote-wizard-with-price-rules.md`](../../../manuals/xd-188-quote-wizard-with-price-rules.md): guided flow
5. [`manuals/xd-215-customer-inventory.md`](../../../manuals/xd-215-customer-inventory.md): what survives order activation
6. [`manuals/xd-223-bundled-offerings.md`](../../../manuals/xd-223-bundled-offerings.md): composite offerings
7. [`manuals/xd-250-arc-flow.md`](../../../manuals/xd-250-arc-flow.md) + [`specs/implementation/xd-250-arc-spec.md`](../../../specs/implementation/xd-250-arc-spec.md): Amend / Renew / Cancel
8. [`manuals/cpq-ai-agent.md`](../../../manuals/cpq-ai-agent.md): the CPQ AI agent and its tools
9. [`specs/implementation/`](../../../specs/implementation/) and `.ai/specs/*cpq*`: long-form specs

## Definition of Done (CPQ)

The generic gate (`yarn generate / typecheck / test / build`, FK strings,
`useT`, tenant scope) is in [`../code-review/SKILL.md`](../code-review/SKILL.md).
On top of it every CPQ change ships with:

- [ ] Matching sub-skill, manual and spec read before coding; relevant
      `.ai/lessons/` sections read
- [ ] Code only under `packages/cpq/`; nothing imported from `src/modules/*`;
      customer / demo tweaks in `src/modules/demo_*` or an app module
- [ ] Unit tests on the changed layer (services, validators, state machines,
      commands, routes) in the existing `__tests__/` folder next to the code
- [ ] `withAtomicFlush` around any "mutate then query on the same EM"
- [ ] Statuses / transitions changed only in `services/types.ts`
- [ ] ACL features added to `acl.ts` AND `setup.ts` `defaultRoleFeatures`
- [ ] Every new or changed route: `openApi` export, mutation guard on custom
      writes, and its MCP / AI tool in `ai-tools/`, allowlisted on the right
      agent in `ai-agents.ts` (`cpq.quoting_assistant` or
      `cpq.catalog_assistant`), with tests ([`../mcp-tools/SKILL.md`](../mcp-tools/SKILL.md))
- [ ] Entity change: migration hand-written in `migrations/` plus the
      snapshot update (see [`packaging/SKILL.md`](packaging/SKILL.md))
- [ ] Event payload or public API change: connector updated, entry in
      [`packages/cpq/MIGRATION.md`](../../../packages/cpq/MIGRATION.md), changeset added
- [ ] Manuals (`manuals/xd-*.md`, `manuals/cpq-*.md`) updated if behaviour changed
- [ ] `yarn build:packages` then `yarn generate` after structural changes
- [ ] For tasks touching more than one package, entities, events or public
      API: run `/impact-analysis` first
- [ ] Run `/pre-pr-verify` before opening a PR
