# Migration plan — `src/modules/cpq/` → `@dainamite/cpq`

This document tracks the concrete steps to extract the in-tree CPQ module into
the `@dainamite/cpq` package, per
[SPEC-001 — Module Distribution Architecture](../../.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md).

## Current state (2026-05-04)

- CPQ source lives at [`src/modules/cpq/`](../../src/modules/cpq/).
- Registered as `{ id: 'cpq', from: '@app' }` in
  [`src/modules.ts`](../../src/modules.ts).
- `packages/cpq/` is a structural placeholder only (this directory).
- `dainamite-core` repo is the L3 customer demo per SPEC-001 Q4.
- **Customer demo data does NOT live in `cpq/`** (since XD-276). GIX and
  Puffin Cloud catalog seeds live in `src/modules/demo_gix/` and
  `src/modules/demo_puffin/`, registered as use cases via
  `cpq/lib/seeds/api.ts` and orchestrated by `src/modules/demo_tenants/`.
  When extracting `@dainamite/cpq`, only the registry API ships; the demo
  modules stay in the customer repo.

## Target state

- CPQ source lives at `packages/cpq/src/modules/cpq/`.
- `dainamite-core` consumes it via `peerDependencies` and registers
  `{ id: 'cpq', from: '@dainamite/cpq' }`.
- Package is published to **GitHub Packages** under `@dainamite/cpq`.
- Other customer apps install it the same way.

## Phased migration

### Phase 0 — Scaffold (this commit)

- [x] Copy CPQ module from `open-mercato-cpq-v0` to `src/modules/cpq/`.
- [x] Copy specs (`specs/`), manuals (`manuals/`), and SPEC-001 to `.ai/specs/`.
- [x] Create `packages/cpq/package.json` placeholder with target `@dainamite/cpq`
      identity, peer deps, exports.
- [x] Document plan (this file).

### Phase 1 — Standalone build (XD-270, 2026-05-08)

- [x] Promote root to a Yarn workspace (`workspaces: ["packages/*"]` in root
      `package.json`).
- [x] Add `packages/cpq/tsconfig.json` (extends root) and
      `packages/cpq/tsconfig.build.json`.
- [x] Add `packages/cpq/build.mjs` (esbuild → `dist/`, mirrors
      `@open-mercato/core/build.mjs` — only `.js` emit, no `.d.ts`).
      Per Open Mercato convention, the package ships `src/` for types
      and `dist/` for runtime — exports map `types → ./src/*.ts`,
      `default → ./dist/*.js`.
- [x] Move `src/modules/cpq/` → `packages/cpq/src/modules/cpq/` (single
      `git mv` — history preserved, all 136 source files renamed).
- [x] Update `src/modules.ts` entry to `{ id: 'cpq', from: '@dainamite/cpq' }`.
- [x] Patch `@open-mercato/cli@0.5.0` to allow the `@dainamite/` prefix in
      `GENERATED_MODULE_SPECIFIER_PREFIXES` (the CLI rejects unknown package
      scopes when emitting `.mercato/generated/`). Patch lives at
      `.yarn/patches/@open-mercato-cli-npm-0.5.0-*.patch`. **Will be
      fixed upstream in the next framework release** — patch can be
      removed at that point.
      **Update (0.6.7, 2026-08-25): done.** Upstream now sanitizes any
      npm scope generically, so the patch was deleted along with the
      whole `.yarn/patches/` directory.
- [x] Rewrite cross-module imports in `demo_gix`, `demo_puffin`,
      `demo_tenants`: `'../../cpq/...'` → `'@dainamite/cpq/modules/cpq/...'`
      (26 files). Demo modules now consume CPQ via the public package
      surface — no in-repo coupling left.
- [x] Extend root `jest.config.cjs` `testMatch` to discover tests under
      `packages/*/src/**/__tests__/`. Without this, the 27 CPQ test files
      moved with `git mv` were silently skipped.
- [x] `yarn install && yarn workspace @dainamite/cpq build && yarn generate && yarn typecheck && yarn test` — all green (26 suites, 531 tests).
- [ ] Smoke-test backend: `yarn dev`, list/create offering, run a quote
      wizard, check ARC subscription detail page. **(manual, blocks merge)**

### Phase 2 — Audit & lint cross-package coupling (XD-270, 2026-05-09)

- [x] Grep for `@ManyToOne`, `@OneToMany`, `@ManyToMany`, `@OneToOne` —
      zero violations (CPQ already uses FK string columns).
- [x] Grep for cross-module imports (`@/modules/<x>`, `src/modules/<x>`,
      relative escapes) — zero violations.
- [x] Audit deep imports into `@open-mercato/core/modules/<x>` — found
      `auth` and `directory` usages not declared in `metadata.requires`.
      Fix: extended [`packages/cpq/src/modules/cpq/index.ts`](src/modules/cpq/index.ts)
      `requires` to `['auth', 'directory', 'catalog', 'sales', 'customers', 'dictionaries']`.
- [x] Audit external deps used by package — found `bcryptjs` imported in
      `lib/seeds/tenant-provisioning.ts` but missing from `peerDependencies`.
      Fix: added `bcryptjs ^3.0.0` to `peerDependencies`. Also added
      `lucide-react ^0.400.0` (used by sidebar icons in `backend/**/page.meta.ts`).
- [x] Add guard test:
      [`packages/cpq/src/modules/cpq/__tests__/package-isolation.test.ts`](src/modules/cpq/__tests__/package-isolation.test.ts) —
      static analysis of every `.ts`/`.tsx` in the package, asserting:
      no forbidden cross-module imports; only allowed import prefixes
      (mirroring `peerDependencies`); deep core imports declared in
      `requires`; zero ORM relations; module index loads cleanly. Future
      regressions caught by CI.
- [x] Removed `@open-mercato/core` patch (nav sidebar order tweak) — was
      cosmetic; not worth the upstream-PR cost.

### Phase 3 — Publish (XD-270, 2026-05-09)

- [x] Flip `private: true` → `false` in `packages/cpq/package.json`.
- [x] Install + init `@changesets/cli` — config in `.changeset/config.json`
      with `access: restricted` → later switched to `public`,
      `baseBranch: main`, `dainamite-core` automatically skipped (private workspace).
- [x] First changeset: `.changeset/initial-release.md` for
      `@dainamite/cpq` initial release.
- [x] CI release workflow at `.github/workflows/release.yml` —
      on push to `main`, runs `changesets/action@v1` which either opens a
      "Version Packages" PR (when changesets exist) or runs
      `yarn changeset publish` (when version PR is merged).
- [x] **Switched publish target from GitHub Packages → public npm.js.**
      First publish attempts as `@dainamite/cpq` on GitHub Packages failed
      with `403 Forbidden — installation does not exist`: scope `@dainamite`
      on GitHub belongs to a different (unrelated) "DAInamite" organization
      based in Berlin (dainamite.de). Switching to public npm.js, where the
      `@dainamite` scope is free, lets us keep the brand without renaming
      everything to `@dainamite-technologies/cpq`. Open Mercato itself
      publishes to npm.js (`@open-mercato/core` etc.) so this is also more
      consistent with the upstream ecosystem.
