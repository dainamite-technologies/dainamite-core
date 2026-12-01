---
name: implement-spec
description: Implement a spec (or selected phases of it) in the current working tree with coordinated subagents, without the PR automation. Use when the user says "implement spec", "implement the spec", "implement phases c-e", "build from spec", "code the spec", "zaimplementuj spec", or points at a file in .ai/specs/ or specs/implementation/xd-*.md and wants the code, not a PR. Runs impact-analysis first, enforces the code-review checklist per phase, adds unit and integration tests, updates the spec with progress, and finishes with pre-pr-verify. To also open and drive a PR use auto-create-pr-loop.
---

# Implement Spec Skill

Implements a specification (or selected phases) end-to-end using a team of coordinated subagents. Every code change MUST pass the code-review checklist before the phase is considered done.

## Pre-Flight

1. **Identify the spec**: Locate the target spec file: `.ai/specs/` (dated feature specs and `SPEC-NNN` architectural specs) or `specs/implementation/xd-<JIRA>-<slug>.md` (Jira-linked feature specs). See the `spec-writing` skill for which is which.
2. **Load context**: Read spec fully. Match affected tasks to the **Task → Context Map** in `AGENTS.md` and `CLAUDE.md` and read all listed files (guides and skills).
3. **Impact analysis**: run the `impact-analysis` skill for the phases in scope before writing code, and fold its findings into the phase plans.
4. **Load code-review checklist**: Read `.ai/skills/code-review/references/review-checklist.md`: this is the acceptance gate for every phase.
5. **Load lessons**: Read `.ai/lessons/` for known pitfalls.
6. **Scope phases**: If the user specifies phases (e.g. "phases c-e"), filter to only those. Otherwise implement all phases sequentially.

## Implementation Workflow

For **each phase** in the spec, execute these steps:

### Step 1 — Plan the Phase

Read the phase from the spec. For each step within the phase:
- Identify files to create or modify (`packages/<pkg>/src/modules/<module>/` for `@dainamite/*` package code, `src/modules/<module>/` for app / demo modules)
- Identify which guides and skills apply (use the Task → Context Map in `AGENTS.md`)
- List required exports, conventions, and patterns from the relevant guides
- Note any cross-module impacts (events, extensions, widgets, enrichers)

Present a brief plan to the user before coding.

### Step 2 — Implement

Use subagents liberally to parallelize independent work:
- **One subagent per independent file/component** when files don't depend on each other
- **Sequential execution** when there are dependencies (e.g., entity before API route before backend page)

For every piece of code, enforce these code-review rules inline:

| Area | Rule |
|------|------|
| Types | No `any` — use zod + `z.infer` |
| API routes | Export `openApi` and `metadata` with auth guards |
| Entities | Standard columns, snake_case, UUID PKs, `organization_id` + `tenant_id` |
| Security | `findWithDecryption`, tenant scoping, zod validation |
| UI | `CrudForm`/`DataTable`, `apiCall`, `flash()`, `LoadingMessage`/`ErrorMessage` |
| Events | `createModuleEvents()` with `as const`, subscribers export `metadata` |
| i18n | `useT()` client, `resolveTranslations()` server, no hardcoded strings |
| Imports | Package-level `@open-mercato/<pkg>/...` for framework imports |
| Mutations | `useGuardedMutation` when not using CrudForm |
| Keyboard | `Cmd/Ctrl+Enter` submit, `Escape` cancel on dialogs |
| Naming | Modules plural snake_case, events `module.entity.past_tense`, features `module.action` |

### Step 3 — Unit Tests

For every new feature/function implemented in the phase:
- Create unit tests colocated with the source (e.g., `*.test.ts` or `__tests__/`)
- Test happy path + key edge cases
- Test error paths for validation and authorization
- Mock external dependencies (DI services, data engine)
- Verify tests pass: `yarn test`

### Step 4 — Integration Tests

If the spec defines integration test scenarios (or the phase adds API endpoints / UI flows):
- Follow the `integration-tests` skill workflow (`.ai/skills/integration-tests/SKILL.md`)
- Place tests in `src/modules/<module>/__integration__/TC-{CATEGORY}-{XXX}.spec.ts`
- Tests MUST be self-contained: create fixtures in setup, clean up in teardown
- Tests MUST NOT rely on seeded/demo data
- Run and verify: `npx playwright test --config .ai/qa/tests/playwright.config.ts <path> --retries=0`

