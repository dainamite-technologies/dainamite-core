import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BillingApiClient, type Scope, type AccountSeed } from '../lib/billingApiClient'
import { billingItemCreateFields, mapSubscriptionItemsToBillingItems, type RejectedCharge } from '../lib/chargeMapper'
import { reportRefusedCharges } from '../lib/billingSyncProblems'
import type { CpqSubscriptionItem } from '../lib/chargeMapper'
import {
  buildAccountSeedValues,
  isUsableAccount,
  pickDefaultAccount,
  resolveLineBillStart,
  todayIsoDate,
  toIsoDate,
  type BillCycle,
} from '../lib/orderSetupResolution'
import type { AccountOverrides } from '../data/validators'
import type { CpqBillingOrderSetupService } from '../services/orderSetupService'
import { runConnectorEvent, type ConnectorEventHandler, type ConnectorRunContext } from '../lib/connectorRetry'
import { endedReason, loadCpqSubscription } from '../lib/cpqSubscriptionState'

const logger = createLogger('cpq_billing_connector')

/**
 * Subscriber: `cpq.subscription.activated` → billing onboarding.
 *
 * `@dainamite/cpq` emits this event when a new-sale order is activated
 * (`cpqOrderService.activateOrder`).
 *
 * Behaviour when fired (spec `2026-11-15-cpq-billing-connector-order-billing-setup`):
 *   1. Resolve the Billing Account:
 *      - the account a previous run of this event already used (idempotent
 *        re-fire), else
 *      - the operator's choice in the order billing setup (`existing` →
 *        that account if still usable; `new` → create with the operator's
 *        overrides), else
 *      - the newest active account of the customer in the order's currency,
 *        else create one. A new account's fields come from operator override
 *        → customer data on the event (sales order snapshot) → placeholder.
 *   2. Record the account on the setup row (`applied_at`) before creating
 *      items, so a retry after a partial failure reuses it.
 *   3. Create one Billing Item per charge. Bill start per line: operator
 *      override → CPQ service start → the order's default bill start →
 *      activation date. `source_ref` is the deterministic
 *      `cpq-<subId>-<subItemId>-<chargeType>` key (plus `-<N><m|y>` for a
 *      recurring charge not billed every 1 month), so a re-fired event hits
 *      billing's idempotency guard instead of duplicating items. A charge's
 *      own billing period and price phases go in the same create write; a
 *      charge billing cannot take (e.g. more than 12 phases) is refused and
 *      reported (`reportRefusedCharges`: log with names + notification), the item's other charges still bill.
 *
 * Never throws: a failure is retried on the connector's own
 * `cpq-billing-connector-retry` queue (`lib/connectorRetry.ts`), because a
 * throw would re-run every persistent subscriber of the event (workflow
 * triggers, business rules, webhooks). Safe to re-run after a partial
 * failure: the account is recorded on the setup row before items are
 * created, an account created by a failed run is reused by the retry
 * (`reuseCreatedSince`), and items dedupe on `source_ref`. A retry is
 * skipped (with an error for the operator) once CPQ shows the subscription
 * terminated, expired or superseded: the cancel already ran against no
 * items, so creating them now would bill an ended subscription.
 */

export const metadata = {
  event: 'cpq.subscription.activated',
  persistent: true,
  id: 'cpq-billing-connector:subscription-activated',
}

export type ActivatedPayload = {
  tenantId: string
  organizationId: string
  subscriptionId: string
  customerId: string
  /** 'company' | 'person'. Omitted → billing defaults to 'company'. */
  customerKind?: 'company' | 'person'
  currencyCode: string
  /** CPQ order id (`CpqOrderConfiguration.id`) — the key of the order billing setup. */
  sourceOrderId?: string
  /** Optional customer fields (CPQ: sales order snapshot) — used when present, otherwise placeholders. */
  customerName?: string
  invoiceEmail?: string
  invoiceLanguage?: string
  invoiceAddress?: Record<string, unknown>
  /** Optional bill cycle ("every N <unit> on <day>"); default every 1 month on day 1. */
  billCycle?: BillCycle | 'quarterly'
  billCycleInterval?: number
  billCycleDay?: string | number | null
  /** Optional first bill date; omitted → billing's first cycle day on or after today. */
  nextBillDate?: string
  taxId?: string | null
  items: CpqSubscriptionItem[]
  /** Activation date (`YYYY-MM-DD`) — the last fallback of every item's bill start. */
  activationDate?: string
}

