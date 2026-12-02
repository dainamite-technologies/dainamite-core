---
name: pre-pr-verify
description: Mandatory verification before opening a pull request or marking one ready. Load automatically, without being asked, when the work on a task is done and the next step is a PR ("open a PR", "create PR", "ready for review", "zrób PR", "wystaw PR"), and inside every auto-* PR flow. Runs parallel workers - unit tests, API tests against the running app, UI tests in Chrome via Claude in Chrome, and a code review - then writes .ai/.verification/<branch>/report.md. The PR gate hook blocks `gh pr create` / `gh pr ready` until that report says PASS for the current commit.
---

# Pre-PR verification

Every task is tested on three levels before a PR: unit, API, UI. Each level runs
in its own worker (subagent) in parallel, plus a reviewer. The result is one report
tied to the exact commit. `.claude/hooks/pr-gate.mjs` enforces it: no PASS for
HEAD, no PR. Draft PRs (`gh pr create --draft`) are allowed earlier.

## Steps

### 0. Update the spec and the domain knowledge (in parallel)

- `spec-keeper` agent, always: finds the spec(s) the change implements and
  updates the status block, Implementation Status, As-built notes and changed
  contracts. It returns the `spec:` line for the report. `spec: MISSING` (a
  feature-scale product change, definition in CLAUDE.md "Spec-driven
  development") means stop: a spec must be written and approved first.
  Smaller fixes and tooling changes get `spec: none - <reason>`.
- `knowledge-keeper` agent, when the diff touches `packages/cpq/`,
  `packages/billing/` or `packages/cpq-billing-connector/` source: updates the
  CPQ / billing skills, context maps and lessons.

Review their edits and commit them with the change, so spec and knowledge ship
in the same PR as the code.

### 1. Freeze the change

- Commit all work. The report is tied to `git rev-parse HEAD`; any later commit
  invalidates it.
- `BRANCH_SLUG=$(git rev-parse --abbrev-ref HEAD | sed 's#[^A-Za-z0-9._-]#-#g')`
- `DIR=.ai/.verification/$BRANCH_SLUG` (gitignored), `mkdir -p $DIR`.
- Changed files: `git diff --name-only $(git merge-base origin/main HEAD)...HEAD`.

### 2. Impact analysis for large changes

If the change is large (rule in `.ai/skills/impact-analysis/SKILL.md`) and
`$DIR/impact.md` does not exist yet, run the `impact-analysis` skill first. Its
"Must test" list is input for the workers below.

### 3. Static gate (main agent, sequential, cheap)

```bash
yarn build:packages          # when packages/** changed
yarn generate
yarn typecheck               # OOM? use: yarn workspace @dainamite/<pkg> typecheck per touched package
yarn lint:changed            # ESLint on changed .ts/.tsx/.mjs, same as CI
```

Fix failures before spending workers. Never pipe a gate through `tail`/`head`: the
pipe hides the exit code.

### 4. Make sure the app runs (for API and UI workers)

- `curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/login` must answer 200.
- Prefer an isolated environment: `yarn mercato test:ephemeral` from the branch's
  checkout (own DB in Docker, prints its base URL). After a new commit, restart it
  for real with `--force-rebuild`: it reuses an app already listening on its
  port and can reuse a stale Next build cache (`.ai/lessons/environment.md`). Give every worker the exact base URL; with two
  environments, run their UI workers one after another (one browser, one
  cookie per host; the app redirects logins to `127.0.0.1`).
- Not running: start `yarn dev` in the background from the SAME checkout or worktree
  the change lives in, wait until `/login` answers. Seed data if the scenario needs
  it (`yarn dainamite-test`). Never run `yarn mercato db migrate` without asking
  the user; if a pending migration blocks the app, stop and ask.

### 5. Launch the workers in parallel (one message, four Agent calls)

Give each worker: branch, HEAD sha, changed files, the impact "Must test" list (if
any), the task brief / ticket, and its output path.

| Worker (agent) | Output | Scope |
|---|---|---|
| `unit-tester` | `$DIR/unit.md` | Runs jest for touched areas; writes missing tests for changed services, validators, state machines, commands, subscribers |
| `api-tester` | `$DIR/api.md` | Calls every changed or impacted route on localhost:3000 with a real token: happy path, validation error, auth (401/403), tenant scoping |
| `ui-tester` | `$DIR/ui.md` + screenshots | Claude in Chrome: walks each changed page / flow, checks console errors, failed requests, i18n, the "name not id" display rule; saves evidence screenshots |
| `pre-pr-reviewer` | `$DIR/review.md` | Reviews the diff against .ai/skills/code-review and the CI review rules |

A level may be `N/A` only when the diff has no path to that surface (e.g. docs,
a CI file, a pure build script). The worker must justify it in one sentence. A
backend change that a route or page exposes is NOT N/A.

### 6. Fix loop

- Any FAIL or High/Medium review finding: fix it, commit, and re-run the workers
  whose surface the fix touches (always re-run `unit-tester`).
- At most 3 rounds. Still failing: stop and report to the user with the evidence.

### 7. Write the report

`$DIR/report.md`, first lines fixed (the gate parses them):

```markdown
head: <full sha of HEAD>
verdict: PASS
spec: <path>[, <path>] | none - <reason>
date: <ISO date>

| Level | Result | Evidence |
|---|---|---|
| static (build, generate, typecheck, lint) | PASS | commands run |
| unit | PASS | unit.md: N suites, M tests, new tests: ... |
| api | PASS | api.md: K requests, routes ... |
| ui | PASS | ui.md: pages ..., screenshots ... |
| review | PASS | review.md: 0 High/Medium |
| impact | done / not required | impact.md |
| spec | synced / none (small change) | spec-keeper summary, UNRESOLVED items |
| knowledge | updated / up to date / not a package change | knowledge-keeper summary |
```

`verdict: PASS` only when every row is PASS or a justified N/A. Otherwise
`verdict: FAIL`, and do not open the PR.

### 8. Use the evidence

- PR description: a "Verification" section with the table above and the key
  scenarios (no local paths). Screenshots worth showing go to the PR or the Jira
  ticket (full scale, cropped to the content).
- Then `gh pr create` (or `gh pr ready`). The gate lets it through.