- [ ] **Manual / first-time setup before merge to main:**
      - **npm.js account + org** — sign up at https://www.npmjs.com/signup
        if needed, then create the `dainamite` org at
        https://www.npmjs.com/org/create (Free plan — public packages only,
        which is fine since CPQ is public).
      - **`NPM_TOKEN` secret** — at https://www.npmjs.com/settings/<your-username>/tokens
        click "Generate New Token" → type `Automation` → Add as repo secret
        named `NPM_TOKEN`.
      - **`RELEASE_TOKEN` PAT** — required for "Version Packages" PRs to
        trigger CI automatically. Without it, you must push an empty
        commit to `changeset-release/main` each release to trigger CI
        (the default `GITHUB_TOKEN` cannot trigger workflows on PRs it
        opens, anti-recursion safety). Setup:
        1. Settings → Developer settings → Personal access tokens →
           Tokens (classic) → Generate new (classic)
        2. Scope: `repo` (full)
        3. Expiration: 90+ days, set a calendar reminder to rotate
        4. Repo settings → Secrets and variables → Actions → New
           repository secret → name `RELEASE_TOKEN`, value the PAT
      - **License decision** — `packages/cpq/package.json` still has
        `"license": "UNLICENSED"` from when the package was private.
        For a public npm package pick a real OSI license (MIT recommended
        for ecosystem consistency with `@open-mercato/*`) and update
        before merging.
- [ ] **First publish flow** (after this branch lands on main):
      1. Push to main triggers release workflow.
      2. Workflow sees pending changesets and opens a
         "Version Packages" PR that bumps `@dainamite/cpq` and writes
         `packages/cpq/CHANGELOG.md`.
      3. Merge that PR → release workflow re-runs, this time runs
         `yarn changeset publish` → `@dainamite/cpq` lands on
         https://www.npmjs.com/package/@dainamite/cpq.
- [ ] Update SPEC-001 changelog.

> **Note:** SPEC-001 references a future `dainamite-product/` repo as a
> Phase 4 destination. **That plan is dropped** — `dainamite-core` IS the
> Dainamite product monorepo, and `packages/cpq/` (plus any future
> `@dainamite/*` packages) stay here permanently. Other customer apps
> install from npm.js with no auth setup needed (public package).

## Risks (carried from SPEC-001)

| Risk | Mitigation |
|---|---|
| Cross-package ORM relations leak in | Lint rule + isolation bootstrap test |
| Two CPQ instances in `node_modules` | `peerDependencies` only, narrow ranges |
| Breaking schema migration on customer DB | Migrations ship in package, document upgrade in CHANGELOG |
| Custom @app code drifts from package | Audit every 6 months, promote duplicated features into the package |

## Schema / API changelog (track breaking changes here)

### 2026-12-30 - Walix iteration 6: a subscription takes the status of its items

Data-only migration `Migration20261230100000_cpq_subscription_status_from_items`:
`active` and `grace` subscriptions without a running item get the status, dates
and reason of their items. Take a backup if you need the old values: `down()`
does nothing.

- **Status roll-up.** After a status action, the daily status job, an
  item delete or an activated ARC order, the subscription takes the status in which the most of
  it still runs: active, grace, suspended, paused. Only live top-level items
  count; pending ones do not. An amend that adds an item to a suspended
  subscription therefore makes it `active`. No event is sent for the roll-up.
- **Item actions work on every started subscription** (`active`, `grace`,
  `suspended`, `paused`). A consumer that skips them unless the subscription is
  `active` or in `grace` must stop doing so: after a stop of all items it would
  never resume them.
- **Amend, renew, cancel and merge accept `grace`.** `paused` stays refused.
- **Counts and lists.** The customer inventory summary counts subscriptions in
  `grace` as active, in Total MRC too; a subscription whose items are all
  suspended or paused leaves both. `GET /api/cpq/inventory/subscriptions/expiring`
  without `status` lists `active` and `grace`.

### 2026-12-15 - Walix iteration 2 UI findings: customer snapshot, reason code labels, dates

All additive; no migration.

- **Customer snapshot on CPQ sales documents.** The quote to order
  conversion now writes `customerSnapshot`, `customerContactId`,
  `billingAddressId` / `shippingAddressId` and their snapshots on the core
  `SalesOrder`, copied from the sales quote as the core conversion does (a
  quote without a snapshot gets one built from the customer record). ARC
  quotes (`POST /api/cpq/quotes/from-subscription`) write the snapshot on
  their `SalesQuote`. The core Sales order page then names the customer and
  shows a person as a person, and the "New orders" widget stops saying "No
  customer". The `cpq.subscription.activated` payload of new orders now also
  carries `customerKind`, `invoiceEmail` and (when the quote has one)
  `invoiceAddress`, which before were only sent for orders with a snapshot.
  **Existing orders keep the gap** (no data migration: the snapshots are
  encrypted per tenant, so a SQL copy is not safe); edit the customer on the
  sales order page to write one.
- **Status reason codes.** The subscription page shows a status reason as
  the label of `cpq.statusReasonCodes.<reasonCode>` when a module ships that
  key (README "Status reason codes"), else the stored text. Change-log status
  entries carry the code in `lineChanges[].statusReasonCode` (unchanged
  storage, now documented in the change-log `openApi`).
- **Subscription start date (display only).** A subscription without a
  `startDate` (no service start on its quote lines) shows its activation day
  (UTC) as the Start Date on the subscription list, the subscription page and
  the customer inventory widget (`lib/subscriptionStartDay.ts`). The stored
  `startDate` is not written on activation: the ARC rule
  `before_subscription_start` reads it, and a start set from the activation
  refused amend quotes at creation. Sorting and filtering by start date
  still use the stored column. No backfill needed.
- **Dates in the UI language.** Every CPQ screen (lists, detail pages,
  widgets) renders dates through `formatDisplayDate` /
  `formatDisplayDateTime` with the UI locale instead of the browser locale;
  date columns are formatted as their day (no UTC shift to the previous
  day).

### 2026-12-15 - Walix iteration 2: internal quotes, subscription list customer, card spot

Spec: `.ai/specs/2026-12-15-walix-iteration-2-feedback.md` (C1 to C4). All
additive; nothing changes for callers that do not opt in.

- **Migration.** `Migration20261215100000_cpq_quote_internal` adds
  `cpq_quote_configurations.is_internal` (boolean, not null, default false)
  and the index `cpq_quote_configurations_internal_idx`
  (`organization_id, tenant_id, is_internal`). Existing quotes read as not
  internal. Run `yarn mercato db migrate` after the upgrade.
- **Internal quotes (order entry).** `POST /api/cpq/quotes` accepts
  `internal: true` for a quote an order-entry flow creates in the background
  (then items, target prices, `accepted`, `POST /api/cpq/orders { quoteId }`,
  activation, as before). The flag is stored on the quote configuration,
  mirrored into `SalesQuote.metadata.cpqInternal`, returned as `internal` on
  the quote and on list rows, and cannot change after create (the update
  schema does not accept it). A clone is a standard quote.
  `GET /api/cpq/quotes` and the `cpq.list_quotes` AI tool leave internal
  quotes out unless `includeInternal=true` (tool: `includeInternal: true`).
  The `cpq.create_quote` AI tool always creates standard quotes.
- **`sourceQuoteInternal`.** `GET /api/cpq/orders/{id}`,
  `GET /api/cpq/inventory/subscriptions?id=`,
  `GET /api/cpq/inventory/assets?id=` and every change-log row answer
  `sourceQuoteInternal: boolean`; the order, subscription and asset pages
  hide their Source Quote link when it is true.
- **Act if you use internal quotes:** the core Sales quotes list
  (`/backend/sales/quotes`, `GET /api/sales/quotes`) cannot filter on the
  metadata, so it still lists them. Revoke `sales.quotes.view` from the
  roles of your operators (Walix does).
