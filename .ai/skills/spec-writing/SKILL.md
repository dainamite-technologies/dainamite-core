---
name: spec-writing
description: Write or review a specification in dainamite-core and pick the right spec convention. Use when the user says "write a spec", "draft a spec", "spec this feature", "napisz spec", "review this spec", "architectural review", or before a large feature, a new module or entity, or a cross-package change that has no spec yet. Covers the three conventions (Jira-linked specs/implementation/xd-<JIRA>-<slug>.md, architectural .ai/specs/SPEC-NNN-<date>-<slug>.md, dated feature specs .ai/specs/<date>-<slug>.md), the skeleton-first workflow with open questions, and the architectural review format. Implementing a finished spec is implement-spec or auto-create-pr-loop.
---

# Spec Writing & Review

Design and review specifications against Open Mercato architecture, the
Dainamite layering rules and this repo's quality bar.

## 1. Pick the convention first

This repo has three spec conventions. Choose before writing anything.

| Convention | Path | Use when | Format | Examples |
|---|---|---|---|---|
| **Jira-linked feature spec** | `specs/implementation/xd-<JIRA>-<slug>.md` | The work has a Jira ticket (XD-nnn) and describes a feature as built: data model, services, API, UI, ACL. Kept up to date as the implementation's reference. | Long-form sections: Summary, Motivation, Data Model, Status Lifecycle, Service Layer, API Design, UI Integration, Requirements Traceability, Error Responses, ACL / Feature Flags, Extensibility Points, File Changes Summary, Migration Strategy, Design Decisions, Known Gaps, Planned Enhancements | `xd-215-customer-inventory.md`, `xd-249-billing-spec.md`, `xd-250-arc-spec.md` |
| **Architectural spec** | `.ai/specs/SPEC-<NNN>-<YYYY-MM-DD>-<slug>.md` | A cross-cutting or framework-level decision: layering, distribution, a new engine that several features build on. Rare. Take the next free `NNN` (`ls .ai/specs/SPEC-*`). | [`.ai/specs/SPEC-000-template.md`](../../specs/SPEC-000-template.md) | `SPEC-001-...-module-distribution-architecture.md`, `SPEC-002-...-prepaid-billing.md` |
| **Dated feature spec** (default) | `.ai/specs/<YYYY-MM-DD>-<slug>.md` | A feature or change set without a Jira-linked implementation spec: what to build, why, in which phases. This is what `implement-spec` and `auto-create-pr-loop` usually consume. Prefix the slug with the package (`cpq-`, `billing-`, `cpq-billing-connector-`). | [Specification Template](references/spec-template.md) | `2026-11-15-cpq-person-customers.md`, `2026-11-14-billing-payments.md` |

Rules of thumb:

- Unsure? Use a **dated feature spec**. If a Jira ticket exists, link it in the
  header (`**Jira**: XD-nnn`) and, once built, update or create the
  `specs/implementation/xd-*` spec for the area.
- Never number a feature spec as `SPEC-NNN`; never put an architectural decision
  in `specs/implementation/`.
- Supporting material does not count as a spec: `.ai/specs/briefs/` (short
  briefs that feed a spec), `.ai/specs/capabilities/` (capability notes),
  `.ai/specs/app-spec-notes/` (challenger / architect checkpoints).
- Operator-facing behaviour also goes into `manuals/` when the feature ships.

Header block for a dated feature spec:

```markdown
# <Package>: <Title>

**Date**: YYYY-MM-DD
**Status**: Draft | Approved | In progress | Implemented | Superseded by <link>
**Last synced with code**: YYYY-MM-DD, <branch or PR #N>
**Package**: `@dainamite/<pkg>` (+ other packages touched)
**Jira**: XD-nnn (if any)
**Related**: links to related specs / manuals
```

### Spec lifecycle (spec-driven development)

This repo is spec-driven: the spec comes first and stays true after the code.
Every spec, in all three conventions, carries the status block above (Jira specs
and SPEC-NNN specs too, right under the title).

| Status | Meaning | Who moves it |
|---|---|---|
| Draft | Being written; open questions exist | author |
| Approved | The user approved it; code may start | the user (agent records it) |
| In progress | At least one phase merged or in a PR | `spec-keeper` |
| Implemented | All phases in the code, with tests | `spec-keeper` |
| Superseded by <link> | Replaced by another spec or by different code | `spec-keeper` / author |

Once code starts, the spec also has:

- `## Implementation Status`: `Phase | Status | PR / commit | Date | Notes`.
- `## As-built notes`: where the code differs from the spec (what the spec said,
  what the code does, why, date). Decisions made during implementation land here,
  not only in commits.

