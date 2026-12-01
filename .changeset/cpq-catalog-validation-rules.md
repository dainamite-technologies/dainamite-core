---
'@dainamite/cpq': minor
---

Catalog writes enforce the XD-187 / XD-223 rules that were only specified. Minor, not patch: requests that used to succeed are now refused, so API clients and import scripts must send valid catalog data (see `packages/cpq/MIGRATION.md`).

- `POST` / `PUT /api/cpq/product-relationships`: V-REL-1 (source differs from target), V-REL-2 (no circular `parent_child` chain), V-REL-3 (no `requires` with `excludes` for the same pair, `excludes` in both directions), V-REL-4 / V-REL-5 (cardinality bounds), and both specifications must exist in the organization (`SPEC_NOT_FOUND`). A duplicate answers 409 `RELATIONSHIP_EXISTS` instead of 500.
- `POST` / `PUT /api/cpq/product-offerings`: V-OFF-2 (specification not switched off or deprecated), V-OFF-3..5 (design-time values: required values, type, options, number constraints, `filter_options` dependencies; `details` lists each attribute), V-OFF-6 (`catalogOfferId` belongs to the specification's product), V-OFF-8 (a bundle offering becomes `active` only with a component in every required slot group).
- `PUT /api/cpq/product-specifications`: V-SPEC-5 (`specType` cannot change once the specification has offerings or bundle slots).
- Errors answer 400 (409 for duplicates) with `{ error: '<code>: ...', code, details? }`, never 500. On update a rule runs only when a field it checks changes, so stored rows stay editable.
- The design-time editors show only active attributes, pick `multi-select` values from the options and load pricing-table options; `GET /api/cpq/attribute-options` takes `specId` as well as `productId`.
- New DI service `cpqCatalogRulesService`; `cpqBundleService` gains `requiredSlotGroupsWithoutComponents` and `assertBundleCanBeActive`.
