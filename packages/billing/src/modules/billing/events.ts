import { createModuleEvents } from '@open-mercato/shared/modules/events'

/**
 * Billing module events.
 *
 * Emission contract:
 *   - `billing.invoice.posted` fires once per posted draft AFTER the post
 *     transaction commits (series number, issue/due dates assigned, status
 *     `posted` in `billing_invoices`). The PDF may not be frozen yet: the
 *     post enqueues the freeze on a queue worker, and a consumer that needs
 *     the file calls `getInvoicePdf`, which renders and freezes it on demand.
 *     Consumed by the auto-send subscriber, accounting bridges, analytics.
 *   - `billing.invoice.sent` / `billing.invoice.send_failed` fire once per
 *     email delivery attempt (Spec B), manual or automatic.
 *   - `billing.invoice.line_posted` fires once per line on a posted invoice
 *     so analytics can aggregate without scanning invoice lines directly.
 *   - `billing.run.completed` fires once per REAL Bill Run (manual, retry,
 *     scheduled, and the one-account run behind prepaid statement generation,
 *     `commands/statements.ts`, which reports `triggeredBy: 'manual'`) AFTER its last chunk commits (`lib/billRunEngine.ts`).
 *     Payload `{ billRunId, tenantId, organizationId, status, mode: 'real',
 *     triggeredBy, asOfDate (YYYY-MM-DD), parentRunId, summary }`; `status` is
 *     `completed` or `partial_failure` (also when every account failed), and
 *     `summary` is the run's summary (`accounts_processed`, `drafts_created`,
 *     `accounts_failed`, ...). Test and dry runs do not emit it (they change
 *     no billing state); a run stopped by an error ends `failed` (with
 *     `summary.error`, keeping the chunks it committed) and emits nothing, a
 *     run skipped by its precheck leaves no run row and emits nothing, and
 *     the stale-run reaper marks rows `failed` without emitting it. Useful for "did the
 *     nightly run go OK?" alerts.
 *     It is a broadcast domain event (`clientBroadcast`, so the factory
 *     passes the payload's tenant / organization as trusted scope): tenant
 *     workflow triggers and business rules can react to it, not only code
 *     subscribers. Every generated prepaid statement emits it too, with
 *     `triggeredBy: 'manual'`, so it cannot be told apart from an operator's
 *     manual run. A consumer that only wants scheduled runs (a nightly-run
 *     alert) MUST filter on `triggeredBy === 'schedule'`.
 *
 * CRUD events (`billing.<entity>.<action>`) are emitted by the data engine
 * from the commands' `emitCrudSideEffects({ events: { module: 'billing',
 * entity } })`. Only the (entity, action) pairs a command actually emits are
 * declared — `__tests__/events.test.ts` fails when a command emits one that
 * is missing here (the data engine would log "Emitting undeclared event").
 */
