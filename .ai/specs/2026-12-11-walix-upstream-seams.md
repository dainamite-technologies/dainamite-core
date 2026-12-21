# Walix upstream seams: pricing context, header and wizard handles, public fulfillment entry, invoice line names

**Date**: 2026-12-11
**Status**: Implemented
**Last synced with code**: 2026-12-21, main
**Approval**: scope set by the product owner (Kamil) in the task brief of 2026-12-11; this spec records it and is reviewed with the PR.

**Packages**:
- `@dainamite/cpq`: items 1 to 5, and the payload side of item 6.
- `@dainamite/billing`: the billing copy of `DetailHeaderActions` gets the item 2 seam (the two copies stay in sync, `record-header-actions` skill).
- `@dainamite/cpq-billing-connector`: item 6.

## TLDR

The Walix customer app (L3) works around six missing seams in the Dainamite
packages. This change adds them, additively and backward compatible: a
`quote_type` pricing-context key, a UMES component handle on every record
header row (hide or replace a built-in button by id), a documented public
entry for the fulfillment editor and its helpers, wizard step types
contributed from an app's `widgets/components.ts`, a check of the amend
effective-date bounds, and CPQ charge names in invoice line text behind an
opt-in connector setting.

## Problem Statement

Walix (installed: cpq 1.6.1, billing 2.1.1, connector 6.1.1) needs to:

1. price amend / renew / cancel quotes differently from new sales, but price
   rules only see the quote context, design-time values and the line
   configuration, none of which carries the quote type;
2. hide the built-in Activate button of the CPQ order page (it activates
   through its own flow), but the page passes its buttons as page-owned props
   to `DetailHeaderActions`, with no spot or handle to change them;
3. reuse the device-details editor (`FulfillmentValuesEditor`) and its helpers
   in its own screens, reachable only through undocumented deep imports;
4. add wizard step types that the built-in run page renders, while the page
   registers only the built-in types in a module-level Map;
5. know whether the amend `effectiveDate` lower bound matches the activation
   date rule;
6. show the CPQ charge name ("Servicio mensual", "Instalación única") on
   invoice lines instead of "Recurring charge" / "One-time charge".

## Proposed Solution

### Item 1: `quote_type` pricing-context key

