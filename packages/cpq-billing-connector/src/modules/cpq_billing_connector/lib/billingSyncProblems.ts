import type { AwilixContainer } from 'awilix'
import type { Scope } from './billingApiClient'
import type { ChargeRejectionReason, CpqChargeBillingPeriod, RejectedCharge } from './chargeMapper'
import type { CpqItemStatus } from './itemStatus'

/**
 * Review #1 / #2: what billing could not take, made visible.
 *
 * When billing refuses a CPQ charge (`mapCharge`) or a status change cannot be
 * recorded (another status already starts in that range), the event itself
 * still succeeds (a retry could never pass). Before this, the only trace was a
 * `console.error` with ids. Now the connector:
 *   - logs the problem with names (customer, subscription, product, charge);
 *   - sends an in-app notification (`notifications.ts`) to every user with
 *     `cpq.inventory.manage`, worded in plain language and linked to the CPQ
 *     subscription. The `groupKey` makes a replayed event refresh the same
 *     notification instead of adding another.
 *
 * Names come from CPQ (`cpqInventoryService`, a peer), best effort: when a
 * name cannot be read the notification uses a translated placeholder, never
 * an id. Everything here is best effort and never fails the event.
 */

export const CHARGE_REFUSED_NOTIFICATION = 'cpq_billing_connector.charge_refused'
export const STATUS_NOT_APPLIED_NOTIFICATION = 'cpq_billing_connector.status_not_applied'
/** Users who act on CPQ subscriptions get these notifications. */
export const SYNC_PROBLEM_FEATURE = 'cpq.inventory.manage'

export type ChargeRefusedProblem = RejectedCharge & {
  kind: 'charge_refused'
  /** Charge period (recurring), for naming the CPQ charges behind it. */
  billingPeriod?: CpqChargeBillingPeriod
  /** ARC re-rate: billing keeps the item on its previous price. */
  rerate?: boolean
}

export type StatusNotAppliedProblem = {
  kind: 'status_not_applied'
  subscriptionId: string
  /** CPQ subscription items whose billing items kept their other status. */
  subscriptionItemIds: string[]
  requestedStatus: Exclude<CpqItemStatus, 'active'>
  fromDate: string
}

export type BillingSyncProblem = ChargeRefusedProblem | StatusNotAppliedProblem

type StoredCharge = { chargeName?: unknown; chargeType?: unknown; billingPeriod?: unknown }
type CpqItemNode = { id?: string; name?: string; charges?: StoredCharge[] | null; children?: CpqItemNode[] }

export type SyncNames = {
  customer: string | null
  subscription: string | null
  items: Map<string, { name: string; charges: StoredCharge[] }>
}

export type Translate = (key: string, fallback: string, vars?: Record<string, string>) => string

export type SyncNotice = {
  type: typeof CHARGE_REFUSED_NOTIFICATION | typeof STATUS_NOT_APPLIED_NOTIFICATION
  titleKey: string
  bodyKey: string
  bodyVariables: Record<string, string>
  groupKey: string
  subscriptionId: string
  /** Same facts for the worker log, with names. */
  log: Record<string, unknown>
}

function periodKey(period: unknown): string {
  if (!period || typeof period !== 'object') return '1m'
  const record = period as { unit?: unknown; interval?: unknown }
  const interval = Number(record.interval ?? 1)
  return `${Number.isInteger(interval) && interval > 0 ? interval : 1}${record.unit === 'year' ? 'y' : 'm'}`
}

/** Names of the CPQ charges behind a payload charge (same type and period). */
export function chargeNamesFor(charges: StoredCharge[], problem: Pick<ChargeRefusedProblem, 'chargeType' | 'billingPeriod'>): string[] {
  const type = problem.chargeType === 'one_time' ? 'nrc' : 'mrc'
  const key = periodKey(problem.billingPeriod)
  const names: string[] = []
  for (const charge of charges) {
    if (charge.chargeType !== type) continue
    if (type === 'mrc' && periodKey(charge.billingPeriod) !== key) continue
    if (typeof charge.chargeName === 'string' && charge.chargeName.trim() && !names.includes(charge.chargeName.trim())) names.push(charge.chargeName.trim())
  }
  return names
}

function flatten(nodes: CpqItemNode[] | undefined, out: Map<string, { name: string; charges: StoredCharge[] }>): void {
  for (const node of nodes ?? []) {
    if (typeof node.id === 'string' && typeof node.name === 'string') out.set(node.id, { name: node.name, charges: Array.isArray(node.charges) ? node.charges : [] })
    flatten(node.children, out)
  }
}

