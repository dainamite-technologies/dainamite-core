# @dainamite/cpq

Dainamite **CPQ** (Configure, Price, Quote) module for Open Mercato —
configurable product attributes, multi-charge pricing tables, guided
quoting wizards, customer inventory & subscription tracking, ARC
(Amend / Renew / Cancel) flows, quote → order → activation pipeline.

## Install

Published to the **public npm registry** — no scope auth or `.npmrc`
changes needed:

```sh
yarn add @dainamite/cpq
```

Register the module in your host app's `src/modules.ts` (after its
required core modules — see below):

```ts
{ id: 'cpq', from: '@dainamite/cpq' }
```

Regenerate the module graph, then run framework migrations to install
CPQ's schema:

```sh
yarn generate
yarn mercato db migrate
```

CPQ admin pages appear under `/backend/cpq/*`.

## What's inside

```
packages/cpq/src/modules/cpq/
├── index.ts        module metadata + requires
├── acl.ts          ACL feature definitions
├── ce.ts           custom entity / field set declarations
├── di.ts           Awilix DI registrations
├── setup.ts        tenant init, role features, seed data
├── data/           entities, validators, enrichers
├── api/            REST routes (resource-style: api/<resource>/route.ts)
├── backend/        admin UI pages (auto-discovered)
├── services/       pricing, quoting, validation, product, wizard, inventory, order, bundle
├── widgets/        injection: customer-inventory, order-cpq-tab, quote-configurator
├── workflows/      quote → order step components
├── lib/seeds/      use-case registry API
└── migrations/     own MikroORM migrations (never hand-write — `yarn mercato db generate`)
```

