---
name: cpq-products
description: CPQ product catalog in `packages/cpq` - specifications (blueprints), offerings (sellable instances, simple or bundle), attributes, charges, relationships (requires / excludes / parent_child), bundle slots and offering components, sellability and lifecycle. Load when modifying anything that defines what is configurable or how pieces fit together, before pricing kicks in.
---

# CPQ - Products: Specifications, Offerings, Bundles

Paths are relative to `packages/cpq/src/modules/cpq/` unless they start at the repo root.

## Mental model

```
CpqProductSpecification    blueprint, linked to a catalog product (productId)
        │
        ├─ CpqProductAttribute    configurable knobs (attributeType, options, constraints, dependsOn)
        ├─ CpqProductCharge       what gets billed (NRC / MRC / usage); unique code per offering
        ├─ CpqBundleSlot          bundle slot: which target spec, cardinality, component group
        └─ CpqProductRelationship requires / excludes / parent_child between specs (+ cardinality, condition)

CpqProductOffering         sellable instance of a spec: offeringType simple | bundle, designTimeValues, isSellable, lifecycle
        │
        └─ CpqOfferingComponent   bundle offering: which child offering fills which slot (isDefault)
```

## Canonical files

| Concern | File |
|---|---|
| Product service | [`services/cpqProductService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqProductService.ts) |
| Bundle service | [`services/cpqBundleService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqBundleService.ts) (slot / component rules V-SLOT-1..7, V-COMP-1..5) |
| Validation (quote time) | `services/cpqValidationService.ts`, `services/storedBundleSlotErrors.ts` |
| Catalog write rules | `services/cpqCatalogRulesService.ts` (V-REL-1..5, V-OFF-2, V-OFF-6, V-SPEC-5, `SPEC_IN_USE`), `cpqProductService.assertDesignTimeValues` (V-OFF-3..5), `cpqBundleService` (`SLOT_HAS_COMPONENTS`; V-OFF-8: `assertBundleCanBeActive` on activation, component removal and slot changes on active bundles; pure helpers `lib/bundleSlotGroups.ts`; per-spec lock `services/bundleSpecLock.ts`); errors `services/catalogRuleError.ts`, `api/_helpers/catalogRuleErrors.ts`; backoffice text `lib/catalogErrorText.ts` |
| Detail page header | `lib/detailHeader.ts`: offering and specification headers show the stored name and lifecycle status (from load or a successful save), never the edit form |
| Design-time value editor | `components/DesignTimeValuesEditor.tsx` + `lib/designTimeAttributes.ts` (offering page and spec page) |
| Helpers | `lib/bundleDefaults.ts`, `lib/offeringSellability.ts` |
| Entities | `data/entities.ts`: `CpqProductSpecification`, `CpqProductOffering`, `CpqProductAttribute`, `CpqProductCharge`, `CpqProductRelationship`, `CpqBundleSlot`, `CpqOfferingComponent` |
| API routes | `api/product-specifications/`, `api/product-offerings/`, `api/product-attributes/`, `api/product-charges/`, `api/product-relationships/`, `api/bundle-slots/`, `api/bundle-tree/`, `api/offering-components/`, `api/attribute-options/` |
| Bundle error mapping | `api/_helpers/bundleErrors.ts` |
| AI tools | `ai-tools/catalog-pack.ts`, `ai-tools/catalog-write-pack.ts` |
| Backend pages | `backend/cpq/specifications/` (+ `[id]`), `backend/cpq/offerings/` (+ `[id]`) |

## Mandatory reading

1. [`specs/implementation/xd-187-product-specification.md`](../../../../specs/implementation/xd-187-product-specification.md): spec / offering / attribute model
2. [`manuals/xd-223-bundled-offerings.md`](../../../../manuals/xd-223-bundled-offerings.md) + [`specs/implementation/xd-223-bundled-offerings.md`](../../../../specs/implementation/xd-223-bundled-offerings.md): bundles
3. `.ai/specs/2026-11-17-cpq-bundle-setup-and-quote-completeness.md`: bundle setup and quote completeness

