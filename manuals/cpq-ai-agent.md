# CPQ AI agent and tools

`@dainamite/cpq` plugs into the Open Mercato AI assistant (`@open-mercato/ai-assistant`). It ships:

- an AI tool pack (`packages/cpq/src/modules/cpq/ai-tools.ts`, 30 tools), and
- two agents (in `ai-agents.ts`): **CPQ Quoting Assistant** (`cpq.quoting_assistant`) for sales, and **CPQ Catalog Assistant** (`cpq.catalog_assistant`) for catalog admins (see "Catalog assistant").

The in-app AI chat and MCP clients (Claude Code, MCP Inspector, OpenCode) see the same tools, registered from the same `ai-tools.generated.ts`. MCP clients can use the read tools; the write tools only run from the in-app chat approval card (see "How writes are gated").

## What the agent can do

Operators can ask about CPQ in plain language, for example:

- "Which fibre offerings are active, and what charges do they have?"
- "What do I need to fill in to configure offering X?"
- "Price offering X with 1 Gbit bandwidth on a 36 month term, in EUR."
- "Can offerings X and Y be sold together?"
- "Show the latest quotes of customer Acme and explain the totals of the newest one."
- "Which subscriptions expire in the next 60 days?"
- "What does customer Acme have installed today?"
- "Create a draft quote for Acme and add offering X with this configuration." (finds Acme with the customer lookups, then approval cards)
- "On quote QUOTE-7, give Internet 300 the first month free, then 50% off for 3 months." (a ramp deal through `cpq.set_line_price` and its approval card)

The agent knows the CPQ concepts: product specification (attributes, relationships, bundle slots), offering (sellable package with NRC / MRC / usage charges), configuration (run-time attribute values per line), pricing (pricing tables and tiers, then price rules: discounts, surcharges, overrides), the quote lifecycle (new, incomplete, ready, in_approval, pre_approved, approved, with_customer, accepted / rejected / cancelled) and the ARC quote types (new, amend, renew, cancel).

Rules in its prompt:

- It never states a price, total or discount that did not come from `cpq.calculate_price`, `cpq.get_quote` or `cpq.get_order`.
- It reads the configurable attributes before pricing or adding a line, and uses only the codes and values they return.
- It shows the currency next to every amount and never adds NRC to MRC.
- It asks before any write, and writes only through the approval card.
- It never converts quotes to orders or activates orders. The one inventory change it can make is a subscription status change (`cpq.change_subscription_status`), and only after the operator confirms the approval card.

## Tools

