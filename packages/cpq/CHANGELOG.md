# @dainamite/cpq

## 1.14.0

### Minor Changes

- bf6b6df: Billing: with "Waive the days after the grace" (`unfundedDaysPolicy: waive`) the grace days are charged, because the service was on, and only the lapsed days after them are waived; a payment that reactivates the account must cover one full period and the grace days. The start day is now the first grace day: 7 days from 24 Dec end on 30 Dec. A grace that already runs keeps its last day. No migration.

  CPQ: a subscription takes the status of its items. When all of them are suspended, paused or in grace, so is the subscription, and the list, its status filter and the header say so. Item actions work on suspended and paused subscriptions, and amend, renew and cancel on a subscription in grace. A data-only migration brings stored subscriptions in line: run `yarn mercato db migrate`.

  CPQ billing connector: for a lapsed account the Billing account card on the subscription shows "To reactivate", the full payment with the charged grace days, instead of the shortfall of the period alone.

## 1.13.0

### Minor Changes

- 3376a40: Every list searches the columns it shows. New in CPQ: specifications, offerings (their charges too), price rules, pricing tables and wizards. New in billing: `search` on `GET /api/billing/usage` and `GET /api/billing/run-outcomes` (there with `billRunId` or `billAccountId`, otherwise 400), and a search box on the items, usage, statements, bill runs and balance transactions of an account and on the outcomes of a bill run. Text matches word by word, in any order and without regard to accents ("perez carlos" finds "Carlos Pérez"), now also on invoices, payments and all CPQ lists. "v2" finds a version. An amount is found as the list shows it: "33,796" finds 33,796.32 in a currency shown without cents. No migration.

## 1.12.0

### Minor Changes

- 96cb0fb: Walix Iteration #5. Billing and CPQ order / quote / subscription lists search every visible column: names (account, customer), statuses and types by their label, dates and amounts; the transactions and statements lists have a search box. The Reservation panel has "Modify Period": it changes the last day of the grace an account is in now and the renewal grace of the following periods, and asks before a day that has already passed suspends the account (`POST /api/billing/accounts/{id}/funding/modify-grace`, event `billing.account.funding_grace_changed`, AI tool `billing.modify_grace`). The service period end setting (`next_day`: Dec 16 - Jan 16) applies to the back-office screens, not only to the documents. New `GET /api/billing/display-settings`. No migration.

## 1.11.1

### Patch Changes

- 0c2d677: Walix Iteration #4. The customer link on a billing account opens the customer page with the Billing and Inventory tabs (`people-v2` / `companies-v2`). The customer Billing and Inventory tabs have icons. `GET /api/billing/customers/{id}/summary` adds `attention[]` and the Needs attention card says why each account needs attention (grace until, lapsed since, shortfall, suspended lines, overdue). `POST /api/billing/accounts/{id}/reservation/increase` takes the optional `onShortfall: 'grace'` and `graceFrom`: without enough available money the increase is accepted, the wallet holds what it has and a funded account enters installation grace from `graceFrom`; releasing that increase ends the grace it started. Without `onShortfall` nothing changes.

## 1.11.0

### Minor Changes

- 16cb205: A subscription says how many of its items are in grace, suspended or paused when the subscription itself is not ("1 of 3 items in grace period"): next to the status on the subscription page and on the customer's Inventory tab. No API change.

## 1.10.2

### Patch Changes

- 512c16e: Saved views (Perspectives) of the CPQ lists keep their filters. The framework stores a view's filters only as an advanced-filter tree and drops the flat FilterBar values when it reads the view. `CpqListView` and the inventory subscriptions and assets tables now go through `CpqDataTable`, which saves the filters as that tree and maps it back when a view is picked, after a reload, and clears them for "No view". The filter form is unchanged; the active filters show as the framework's filter chips. A view whose tree the list cannot express (for example an OR) opens without filters and says so.

## 1.10.1

### Patch Changes

