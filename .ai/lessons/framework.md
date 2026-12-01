# Lessons: Open Mercato framework

Format and rules: [README.md](README.md). Newest first.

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