## Domain rules

- **Specification is not an offering.** Many offerings can share a spec
  (price tables, regional variants). Offerings carry `designTimeValues`,
  sellability and lifecycle dates.
- **Attributes** are defined on the product / spec; their values live on
  the quote line `configuration`.
- **Charges** are unique by code per offering
  (`migrations/Migration20260331000000_cpq_charge_unique_per_offering.ts`).
- **Relationships are spec to spec.** `requires` / `excludes` /
  `parent_child` with cardinality and an optional condition.
- **Bundles**: a spec gets `CpqBundleSlot`s; a bundle offering
  (`offeringType: 'bundle'`) fills slots with `CpqOfferingComponent`s.
  `api/bundle-tree/` returns the resolved tree. Do not give `offeringType`
  a Zod `.default()`: the server derives it (a default broke bundle creates, V-OFF-7).
- **Soft-deleted rows and unique constraints**: use a partial unique index
  (`WHERE "deleted_at" IS NULL`) so a removed row can be re-created.
- **No catalog ORM relations.** CPQ stores catalog ids as strings
  (`productId`, `catalogOfferId`).

## Catalog write rules (enforced in the routes)

The spec, offering, relationship, slot and component routes run the XD-187 and
XD-223 rules before any write and answer `{ error: '<code>: ...', code, params?, details? }`
with 400 (409 `RELATIONSHIP_EXISTS` for a live duplicate relationship), never 500.
`error` is English for API and AI callers; `params` (and `details[].params`)
carry the names and numbers behind it, and the backoffice shows the refusal
through `catalogErrorText` / `catalogResponseErrorText` (`lib/catalogErrorText.ts`,
keys `cpq.catalogErrors.*`), falling back to `error`. The translations are
plain sentences without the rule code in front (the API `error` keeps it; a
test fails on a `cpq.catalogErrors.*` value that starts with a code). A new rule or variant
needs its `params`, a case in `catalogErrorText` with a literal key in all
four dictionaries, and a test in `lib/__tests__/catalogErrorText.test.ts`.
The rules:

- **Relationships**: V-REL-1 no self-reference, V-REL-2 no `parent_child`
  cycle, V-REL-3 no `excludes` together with `requires` or `parent_child` for
  the same pair, in either direction (`requires` next to `parent_child` is
  fine), V-REL-4 / V-REL-5 cardinality bounds, both specs exist
  (`SPEC_NOT_FOUND`). Only live rows are unique (partial index
  `cpq_product_relationships_unique WHERE deleted_at IS NULL`), so a removed
  relationship can be created again.
- **Offerings**: V-OFF-2 spec not switched off (`isActive: false`) or
  deprecated; a `draft` spec may get offerings (decided 2026-12-01). V-OFF-3..5
  design-time values (required, type, options, number constraints,
  `filter_options` dependencies; a missing boolean counts as its default or
  false), V-OFF-6 `catalogOfferId` of the spec's product, V-OFF-7 type follows
  the spec.