- 80f7fda: Walix iteration 2 UI findings: quote to order conversion and ARC quotes write the core customer snapshot (the core Sales order page names the person, the New orders widget shows the customer); status reasons show the label of `cpq.statusReasonCodes.<reasonCode>` when a module ships it; a subscription without a start date shows its activation day as the Start Date (display only, the stored start date is unchanged); dates on every CPQ screen follow the UI language.

  The expired subscription status reads "Expirado" in es, no longer "Vencido" (the word of the Billing account card's "Overdue").

## 1.10.0

### Minor Changes

- 42c2a8a: Walix iteration 2 (spec `2026-12-15-walix-iteration-2-feedback`, C1 to C4).

  - **Internal quotes.** `POST /api/cpq/quotes` accepts `internal: true` for a quote an order-entry flow creates in the background. The flag is stored (`cpq_quote_configurations.is_internal`, migration `Migration20261215100000_cpq_quote_internal`), mirrored into `SalesQuote.metadata.cpqInternal`, returned as `internal` and fixed after create; a clone is a standard quote. `GET /api/cpq/quotes` and `cpq.list_quotes` leave internal quotes out unless `includeInternal=true`. Order, subscription, asset and change-log reads return `sourceQuoteInternal`, and the pages hide the Source Quote link for it.
  - **Subscription list customer.** List rows of `GET /api/cpq/inventory/subscriptions` (and `/expiring`) carry `customerName` and `customerKind`; the Subscriptions table has a Customer column linking to the person or company.
  - **Change history.** Device details are grouped by asset: the device name once, then one `{attribute}: {value}` (or `{attribute}: {from} → {to}`) line per attribute.
  - **Card spot.** New injection spot `cpq.subscription.detail:cards` (`CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT` from `@dainamite/cpq/header-actions`), rendered after the subscription detail cards with context `{ recordId, record, reload }`.

  **Consumer action.** Run the migration. An app that uses internal quotes revokes `sales.quotes.view` from its operators: the core Sales quotes list cannot filter them out. App overrides of the i18n keys `...changeLog.fulfillmentInitialValue` / `...fulfillmentValue` move to `...fulfillmentAttributeValue` / `...fulfillmentAttributeChange`.

## 1.9.0

### Minor Changes

- 6b818a5: Initial Build feedback.

  - Customer name and link: order, quote, asset and subscription detail responses add `customerKind` next to `customerName`; the order and quote lists add `customerName` and `customerKind` per row and show a Customer column. Every page links the name to the person or company detail page.
  - Reference attributes: a line configuration may carry `_referenceLabels` (attribute key to label); CPQ views show the label instead of the stored id.
  - The order page's refresh also reloads the linked subscription card.
  - Device details captured at activation are written into the subscription's `created` change log entry (its initial definition) instead of a separate `fulfillment` entry. Later captures still get their own entry.
  - `CPQ_SUBSCRIPTION_HEADER_ACTIONS` gains `componentId` (`section:cpq.subscription.detail.header-actions`), `actionIds` (amend, renew, cancel) and `statusActionIds`, so a host can hide or replace the subscription page's buttons.
  - New CPQ settings, both off by default: `subscriptionNaming` (`'lines'` or `'code'`, name new subscriptions by their code) and `allowActivationBeforeOrderDate` (accept an activation date before the order date). Migration `Migration20261214100000_cpq_settings_naming_activation` adds the columns.

## 1.8.0

### Minor Changes

- 56e57c9: Walix manual-test findings.

  - Order and asset pages name a person customer (the order and asset GET responses add `customerName`, read from the customers module for companies and people alike) instead of showing the id.
  - An item added by an Amend or Renew is named after its offering, like on a new sale ("Walix Plus 900 Mbps", not the specification name).
  - A plan change keeps the loaned device: when an amend cancels the item a delivered or active device belongs to and adds a device of the same kind under the new plan's bundle, the device moves to the new item with its status, serial and billing (change log entry `move_asset`). A device swap under a kept bundle still returns the old device.
  - The subscription name follows a plan change: a removed item's name in the subscription name is replaced by the added item's name (operator-edited names stay).
  - The subscription change log shows option labels for device details (`valueLabel` / `previousValueLabel` on `fulfillment` entries) and renders device entries (added, taken back, kept).
  - A resume dated on or before the start of the stop in force ends it at once (it used to get an end date before its start, "Grace period from 11 Jan until 10 Jan"); such stored rows read "cancelled by the resume from ...".
  - New public entries `@dainamite/cpq/wizard` (`WizardRunner`, built-in step types and components, `defineWizardStepType`, step type registry and types) and `@dainamite/cpq/header-actions` (header action spots and helpers of every CPQ record page).
  - Wizard definitions: `POST /api/cpq/wizards` refuses a step type outside letters, digits, `_` and `-` (the rule of `defineWizardStepType`) with 400; `PUT` refuses it only for a step type the definition did not already store, so existing definitions keep saving.
  - Status actions take an optional structured `reasonCode` beside `reason` (kept as `statusReasonCode` on the rows, per scheduled change, in the change log and as `reasonCode` in `cpq.subscription_item.status_changed` and `cpq.subscription.terminated`).
  - Resume takes an opt-in `keepLaterStops: true`: it ends only the stop in force and keeps the stops scheduled after the resume date. The default is unchanged.
  - The wizard run page `/backend/cpq/wizards/<code>` uses the full content width.

## 1.7.0

### Minor Changes

- 36e12b7: Add two documented public entry points: `@dainamite/cpq/fulfillment` (fulfillment-time attribute helpers such as `activeFulfillmentAttributes`, `missingRequiredFulfillment`, `filledFulfillmentValues`, plus the refusal text helpers `activationDateErrorText` and `arcEffectiveDateErrorText` and their codes) and `@dainamite/cpq/fulfillment/editor` (the `FulfillmentValuesEditor` component, client only). Apps can now build their own activation or device-details screens on the same editor without deep imports. See the README section "Public entry points".
- 42e0cc8: Add the documented pricing-context key `quote_type` (`new`, `amend`, `renew`, `cancel`). CPQ merges it into the pricing configuration of every quote line (add line, update line, recalculate), so a price rule, a charge applicability condition or a pricing-table dimension can depend on the quote's type, for example `quote_type` not equals `new`. A quote context value or attribute named `quote_type` still wins, so existing configurations price as before. The price rule form names the key. See the README section "Pricing context".
- abdb3ad: Let app modules contribute wizard step types that the built-in wizard run page picks up. The wizard runner now renders each step through the UMES component handle `section:cpq.wizard.step.<type>`, so a module adds a step type with `defineWizardStepType({ type, component })` (from `@dainamite/cpq/modules/cpq/workflows/stepTypeOverrides`) in its generator-discovered `widgets/components.ts`. The handle can also wrap or replace a built-in step type. Types registered with `registerStepType` keep working as the fallback; the "unknown step type" notice names the handle.
- 35985a6: Make every record page's header action row a UMES component handle: `section:<spot id with ':' turned into '.'>` (`detailHeaderActionsComponentId(spotId)`), for example `section:cpq.order.detail.header-actions`. A module's `widgets/components.ts` can now hide or replace a built-in header button by its id with a `propsTransform` (`hideHeaderActions(...ids)`, `replaceHeaderAction(id, render)`), or wrap or replace the whole row. The CPQ order page publishes its handle and button ids in `CPQ_ORDER_HEADER_ACTIONS.componentId` and `CPQ_ORDER_HEADER_ACTIONS.actionIds` (`activate`, `cancel`, `view-sales-order`, `source-quote`). Without an override every row renders as before.
- 50b691e: Invoice lines can carry the CPQ charge name. CPQ now sends an optional `name` on each charge of the `cpq.subscription.activated` / `amended` / `renewed` payloads (the CPQ charge name, or several joined with " + "; absent when a contributing charge has no name), next to the unchanged generic `description`. The connector uses it as the Billing Item text (`Fibra 300 - Servicio mensual` instead of `Fibra 300 - Recurring charge`) when the new connector setting `invoice_line_charge_names` is on. The setting is off by default, so existing installations keep today's invoice text: turn it on with `yarn mercato cpq_billing_connector invoice-line-names --on [--tenant <id>]` or `setInvoiceLineChargeNames(container, true, { tenantId })`. Needs the Open Mercato `configs` module. Only Billing Items created after the switch change; `source_ref` keys stay the same.

## 1.6.1

### Patch Changes

- 50bf11e: Widen `@open-mercato/*` peer dependency ranges from `^0.9.0` to `>=0.9.0 <0.11.0` so apps on Open Mercato 0.10.x install without unmet-peer warnings.

## 1.6.0

### Minor Changes

- c56a7ad: Activate an order with an installation date (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 2, UC-C1).

  `POST /api/cpq/orders/{orderId}/activate` takes an optional body `{ activationDate?, activateSubscription? }`. `activationDate` (`YYYY-MM-DD`, default today UTC) replaces "today" everywhere the activation stamps a date: the order's `activatedAt`, the `cpq.subscription.activated` event's `activationDate` (so billing starts on the installation day), the new assets' `purchaseDate` and, with `activateSubscription`, the subscription's `activatedAt`. It may not be before the order date, and a day after today needs `allowFutureProcessingDates` in the CPQ settings; both refusals are 422 `cpq.order.activation_date_out_of_range` with `params { activationDate, orderDate, today, reason }`. `activateSubscription: true` (new sales only, ignored for amend / renew / cancel orders) also moves the new subscription and its items from pending to active in the same step. Mutation guards get `activationDate` in their payload when one is sent. An empty body, or no body, activates as before.

  The whole activation (subscription, items, assets, ARC changes, status moves) now runs in one database transaction: a refusal half-way activates nothing. Lifecycle events are still emitted after the commit.

  The order page's Activate button opens a dialog with the activation date (default today) and, for new sales, "Activate the subscription now". No migration.

- bb67ff8: Change the amend effective date at activation (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 4 follow-up, UC-C5).

  `@dainamite/cpq`:

  - `POST /api/cpq/orders/{orderId}/activate` accepts an optional `effectiveDate` (`YYYY-MM-DD` or `null`) for amend orders. It replaces the order's `arcEffectiveDate` for this activation and is stored on the order in the activation transaction; `null` clears it (the amendment takes effect on the activation day); omitted keeps the order's date, as before. A date that went stale between quote and activation no longer needs a cancelled order and a new quote.
  - The override is checked like the quote's date: 422 `cpq.arc.effective_date_out_of_range` with the same `reason` values (`before_processing_date`, `after_today`, `before_subscription_start`); a refusal activates nothing and keeps the order's date. It becomes the amendment change log's `effectiveAt`, the `cpq.subscription.amended` event's `effectiveDate`, and the `effectiveDate` of the mutation guard payload.
  - A non-null `effectiveDate` on an order that is not an amendment answers 400 (validation) before guards run.
  - The activation dialog of an amend order has an "Effective date" field, prefilled with the order's date (empty = the activation day) and sent only when changed; a date that has passed is pointed out.

  `@dainamite/cpq-billing-connector`:

  - The Billing tab hint "can be activated from" uses the same day as the activation guard: a dated amendment is compared on its effective date (the hint shows when that date is before billing starts, with its own message, `cpq_billing_connector.orderSetup.earliestEffectiveDate`), cancels and undated amendments still on today. `GET /api/cpq_billing_connector/order-setups/{orderId}` adds `effectiveDate` (amend orders with a date, otherwise null).
  - The guard's refusal of a dated amendment now says the date can be changed on the quote or when activating.

- 3818b1c: Amend with an effective date, and the performer on every change log (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 4, UC-C5).

  `@dainamite/cpq`:

  - An amend quote can carry an effective date: `effectiveDate` (`YYYY-MM-DD`) on `POST /api/cpq/quotes/from-subscription` (type `amend` only; another type answers 400), and the new `POST /api/cpq/quotes/{quoteId}/amend-meta` `{ effectiveDate: 'YYYY-MM-DD' | null }` (feature `cpq.arc.amend.manage`) to set or clear it on an editable amend quote. The date is copied to the order at conversion and returned as `arcEffectiveDate` on the quote and the order.
  - Bounds (CD2, CD3): not before today (no backdating; at activation, not before the activation date when that is later), not before the start date of a target subscription, and a day after today needs `allowFutureProcessingDates` in the CPQ settings. Refusals are 422 `cpq.arc.effective_date_out_of_range` with `params { effectiveDate, reason, processingDate?, today, subscriptionId?, subscriptionCode?, subscriptionStartDate? }`, `reason` `before_processing_date`, `after_today` or `before_subscription_start`. The date is checked when it is set and again when the order is activated; a refusal activates nothing.
  - At activation the chosen date becomes the amendment change log's `effectiveAt` (midnight UTC of that day) and the `cpq.subscription.amended` event's `effectiveDate`, so billing switches on that day. The subscription items are still replaced at activation. Without a date nothing changes: the amendment takes effect when the order is activated.
  - Every change log the activation writes (created, amend, renew, cancel, merge, device details) records the authenticated user in `performedByUserId` and the new `performedAt` (when it was performed). The change-log API adds `performedByName` and `performedByEmail`, and the subscription's Change History shows who did it and, for a later effective date, "Effective {date}".
  - The activate route tells mutation guards the amend effective date: payload `{ action: 'activate', orderId, activationDate?, effectiveDate? }`.
  - UI: the ARC drawer has an "Effective date" step for amend quotes; the quote banner and the activation dialog show when the amendment takes effect.
  - Migration `Migration20261210110000_cpq_arc_effective_date` (additive): `arc_effective_date` (date, null) on `cpq_quote_configurations` and `cpq_order_configurations`, `performed_at` (timestamptz, null) on `cpq_subscription_change_logs`.

  `@dainamite/cpq-billing-connector`:

  - The `activation-before-billing-start` guard compares the amend `effectiveDate` from the guard payload instead of today (CA2): a dated amendment is refused only when its effective date is before billing of a target subscription starts, and is allowed when the date is on or after it even if the order is activated earlier. Cancel orders and undated amendments are still checked against today. A refusal for a dated amendment carries `effectiveDate` in the body and says to choose a later effective date (new i18n key `cpq_billing_connector.errors.effectiveDateBeforeBillingStart`).

- 286a9be: Device details at installation (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 3, UC-C2).

  Product attributes accept `resolutionTime: 'fulfillment_time'` (only on assetizable specifications) and two new flags, `isUnique` and `isSearchable` (only on `fulfillment_time` attributes of type text, number, select, enum or reference). Fulfillment-time attributes are not asked at sale; they are filled for the device when it is installed. Refusals are 400 `cpq.attribute.fulfillment_time_not_assetizable` and `cpq.attribute.flags_not_supported`.

  `POST /api/cpq/orders/{orderId}/activate` takes `fulfillmentValues: { [orderLineId]: { [attributeKey]: value } }` for the assets a new sale creates. Values are checked against the attribute (type, options, checks), and a required fulfillment attribute without a value refuses the activation. The capture runs inside the activation transaction: a refusal activates nothing. New 422 codes: `cpq.asset.fulfillment_value_required`, `cpq.asset.fulfillment_value_invalid` and `cpq.asset.attribute_value_taken` (a unique value already held by a live asset; params name that asset and its subscription).

  `PUT /api/cpq/inventory/assets` accepts a `configuration` patch limited to fulfillment-time keys (`null` or an empty value clears an optional one), in one transaction with the other asset fields. Every capture writes a subscription change-log entry of the new type `fulfillment`.

  Unique and searchable values are indexed in the new table `cpq_asset_attribute_values` (migration `Migration20261210100000_cpq_fulfillment_attributes`, which also adds `is_unique` and `is_searchable` to `cpq_product_attributes`). A unique value is held only by pending, delivered or active assets; a returned, cancelled or deleted asset frees it. `GET /api/cpq/inventory/assets` filters by `attributeKey` and `attributeValue` (case-insensitive exact match), and `search` also matches searchable values; the AI tool `cpq.list_assets` takes the same filters.

  UI: the order's Activate dialog asks the device details per device line, the asset page shows a Device details section with an Edit dialog, the specification page offers the "Fulfillment-time (installation)" resolution with the Unique and Searchable options, and the subscription history shows the captures.

- 8926d90: CPQ settings and the subscription status schedule as of a date (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 1, UC-C10).

  New per-organization CPQ settings (`cpq_settings`, created with the defaults on first read): `allowFutureProcessingDates` (default off) and `statusScheduleTime` (`HH:MM` UTC, default `00:15`, the time of the existing daily status job). `GET /api/cpq/settings` (feature `cpq.settings.view`) and `PUT /api/cpq/settings` (feature `cpq.settings.manage`, both new and granted to admins); a new `statusScheduleTime` moves the organization's daily status job to that time (same schedule row, updated in place), and a scheduler refusal answers 422 `cpq.settings.schedule_rejected` with nothing saved. Settings page at `/backend/config/cpq`. AI tools `cpq.get_settings` and `cpq.update_settings` (approval card).

  New `POST /api/cpq/inventory/status-schedule/run { asOfDate? }` (feature `cpq.inventory.manage`, AI tool `cpq.run_status_schedule` with approval card) runs the daily status job now as of a day (default today, UTC) and returns `{ asOfDate, subscriptions, items }`. The CLI gets `mercato cpq status-schedule --run --as-of YYYY-MM-DD`. A day after today is refused with 422 `cpq.status_schedule.future_not_allowed` unless `allowFutureProcessingDates` is on. The daily job, and `status-schedule` without `--as-of`, behave as before.

  New migration `Migration20261210000000_cpq_settings` (additive). No other action needed: existing schedules keep `15 0 * * *` until an organization saves another time.

- 319eaf0: Injection spots for buttons in the header action row of every record page (`<module>.<entity>.detail:header-actions`).

  Open Mercato's `form-header:detail` spot renders below the header, so an injected button always got its own row. Now every CPQ and billing record page renders its header buttons through a new `DetailHeaderActions` component, which merges the page's own buttons with the widgets on the page's spot into one row. Order comes from `priority` in the injection table: higher renders further left, the page's built-in buttons use fixed priorities (500, 400, ...; Delete 100), a widget without a priority goes after them, and a "More actions" / "..." menu always stays last. Widgets get `context = { recordId, record, reload? }` and `data = record`.

  New spots, CPQ: `cpq.quote.detail`, `cpq.order.detail`, `cpq.subscription.detail`, `cpq.asset.detail`, `cpq.offering.detail`, `cpq.specification.detail`, `cpq.price_rule.detail`, `cpq.pricing_table.detail`, `cpq.wizard_definition.detail` (each `:header-actions`). Billing: `billing.account.detail`, `billing.invoice.detail`, `billing.item.detail`, `billing.payment.detail`, `billing.payment_import.detail`, `billing.bill_run.detail`, `billing.statement.detail`, `billing.topup.detail`, `billing.transaction.detail` (each `:header-actions`). Spot ids and built-in priorities: `lib/detailHeaderActions.ts` in each package and the README's "Header action spots" table.

  With nothing injected the pages render the same buttons in the same order as before. No migration.

### Patch Changes

- 532f183: Browser UI review fixes for prepaid funding and dated CPQ operations. Billing: the account forms no longer save an out-of-range renewal or installation grace (for example 30) as the organization default; the value is sent as entered and refused with a translated field error (new i18n key `billing.validation.grace_days_range`, also used by the settings page). The item page shows the VAT category label in the UI language instead of the code. The settings switches have accessible names. `GET /api/billing/transactions` returns `invoice_id` (additive). CPQ: the activation and device details dialogs announce the button text instead of the shortcut, and the activation dialog clears a server error when an input changes.
- 9652b1e: Fix parallel order activations failing with 500 `Internal error`. Subscription and asset codes (`SUB-YYYY-NNNNN`, `AST-YYYY-NNNNN`) were "count + 1", so two activations of one organization running at the same time picked the same code and the second one failed on the unique code constraint. The code allocation now takes a transaction-scoped advisory lock per organization, so concurrent activations get consecutive codes. No API or schema change, no migration.

## 1.5.0

### Minor Changes

- 65cc1a5: Catalog rule decisions of 2026-12-01 (XD-187, XD-223), plus a migration. Minor, like the catalog rules release: a few requests that used to succeed are now refused, and a removed relationship can be created again (see `packages/cpq/MIGRATION.md`).

  - V-OFF-8 also guards an active bundle: `DELETE /api/cpq/offering-components` (and `PUT` with `isActive: false`) refuses the last component of a required slot group of an `active` bundle offering, naming the group; `POST` / `PUT /api/cpq/bundle-slots` refuse a change that makes a group required while an active bundle offering of the specification has no component for it, listing the offerings by name (`details` per offering). 400 `{ error: 'V-OFF-8: ...', code: 'V-OFF-8' }`. Draft bundles are not affected.
  - `PUT /api/cpq/bundle-slots { isActive: false }` is refused only when another active required slot keeps the group required and an active bundle loses its only component of the group ("Switching off slot ..."). `DELETE /api/cpq/product-offerings` refuses an offering that is the last component of a required group of an active bundle, naming the bundle and the group.
  - A slot group's minimum is read from its first slot by `sortOrder`, `createdAt`, `id` in V-OFF-8 and V-QBUN-1, no longer by row order.
  - V-SPEC-5: `specType` is also fixed while a slot of another bundle targets the specification.
  - V-REL-3: `parent_child` together with `excludes` for the same pair (either direction) is a conflict, like `requires` with `excludes`.
  - A removed relationship can be created again: `Migration20261201100000_cpq_product_relationships_partial_unique` turns `cpq_product_relationships_unique` into a partial unique index over live rows. A live duplicate still answers 409 `RELATIONSHIP_EXISTS`. Run `yarn mercato db migrate`.
  - `POST /api/cpq/quotes/{id}/status` validates `targetStatus` against the CPQ quote statuses: an unknown value answers 400 Validation error instead of 409.
  - `cpq.remove_bundle_component` and the catalog assistant explain the V-OFF-8 refusal.

- 3a02375: Translated catalog rule errors, a lock for the bundle completeness rule, and no more native browser dialogs in the CPQ backoffice (XD-187, XD-223).

  - Additive API change: every catalog rule refusal (`V-REL-1..5`, `V-OFF-2..8`, `V-SPEC-5`, `RELATIONSHIP_EXISTS`, `SPEC_NOT_FOUND`) now carries structured `params` (names of the offerings, slot group, slot and specifications, counts) next to the unchanged English `error`; the V-OFF-3..5 `details` entries carry their own `params`. `V-OFF-7` now answers with `code: 'V-OFF-7'` and `params` like the other rules. `V-SPEC-5` names the offerings, own slots and bundles that block a `specType` change (at most 10 per kind) next to the counts. Existing clients that read `error` see no change except the longer V-SPEC-5 message.
  - The specification, offering, relationship, bundle slot and component screens show these errors in the operator's language (en, pl, de, es) as a plain sentence without the rule code in front (the API `error` keeps it), falling back to the server text for anything unknown.
  - V-OFF-8 checks are serialized per bundle specification: component add / delete / switch-off, slot create / update / switch-off / delete, offering delete and bundle activation take a Postgres transaction-scoped advisory lock on the bundle specification before they check, always in lock order (a set that grows while waiting is extended in order or the transaction restarts; 409 `CATALOG_BUSY` after 3 attempts, nothing written). Two concurrent removals of a required group's last two components, or deletes of their child offerings, can no longer both pass. The offering delete and the component add also lock the child offering's row, so a component cannot be added to an offering that is being deleted.
  - Behaviour: a component whose child offering is deleted no longer counts for V-OFF-8, so deleting the children of a required group of an active bundle one by one is refused at the last one, and such a component no longer lets a bundle become active. Deleting a bundle slot runs V-OFF-8 too (`reason: slot_delete`). `POST /offering-components` with a missing or deleted child offering answers 400 `CHILD_OFFERING_NOT_FOUND` (was 404). `DELETE` with a non-UUID id answers 400 instead of 500.
  - Deep-import signature change (see MIGRATION.md): `checkValueType` / `checkNumberConstraints` (`@dainamite/cpq/modules/cpq/services/catalogRuleChecks`, reachable through the package's wildcard exports) return `ValueCheckFailure | null` instead of `string | null`.
  - The bundle slot edit form has an Active toggle (switching a slot off was only possible through the API); a refused switch-off shows the translated V-OFF-8 message.
  - Behaviour: every confirmation in the CPQ backoffice (specification, offering, pricing table and subscription pages) uses the framework confirm dialog (Escape cancels, Cmd/Ctrl+Enter confirms) instead of `window.confirm`; refused deletes on the specification and offering detail pages now show their error instead of failing silently, and the offering and specification list pages show the translated reason of a refused row or bulk delete (generic message for anything without a known rule code). V-OFF-7 names the offering and specification types with the editors' labels.

  The ARC 409 for a subscription with another ARC quote in progress now names that quote by its number (`existingQuoteNumber` added to the body, the message no longer contains the quote id), and the subscription page dialog shows the translated title with the number.

  Deleting a product offering now also soft-deletes the bundle components that point at it as their child (they used to stay live behind the deleted child), and bundle activation locks the bundle row before the specification locks, like every other V-OFF-8 writer.

  New 400s: `DELETE /product-specifications` refuses a specification in use with `SPEC_IN_USE` (live offerings, own bundle slots, slots of other bundles that target it, or active inventory built on it; XD-187), where it used to soft-delete it unconditionally. `DELETE /bundle-slots` on a slot that still holds active components answers `code: 'SLOT_HAS_COMPONENTS'` with `params` (slot, component and bundle offering names) instead of the plain English `Cannot delete slot with active offering components`; components behind a deleted bundle or child offering no longer block it. Both are translated in the backoffice. The offering and specification detail headers show the stored name and lifecycle status, so a refused activation no longer shows the offering as active.

  Deleting a subscription now also soft-deletes its items and assets, and `SPEC_IN_USE` counts inventory only under a live subscription (items and assets of a deleted subscription blocked the delete forever). V-QBUN-3 is coded (`code`, `params.bundleName`) and, for a line whose offering was deleted, says so and names the offering; the backoffice translates it. New migration: `spec_id` indexes on subscription items and assets. Rows left live by earlier deletes (components behind deleted child offerings, items / assets of deleted subscriptions) are cleaned up by the separate data migration `Migration20261202120000_cpq_orphaned_rows_cleanup`; every rule ignores them either way. Lifecycle and quote / order status badges show translated labels, and the specification delete confirmation matches the `SPEC_IN_USE` rule.

  A quote line whose offering was deleted gets the validation error `OFFERING_DELETED` naming the offering (was `Offering <id> not found`), translated in the backoffice; adding an item for an unknown offering answers 404 `Offering not found` without the id. Deleting a subscription no longer takes along an asset that moved to another subscription (ARC merge) but kept a source item id.

- 4e5ef77: Catalog writes enforce the XD-187 / XD-223 rules that were only specified. Minor, not patch: requests that used to succeed are now refused, so API clients and import scripts must send valid catalog data (see `packages/cpq/MIGRATION.md`).

  - `POST` / `PUT /api/cpq/product-relationships`: V-REL-1 (source differs from target), V-REL-2 (no circular `parent_child` chain), V-REL-3 (no `requires` with `excludes` for the same pair, `excludes` in both directions), V-REL-4 / V-REL-5 (cardinality bounds), and both specifications must exist in the organization (`SPEC_NOT_FOUND`). A duplicate answers 409 `RELATIONSHIP_EXISTS` instead of 500.
  - `POST` / `PUT /api/cpq/product-offerings`: V-OFF-2 (specification not switched off or deprecated), V-OFF-3..5 (design-time values: required values, type, options, number constraints, `filter_options` dependencies; `details` lists each attribute), V-OFF-6 (`catalogOfferId` belongs to the specification's product), V-OFF-8 (a bundle offering becomes `active` only with a component in every required slot group).
  - `PUT /api/cpq/product-specifications`: V-SPEC-5 (`specType` cannot change once the specification has offerings or bundle slots).
  - Errors answer 400 (409 for duplicates) with `{ error: '<code>: ...', code, details? }`, never 500. On update a rule runs only when a field it checks changes, so stored rows stay editable.
  - The design-time editors show only active attributes, pick `multi-select` values from the options and load pricing-table options; `GET /api/cpq/attribute-options` takes `specId` as well as `productId`.
  - New DI service `cpqCatalogRulesService`; `cpqBundleService` gains `requiredSlotGroupsWithoutComponents` and `assertBundleCanBeActive`.

- 21ea7f5: Inactive and soft-deleted pricing tables no longer price: such a charge is flagged `pricingUnavailable` and left out of totals, the quote line turns incomplete with V-LINE-2, and the transitions to with_customer / accepted, conversion and activation refuse with 422 `PRICING_UNAVAILABLE` (`POST /api/cpq/quotes/price` lists it in `pricingErrors`); product charges can no longer be saved with a changed pricing table that is deleted (400 V-CHG-4). See MIGRATION.md.

### Patch Changes

- c0dc5d2: ARC log subscribers read the fields the subscription events really carry (effective date, term, item counts, merged subscription id) instead of fields removed when the payloads were reshaped for billing; log lines no longer print `undefined`.
- 57bbc22: V-LINE errors and `PRICING_UNAVAILABLE` refusals are shown in the operator's language. Additive API fields: quote validation errors V-LINE-1 / V-LINE-2 carry `code` (and V-LINE-2 `params: { chargeName, chargeCode }`) next to the unchanged English `message`; the 422 `PRICING_UNAVAILABLE` body carries a stable `hint` (`restore_and_recalculate`, `back_to_ready`, `cancel_order`) next to its English `message`, and each `errors[]` entry has `code: 'V-LINE-2'`. The wizard Review step no longer finishes when the status change is refused: it shows the reason and keeps the button usable.
- 1d93f45: New-quote customer picker no longer prints the customer's raw UUID under the name and email (display rule: names, not ids). Search by id still works.
- 1d99ece: Deleting a subscription (or a subscription item) in the CPQ inventory now ends its billing. After the soft delete CPQ emits `cpq.subscription.terminated`, effective today: whole subscription for a subscription delete, item-level for an item delete. The billing connector ends the Billing Items as for a terminate (`bill_end_date` = yesterday; items already ending earlier stay as they are). Before, a delete emitted nothing and billing kept invoicing the deleted subscription.
- ea1375c: CPQ DELETE routes (specifications, offerings, attributes, charges, relationships, bundle slots, offering components, pricing tables and entries, price rules, wizards, inventory subscriptions, items and assets) answer 400 instead of 500 when the request has no JSON body, and also accept the id as `?id=`.
- bee769c: Translate the remaining raw texts on the inventory and ARC screens. Asset types, charge types, the ARC drawer step, ARC quote types and cancellation reasons now show translated labels. The customer "Inventory" tab label is translated (`cpq.widgets.customerInventory.tab`). Configuration cards on assets, subscription items and order lines hide internal keys such as `offeringName` and name each key by its specification attribute (option values as their labels). The customer tab shows the billing cycle as a label and the linked subscription by name, and the subscription change log shows term dates in the UI locale and a merged-into subscription by name instead of a shortened id.
- 5fab11c: Data clean-up migration `Migration20261202120000_cpq_orphaned_rows_cleanup`: soft-deletes the rows that deletes before 2026-12-02 left live behind a deleted parent, the same rows the delete takes along today. Bundle components whose child offering is deleted; assets of a deleted subscription, assets without a subscription on a live item of one, and the live items of a deleted subscription. Each row gets its parent's `deleted_at`, only within the parent's organization and tenant; an asset an ARC merge moved to another subscription and assets with no `subscription_id` of their own on an item deleted on its own are left alone (an asset whose own subscription is deleted is taken whatever its item). Idempotent and irreversible (`down()` is a no-op). Run `yarn mercato db migrate`; no schema or API change.
- c931291: CPQ writes to core `SalesQuote` / `SalesOrder` rows (quote create, ARC quote from a subscription, attaching a target subscription, every priced quote write and status change, conversion, order activation and status changes) now clear the cached core Sales list pages (`GET /api/sales/quotes`, `/api/sales/orders` and their line lists, `ENABLE_CRUD_API_CACHE`). Before, a CPQ quote or converted order stayed missing or stale there until the cache TTL. No consumer action needed.

## 1.4.0

### Minor Changes

- 4e267df: Billing period per recurring charge and subscription status actions (spec 2026-11-26 line period & status, D5 + D6).

  - Product charges get `billingPeriodUnit` (`month` | `year`) and `billingPeriodInterval` (default every 1 month; migration `Migration20261126100000_cpq_charge_billing_period`). The price is per that period; the offering charge editor and catalog show it ("480,000 / year"). Only MRC charges can have a non-monthly period (V-CHG-2).
  - Billing period limit (V-CHG-3): up to every 24 months, 36, 48 or 60 months (whole years), or up to every 5 years, the periods billing can bill. Create and update answer 400 otherwise, also an update that sends only the unit or only the interval (checked on the resulting charge).
  - Resolved charges carry `billingPeriod` (absent = monthly); quote, order and subscription item charges inherit it. MRC totals and deal value use the monthly equivalent; charge tables show the price per period and the monthly equivalent.
  - `cpq.subscription.activated` and ARC `addedItems` / `changedItems` emit one recurring charge per distinct period, priced per period, with `billingPeriod` (omitted for every 1 month).
  - New statuses `paused` and `grace` for subscriptions and items (XD-215 state machine updated). New `POST /api/cpq/inventory/subscriptions/actions` pauses, suspends, puts in grace, resumes or terminates a whole subscription or one item, with dates, charge behaviour and reason (migration `Migration20261126110000_cpq_inventory_status_periods`).
  - New events `cpq.subscription_item.status_changed` and `cpq.subscription.terminated`, emitted after commit. The legacy status route now runs these moves as actions, so suspend / terminate from the inventory reach billing.
  - Effective dates: an action dated after today is scheduled (`scheduledStatuses` on the subscription and its items; the status changes on that day) and billing gets the event at once. The response carries `effect` (`now` | `scheduled` | `dates_only`). A resume dated on or before a scheduled stop cancels it; the `cpq.subscription_item.status_changed` event lists it in `cancelledScheduled`. A subscription or item that ends (terminate, ARC cancel, ARC item cancel, merge renew, expiry) drops its scheduled changes. Refusals are 409 with a `code` (`action_not_allowed`, `subscription_not_running`, `nothing_to_resume`).
  - Daily worker `cpq:apply-scheduled-statuses` (queue `cpq-inventory-status-schedule`, scheduled per organization at 00:15 UTC) applies the changes whose date has come and resumes stops whose end date passed, with a change-log entry and the same events. **Upgrade step:** new tenants get the schedule from `setup.ts`; for existing tenants run `yarn mercato cpq status-schedule` once (add `--run` to apply due changes at once).
  - New AI tool `cpq.change_subscription_status` (approval card in the operator's language), allowlisted on the quoting assistant. Inventory detail page gets status action dialogs.
  - `cpq.subscription.activated`: an order without a customer snapshot (e.g. created through the API) now names its customer from the customer record (`customerName`), never by id.

- fa36b6b: Manual pricing flexibility (spec `2026-11-26-cpq-manual-pricing-flexibility`):

  - Line-level **Set price** and **Amount off** for the line's recurring or one-time total (`chargeTypeFilter` required, `CHARGE_TYPE_REQUIRED` otherwise), spread over the line's charges in proportion to their standard totals (cent remainder to the largest charge; all charges at 0 → first charge). On a bundle parent it sets the bundle total.
  - Charge-level adjustments still win; a line Set price is then spread over the remaining charges so the line total equals the typed price.
  - **Set charge total** on volume and tiered charges.
  - Any manual price may exceed standard: `ABOVE_STANDARD` is no longer raised (the code stays in the error enum for stored errors). Uplifts show as a negative discount with an "Above standard" badge.
  - The line row's % icon is now an **Adjust price** button; the dialog previews standard → new price and depth.

- 336bfed: One Price dialog per quote line, and one atomic write per adjustment target (spec 2026-11-27 CPQ / billing phases UX feedback, items 1 to 8).

  - **API**: `PUT /api/cpq/quotes/{quoteId}/price-adjustments/target` replaces every adjustment on one target (whole line
    recurring / one-time / all charges, or one charge) in one undoable command (`cpq.quote_price_adjustment.replace_target`):
    phases back to back from month 1 (with `regular` gaps), then the price after them, or one price. Unchanged rows keep
    their id, author and date (`then.name` is optional and preserved). An empty PUT also removes the rows of a charge that
    has left the line. `POST …/target/preview` prices the same body without a write and reports overlaps and
    `MERGED_PHASES_TOO_MANY` in `errors`.
  - **Merged phase limit**: billing takes at most 12 price phases per item, so a write that would leave a charge of the
    line with more than 12 merged phases (all the line's price changes together) answers 422 `MERGED_PHASES_TOO_MANY`
    (per-row POST / PATCH and the target PUT).
    The per-row POST / PATCH / DELETE are unchanged.
  - **Reads** (additive): list items carry `createdByName` / `createdByEmail`; the list's `reasons[]` carry `active`
    (every dictionary entry is listed so stored rows read by name; only active ones can be picked);
    `GET /api/cpq/orders/{orderId}` returns `priceAdjustments` (the source quote's, read-only, with `reasonLabel`).
  - **AI / MCP tools**: new write tool `cpq.set_line_price` sets one price or a ramp deal on one target through the
    target API. It previews first (proposes nothing on a conflict or pricing error), then shows an approval card by name
    (quote, customer, line, every phase with its resulting price, deal value change, reason, warnings); a direct MCP
    call without the card is refused. Allowlisted on `cpq.quoting_assistant`. New read tool
    `cpq.list_price_adjustments` lists every target by name with its phases (month ranges, names, resulting prices),
    reason and author. `cpq.get_quote` now labels each `schedule[]` phase (`label`). Cards, results and refusals are in
    the operator's language. Run `yarn generate` to register the tools.
  - **UI**: a wide Price dialog (current prices with "Priced by", Applies to, One price / Price phases with Regular price
    steps and a Then row, suggested phase names, live preview, one save) opened by one icon-only **%** button on the line
    and on each charge; the separate Phases dialog and buttons are gone. The quote panel shows one row per target with
    author names; the order's Line items tab shows the same table read-only (spot `data-table:cpq.order_price_adjustments`).
  - No schema change, no migration.

- c700d47: Price phases: trials, promotions and ramp deals (spec `2026-11-26-billing-price-phases-ramp-deals`, Phase 2):

  - Manual price adjustments on recurring prices accept a month range (`fromMonth` / `toMonth`) and an optional `phaseName`. Phases price MRC only (`PHASE_RECURRING_ONLY`), never overlap on one target (`ADJUSTMENT_OVERLAP`), and never pass the line term (`PHASE_PAST_TERM`).
  - Price rules get an optional month range (`from_month` / `to_month`) and campaign dates (`valid_from` / `valid_until`); migration `Migration20261127100000_cpq_price_phases`. Rules outside their campaign are skipped at pricing time; a line already priced with a rule keeps it.
  - The waterfall runs per month segment. A phased charge carries `schedule` (months → standard / offer price, source rule | manual | list); its own price and the MRC totals are the regular price, the deal value sums the schedule over the term, and `hasTimeBasedAdjustments` is set.
  - Quote UI: **Phases** editor on a line and on a recurring charge (months / years, Free / Set price / % off / Amount off), the schedule in the charge breakdown and on the subscription item, month range fields in the adjustment dialog; rule form month range and campaign dates.
  - Order lines and subscription items keep the schedule. The activation event and ARC `addedItems` / `changedItems` recurring charges carry `phases` (contract C2): MRC charges of one billing period merged (union of boundaries, prices summed), each `{ name, months, priceType: 'fixed', value }`, `unitPrice` = regular price. ARC mirror lines stay `LINE_NOT_ELIGIBLE` and re-price at the regular price (D8).

## 1.3.0

### Minor Changes

- aa79996: Devices on ARC quotes (#126). Amend, Renew and Cancel quotes show the subscription's devices (assets) as unpriced lines under their bundle, so they can be kept, returned or swapped; removed devices are returned at activation. A device added on an ARC quote creates only an asset, like a new sale. Billing now receives a device's own charges (new sale and ARC add), stops billing returned devices, and re-rates items whose recurring price changed on an Amend or Renew (`changedItems`).
- b80fcbd: Catalog AI tools (#128): `cpq.create_offering`, `cpq.add_bundle_component` and `cpq.remove_bundle_component`, available only to the new `cpq.catalog_assistant` agent for catalog admins (`cpq.offerings.manage`). Every write goes through the approval card; the quoting assistant cannot change the catalog. Run `yarn generate` after upgrading.
- feea38b: Component-only offerings (#133). Offerings get `isSellable` (TMF620): when false, the offering can only be quoted as a bundle component. Adding it as a top-level quote line returns 422 `V-QLINE-1`, and conversion to an order re-checks it. Specifications get `defaultOfferingSellable`, which pre-fills the flag on new offerings. The quote "Add Offering" picker, the wizard offering step and `cpq.list_offerings` can filter on it. Bundle default expansion now skips child offerings that are not lifecycle-active. Run `yarn mercato db migrate` after upgrading.
- 28daa65: The CPQ Quoting Assistant can now find the customer of a quote: the read-only core tools `customers.list_companies`, `customers.get_company`, `customers.list_people`, `customers.get_person`, `customers.list_deals` and `customers.get_deal` are on its allowlist, and the prompt tells it to use them for the `customerId` and `dealId` of `cpq.create_quote`. Before, drafting a quote from the chat needed a built search index. New starter suggestion "Draft a quote". Run `yarn generate` after upgrading.

  Fix: `GET /api/cpq/quotes?search=` answered 500 for every search (it ran `ilike` on uuid columns). It now matches the quote number (case-insensitive substring) or an exact quote, sales quote or customer id, so the agent can find "QUOTE-20261123-00003".

### Patch Changes

- a4df5a5: Renewal billing: `cpq.subscription.renewed` now carries `removedSubscriptionItemIds`, and the billing connector ends the Billing Items of those items (and devices) the day before the new term starts. Before, items dropped at renewal kept billing. The renewal term extension now moves `bill_end_date` only for items that run to the old term end, so items ended earlier by an amendment, a cancellation or an operator are no longer revived.
- b3916fd: CPQ Quoting and Catalog assistants propose one write at a time. Two approval cards for the same quote shared one record version, so after the first was confirmed the second was refused as stale (412) and the chat showed the card again with no error.

  They also re-read the saved quote when the operator continues after a confirmed card. The chat history holds only message text, so the agent used to call its own earlier prices unverified and try to create the quote again.

- 6e7e95c: Merge renewal keeps the bundle hierarchy: carried-over components stay under their cloned bundle item instead of becoming top-level items. Before, later Amend and Renew quotes on the merged subscription saw the components as standalone items.

## 1.2.0

### Minor Changes

- a09cdee: Bundles can be set up and quoted end to end (#122, #123, #124, #125).

  - `POST /api/cpq/product-offerings`: `offeringType` is optional and defaults to the specification's `specType`. Sending a type that does not match still returns 400 `V-OFF-7`. The admin create forms show the type read-only.
  - A bundle component that was removed can be added again. Migration `Migration20261117120000_cpq_offering_components_partial_unique` turns `cpq_off_comp_unique` into a partial unique index over live rows; run `yarn mercato db migrate`. `POST /api/cpq/offering-components` and `POST /api/cpq/bundle-slots` return 404 for an unknown offering, slot or specification and 409 `V-COMP-5` for a concurrent duplicate, instead of 500.
  - `POST /api/cpq/quotes/{quoteId}/items` accepts `expandBundleDefaults: true`. For a bundle offering it adds each active default component as a child line (recursively, capped at each slot group's maximum), with the bundle's term and dates and, per attribute, the bundle line's value for the same code or the attribute's default. Without the flag nothing changes. The admin quote page, the wizard steps and the `cpq.add_quote_line` AI tool send it; the tool now also requires `cpq.offerings.view`.
  - Quote-time bundle rules V-QBUN-1..3: a bundle line whose required slot group is short (or over its maximum) is incomplete and its error names the slot; a child line that is not a component of its bundle (and not a `parent_child` add-on) is flagged. `validationResult.errors` may contain `type: 'bundle_slot'` entries with `slotGroup` / `slotName`.
  - **Behaviour change:** `POST /api/cpq/orders` returns 422 `BUNDLE_INCOMPLETE` (with the V-QBUN `errors`) for a quote whose stored validation has bundle-slot errors. Other invalid states convert as before. Slot rules skip Cancel quotes and bundles mirrored unchanged from a subscription.
  - A valid line for an offering with no charge definitions (e.g. included equipment) is now configured. When an offering has charges but none applies, the line stays incomplete with `V-LINE-1` (`type: 'charge'`) instead of an unexplained "incomplete".

## 1.1.0

### Minor Changes

- dc9a79d: `POST /api/cpq/orders/:orderId/activate` now runs the framework mutation guards before activating (resource kind `cpq.order`, operation `update`, payload `{ action: 'activate', orderId }`). A blocking guard's status and body are returned as-is (typically 422). After-success callbacks run once the activation commits. The route now exports `openApi`. `POST /api/cpq/orders/:orderId/status` runs the same guards: a transition to `active` carries `{ action: 'activate', orderId, targetStatus }`, so it cannot bypass an activation rule, and other transitions carry `action: 'transition'`. This is a new extension hook (minor). With no guard registered, behaviour is unchanged.

## 1.0.1

### Patch Changes

- ca49e24: CPQ now writes sales and catalog records through the owning module instead of editing them directly.

  - Deleting a CPQ quote (`DELETE /api/cpq/quotes/{quoteId}`) removes the underlying sales quote and its lines with the sales module's `sales.quotes.delete` command. Sales events, the audit log entry (with undo) and search/index cleanup now run. The sales quote is removed the way the sales module removes quotes (not just flagged as deleted); the CPQ quote and its line configurations are still soft-deleted. The response is unchanged.
  - Creating a product specification without a `productId` (`POST /api/cpq/product-specifications`) creates the catalog product with the catalog module's `catalog.products.create` command, so catalog events, audit log and indexing run. Reusing an existing product by handle or SKU works as before.
  - Undoing the delete from the audit log restores the whole CPQ quote: the sales quote comes back through the sales undo, and a CPQ command interceptor restores the CPQ configuration and the lines deleted with it. A redo of the delete, or deleting the quote in the sales module, now also soft-deletes the CPQ quote instead of leaving it pointing at a missing sales quote. Deleting a sales quote whose CPQ quote is accepted, rejected or cancelled is refused with 409 everywhere, as the CPQ route already did, so an accepted amend or cancel quote can no longer lose its CPQ configuration before its order is activated. Run `yarn generate` after upgrading.
  - Errors raised by those commands (for example 403 scope, 409 duplicate) are returned with their own status instead of a generic 500.

- 86c3ed4: - **Date columns everywhere in CPQ are handled as the `YYYY-MM-DD` strings MikroORM returns.** After the quote line fix, the same change covers subscriptions (`startDate`, `currentTermStart`, `currentTermEnd`), assets (`purchaseDate`, `deliveryDate`), order lines, ARC target subscriptions (`newTermStart`, `newTermEnd`) and merge renewals. Writes go through one helper, so renewals, amendments and edits of these dates store a valid date column value. No migration.
  - **400 instead of 500 without an organization.** Every CPQ route now answers `400 Organization context is required` when the caller has no selected organization (an API key created without one, a superadmin viewing all organizations). Before, the request reached the database with an empty organization id and failed with 500.
  - **Customer data is decrypted when a quote is created.** `POST /api/cpq/quotes` returned the customer name encrypted, and the quote's customer snapshot and `customer_domain` context were built from encrypted values. The customer is now read through the decryption helper.

## 1.0.0

### Major Changes

- 478c144: First stable release: `1.0.0`. No code or API changes against `@dainamite/billing@0.22.0` and `@dainamite/cpq@0.8.0`.

  From now on the packages follow semver in the 1.x line: new features bump the minor version, fixes bump the patch version, and only breaking changes bump the major version. Upgrade by changing your range to `^1.0.0`.

### Minor Changes

- 9370e52: CPQ now works with the Open Mercato AI assistant, in the in-app AI chat and for MCP clients.

  - **24 AI tools** (`ai-tools.ts`), each a thin wrapper over an existing CPQ REST route, so they use the same permissions, tenant scoping and validation as the API. Read tools: offerings, specifications and their attributes, bundle trees, configurable attributes for an offering, price calculation (`cpq.calculate_price`), offering combination validation, price rules, quotes with lines and totals, subscriptions, assets, a customer's installed base, expiring subscriptions, subscription change log, and orders.
  - **4 write tools**: create a draft quote, add a configured line, update a line, submit a quote for approval. They run only after the operator confirms the preview card in the AI chat. A direct call, for example from an MCP client, is refused and nothing is written.
  - **CPQ Quoting Assistant** agent (`cpq.quoting_assistant`, needs `cpq.quotes.view`). It knows the CPQ concepts, always prices through the calculate-price API instead of guessing, and asks before any write. A tenant can lock it to read-only in `/backend/config/ai-assistant/agents`.
  - **New required peer dependency (breaking)**: `@open-mercato/ai-assistant` `^0.9.0`, and the `ai_assistant` module must be enabled. It ships in the 1.0.0 major. See `MIGRATION.md`.

  No new permissions and no migrations. After upgrading, run `yarn generate` and restart the app. Try it at `/backend/config/ai-assistant/playground`. Details: `manuals/cpq-ai-agent.md`.

### Patch Changes

- d31e4fa: Declare the customer inventory features in `acl.ts`: `cpq.inventory.view` and `cpq.inventory.manage`. Routes and the admin and employee roles already used them, but they were never declared, so they could not be assigned to other roles in the RBAC UI.

  `GET /api/cpq/inventory/subscriptions/expiring` now requires `cpq.inventory.view`. It used to require `cpq.inventory.expiring.view`, a feature that was retired, so no role could call the endpoint.

  For existing tenants, run `yarn mercato auth sync-role-acls --tenant <id>` after the upgrade.

- c49d3f6: API fixes:

  - **Quote lines with a start date no longer fail.** `CpqQuoteLineConfiguration.startDate` / `endDate` are `type: 'date'` columns, which MikroORM reads back as `YYYY-MM-DD` strings. Code called `.toISOString()` on them and assigned `Date` objects, so recalculating or reading a quote with a dated line returned 500, and editing a dated line (term, start or end) failed. Order activation also created the subscription without the quote line's start date. The properties are now typed as strings and all reads go through one helper. No migration.

  - **Updates no longer reset fields you did not send.** The update schemas for specifications, offerings, relationships, attributes, charges, price rules, pricing tables, pricing table entries and wizards filled in create-time defaults. A `PUT` with only `{ id, isActive }`, such as the price rule active toggle in the admin UI, reset `sortOrder` to 0. Other partial updates could reset `offeringType`, `lifecycleStatus`, `designTimeValues` and similar fields. Updates now change only the fields in the request.
  - **Inventory routes return 404** instead of 500 when a subscription, subscription item or asset does not exist. Subscription and asset status transitions keep their 409 for invalid transitions.
  - **`PUT /api/cpq/product-offerings` checks V-OFF-7** when `specId` or `offeringType` changes: the offering type must match the specification type, as on create.
  - **`GET /api/cpq/quotes/attributes`** answers 400 for malformed `configuration` JSON instead of 500.
  - `POST /api/cpq/offering-components` and `/api/cpq/bundle-slots` no longer return raw internal error messages in 500 responses.

## 0.8.0

### Minor Changes

- a4fb34b: Billing setup on the CPQ order: choose the billing account and set the bill start per line before activation.

  **`@dainamite/cpq`**

  - **New injection spot `cpq.order.detail:tabs`** on the CPQ order detail page. Widgets with `kind: 'tab'` become tabs next to "Line items". With nothing injected the page renders exactly as before. Context: `{ orderId, salesOrderId, cpqStatus, customerId, currencyCode, quoteType }`; `data` is the order API result.
  - **Richer `cpq.subscription.activated` payload** (additive, all optional): `customerName`, `customerKind`, `invoiceEmail` and `invoiceAddress` from the sales order snapshot (decrypted), plus `items[].orderLineId` and `items[].startDate`. Declared in `events.ts` `payloadSchema`.
  - **`cpqOrderService.getOrderCustomerFields(orderId, scope)`**: the same customer fields, for add-ons that need them before activation.
  - **ARC events** (`cpq.subscription.amended` / `renewed`): `addedItems[].orderLineId` and `addedItems[].startDate` (additive), matched from the change log's quote line to the order line built from it.

  **`@dainamite/cpq-billing-connector`**

  - **Billing tab on CPQ orders.** Use an existing billing account (only active accounts of the customer in the order's currency) or create a new one prefilled from the customer, with every field editable. One default bill start for the order ("on activation" by default), changeable per line.
  - **No more junk accounts.** A new account takes the customer's name, email and billing address instead of `Customer <uuid>`, `billing+<id>@invalid.local` and `TBD`. Placeholders are only a last resort.
  - **Bill start per line:** line override → CPQ service start → order default → activation date. A new account's first bill date is the earliest bill start.
  - **Amend / renew orders:** the Billing tab sets the bill start of the **added** lines only (fallback: the effective date for amend, the new term start for renew). They always bill to the subscription's existing account. `renewed` / `amended` lock the setup once applied. Cancel orders show "nothing to bill". Multi-subscription (merge) renewals are not covered: `cpq.subscription.merged` carries no added items.
  - **Fix:** activation never reuses an inactive account or one in another currency (it used to take the customer's first account). `cpq.subscription.amended` adds items to the subscription's own account.
  - **API:** `GET` / `PUT /api/cpq_billing_connector/order-setups/:orderId` (undoable command `cpq_billing_connector.order_setup.save`). **ACL:** `cpq_billing_connector.order_setup.view` / `.manage` (admin: both; employee: view).
  - **Migration** `Migration20261115000000_cpq_billing_connector_order_setups` (the connector's first table). Run `yarn mercato db migrate`, then `yarn generate`.
  - New peer dependencies: `@open-mercato/ui`, `next`, `react`, `react-dom` (the connector now ships UI).

## 0.7.0

### Minor Changes

- d86651d: CPQ UI in English, Spanish, German and Polish.

  - **Dictionaries.** New `i18n/{en,es,de,pl}.json` (1218 keys). CPQ previously shipped no dictionaries, so every screen rendered English in every locale.
  - **Every UI string is translatable.** Hard-coded labels in quotes, orders, the quote wizard, specifications, offerings, inventory, price rules, pricing tables, wizard definitions, shared components and the injected widgets now go through `t()`. English text is unchanged.
  - **Own generic labels.** `cpq.common.*` replaces borrowed `common.*` keys that only some unrelated modules shipped (`common.inactive` existed nowhere).
  - **Sales tabs translated.** The quote / order tabs on sales documents use i18n keys as `groupLabel`. The customer "Inventory" tab stays English (legacy customer pages render `groupLabel` verbatim).
  - **Row-action messages are noun-free** (`Delete selected items ({count})?`), because a spliced entity noun can't be grammatical in ES / DE / PL. `useCpqRowActions({ entityName })` is now optional and deprecated.
  - **API change for direct importers:** `parsePricingTableXlsx` / `commitImportDiff` take a required `t` argument, and `StatusPath`'s `ariaLabel` is optional.
  - **Guardrails:** tests fail on a missing or orphaned key, a dropped `{placeholder}`, or a new hard-coded UI string.

  No migration. After upgrading run `yarn generate` so the app picks up the dictionaries.

## 0.6.0

### Minor Changes

- adcb50f: Negotiated prices on quotes (manual price adjustments) with a price waterfall.

  - New table `cpq_quote_price_adjustments` and column
    `cpq_quote_configurations.pricing_revision` (migration
    `Migration20261110213052`). **Upgrade steps for existing tenants (required):**
    `yarn mercato db migrate`, then `yarn mercato cpq seed-price-adjustments`
    (rollout toggle + reason dictionary) and `yarn mercato auth sync-role-acls`
    (`cpq.quotes.adjust_price` grant). Without them writes return `403` and the
    UI hides the actions. New tenants get all three at initialization.
  - Reps with `cpq.quotes.manage` + `cpq.quotes.adjust_price` can override a
    charge's unit price, take an amount off a charge or give a percentage on a
    charge or line (`/api/cpq/quotes/{quoteId}/price-adjustments`, plus a
    no-write `preview`). Adjustments are permanent, never exceed the standard
    price, never compound, and lock once the quote leaves New / Incomplete /
    Ready. Rollout toggle `cpq.manual_price_adjustments` (seeded on) and reason
    dictionary `cpq.price_adjustment_reason`.
  - Charges gain additive `listUnitPrice`, `listTotalPrice`, `standardUnitPrice`,
    `standardTotalPrice` and `adjustmentErrors`; adjustment entries gain
    `origin: 'rule' | 'manual'`. `pricingSummary` gains list / standard totals,
    rule and manual discount totals, deal value, discount depth and
    `snapshotHash`; `QuoteResult` gains `pricingRevision`. `discountTotal` is
    unchanged.
  - New events `cpq.quote.pricing_changed` and `cpq.quote.status_changed`
    (after commit, with the pricing snapshot) for project approval workflows.
  - Order conversion copies stored prices and returns `422 ADJUSTMENT_INVALID`
    when a stored adjustment is invalid. `POST /api/cpq/quotes/price` accepts
    `includeWaterfall` and never applies negotiated prices.
  - Quote, order and subscription pages show List / Offer prices and the
    waterfall; the quote page adds the adjustment dialog and panel.

- 8d57b1b: Harden quote pricing ahead of manual price adjustments.

  - `POST /api/cpq/quotes/{quoteId}/recalculate` now requires `cpq.quotes.manage`
    (was `cpq.quotes.view`), and a saved recalculation (`save: true`) on an
    accepted, rejected or cancelled quote returns `409`. Integrations that
    recalculate with a view-only API key must be granted `cpq.quotes.manage`.
  - Amend quotes no longer re-price items the operator does not touch: mirror
    lines keep the subscription's stored price until their configuration,
    quantity, term, dates or usage estimates change.
  - Status transitions, line add / update / remove, saved recalculations and
    quote-to-order conversion run every registered mutation guard
    (resource kinds `cpq.quote` and `cpq.quote_line`), so projects can enforce
    approvals. No behaviour change when no guard is registered.

## 0.5.0

### Minor Changes

- d7ce539: Require Open Mercato `0.9.0`. Peer ranges move from `^0.6.7` to `^0.9.0` for
  `@open-mercato/core`, `shared`, `ui`, `events` and `queue`, and the MikroORM
  peers from `^7.1.5` to `^7.1.14`. Consumers on Open Mercato `0.6.x`–`0.8.x`
  must upgrade before taking these versions.

  `@dainamite/cpq` and `@dainamite/billing` now peer on `@tanstack/react-table`
  `^9.0.0` (was `^8.0.0 || ^9.0.0`): Open Mercato 0.7 moved its `DataTable` to
  TanStack Table v9, and list pages now import `LegacyColumnDef` from
  `@tanstack/react-table/legacy`, which v8 does not have.

  `@dainamite/cpq` also fixes CPQ quote and order API routes answering `500`
  instead of the service's typed status (e.g. `404 Quote not found`). Next
  bundles the package once per server layer and the DI container is shared, so
  the route could catch a `QuotingError` / `OrderError` from the other copy of
  the class and `instanceof` failed. Both classes now carry a `Symbol.for`
  brand; new `isQuotingError` / `isOrderError` guards are exported alongside
  them and should be used instead of `instanceof` in route handlers.

## 0.4.0

### Minor Changes

- 8834b8b: Require Open Mercato `0.6.7`. Peer ranges move from `^0.6.0` to `^0.6.7` for
  `@open-mercato/core`, `shared`, `ui`, `events` and `queue`, and the MikroORM
  peers from `^7.0.0` to `^7.1.5` (7.1 split the SQL layer into
  `@mikro-orm/sql`, so a shared 7.1 instance is required).

  No package source changes — this only narrows the supported framework range.
  Consumers on Open Mercato `0.6.0`–`0.6.6` must upgrade before taking these
  versions.

  Note for consumers running commands with a system identity (`ctx.auth: null`):
  `0.6.7` hardened `ensureTenantScope` / `ensureOrganizationScope`. Those calls
  are still no-ops with `auth: null`, but an unscoped organization command now
  logs a warning and will throw `403` if `OM_ENFORCE_ORG_SCOPE_STRICT=true`.

## 0.3.0

### Minor Changes

- f111f9d: Add `mercato cpq seed` — a one-command loader for a minimal, neutral CPQ test catalog (a configurable product with a Specification, an Offering, and a fixed monthly charge) into a single tenant.

  - **Idempotent**: every row is matched by a stable `DEMO-CPQ-*` code/sku, so re-running is a no-op rather than a duplicate. The charge find-or-create keys on `(offering_id, code)` to match the DB uniqueness constraint.
  - **Scope**: resolves the primary organization created by `mercato init` when no `--tenant`/`--org` flag is given.
  - **`--reset`**: clears the seed's own rows before re-seeding.

  The seed is intentionally generic so it ships with the package; rich, vertical demo catalogs continue to live in app-level `demo_<x>` modules + `mercato demo_tenants seed`. Pairs with `mercato billing seed` (`@dainamite/billing`) and the consumer-side `yarn dainamite-cpq-test` / `yarn dainamite-test` aliases.

### Patch Changes

- 2261dfa: XD-289: ship `xlsx` as a runtime dependency so the pricing-table detail page works out of the box on fresh `create-mercato-app` scaffolds.

  `xlsx` was previously declared only in `peerDependencies` (alongside the rest of the React / MikroORM / `@open-mercato/*` peer set). That works in this monorepo because the root `package.json` already lists `xlsx`, but it broke for external consumers: installing `@dainamite/cpq` into a vanilla `create-mercato-app` project did not pull `xlsx` into `node_modules`, and the very first `yarn dev` after `yarn add @dainamite/cpq` crashed every page with

  ```
  Module not found: Can't resolve 'xlsx'
  > 1 | import * as XLSX from "xlsx";
      | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  @dainamite/cpq/dist/modules/cpq/backend/cpq/pricing/[id]/xlsxExport.js
  @dainamite/cpq/dist/modules/cpq/backend/cpq/pricing/[id]/xlsxImport.js
  ```

  (The pricing-table `[id]/page.tsx` statically imports both files, so Next.js
  bundles them for Client SSR and Client Browser regardless of which route the
  visitor actually opens — a single broken import takes down `/login` and the
  whole backend.)

  The peer-dependency rule from SPEC-001 ("never `dependencies` for sibling
  `@dainamite/*` / `@open-mercato/*`") exists to keep React, MikroORM, Next.js,
  and the rest of the framework as a single shared instance. `xlsx` is a
  CPQ-internal leaf library (used only by `pricing/[id]/xlsxExport.ts` and
  `xlsxImport.ts`); it has no decorator/context/hook contract that breaks under
  duplication, so promoting it to `dependencies` is safe and matches how leaf
  libs are normally distributed on npm.

  Consumers no longer need to `yarn add xlsx` after installing `@dainamite/cpq`.
  The package-isolation test (`__tests__/package-isolation.test.ts`) was updated
  in the same change so its allow-list comment mentions both `peerDependencies`
  and `dependencies` instead of just peers.

## 0.2.2

### Patch Changes

- 73650dc: Add MIT license for first public release.

  Switching `packages/cpq/package.json` `license` field from `UNLICENSED` (carry-over from the private era) to `MIT`, and shipping a `packages/cpq/LICENSE` file with the full license text. This matches the `@open-mercato/*` ecosystem and removes the "UNLICENSED" badge that public npm shows on packages without a recognized OSI license.

  No code or API changes — purely a licensing/metadata clarification ahead of the first publish to https://www.npmjs.com/package/@dainamite/cpq.

- 7b09790: Switch publish target from GitHub Packages to public npm.js.

  Initial publish attempts as `@dainamite/cpq` on GitHub Packages failed
  with `403 Forbidden — installation does not exist`: scope `@dainamite`
  on GitHub belongs to a different (unrelated) "DAInamite" organization
  based in Berlin. Switching to public npm.js, where the `@dainamite`
  scope is free, lets us keep the brand without renaming everything to
  `@dainamite-technologies/cpq`.

  Open Mercato itself publishes to public npm.js
  (`@open-mercato/core`, etc.), so this is also more consistent with the
  upstream ecosystem and matches the L2 model from SPEC-001.

  For consumers: install with plain `yarn add @dainamite/cpq` — no
  `.npmrc` auth setup needed.

## 0.2.1

### Patch Changes

- e44dfd1: Fix `repository.url` in package.json to point at
  `dainamite-technologies/dainamite-core` (was `dainamite/dainamite-core`).
  GitHub Packages requires the URL to match the publishing repo;
  mismatch returns `403 Forbidden — installation does not exist`.
  This blocked the inaugural publish of 0.2.0.

## 0.2.0

### Minor Changes

- 41c8b6d: Initial release of `@dainamite/cpq` as a standalone package.

  Configure-Price-Quote engine for Open Mercato: configurable product
  attributes, multi-charge pricing tables, guided quoting wizards,
  customer inventory & subscription tracking, ARC (Amend / Renew / Cancel)
  flows, quote → order → activation pipeline.

  This is the first release shipped from the dainamite-core monorepo as
  `@dainamite/cpq` on GitHub Packages. Source previously lived in
  `src/modules/cpq/` (in-tree, `from: '@app'`); now consumed via
  `peerDependencies` and registered as `{ id: 'cpq', from: '@dainamite/cpq' }`.

  Requires (peerDependencies): `@open-mercato/core ^0.5.0`,
  `@open-mercato/events ^0.5.0`, `@open-mercato/shared ^0.5.0`,
  `@open-mercato/ui ^0.5.0`, `@mikro-orm/core ^6.6.0`,
  `@mikro-orm/postgresql ^6.6.0`, `awilix ^12.0.0`, `next ^16.0.0`,
  `react ^19.0.0`, `react-dom ^19.0.0`, `zod ^4.0.0`, `bcryptjs ^3.0.0`,
  `lucide-react ^0.400.0`.

  Required Open Mercato modules (declared in `metadata.requires`):
  `auth`, `directory`, `catalog`, `sales`, `customers`, `dictionaries`.

### Patch Changes

- 8868606: Refresh README to reflect post-extraction state. Removes outdated
  "scaffold only" warning, documents install + register flow, lists
  required Open Mercato modules, and links to the package-isolation
  guard test.