If the spec does not explicitly list integration scenarios but the phase adds significant API or UI behavior, propose test scenarios to the user before writing them.

### Step 5 — Documentation

For each new feature:
- Add/update locale files for new i18n keys
- If new entities with user-facing text: create `translations.ts`
- If new convention files: run `yarn generate`
- Update relevant guides or `AGENTS.md` if the feature introduces new patterns developers should follow

### Step 6 — Self-Review (Code-Review Gate)

Before marking a phase complete, run a self-review against the checklist (`.ai/skills/code-review/references/review-checklist.md`):

1. **Architecture & Module Independence** (section 1)
2. **Security** (section 2)
3. **Data Integrity & ORM** (section 3)
4. **API Routes** (section 4) — if applicable
5. **Events & Commands** (section 5) — if applicable
6. **UI & Backend Pages** (section 6) — if applicable
7. **Naming Conventions** (section 7)
8. **Anti-Patterns** (section 8)

Fix any violations before proceeding to the next phase.

### Step 7 — Update Spec with Progress

After completing each phase, update the spec file:
- Add an `## Implementation Status` section at the bottom (or update it if it exists)
- Use this format:

```markdown
## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| Phase A — Foundation | Done | 2026-02-20 | All steps implemented, tests passing |
| Phase B — Menu Injection | Done | 2026-02-21 | 3/3 steps complete |
| Phase C — Events Bridge | In Progress | 2026-02-22 | Step 1-2 done, step 3 pending |
| Phase D — Enrichers | Not Started | — | — |
```

- For the current phase, mark individual steps:

```markdown
### Phase C — Detailed Progress
- [x] Step 1: Create event definitions
- [x] Step 2: Implement SSE bridge
- [ ] Step 3: Add client-side hooks
```

### Step 8 — Verification

After all targeted phases are complete:

1. **Package build + generate**: `yarn build:packages && yarn generate`: must complete without errors
2. **Type check**: `yarn typecheck` (or `yarn workspace @dainamite/<pkg> typecheck` per touched package if the root run runs out of memory): must pass
3. **Unit test check**: `yarn test`: must pass
4. **Integration test check**: run the new integration specs, then `yarn test:integration:ephemeral` for phases with API or UI flows: must pass
5. **Migration check**, if any entities changed: app modules (`src/modules/*`) via `yarn db:generate` (verify the generated migration is scoped correctly); `@dainamite/*` package modules via a hand-written migration plus `.snapshot-open-mercato.json` update (the generator does not cover them, see `.ai/lessons/`)
6. **Final gate**: run the `pre-pr-verify` skill before handing the work over for a PR

Report results to the user. If any check fails, fix and re-verify.

## Subagent Strategy

| Task | Agent Type | When |
|------|-----------|------|
| Research existing patterns | Explore | Before implementing unfamiliar patterns |
| Implement independent files | general-purpose | When files have no dependencies on each other |
| Run tests | Bash | After each phase |
| Self-review | general-purpose | After each phase, against checklist |
| Integration tests | general-purpose | After phases with API/UI changes |

**Concurrency rule**: Launch parallel subagents only for truly independent work. Sequential for dependent files.

## Rules

- MUST read the full spec before starting implementation
- MUST read all guides and skills listed in the Task → Context Map before coding
- MUST pass every applicable code-review checklist item before marking a phase done
- MUST update the spec with implementation progress after each phase
- MUST run `pre-pr-verify` after the final phase to verify nothing breaks
- MUST create unit tests for all new behavioral code
- MUST create or propose integration tests for phases with API endpoints or UI flows
- MUST NOT skip the self-review step — it is the quality gate
- MUST NOT introduce `any` types, hardcoded strings, raw `fetch`, or other anti-patterns
- MUST keep subagents focused — one task per subagent, clear boundaries
- MUST report blockers to the user immediately rather than working around them silently
- MUST run `yarn generate` after creating or modifying module convention files
- MUST create a migration after creating or modifying entities: `yarn db:generate` for `src/modules/*` app modules, hand-written + snapshot update for `packages/*` modules (and confirm with the user before applying)
