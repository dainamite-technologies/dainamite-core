# @dainamite/billing

Lightweight recurring-billing engine for Open Mercato applications.

Collects items to charge (`one_time`, `recurring`, `usage`), runs a scheduled
**Bill Run** that calculates totals and produces **draft invoices** in
`@open-mercato/core/sales`, and waits for human approval before posting. It
does **not** replace your accounting system — it prepares billing data and
hands drafts to a human.

## Status

**Built — publishing soon.** Schema, ACL, tenant setup, the Bill Run engine,
usage rating, the full admin UI, and the `@dainamite/cpq-billing-connector`
companion are all in place. The package is not yet on npm; until it publishes
it is available inside the `dainamite-core` monorepo.

See [`specs/implementation/xd-249-billing-spec.md`](../../specs/implementation/xd-249-billing-spec.md)
for the full implementation plan.

## What's inside

- **Billing Items** — the charge backlog (`one_time`, `recurring`, `usage`),
  each scoped to a Billing Account with a bill start/end window.
- **Bill Runs** — a background worker (`@open-mercato/queue`) that, on a
  schedule or on demand, rates usage, sums the due items for the period, and
  writes **draft invoices into `@open-mercato/core/sales`**. Runs are
  idempotent and tenant-locked; stale runs are reaped by a worker. The daily
  scheduled run is opt-in per organization (billing settings page); run
  `yarn mercato billing schedule` once after upgrading to register the
  scheduler entries for existing tenants (new tenants and organizations get
  them automatically).
- **Draft invoice approval** — invoices land in `draft`; a human reviews and
  **posts** them (a guarded ACL action) before they leave draft.
- **Usage rating** — metered items are rated at run time from ingested usage.
- **Line period, status and price phases**: a recurring line can bill on its
  own period (yearly mobile on a monthly account), be paused / suspended / in
  grace for dated periods, and carry price phases (trials, promotions, ramps).
  See [`manuals/billing-line-period-status-phases.md`](../../manuals/billing-line-period-status-phases.md).
- **Admin UI** under `/backend/billing/*` — Accounts, Items, Bill Runs,
  Invoices (list + detail pages).
- **Commands** for every write (accounts / items / runs / invoices / usage),
  validated with Zod.
- **AI tools and agent** for the Open Mercato AI assistant (in-app chat and
  MCP): read tools over the billing API, dry / test Bill Runs and manual
  payments behind the approval card, and the
  `billing.operator_assistant` agent (writes need confirmation). See
  [`manuals/billing-ai-agent.md`](../../manuals/billing-ai-agent.md).

## Installation

`@dainamite/billing` is an Open Mercato module. Install it and register it in
your host app's `src/modules.ts`:

```bash
yarn mercato module add @dainamite/billing   # installs + registers (once published to npm)
# …or: yarn add @dainamite/billing  then add { id: 'billing', from: '@dainamite/billing' }
```

```bash
yarn generate
yarn mercato db migrate
```

### Required Open Mercato modules

`sales` (draft invoices are written there), `@open-mercato/queue` (Bill Run
worker), and `@open-mercato/events` (lifecycle events consumed by the
connector). Engines: **Node ≥ 24**. The AI tools and agent import
`@open-mercato/ai-assistant` (peer dependency, enable the `ai_assistant` module).

## CPQ integration

To bill subscriptions sold through CPQ, add
[`@dainamite/cpq-billing-connector`](../cpq-billing-connector) — it subscribes
to CPQ subscription lifecycle events and creates/updates Billing Accounts and
Items automatically. Register it **after** both `cpq` and `billing`.

## Distribution rules (per SPEC-001)

- **`peerDependencies`, never `dependencies`** for `@open-mercato/*` and
  sibling `@dainamite/*` — one shared instance in `node_modules`.
- **No ORM relations across packages** — cross-module references are FK
  strings; draft invoices are created through the sales service / events, not
  a direct relation.
- **Ships its own migrations** under `src/modules/billing/migrations/`.
- Ships `src/` (types) + `dist/` (runtime JS); no `.d.ts` emitted.
- **Ships its entity-id registry** in `generated/` (see below).

## Entity ids and `generated/`

A host app's `yarn generate` registers billing's entity ids (`billing:billing_account`,
…) from `generated/entities.ids.generated.ts`, which ships with the package. The
query index rejects unregistered ids, and `mercato entities install` treats them
as virtual custom entities, so **run `yarn generate` after every upgrade**.

`generated/` is derived. Never edit it by hand. The build regenerates it from
`src/modules/billing/data/entityIds.ts` (ids) and `data/entities.ts` (columns),
using `scripts/generate-entity-registry.mjs`. Commit the result; a unit test
fails when it drifts. Each id suffix must be the snake_case of its entity class
name (`billing:billing_run` → `BillingRun`), or the build fails.

## License

MIT.