/** The order billing setup fields the subscriber reads. */
export type AppliedSetup = {
  accountMode: 'existing' | 'new'
  billingAccountId?: string | null
  accountOverrides?: AccountOverrides | null
  defaultBillStartDate?: string | null
  lineBillStarts?: Record<string, string> | null
  appliedBillingAccountId?: string | null
}

export function buildAccountSeed(
  payload: ActivatedPayload,
  options: { overrides?: AccountOverrides | null } = {},
): AccountSeed {
  const { nextBillDate, ...values } = buildAccountSeedValues({
    defaults: payload,
    currencyCode: payload.currencyCode,
    overrides: options.overrides,
  })
  // Only an explicit date is sent; billing derives it from the cycle otherwise.
  return nextBillDate ? { ...values, nextBillDate: new Date(`${nextBillDate}T00:00:00Z`) } : values
}

export function itemBillStart(
  item: CpqSubscriptionItem,
  setup: AppliedSetup | null,
  activationDate: string,
): string {
  return resolveLineBillStart({
    orderLineId: item.orderLineId,
    serviceStartDate: item.startDate,
    setup,
    activationDate,
  })
}

type AccountPort = Pick<BillingApiClient, 'findAccountById' | 'findCandidateAccounts' | 'createAccount'>

/** Step 1 of the handler. Exported for tests; `billing` is a port so it can be faked. */
export async function resolveBillingAccount(params: {
  billing: AccountPort
  scope: Scope
  payload: ActivatedPayload
  setup: AppliedSetup | null
  /**
   * Retry only: when the run that failed may already have created an
   * account (the operator chose a new one, and the failure came before the
   * setup row recorded it), reuse the customer's newest active account in
   * the order currency created since this time instead of creating a second.
   */
  reuseCreatedSince?: Date | null
}): Promise<{ id: string; accountMode: 'existing' | 'new' }> {
  const { billing, scope, payload, setup, reuseCreatedSince } = params
  const target = { customerId: payload.customerId, currencyCode: payload.currencyCode }

  // Re-fired event: reuse what the first run created or picked.
  if (setup?.appliedBillingAccountId) {
    const applied = await billing.findAccountById(scope, setup.appliedBillingAccountId)
    if (applied) return { id: applied.id, accountMode: setup.accountMode }
  }

  if (setup?.accountMode === 'existing' && setup.billingAccountId) {
    const chosen = await billing.findAccountById(scope, setup.billingAccountId)
    if (isUsableAccount(chosen, target)) return { id: chosen.id, accountMode: 'existing' }
    logger.warn('Chosen billing account is no longer usable; falling back to defaults', {
      orderId: payload.sourceOrderId,
      billingAccountId: setup.billingAccountId,
    })
  }

  const create = async (overrides: AccountOverrides | null) => {
    if (reuseCreatedSince) {
      const since = reuseCreatedSince.getTime()
      const candidates = await billing.findCandidateAccounts(scope, payload.customerId, payload.currencyCode)
      const earlier = candidates.find((account) => new Date(account.createdAt).getTime() >= since)
      if (earlier) return { id: earlier.id, accountMode: 'new' as const }
    }
    const created = await billing.createAccount(scope, buildAccountSeed(payload, { overrides }))
    if (!created.id) throw new Error('[cpq-billing-connector] billing.accounts.create returned no id')
    return { id: created.id, accountMode: 'new' as const }
  }

  if (setup?.accountMode === 'new') return create(setup.accountOverrides ?? null)

  const candidates = await billing.findCandidateAccounts(scope, payload.customerId, payload.currencyCode)
  const reuse = pickDefaultAccount(candidates, target)
  if (reuse) return { id: reuse.id, accountMode: 'existing' }
  return create(null)
}

