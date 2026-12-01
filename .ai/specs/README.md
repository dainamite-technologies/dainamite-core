# Feature Specs — dainamite-core

Specs document business feature design decisions. Source of truth for what was built and why.

## What belongs here

- New domain features (inventory management, order flow, customer portal, etc.)
- Data model decisions (entity design, relationships, indexing strategy)
- API contract definitions for custom endpoints
- Integration design (external services, webhooks, import/export)

## What does NOT belong here

Framework-level decisions belong in the Open Mercato core repo. If you're unsure,
it's almost certainly an app-level decision.

## Naming convention

{YYYY-MM-DD}-{slug}.md
Example: 2026-03-01-inventory-module.md

## Workflow

1. Before coding any significant feature, check for an existing spec
2. If none: create one (`spec-writing` skill, or `jira-to-spec` from a ticket), get it approved (`**Status**: Approved`), then code
3. Every PR that implements part of a spec updates it in the same PR: status block, Implementation Status, As-built notes (the `spec-keeper` agent does this in `pre-pr-verify`; the PR gate checks it)
4. Weekly, CI audits all specs against the code and opens a docs PR for drift

Lifecycle and status block: `.ai/skills/spec-writing/SKILL.md`, section "Spec lifecycle".
