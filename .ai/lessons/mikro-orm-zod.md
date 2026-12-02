# Lessons: MikroORM / Zod

Format and rules: [README.md](README.md). Newest first.

- **A subquery fits a plain `em.count` / `em.find` filter: `{ col: { $in: em.createQueryBuilder(E, 'alias').select('alias.id').where(scope).getNativeQuery().toRaw() } }`.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  MikroORM 7 renders it as `"col" in (select ...)`, also inside `$or`, so "rows whose parent is live" needs no id list in memory and no raw SQL (`liveSubscriptionIds` in `cpqCatalogRulesService`). Give the subquery its own alias. The fake catalog EM (`services/__tests__/_helpers/fakeCatalogEm.ts`) evaluates such a subquery to the selected values.

- **`type: 'date'` columns hydrate as `YYYY-MM-DD` strings, and `em.assign` rejects a `Date`.** (2026-11-16, #111, #116)
  Type such props as `string | null`; read with `dateColumnToIso`, write with `toDateColumn` (`cpq/lib/dateColumns.ts`). Unit tests with mocked EMs do not catch this; a live run does.
- **Zod `.partial()` keeps `.default()` wrappers.** (2026-11-16, #111)
  An update schema built as `createSchema.partial()` fills in defaults and silently overwrites stored values. Use `partialWithoutDefaults()` (`cpq/data/validators.ts`).