- **Subscription list.** `GET /api/cpq/inventory/subscriptions` (list) and
  `GET /api/cpq/inventory/subscriptions/expiring` rows add `customerName`
  and `customerKind`; the inventory Subscriptions table shows a Customer
  column. The AI tools that read these routes get the fields too.
- **Change history.** Device details (`fulfillment` entries) are grouped by
  asset: the device name once, then `{attribute}: {value}` or
  `{attribute}: {from} → {to}` per attribute. The i18n keys
  `cpq.inventory.subscriptions.detail.changeLog.fulfillmentInitialValue` and
  `...fulfillmentValue` are replaced by `...fulfillmentAttributeValue` and
  `...fulfillmentAttributeChange`; update app overrides of the old keys.
- **New public spot.** `cpq.subscription.detail:cards`
  (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT`, exported from
  `@dainamite/cpq/header-actions`): full-width cards after the Subscription
  Details / Pricing & References cards, `context`
  `{ recordId, record, reload }` (as for the header actions), `data` = the
  subscription. The spot id is a public contract.

### 2026-12-11 - Walix manual-test findings (wizard step types, status reason codes, plan change)

No migration, no schema change. Additive API changes, one tightened rule.

- **Wizard step types (act if you create definitions through the API).**
  `POST /api/cpq/wizards` now refuses a step `type` outside letters, digits,
  `_` and `-` with 400 (`Validation error`, the issue on
  `steps.<n>.type`), the same rule as `defineWizardStepType`: a dotted type
  such as `acme.site_survey` could never be rendered. `PUT` refuses it only
  for a type the definition did not already store, so stored definitions keep
  saving. Rename such types (`acme_site_survey`) in new definitions and in
  your `defineWizardStepType` calls.
- **New public entries.** `@dainamite/cpq/wizard` and
  `@dainamite/cpq/header-actions` (see the README, "Public entry points").
  Replace deep imports of `modules/cpq/workflows/*` and
  `modules/cpq/lib/detailHeaderActions` with them; the deep paths keep
  working.
- **Status actions.** `POST /api/cpq/inventory/subscriptions/actions` (and
  the legacy `.../subscriptions/status`) accept an optional `reasonCode`;
  the actions route also accepts `keepLaterStops` (resume only, opt-in).
  Rows expose `statusReasonCode` (stored in `metadata.statusReasonCode`);
  `scheduledStatuses[]` entries, `cpq.subscription_item.status_changed`,
  `cpq.subscription.terminated` and `cancelledScheduled[]` entries carry
  `reasonCode` when one was given. Nothing changes without them.
- **Resume of a stop that has not started.** A resume dated on or before the
  start of the stop in force now ends it at once (`effect: 'now'`) instead of
  giving it an end date before its start.
- **Read models.** `GET /api/cpq/orders/{id}` and
  `GET /api/cpq/inventory/assets?id=` add `customerName`; the change log adds
  `valueLabel` / `previousValueLabel` to `fulfillment` entries; amend change
  logs gain device entries `move_asset` and a `name` on `retire_asset`.
- **ARC behaviour.** An amend-added item takes its offering name; a plan
  change moves a delivered / active device of the same kind to the new plan's
  bundle item (no return, no new pending device); the subscription name
  follows a plan swap. See `manuals/xd-250-arc-flow.md`.

### 2026-12-02 - Clean-up of rows left live behind deleted parents (XD-215, XD-223)

**Migration (data only, irreversible).** Approved by Kamil on 2026-12-02 as
a separate change. An earlier draft (`Migration20261202110000_cpq_orphaned_rows_cleanup`,
which also took ARC-moved assets) existed only on an unmerged branch and was
never released or applied to a persistent database.
`Migration20261202120000_cpq_orphaned_rows_cleanup` soft-deletes rows that
earlier deletes left live behind a deleted parent, the ones the delete takes
along since the 2026-12-02 entry below. No schema change, no snapshot change.

- `cpq_offering_components` whose child offering is soft-deleted (what
  `softDeleteOffering` now takes). Components of a deleted bundle offering
  itself are not touched, like the delete.
- `cpq_inventory_assets` whose `subscription_id` is a soft-deleted
  subscription; then assets with no `subscription_id` attached to a live item
  of a soft-deleted subscription; then the live
  `cpq_inventory_subscription_items` of a soft-deleted subscription (what
  `deleteSubscription` now takes). Not touched, like the delete: an asset an
  ARC merge moved to another subscription while it kept a source item id (its
  own `subscription_id` is set and live), and assets with no
  `subscription_id` of their own on an item deleted on its own before its
  subscription. An asset whose own `subscription_id` is the deleted
  subscription is taken whatever its item (order activation sets
  `subscription_id` on every asset it creates).

Billing is not touched: billing items keep the CPQ item / asset id as plain
text and do not look at CPQ, so deleting a CPQ subscription (now or earlier)
does not stop its billing. End billing through ARC cancel / terminate, not
through a subscription delete.

Each row gets its parent's `deleted_at` (and `updated_at = now()`), only rows
of the same organization and tenant as the parent are touched, and only live
rows, so running it again changes nothing. Before this, such rows showed as
"Unknown" components on the bundle page, on the customer inventory tab, the
assets list and the add-on parent picker, and blocked `SPEC_IN_USE`.

**Irreversible.** `down()` is a deliberate no-op: once cleaned up, the rows
cannot be told apart from rows a delete took along later (same `deleted_at`
as the parent). Back up `cpq_offering_components`,
`cpq_inventory_subscription_items` and `cpq_inventory_assets` first if you
may want such rows back.

**Upgrade.** Run `yarn mercato db migrate`. No API or code change.

### 2026-12-02 - Catalog rule error params, V-OFF-8 lock, slot toggle, confirm dialogs (XD-187, XD-223)

**Migrations.**

- `Migration20261202100000_cpq_inventory_spec_indexes`: indexes
  `cpq_inventory_subscription_items_spec_idx` and
  `cpq_inventory_assets_spec_idx` on `(organization_id, tenant_id, spec_id)`
  (`create index if not exists`), for the `SPEC_IN_USE` inventory counts. The
  snapshot is updated. `down` drops them.

**API (additive).** Catalog rule refusals keep `{ error, code, details? }`
and add `params` (names and numbers behind the message; schema
`catalogRuleErrorResponseSchema` in `api/_helpers/catalogRuleErrors.ts`).
`details[]` entries of V-OFF-3..5 and V-OFF-8 also get `params`.
`params.reason` tells the V-OFF-8 variants apart (`activation`,
`component_removal`, `slot_required`, `slot_switch_off`, `slot_delete`,
`offering_removal`). New codes: `CHILD_OFFERING_NOT_FOUND` (400),
`CATALOG_BUSY` (409, retry), `SLOT_HAS_COMPONENTS` (400) and `SPEC_IN_USE`
(400).

**Behaviour changes.**

- `POST` / `PUT /product-offerings`: an offering type that does not match the
  specification (V-OFF-7) now answers the catalog rule shape with
  `code: 'V-OFF-7'` and `params: { offeringType, specType }`; the `error` text
  is unchanged.
- `PUT /product-specifications`: the V-SPEC-5 message now names the
  offerings, own slots and bundle specifications that block the change (at
  most 10 per kind) after each count. Clients that match the message text
  exactly must accept the names.
- V-OFF-8 writes (`POST` / `DELETE` / `PUT /offering-components`, `POST` /
  `PUT` / `DELETE /bundle-slots`, `DELETE /product-offerings`, bundle
  activation on `POST` / `PUT /product-offerings`) run in a database
  transaction holding a Postgres advisory lock on the bundle specification
  (`services/bundleSpecLock.ts`). Concurrent writes on one bundle
  specification wait for each other; the second one checks the committed
  result. In the rare case the specification keeps changing while a write
  waits, the route answers 409 `CATALOG_BUSY` and writes nothing: retry.
  `DefaultCpqBundleService.softDeleteOffering` and `withBundleSpecLock` are
  new; the offering `DELETE` route uses the first.
- V-OFF-8 ignores a component whose child offering is soft-deleted (it fills
  no slot). Deleting the children of a required group of an active bundle one
  by one is now refused at the last one, and such a component no longer lets
  a bundle become `active`.
- Deleting an offering (`DELETE /product-offerings`) also soft-deletes the
  bundle components that point at it as their child. Before, those rows
  stayed live behind the deleted child; a client that listed them must not
  expect them any more. A draft quote that still has a line for the deleted
  offering under its bundle gets V-QBUN-3 saying so: `"V-QBUN-3: Offering
  \"<name>\" was deleted from the catalog and is no longer a component of
  bundle <bundle>"`.
- Quote validation errors: V-QBUN-3 now carries `code: 'V-QBUN-3'` and
  `params: { bundleName }`, plus `offeringName` and `offeringDeleted: true`
  when the line's offering was deleted (`ValidationError.params` is now the
  union `ValidationErrorParams`). The backoffice translates both texts.
- **Deleting a subscription** (`DELETE /inventory/subscriptions`,
  `DefaultCpqInventoryService.deleteSubscription`) now also soft-deletes its
  items and assets (assets of the subscription and assets attached to one of
  its items), with the same `deleted_at`, in one flush. Before, they stayed
  live: they showed on the customer inventory tab, the assets list and the
  add-on parent picker, and blocked `SPEC_IN_USE` for ever.
- **A delete ends billing** (later on 2026-12-02, `fix/cpq-delete-ends-billing`).
  After the soft delete, `DELETE /inventory/subscriptions` emits
  `cpq.subscription.terminated` for the whole subscription
  (`wholeSubscription: true`, `reason: 'subscription_deleted'`), and
  `DELETE /inventory/subscription-items` an item-level one
  (`wholeSubscription: false`, `reason: 'subscription_item_deleted'`; none for
  an item already terminated, expired or superseded). `effectiveDate` is
  today. With `@dainamite/cpq-billing-connector` the Billing Items get
  `bill_end_date` = yesterday and the Bill Run credits as for a cancel.
  Consumer action: your own subscribers or workflows on
  `cpq.subscription.terminated` now also fire on a delete; filter on `reason`
  if they must not. Data cleanups through these DELETE routes now end billing.
- `SPEC_IN_USE` counts subscription items and assets only under a live
  subscription; an asset with no subscription counts on its own.
- `DELETE /bundle-slots` runs V-OFF-8 (`params.reason: 'slot_delete'`):
  deleting an optional first slot that makes its group required is refused
  while an active bundle has no component for the group.
- `DELETE /bundle-slots` on a slot that still holds active components now
  answers the catalog rule shape: 400 `{ error: 'SLOT_HAS_COMPONENTS: Cannot
  delete slot <name>: it still holds <n> active offering component(s) (<child
  names>) in bundle offering(s) <bundle names>. ...', code:
  'SLOT_HAS_COMPONENTS', params: { slotName, componentCount,
  childOfferingCount, offeringCount, components, offerings } }` (at most 10
  names per kind). Before: plain 400 `{ error: 'Cannot delete slot with active
  offering components' }`. Clients that matched that text must read `code`. A
  component whose bundle offering or child offering is deleted no longer
  blocks the delete.
- **New 400 on `DELETE /product-specifications`** (XD-187): a specification
  that is in use is refused with `{ code: 'SPEC_IN_USE', params: {
  offeringCount, slotCount, targetingSlotCount, inventoryCount, offerings,
  slots, bundles } }`: live offerings, its own live bundle slots, live slots of
  other bundles that target it (active or not), or active inventory
  (subscription items not `terminated` / `expired` / `superseded`, assets
  `pending` / `delivered` / `active`). Before, the route soft-deleted it
  unconditionally. Clients or scripts that delete a specification must delete
  its offerings and slots first (cleanup in reverse creation order works).
  `DefaultCpqCatalogRulesService.assertSpecificationCanBeDeleted` is new.
- `POST /offering-components` with a missing or deleted child offering
  answers 400 `{ code: 'CHILD_OFFERING_NOT_FOUND' }` (was 404
  `Child offering not found`). Clients that matched the 404 must read the
  400. `DefaultCpqBundleService.addComponent` now runs in its own
  transaction and takes a share lock on the child offering row.
- `DELETE` routes that take an id (`?id=` or `{ id }`) answer 400
  `Missing or invalid id` for a value that is not a UUID (was a 500 from the
  database).
- `DefaultCpqBundleService.createSlot`, `updateSlot`, `deleteSlot`,
  `addComponent`, `updateComponent`, `removeComponent` and
  `softDeleteOffering` call `this.em.transactional(..., { clear: true })`
  themselves. The `em` you construct the service with must support
  `transactional`; called inside an outer transaction they run as a savepoint
  and the advisory lock lives until the outer commit.
- **Deep import signature change**: `checkValueType` and
  `checkNumberConstraints` in
  `@dainamite/cpq/modules/cpq/services/catalogRuleChecks` (reachable through
  the package's `./*/*/*/*` export) now return `ValueCheckFailure | null`
  (`{ message, params }`) instead of `string | null`. No caller in this repo
  outside the package. If you import them, read `.message` where you used the
  string.
- Backoffice only: confirmations use the framework dialog instead of
  `window.confirm` (Playwright tests click the dialog button instead of
  handling a `dialog` event), and the bundle slot edit form has an Active
  toggle.
- Backoffice only: translated catalog errors (`lib/catalogErrorText.ts`,
  keys `cpq.catalogErrors.*`) no longer start with the rule code; the API
  `error` still does. The offering and specification detail headers show the
  stored name and lifecycle status, not the unsaved form (a refused
  activation no longer shows "Active").
- Backoffice only: lifecycle badges (specification and offering lists,
  detail headers, view mode, the offerings of a specification) and quote /
  order status badges (quote list, quote and order widgets), the asset
  detail status and the ARC subscription picker show translated labels
  (`specificationLifecycleLabel`, `offeringLifecycleLabel`,
  `quoteStatusLabel`, `orderStatusLabel` in `lib/viewText.ts`) instead of the
  title-cased code. The specification delete confirmation says that a
  specification in use cannot be deleted.

**Validation / errors.** A quote line whose offering was deleted gets the
validation error `{ code: 'OFFERING_DELETED', params: { offeringName } }`
(message `Offering "<name>" was deleted from the catalog`; was
`Offering <id> not found`). `POST /quotes/{id}/items` with an unknown
offering answers 404 `Offering not found` (no id in the text).

**Upgrade.** Run `yarn mercato db migrate` (the migration above). Rows left live
by earlier deletes are cleaned up by `Migration20261202120000_cpq_orphaned_rows_cleanup` (see the entry
"Clean-up of rows left live behind deleted parents" above); the rules ignore
them either way.

### 2026-12-01 - Catalog rule decisions: active bundles, slot targets, relationships, quote status (XD-187, XD-223)

**Migration.** `Migration20261201100000_cpq_product_relationships_partial_unique`:
drops the full unique constraint `cpq_product_relationships_unique` and creates
a partial unique index of the same name on `(organization_id, tenant_id,
source_spec_id, target_spec_id, relationship_type) WHERE deleted_at IS NULL`.
`down()` keeps one row per key (the live one, else the newest) before it
restores the full constraint.

**API (behaviour tightening, no shape change).** Errors keep the catalog
rule shape `{ error: '<code>: ...', code, details? }`.

**Behaviour changes (consumers must act).**

- `DELETE /offering-components` (and `PUT /offering-components` with
  `isActive: false`): refused with 400 `V-OFF-8` when the component is the last
  one of a required slot group of an `active` bundle offering; the message
  names the group. Add another component first, or set the offering to draft.
- `POST` / `PUT /bundle-slots`: refused with 400 `V-OFF-8` when the change
  makes a slot group required (new required group, `cardinalityMin` raised
  from 0, slot switched back on, moved to another group, or a `sortOrder`
  that makes it the group's first slot) while an `active` bundle offering of
  the specification has no component for it. The message lists the
  offerings by name; `details` has one `{ rule, message }` per offering. Add
  the slot as optional, add the components, then raise the minimum (or set
  the bundles to draft). Draft bundles are not checked.
- `PUT /bundle-slots { isActive: false }`: refused with 400 `V-OFF-8`
  ("Switching off slot ...") only when another active required slot keeps
  the group required and an active bundle offering has its only component of
  the group in the slot being switched off.
- `DELETE /product-offerings`: refused with 400 `V-OFF-8` when the offering
  is the last component of a required slot group of an `active` bundle
  offering; the message names the bundle and the group.
- A slot group's minimum is read from its first slot by `sortOrder`, then
  `createdAt`, then `id` (V-OFF-8 and quote-time V-QBUN-1). It used to depend
  on row order for groups whose slots have different minimums (possible only
  in data written around V-SLOT-3, such as seeds).
- `PUT /product-specifications`: `specType` is also fixed while a live slot of
  another bundle targets the specification (V-SPEC-5).
- `POST` / `PUT /product-relationships`: `parent_child` next to `excludes` for
  the same pair, in either direction, is refused with 400 `V-REL-3`. A removed
  relationship no longer blocks creating the same one again: 201 instead of
  409. A live duplicate still answers 409 `RELATIONSHIP_EXISTS`.
- `POST /quotes/{id}/status`: an unknown `targetStatus` answers 400
  `Validation error` (Zod enum of `CPQ_STATUSES`) before mutation guards and
  transition logic; it used to answer 409.
- Unchanged by decision: V-OFF-2 still lets a `draft` specification get
  offerings.

**Upgrade.** `yarn mercato db migrate`. Existing data cannot break it: the
full constraint it replaces already kept every key unique.

### 2026-12-01 - Catalog validation rules enforced (XD-187, XD-223)

**Migration.** None. Seed and import code that writes entities directly with
the EntityManager is not checked; only the API routes are.

**API (additive).** Rule errors carry `code` next to `error`, and design-time
errors carry `details: [{ rule, attribute, message }]`. New DI service
`cpqCatalogRulesService` (`assertRelationshipValid`,
`assertSpecificationAcceptsOfferings`, `assertCatalogOfferForSpecification`,
`assertSpecTypeChangeAllowed`); `cpqProductService` gains
`assertDesignTimeValues`; `cpqBundleService` gains
`requiredSlotGroupsWithoutComponents` and `assertBundleCanBeActive`.
`GET /attribute-options` takes `specId` as an alternative to `productId`
(no AI tool: it is editor plumbing; agents read options with
`cpq.get_configurable_attributes` and `cpq.get_specification`).

**Behaviour changes (consumers must act).** Requests that used to succeed are
now refused with 400 (409 for duplicates):

- `POST /product-relationships`: a self-relationship (V-REL-1), a
  `parent_child` cycle (V-REL-2), `requires` next to `excludes` for the same
  pair in either direction (V-REL-3), `cardinalityMin < 0` (V-REL-4),
  `cardinalityMax < cardinalityMin` (V-REL-5), an unknown specification
  (`SPEC_NOT_FOUND`). A duplicate `(source, target, type)` answers 409
  `RELATIONSHIP_EXISTS` (was 500), also when a removed relationship with the
  same key still holds the full unique constraint.
- `POST /product-offerings`: a specification with `isActive: false` or
  `lifecycleStatus: deprecated` (V-OFF-2; `draft` is still accepted), design-time
  values that miss a required attribute, do not fit its type, options or
  number constraints, or break a `filter_options` dependency (V-OFF-3..5; a
  missing `boolean` value counts as its default, else `false`),
  a `catalogOfferId` that is not a catalog offer of the specification's product
  (V-OFF-6), and a bundle created `active` while its specification has a
  required slot group (V-OFF-8). Create such a bundle as `draft`, add the
  components, then `PUT` it `active`.
- `PUT /product-offerings`: the same rules, each only when a field it checks
  changes (spec, type, design-time values, `catalogOfferId`, or the bundle
  becoming `active`).
- `PUT /product-specifications`: changing `specType` once the specification
  has offerings or bundle slots (V-SPEC-5).

The AI tool `cpq.create_offering` surfaces these errors with their rule code.

### 2026-12-01 - Inactive and deleted pricing tables stop pricing (xd-186 G-PT-7)

**Migration.** None.

**Behaviour change.** The price engine ignores a pricing table that is
soft-deleted or inactive (`isActive: false`). Before, an inactive table kept
pricing and a deleted one priced from its entries. Deactivating or deleting a
table now makes every quote that uses it **incomplete** on its next
recalculation (`V-LINE-2: Charge "<name>" (<code>) cannot be priced: its
pricing table is missing, inactive or deleted`), and such a quote **cannot be
moved to `with_customer` or `accepted`** (`POST /quotes/{id}/status`),
**converted** (`POST /orders`) **or its order activated**
(`POST /orders/{id}/activate`, `POST /orders/{id}/status` to `active`): all
answer 422 `PRICING_UNAVAILABLE` with `message` (the next step) and
`errors: [{ lineId, chargeCode, chargeName, message }]`. Re-activate the table
(or point the charge at a live table) and recalculate; an already accepted
quote goes back to `ready` first, since conversion never re-prices. Check which tables are
inactive before upgrading if live quotes depend on them.

**API (additive).** `ResolvedCharge.pricingUnavailable?:
'pricing_table_unavailable'` (stored in line charge snapshots);
`POST /quotes/price` returns `pricingErrors[]` and leaves flagged charges out
of `totals` (`cpq.calculate_price` returns `pricingErrors` too);
`ValidationError` `type: 'charge'` gains V-LINE-2 (`attribute` = charge code).
New exports: `isPricedCharge`, `PricingUnavailableReason` (`services/types.ts`),
`PRICING_TABLE_UNAVAILABLE_CODE`, `pricingUnavailableMessage`
(`lib/lineCompleteness.ts`), `findUnpricedCharges`, `PRICING_UNAVAILABLE_ERROR`
(`lib/unpricedCharges.ts`).

**API (new error).** `POST` / `PUT /product-charges` answer 400
`V-CHG-4: pricing table not found or deleted` when a new or changed
`pricingTableId` is unknown or soft-deleted (inactive is accepted; resending
the stored id is not checked).

**Options.** Attribute options sourced from a pricing table
(`dynamicOptionsSource`) are empty when the table is inactive or deleted
(`GET /attribute-options`, `GET /quotes/attributes`).

### 2026-12-01 - Charge billing periods, status actions, price phases and the Price dialog (#153)

**Migrations.** `Migration20261126100000_cpq_charge_billing_period`,
`Migration20261126110000_cpq_inventory_status_periods` and
`Migration20261127100000_cpq_price_phases`: run `yarn mercato db migrate`.

**Upgrade step for existing tenants.** Run `yarn mercato cpq status-schedule`
once (add `--run` to apply due changes at once). It registers the daily
`cpq-inventory-status-schedule` job per organization; without it scheduled
pauses, suspensions and terminations never apply in CPQ and ended stops never
resume, while billing already holds the dates. New tenants get it from
`setup.ts`. Run `yarn generate` to register the new worker and AI tools.

**API.** Product charges: `billingPeriodUnit` / `billingPeriodInterval`,
limited to what billing can bill (V-CHG-3: up to every 24 months, 36 / 48 / 60
months, or up to every 5 years; checked on the resulting charge, so a partial
update is checked too). New `POST /api/cpq/inventory/subscriptions/actions`
(pause, suspend, grace, resume, terminate; effective-dated, response `effect`).
Price adjustments: month ranges and phase names; new
`PUT /api/cpq/quotes/{quoteId}/price-adjustments/target` and
`POST …/target/preview`; list `reasons[]` carry `active`. Writes that would
leave a charge with more than 12 merged price phases answer 422
`MERGED_PHASES_TOO_MANY` (the preview reports it in `errors`).

**Events.** New `cpq.subscription_item.status_changed` (with
`cancelledScheduled` when a resume cancels a scheduled stop) and
`cpq.subscription.terminated`. Activation and ARC recurring charges carry
`billingPeriod` and `phases`. `cpq.subscription.activated` names the customer
from the customer record when the order has no customer snapshot.

**AI tools.** New write tools `cpq.set_line_price` and
`cpq.change_subscription_status` (approval card, refused over MCP without it);
`cpq.list_price_adjustments` and `cpq.get_quote` (`schedule[].label`) changed.
Tool texts follow the operator's language.

**Behaviour changes.** A subscription or item that ends drops its scheduled
status changes, and the daily job skips ended rows.

### 2026-11-23 - Devices (assets) on ARC quotes, device and price billing (#126)

**Migration.** None. Device lines use the `_arcMirroredFromAssetId` marker in
the line configuration, like the other `_arcMirrored*` markers.

**API (additive).** ARC quotes mirror the target subscription's live assets
as unpriced lines under their item's line (not on merge renew). `ArcLineChange`
gains `sourceAssetId`. Change log `lineChanges` gain `add_asset` and
`retire_asset` entries, and `modify` entries now carry the new `mrcAmount`.
`cpq.subscription.activated` items include device lines (keyed by asset id);
`cpq.subscription.amended` / `renewed` gain `changedItems` (re-rated recurring
prices), and `amended` lists returned devices in `removedSubscriptionItemIds`.

**Behaviour changes.** A device line cannot be edited (409); remove and add to
swap it. At activation a removed device, the devices of a cancelled item and
those of a terminated subscription become `returned` (`cancelled` when never
delivered) instead of always `cancelled`. Re-activating a subscription no
longer revives cancelled assets. An assetizable offering added on an ARC quote
creates only an asset (it also created a subscription item). The quote's slot
counter ignores lines marked for removal.

### 2026-11-23 - Catalog AI tools and catalog assistant (#128)

**Migration.** None.

**API (additive).** New AI tools `cpq.create_offering`
(`POST /product-offerings`), `cpq.add_bundle_component` and
`cpq.remove_bundle_component` (`POST` / `DELETE /offering-components`), all
mutations flagged destructive and gated by the approval card. New agent
`cpq.catalog_assistant` (requires `cpq.offerings.manage`) is the only one that
allowlists them; `cpq.quoting_assistant` is unchanged. Run `yarn generate` to
register them. `cpq.create_offering` sends `isSellable` (#133).

### 2026-11-23 - Component-only offerings: `isSellable` (#133)

**Migration.** `Migration20261123100000_cpq_offering_is_sellable` adds
`cpq_product_offerings.is_sellable` and
`cpq_product_specifications.default_offering_sellable`, both
`boolean not null default true`, so existing data behaves as before. Rollback
drops both columns. Written by hand in the generator's style
(`yarn mercato db generate` only diffs `@app` modules here); the module
snapshot was updated to match.

**API (additive).** Offerings: `isSellable` on create, update and every
response (also on bundle `components[].childOffering`); `GET` list takes
`isSellable=true|false`. On create, an omitted `isSellable` takes the spec's
`defaultOfferingSellable`. Specifications: `defaultOfferingSellable` on create,
update and responses (pre-fill only, never enforced). `BundleTreeNode` gains
`lifecycleStatus` and `isSellable`. AI tool `cpq.list_offerings` takes
`isSellable`.

**Behaviour changes.** `POST /quotes/{id}/items` returns 422 with
`code: 'V-QLINE-1'` for a top-level line (no `parentLineId`, action `add`)
whose offering has `isSellable: false`. `POST /orders` re-checks it and returns
422 `V-QLINE-1` with `errors`. Only server-set facts exempt a line: a
`sourceSubscriptionItemId` or an `_arcMirrored*` marker; a caller's `action`
does not. `POST /quotes/{id}/items` with a `parentLineId` that is not a line of
the quote now returns 404 on every quote type (it was checked on ARC quotes
only), and conversion treats such an orphan as a top-level line. Bundle default expansion now also
requires the child offering's `lifecycleStatus` to be `active` (before: only
`isActive`). The quote "Add Offering" picker, the wizard offering step and the
Puffin public calculator hide component-only offerings; the bundle component
picker still lists them.

### 2026-11-17 - Bundle setup, default components, slot validation (#122-#125)

**Migration.** `Migration20261117120000_cpq_offering_components_partial_unique`
replaces the `cpq_off_comp_unique` constraint with a partial unique index
(`WHERE deleted_at IS NULL`), so a removed bundle component can be added back.
Rollback **permanently deletes** older soft-deleted copies (keeping the live
row, else the newest) before restoring the full constraint.
Written by hand in the generator's style (no database was available to run
`yarn mercato db generate`); the module snapshot was updated to match.

**API (additive).** `POST /product-offerings`: `offeringType` optional, defaults
to the spec's `specType`. `POST /quotes/{id}/items`: `expandBundleDefaults`.
`ValidationError.type` gains `'charge'` (V-LINE-1) and `'bundle_slot'`
(V-QBUN-1..3, with `slotGroup` / `slotName`). `BundleTreeNode` gains `isActive`.
`offering-components` / `bundle-slots` POST: 404 / 409 instead of 500.

**Behaviour changes.** `POST /orders` returns 422 `BUNDLE_INCOMPLETE` while a
quote has stored bundle-slot errors. Like the adjustment check, conversion
reads the quote's stored (reviewed) validation and does not re-price: a quote
last recalculated before this release is not retro-blocked until its next
write. Slot rules do not run on Cancel quotes, never flag children mirrored
from the subscription, and skip a mirrored bundle whose children the quote
leaves untouched; cardinality counts lines, not quantity. Default component
lines inherit the bundle line's term and dates, and per attribute the bundle
line's value for the same code or the attribute's `defaultValue`. A valid line
whose offering defines no charges is configured; one whose charges exist but
none applies is incomplete with V-LINE-1. Lines without an offering keep the
previous rule (no charges = incomplete). Lines are now decided by one rule in `lib/lineCompleteness.ts`,
run by `recalculateInternal`; `DefaultCpqQuotingService` takes an optional
`cpqBundleService` dependency.

### 2026-11-16 - Date column props are strings; 400 without organization

**Entity typings (consumers reading these props).** Every `type: 'date'`
property is now typed `string | null` (`YYYY-MM-DD`), matching what MikroORM 7
already returned at runtime: `CpqQuoteLineConfiguration.startDate` / `endDate`,
`CpqOrderLineConfiguration.startDate` / `endDate`,
`CpqInventorySubscription.startDate` / `currentTermStart` / `currentTermEnd`,
`CpqInventoryAsset.purchaseDate` / `deliveryDate`,
`CpqQuoteTargetSubscription.newTermStart` / `newTermEnd`,
`CpqQuoteConfiguration.arcMergeNewTermStart` / `arcMergeNewTermEnd`. Code that
called `Date` methods on them was already failing at runtime; wrap reads in
`new Date(value)` and write `YYYY-MM-DD` strings. No migration.

**Routes without an organization** answer `400`
(`cpq.errors.organizationRequired`) instead of `500`. Use `cpqContextError(ctx)`
from `api/context.ts` after `resolveCpqRouteContext` in custom CPQ routes.

### 2026-11-16 - Cross-module writes through sales / catalog commands

No route contract change. Data retention changes for installers:

- `DELETE /api/cpq/quotes/{quoteId}` removes the sales quote with
  `sales.quotes.delete`. In Open Mercato 0.9 that command deletes the quote
  graph (lines, adjustments, addresses, notes, tags) instead of setting
  `deleted_at`. Reports or joins that relied on soft-deleted `sales_quotes`
  rows no longer find them. CPQ rows (`CpqQuoteConfiguration`,
  `CpqQuoteLineConfiguration`) are still soft-deleted.
- Undoing that delete from the audit log restores the sales quote, and the
  CPQ interceptor `cpq.restore-quote-configuration-after-sales-undo`
  (`commands/interceptors.ts`, `afterUndo` on `sales.quotes.delete`) restores
  the CPQ configuration and the lines deleted with it. Lines removed earlier
  on their own stay deleted. Its `afterExecute` soft-deletes the live CPQ
  configuration whenever `sales.quotes.delete` runs elsewhere (redo from the
  audit log, a delete in the sales module), and its `beforeExecute` refuses
  (409) to delete a sales quote whose CPQ quote is accepted, rejected or
  cancelled, the same rule as the CPQ route. Run `yarn generate` after
  upgrading so the interceptor is registered.
- `POST /api/cpq/product-specifications` creates the catalog product with
  `catalog.products.create`, so catalog validation limits apply (title 255,
  description 4000, handle 150 characters) and return 400.
- Errors from those commands (403, 404, 409) keep their status instead of 500.

### 2026-11-16 - AI tools and agent; `@open-mercato/ai-assistant` peer; update schemas

**New required peer (breaking for consumers).** `@open-mercato/ai-assistant`
`^0.9.0`. The package now ships `ai-tools.ts` and `ai-agents.ts`; the
framework generator imports every enabled module's `ai-tools.ts` statically,
and the CPQ tools build on `defineApiBackedAiTool` at load time. An app that
enables `@dainamite/cpq` must also install and enable the AI assistant
(`{ id: 'ai_assistant', from: '@open-mercato/ai-assistant' }` in
`src/modules.ts`). Ships in the same major as the 1.0.0 release. After
upgrading, run `yarn generate`.

**AI surface.** 20 read tools and 4 write tools (`cpq.create_quote`,
`cpq.add_quote_line`, `cpq.update_quote_line`,
`cpq.submit_quote_for_approval`) over the existing routes, plus the
`cpq.quoting_assistant` agent (`mutationPolicy: 'confirm-required'`). Writes
run only after the operator confirms the preview card; over MCP they are
refused. See `manuals/cpq-ai-agent.md`.

**OpenAPI.** Every route exports a typed `OpenApiRouteDoc`. Seven routes
moved from the path-keyed object form (which the generator ignored) to
`methods`, so the generated spec now carries their params and bodies.

### 2026-11-10 — Manual price adjustments and price waterfall (price adjustments, Phase 1)

Spec: `.ai/specs/2026-11-10-cpq-manual-price-adjustments.md`. Manual:
`manuals/cpq-price-adjustments.md`.

**Schema (additive).** Migration `Migration20261110213052` adds
`cpq_quote_price_adjustments` (tenant-scoped, soft-deleted, FK-string ids only)
and `cpq_quote_configurations.pricing_revision int default 0`. Rollback drops
both. No data migration: existing quotes keep their stored charges; list /
standard prices are derived for responses until the next saved recalculation.

**Upgrade steps for existing tenants (required).** The toggle, the reason
dictionary and the role grant are created by `setup.ts` at tenant
initialization only. After `yarn mercato db migrate`, run
`yarn mercato cpq seed-price-adjustments` (idempotent; `--tenant` / `--org`
to target one) and `yarn mercato auth sync-role-acls`. Skipping them leaves the
feature fail-closed: writes `403`, actions hidden, and every reason
`REASON_NOT_FOUND` if the toggle is switched on by hand.

**Write serialization.** Every pricing write (line add / update / remove, ARC
target detach, saved recalculation, clone, status change, adjustment CRUD,
order conversion) runs in
a transaction that locks the quote row (`SELECT … FOR UPDATE`) and bumps
`pricing_revision`. Adjustment writes accept `expectedRevision` and return
`409 STALE_REVISION` on mismatch.

**Response shapes (additive).** See the changeset. `discountTotal` keeps its
old meaning (rule discounts only) for existing consumers; use
`ruleDiscountTotal` / `manualDiscountTotal` for the split.

**Events.** `cpq.quote.pricing_changed` fires after a committed save whose
`snapshotHash` changed; `cpq.quote.status_changed` after every committed status
change (`cause: manual | auto`). Quotes saved before this release have no
stored hash: their first save records a baseline silently. New and ARC quotes
start with an empty-quote hash, so their first priced line is a signal.
`transitionStatus(quoteId, status, scope, actorUserId?)` gained an optional
actor argument.

**Conversion.** A quote whose stored waterfall contains an invalid manual
adjustment can no longer be converted (`422 ADJUSTMENT_INVALID` with
`lineId` / `code`).

### 2026-11-10 — Quote pricing integrity (price adjustments, Phase 1)

Spec: `.ai/specs/2026-11-10-cpq-quote-pricing-integrity.md`. No schema change.

**Recalculate needs `cpq.quotes.manage` (breaking for view-only callers).**
`POST /api/cpq/quotes/{quoteId}/recalculate` required only `cpq.quotes.view`,
so a read-only user or API key could persist re-priced quotes. It now requires
`cpq.quotes.manage`. A saved recalculation (`save: true`) on an `accepted`,
`rejected` or `cancelled` quote returns `409` — an accepted quote's prices are
the basis for order conversion. Dry runs (`save: false`) on terminal quotes
still work for managers.

**Amend mirror lines are frozen (behaviour change).** Engine-priced mirror
lines on Amend quotes were re-priced at today's catalog price on every
recalculation, and activation wrote that price back to the subscription item.
They now carry `_arcPriceFrozen: true` in the line `configuration` and keep the
source item's stored charges until a pricing input of the line changes
(configuration — ARC markers and key order ignored — quantity, `termMonths`,
`startDate`, `endDate`, `usageEstimates`); then the marker is dropped and the
line is re-priced as before. Renew and Cancel quotes are unchanged. Amend
quotes created before this release keep the old behaviour. The marker never
reaches subscription items (stripped at activation) and mirror lines ignore any
stale `_arc*` keys on an item's configuration.

**Mutation guards on quote writes.** The status, items, recalculate and
order-conversion routes now call `runRouteMutationGuards`
(`@open-mercato/shared/lib/crud/route-mutation-guard`) with resource kinds
`cpq.quote` (actions `transition_status`, `recalculate`, `convert_to_order`)
and `cpq.quote_line` (create / update / delete). A guard can block the write or
modify the line payload; after-success hooks run once the write commits.
These routes now export `openApi`.

### 2026-11-03 — Open Mercato 0.9.0 peers; `isQuotingError` / `isOrderError`

**Peer ranges (breaking for consumers).** `@open-mercato/*` `^0.9.0`,
MikroORM `^7.1.14`, `@tanstack/react-table` `^9.0.0` (list pages import
`LegacyColumnDef` from `@tanstack/react-table/legacy`, absent in v8). See
`.changeset/open-mercato-090-peers.md`.

**Do not use `instanceof QuotingError` / `instanceof OrderError` across the
DI boundary.** Next bundles this package once per server layer (page SSR vs
route handler) while the DI container is shared through `globalThis`, so a
route can catch an error built from the other copy of the class and
`instanceof` is `false` — a typed 404/409 becomes a 500. This was already
true before this release; it was just undetected. Both classes now carry a
`Symbol.for` brand, and two guards are exported next to them:

```ts
import { isQuotingError } from '@dainamite/cpq/modules/cpq/services/cpqQuotingService'
import { isOrderError } from '@dainamite/cpq/modules/cpq/services/cpqOrderService'

} catch (err) {
  if (isQuotingError(err)) return NextResponse.json({ error: err.message }, { status: err.status })
```

Consumer code that copied CPQ's old route catch blocks should switch to the
guards. `instanceof` remains fine inside the service layer itself, where the
thrower and the catcher are the same module copy.

### 2026-06-02 — XD-297 Charge model / pricing method split

Splits the conflated `cpq_product_charges.pricing_method` into two orthogonal
axes. **Additive + backfilled; back-compat preserved at runtime.**

**New column** (additive, migration `Migration20260602000000_cpq_charge_model_split`):
- `cpq_product_charges.charge_model` (nullable text) — `flat | per_unit | volume | tiered`.

**Repurposed column** (values migrated):
- `cpq_product_charges.pricing_method` now holds the **pricing source**
  `fixed | table`. The migration backfills existing rows:
  `flat → (flat, fixed)`, `per_unit → (per_unit, table)`,
  `tiered → (tiered, table)`.

**API shape** (`/api/cpq/product-charges`, offering GET): charges now carry a
`chargeModel` field alongside `pricingMethod`. POST/PUT accept **either** the
new split (`chargeModel` + `pricingMethod ∈ {fixed, table}`) **or** a legacy
combined `pricingMethod` (`flat | per_unit | tiered`) and persist the canonical
split shape.

**New capabilities**: `volume` charge model (whole quantity billed at the rate
of the tier containing the total) and `per_unit + fixed` (quantity × a fixed
unit price). Valid combinations: `fixed` → `flat | per_unit`; `table` → all four.

**Backwards compatibility**: `normalizeChargePricing()` (exported from
`data/charge-pricing`) resolves the `{model, source}` from either shape, so rows that
predate the migration — and any client still sending the legacy `pricingMethod`
— price and render correctly without a migration. `ResolvedCharge.pricingMethod`
now carries the charge **model** (adds `'volume'`) for display.

### 2026-05-04 — XD-250 ARC (Amend / Renew / Cancel)

Additive only. Every existing CPQ contract is preserved.

**New entities** (require migration):
- `cpq_quote_target_subscriptions` — junction quote ↔ subscription target
- `cpq_subscription_change_logs` — append-only audit per ARC operation

**New columns on existing entities** (additive, default-safe):
- `cpq_quote_configurations`: `quote_type` (default `'new'`), `arc_reason_*`,
  `arc_etf_*`, `arc_merge_new_term_*`, `arc_merge_new_sub_*`
- `cpq_quote_line_configurations`: `target_subscription_id`,
  `source_subscription_item_id`
- `cpq_inventory_subscriptions`: `current_term_start`,
  `merged_into_subscription_id`, `last_change_log_id`,
  `version` (MikroORM optimistic lock)

**Status enum extensions**:
- `INVENTORY_SUBSCRIPTION_STATUSES` adds `'superseded'` (terminal,
  reachable only via merge-renewal — sources transition there).
- Subscription items mirror parent via the same `'superseded'` status.

**New events** in `cpq.events.ts` (NEW file — first events for the module):
- `cpq.subscription.amended`
- `cpq.subscription.renewed`
- `cpq.subscription.merged`
- `cpq.subscription.cancelled`
- `cpq.subscription.superseded`

All five include a `proration` payload + ChangeLog id, persistent +
`clientBroadcast: true`.

**New API endpoints** (all under `src/modules/cpq/api/`):
- `POST /api/cpq/quotes/from-subscription`
- `GET / POST /api/cpq/quotes/[quoteId]/target-subscriptions`
- `PATCH / DELETE /api/cpq/quotes/[quoteId]/target-subscriptions/[targetId]`
- `POST /api/cpq/quotes/[quoteId]/cancel-meta`
- `POST /api/cpq/quotes/[quoteId]/merge-meta`
- `PATCH /api/cpq/quotes/[quoteId]` — extended to accept `quoteType`
  (one-way `new → amend|renew|cancel`)
- `GET /api/cpq/inventory/subscriptions/[subscriptionId]/change-log`
- `GET /api/cpq/inventory/subscriptions/expiring`

**New ACL features** (in `acl.ts`, granted to admin + employee in `setup.ts`):
- `cpq.arc.amend.manage`
- `cpq.arc.renew.manage`
- `cpq.arc.cancel.manage`
- `cpq.arc.changelog.view`
- `cpq.inventory.expiring.view` (retired since: the expiring filter and
  `GET /api/cpq/inventory/subscriptions/expiring` use `cpq.inventory.view`)

**Service surface additions** (no new top-level services — methods on existing):
- `cpqInventoryService.applyAmendment / applyRenewal / applyMergeRenewal /
  applyCancel` — idempotent on `(sourceOrderId, subscriptionId)`.
- `cpqInventoryService.findExpiringSubscriptions / listChangeLog`.
- `cpqQuotingService.createQuoteFromSubscription / setQuoteType /
  attachTargetSubscription / detachTargetSubscription /
  updateTargetSubscription / setCancelMeta / setMergeMeta /
  validateArcQuote`.
- `cpqOrderService.activateOrder` — extended to branch on `quoteType` and
  invoke the right `apply*` per attached target. Events emit AFTER commit.

**Backwards compatibility**: existing `quote_type='new'` quotes flow through
the unchanged path. `autoRenew` column on subscriptions is preserved but no
longer consulted (no scheduler).

## Open decisions (per SPEC-001 §Open Questions)

- Q3 — Monorepo tooling: yarn workspaces alone vs Nx/Turborepo. Default to
  workspaces; revisit at >15 packages.
- Q5 — Licensing model (per-package vs per-tenant). **Deferred.**
- Q6 — Customer repo commit access (us only vs customer too). **Deferred.**
