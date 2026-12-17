# Lessons: Local environment and tooling

Format and rules: [README.md](README.md). Newest first.

- **A package Turbopack keeps external must be hoisted to the same path in the Dockerfile's `builder` and `runner` installs, or the container dies with `Failed to load external module <name>-<hash>`.** (2026-12-17, `Dockerfile`, Open Mercato 0.10.1 upgrade)
  `.mercato/next/node_modules/<name>-<hash>` is a symlink to the path in the full install; `yarn workspaces focus --all --production` can hoist differently (0.10.1 moved `postcss`; `prettier`, used by `@react-email/render`, was already off). The `runner` stage now fails on dangling links. Fix one by adding the package to the root `dependencies`; do not remove `postcss` / `prettier` there as "unused".
- **Never run `next build` on the host that serves the app; skipping its type check does not make it small.** (2026-12-16, `.github/workflows/docker-image.yml`)
  A Coolify build on the VPS (about 6.5 GB already in use) stalled at `Running TypeScript` and hung the server. Peak physical footprint of the build on a 10-core Mac: 7.1 GB as is, 9.4 GB with `ignoreBuildErrors` (9 page-data workers start while Turbopack's ~5 GB is still held), 7.0 GB with that plus `experimental.cpus: 2`. Build the image in GitHub Actions and let the server pull it.
- **To test the Dockerfile's `runner` stage without a full `next build`, replace the builder stage with a local folder.** (2026-12-16, `Dockerfile`)
  Put the files the runner copies under `<dir>/app/` and run `docker build --target runner --build-context builder=<dir> .`: a build context named like a stage replaces that stage. Then boot it against a throwaway Postgres.
- **`yarn lint:changed` takes its line numbers from the COMMITTED diff but ESLint reads the working tree: commit first, then run it.** (2026-12-09, perf/billing-100k, `scripts/lint-changed.mjs`)
  The script maps errors to lines added in `git diff <merge-base>...HEAD` (and lints only files in that diff), while `npx eslint` lints the files on disk. With uncommitted edits the line numbers shift, so it can flag a line you did not change or miss one you did, and a file changed only in the working tree is not linted at all. Commit (or amend) before running it.

- **Ephemeral test Postgres containers leave an anonymous volume each when removed by hand without `-v`.** (2026-12-09, perf/billing-100k)
  `yarn mercato test:ephemeral` starts `pgvector/pgvector:pg16` through testcontainers (`@open-mercato/cli`, `lib/testing/integration.js`); the image declares `VOLUME /var/lib/postgresql/data`, so every container gets an anonymous volume (about 325 MB after a billing run). testcontainers' own `stop()` removes it, a plain `docker rm` does not. Remove containers with `docker rm -v`, and clean leftovers with `docker volume ls -qf dangling=true` then `docker volume rm`, after checking `docker ps -a`: other projects' ephemeral environments share the Docker host and a running one must not lose its volume.

- **Running specs by hand against `yarn mercato test:ephemeral`: pass `OM_TEST_EMAIL_CAPTURE_PATH=$PWD/.ai/qa/email-capture.jsonl`, or TC-BILL-008 fails on a stale capture file.** (2026-12-02, `fix/arc-renewal-billing-end`)
  The ephemeral app writes captured mail to `.ai/qa/email-capture.jsonl`; a plain `npx playwright test` process falls back to `$TMPDIR/open-mercato-email-capture.jsonl`, and when an older run left that file behind the spec reads it and misses the new invoice. `yarn test:integration:ephemeral` sets both sides; a hand-run spec does not. Also: the ephemeral env turns `ENABLE_CRUD_API_CACHE` on while CI's `yarn start` does not, so a stale-list bug shows up only there (lessons, "framework").

- **`yarn mercato test:ephemeral` reuses an app that already listens on its port, even when the code changed.** (2026-12-01, pre-pr-verify of fix/cpq-pricing-table-soft-delete)
  After a rebuild it printed "ready" on :5001 while the old next-server (started before the commit) kept serving, so API checks ran against stale code. Before restarting, kill the worktree's app (`lsof -a -p <pid> -d cwd` to find the process whose cwd is the worktree), remove its test DB container (`docker rm -v`, or its volume stays behind, see above) and `.ai/qa/ephemeral-env.json`; and restart with `yarn mercato test:ephemeral --force-rebuild`: its Next build cache (`.ai/qa/ephemeral-build-cache.json`) can miss a rebuilt `packages/*/dist`, so a fresh process still served a 4-minute-old build. Confirm the new code is live (grep a new symbol in `.mercato/next/server/chunks/`, or one request only the new code answers).

- **A CI page crash ("Something went wrong") leaves no console error in the Playwright artifacts; get it from a local trace.** (2026-11-27, PR #153)
  The artifacts hold only a screenshot and `error-context.md`, and the server log is clean for client render errors. Run the spec locally with `BASE_URL=http://localhost:<port> npx playwright test --config .ai/qa/tests/playwright.config.ts <spec> --retries=0 --trace on`, unzip `trace.zip` and read the `pageError` events in `*.trace` (JSON lines): they carry the stack. `yarn dev` picks another port when 3000 is taken (another project's server), so check `lsof -iTCP -sTCP:LISTEN`.
- **The root `yarn typecheck` can be OOM-killed on an ~11 GB box, taking the agent session down with it.** (2026-11-27, billing/CPQ flex run)
  Typecheck one package instead: `cd packages/<pkg> && NODE_OPTIONS=--max-old-space-size=2500 ../../node_modules/.bin/tsc --noEmit -p . --ignoreDeprecations 6.0`. In a fresh worktree run `yarn build:packages` first, or the connector tests fail on missing `@dainamite/billing` modules.
  **But a package typecheck skips tests:** `packages/*/tsconfig.json` excludes `__tests__/` and `__integration__/`, and CI runs the root `yarn typecheck`, which includes them. A green `yarn workspace @dainamite/<pkg> typecheck` still let PR #153 fail CI on test fixtures (2026-11-27). Before pushing, run the root `yarn typecheck` on a machine with room for it (fine on 32 GB with CI's `NODE_OPTIONS=--max-old-space-size=4096`).

- **Browser cookies are shared across ports on the same host, so two local apps on `127.0.0.1` log each other out.** (2026-12-01, pre-pr-verify UI workers)
  Two ephemeral environments (`yarn mercato test:ephemeral`, e.g. :5001 and :63111) opened in one Chrome profile overwrite each other's session cookie. Run the UI checks one after another: the `localhost` vs `127.0.0.1` split does not help, because the ephemeral app redirects the login to its configured base URL (`127.0.0.1:<port>`). API checks (token in a header) can run in parallel.

- **An unquoted skill or agent `description` containing `: ` or ` #` is invalid YAML.** (2026-12-01, chore/agent-harness)
  The frontmatter fails to parse and the skill or agent may not load. Quote the value (`description: "..."`) or rephrase; check with a YAML parser before committing.
- **Next 16 removed `next lint`.** (2026-12-01, chore/agent-harness)
  `yarn lint` runs ESLint directly with `eslint.config.mjs`. The repo still has pre-existing ESLint errors, so CI and `pre-pr-verify` report only errors on changed lines (`yarn lint:changed`, `scripts/lint-changed.mjs`). It cannot see a new error that lands on an untouched line (e.g. an import made unused); the full `yarn lint` still shows those.

- **The backend header's organization switcher is a `combobox` that can render after the page content.** (2026-11-23, TC-CPQ-ARC-005)
  A page-wide `[role="combobox"]` `.first()` re-resolves on each use and can hit the switcher instead of the page's picker. Scope it: `page.getByRole('main').locator(...)`. Also clean up in `afterEach`: a `finally` in a timed-out test never completes, so fixtures pile up.
- **A Playwright click on a server-rendered DataTable row can land before hydration and do nothing.** (2026-11-23, TC-CPQ-006)
  The row is visible before React attaches the handler, so a single click plus `waitForURL` flakes. Wrap click and `waitForURL` (short timeout) in `expect(...).toPass()`.
- **`yarn dev` serves `@dainamite/*` from `dist`, so rebuild all packages together with `yarn build:packages`.** (2026-11-23, #141)
  A source change is invisible until rebuilt. Rebuilding one package against another's stale `dist` can fail the page build (connector importing a billing export that no longer exists).
- **Next refuses a second `next dev` in the same checkout ("Another next dev server is already running").** (2026-11-23)
  A smoke server on another `PORT` and `DATABASE_URL` needs the running `yarn dev` stopped first (or a separate checkout). Agent chat can be driven without the UI: `POST /api/ai_assistant/ai/chat?agent=<id>` from the logged-in page, then `POST /api/ai_assistant/ai/actions/<pendingActionId>/confirm`.
- **`localhost:5432` is an SSH tunnel to a remote database, not the local Docker Postgres.** (2026-11-16)
  For smoke tests run a separate container (e.g. `:5433`) and pass `DATABASE_URL` to `yarn initialize` / `yarn dev`; the shell env wins over `.env`.
- **The shell's Anthropic base URL points at the local Caveman gateway (`127.0.0.1:8787`).** (2026-11-16)
  The app appends `/messages`, the gateway rejects it and agents return an empty response. Run `ANTHROPIC_BASE_URL=https://api.anthropic.com/v1 yarn dev`.
- **A smoke-test DB still shares the file queue (`QUEUE_BASE_DIR=./.mercato/queue`) with a running `yarn dev`.** (2026-11-18)
  Jobs queued by `yarn initialize` on a throwaway DB can be drained by the dev worker against the dev DB. Stop `yarn dev` or set a separate `QUEUE_BASE_DIR` for the test run.
- **MCP API keys from `mcp:ensure-api-key` have no organization.** (2026-11-16, #116)
  CPQ answers 400 to them. Keys for external MCP clients are created in the UI with an organization.
- **`main` requires resolved conversations.** (2026-11-16)
  Inline review-bot threads block the merge (BLOCKED) even with green checks. Reply with what was fixed, then resolve the thread.
- **Browser automation typing into the AI playground editor mangles text.** (2026-11-16)
  Set the textarea value with the native setter plus an `input` event, then click send through JS.
