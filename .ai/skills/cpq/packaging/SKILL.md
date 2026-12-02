---
name: cpq-packaging
description: Building, versioning and releasing `@dainamite/cpq` (and its siblings `@dainamite/billing`, `@dainamite/cpq-billing-connector`) - package migrations written by hand with the snapshot update, `yarn build:packages` before `yarn generate`, changesets and the Version Packages PR, `packages/cpq/MIGRATION.md` entries, peer-dependency and lockfile hygiene, package isolation. Load when adding an entity or column to CPQ, changing a public contract (API, event payload, AI tool), touching `packages/cpq/package.json`, or preparing a release.
---

# CPQ - Package build, migrations and release

The extraction is done: CPQ lives in `packages/cpq/` as the workspace
package `@dainamite/cpq`, registered in `src/modules.ts` as
`{ id: 'cpq', from: '@dainamite/cpq' }`, and is published to npm by the
release workflow. The old phase plan is history in
[`packages/cpq/MIGRATION.md`](../../../../packages/cpq/MIGRATION.md) ("Phased migration").
`packages/cpq/PUBLISH-CHECKLIST.md` describes the first-publish setup and is
also history.

Authoritative documents:

1. [`.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md`](../../../specs/SPEC-001-2026-04-23-module-distribution-architecture.md): L1 / L2 / L3 architecture
2. [`../../dainamite-layering/SKILL.md`](../../dainamite-layering/SKILL.md): where new code lives
3. [`packages/cpq/MIGRATION.md`](../../../../packages/cpq/MIGRATION.md): "Schema / API changelog"
4. [`.ai/lessons/packaging.md`](../../../lessons/packaging.md)

## Local build loop

- The app and the generator use the built `dist` of every `@dainamite/*`
  package, not `src`. After a change run **`yarn build:packages`** (builds
  cpq, billing, then the connector), then **`yarn generate`** when an
  auto-discovered file changed (routes, `ai-tools.ts`, `events.ts`, `acl.ts`,
  widgets, interceptors). Rebuild all packages together: one stale `dist`
  can break the page build of another.
- While coding: `yarn cpq:watch` (or `billing:watch`,
  `cpq-billing-connector:watch`).
- Package-only typecheck: `yarn workspace @dainamite/cpq typecheck`; the
  root `yarn typecheck` and `yarn test` cover the packages too.

## Migrations (entities and columns)

`yarn mercato db generate` **writes no migration for `@dainamite/*`
modules** (it only reports `@app` modules). For any entity change:

1. Change `data/entities.ts`.
2. Hand-write `packages/cpq/src/modules/cpq/migrations/Migration<YYYYMMDDHHMMSS>_cpq_<slug>.ts`
   in the generator's style: `class ... extends Migration`, `override name`,
   `up()` / `down()` with `this.addSql(...)`, idempotent SQL
   (`add column if not exists`), and a short doc comment with the issue
   number. Copy the shape of the latest file in that folder.
3. Update `migrations/.snapshot-open-mercato.json` to match the new schema
   in the same PR (partial indexes in their `expression` form).
4. Add a migration test when the SQL is non-trivial
   (see `data/__tests__/*-migration.test.ts`).
5. Ask the user before running `yarn mercato db migrate`.

## Changesets and versions

- **Every PR that changes `packages/*/src` adds a changeset** (`yarn changeset`,
  or a file in `.changeset/` with front matter such as
  `'@dainamite/cpq': patch` and one paragraph for the changelog). CI fails
  without one.
- Bump type: patch for fixes, minor for additive API / event / tool
  changes, **major for breaking changes** (removed or renamed field, changed
  response shape, removed route or event).
- **Stricter validation of existing input ships as minor** (decided
  2026-12-01 by Kamil): a rule that starts refusing input which used to pass
  (e.g. a catalog rule, an enum on a status field) is a minor bump plus a
  `MIGRATION.md` entry under "Behaviour changes (consumers must act)". A
  major would force every sibling package's peer range to move, and the
  packages have no consumers outside this repo yet. Revisit this rule when
  an external customer repo depends on `@dainamite/*`.
- On merge to `main` the release workflow (`.github/workflows/release.yml`)
  builds all packages and runs changesets: it opens or updates the
  "Version Packages" PR (`yarn version-packages` = `changeset version` +
  lockfile refresh); merging that PR publishes to npm. `CHANGELOG.md` is
  generated; never edit versions or changelogs by hand.
- `.changeset/config.json` uses `onlyUpdatePeerDependentsWhenOutOfRange`, so
  a sibling minor does not force a major on its dependents.

## `packages/cpq/MIGRATION.md`

Add an entry under "Schema / API changelog" (newest first) for every
schema change, public API or event payload change, new AI tool or agent,
or behaviour change an installer must know about:

```
### YYYY-MM-DD - <title> (#PR)

**Migration.** <migration class name, or None>
**API (additive | breaking).** <routes, payload fields, events, tools>
**Behaviour changes.** <what operators or integrators will notice>
**Upgrade.** <commands to run, e.g. yarn mercato db migrate, a seed CLI, auth sync-role-acls>
```

## Package hygiene

- **`peerDependencies` only** for `@open-mercato/*`, `@mikro-orm/*`, React,
  Next and sibling `@dainamite/*`. A duplicate copy in `node_modules`
  corrupts state silently.
- Any `package.json` dependency change needs a `yarn.lock` refresh
  (`yarn install`): PR CI does not run `--immutable`, the release workflow
  does, so a stale lockfile fails only after merge.
- No imports from `src/modules/*` or from billing; cross-package data is FK
  strings plus events. `__tests__/package-isolation.test.ts` enforces it.
- Customer and demo code never goes into `packages/cpq/`; it lives in
  `src/modules/demo_*` or an app module and uses the seed API, REST and events.

## Release checklist

- [ ] Entity change: hand-written migration + snapshot updated
- [ ] `yarn build:packages && yarn generate` run; `yarn typecheck` and `yarn test` green
- [ ] Changeset added with the right bump for every touched package
- [ ] `packages/cpq/MIGRATION.md` entry for schema, contract or behaviour changes
- [ ] Connector updated in the same PR when an event payload changed
- [ ] No new runtime `dependencies` that belong in `peerDependencies`; lockfile refreshed
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
