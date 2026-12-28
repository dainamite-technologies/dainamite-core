# Billing AI agent and tools

`@dainamite/billing` plugs into the Open Mercato AI assistant (`@open-mercato/ai-assistant`). It ships:

- an AI tool pack (`packages/billing/src/modules/billing/ai-tools.ts`), and
- one agent, **Billing Operator Assistant** (`billing.operator_assistant`, in `ai-agents.ts`).

`@dainamite/cpq-billing-connector` adds one more read tool and extends the billing agent with it.

The in-app AI chat and MCP clients (Claude Code, MCP Inspector, OpenCode) see the same tools, registered from the same `ai-tools.generated.ts`.

## What the agent can do

Operators can ask about live billing data in plain language, for example:

- "Which invoices are overdue right now, and how much is outstanding per account?"
- "Summarize the last Bill Run: status, accounts billed, failures and totals."
- "Why did the run for account Acme fail?"
- "Show the balance and latest transactions of prepaid account Beta."
- "Which payments are still unmatched?"
- "Import this bank statement" (CSV pasted in the chat), then "How did the import go?", and "Retry it" when it failed
- "Post the drafts of yesterday's run" (one approved batch at a time)
- "How will CPQ order X be billed?" (needs the connector)

The agent knows the billing concepts: accounts (postpaid / prepaid), items (one-time, recurring, usage), charge timing (in advance / in arrears), proration, Bill Run modes (real / test / dry), catch-up cycles (one draft per missed bill date) and the invoice lifecycle (draft, posted, paid, credited).

Rules in its prompt:

- It never states an amount, balance, count or date that did not come from a tool result.
- It shows the currency next to every amount.
- It prefers reading past runs, then a dry or test run. It never proposes a real run.
- It asks before any write, and writes only through the approval card.

## Tools

Every tool calls an existing billing REST route in-process. So the tool needs the same permission as the route, sees only the caller's tenant and organization, and gets the route's validation. Tools never read the database directly. List tools return `{ items, total, page, pageSize, totalPages }`, take `limit` (max 100) and `page`, and return the rows as the route projects them.

### Read tools

| Tool | Backing route | Permission |
|---|---|---|
| `billing.list_accounts` | `GET /api/billing/accounts` | `billing.account.view` |
| `billing.get_account` | `GET /api/billing/accounts?id=` + `GET /api/billing/accounts/:id/summary` | `billing.account.view` |
| `billing.get_customer_summary` | `GET /api/billing/customers/:id/summary` (totals over all billing accounts of one customer, one row per currency) | `billing.account.view` |
| `billing.list_items` | `GET /api/billing/items` | `billing.item.view` |
| `billing.list_usage` | `GET /api/billing/usage` | `billing.usage.view` |
| `billing.list_invoices` | `GET /api/billing/invoices` | `billing.invoice.view` |
| `billing.get_invoice` | `GET /api/billing/invoices/:id` (lines with their VAT category code and label, allocations including `wallet` settlements, corrections, `vatSummary` grouped by rate and VAT category) | `billing.invoice.view` |
| `billing.list_payments` | `GET /api/billing/payments` | `billing.payment.view` |
| `billing.get_payment` | `GET /api/billing/payments/:id` (with allocations) | `billing.payment.view` |
| `billing.get_payment_import` | `GET /api/billing/payment-imports/:id` (status `queued` / `processing` / `completed` / `failed`, failure reason, counts per outcome, rejected row errors) | `billing.payment.view` |
| `billing.list_transactions` | `GET /api/billing/transactions` (prepaid ledger) | `billing.balance.view` |
| `billing.list_statements` | `GET /api/billing/statements` | `billing.statement.view` |
| `billing.get_statement` | `GET /api/billing/statements?id=` | `billing.statement.view` |
| `billing.list_bill_runs` | `GET /api/billing/runs` | `billing.run.view` |
| `billing.get_bill_run` | `GET /api/billing/runs?id=` + `GET /api/billing/run-outcomes?billRunId=` | `billing.run.view` |
| `billing.list_run_outcomes` | `GET /api/billing/run-outcomes` | `billing.run.view` |
| `billing.list_item_status_periods` | `GET /api/billing/items/status-periods` (rows with the line name and status / charging / dates labels) | `billing.item.view` |
| `billing.get_item_schedule` | `GET /api/billing/items?id=` (one line: regular price, own period, billed-through day, phases with dates, names and prices, status periods, all with labels) | `billing.item.view` |
| `billing.get_account_funding` | `GET /api/billing/accounts/:id/funding` (funding state `not_started` / `funded` / `grace` / `lapsed`, `graceUntil`, `graceDaysLeft`, `expectedGraceUntil`, `unfundedFrom`, reservation: period, requirement, reserved, available, shortfall, and `amountNeeded`; for a `lapsed` account `amountNeeded` is the payment that reactivates it, with the `reactivation` quote; `unfundedWindows` lists waived or charged unfunded days) | `billing.funding.view` |
| `billing.preview_reservation` | `POST /api/billing/accounts/:id/reservation/preview` (saves nothing: the requirement, reserved, available and `amountNeeded` if items were added or ended) | `billing.funding.view` |
| `cpq_billing_connector.get_order_setup` (connector) | `GET /api/cpq_billing_connector/order-setups/:orderId` | `cpq_billing_connector.order_setup.view` |

