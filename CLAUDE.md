@AGENTS.md

## Project: dainamite-core

This is the **first L3 customer demo** in the Dainamite product line — a
standalone Open Mercato application that consumes `@open-mercato/*` from
`node_modules/` and hosts the Dainamite product packages in `packages/`:
`@dainamite/cpq`, `@dainamite/billing` and `@dainamite/cpq-billing-connector`
(yarn workspaces, registered from `@dainamite/*` in `src/modules.ts`), plus the
demo tenant modules in `src/modules/demo_*`.

## Open Mercato framework expertise — table stakes

Anyone (or any agent) working in this repo is expected to operate as an
**Open Mercato specialist**. That is not optional — patterns guessed from
generic Next.js / TypeScript / MikroORM knowledge will produce code that
violates documented framework invariants. Open Mercato has a specific
extensibility contract; learn it before changing things.

What "specialist" means concretely:

- You know **what each package does** and which one to read first.
- You know the **auto-discovery conventions** (`backend/page.tsx`,
  `api/<method>/<path>.ts` or CPQ-style `api/<resource>/route.ts`,
  `subscribers/*.ts`, `workers/*.ts`, `widgets/injection/`,
  `data/entities.ts`, `data/validators.ts`, `data/extensions.ts`,
  `data/enrichers.ts`, `events.ts`, `acl.ts`, `setup.ts`, `ce.ts`,
  `translations.ts`, `notifications.ts`, `search.ts`).
- You know the **non-negotiable architectural rules**: tenant-scoped
  entities (`organization_id` + `tenant_id` indexed; standard columns),
  no ORM relations across modules, command pattern for writes,
  `withAtomicFlush` for mutate-then-query sequences on the same EM,
  `openApi` export on every route, `lucide-react` icons only.
- You know the **extension primitives** (UMES — Response Enrichers,
  Widget Injection, API Interceptors, Mutation Guards, Component
  Replacement, Event Subscribers, Triad Pattern) and prefer them
  over module-to-module imports.
- You know **where to look when in doubt**: the framework's own docs
  ship inside `node_modules/@open-mercato/*/AGENTS.md`. Read them rather
  than guessing.

### Framework reference map (load these BEFORE writing code)

Each `@open-mercato/*` package ships authoritative agent docs. When work
touches a package, open its file first:

| Package / area | File |
|---|---|
| Master extensibility contract — modules, DI, events, custom fields, ACL, setup, response enrichers, API interceptors, widget injection, component replacement, RBAC wildcard matcher, `withAtomicFlush`, command pattern | `node_modules/@open-mercato/core/AGENTS.md` |
| Sales (quote → order → invoice flow, `salesCalculationService`, returns, channels) — **CPQ piggybacks on sales for headers** | `node_modules/@open-mercato/core/src/modules/sales/AGENTS.md` |
| Customers / catalog / currencies / integrations / data_sync / workflows / customer_accounts / auth (RBAC) / directory | `node_modules/@open-mercato/core/src/modules/<module>/AGENTS.md` |
| Event bus — `createModuleEvents`, subscribers, persistent vs ephemeral, SSE bridge | `node_modules/@open-mercato/events/AGENTS.md` |
| Shared utilities — `withAtomicFlush`, response enrichers, query engine extensibility, feature-match helpers (wildcard-aware) | `node_modules/@open-mercato/shared/AGENTS.md` |
| `CrudForm`, `DataTable`, primitives, sidebar icons, portal extension, FormHeader/FormFooter | `node_modules/@open-mercato/ui/AGENTS.md` |
| CLI — generator system, auto-discovery file patterns, module-scoped migrations | `node_modules/@open-mercato/cli/AGENTS.md` |
| Worker contract — `metadata = { queue, id?, concurrency? }`, idempotency, local/async strategies | `node_modules/@open-mercato/queue/AGENTS.md` |
| Cache, search, content, onboarding, ai-assistant | `node_modules/@open-mercato/<package>/AGENTS.md` |
| Scheduler (no AGENTS.md) — read `node_modules/@open-mercato/scheduler/src/index.ts` for the `CommandHandler` / `registerCommand` API |  |

