# Lessons: MikroORM / Zod

Format and rules: [README.md](README.md). Newest first.

- **A loop of nested `em.transactional` calls on one long-lived EntityManager costs O(n²): each fork copies the parent's identity map, `flush` diffs every managed entity, and the fork's entities merge back into the parent.** (2026-12-08, perf/billing-100k, `scripts/perf/billing/`)
  Measured on the billing Bill Run (`runBillRun`, all due accounts loaded up front, one SAVEPOINT per account): 240 ms per account at 1,902 accounts and falling to 41 accounts a minute at 36,560, with SQL under 3% of the time (44% of CPU in `UnitOfWork.computeChangeSets`). Loading ids only, loading each row just before its work and calling `em.clear()` after it made the cost flat (19 ms per account) with identical results; the shipped engine also commits per chunk and reads each chunk's rows with one query per table, then `em.merge`s each account's rows after the clear (`executeRun` in `lib/billRunEngine.ts`, `lib/billRunPreload.ts`). The payment import (`withAccountLock` per account) had the same shape; `processPaymentImport` now settles each account on a fresh fork with plain data. For any per-row loop over thousands of rows, keep the outer EM small: no `em.find` of the whole set, clear between rows or use a fresh `em.fork({ clear: true })`.

- **A subquery fits a plain `em.count` / `em.find` filter: `{ col: { $in: em.createQueryBuilder(E, 'alias').select('alias.id').where(scope).getNativeQuery().toRaw() } }`.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  MikroORM 7 renders it as `"col" in (select ...)`, also inside `$or`, so "rows whose parent is live" needs no id list in memory and no raw SQL (`liveSubscriptionIds` in `cpqCatalogRulesService`). Give the subquery its own alias. The fake catalog EM (`services/__tests__/_helpers/fakeCatalogEm.ts`) evaluates such a subquery to the selected values.

- **`type: 'date'` columns hydrate as `YYYY-MM-DD` strings, and `em.assign` rejects a `Date`.** (2026-11-16, #111, #116)
  Type such props as `string | null`; read with `dateColumnToIso`, write with `toDateColumn` (`cpq/lib/dateColumns.ts`). Unit tests with mocked EMs do not catch this; a live run does.
- **Zod `.partial()` keeps `.default()` wrappers.** (2026-11-16, #111)
  An update schema built as `createSchema.partial()` fills in defaults and silently overwrites stored values. Use `partialWithoutDefaults()` (`cpq/data/validators.ts`).