The package ships `src/` (for TypeScript consumers' types) and
`dist/` (esbuild-built JS for runtime). Following the
[`@open-mercato/core`](https://www.npmjs.com/package/@open-mercato/core)
build convention, no `.d.ts` is emitted — `exports.types` resolves
directly to source.

## Pricing context

Price rules (`applicabilityCondition`), charge applicability conditions and
pricing-table dimensions read their attribute from the line's pricing
configuration. CPQ builds it at every pricing point (add line, update line,
recalculate) by merging, later sources winning:

1. `quote_type`: the quote's type, one of `new`, `amend`, `renew`, `cancel`;
2. the quote context (`quoteContext`, e.g. `customer_type`, `customer_domain`);
3. the offering's design-time values;
4. the line's own configuration.

So a rule with the condition `quote_type` not equals `new` applies to amend,
renew and cancel quotes only, and `quote_type` equals `renew` to renewals only.
A quote context value or an attribute code named `quote_type` still wins over
the quote's type, as before the key existed: do not use `quote_type` as an
attribute code. Source of truth: `src/modules/cpq/lib/pricingContext.ts`
(`QUOTE_TYPE_CONTEXT_KEY`, `QUOTE_TYPE_CONTEXT_VALUES`).

The calculate-price preview (`POST /api/cpq/quotes/price`, AI tool
`cpq.calculate_price`) prices the configuration exactly as sent and merges no
quote context: send `quote_type` in `configuration` to preview such a rule.

## Header action spots

Every CPQ record page renders its header buttons through `DetailHeaderActions`.
A module can add a button to the same row, in a chosen place, by mapping a
widget to the page's spot. Higher `priority` renders further left; a widget
without one goes after the page's buttons, before the trailing menu.

| Page | Spot | Built-in buttons (priority) |
|---|---|---|
| Quote | `cpq.quote.detail:header-actions` | View Sales Quote 500, Go to order / Cancel / Add Offering 400, Modify Subscription 300, Convert to Order 200, then the "More actions" menu |
| Order | `cpq.order.detail:header-actions` | View Sales Order 500, Source Quote 400, Activate 300, Cancel 200 |
| Subscription | `cpq.subscription.detail:header-actions` | Status actions 500, Amend 400, Renew 300, Cancel 200 |
| Asset | `cpq.asset.detail:header-actions` | none |
| Offering | `cpq.offering.detail:header-actions` | Edit 500, Delete 100 |
| Specification | `cpq.specification.detail:header-actions` | Edit 500, Delete 100 |
| Price rule | `cpq.price_rule.detail:header-actions` | Activate / Deactivate 500, Edit 400, Delete 100 |
| Pricing table | `cpq.pricing_table.detail:header-actions` | Export to Excel 500, Import from Excel 400, Edit 300, Delete 100 |
| Wizard definition | `cpq.wizard_definition.detail:header-actions` | none, then the "..." menu |

```ts
// widgets/injection-table.ts of your module
'cpq.quote.detail:header-actions': [
  { widgetId: '<your_module>.injection.quote-pdf', priority: 450 }, // between View Sales Quote and Add Offering
],
```

The widget renders one `Button` (no wrapper, no helper text) and gets
`context = { recordId, record, reload? }` and `data = record`. Source of truth:
`src/modules/cpq/lib/detailHeaderActions.ts`.

### Subscription cards

The subscription page also renders the spot `cpq.subscription.detail:cards`
(`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT`, from `@dainamite/cpq/header-actions`)
after its Subscription Details and Pricing & References cards. Each widget
renders one full-width card (`rounded-lg border bg-card p-4`) and gets the same
`context = { recordId, record, reload }` and `data = record`. Without a widget
the spot renders nothing. Source of truth: `src/modules/cpq/lib/detailCards.ts`.

### Hide or replace a built-in button

Each header row is also a UMES component handle:
`section:<spot id with ':' turned into '.'>`, for example
`section:cpq.order.detail.header-actions` (`detailHeaderActionsComponentId(spotId)`,
or `CPQ_ORDER_HEADER_ACTIONS.componentId`). A `propsTransform` override in your
module's `widgets/components.ts` gets the row's props (`spotId`, `context`,
`actions`, `trailing`) and can hide or replace a built-in button by its id.
The order page publishes its ids in `CPQ_ORDER_HEADER_ACTIONS.actionIds`
(`view-sales-order`, `source-quote`, `activate`, `cancel`), the subscription
page in `CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds` (`amend`, `renew`,
`cancel`) and `.statusActionIds` (`status-pause`, `status-suspend`,
`status-grace`, `status-resume`, `status-terminate`), with its handle in
`CPQ_SUBSCRIPTION_HEADER_ACTIONS.componentId`; these ids are a public contract
like the spot ids. For example, an app that sells without amend, renew and
cancel quotes hides those three buttons:

```ts
{
  target: { componentId: CPQ_SUBSCRIPTION_HEADER_ACTIONS.componentId },
  priority: 100,
  propsTransform: hideHeaderActions(
    CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds.amend,
    CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds.renew,
    CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds.cancel,
  ),
}
```

```ts
// widgets/components.ts of your module
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import {
  CPQ_ORDER_HEADER_ACTIONS,
  hideHeaderActions,
  replaceHeaderAction,
} from '@dainamite/cpq/header-actions'

export const componentOverrides: ComponentOverride[] = [
  // Hide the built-in Activate button (e.g. an injected widget activates instead):
  {
    target: { componentId: CPQ_ORDER_HEADER_ACTIONS.componentId },
    priority: 100,
    propsTransform: hideHeaderActions(CPQ_ORDER_HEADER_ACTIONS.actionIds.activate),
  },
  // Or render your own button in its place (same priority, shown only when Activate would be):
  // propsTransform: replaceHeaderAction(CPQ_ORDER_HEADER_ACTIONS.actionIds.activate,
  //   (action, props) => (action.node ? <MyActivateButton order={props.context.record} /> : null)),
]
export default componentOverrides
```

Run `yarn generate` after adding `widgets/components.ts`. Gate an override
with `features` to apply it only to some users. Without an override every row
renders as before.

## Wizard step types from your module

The wizard runner (the built-in run page `/backend/cpq/wizards/<code>` and every
`WizardRunner`) renders each step through the UMES component handle
`section:cpq.wizard.step.<type>`. Contribute a step type from your module's
`widgets/components.ts`; the generator discovers it, so no registration call is
needed:

```ts
// src/modules/<your_module>/widgets/components.ts
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import { defineWizardStepType } from '@dainamite/cpq/wizard'
import { SiteSurveyStep } from '../components/SiteSurveyStep' // a client component taking WizardStepProps

export const componentOverrides: ComponentOverride[] = [
  defineWizardStepType({ type: 'acme_site_survey', component: SiteSurveyStep }),
]
export default componentOverrides
```

Then `yarn generate` and use `"type": "acme_site_survey"` in a wizard
definition's steps. The step gets `WizardStepProps`
(`@dainamite/cpq/modules/cpq/workflows/types`): `stepDefinition`, `config`,
`stepData`, `params`, `quoteId`, `customerId`, `scope`, `onComplete(output)`,
`onBack()`, `onSkip()`. Options: `features` (only users with them get the
step), `priority` (highest wins when two modules provide the same type),
`moduleId`. The same handle can wrap or replace a built-in step type
(`customer_select`, `offering_select`, `product_configure`, `item_list`,
`review`, `inventory_select`). `registerStepType` keeps working as a fallback.

A step type is letters, digits, `_` and `-` (`acme_site_survey`, not
`acme.site_survey`): the rule of `defineWizardStepType`, and of the wizard
definition API since 1.8 (`POST /api/cpq/wizards` refuses another type with
400; `PUT` refuses it only for a step type the definition did not already
store, so existing definitions keep saving).

To run a wizard on your own page, render `WizardRunner` from
`@dainamite/cpq/wizard` (call `registerBuiltInStepTypes()` once on that page).

## Host app options

Per-organization CPQ settings (`PUT /api/cpq/settings`, or patch them through
`cpqSettingsPatchSchema` in a seed). Both default to off.

| Setting | Default | Effect |
|---|---|---|
| `allowActivationBeforeOrderDate` | `false` | Order activation accepts a date before the order date (installation recorded late). The other activation date rules still apply. |
| `subscriptionNaming` | `'lines'` | `'code'`: a subscription created from an order is named by its code. Renames after a plan change leave such a name alone. |

Reference attributes: a quote line configuration may carry
`_referenceLabels: { <attributeKey>: '<label>' }` next to the stored UUID. Every
CPQ view of the configuration shows the label instead of the id
(`referenceLabelOf` in `lib/referenceLabels`). Write it when the value is chosen;
it is copied with the configuration.

Customers: order, quote, asset and subscription responses carry `customerName`
and `customerKind` (`person` or `company`); the pages link the name to the
customer's detail page.
The core sales quote and order that CPQ creates (new quote, ARC quote, quote
to order conversion) carry the same `customerSnapshot` the core sales module
writes (kind, display name, email, person / company profile); the conversion
also copies the quote's contact and billing / shipping address, as the core
conversion does. The core Sales order page and the "New orders" / "New quotes"
dashboard widgets read the customer from it.

## Status reason codes

A status action (`POST /api/cpq/inventory/subscriptions/actions`, or
`applyStatusAction`) takes a free-text `reason` and an optional structured
`reasonCode` (namespace it with your module, e.g. `acme.funding.grace`). The
subscription page shows the reason of a stopped subscription or item and of a
status entry in the change history as the label of the i18n key
`cpq.statusReasonCodes.<reasonCode>` (the code verbatim, dots included), else
the stored text. CPQ ships no labels for your codes: add the key to your
module's dictionaries in every language you serve, for example

```json
{ "cpq.statusReasonCodes.acme.funding.grace": "Periodo de gracia por fondos" }
```

The stored `reason` text does not change, so rows written without a code keep
showing their text.

## Public entry points

Besides the module itself (`@dainamite/cpq`), these subpaths are a documented,
stable API (`package.json` `exports`). Other deep imports
(`@dainamite/cpq/modules/cpq/...`) work but are internal and may change in a
minor release.

| Import | What | Where it runs |
|---|---|---|
| `@dainamite/cpq/fulfillment` | Fulfillment-time ("device details") helpers: `activeFulfillmentAttributes`, `missingRequiredFulfillment`, `changedFulfillmentValues`, `filledFulfillmentValues`, `isBlankValue`, `normalizeAttributeValue`, `FULFILLMENT_TIME`, the `cpq.asset.*` / `cpq.attribute.*` error codes, type `FulfillmentAttributeView`; refusal text helpers `activationDateErrorText` (`ACTIVATION_DATE_OUT_OF_RANGE`) and `arcEffectiveDateErrorText` (`ARC_EFFECTIVE_DATE_OUT_OF_RANGE`) | server and client (pure) |
| `@dainamite/cpq/fulfillment/editor` | `FulfillmentValuesEditor` (props `attributes`, `values`, `onChange`, `disabled?`, `testIdPrefix?`; type `FulfillmentValuesEditorProps`), the editor of the order activation dialog and the asset page | client components only |
| `@dainamite/cpq/wizard` | `WizardRunner` (type `WizardRunnerProps`), `registerBuiltInStepTypes`, `BUILT_IN_WIZARD_STEP_TYPES` and the six built-in step components, `defineWizardStepType`, `wizardStepComponentId`, `wizardStepPropsSchema`, `registerStepType` / `getStepType` / `listStepTypes`, `WIZARD_STEP_TYPE_PATTERN`, `isValidWizardStepType`, and the wizard types (`WizardStepProps`, definitions) | client components only |
| `@dainamite/cpq/header-actions` | Header action spots of every CPQ record page (`CPQ_QUOTE_HEADER_ACTIONS`, `CPQ_ORDER_HEADER_ACTIONS` with `actionIds`, `CPQ_SUBSCRIPTION_HEADER_ACTIONS` with `componentId`, `actionIds` and `statusActionIds`, `CPQ_ASSET_HEADER_ACTIONS`, `CPQ_OFFERING_HEADER_ACTIONS`, `CPQ_SPECIFICATION_HEADER_ACTIONS`, `CPQ_PRICE_RULE_HEADER_ACTIONS`, `CPQ_PRICING_TABLE_HEADER_ACTIONS`, `CPQ_WIZARD_DEFINITION_HEADER_ACTIONS`), `detailHeaderActionsComponentId`, `hideHeaderActions`, `replaceHeaderAction` and their types | server and client (pure) |

```tsx
'use client'
import { activeFulfillmentAttributes, missingRequiredFulfillment, activationDateErrorText } from '@dainamite/cpq/fulfillment'
import { FulfillmentValuesEditor } from '@dainamite/cpq/fulfillment/editor'

const attributes = activeFulfillmentAttributes(offeringAttributes)
<FulfillmentValuesEditor attributes={attributes} values={values} onChange={setValues} testIdPrefix="walix-activation" />
// After a 422 from POST /api/cpq/orders/{id}/activate:
const text = activationDateErrorText(t, body, formatDay) ?? fallbackText
```

## Distribution model (per SPEC-001)

- **L1** — Open Mercato core consumed from `@open-mercato/*` (npm).
- **L2** — Dainamite product modules (this package + sibling
  `@dainamite/*`), published to **public npm** under the `@dainamite`
  scope.
- **L3** — `dainamite-core` is the first L3 customer app; other customer
  repos consume `@dainamite/cpq` via `yarn add` and register it the same
  way.

## Hard rules (carried over from SPEC-001)

- **No ORM relations across packages.** Cross-module references are FK
  strings only (`productId: string`), never `@ManyToOne`.
- **`peerDependencies`, never `dependencies`** for sibling
  `@dainamite/*` and `@open-mercato/*` — guarantees a single shared
  instance in `node_modules`.
- **Each major bump ships its own migrations** under
  `src/modules/cpq/migrations/`; document upgrade path in
  `CHANGELOG.md`.
- **No customer-specific logic here.** Tenant-specific overrides live
  in the consuming app under `src/modules/@app/<feature>/`.

## Required Open Mercato modules

CPQ declares the following in `metadata.requires` and will fail to
bootstrap if any are missing from the host app's `src/modules.ts`:

`auth`, `directory`, `catalog`, `sales`, `customers`, `dictionaries`.

## Package isolation guard

Static lint test at
[`src/modules/cpq/__tests__/package-isolation.test.ts`](src/modules/cpq/__tests__/package-isolation.test.ts)
asserts the package never imports from sibling app modules, never
deep-imports `@open-mercato/core/modules/<x>` for an undeclared
dependency, and contains zero cross-entity ORM relations. Runs on
every CI build — protects future contributors from accidentally
breaking the package boundary.

## Versioning

Versioned via [changesets](https://github.com/changesets/changesets).
Add a changeset alongside any change in `packages/cpq/`:

```sh
yarn changeset
```

Bumps and the public-npm publish are handled by the release workflow on
push to `main`.

## License

MIT.