Where the framework's docs and our project conventions diverge, our
conventions win for repo-local code (e.g. CPQ uses Next.js-style
`api/<resource>/route.ts`; new modules follow framework's
`api/<method>/<path>.ts`). The divergences are documented per-skill —
when you spot a conflict, surface it rather than picking sides silently.

## Lessons learned: read first, write as you go

[`.ai/lessons/`](.ai/lessons/README.md) holds verified, non-obvious lessons from
this repo (framework behaviour, pitfalls, root causes, environment traps), one
file per area: `framework.md`, `mikro-orm-zod.md`, `cpq.md`, `billing.md`,
`packaging.md`, `environment.md`.

- **Before coding**, read the files in `.ai/lessons/` that match the task.
- **When you learn something non-obvious and verified** that the code and
  docs do not already say (or the user corrects you), add or update a lesson
  in the same PR. Rules and format:
  [`.ai/skills/lessons/SKILL.md`](.ai/skills/lessons/SKILL.md).
- Fix or delete a lesson that turns out to be wrong.

## Spec-driven development

We work spec first. The spec is the contract; the code implements it; the spec
stays true after the code lands.

1. **Before code**: a **feature-scale product change** needs an **Approved**
   spec. That is a change that touches `packages/` or `src/` AND changes an
   entity, migration, `events.ts` or `acl.ts`, or more than 10 product files,
   or 2+ of the packages (cpq, billing, connector). None yet? Write it
   (`spec-writing` skill, or `jira-to-spec` from a ticket), present it, and wait
   for the user's approval. Smaller fixes and tooling / CI / docs changes need
   no spec (`spec: none - <reason>`). This is the one definition; the PR gate
   implements it (`needsSpec` in `.claude/hooks/pr-gate.mjs`). The broader
   "large change" rule for impact analysis is separate.
2. **During code**: decisions that differ from the spec are recorded in the
   spec's `## As-built notes`, not only in commits.
3. **Before the PR**: `spec-keeper` (step 0 of `pre-pr-verify`) syncs the spec:
   status block, Implementation Status, As-built notes, changed contracts. The
   PR gate refuses a feature-scale product change whose report does not name its
   spec, and any named spec that is not a spec file or not part of the diff.
4. **After merge**: the weekly CI job audits every spec against `main`.

Status block on every spec (all three conventions):
`**Status**: Draft | Approved | In progress | Implemented | Superseded by <link>` and
`**Last synced with code**: <date>, <branch or PR>`. Details:
`.ai/skills/spec-writing/SKILL.md` → "Spec lifecycle".

## Agents, skills and automation: what fires when

Agents and skills here are meant to fire on their own. Match the situation, do
not wait to be asked. Agents live in `.claude/agents/`, skills in `.ai/skills/`
(`.claude/skills` is a symlink to it; `yarn skills:link` recreates it).

| Situation | Use (automatically) |
|---|---|
| Task touches entities, migrations, validators, events, ACL, an API contract, AI tools or subscribers; spans 2+ of `packages/cpq`, `packages/billing`, `packages/cpq-billing-connector`, `src/`; >10 files; or a spec phase | `impact-analysis` skill (runs the `impact-analyzer` agent) BEFORE the first code edit |
| Work is done and the next step is a PR (or marking a draft ready) | `pre-pr-verify` skill: parallel `unit-tester`, `api-tester`, `ui-tester` (Claude in Chrome) and `pre-pr-reviewer` workers |
| Entity changed in `packages/*` | `package-migration-writer` agent |
| Question, investigation or plan about CPQ | `cpq-expert` agent |
| Question, investigation or plan about billing or the connector | `billing-expert` agent |
| Feature-scale product change (see Spec-driven development) and no Approved spec | `spec-writing` skill (or `jira-to-spec` for a ticket); stop for the user's approval before coding |
| Jira ticket (XD-NNN) handed over for new work | `jira-to-spec` agent |
| Change implements or touches a spec; "update the spec", "is the spec current" | `spec-keeper` agent (also step 0 of `pre-pr-verify`, and weekly in CI) |
| Code in `packages/cpq`, `packages/billing` or the connector grew or changed behaviour (new entity, service, route, event, ACL, AI tool, page, invariant; spec phase done) | `knowledge-keeper` agent: updates the CPQ / billing skills, context maps, lessons and spec status in the same PR (step 0 of `pre-pr-verify`, plus weekly in CI) |
| After a large merge, package move, or "are the docs up to date?" | `docs-drift-auditor` agent |
| Learned something non-obvious and verified (trap, root cause, user correction) | `lessons` skill: add it to the area file in `.ai/lessons/` |

