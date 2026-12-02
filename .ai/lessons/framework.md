# Lessons: Open Mercato framework

Format and rules: [README.md](README.md). Newest first.

- **The request `em` from DI joins an open `em.transactional` on its own; a mock EM does not.** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs)
  `createRequestContainer` registers `baseEm.fork({ clear: true, useContext: true })` (`@open-mercato/shared/src/lib/di/container.ts`), and with `useContext` MikroORM's `getContext()` returns the transaction fork from `TransactionContext` while a `transactional` callback runs. So a service that keeps using `this.em` inside the callback still hits the transaction in the app, but a unit test's mock EM (whose `transactional` just calls the callback) cannot tell the difference, and a fork made with `useContext: false` (as `withQuotePricingWrite` does) would not join at all. Pass the callback's `em` explicitly (CPQ: a new `DefaultCpqBundleService(em)` per transaction) so the code is right whatever EM it gets.
- **`schedulerService.register()` overwrites a row's enabled flag unless you leave `isEnabled` out; `seedDefaults` never runs for organizations created in the admin UI.** (2026-12-01, `feat/billing-scheduled-runs` impact analysis)
  `register` is an upsert (`scheduler/services/schedulerService.ts`): with `isEnabled` set it resets an operator's pause on every `mercato init` / `seed:defaults` / CLI re-run; omitted, an existing row keeps its flag and a new row starts enabled. Separately, `seedDefaults` is called only by `mercato init`, `mercato seed:defaults` and the demo runner; creating a tenant or organization in the UI calls only `onTenantCreated` (`auth/lib/setup-app.ts`), which gets no container. So per-organization rows registered from `seedDefaults` miss UI-created organizations: prefer one `scopeType: 'tenant'` row whose job covers every organization (billing reaper / reconciliation), and register lazily from a command the operator runs anyway. The scheduler also caps active rows per tenant (`OM_SCHEDULER_MAX_ACTIVE_SCHEDULES_PER_TENANT`, default 100).

- **A module-registered scheduler row only fires when a worker on its queue has an id prefixed with the row's `sourceModule`.** (2026-12-01, `feat/billing-scheduled-runs`)
  At dispatch, `canDispatchScheduleQueueTarget` (`@open-mercato/scheduler`, `lib/safeQueueTargets.ts`) accepts a `sourceType: 'module'` row only when `sourceModule` owns the queue in the live registry (worker `id` `'<module>:...'`) and the row has no `createdByUserId` (`schedulerService.register()` never sets one). Otherwise the job is skipped with only a `scheduler.job.skipped` event, no error. Register with `sourceModule` equal to the worker id prefix (billing: `sourceModule: 'billing'`, worker ids `billing:*`). `schedulerSafe: true` is a different thing: it lets users target the queue from the scheduler API, which a real-billing queue must not allow.

- **There is no global soft-delete filter: a plain `em.find` / `em.findOne` returns soft-deleted rows.** (2026-12-01, `fix/cpq-pricing-table-soft-delete`)
  Open Mercato registers no MikroORM `@Filter` for `deletedAt`; only `makeCrudRoute` adds `deletedAt: null` (`softDeleteField`). Every hand-written query must filter `deletedAt: null` itself. The CPQ price engine missed it on the pricing-table lookup, so charges on a deleted table kept their prices.