Every tool calls an existing CPQ REST route in-process (the framework's AI API operation runner). So the tool needs the same permission as the route, sees only the caller's tenant and organization, and gets the route's validation and mutation guards. Tools never read the database directly. List tools return `{ items, total, page, pageSize, totalPages }` and take `page` and `pageSize` (max 100).

The runner refuses to call a route that does not export `openApi`. Every route listed below must keep its `openApi` export.

### Read tools

| Tool | Backing route | Permission | Returns |
|---|---|---|---|
| `cpq.list_offerings` | `GET /api/cpq/product-offerings` | `cpq.offerings.view` | Offerings with their charge definitions |
| `cpq.get_offering` | `GET /api/cpq/product-offerings?id=` | `cpq.offerings.view` | One offering, its specification summary, charges, bundle components |
| `cpq.get_bundle_tree` | `GET /api/cpq/bundle-tree` | `cpq.offerings.view` | Bundle component tree and its structural validation |
| `cpq.list_specifications` | `GET /api/cpq/product-specifications` | `cpq.specifications.view` | Product specifications |
| `cpq.get_specification` | `GET /api/cpq/product-specifications?id=` | `cpq.specifications.view` | Attributes with options and constraints, offerings, relationships, slots |
| `cpq.get_configurable_attributes` | `GET /api/cpq/quotes/attributes` | `cpq.quotes.view` | Run-time attributes of an offering with the options still allowed for the values chosen so far |
| `cpq.calculate_price` | `POST /api/cpq/quotes/price` | `cpq.quotes.view` | NRC / MRC totals, usage charges and per-charge breakdown with rule adjustments. Saves nothing. |
| `cpq.validate_configuration` | `POST /api/cpq/quotes/validate-relationships` | `cpq.quotes.view` | Requires / excludes / parent-child errors for a set of offerings. Saves nothing. |
| `cpq.list_price_rules` | `GET /api/cpq/price-rules` | `cpq.pricing.view` | Price rules with scope, value and filters |
| `cpq.list_quotes` | `GET /api/cpq/quotes` | `cpq.quotes.view` | Quotes with number, customer, status, type, version |
| `cpq.get_quote` | `GET /api/cpq/quotes/:quoteId` | `cpq.quotes.view` | Quote with lines, charges, pricing summary and validation result. A phased recurring charge carries `schedule` (month ranges, price, standard price, source) with a `label` per phase ("Free trial", "50% off", "Regular price") |
| `cpq.list_price_adjustments` | `GET /api/cpq/quotes/:quoteId/price-adjustments` (every page) + `GET /api/cpq/quotes/:quoteId` | `cpq.quotes.view` | The quote's negotiated prices, one item per target, by name: line (offering) name, applies-to label, a one-line summary, the phases from month 1 (month range, name, type and value, resulting price with currency), reason label and note, author name. Ids (target, `lineId`, `adjustmentIds`) are next to the names. Also the reasons (`code`, `label`, `active`) |
| `cpq.list_subscriptions` | `GET /api/cpq/inventory/subscriptions` | `cpq.inventory.view` | Customer subscriptions |
| `cpq.get_subscription` | `GET /api/cpq/inventory/subscriptions?id=` | `cpq.inventory.view` | One subscription with items and assets |
| `cpq.list_assets` | `GET /api/cpq/inventory/assets` | `cpq.inventory.view` | Customer assets. Filters `attributeKey` + `attributeValue` find assets by a searchable device detail captured at installation (for example a serial number, case-insensitive) |
| `cpq.get_asset` | `GET /api/cpq/inventory/assets?id=` | `cpq.inventory.view` | One asset |
| `cpq.get_customer_inventory` | `GET /api/cpq/inventory/customer/:customerId` | `cpq.inventory.view` | Whole installed base of one customer |
| `cpq.list_expiring_subscriptions` | `GET /api/cpq/inventory/subscriptions/expiring` | `cpq.inventory.view` | Subscriptions whose term ends within N days (default 30) |
| `cpq.get_subscription_change_log` | `GET /api/cpq/inventory/subscriptions/:id/change-log` | `cpq.arc.changelog.view` | Amend / renew / cancel history of a subscription, with the performer (name, email), `performedAt` and the effective date of a dated amendment |
| `cpq.list_orders` | `GET /api/cpq/orders` | `cpq.orders.view` | CPQ orders |
| `cpq.get_order` | `GET /api/cpq/orders/:orderId` | `cpq.orders.view` | One order with lines, pricing summary and `priceAdjustments` (the source quote's negotiated prices, read-only, with reason label and author) and `arcEffectiveDate` for a dated amendment |
| `cpq.get_settings` | `GET /api/cpq/settings` | `cpq.settings.view` | CPQ settings: `allowFutureProcessingDates`, the daily status schedule time (`statusScheduleTime`, HH:MM UTC), `allowActivationBeforeOrderDate` (an activation date may be before the order date) and `subscriptionNaming` (`lines`: new subscriptions are named by their offerings, `code`: by their code) |

`cpq.calculate_price` and `cpq.validate_configuration` use POST routes but persist nothing, so they are read tools (MCP advertises them as read-only).

### Write tools

| Tool | Backing route | Permission | What it does |
|---|---|---|---|
| `cpq.create_quote` | `POST /api/cpq/quotes` | `cpq.quotes.manage` | Creates an empty draft quote of type "new" for a customer, optionally linked to a deal. |
| `cpq.add_quote_line` | `POST /api/cpq/quotes/:quoteId/items` | `cpq.quotes.manage` + `cpq.quotes.view` | Adds a configured offering as a new line. The server prices it and recalculates the quote. |
| `cpq.update_quote_line` | `PUT /api/cpq/quotes/:quoteId/items/:lineId` | `cpq.quotes.manage` + `cpq.quotes.view` | Changes configuration (merged over the current values), quantity or term of a line.  |
| `cpq.submit_quote_for_approval` | `POST /api/cpq/quotes/:quoteId/status` | `cpq.quotes.manage` + `cpq.quotes.view` | Moves a quote from new, incomplete or ready to `in_approval`. Project approval rules still apply. |
| `cpq.set_line_price` | `PUT /api/cpq/quotes/:quoteId/price-adjustments/target` (after `POST …/target/preview`) | `cpq.quotes.manage` + `cpq.quotes.adjust_price` + `cpq.quotes.view` | Sets one target of a line (`appliesTo` recurring / one_time / all_charges / charge): one price, or a ramp deal (`phases` from month 1: regular, free, set price, % off, amount off; at most 12) plus a `then` price; `phases: []` + `then: null` removes it. Previews first and proposes nothing when the preview reports a conflict or a pricing error (the reason in plain words, naming the other target). The card is in the operator's language and shows the quote number, customer, line, applies-to, every phase ("Month 1: Free trial $0.00", "Months 2-4: 50% off $50.00", "From month 5: Regular price $100.00"), the deal value change, the reason label and any above-standard warning. Refusals and the `cpq.list_price_adjustments` / `cpq.get_quote` phase labels use the same language. Phases without a name stay unnamed (billing prints its fallback in the invoice language); send names in the invoice language. Previews again on confirm. |
| `cpq.change_subscription_status` | `POST /api/cpq/inventory/subscriptions/actions` | `cpq.inventory.manage` + `cpq.inventory.view` | Pauses, suspends, puts in grace, resumes or terminates a whole subscription or one item, with dates, charge behaviour and reason (spec 2026-11-26 line status, D6). A date after today schedules the change; a resume dated on or before a scheduled stop cancels it. The approval card is in the operator's language and shows names only: customer, subscription, the affected items (named and counted), status before and after, the concrete date, the charge behaviour the server applies (pause defaults to no charge) and whether it is scheduled. Returns `{ subscription: { id, name, status }, customer, action, effect, fromDate, items: [{ id, name, fromStatus, toStatus }] }` with labels. Billing follows through `cpq.subscription_item.status_changed` / `cpq.subscription.terminated`. |
| `cpq.update_settings` | `PUT /api/cpq/settings` | `cpq.settings.manage` + `cpq.settings.view` | Changes `allowFutureProcessingDates`, `statusScheduleTime`, `allowActivationBeforeOrderDate` and/or `subscriptionNaming` (each optional). A new time moves the daily status job; if the scheduler refuses it, nothing is saved (422 `cpq.settings.schedule_rejected`). |
| `cpq.run_status_schedule` | `POST /api/cpq/inventory/status-schedule/run` | `cpq.inventory.manage` | Applies the scheduled status changes due on or before `asOfDate` (default today, UTC). A future date needs `allowFutureProcessingDates`. Returns `{ asOfDate, subscriptions, items }`. |

### Catalog write tools (catalog assistant only)

| Tool | Backing route | Permission | What it does |
|---|---|---|---|
| `cpq.create_offering` | `POST /api/cpq/product-offerings` | `cpq.offerings.manage` + `cpq.specifications.view` | Creates an offering on an existing specification. The type follows the specification; `isSellable` defaults to the specification's `defaultOfferingSellable`. The route's catalog rules apply: design-time values must fit the specification (V-OFF-3..5), and a bundle with a required slot group is created as draft until it has its components (V-OFF-8). A violation fails the tool with its rule code. |
| `cpq.add_bundle_component` | `POST /api/cpq/offering-components` | `cpq.offerings.manage` + `cpq.offerings.view` + `cpq.specifications.view` | Adds a child offering to a slot of a bundle offering, optionally as a default component. Bundle rules (V-COMP codes) apply; a missing or deleted child offering answers `CHILD_OFFERING_NOT_FOUND`. |
| `cpq.remove_bundle_component` | `DELETE /api/cpq/offering-components` | `cpq.offerings.manage` + `cpq.offerings.view` | Removes a component from a bundle. Refuses a component id that does not belong to the named bundle. Priced quotes keep their lines. The route refuses the last component of a required slot group of an `active` bundle (400 `V-OFF-8`, naming the group); the tool fails with that message and the assistant suggests adding another component to the group first or having the operator set the bundle to draft. |

**Deliberately not agent tools.** Changing an offering after creation (including setting a bundle `active`, which V-OFF-8 allows only once every required slot group has a component), and creating or editing specifications, relationships, slots, charges and price rules have no AI tool. These are catalog design decisions made in the backoffice. The catalog assistant creates a bundle with required slot groups as `draft`, adds its components, then tells the operator to activate it at `/backend/cpq/offerings/<id>`.

### Customer lookups (from the core customers module)

`cpq.create_quote` needs the customer's entity id, and optionally a deal id. The quoting assistant finds them by name with read-only tools from the core `customers` module. They are not CPQ tools: they come from `@open-mercato/core`, keep their own permissions and are only allowlisted on the quoting assistant. No customer write tool is allowlisted.

| Tool | Permission | Use |
|---|---|---|
| `customers.list_companies` / `customers.get_company` | `customers.companies.view` | Find a B2B customer by name; its id is the `customerId` of the quote |
| `customers.list_people` / `customers.get_person` | `customers.people.view` | Find a B2C customer (person) by name |
| `customers.list_deals` / `customers.get_deal` | `customers.deals.view` | Find a deal to link the quote to (`dealId`) |

Without these the only lookup was `search.hybrid_search`, which needs a built search index.

The write tools that act on an existing quote also need `cpq.quotes.view`, because they read the quote through `GET /api/cpq/quotes/:quoteId` to build the preview card.

## How writes are gated

1. **Approval card.** The agent is write-capable with `mutationPolicy: 'confirm-required'` (same as the core customers and catalog agents). A write tool call never runs on its own: the runtime stores a pending action and shows a preview card (the new quote header, the new line, the line before and after, or the status change). The write runs only after the operator clicks **Confirm**. Pending actions expire after `AI_PENDING_ACTION_TTL_SECONDS` (default 15 minutes).
2. **Stale check.** On confirm the runtime reads the quote again. If anyone changed its status, revision or lines since the preview, the confirm is refused (412) and the agent has to propose the change again. For the same reason the agent proposes one write at a time: two cards opened together for the same quote share one version, so once the first is confirmed the second can no longer be confirmed. The chat does not show that 412 on the card, which just comes back; tell the agent the card did nothing and it proposes the write again. The chat keeps only the text of earlier messages, not tool results or card outcomes, so after you confirm a card write "next" (or "dalej"): the agent first reads the saved quote again, then proposes the next write.
3. **Fail closed outside the chat.** Each write tool refuses to run unless the call comes from an approved pending action (`approvedPendingActionId`, set only by the framework's pending-action executor). The MCP server runs tools directly without an approval card, so a write call from an MCP client is refused with "This write needs approval in the in-app AI chat; it cannot run over MCP" and nothing is written.
4. **Permissions twice.** The tool's permissions are checked before the call, and the CPQ route checks them again. Route mutation guards (approval rules, ARC checks) run exactly as for a manual edit.
5. **Tenant lock.** A tenant that wants no AI writes sets the agent to `read-only` in `/backend/config/ai-assistant/agents`. The write tools are then removed before the model sees them. Overrides can only make the agent stricter, never looser.

Every CPQ write tool is flagged destructive, so it always goes through the approval card, also when a tenant sets the agent to `destructive-confirm-required`. A tenant that wants no AI writes sets the agent to `read-only`.

Price phases (trials, promotions, ramps) work through the agent and MCP (product owner decision, PR #153 review): `cpq.get_quote` returns each phased recurring charge's `schedule` with a `label` per phase, `cpq.list_price_rules` the rules' month range and campaign dates, `cpq.list_price_adjustments` the negotiated prices behind them by name, and `cpq.set_line_price` sets a one price or a ramp deal on one target through the same atomic API as the quote's **Price dialog** (the **%** button on a line or a charge). One write at a time; after the operator confirms the card, the agent reads the quote again before the next write.

Not exposed as AI tools on purpose: converting a quote to an order, activating an order, ARC quote creation from a subscription, the per-row price adjustment routes (`POST` / `PATCH` / `DELETE /api/cpq/quotes/:quoteId/price-adjustments`; `cpq.set_line_price` covers create, change and remove through the target API), deleting quotes or lines, any pricing table edit, and any inventory edit other than the status change of `cpq.change_subscription_status`. Catalog edits are limited to the three catalog write tools above (no specifications, slots, charges or price rules). `POST` / `PUT /api/cpq/product-charges` (V-CHG-4 since xd-186 G-PT-7) therefore has no write tool on purpose.

## Catalog assistant

`cpq.catalog_assistant` (#128) helps catalog admins set up offerings and bundles: create an offering on an existing specification, and add or remove bundle components. It sees the catalog read tools and the three catalog write tools, nothing from quotes, inventory or orders. The quoting assistant does not get the catalog write tools, so a sales chat cannot change the catalog.

- It needs `cpq.offerings.manage`, so only catalog admins see it.
- Every write goes through the same approval card and fail-closed gate as the quote writes. The preview shows the specification and the new offering fields, or the bundle, slot and component being added or removed.
- Example: "Show the slots of bundle Fiber Home and add offering ONT as the default CPE component."

## Who can use it

- The quoting assistant needs `cpq.quotes.view`, the catalog assistant `cpq.offerings.manage`. The default CPQ roles have them.
- Each tool also needs its own permission (tables above). A user without `cpq.inventory.view` can open the agent, but inventory questions fail with a permission error. To draft quotes from the chat, the user also needs `customers.companies.view` (or `customers.people.view`) to find the customer.
- No new permissions were added. Nothing to sync.

## Try it

1. After installing or upgrading, run `yarn generate` (registers the agent and tools) and restart `yarn dev`.
2. Configure an AI provider, for example `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in `.env`.
3. Open **`/backend/config/ai-assistant/playground`**, pick **CPQ Quoting Assistant**, and try a starter suggestion (active offerings, price a configuration, explain a quote, renewals due, draft a quote).
   Multi-step quoting (customer, offering, attributes, price, quote, lines) works much better on a stronger model than the Haiku default. Set it for the CPQ agents only with `OM_AI_CPQ_MODEL` (for example a Claude Sonnet model id) in `.env`.
4. The topbar AI launcher (Cmd/Ctrl+L) lists the agent too, for users with `cpq.quotes.view`.

## MCP clients

The same tools are exposed by the MCP server (`yarn mcp:dev` for local clients with an API key, `yarn mcp:serve` for the web chat). An MCP client sees each `cpq.*` tool with its input schema and description. Read tools work as in the chat, with the permissions of the API key's user. Write tools are listed as not read-only, but a direct call is refused because there is no approval card outside the in-app chat.

## For developers

- Tool packs: `packages/cpq/src/modules/cpq/ai-tools/` (`catalog-pack`, `catalog-write-pack`, `pricing-pack`, `quotes-pack`, `price-adjustments-pack`, `inventory-pack`, `orders-pack`, shared helpers in `_shared.ts`). Price texts by name (targets, phases, resulting prices) come from `lib/priceTargetSummary.ts` and `lib/viewText.ts`, the same naming the UI uses.
- Agents: `packages/cpq/src/modules/cpq/ai-agents.ts`.
- Tests: `packages/cpq/src/modules/cpq/__tests__/ai-tools/`. They check each tool's input schema, the request it builds and the response mapping, that tool permissions equal the backing route's `requireFeatures` (read statically from the route file), the write gate, the preview and stale-check fingerprint, request bodies against the route validators, and that every `cpq.*` tool on the agent's allowlist exists.
- Adding a tool: wrap an existing documented route (it must export `openApi`) with `defineCpqApiTool`, copy the route's `requireFeatures` into `requiredFeatures`, add it to the agent's allowlist, add a case to `tools.test.ts`, and run `yarn generate`.