Hooks in `.claude/settings.json` enforce the critical parts:

- `pr-gate.mjs` blocks `gh pr create` / `gh pr ready` until
  `.ai/.verification/<branch>/report.md` says `verdict: PASS` for the current
  HEAD, and, for a large change, `impact.md` exists. Draft PRs and docs-only
  changes pass.
- `guard-generated.mjs` blocks edits to `.mercato/`, `node_modules/`,
  `packages/*/dist/`, `packages/billing/generated/`.
- `post-edit-reminders.mjs` injects the rule for the file just edited (entity:
  migration; route: openApi + MCP tool; UI: names not ids; events/ACL: impact).

CI: `claude-review.yml` reviews every ready PR with the same rules;
`claude-knowledge-upkeep.yml` runs `knowledge-keeper` (last 7 days on main),
`spec-keeper` (audit of all specs) and `docs-drift-auditor` weekly and opens
one docs-only PR.

## Engineering bar — applies to ALL contributors

Every change in this repo is reviewed at a senior-engineer / architect bar.
The four non-negotiables (full version with rationale lives in
[`.ai/skills/cpq/SKILL.md`](.ai/skills/cpq/SKILL.md) → "Engineering bar"):

1. **Senior mindset** — read the existing service / spec / manual before
   writing. Identify hidden coupling. Push back on requests that break a
   documented invariant. No half-finished work.
2. **API-first** — every new feature starts with the REST contract
   (`openApi` export). UI is a consumer of the API. Breaking changes are
   versioned and changelogged. **Every new or changed route ships with its
   MCP / AI tool in the same PR** (typed `openApi`, API-backed tool in
   `<module>/ai-tools/`, agent allowlist, tests): see
   [`.ai/skills/mcp-tools/SKILL.md`](.ai/skills/mcp-tools/SKILL.md).
3. **Every entity has a detail page** — if it's listed in admin UI,
   `backend/<module>/<entity>/page.tsx` (list) AND
   `backend/<module>/<entity>/[id]/page.tsx` (detail) ship together.
   Detail uses `FormHeader` in `detail` mode, handles loading / 404 / error
   distinctly, exposes injection slots for cross-module add-ons.
4. **Unit tests are obligatory** — services, validators, state machines,
   and seeds get tests under `__tests__/`. Use `jest --config jest.config.cjs`
   (already wired via `yarn test`). For mock-EM patterns, error-throw forms
   per service, and CPQ-specific gotchas (`getBaseCurrencyCode` consuming a
   hidden `findOne`, `buildQuoteResult` recomputing aggregates), see
   [`.ai/skills/unit-tests/SKILL.md`](.ai/skills/unit-tests/SKILL.md).
   Integration / E2E flows go to Playwright per
   [`.ai/skills/integration-tests/SKILL.md`](.ai/skills/integration-tests/SKILL.md).

The full **Definition of Done** checklist (read it before opening a PR) is in
the package skill: [`.ai/skills/cpq/SKILL.md`](.ai/skills/cpq/SKILL.md) or
[`.ai/skills/billing/SKILL.md`](.ai/skills/billing/SKILL.md). It covers
OpenAPI, validators, atomic flush, ACL wiring, i18n, generators, manual
updates, migrations, changesets and the package's `MIGRATION.md`. Every DoD
ends with `pre-pr-verify`.

