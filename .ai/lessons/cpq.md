# Lessons: CPQ (`@dainamite/cpq`)

Format and rules: [README.md](README.md). Newest first.

- **A refusal the backoffice must translate has to be a `CpqCatalogRuleError` with `code` and `params`; a plain `throw new Error(...)` reaches the operator in English.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  The slot delete answered `Cannot delete slot with active offering components` through a `message.includes(...)` branch in the route, so the Polish UI showed English (UI test). `catalogErrorText` can only translate a known `code`; give every new refusal a code, its `params` and a `cpq.catalogErrors.*` key. The translation is the plain sentence: the code stays in the API `error` only.
- **A rule that counts rows pointing at another row must check that the target is live.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  Deleting an offering soft-deleted only the offering; its bundle components stayed `deletedAt: null, isActive: true`. V-OFF-8 counted them, so deleting the two children of a required group one by one passed twice (the API test caught it, sequentially and in parallel). `liveActiveComponents` now drops components whose child offering is deleted; any new coverage count must go through it. The same trap hit `SPEC_IN_USE`: `deleteSubscription` left the items and assets of a deleted subscription live, and they blocked the spec delete for ever. Both deletes now take their children along (old rows are cleaned up by `Migration20261202120000_cpq_orphaned_rows_cleanup`), and the rules still check the parent, because data written before the cascade or by another path may not be clean.
- **When the lock set is only known after locking, never wait for a key that sorts before one you hold.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  "Lock, re-read, lock the new spec too" deadlocks against a writer that locks the same pair in sorted order. Re-read after locking and extend with `extendBundleSpecLocks` (`services/bundleSpecLock.ts`): later keys are waited for, earlier ones only tried; a busy one restarts the transaction (so do no write before the locks). Row locks (`FOR UPDATE` / `FOR SHARE` on an offering) come before spec locks in every writer.
- **A check-then-write rule over several rows needs a lock taken before the check's first read, on a key every racing writer shares.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  V-OFF-8 reads slots and components, then writes; two removals of a required group's last two components each saw the other one and both passed (`services/__tests__/bundleSpecLock.test.ts` reproduces it without the lock). Locking the rows the check reads is not enough: a slot change races with a bundle offering created `active` in the same moment, which has no row yet. Lock the parent all those writers share (the bundle specification, `services/bundleSpecLock.ts`) inside the write transaction, read and write through the transaction's `em`, and lock several keys in sorted order.
- **"A group's minimum comes from its first slot" is only deterministic with an explicit slot order.** (2026-12-01, fix/cpq-catalog-decisions)
  The V-OFF-8 and V-QBUN-1 slot queries had no `orderBy`, and the Puffin business office bundle mixes minimums within a group (seeds bypass V-SLOT-3), so the same data could be complete or incomplete depending on row order. Use `SLOT_ORDER_BY` / `orderSlots` from `lib/bundleSlotGroups.ts` (`sortOrder`, `createdAt`, `id`) wherever a group minimum is derived.
- **On the bundle routes, map `CpqCatalogRuleError` with `catalogRuleErrorResponse` before `bundleErrorResponse`.** (2026-12-01, fix/cpq-catalog-decisions)
  `bundleErrorResponse` answers any `Error` whose message starts with `V-` as `{ error }` with 400, so a catalog rule error thrown from `cpqBundleService` (V-OFF-8) silently loses its `code` and `details`. `api/bundle-slots` and `api/offering-components` now try `catalogRuleErrorResponse(err) ?? bundleErrorResponse(err)`.
- **A rule that guards "a required group keeps a component" must treat switching a row off like deleting it.** (2026-12-01, fix/cpq-catalog-decisions)
  V-OFF-8, `validateBundleCompleteness` and V-QBUN-1 count only `isActive: true` components and slots, so `PUT ... { isActive: false }` on a component, or `isActive: true` / a group move on a slot, changes completeness as much as a delete or a new slot. Compare missing groups before and after the write (`newlyMissingRequiredSlotGroups`) so stored gaps from seeds do not block unrelated edits.
- **Catalog seeds write with `em.create`, so the route rules (V-SLOT-*, V-OFF-*, V-REL-*) never run on them.** (2026-12-01, fix/cpq-catalog-validation)
  The Puffin bundle seeds already break V-SLOT-3 (one component group, different cardinalities). Check new seed data against the XD-187 / XD-223 rule tables by hand; a passing seed proves nothing about the rules.
- **On `PUT`, run a catalog rule only when a field it checks changes.** (2026-12-01, fix/cpq-catalog-validation)
  The spec and offering detail pages resend every field, so an unconditional check makes legacy rows uneditable. Compare `jsonb` values with `isSameJsonValue` (`cpq/lib/jsonEquality.ts`): Postgres does not keep key order.
- **The offering editors send no key for an unchecked boolean design-time checkbox.** (2026-12-01, fix/cpq-catalog-validation)
  Server-side required checks must treat a missing boolean as its default (or false), not as missing (`withBooleanDefaults` in `cpqProductService`), and the UI must display the same effective value (`effectiveBoolean` in `lib/designTimeAttributes.ts`).

