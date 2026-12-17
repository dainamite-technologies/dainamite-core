---
name: cpq-quoting
description: CPQ quote lifecycle in `packages/cpq` - creating, editing, recalculating, cloning, deleting and validating quotes; quote line configurations; quote status ladder; wizard definitions, step types and the guided configurator. Load when changing `cpq_quote_*` tables, `cpq_wizard_definitions`, `cpqQuotingService`, the quote detail page / configurator UI, or the `api/quotes/*` / `api/wizards/*` surface. ARC quotes add cpq/arc; negotiated prices add cpq/price-adjustments.
---

# CPQ - Quoting and Wizards

Paths are relative to `packages/cpq/src/modules/cpq/` unless they start at the repo root.

## Canonical files

| Concern | File |
|---|---|
| Quoting service (the core) | [`services/cpqQuotingService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqQuotingService.ts) (largest file in CPQ; read the method you change, not the whole file) |
| Wizard service | [`services/cpqWizardService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqWizardService.ts) |
| Validation service | [`services/cpqValidationService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqValidationService.ts) |
| Line completeness (`isConfigured`) | `lib/lineCompleteness.ts` |
| Quote permissions in UI | `lib/quotePermissions.ts` |
| Coded errors in the UI (V-LINE-1 / V-LINE-2 / V-QBUN-3 / `OFFERING_DELETED` with `params.offeringName`, 422 `PRICING_UNAVAILABLE` + `hint`) | `lib/quoteErrorText.ts`: `validationErrorText`, `apiErrorText` map a code to a dictionary key and fall back to the server's English `message`. Show every quote error through them, never `error.message` directly. Wizard Review submit: `workflows/steps/reviewSubmit.ts` |
| Entities | `data/entities.ts`: `CpqQuoteConfiguration` (`quoteId` = sales quote id, `cpqStatus`, `pricingRevision`, `pricingSummary`, `quoteType`, `isInternal`), `CpqQuoteLineConfiguration` (`quoteLineId` = sales line id, `configuration`, `charges`, `nrcTotal`, `mrcTotal`, `isConfigured`, `parentLineId`), `CpqWizardDefinition` (`steps`, `applicability`) |
| Quote APIs | `api/quotes/` (list, create), `api/quotes/[quoteId]/` (get, patch, delete), `items/`, `items/[lineId]/`, `items/[lineId]/restore/`, `recalculate/`, `status/`, `clone/`, `api/quotes/attributes/`, `api/quotes/validate-relationships/`, `api/quotes/price/` |
| Route helpers | `api/_helpers/quoteMutationGuard.ts`, `quoteRouteOpenApi.ts`, `handleArcError.ts` |
| Delete coupling | `commands/interceptors.ts` (hooks on `sales.quotes.delete`) |
| Wizard APIs | `api/wizards/`, `api/wizards/resolve/` (picks a definition by applicability) |
| Backend UI | `backend/cpq/quotes/` (+ `[id]`, `_components/`), `backend/cpq/wizards/` (+ `[definitionCode]`, `[definitionCode]/detail`) |
| Wizard runner | `workflows/WizardRunner.tsx`, `workflows/engine.tsx` (transitions), `workflows/registry.ts` (`registerStepType`), `workflows/steps/` |
| Configurator widget on the sales quote | `widgets/injection/quote-configurator/` |
| AI tools | `ai-tools/quotes-pack.ts` |
| Internal quotes: which source quotes are internal (one batched read) | `services/sourceQuoteInternal.ts` (`findInternalQuoteIds`, `withSourceQuoteInternal`) |
| Service types | `services/types.ts`: `CreateQuoteInput`, `QuoteItemInput`, `QuoteLineResult`, `QuoteResult`, `ValidationError`, `CPQ_STATUSES`, `ALLOWED_TRANSITIONS` |

## Mandatory reading

1. [`specs/implementation/xd-201-quoting.md`](../../../../specs/implementation/xd-201-quoting.md): quote lifecycle
2. [`manuals/xd-188-quote-wizard-with-price-rules.md`](../../../../manuals/xd-188-quote-wizard-with-price-rules.md): wizard UX
3. [`specs/implementation/xd-202-workflow.md`](../../../../specs/implementation/xd-202-workflow.md): wizard engine
4. [`manuals/cpq-ai-agent.md`](../../../../manuals/cpq-ai-agent.md) if the change is visible to the AI agent

## Domain rules

- **Quote = sales quote header + `CpqQuoteConfiguration`.** CPQ creates and
  updates the `SalesQuote` and `SalesQuoteLine` rows itself
  (`em.create` in `cpqQuotingService`, number from the injected
  `salesDocumentNumberGenerator`) and writes the header totals after
  recalculation, in the same flush as its own rows. The CPQ status
  (`cpqStatus`, ladder in `ALLOWED_TRANSITIONS`) lives on the configuration.
  The header carries the `customerSnapshot` core sales would write
  (`buildSalesCustomerSnapshot` / `loadSalesCustomerSnapshot` in
  `lib/salesCustomerSnapshot.ts`), on `createQuote` and on ARC quotes
  (`createQuoteFromSubscription`): the core quote page and the "New quotes"
  widget read the customer from it.
- **Delete goes through sales.** `DELETE /api/cpq/quotes/{quoteId}` runs
  `sales.quotes.delete`; `commands/interceptors.ts` blocks terminal quotes
  (accepted / rejected / cancelled may back an order) and soft-deletes or
  restores the CPQ rows on execute / undo.
- **Lines mirror sales lines 1:1** via `quoteLineId`. Attribute values live
  in the line's `configuration` jsonb; prices in `charges`.
- **`isConfigured` is decided only by recalculation** (`lib/lineCompleteness.ts`);
  add / update paths end in a saved recalculation that overwrites it.
- **Recalculation** re-resolves charges for every line, keeps line ids, and
  rewrites `pricingSummary` on the configuration. Saved pricing writes run in
  `withQuotePricingWrite`, which locks the quote, checks and bumps
  `pricingRevision`, and emits the quote events after commit (see
  [`../price-adjustments/SKILL.md`](../price-adjustments/SKILL.md)).
- **Internal quotes** (spec 2026-12-15 Walix iteration 2, C1). `POST /api/cpq/quotes
  { internal: true }` marks a quote an order-entry flow creates in the
  background: stored on `CpqQuoteConfiguration.isInternal`, mirrored into
  `SalesQuote.metadata.cpqInternal`, returned as `internal`. Set on create only
  (the update schema has no field). `GET /api/cpq/quotes` and
  `cpq.list_quotes` leave them out unless `includeInternal=true`, also for an
  exact id `search`; `GET /api/cpq/quotes/{id}` still returns them. Orders,
  subscriptions, assets and change-log rows answer `sourceQuoteInternal`
  (`services/sourceQuoteInternal.ts`; a soft-deleted quote keeps its flag) and
  the pages hide the source-quote link. Clone and ARC quotes are always
  standard. The core Sales quote pages cannot filter on metadata: an app using
  internal quotes revokes `sales.quotes.view` from its operators.
- **`validate-relationships`** checks `CpqProductRelationship` requires /
  excludes before save.
- **Wizards are data-driven.** `CpqWizardDefinition.steps` declares steps
  with a `type`, `config` and `transitions` (one may be `isDefault`); the
  engine walks them in the browser. The runner renders each step through the
  UMES handle `section:cpq.wizard.step.<type>` (`workflows/stepTypeOverrides.ts`);
  its fallback is the type registered with `registerStepType` (built-ins in
  `workflows/steps/index.ts`), else the "unknown step type" notice. App modules
  contribute a type with `defineWizardStepType({ type, component })` in their
  `widgets/components.ts` (generator-discovered, loaded on every page); the
  older side-effect `registerStepType` call (`src/modules/demo_puffin/workflows/steps/`)
  still works. The handle format is a public contract.

## Common tasks

### Add a new wizard step type

1. Built-in: add the component under `workflows/steps/` and register it in
   `workflows/steps/index.ts`. App-specific: keep it in the app module and add
   `defineWizardStepType({ type, component })` to its `widgets/components.ts`,
   then `yarn generate`.
2. Extend `cpqWizardService` / `api/wizards/resolve` only if the server must
   know about it.
3. Add a wizard using it in the demo seed (`src/modules/demo_gix/seeds/wizards.ts`).
4. Document it in `manuals/xd-188-quote-wizard-with-price-rules.md`.

### Add a quote-line attribute that affects pricing

1. Store it in the line `configuration` (no schema change).
2. Make the matcher in `cpqPricingService` read it (see [`../pricing/SKILL.md`](../pricing/SKILL.md)).
3. Add the UI control in the configurator / quote page.

### Clone a quote

`api/quotes/[quoteId]/clone/route.ts` -> `cpqQuotingService.cloneQuote`
creates a new `SalesQuote` + lines directly, copies all CPQ rows and the
price adjustments (`cloneQuoteAdjustments`), and emits
`cpq.quote.pricing_changed` with cause `clone`. A new quote-side entity must
be added to this path. The clone of an internal quote is a standard quote
(`isInternal: false`).

## Anti-patterns to flag in review

- Writing sales quote rows outside `cpqQuotingService`, or deleting them
  without `sales.quotes.delete`.
- Setting `isConfigured` or prices outside recalculation.
- Hardcoded step type strings that are not registered.
- `$ilike` on a uuid column in list search (Postgres error, 500).

## Required detail pages

| Entity | List | Detail |
|---|---|---|
| Quote | `backend/cpq/quotes/page.tsx` | `backend/cpq/quotes/[id]/page.tsx`; the sales quote page gets the configurator widget |
| `CpqWizardDefinition` | `backend/cpq/wizards/page.tsx` | `backend/cpq/wizards/[definitionCode]/page.tsx` + `[definitionCode]/detail/page.tsx` |

## Tests

| Test file | Covers |
|---|---|
| `services/__tests__/cpqQuotingService.test.ts` | create guards, status state machine, get, remove item, recalculate |
| `services/__tests__/cpqQuotingService.arc.test.ts` | ARC quote paths |
| `services/__tests__/quoteLineCompleteness.test.ts`, `quoteBundleExpansion.test.ts`, `quoteCloneAdjustments.test.ts` | completeness, bundles, clone |
| `services/__tests__/sourceQuoteInternal.test.ts`, `api/__tests__/internalQuoteRoutes.test.ts`, `api/quotes/__tests__/list-search.test.ts`, `__integration__/TC-CPQ-028.spec.ts` | internal quotes: flag, list filter, `sourceQuoteInternal` |
| `services/__tests__/cpqWizardService.test.ts` | definition CRUD, `resolveWizard` |
| `services/__tests__/cpqValidationService.test.ts` | relationships, configuration validation |
| `services/__tests__/types.test.ts` | `CPQ_STATUSES` / `ALLOWED_TRANSITIONS` |
| `commands/__tests__/interceptors.test.ts`, `api/__tests__/crossModuleCommandRoutes.test.ts` | delete / undo coupling with sales |
| `api/__tests__/quoteWriteGuards.test.ts`, `contextError.test.ts` | route guards, organization context |
| `lib/__tests__/lineCompleteness.test.ts`, `quotePermissions.test.ts`, `quoteSummaryView.test.ts` | helpers |
| `lib/__tests__/salesCustomerSnapshot.test.ts`, `services/__tests__/arcEffectiveDate.test.ts` | customer snapshot on created sales quotes (incl. ARC) |
| `__integration__/TC-CPQ-*.spec.ts` | end-to-end quote flows |

Shared mock-EM helpers live in `services/__tests__/_helpers/`.

> **ARC note** (XD-250): quotes with `quoteType` amend / renew / cancel use
> the same ladder but mutate a live subscription on activation. Load
> [`../arc/SKILL.md`](../arc/SKILL.md) before touching
> `createQuoteFromSubscription`, `attachTargetSubscription`,
> `validateArcQuote`, `removeQuoteItem` on mirror lines, or
> `ArcQuoteConfigurator.tsx`.

## Self-review checklist

- [ ] Sales header / line writes stay inside `cpqQuotingService`, same flush as CPQ rows
- [ ] `withAtomicFlush` where the same EM is queried after a mutation
- [ ] Clone path copies every new CPQ-side row
- [ ] A new quote list or quote lookup decides whether internal quotes belong in it
- [ ] New step types registered; labels through `useT()`
- [ ] Validation errors use `ValidationError` from `services/types.ts`
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
