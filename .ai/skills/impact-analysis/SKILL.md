---
name: impact-analysis
description: Repo-wide impact analysis BEFORE implementing a large change. Load automatically, without being asked, when a task changes an entity, migration, event, ACL feature, validator, API contract, AI tool or subscriber; touches 2 or more of packages/cpq, packages/billing, packages/cpq-billing-connector, src/; is expected to change more than 10 files; or implements a spec phase. Also on "impact analysis", "what will this break", "blast radius", "analiza wpływu". Delegates to the impact-analyzer agent and writes .ai/.verification/<branch>/impact.md, which the PR gate requires for large changes.
---

# Impact analysis

Find everything a change can break, across the whole repo, before writing code.
The output feeds the plan, the tests and the PR description.

## When it is mandatory

Run it during planning (before the first code edit) when ANY of these holds:

| Trigger | Why |
|---|---|
| Change to `data/entities.ts`, `migrations/`, `data/validators.ts` | Schema and contract change: every reader and writer is affected |
| Change to `events.ts`, a payload of an emitted event, or `subscribers/` | Consumers live in other packages (CPQ to billing connector) |
| Change to `acl.ts` or `setup.ts` role grants | Every route, page and AI tool guarded by the feature |
| Change to a route request/response shape, `openApi`, `ai-tools` | UI, MCP tools, integration tests and external callers depend on it |
| 2 or more code areas: `packages/cpq`, `packages/billing`, `packages/cpq-billing-connector`, `src/` | Cross-package coupling |
| More than 10 files expected, or a spec phase | Size alone hides coupling |

Small, local changes (one component, one service method, copy, docs) skip it.
The PR gate (`.claude/hooks/pr-gate.mjs`) applies the same rule to the final diff
and refuses a PR without `impact.md` when the change turned out large.

## How

1. Delegate to the `impact-analyzer` agent with: the task brief, the spec or ticket
   path if any, and the files or symbols you expect to change. It works read-only
   and in parallel with your planning.
2. When it returns, read `impact.md` and fold it into the plan:
   every "must change" item becomes a plan step, every "must test" item becomes a
   test in `pre-pr-verify`.
3. If the analysis finds a documented invariant the task would break, stop and
   surface it to the user before coding.

## What the analysis covers (checklist for the agent)

For each changed symbol, entity, route, event or feature, search all of
`packages/*/src`, `src/`, `.ai/qa/tests`, `manuals/`, `.ai/skills/`:

1. Direct code consumers: imports, DI resolutions (`container.resolve('<name>')`),
   string references (entity ids `module:entity`, event ids, feature ids).
2. Data: tables and columns read or written, raw SQL / Kysely queries, query index,
   seeds (`src/modules/demo_*`, `lib/seeds`), migrations and snapshots, existing rows
   that need backfill.
3. Events: emitters, subscribers in every package (connector!), workers, scheduler jobs.
4. API: routes, `openApi` docs, MCP / AI tools (`ai-tools/`, agent allowlists),
   response enrichers, interceptors, other modules calling the route.
5. UI: backend pages, widgets, injection slots, forms, tables, the Puffin storefront.
6. Access: ACL features, role grants in `setup.ts`, `requireFeatures` on routes and pages.
7. Tests: unit tests and integration specs (`TC-*`) that cover the area and will need
   changes, plus gaps that need new tests.
8. Docs: manuals, skills, specs, `MIGRATION.md`, `CHANGELOG`/changesets that describe
   the old behaviour.
9. Distribution: does the change alter a published `@dainamite/*` contract? Needs a
   changeset, a `MIGRATION.md` entry, and a semver bump decision.

## Output: `.ai/.verification/<branch-slug>/impact.md`

`<branch-slug>` is the branch name with `/` replaced by `-`. The folder is gitignored.

```markdown
# Impact analysis: <task>
base: <sha of origin/main used>
scope: <one line>

## Must change
- path:line - why

## Must test
- unit: ...
- api: METHOD /api/... - scenario
- ui: /backend/... - scenario

## Risks
- High/Medium: concrete failure scenario

## Contract changes
- event / route / entity / feature: old -> new, consumers

## Docs to update
- ...
```

Keep it factual: every item has a path and a reason. "None found" is a valid answer
for a section, but only after searching.
