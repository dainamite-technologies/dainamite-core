# CPQ: DELETE routes take the id from the query or the body

**Date**: 2026-12-01
**Status**: Implemented
**Last synced with code**: 2026-12-01, fix/cpq-delete-id-400
**Package**: `@dainamite/cpq`
**Related**: found while verifying `fix/cpq-pricing-table-soft-delete` (xd-186 G-PT-7)

## TLDR

Every CPQ DELETE route read the target id with `await req.json()` outside any
validation. A DELETE without a JSON body, or with only `?id=`, threw and answered
500. All 14 routes now read the id through one helper: `?id=` first, else `id` in
the JSON body (the documented form). No id answers 400 `Missing id`.

## Contract

- `DELETE /api/cpq/<resource>` with body `{ "id": "<uuid>" }`: unchanged.
- `DELETE /api/cpq/<resource>?id=<uuid>`: now accepted (query wins over body).
- No id, empty body or non-JSON body: 400 `{ error: 'Missing id' }` (was 500).
- Unknown id: 404 (unchanged). Auth and features: unchanged.

Routes: product-specifications, product-offerings, product-attributes,
product-charges, product-relationships, bundle-slots, offering-components,
pricing-tables, pricing-table-entries, price-rules, wizards,
inventory/subscriptions, inventory/subscription-items, inventory/assets.

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| Helper + 14 routes | Implemented | fix/cpq-delete-id-400 | 2026-12-01 | `api/_helpers/requestId.ts` (`readTargetId`) with unit tests; API-checked on an ephemeral env: every route answers 400 without a body, 404 for an unknown id via query and via body, 200 + 404 read-back for a real delete via `?id=`, 401 without a token |

## As-built notes

- The openApi docs keep the JSON-body form as the documented contract; `?id=`
  is accepted for clients and tools that cannot send a DELETE body.
- One AI tool deletes through these routes: `cpq.remove_bundle_component`
  (`ai-tools/catalog-write-pack.ts`) sends DELETE `/cpq/offering-components`
  with body `{ id }`. The body form is unchanged, so the tool needs no change.