/** Every refusal reason has its own body text (translated in the reader's language). */
export const CHARGE_REFUSAL_REASONS: readonly ChargeRejectionReason[] = ['too_many_phases', 'invalid_phase', 'invalid_billing_period', 'missing_unit_price', 'missing_amount']

/** The notification for a refused charge (pure). */
export function chargeRefusedNotice(problem: ChargeRefusedProblem, names: SyncNames, t: Translate): SyncNotice {
  const item = names.items.get(problem.subscriptionItemId)
  const chargeNames = item ? chargeNamesFor(item.charges, problem) : []
  const customer = names.customer ?? t('cpq_billing_connector.notifications.unknownCustomer', 'the customer')
  const subscription = names.subscription ?? t('cpq_billing_connector.notifications.unknownSubscription', 'a subscription')
  const product = item?.name ?? t('cpq_billing_connector.notifications.unknownProduct', 'a product')
  const charge = chargeNames.length > 0
    ? chargeNames.join(', ')
    : problem.chargeType === 'one_time'
      ? t('cpq_billing_connector.notifications.oneTimeCharge', 'one-time charge')
      : t('cpq_billing_connector.notifications.recurringCharge', 'recurring charge')
  const reason = CHARGE_REFUSAL_REASONS.includes(problem.reason) ? problem.reason : 'invalid_phase'
  const variant = problem.rerate ? 'rerate' : 'create'
  return {
    type: CHARGE_REFUSED_NOTIFICATION,
    titleKey: `cpq_billing_connector.notifications.chargeRefused.title.${variant}`,
    bodyKey: `cpq_billing_connector.notifications.chargeRefused.body.${variant}.${reason}`,
    bodyVariables: { customer, subscription, product, charge },
    groupKey: `charge_refused:${problem.sourceRef}`,
    subscriptionId: problem.subscriptionId,
    log: { customer, subscription, product, charge, reason: problem.reason, detail: problem.detail, sourceRef: problem.sourceRef, rerate: problem.rerate === true },
  }
}

/** The notification for a status change billing could not record (pure). */
export function statusNotAppliedNotice(problem: StatusNotAppliedProblem, names: SyncNames, t: Translate): SyncNotice {
  const customer = names.customer ?? t('cpq_billing_connector.notifications.unknownCustomer', 'the customer')
  const subscription = names.subscription ?? t('cpq_billing_connector.notifications.unknownSubscription', 'a subscription')
  const itemNames = problem.subscriptionItemIds.map((id) => names.items.get(id)?.name).filter((name): name is string => !!name)
  const items = itemNames.length > 0 ? itemNames.join(', ') : t('cpq_billing_connector.notifications.unknownProduct', 'a product')
  return {
    type: STATUS_NOT_APPLIED_NOTIFICATION,
    titleKey: 'cpq_billing_connector.notifications.statusNotApplied.title',
    bodyKey: `cpq_billing_connector.notifications.statusNotApplied.body.${problem.requestedStatus}`,
    bodyVariables: { customer, subscription, items },
    groupKey: `status_not_applied:${problem.subscriptionId}:${problem.requestedStatus}:${problem.fromDate}`,
    subscriptionId: problem.subscriptionId,
    log: { customer, subscription, items, requestedStatus: problem.requestedStatus, fromDate: problem.fromDate },
  }
}

type CpqNamesReader = {
  getSubscription(id: string, scope: Scope): Promise<{ name?: string; customerId?: string; items?: CpqItemNode[] }>
  resolveCustomerName?: (customerId: string | null | undefined, scope: Scope) => Promise<string | null>
}

/** Customer, subscription and item names from CPQ (best effort, never throws). */
export async function readSyncNames(container: Pick<AwilixContainer, 'resolve'>, scope: Scope, subscriptionId: string): Promise<SyncNames> {
  const names: SyncNames = { customer: null, subscription: null, items: new Map() }
  try {
    const cpq = container.resolve('cpqInventoryService') as CpqNamesReader
    const sub = await cpq.getSubscription(subscriptionId, scope)
    names.subscription = typeof sub?.name === 'string' && sub.name ? sub.name : null
    flatten(sub?.items, names.items)
    if (typeof cpq.resolveCustomerName === 'function') names.customer = await cpq.resolveCustomerName(sub?.customerId ?? null, scope)
  } catch {
    // Names are best effort; the notification uses translated placeholders.
  }
  return names
}