For the full distribution architecture (L1 = Open Mercato core, L2 =
`@dainamite/*` product modules, L3 = customer apps), read
[`.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md`](.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md).

## Dainamite packages (CPQ, billing, connector)

| Package | Source | Module id |
|---|---|---|
| `@dainamite/cpq` | [`packages/cpq/src/modules/cpq/`](packages/cpq/src/modules/cpq/) | `cpq` |
| `@dainamite/billing` | [`packages/billing/src/modules/billing/`](packages/billing/src/modules/billing/) | `billing` |
| `@dainamite/cpq-billing-connector` | [`packages/cpq-billing-connector/src/modules/cpq_billing_connector/`](packages/cpq-billing-connector/src/modules/cpq_billing_connector/) | `cpq_billing_connector` |

They are yarn workspaces, registered in [`src/modules.ts`](src/modules.ts) with
`from: '@dainamite/<pkg>'`, and published as npm packages. Every change in
`packages/` is code that ships to customer repos. Hard consequences:

- **No imports from `src/modules/*`.** A package must install in any customer
  repo. Use FK ids, events, Response Enrichers and Widget Injection.
- **No ORM relations across modules or packages** (`@ManyToOne` / `@OneToMany`
  to `catalog`, `sales`, `customers`, or between cpq and billing).
  Cross-module references are string columns resolved at runtime. CPQ and
  billing talk only through events and the connector package.
- **Customer or demo tweaks never go into `packages/`.** Put them in a module
  under `src/modules/` that depends on the package via events or REST.
- **Migrations ship with the package**, in
  `packages/<pkg>/src/modules/<module>/migrations/`. `yarn mercato db generate`
  writes none for `@dainamite/*` packages, so hand-write the migration and
  update the snapshot (`.ai/lessons/packaging.md`; agent
  `package-migration-writer`). App modules in `src/modules/` still use
  `db generate`.
