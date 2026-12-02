---
'@dainamite/cpq': minor
---

Catalog rule decisions of 2026-12-01 (XD-187, XD-223), plus a migration. Minor, like the catalog rules release: a few requests that used to succeed are now refused, and a removed relationship can be created again (see `packages/cpq/MIGRATION.md`).

- V-OFF-8 also guards an active bundle: `DELETE /api/cpq/offering-components` (and `PUT` with `isActive: false`) refuses the last component of a required slot group of an `active` bundle offering, naming the group; `POST` / `PUT /api/cpq/bundle-slots` refuse a change that makes a group required while an active bundle offering of the specification has no component for it, listing the offerings by name (`details` per offering). 400 `{ error: 'V-OFF-8: ...', code: 'V-OFF-8' }`. Draft bundles are not affected.
- `PUT /api/cpq/bundle-slots { isActive: false }` is refused only when another active required slot keeps the group required and an active bundle loses its only component of the group ("Switching off slot ..."). `DELETE /api/cpq/product-offerings` refuses an offering that is the last component of a required group of an active bundle, naming the bundle and the group.
- A slot group's minimum is read from its first slot by `sortOrder`, `createdAt`, `id` in V-OFF-8 and V-QBUN-1, no longer by row order.
- V-SPEC-5: `specType` is also fixed while a slot of another bundle targets the specification.
- V-REL-3: `parent_child` together with `excludes` for the same pair (either direction) is a conflict, like `requires` with `excludes`.
- A removed relationship can be created again: `Migration20261201100000_cpq_product_relationships_partial_unique` turns `cpq_product_relationships_unique` into a partial unique index over live rows. A live duplicate still answers 409 `RELATIONSHIP_EXISTS`. Run `yarn mercato db migrate`.
- `POST /api/cpq/quotes/{id}/status` validates `targetStatus` against the CPQ quote statuses: an unknown value answers 400 Validation error instead of 409.
- `cpq.remove_bundle_component` and the catalog assistant explain the V-OFF-8 refusal.