Notes:

- `billing.get_account` includes the receivables summary and, for prepaid accounts, the balance, balance status, credit limit, last statement and, in funded prepaid, the installation and renewal grace days with their source (account or organization default).
- For a question about a customer as a whole ("what does Acme owe?"), the agent reads `billing.get_customer_summary`. `billing.list_invoices` and `billing.list_payments` take the same `customerId` (and `customerKind`) to list the records of all its accounts. The invoice and payment counts are null when the user may not read invoices or payments.
- `billing.get_invoice` drops the buyer / seller snapshots (names, addresses, tax ids) unless the call asks for them with `includeParties: true`.
- A Bill Run commits its accounts in chunks, so `billing.get_bill_run` on a `running` run shows `summary.progress` (accounts done of total) and the outcomes written so far; a run stopped by an error is `failed` with `summary.error` and keeps those outcomes.
- A bank CSV import runs in the background, so `billing.get_payment_import` is how the agent learns the result: the counts are final only when `status` is `completed`. `billing.list_payments` with `importId` lists the payments of one import.
- Funding (`billing.get_account_funding`, the reservation tools and `billing.run_funding_check`) applies only when the organization's `prepaidFundingMode` is `reserve`. With `off` (the default) the figures are null and the write tools answer `billing.reservation.mode_off`.
- The "active only" and "rated only" filters can only narrow to `true`. The accounts, items and usage routes read the query value `false` as `true`, so the tools never send it.

### Write tools