/**
 * The billing work of `cpq.subscription.activated`. Throws on failure (the
 * subscriber and the retry worker catch it). Exported for the seeds, which
 * run it inline during `mercato init`.
 */
export async function applySubscriptionActivated(
  container: AwilixContainer,
  payload: ActivatedPayload,
  ctx: ConnectorRunContext = {},
): Promise<void> {
  if (!payload?.tenantId || !payload.organizationId || !payload.customerId) {
    return
  }
  if (!payload.subscriptionId || !Array.isArray(payload.items) || payload.items.length === 0) {
    return
  }

  const billingApi = new BillingApiClient(container)
  const setupService = container.resolve('cpqBillingOrderSetupService') as CpqBillingOrderSetupService
  const scope: Scope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  }

  const setupRow = payload.sourceOrderId ? await setupService.findSetup(scope, payload.sourceOrderId) : null
  const setup: AppliedSetup | null = setupRow
    ? {
        accountMode: setupRow.accountMode,
        billingAccountId: setupRow.billingAccountId ?? null,
        accountOverrides: (setupRow.accountOverrides ?? {}) as AccountOverrides,
        defaultBillStartDate: toIsoDate(setupRow.defaultBillStartDate),
        lineBillStarts: setupRow.lineBillStarts ?? {},
        appliedBillingAccountId: setupRow.appliedBillingAccountId ?? null,
      }
    : null

  const activationDate = toIsoDate(payload.activationDate) ?? todayIsoDate()
  const billStartFor = (item: CpqSubscriptionItem) => itemBillStart(item, setup, activationDate)

  const account = await resolveBillingAccount({
    billing: billingApi,
    scope,
    payload,
    setup,
    reuseCreatedSince: ctx.retry?.firstAttemptAt ?? null,
  })

  if (payload.sourceOrderId) {
    await setupService.markApplied(scope, {
      orderId: payload.sourceOrderId,
      customerId: payload.customerId,
      currencyCode: payload.currencyCode,
      billingAccountId: account.id,
      accountMode: account.accountMode,
    })
  }

  const rejected: RejectedCharge[] = []
  const itemPayloads = mapSubscriptionItemsToBillingItems({
    subscriptionId: payload.subscriptionId,
    items: payload.items,
    billStartDate: activationDate,
    billStartDateFor: billStartFor,
    event: 'cpq.subscription.activated',
    rejectedOut: rejected,
  })
  // Review #1: refused charges are logged with names and notified.
  await reportRefusedCharges(container, scope, 'cpq.subscription.activated', rejected)

  // Bulk-create — one command for the whole subscription's charges
  // instead of one round-trip per charge. Idempotent per source_ref,
  // so a re-fired activation event is a no-op.
  await billingApi.bulkCreateItems(
    scope,
    itemPayloads.map((item) => ({
      billAccountId: account.id,
      ...billingItemCreateFields(item),
    })),
  )
}

/** Retry stale check: the subscription ended in CPQ before its activation reached billing. */
export async function activationStaleReason(container: AwilixContainer, payload: ActivatedPayload): Promise<string | null> {
  if (!payload?.tenantId || !payload.organizationId || !payload.subscriptionId) return null
  const loaded = await loadCpqSubscription(container, { tenantId: payload.tenantId, organizationId: payload.organizationId }, payload.subscriptionId)
  return endedReason(loaded)
}

export const subscriptionActivatedHandler: ConnectorEventHandler<ActivatedPayload> = {
  event: 'cpq.subscription.activated',
  apply: applySubscriptionActivated,
  staleReason: activationStaleReason,
  operatorFix:
    'Compare the CPQ subscription with the Billing Items on its billing account and create the missing items by hand, ' +
    'with an end date if the subscription has ended.',
}

export default async function handle(payload: ActivatedPayload): Promise<void> {
  await runConnectorEvent(subscriptionActivatedHandler, payload)
}