const events = [
  // ─── CRUD (commands/*.ts) ────────────────────────────────────
  { id: 'billing.account.created', label: 'Billing Account Created', entity: 'account', category: 'crud' },
  { id: 'billing.account.updated', label: 'Billing Account Updated', entity: 'account', category: 'crud' },
  { id: 'billing.account.deleted', label: 'Billing Account Deleted', entity: 'account', category: 'crud' },
  { id: 'billing.item.created', label: 'Billing Item Created', entity: 'item', category: 'crud' },
  { id: 'billing.item.updated', label: 'Billing Item Updated', entity: 'item', category: 'crud' },
  { id: 'billing.item.deleted', label: 'Billing Item Deleted', entity: 'item', category: 'crud' },
  // Line status periods (L §4.3): paused / suspended / grace, dated.
  { id: 'billing.item_status_period.created', label: 'Billing Line Status Period Created', entity: 'item_status_period', category: 'crud' },
  { id: 'billing.item_status_period.updated', label: 'Billing Line Status Period Updated', entity: 'item_status_period', category: 'crud' },
  { id: 'billing.item_status_period.deleted', label: 'Billing Line Status Period Deleted', entity: 'item_status_period', category: 'crud' },
  {
    // One per usage upload, on the same high-throughput path as
    // `billing.usage.rated` — excluded from workflow triggers for the same
    // reason (see Open Question #2).
    id: 'billing.usage.created',
    label: 'Billing Usage Record Created',
    entity: 'usage',
    category: 'crud',
    excludeFromTriggers: true,
  },
  { id: 'billing.transaction.created', label: 'Billing Balance Transaction Created', entity: 'transaction', category: 'crud' },
  { id: 'billing.topup.created', label: 'Billing Top-up Created', entity: 'topup', category: 'crud' },
  // ─── Lifecycle ───────────────────────────────────────────────
  {
    id: 'billing.invoice.posted',
    label: 'Billing Invoice Posted',
    entity: 'invoice',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.invoice.sent',
    label: 'Billing Invoice Sent',
    entity: 'invoice',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.invoice.send_failed',
    label: 'Billing Invoice Send Failed',
    entity: 'invoice',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  // ─── Payments (Spec C) ───────────────────────────────────────
  { id: 'billing.payment.created', label: 'Billing Payment Created', entity: 'payment', category: 'lifecycle' },
  { id: 'billing.payment.allocated', label: 'Billing Payment Allocated', entity: 'payment', category: 'lifecycle' },
  { id: 'billing.payment.unallocated', label: 'Billing Payment Unallocated', entity: 'payment', category: 'lifecycle' },
  {
    id: 'billing.payment.converted_to_topup',
    label: 'Billing Payment Converted to Top-up',
    entity: 'payment',
    category: 'lifecycle',
  },
  {
    id: 'billing.payment_import.completed',
    label: 'Billing Payment Import Completed',
    entity: 'payment_import',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  { id: 'billing.invoice.paid', label: 'Billing Invoice Paid', entity: 'invoice', category: 'lifecycle', clientBroadcast: true },
  // ─── Corrective documents (Spec D) ───────────────────────────
  { id: 'billing.credit_memo.posted', label: 'Billing Credit Memo Posted', entity: 'credit_memo', category: 'lifecycle', clientBroadcast: true },
  { id: 'billing.debit_memo.posted', label: 'Billing Debit Memo Posted', entity: 'debit_memo', category: 'lifecycle', clientBroadcast: true },
  { id: 'billing.invoice.credited', label: 'Billing Invoice Credited', entity: 'invoice', category: 'lifecycle', clientBroadcast: true },
  {
    id: 'billing.invoice.partially_paid',
    label: 'Billing Invoice Partially Paid',
    entity: 'invoice',
    category: 'lifecycle',
  },
  {
    id: 'billing.invoice.line_posted',
    label: 'Billing Invoice Line Posted',
    entity: 'invoice_line',
    category: 'lifecycle',
  },
  {
    id: 'billing.run.completed',
    label: 'Bill Run Completed',
    entity: 'bill_run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  // Spec F — a test / dry run and its test invoices were deleted.
  {
    id: 'billing.run.deleted',
    label: 'Bill Run Deleted',
    entity: 'bill_run',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  // ─── Prepaid balance billing (SPEC-002) ──────────────────────
  {
    id: 'billing.balance.topped_up',
    label: 'Balance Topped Up',
    entity: 'balance',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.balance.low',
    label: 'Balance Low',
    entity: 'balance',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.balance.exhausted',
    label: 'Balance Exhausted',
    entity: 'balance',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    // Per-debit signal — useful for a live balance UI but potentially
    // high-volume, so excluded from workflow triggers (see Open Question #2).
    id: 'billing.usage.rated',
    label: 'Usage Rated',
    entity: 'transaction',
    category: 'lifecycle',
    excludeFromTriggers: true,
  },
  {
    id: 'billing.statement.generated',
    label: 'Consumption Statement Generated',
    entity: 'statement',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.credit.over_limit',
    label: 'Credit Over Limit',
    entity: 'credit',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.credit.near_limit',
    label: 'Credit Near Limit',
    entity: 'credit',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  // ─── Funded prepaid (spec 2026-12-10, UC-B3) ─────────────────
  // Emitted after the commit of the decision that caused them (a close, a
  // wallet payment, a funding check), once per transition. Billing never
  // suspends a line: a consumer (CPQ status actions, an app subscriber)
  // maps these to its own actions. Payloads carry `tenantId`,
  // `organizationId` and `accountId` (see `lib/fundingState.ts`).
  {
    id: 'billing.account.funding_grace_started',
    label: 'Account Funding Grace Started',
    entity: 'account',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  // An operator moved the last day of the running grace. Payload:
  // `previousGraceUntil`, `graceUntil`, `unfundedFrom`, `userId`. When the new
  // day has already passed, `funding_lapsed` (or `funding_restored`) follows.
  {
    id: 'billing.account.funding_grace_changed',
    label: 'Account Funding Grace Changed',
    entity: 'account',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.account.funding_restored',
    label: 'Account Funding Restored',
    entity: 'account',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  {
    id: 'billing.account.funding_lapsed',
    label: 'Account Funding Lapsed',
    entity: 'account',
    category: 'lifecycle',
    clientBroadcast: true,
  },
  // UC-B4 (rule 21): a payment reactivated a lapsed account with a new cycle
  // day. Payload: `restoredOn`, `billCycleDay`, `nextBillDate`,
  // `unfundedFrom`, and `waivedFrom` / `waivedTo` (the lapsed
  // days after the grace) with the `waive` policy, when there are any.
  {
    id: 'billing.account.funding_reactivated',
    label: 'Account Funding Reactivated',
    entity: 'account',
    category: 'lifecycle',
    clientBroadcast: true,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'billing',
  events,
})

export const emitBillingEvent = eventsConfig.emit
export type BillingEventId = (typeof events)[number]['id']

export default eventsConfig
