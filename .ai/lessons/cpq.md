# Lessons: CPQ (`@dainamite/cpq`)

Format and rules: [README.md](README.md). Newest first.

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