`lib/pricingContext.ts` `buildPricingConfiguration({ quoteType, quoteContext,
designTimeValues, configuration })` is used at the three merge points of
`cpqQuotingService` (add line, update line, recalc). Order, later winning:
`quote_type` (the quote's type, `new` when missing), quote context,
design-time values, line configuration. `quote_type` comes first so an
existing key of the same name keeps winning (backward compatible). Constants
`QUOTE_TYPE_CONTEXT_KEY`, `QUOTE_TYPE_CONTEXT_VALUES`
(`new|amend|renew|cancel`). Documented in the package README ("Pricing
context"), the pricing skill, and the price rule form hint
(`cpq.priceRules.form.quoteTypeConditionHint`, four locales).

### Item 2: header action row as a UMES component handle

`DetailHeaderActions` (CPQ and billing copies) resolves its row through
`useRegisteredComponent(detailHeaderActionsComponentId(spotId), Row)`. The
handle is `section:<spot id with ':' turned into '.'>`, the same id as
`ComponentReplacementHandles.section('<module>.<entity>.detail',
'header-actions')`. A `propsTransform` override in an app's
`widgets/components.ts` gets `{ spotId, context, actions, trailing }`;
`hideHeaderActions(...ids)` and `replaceHeaderAction(id, render)` build it.
`CPQ_ORDER_HEADER_ACTIONS` gains `componentId` and `actionIds`
(`view-sales-order`, `source-quote`, `activate`, `cancel`); the order page
uses them. Without an override the row renders as before.

### Item 3: public fulfillment entry points

`package.json` `exports` gains, ahead of the wildcards:
- `@dainamite/cpq/fulfillment` (`src/modules/cpq/public/fulfillment.ts`):
  the `lib/fulfillmentAttributes.ts` helpers and codes,
  `activationDateErrorText` / `ACTIVATION_DATE_OUT_OF_RANGE`,
  `arcEffectiveDateErrorText` / `ARC_EFFECTIVE_DATE_OUT_OF_RANGE`. Pure.
- `@dainamite/cpq/fulfillment/editor` (`public/fulfillmentEditor.ts`, `"use
  client"`): `FulfillmentValuesEditor` and its props type.

### Item 4: wizard step types from app modules

`WizardRunner` renders the current step through
`useRegisteredComponent(wizardStepComponentId(type), fallback)`, handle
`section:cpq.wizard.step.<type>`; the fallback is the `registerStepType`
registry entry, else `UnknownStepType` (which now names the handle). An app
module adds `defineWizardStepType({ type, component, features?, priority?,
moduleId? })` (`workflows/stepTypeOverrides.ts`) to its generator-discovered
`widgets/components.ts`. The same handle wraps or replaces a built-in type.
`registerStepType` keeps working.

### Item 5: amend `effectiveDate` lower bound (check only)

See As-built notes: consistent, no change.

### Item 6: CPQ charge names in invoice line text (opt-in)

CPQ adds an optional `name` to each payload charge of
`cpq.subscription.activated` / `amended` / `renewed` (`payloadChargeName`:
the `chargeName` of the stored charges that make up the amount, distinct
names joined with " + ", capped at 200 characters; absent when a
contributing charge has no name). `description` is unchanged.

The connector maps `<productName> - <charge text>`. The description reaches
customers' invoices, so a changed default would change every installation's
invoice wording on a minor upgrade: the name is used only with the new
connector setting `invoice_line_charge_names` (Open Mercato module configs,
module `cpq_billing_connector`, per tenant with the instance value as
fallback, default off). `applyInvoiceLineSetting` copies the payload with
each named charge's text replaced before mapping, in the activated, amended
(added and re-rated items) and renewed subscribers. Set it with
`setInvoiceLineChargeNames(container, enabled, { tenantId })` or `yarn
mercato cpq_billing_connector invoice-line-names --on [--tenant <id>]`.
`source_ref` keys do not change.

## Data Models

No entity, column or migration. Item 6 stores one boolean in the existing
`module_configs` table through `moduleConfigService`.

## API Contracts

- No REST route changes.
- Event payloads (additive): `charges[].name?: string` on the three
  subscription events above.
- New public TypeScript surface: `buildPricingConfiguration`,
  `QUOTE_TYPE_CONTEXT_KEY`, `QUOTE_TYPE_CONTEXT_VALUES`;
  `detailHeaderActionsComponentId`, `hideHeaderActions`,
  `replaceHeaderAction`, `HeaderActionEntry`, `DetailHeaderActionsRowProps`,
  `CPQ_ORDER_HEADER_ACTIONS.componentId` / `.actionIds` (CPQ; billing has the
  same helpers); `@dainamite/cpq/fulfillment`,
  `@dainamite/cpq/fulfillment/editor`; `wizardStepComponentId`,
  `defineWizardStepType`, `wizardStepPropsSchema`; connector
  `readInvoiceLineChargeNames`, `setInvoiceLineChargeNames`,
  `applyInvoiceLineSetting`, `withChargeNameDescriptions`.
- New UMES handles: `section:<module>.<entity>.detail.header-actions` (every
  CPQ and billing record page), `section:cpq.wizard.step.<type>`.
- New CLI: `mercato cpq_billing_connector invoice-line-names`.

## Acceptance Criteria

- [x] A rule with `quote_type` not equals `new` applies on an amend quote and not on a new one (unit).
- [x] `quote_type` reaches the pricing engine from add, update and recalc (unit).
- [x] A `propsTransform` on the order row handle hides or replaces Activate; no override renders as before (unit, TC-CPQ-026).
- [x] `@dainamite/cpq/fulfillment` and `/fulfillment/editor` resolve from `exports` and export the editor and helpers (unit).
- [x] A step type contributed with `defineWizardStepType` renders in `WizardRunner`; registered and unknown types behave as before (unit, TC-CPQ-026).
- [x] Amend effective-date bounds checked against the activation-date rule (item 5, report).
- [x] With the setting on, new Billing Items read `<product> - <CPQ charge name>`; off keeps today's text (unit).

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| Item 1 quote_type | Done | PR #180 (merged `1e6b6758`) | 2026-12-11 | |
| Item 2 header handle | Done | PR #180 (merged `1e6b6758`) | 2026-12-11 | CPQ and billing |
| Item 3 public entry | Done | PR #180 (merged `1e6b6758`) | 2026-12-11 | |
| Item 4 wizard step handle | Done | PR #180 (merged `1e6b6758`) | 2026-12-11 | |
| Item 5 amend bound | Checked, no change | PR #180 (merged `1e6b6758`) | 2026-12-11 | consistent by CD3 |
| Item 6 charge names | Done | PR #180 (merged `1e6b6758`) | 2026-12-11 | opt-in setting |

## As-built notes

- **Item 5 finding (no change).** `assertAmendEffectiveDateAllowed`
  (`lib/arcEffectiveDate.ts`) uses real UTC today as the lower bound when the
  date is set (from-subscription, amend-meta), and at activation the later of
  today and the activation date. `allowFutureProcessingDates` only lifts the
  upper bound (a day after today); it never moves the lower bound, and CPQ
  stores no organization "processing date" (the CPQ settings hold only the
  flag and the status schedule time). The activation date rule
  (`lib/activationDate.ts`) has the same upper bound (today, later with the
  flag) and a different lower bound (the order date: backdating allowed).
  The difference is deliberate: CD3 of
  `2026-12-10-cpq-dated-fulfillment-operations.md` says "No backdating" for
  the amend effective date, and its Phase 4 as-built note says "a backdated
  activation date does not lower it". The two rules are therefore
  consistent with the approved spec, both read the same flag through
  `getCpqSettings` only for a day after today, and both refuse with coded
  422s. Nothing changed.
- **Item 6 choice.** The invoice line text is treated as a contract
  (customer-visible output, unchanged since the connector shipped), so the
  name is opt-in through a connector setting instead of a new default.
- **Item 2 scope.** The handle works on every CPQ and billing record page;
  only the CPQ order page publishes `actionIds` as a contract today. Other
  pages' ids work but are not yet listed.
  Since 2026-12-14 the CPQ subscription page publishes them too
  (`CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds` and `.statusActionIds` in
  `packages/cpq/src/modules/cpq/lib/detailHeaderActions.ts`, PR #186, see
  [Walix initial build feedback](2026-12-14-walix-initial-build-feedback.md) C5).
- **Item 4.** Consecutive steps of the same type keep sharing one component
  instance, as before (the runner adds no `key`).

## Changelog

| Date | Change |
|------|--------|
| 2026-12-11 | Initial spec, implemented on feat/walix-seams |
| 2026-12-21 | Weekly audit: table points to PR #180; Item 2 note records the subscription page's `actionIds` (PR #186) |