- **V-OFF-8 (bundle completeness)**: a bundle becomes `active` only with a
  component in every required slot group (create it as `draft`). While a
  bundle is `active` (draft bundles are not checked):
  - `DELETE /api/cpq/offering-components` (or `PUT` with `isActive: false`)
    refuses the last component of a required group; the message names the group.
  - `POST` / `PUT /api/cpq/bundle-slots` refuses a change that makes a group
    required (new required group, `cardinalityMin` raised from 0, slot switched
    back on, moved to another group, reordered to be the group's first slot)
    while an active bundle has no component for it; the message lists the
    offerings by name, `details` has one entry per offering. Path for
    operators: add the slot as optional, add the components, then raise the
    minimum (or set the bundles to draft).
  - `PUT /api/cpq/bundle-slots { isActive: false }` drops the slot's
    requirement and its components; refused ("Switching off slot ...") only
    when another active required slot keeps the group required and an active
    bundle loses its only component of the group.
  - `DELETE /api/cpq/bundle-slots` refuses (`reason: slot_delete`) a delete
    that makes a group required and uncovered (an optional first slot whose
    next slot requires a component). A slot that still holds live, active
    components (bundle and child offering both live) is refused first with
    400 `SLOT_HAS_COMPONENTS` (`params`: `slotName`, `componentCount`,
    `childOfferingCount`, `offeringCount`, `components`, `offerings`;
    `assertSlotHasNoComponents`).
  - `DELETE /api/cpq/product-offerings` refuses an offering that is the last
    component of a required group of an active bundle (names bundle and group).
  - A component whose child offering is soft-deleted covers no slot
    (`liveActiveComponents`): deleting a group's children one by one is
    refused at the last one, and such a component does not count for
    activation. `POST /api/cpq/offering-components` with a missing or deleted
    child answers 400 `CHILD_OFFERING_NOT_FOUND`.
  - Only groups the write newly leaves empty count
    (`newlyMissingRequiredSlotGroups`, `lib/bundleSlotGroups.ts`). A group's
    minimum is read from its first slot in canonical order (`sortOrder`,
    `createdAt`, `id`: `compareSlotOrder`, `SLOT_ORDER_BY`), here and in
    V-QBUN-1; never derive it from an unordered query.
  - **Serialized per bundle specification**: every V-OFF-8 write (component
    add / delete / switch-off, slot create / update / delete,
    `softDeleteOffering`, bundle activation through `withBundleSpecLock` in
    the offering routes) runs check and write in one transaction that first
    takes the advisory lock of the bundle specification
    (`services/bundleSpecLock.ts`). Read through the `em` / bundle service the
    transaction callback gets, never `this.em` / `ctx.em`. A new V-OFF-8 write
    path must take the lock before its first check read (test it like
    `services/__tests__/bundleSpecLock.test.ts`).
  - **Lock order**: only wait for a key that sorts after every held key. A
    known set: `lockBundleSpecs` (sorted). A set read before the lock (a
    component's bundle spec, a deleted offering's parent specs): the private
    `lockSpecsUntilStable` re-reads it after locking and extends it with
    `extendBundleSpecLocks` (earlier keys only tried; busy means
    `BundleSpecLockRestart`, the transaction runs again, at most 3 times, then
    409 `CATALOG_BUSY`). Offering row locks come before spec locks:
    `softDeleteOffering` locks its row `FOR UPDATE`, `addComponent` the child
    row `FOR SHARE`, bundle activation (`withBundleSpecLock` with
    `lockOfferingId`) the bundle row `FOR UPDATE`. `softDeleteOffering` also
    soft-deletes every component that points at the deleted offering. Never write before the locks: a restart re-runs the work.
- **Specifications**: V-SPEC-5 `specType` is fixed once the spec has
  offerings, its own bundle slots, or is the target of a slot of another
  bundle (live rows, active or not). The refusal names them (at most
  `SPEC_IN_USE_NAME_LIMIT` per kind) next to the counts.
  `DELETE /api/cpq/product-specifications` refuses a spec in use with 400
  `SPEC_IN_USE` (`assertSpecificationCanBeDeleted`, decided 2026-12-02): the
  same live rows as V-SPEC-5 (shared `specUsage`) plus active inventory
  (subscription items not terminal, live assets) built on it, counted only
  under a live subscription (`liveSubscriptionIds` subquery; an asset with no
  subscription counts on its own); `params` add `inventoryCount`. Name caps
  come from `CATALOG_RULE_NAME_LIMIT` (`services/catalogRuleError.ts`).
- **Lifecycle labels**: show a specification or offering lifecycle status
  with `specificationLifecycleLabel` / `offeringLifecycleLabel`
  (`lib/viewText.ts`, the keys of the edit selects), quote and order statuses
  with `quoteStatusLabel` / `orderStatusLabel`; never `formatStatusLabel` for
  text the operator reads.
- On `PUT` a rule runs only when a field it checks changes: the detail pages
  resend every field, and stored rows must stay editable.
- Seeds write with the EntityManager and bypass these checks; keep seed data
  valid by hand.
- The catalog AI agent creates bundles as draft and leaves activation to the
  operator (no write tool for activation, relationships or spec edits; see
  `manuals/cpq-ai-agent.md`). `cpq.remove_bundle_component` surfaces V-OFF-8
  from the route.

Throw `CpqCatalogRuleError` (test it with `isCpqCatalogRuleError`, never
`instanceof`) for a new catalog rule; map it in the route with
`catalogRuleErrorResponse` (before `bundleErrorResponse` on the bundle routes,
which would drop `code`).

## Common tasks

### Add a new attribute type

1. Extend `attributeType` in `data/validators.ts`.
2. Handle it in `cpqProductService` (constraints / dependencies) and in the
   configurator UI.
3. If it affects pricing, route it through `cpqPricingService`.
4. Update `specs/implementation/xd-187-product-specification.md`.

### Add a new relationship kind

1. Extend `relationshipType` in `data/validators.ts`.
2. Implement the rule in `cpqValidationService.validateRelationships`
   (used by `api/quotes/validate-relationships/`).
3. Surface it in `backend/cpq/specifications/[id]/page.tsx`.

### Add a bundle rule

Give it a rule code in the existing V-SLOT / V-COMP family in
`cpqBundleService`, map it in `api/_helpers/bundleErrors.ts`, and add a
negative test in `services/__tests__/cpqBundleService.test.ts`.

## Required detail pages

| Entity | List | Detail |
|---|---|---|
| `CpqProductSpecification` | `backend/cpq/specifications/page.tsx` | `backend/cpq/specifications/[id]/page.tsx`: attributes, relationships, bundle slots |
| `CpqProductOffering` | `backend/cpq/offerings/page.tsx` | `backend/cpq/offerings/[id]/page.tsx`: charges, bundle components |
| Attribute, relationship, slot, component | inline on the parent detail | inline editor |

## Tests

| Test file | Covers |
|---|---|
| `services/__tests__/cpqProductService.test.ts` | spec / offering details, constrained attributes, dependency rules, design-time values |
| `services/__tests__/cpqBundleService.test.ts` | every V-SLOT / V-COMP rule, circular references, bundle completeness |
| `services/__tests__/validateBundleSlots.test.ts` | stored slot validation |
| `services/__tests__/cpqValidationService.test.ts` | offering configuration, relationships, attribute options |
| `data/__tests__/validators.test.ts`, `offering-components-unique-migration.test.ts`, `product-relationships-unique-migration.test.ts` | schemas, partial unique indexes |
| `api/__tests__/createOfferingType.test.ts`, `offeringAndAttributeRouteGuards.test.ts` | route behaviour and guards |
| `lib/__tests__/bundleDefaults.test.ts`, `offeringSellability.test.ts`, `bundleSlotGroups.test.ts` | helpers |
| `services/__tests__/catalogRules.test.ts`, `api/__tests__/catalogRuleRoutes.test.ts` | catalog write rules in the service and through the routes, with their `params` |
| `services/__tests__/bundleSpecLock.test.ts` | V-OFF-8 lock taken before the check, two-removal and two-child-delete races, lock order when the set grows, restart, `CATALOG_BUSY` |
| `lib/__tests__/catalogErrorText.test.ts` | catalog error translation: mapping, fallback, real `pl.json` |
| `lib/__tests__/detailHeader.test.ts` | detail page header from the stored record (refused save keeps the stored status) |

## Self-review checklist

- [ ] Each fact placed on the right entity (spec vs offering vs attribute vs charge)
- [ ] Charge uniqueness per offering preserved
- [ ] Bundle slots / components validated, rule codes mapped to HTTP errors
- [ ] Relationship changes flow into `cpqValidationService`
- [ ] Catalog AI tools updated when a route changes
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
