# Lessons: Packaging and release

Format and rules: [README.md](README.md). Newest first.

- **A package data migration can be proven on a throwaway Postgres with the real runner, run as often as needed.** (2026-12-02, fix/cpq-orphaned-rows-cleanup)
  `DATABASE_URL=postgres://...@127.0.0.1:<port>/<db> yarn mercato db migrate` (after `yarn build:packages` and `yarn generate`; the CLI's dotenv does not override a set variable) builds every module's tables; insert fixtures, then delete the migration's row from `mikro_orm_migrations_<module>` (one ledger table per module) and migrate again to re-run just it, e.g. twice to prove idempotency. MikroORM's base `Migration.down()` throws "This migration cannot be reverted", so an irreversible data migration overrides `down()` with an explicit, commented no-op.
- **`yarn mercato db generate` writes no migration for `@dainamite/*` package modules here, even after the package is built.** (2026-11-23, #133)
  It reports only `@app` modules. Write the package migration by hand in the generator's style and update the module's `migrations/.snapshot-open-mercato.json` in the same PR.
- **In 0.x a minor bump of a peer leaves caret ranges, so changesets bumps every dependent major.** (2026-11-16, #106)
  Fixed with 1.0 releases plus `onlyUpdatePeerDependentsWhenOutOfRange` in `.changeset/config.json`.
- **Any `package.json` dependency-meta change needs a `yarn.lock` refresh.** (2026-11-16, #112)
  PR CI does not run `yarn install --immutable`, the release workflow does, so a stale lockfile only fails after merge (YN0028).
- **The generator reads the built `dist` of `@dainamite/*` packages.** (2026-11-16, #110)
  Build the package before `yarn generate` locally, or new `ai-tools.ts` / interceptors are missing from the registry.