| Tool | Backing route | Permission | What it does |
|---|---|---|---|
| `billing.trigger_bill_run` | `POST /api/billing/runs` | `billing.run.trigger` | Starts a **dry** or **test** run, optionally for an as-of date and selected accounts. Real runs are not available to the agent. |
| `billing.record_payment` | `POST /api/billing/payments` | `billing.payment.manage` | Records a manual payment. With an account it is matched and applied to that account's open invoices, oldest due first. With `method` and `externalReference` it is idempotent: the same reference with the same data returns the first payment, with different data it is refused (`billing.payment.reference_conflict`). |
| `billing.record_wallet_payment` | `POST /api/billing/wallet-payments` | `billing.payment.manage` | One-step payment to a prepaid account's wallet (`accountId`, `amount`, `currencyCode`, `receivedAt`, `method`, optional `externalReference`). Pays the account's open invoices first, oldest due first, and credits the rest to the wallet. With an `externalReference` it is idempotent on `method` + `externalReference` (`replayed: true` on a repeat); without one, every call records a new payment. A `receivedAt` after today needs `allowFutureProcessingDates`. In `reserve` mode it also refreshes the reservation, can restore a grace account, and reactivates a lapsed account when the money covers the next period (the cycle restarts on the payment day; the result then carries `funding.reactivated`, otherwise `funding.amountNeeded`). Returns `{ paymentId, status, topupId, allocatedAmount, creditedAmount, replayed }`. |
| `billing.increase_reservation` | `POST /api/billing/accounts/:id/reservation/increase` | `billing.funding.manage` | Reserves `amount` more of the wallet for the open period (`reason`, `idempotencyKey`). All or nothing: without enough available money it is refused with `billing.reservation.insufficient_funds` and the `shortfall`. The agent tool never starts installation grace: the route's `onShortfall: 'grace'` (with `graceFrom`) is for the integration that activates the change (Walix), which also releases the increase when its change fails. A repeat with the same key changes nothing. |
| `billing.release_reservation_increase` | `POST /api/billing/accounts/:id/reservation/release-increase` | `billing.funding.manage` | Undoes one earlier increase by its `idempotencyKey` (for a caller whose own change failed). |
| `billing.modify_grace` | `POST /api/billing/accounts/:id/funding/modify-grace` | `billing.funding.manage`, `billing.account.manage` | Moves the last day of the grace an account is in now (`graceUntil`) and / or sets the grace of the following periods (`renewalGraceDays`, 0 to 27, null = the organization default). A last day that has already passed is refused unless `suspendIfPassed` is true: then the account lapses at once and its services are suspended. |
| `billing.run_funding_check` | `POST /api/billing/funding-check` | `billing.funding.manage` | Runs the funding check now (optionally as of a date): accounts whose grace has ended become `lapsed`, and accounts with enough money are restored. The scheduled Bill Run runs it as its last step. |
| `billing.update_item_schedule` | `PUT /api/billing/items` | `billing.item.manage` + `billing.item.view` | Sets a recurring item's own billing period and / or its price phases (trial, promotion, ramp; the description has worked examples). Refused when invoiced days would be re-priced (`billing.item.phase_edit_billed`). An unsupported billing period (past every 24 months or 5 years) or a phase schedule that does not resolve is refused before the approval card, with the reason in the operator's language ("Not proposed: ..."). Returns the saved schedule in the `billing.get_item_schedule` shape. |
| `billing.set_item_status` | `POST /api/billing/items/status-periods` | `billing.item.manage` + `billing.item.view` | Pauses, suspends or flags (grace) one line for a date range. Refused for CPQ lines and overlapping periods. |
| `billing.end_item_status` | `PUT /api/billing/items/status-periods` | `billing.item.manage` + `billing.item.view` | Resumes a line: sets the last day of its status period. |
| `billing.set_account_lines_status` | `POST /api/billing/items/status-periods/bulk` | `billing.item.manage` + `billing.item.view` + `billing.account.view` | Pauses / suspends every active recurring line of an account; reports skipped lines (usage, CPQ, overlap, ended) by name with a reason label. The preview names the account and counts its lines. |
| `billing.bulk_create_usage` | `POST /api/billing/usage/bulk` | `billing.usage.ingest` | Ingests 1 to 1,000 usage records (account, unit, quantity, period, optional line text and `sourceRef`). Idempotent per account and `sourceRef`; prepaid accounts are rated and debited at once. Returns `{ created, deduplicated, failed, results }`, one result per record in input order (`{ index, id, deduplicated, error? }`); a failed record does not stop the others. The preview counts records and accounts and sums the quantity per unit, with the overall period; no account ids. |
| `billing.import_payments` | `POST /api/billing/payments/import` | `billing.payment.import` | Uploads a bank statement CSV (`fileName`, `content`; header `date,amount,currency,reference,payer_name,payer_account`, up to 5,000 lines and 2 MB). Each new line becomes a payment matched by the invoice number in its reference and allocated; lines imported before count as duplicates. The file is processed in the background: returns `{ importId, status, rowCount }` with status `queued`; the agent then checks the result with `billing.get_payment_import`. The preview shows the file name, the number of payment lines, the lines that will be rejected, the total per currency, and the file error if the file cannot be read. |
| `billing.retry_payment_import` | `POST /api/billing/payment-imports/:id/retry` (+ `GET /api/billing/payment-imports/:id` for the preview) | `billing.payment.import`, `billing.payment.view` | Queues a FAILED import again (`importId`). Its stored file is processed in the background and resumes where it stopped: rows already imported are kept and not counted twice. Only a failed import whose file is still stored (`file_stored`) can be retried; the file of a failed import is cleared after 30 days, then the CSV must be uploaded again. Returns `{ importId, status, rowCount }` with status `queued`. The preview shows the file, its status now and after, the payment lines, the failure reason and whether it can be retried. |
| `billing.post_bill_run_drafts` | `POST /api/billing/runs/{id}/post-drafts` | `billing.invoice.post` + `billing.run.view` + `billing.invoice.view` | Posts the draft invoices of a **real** Bill Run, one batch per approved call (default 25, max 100): each gets its final number, issue and due date. Posting cannot be undone (correct with a credit memo). Returns `{ posted, failed, nextCursor, remaining, stoppedReason }`; `failed` lists each draft that was not posted with its error. The agent reports the batch and asks before the next one (`afterInvoiceId = nextCursor`). `stoppedReason: billing.settings.incomplete` means the seller settings must be completed first. The preview shows the run date, its mode, the drafts waiting and how many this batch posts. A dry or test run has nothing to post (the route answers `billing.run.not_real`). |