Rules:
- A feature-scale product change: it touches `packages/` or `src/` AND changes an entity, migration, `events.ts` or `acl.ts`, or more than 10 product files, or 2+ of the packages (cpq, billing, connector) needs an Approved spec before the first code edit
  (the one definition is in CLAUDE.md "Spec-driven development"). Smaller fixes and
  tooling / CI / docs changes need none. No spec? Write one (this
  skill, or `jira-to-spec` from a ticket) and stop for the user's approval.
- `spec-keeper` updates the spec in the same PR as the code (step 0 of
  `pre-pr-verify`); the PR gate checks that a feature-scale change names its spec
  and that every named spec is a spec file and part of the diff.

## 2. Workflow

1. **Load context**: read `AGENTS.md` and `CLAUDE.md` (Task → Context Map),
   existing specs for the area in `.ai/specs/` and `specs/implementation/`, the
   matching `manuals/`, and `.ai/lessons/`. For a new module or package,
   also the `dainamite-layering` skill.
2. **Pick the convention** (section 1) and create the file.
3. **Start minimal**: write a skeleton (TLDR + 2-3 key sections). Do NOT write
   the full spec in one pass.
   - Scan for **critical unknowns**: decisions that block data model, scope or
     architecture.
   - If unknowns exist, add a numbered **Open Questions** block (`Q1`, `Q2`, ...)
     after the TLDR.
   - **STOP after presenting the skeleton.** Do not proceed until the user
     answers all questions.
4. **Iterate**: apply answers, remove the Open Questions block. Repeat if new
   unknowns surface.
5. **Research**: challenge requirements against open-source market leaders and
   the relevant standard (e.g. TMF for CPQ / inventory).
6. **Design**: architecture, data models, API contracts (every route with its
   `openApi` and its MCP / AI tool, see the `mcp-tools` skill), ACL features,
   events, migrations (`@dainamite/*` package migrations are hand-written,
   see `data-model-design`).
7. **Impact**: for a cross-package or contract-changing spec, run the
   `impact-analysis` skill and record the result in the Risks section.
8. **Implementation breakdown**: **Phases** (stories) and **Steps** (testable
   tasks), each with its tests.
9. **Review**: apply the [Spec Checklist](references/spec-checklist.md).
10. **Output**: finalize the file and add a Changelog entry.
11. **Approval**: present the spec to the user. Set `**Status**: Approved` only
    after the user approves it; implementation starts from Approved.

## 3. Output formats

### New specification

Use the template that matches the convention (section 1). Adapt if needed, but
make sure the core concerns are covered.

**Required sections** (dated feature and architectural specs): TLDR, Problem
Statement, Proposed Solution, Data Models, API Contracts, Risks, Changelog.

### Architectural review

```markdown
# Architectural Review: {spec file name or SPEC-NNN: Title}

## Summary
{1-3 sentences: what the spec proposes and overall health}

## Findings

### Critical
{Cross-module ORM, tenant isolation leaks, missing auth guards}

### High
{Missing undo logic, incorrect module or package placement, missing phase strategy}

### Medium
{Missing failure scenarios, inconsistent terminology}

### Low
{Style suggestions, nits}
```

## 4. Review heuristics

1. **Command Graph vs. Independent Ops**: Graph Save (coupled calculation) or
   Compound Command (independent steps)?
2. **Architectural Diff**: cut standard CRUD noise. Focus on what's unique.
3. **Singularity Law**: singular naming for entities, commands, events, feature IDs.
4. **Undo Contract**: is the "Undo" logic as detailed as the "Execute"?
5. **Module Isolation**: event bus / enrichers / FK ids for side effects, or
   cheating with direct imports across packages?
6. **Layer placement**: is this L2 (`packages/*`) or L3 (`src/modules/*`)?
   (`dainamite-layering`)
7. **Scale**: does every list, query and batch hold at 100k+ records?
   (`engineering-principles`)

## 5. Quick rule reference

- **Singular naming** for entities, commands, events, feature IDs.
- **FK IDs only** for cross-module and cross-package links, no ORM relationships.
- **`organization_id` + `tenant_id`** are mandatory for all tenant-scoped entities.
- **Undoability** is the default for state changes.
- **Zod validation** for all API inputs; every route exports `openApi` and ships
  its AI tool.
- Breaking changes to a package contract need a major changeset and a
  `MIGRATION.md` entry.

## Reference materials

- [Spec Template](references/spec-template.md) (dated feature specs)
- [`SPEC-000-template.md`](../../specs/SPEC-000-template.md) (architectural specs)
- [Spec Checklist](references/spec-checklist.md)
- [`.ai/specs/README.md`](../../specs/README.md)
- [AGENTS.md](../../../AGENTS.md)