- **Build before generate**: `yarn build:packages` before `yarn generate`,
  `yarn typecheck` or `yarn initialize` (the app imports each package's `dist`).
  `yarn dev` runs the package watchers.
- **Changeset per package change** (`yarn changeset`), and a `MIGRATION.md`
  entry when consumers must act. CI checks the changeset.
- Packages use Next.js-style `api/<resource>/route.ts` routes. Match that
  inside a package; new app modules use the framework's `api/<method>/<path>.ts`.

### CPQ → Task → Context Map

When the task touches CPQ, add the CPQ-specific files below to whatever the
generic Task → Context Map (in AGENTS.md) tells you to load.

| Task | Load |
|---|---|
| Anything CPQ-touching (start here) | `.ai/skills/cpq/SKILL.md` |
| Modify pricing rules / pricing tables | `.ai/skills/cpq/pricing/SKILL.md`, `manuals/xd-186-pricing-tables.md`, `manuals/xd-188-price-rules.md`, `manuals/xd-217-tiered-pricing-and-price-rules.md` |
| Modify quotes / quote wizards / configurator / internal (order-entry) quotes | `.ai/skills/cpq/quoting/SKILL.md`, `manuals/xd-188-quote-wizard-with-price-rules.md`, `specs/implementation/xd-201-quoting.md`, `.ai/specs/2026-12-15-walix-iteration-2-feedback.md` (C1) |
| Modify offerings / bundles / specifications | `.ai/skills/cpq/products/SKILL.md`, `manuals/xd-223-bundled-offerings.md`, `specs/implementation/xd-187-product-specification.md` |
| Modify customer inventory / subscriptions / status actions (incl. reason code labels `cpq.statusReasonCodes.<reasonCode>`) | `.ai/skills/cpq/inventory/SKILL.md`, `manuals/xd-215-customer-inventory.md`, `specs/implementation/xd-215-customer-inventory.md` |
| Quote → Order conversion / order activation / customer snapshot on core sales documents | `.ai/skills/cpq/orders/SKILL.md`, `manuals/cpq-quote-to-order-conversion.md`, `.ai/lessons/cpq.md` |
| ARC — Amend / Renew / Cancel a live subscription via quote (XD-273) | `.ai/skills/cpq/arc/SKILL.md`, `manuals/xd-250-arc-flow.md`, `specs/implementation/xd-250-arc-spec.md` |
| Calculate-price API contract | `manuals/xd-187-calculate-price-api.md` |
| Price adjustments, manual / target price, price phases on quote lines | `.ai/skills/cpq/price-adjustments/SKILL.md`, `manuals/cpq-price-adjustments.md` |
| CPQ AI tools / agent | `.ai/skills/mcp-tools/SKILL.md`, `manuals/cpq-ai-agent.md` |
| Release, publish, package migrations, changesets | `.ai/skills/cpq/packaging/SKILL.md`, `packages/cpq/MIGRATION.md`, `packages/cpq/PUBLISH-CHECKLIST.md` |
| Modify CPQ seed data, add a new demo tenant, or change tenant provisioning | `specs/implementation/xd-276-cpq-data-seed.md`, `packages/cpq/src/modules/cpq/lib/seeds/api.ts`, `src/modules/demo_tenants/`, the `demo_<x>` modules |
| Modify the Puffin public pricing calculator (storefront, admin proxy, lead capture, calculator-specific wizard step types) | `manuals/puffin-public-pricing-calculator.md`, `specs/implementation/xd-275-public-pricing-calculator.md`, `src/modules/demo_puffin/api/cloud-pricing-calculator/`, `src/modules/demo_puffin/lib/public-calculator/`, `src/modules/demo_puffin/frontend/demo_puffin/cloud-pricing-calculator/`, `src/modules/demo_puffin/workflows/steps/` |

### Billing → Task → Context Map

When the task touches `packages/billing` or `packages/cpq-billing-connector`,
add these to the generic map. Several billing specs carry stale status
headers: the code wins (see "Known gaps" in the billing skill).

| Task | Load |
|---|---|
| Anything touching `packages/billing/` or `packages/cpq-billing-connector/` (start here) | `.ai/skills/billing/SKILL.md`, `.ai/lessons/billing.md`, `.ai/lessons/packaging.md` |
| Bill runs, cycles, catch-up, proration, usage rating, test / dry runs, scheduled runs and billing scheduler entries | `.ai/skills/billing/bill-runs/SKILL.md`, `.ai/specs/2026-11-14-billing-cycle-semantics.md`, `specs/implementation/xd-249-billing-spec.md` (As-built notes) |
| Invoices, posting, numbering, VAT, PDF, email (delivery status column and filter, send-failed notification), credit / debit memos, billing settings | `.ai/skills/billing/documents/SKILL.md`, `.ai/specs/2026-11-14-billing-standalone-invoice-ledger.md` |
| Payments, CSV import (queued job and worker, retry of a failed import, 30-day purge of failed import files), allocation, account credit | `.ai/skills/billing/payments/SKILL.md`, `.ai/specs/2026-11-14-billing-payments.md`, `.ai/specs/2026-12-08-billing-performance-100k.md` (Phases 3b and 13) |
| Prepaid balance, top-ups, statements, credit limit | `.ai/skills/billing/prepaid/SKILL.md`, `.ai/specs/SPEC-002-2026-06-17-prepaid-billing.md` |
| Accounts list filters and columns (needs attention, funding state, shortfall, suspended lines), account list cache clears | `.ai/skills/billing/SKILL.md` (invariant 17, "Known gaps" cache bullet), `.ai/lessons/billing.md`, `.ai/specs/2026-12-15-walix-iteration-2-feedback.md` (B1) |
| Customer "Billing" tab (summary cards, Billing accounts / Invoices / Payments sub-tabs, `GET /api/billing/customers/{id}/summary`) | `.ai/skills/billing/SKILL.md` (invariant 19), `.ai/specs/2026-12-15-walix-iteration-3-feedback.md` (B4) |
| Billing items: dates, change price, credit reason, timing / proration, net / gross, own billing period, line status (pause / suspend / grace), price phases | `.ai/skills/billing/item-schedules/SKILL.md`, `manuals/billing-line-period-status-phases.md` |
| CPQ subscription events to billing, order billing setup (Billing tab), subscription "Billing account" card | `.ai/skills/billing/connector/SKILL.md`, `manuals/cpq-billing-end-to-end.md`, `.ai/skills/cpq/arc/SKILL.md` |
| Billing performance at scale (100k accounts): chunked Bill Run commits, queued payment import, bulk usage ingest, list indexes, perf kit | `.ai/specs/2026-12-08-billing-performance-100k.md`, `scripts/perf/billing/README.md`, `.ai/lessons/mikro-orm-zod.md` |
| Billing AI tools / agent | `.ai/skills/mcp-tools/SKILL.md`, `manuals/billing-ai-agent.md` |
| Billing backoffice screens: optional reads behind ACL features ("Access denied" toasts), list loaders (last request wins), money format, saved views keeping their filters (`BillingDataTable`) | `.ai/skills/billing/SKILL.md` (invariant 18), `.ai/lessons/billing.md` |
| Billing UI testing | `manuals/billing-ui-testing.md` |

### Cross-cutting: where does this code live?

Before adding a new module, package, or large feature, decide which layer
(L1 Open Mercato core / L2 `@dainamite/*` / L3 customer app) it belongs to.

| Question | Load |
|---|---|
| New module / package / feature — should it be reusable, customer-specific, or upstreamed? | `.ai/skills/dainamite-layering/SKILL.md`, `.ai/specs/SPEC-001-2026-04-23-module-distribution-architecture.md` |
| Promoting an `@app/<feature>` to a `@dainamite/*` package | `.ai/skills/dainamite-layering/SKILL.md` → "Promotion: L3 → L2" |
| Considering ejecting a core module | `.ai/skills/dainamite-layering/SKILL.md` → "Ejection", `.ai/skills/eject-and-customize/SKILL.md` |

### Three spec conventions in this repo

1. **Jira feature specs**: [`specs/implementation/xd-{JIRA}-{slug}.md`](specs/implementation/),
   the 16-section format (see `xd-201-quoting.md`). Use for new ticketed
   feature work (agent `jira-to-spec` drafts one from a ticket).
2. **Dated feature and change specs**: [`.ai/specs/{date}-{slug}.md`](.ai/specs/)
   (for example `2026-11-26-billing-price-phases-ramp-deals.md`). Use for
   follow-up changes, operator feedback rounds and phases inside a package.
3. **Architectural specs**: [`.ai/specs/SPEC-{NNN}-{date}-{slug}.md`](.ai/specs/)
   for cross-cutting or framework-level decisions such as SPEC-001.

Keep each spec's status header in sync with its implementation-status table.

## Manuals

[`manuals/`](manuals/) contains the canonical functional/operator-facing
documentation for CPQ and billing flows. When implementing or modifying a flow, read the
relevant manual — they encode product decisions that are **not** derivable
from the code.

## Dainamite distribution rules (carried from SPEC-001)

These apply to anything that will ship as `@dainamite/*`:

- **`peerDependencies`, never `dependencies`** for sibling `@dainamite/*` and
  `@open-mercato/*` — yarn must keep a single shared instance in
  `node_modules`.
- **Cross-package data is FK-string only** — never an ORM relation across
  package boundaries.
- **One domain = one package.** Don't split CPQ into pricing/quoting/wizard
  sub-packages. Industry/vertical add-ons (e.g. `cpq-address-inventory` if it
  ever exists) get their own package.
- **Each package ships its own migrations** — `yarn mercato db migrate` after
  upgrade is enough.
- **Customer-specific code never publishes** — it lives in a customer repo
  under `src/modules/@app/<feature>/` and is promoted to a Dainamite package
  only after appearing at 2+ customers.