export type NotificationPort = {
  createForFeature(input: Record<string, unknown>, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
}

/** Builds the core notification input for a notice (pure). */
export function noticeToNotificationInput(notice: SyncNotice): Record<string, unknown> {
  const linkHref = `/backend/cpq/inventory/subscriptions/${notice.subscriptionId}`
  return {
    requiredFeature: SYNC_PROBLEM_FEATURE,
    type: notice.type,
    titleKey: notice.titleKey,
    bodyKey: notice.bodyKey,
    title: notice.titleKey,
    body: notice.bodyKey,
    bodyVariables: notice.bodyVariables,
    icon: 'alert-triangle',
    severity: 'warning',
    sourceModule: 'cpq_billing_connector',
    sourceEntityType: 'cpq:cpq_inventory_subscription',
    sourceEntityId: notice.subscriptionId,
    linkHref,
    actions: [{ id: 'view', label: 'common.view', labelKey: 'common.view', variant: 'outline', href: linkHref, icon: 'external-link' }],
    groupKey: notice.groupKey,
  }
}

export type SyncProblemDeps = {
  names: (subscriptionId: string) => Promise<SyncNames>
  notifications: NotificationPort | null
  translate: Translate
}

/** Logs each problem with names and notifies the users who manage CPQ subscriptions. Never throws. */
export async function reportBillingSyncProblems(problems: BillingSyncProblem[], scope: Scope, event: string, deps: SyncProblemDeps): Promise<void> {
  const namesBySubscription = new Map<string, SyncNames>()
  for (const problem of problems) {
    try {
      let names = namesBySubscription.get(problem.subscriptionId)
      if (!names) {
        names = await deps.names(problem.subscriptionId)
        namesBySubscription.set(problem.subscriptionId, names)
      }
      const notice = problem.kind === 'charge_refused'
        ? chargeRefusedNotice(problem, names, deps.translate)
        : statusNotAppliedNotice(problem, names, deps.translate)
      console.error(
        problem.kind === 'charge_refused'
          ? '[cpq-billing-connector] charge refused, no billing item created'
          : '[cpq-billing-connector] status not recorded in billing: another status already starts in that range',
        { event, subscriptionId: problem.subscriptionId, ...notice.log },
      )
      if (deps.notifications) await deps.notifications.createForFeature(noticeToNotificationInput(notice), { tenantId: scope.tenantId, organizationId: scope.organizationId })
    } catch (err) {
      console.warn('[cpq-billing-connector] could not report a billing sync problem', { event, kind: problem.kind, err: err instanceof Error ? err.message : err })
    }
  }
}

/** Runtime wiring: CPQ names, the core notification service and the server dictionary. */
export async function billingSyncProblemDeps(container: Pick<AwilixContainer, 'resolve'>, scope: Scope): Promise<SyncProblemDeps> {
  let notifications: NotificationPort | null = null
  try {
    const { resolveNotificationService } = await import('@open-mercato/core/modules/notifications/lib/notificationService')
    notifications = resolveNotificationService(container as never) as unknown as NotificationPort
  } catch (err) {
    console.warn('[cpq-billing-connector] notification service unavailable; billing sync problems are only logged', err instanceof Error ? err.message : err)
  }
  let translate: Translate = (_key, fallback, vars) => interpolate(fallback, vars)
  try {
    const { resolveTranslations } = await import('@open-mercato/shared/lib/i18n/server')
    const resolved = await resolveTranslations()
    translate = (key, fallback, vars) => resolved.translate(key, fallback, vars)
  } catch {
    // Default-language fallbacks.
  }
  return { names: (subscriptionId) => readSyncNames(container, scope, subscriptionId), notifications, translate }
}

function interpolate(text: string, vars?: Record<string, string>): string {
  if (!vars) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? vars[name] : match))
}

/** Convenience for subscribers: report refused charges of one event. */
export async function reportRefusedCharges(
  container: Pick<AwilixContainer, 'resolve'>,
  scope: Scope,
  event: string,
  rejected: RejectedCharge[],
  options: { rerate?: boolean } = {},
): Promise<void> {
  if (rejected.length === 0) return
  const deps = await billingSyncProblemDeps(container, scope)
  await reportBillingSyncProblems(
    rejected.map((rejection) => ({ ...rejection, kind: 'charge_refused' as const, ...(options.rerate ? { rerate: true } : {}) })),
    scope,
    event,
    deps,
  )
}
