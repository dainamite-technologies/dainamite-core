# Lessons: Local environment and tooling

Format and rules: [README.md](README.md). Newest first.

- **Browser cookies are shared across ports on the same host, so two local apps on `127.0.0.1` log each other out.** (2026-12-01, pre-pr-verify UI workers)
  Two ephemeral environments (`yarn mercato test:ephemeral`, e.g. :5001 and :63111) opened in one Chrome profile overwrite each other's session cookie. Open one as `127.0.0.1:<port>` and the other as `localhost:<port>` (different cookie host), or run the UI checks one after another.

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
