import type { AwilixContainer } from 'awilix'
import type { Scope } from './billingApiClient'
import { toIsoDate } from './orderSetupResolution'

/**
 * CPQ's current view of a subscription, for the connector retry queue
 * (`lib/connectorRetry.ts`): the stale checks that keep a late retry from
 * writing an older state over a newer one, and the subscription label
 * (code and name) in operator logs.
 *
 * Read through the `cpqInventoryService` port (CPQ is a peer of the
 * connector). Best effort: when CPQ cannot be read the state is `unknown`
 * and the retry goes ahead, as the inline run would have.
 */

type CpqItemView = {
  id?: string
  status?: string | null
  statusFromDate?: string | Date | null
  scheduledStatuses?: Array<{ status?: string | null; fromDate?: string | null }> | null
  children?: CpqItemView[] | null
}

export type CpqSubscriptionView = {
  id?: string
  code?: string | null
  name?: string | null
  status?: string | null
  /** The order that created the subscription (its activation's `sourceOrderId`). */
  sourceOrderId?: string | null
  /** Set on a merge source: the merged subscription its items move to. */
  mergedIntoSubscriptionId?: string | null
  items?: CpqItemView[] | null
}

type CpqChangeLogView = { sourceOrderId?: string | null; changeType?: string | null }

export type CpqSubscriptionStateReader = {
  getSubscription(subscriptionId: string, scope: Scope): Promise<CpqSubscriptionView>
  listChangeLog?(
    subscriptionId: string,
    filters: { page?: number; pageSize?: number },
    scope: Scope,
  ): Promise<{ items: CpqChangeLogView[] }>
}

export type CpqSubscriptionState =
  | { state: 'found'; subscription: CpqSubscriptionView }
  | { state: 'missing' }
  | { state: 'unknown' }

/** CPQ statuses after which a subscription bills nothing new. */
export const ENDED_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(['terminated', 'expired', 'superseded'])

function reader(container: Pick<AwilixContainer, 'resolve'>): CpqSubscriptionStateReader | null {
  try {
    return container.resolve('cpqInventoryService') as CpqSubscriptionStateReader
  } catch {
    return null
  }
}

function isNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { status?: unknown }).status === 404)
}

export async function loadCpqSubscription(
  container: Pick<AwilixContainer, 'resolve'>,
  scope: Scope,
  subscriptionId: string,
): Promise<CpqSubscriptionState> {
  const cpq = reader(container)
  if (!cpq) return { state: 'unknown' }
  try {
    const subscription = await cpq.getSubscription(subscriptionId, scope)
    return subscription ? { state: 'found', subscription } : { state: 'missing' }
  } catch (err) {
    return isNotFound(err) ? { state: 'missing' } : { state: 'unknown' }
  }
}

/** "SUB-0042 (Acme Cloud)", else the code or name alone, else the id. */
export function subscriptionLabelOf(subscription: CpqSubscriptionView | null, subscriptionId: string): string {
  const code = typeof subscription?.code === 'string' && subscription.code.trim() ? subscription.code.trim() : null
  const name = typeof subscription?.name === 'string' && subscription.name.trim() ? subscription.name.trim() : null
  if (code && name) return `subscription ${code} (${name})`
  if (code || name) return `subscription ${code ?? name}`
  return `subscription ${subscriptionId}`
}

/** The subscription's label for an operator log. Never throws. */
export async function describeSubscription(
  container: Pick<AwilixContainer, 'resolve'>,
  scope: Scope,
  subscriptionId: string,
): Promise<string> {
  const loaded = await loadCpqSubscription(container, scope, subscriptionId)
  return subscriptionLabelOf(loaded.state === 'found' ? loaded.subscription : null, subscriptionId)
}

/** Why the subscription is past the point of billing changes, or `null`. */
export function endedReason(loaded: CpqSubscriptionState): string | null {
  if (loaded.state === 'missing') return 'CPQ no longer has the subscription.'
  if (loaded.state !== 'found') return null
  const status = loaded.subscription.status ?? ''
  return ENDED_SUBSCRIPTION_STATUSES.has(status) ? `the subscription is ${status} in CPQ since the event.` : null
}

/** Change-log pages read to find the newest ARC row (status rows carry no order). */
const CHANGE_LOG_PAGES = 5
const CHANGE_LOG_PAGE_SIZE = 50

/**
 * Whether CPQ recorded an ARC change (amend, renew, cancel, merge) on the
 * subscription after the one from `sourceOrderId`: the newest change-log row
 * that carries an order comes from another order. Status actions and the
 * daily status job write rows without an order; they are skipped, so a pause
 * logged after an amendment does not hide it. `null` when unknown (no order
 * id, no reader, no ARC row in the pages read).
 */
export async function hasNewerArcChange(
  container: Pick<AwilixContainer, 'resolve'>,
  scope: Scope,
  subscriptionId: string,
  sourceOrderId: string | null | undefined,
): Promise<boolean | null> {
  if (!sourceOrderId) return null
  const cpq = reader(container)
  if (!cpq?.listChangeLog) return null
  try {
    for (let page = 1; page <= CHANGE_LOG_PAGES; page += 1) {
      const { items } = await cpq.listChangeLog(subscriptionId, { page, pageSize: CHANGE_LOG_PAGE_SIZE }, scope)
      const newestArc = (items ?? []).find((row) => typeof row?.sourceOrderId === 'string' && row.sourceOrderId)
      if (newestArc) return newestArc.sourceOrderId !== sourceOrderId
      if (!items || items.length < CHANGE_LOG_PAGE_SIZE) return null
    }
    return null
  } catch {
    return null
  }
}

function flatten(nodes: CpqItemView[] | null | undefined, out: Map<string, CpqItemView>): void {
  for (const node of nodes ?? []) {
    if (node?.id) out.set(node.id, node)
    flatten(node?.children, out)
  }
}

/**
 * Whether CPQ still holds the stop `status` from `fromDate` on at least one
 * of `itemIds`: as the item's current status, or as a scheduled change.
 * `null` when none of the items is known to CPQ (nothing to compare).
 */
export function itemsStillHoldStop(
  subscription: CpqSubscriptionView,
  itemIds: string[],
  status: string,
  fromDate: string,
): boolean | null {
  const byId = new Map<string, CpqItemView>()
  flatten(subscription.items, byId)
  const day = fromDate.slice(0, 10)
  let known = false
  for (const id of itemIds) {
    const item = byId.get(id)
    if (!item) continue
    known = true
    if (item.status === status && toIsoDate(item.statusFromDate) === day) return true
    if ((item.scheduledStatuses ?? []).some((entry) => entry?.status === status && toIsoDate(entry?.fromDate) === day)) return true
  }
  return known ? false : null
}