- **The framework translator has no plurals, and the CPQ i18n guard only sees literal keys.** (2026-12-01, PR #153 review)
  `t()` only substitutes `{params}`, so "{count} phases" read "1 phases" and Polish needs 1 / 2-4 / 5+ forms. Use `countText` with a `PluralForms` object (`lib/viewText.ts`): its `oneKey` / `fewKey` / `manyKey` / `otherKey` are literal `*Key` properties, which `__tests__/i18n/sourceScan.ts` counts as used; a key built as `` `${base}.${category}` `` reads as an orphan. Every dictionary carries all four forms (en repeats `other`). Components pass `useViewText()` (translate plus locale).
- **Order activation leaves a new subscription `pending`; nothing moves it to `active` on its own.** (2026-11-27, PR #153 CI, TC-CONN-001)
  The operator activates it (XD-215): `POST /api/cpq/inventory/subscriptions/status { targetStatus: 'active' }`. Status actions (pause, suspend, …) answer 409 "item status actions need an active subscription" until then. An integration test that sells → activates → pauses must make that move, as `seedActiveSubscription` does.
- **A new `lineChanges` action needs a renderer on the subscription page, or the page crashed.** (2026-11-27, PR #153 CI, TC-CPQ-ARC-008/009)
  D6 status actions write `{ action: 'status', fromStatus, toStatus }`; the change log indexed `ACTION_GLYPH[action].color` for add / modify / cancel only, so every subscription with a status action rendered "Something went wrong". It now has a `status` entry and a fallback glyph; add the label and glyph when you add another action.
- **`replace_target` updates a changed step in place and makes the actor its author, so its undo must restore `createdByUserId` from the snapshot.** (2026-11-27, `services/priceAdjustments/targetPriceService.ts`)
  `adjustmentService.values()` carries no author, and the per-row undo never needed one. Restoring only `values()` leaves the new author on the old price, and the next undo's snapshot check answers 409. Match overlap errors by membership in tests: `loadQuoteAdjustments` orders by uuid, so "the first overlapping row" is random.
- **Adding a column to `cpq_quote_price_adjustments` means adding it to the undo `snapshotSchema` too.** (2026-11-27, price phases)
  `commands/price-adjustments.ts` parses undo snapshots with a non-strict `z.object`, which silently drops unknown keys: undo then restores the row without the new field (a phase came back permanent), and `snapshotKey` no longer matches `adjustmentSnapshot(row)`, so undo answers 409. Keep `adjustmentInput`, `values()`, `loadQuoteAdjustments`, `cloneQuoteAdjustments` and the snapshot schema in step.

- **Never `$ilike` a uuid column: Postgres rejects it (`operator does not exist: uuid ~~* unknown`) and the route answers 500.** (2026-11-23, `api/quotes/route.ts`)
  `GET /api/cpq/quotes?search=` did this on `quoteId` / `customerId`; the backoffice list filters client-side, so only API and AI callers saw it. Match uuids exactly; match human text (quote number) on the entity that owns it, with `buildIlikeTerm` from `@open-mercato/shared/lib/db/buildIlikeTerm`.
- **A unique constraint on a soft-deleted table blocks re-creating a removed row.** (2026-11-17, #122)
  The service check filters `deletedAt: null` and passes, then the full constraint fails the insert (500). Use a partial unique index (`@Index({ expression: '… WHERE "deleted_at" IS NULL' })`) and update the module snapshot to the `expression` form.
- **A quote line's `isConfigured` is decided only by `recalculateInternal`.** (2026-11-17, #125)
  Add and update both end in a saved recalculation that overwrites the value, so logic placed in those paths has no effect. Change `lib/lineCompleteness.ts`.
- **`.default()` on a create schema hides "the caller omitted it".** (2026-11-17, #122)
  `offeringType: z.enum(...).default('simple')` made every bundle create from the UI fail V-OFF-7. Leave a field without a default when the server should derive it.
- **During `mercato init`, persistent subscribers (e.g. the CPQ → billing connector) do not run inline.** (2026-11-18, `src/modules/demo_acme/seeds/cpq.ts`)
  Single-delivery queues them for the worker, so a seed that activates an order gets no billing account yet. Capture the payload with `registerGlobalEventTap` (`@open-mercato/events/bus`) and call the idempotent handler inline.
- **`demo_tenants` replays every module's `seedExamples` into each demo tenant (GIX, Puffin).** (2026-11-18, `src/modules/demo_acme/setup.ts`)
  A seed meant only for the primary ACME tenant must skip itself there; `demo_acme` skips organizations whose name matches a registered use case's `tenant.organizationName`.

- **Every CPQ route needs an organization context.** (2026-11-16, #116)
  `cpqContextError(ctx)` answers 401 / 400. Route test mocks of `../context` must keep the real one: `cpqContextError: jest.requireActual('../context').cpqContextError`.
- **A terminal CPQ quote (accepted / rejected / cancelled) may already back an order.** (2026-11-16, #115)
  Never soft-delete its configuration: order activation would treat an amend / cancel as a new sale and create a duplicate subscription.
- **Read-modify-write AI tools must resend fields the route would clear and drop fields the server derives.** (2026-11-16, #110)
  `update_quote_line` resends `usageEstimates` and drops a stored `endDate` when the term or start changes.