- **An `apiCallOrThrow` error has no `.body`: the response JSON is spread onto the error itself (`err.code`, `err.error`, `err.status`).** (2026-12-01, PR #153 review fixes)
  `raiseCrudError` (`@open-mercato/ui/backend/utils/serverErrors.ts`) builds the thrown Error with `...data`. Code that reads `err.body.code` never matches, so every translated message keyed on an API error code silently falls back to the raw English server text. Read `err.code` (billing: `lib/apiErrors.ts`) and unit-test the reader against the real `raiseCrudError`.
- **A CRUD list's `$ilike` filter can miss a row created a moment ago: the query engine answers it from `search_tokens`.** (2026-11-28, PR #153 CI, TC-BILL-004)
  On a `makeCrudRoute` list with `entityId`, once the tenant has any search tokens for that entity (the init reindex writes them for seeded rows), the query engine (`query_index/lib/engine.ts`) matches `like` / `ilike` through `search_tokens`, not the column (`OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` defaults to false). The indexer writes a new row's tokens after the create commits, so `GET …?search=<name>` straight after the POST is a race: it passed one CI run and failed the next, retry included. In integration tests, wrap such reads in `expect.poll`. Run an absence check only after a positive read of the same row, or it passes vacuously.

- **`DataTable` ignores a column's `cell` when its id / `accessorKey` ends in `_at`.** (2026-11-18, #129)
  It renders the value with `formatDisplayDateTime` in the app locale (`useLocale()`). Format every other date with `formatDisplayDate` / `formatDisplayDateTime` and the same locale (billing: `lib/displayDate.ts`), never `toLocaleString()`, or one screen mixes formats.

- **The MCP HTTP server runs tools without the approval gate.** (2026-11-16, #110)
  `ai_assistant` `lib/http-server.ts` calls a tool right after the feature check. Every write tool must refuse unless `ctx.approvedPendingActionId` is set; only the pending-action executor sets it.
- **Agent mutation-policy overrides can only restrict.** (2026-11-16, #110)
  `resolveEffectiveMutationPolicy` takes the stricter value, so a `readOnly: true` / `read-only` agent can never be unlocked per tenant. Ship write-capable agents as `readOnly: false` + `confirm-required`.
- **`defineApiBackedAiTool` drops `isDestructive`.** (2026-11-16, #110)
  Set it on the returned definition (see `cpq/ai-tools/_shared.ts`). Flag every write destructive, otherwise `destructive-confirm-required` runs it without a card.
- **The MCP `search` tool only sees typed `openApi` docs with `methods`.** (2026-11-16, #110)
  The path-keyed form `{ '/api/...': { get } }` is ignored by the generator. Use `OpenApiRouteDoc`.
- **Undo interceptors get `log.commandPayload` as `undoContext.input`, not the original input.** (2026-11-16, #115)
  Read ids from `logEntry.resourceId`. `action_logs.command_id` is encrypted at rest: query by `resource_kind` / `resource_id`.
- **`sales.quotes.delete` hard-deletes the quote graph in 0.9, and its undo emits no domain event.** (2026-11-16, #115)
  React with a command interceptor (`commands/interceptors.ts`, `afterExecute` / `afterUndo`), not a subscriber.
- **The in-app chat sends the model only the text of earlier messages.** (2026-11-25)
  `useAiChat` posts `{ role, content, uiParts }` and `ensureUiMessageShape` keeps only `content`, so tool results and approval-card outcomes vanish between turns. A prompt rule like "every price must come from a tool result in this conversation" then makes the agent call its own earlier answers unverified and redo writes (a second `create_quote`, refused as a duplicate). Tell the agent its history is text only and to re-read saved records (`cpq.list_quotes` newest first, `cpq.get_quote`) when the operator continues (see `TURN_MEMORY` in `cpq/ai-agents.ts`).
- **Two approval cards for the same record: the second can never be confirmed, and the chat hides why.** (2026-11-25)
  Each pending action stores the record version of its preview; confirm refuses a changed record with 412 `stale_version`. Cards proposed in the same turn share one version, so confirming the first makes the second stale. The chat UI swallows the 412 and re-renders the card, so Confirm looks dead. Write-capable agent prompts must say "one write at a time" (see `ONE_WRITE_AT_A_TIME` in `cpq/ai-agents.ts`). Diagnose with `select tool_name,status,record_version from ai_pending_actions order by created_at desc`.
- **The `ai_assistant test-tools` runner works as superadmin and can show false scope errors.** (2026-11-16)
  "Customer not found" or "Organization context is required" there is not proof of bad data. Re-check as a normal user with the API runner.