## How writes are gated

1. **Confirm required.** The agent ships with `readOnly: false` and `mutationPolicy: 'confirm-required'`.
2. **Approval card.** A write tool call never runs on its own. The runtime stores a pending action and shows a preview card (run mode, as-of date, accounts; the drafts a post batch covers; the payment fields; the usage batch counts; or the bank file summary). The write runs only after the operator clicks **Confirm**. The line schedule and status cards show names and words, in the operator's language: line description, account name, status, charging, billing period ("every 3 months"), phases ("Free trial: Free, 1 month (dates)"), money with the currency and localized dates; never ids or enum codes. Their results keep the ids next to those names for follow-up calls. Pending actions expire after `AI_PENDING_ACTION_TTL_SECONDS` (default 15 minutes).
3. **Fail closed outside the chat.** Each write tool checks that the call comes from an approved pending action. A direct call, for example from an MCP client, is refused with an error and nothing is written.
4. **Permissions twice.** The tool's permission is checked before the call, and the billing route checks it again.
5. **Never a real run.** `billing.trigger_bill_run` accepts only `mode: dry | test`, both in the tool call and again when the approved action runs.

Per-tenant mutation-policy overrides (`/backend/config/ai-assistant/agents`) can only make an agent stricter, never looser. A tenant that wants no AI writes at all sets the billing agent to `read-only` there; the write tools are then removed before the model sees them.

## Not exposed to the agent

**Billing settings, including the scheduled Bill Run switch and time, are deliberately not agent-writable** (decided 2026-12-01 with xd-249 scheduled runs). Turning the schedule on makes the system create real draft invoices every day without anyone pressing a button, and the agent never proposes a real run (rule 5 above), so it must not be able to switch one on either. There is no settings tool at all: operators change `GET/PUT /api/billing/settings` on the billing settings page (`/backend/config/billing`). The agent can still see what a schedule did: `billing.list_bill_runs` filters on `triggeredBy: schedule`.

## Who can use it

- The agent needs `billing.account.view`. Admins (`billing.*`), `billing_admin` and `billing_finance_user` have it by default.
- Each tool also needs its own permission (table above). A user without `billing.payment.view` can open the agent, but payment questions fail with a permission error.
- No new permissions were added. Nothing to sync.

## Try it

1. After installing or upgrading, run `yarn generate` (registers the agent and tools) and restart `yarn dev`.
2. Configure an AI provider, for example `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in `.env`.
3. Open **`/backend/config/ai-assistant/playground`**, pick **Billing Operator Assistant**, and try a starter suggestion (overdue invoices, last Bill Run, failed outcomes, prepaid balance).
4. The topbar AI launcher (Cmd/Ctrl+L) lists the agent too, for users with `billing.account.view`.

## MCP clients

The same tools are exposed by the MCP server (`yarn mcp:dev` for local clients with an API key, `yarn mcp:serve` for the web chat). An MCP client sees each `billing.*` tool with its input schema and description. Read tools work as in the chat, with the permissions of the API key's user. Write tools are listed as not read-only, but a direct call is refused because there is no approval card outside the in-app chat.

## For developers

- Tool packs: `packages/billing/src/modules/billing/ai-tools/` (`accounts-pack`, `items-usage-pack`, `item-schedule-pack` (line schedule and status tools, view helpers in `itemScheduleView.ts`), `invoices-pack`, `payments-ledger-pack`, `runs-pack`, `mutation-pack`, shared helpers in `_shared.ts`).
- Agent: `packages/billing/src/modules/billing/ai-agents.ts`.
- Connector tool and agent extension: `packages/cpq-billing-connector/src/modules/cpq_billing_connector/ai-tools.ts` and `ai-agents.ts` (`aiAgentExtensions`, appends the order setup tool to the billing agent). Billing never imports the connector.
- Tests: `__tests__/ai-tools/` in both packages. They check each tool's request and response mapping, that tool permissions cover the backing route's `requireFeatures`, the write gate, and that every `billing.*` tool on the agent's allowlist exists.
- Adding a tool: wrap an existing documented route (it must export `openApi`), copy the route's `requireFeatures` into the tool's `requiredFeatures`, add it to the agent's allowlist, add it to `TOOL_ROUTES` in the test, and run `yarn generate`.
