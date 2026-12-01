# Lessons: MikroORM / Zod

Format and rules: [README.md](README.md). Newest first.

- **`type: 'date'` columns hydrate as `YYYY-MM-DD` strings, and `em.assign` rejects a `Date`.** (2026-11-16, #111, #116)
  Type such props as `string | null`; read with `dateColumnToIso`, write with `toDateColumn` (`cpq/lib/dateColumns.ts`). Unit tests with mocked EMs do not catch this; a live run does.
- **Zod `.partial()` keeps `.default()` wrappers.** (2026-11-16, #111)
  An update schema built as `createSchema.partial()` fills in defaults and silently overwrites stored values. Use `partialWithoutDefaults()` (`cpq/data/validators.ts`).
