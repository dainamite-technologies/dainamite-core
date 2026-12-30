import { toDateColumn } from '../lib/dateColumns'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveCustomerDisplayName, resolveCustomerRef, resolveCustomerRefs, type CustomerRef } from '../lib/customerDisplayName'
import { anyOf, enumLabels, searchAlternatives, type SearchColumns } from '../lib/listSearch'
import { cleanSearchTerm } from '../lib/searchTerm'
import { findInternalQuoteIds } from './sourceQuoteInternal'
import { renameAfterItemSwap } from '../lib/subscriptionName'
import { CARRY_OVER_DEVICE_STATUSES, planDeviceCarryOver } from './arcDeviceCarryOver'
import {
  NEXT_SCHEDULED_STATUS_DATE_KEY,
  SCHEDULED_STATUS_METADATA_KEY,
  STOP_STATUSES,
  applyScheduledNow,
  expiredStopResumed,
  isReasonCode,
  isoDay,
  planStatusAction,
  readScheduledStatuses,
  readStatusReasonCode,
  withScheduledStatuses,
  withStatusReasonCode,
  type StatusActionRequest,
  type StatusPlanEffect,
  type StatusRowPlan,
  type ScheduledStatusChange,
  type StatusRowState,
} from '../lib/statusSchedule'
import { STARTED_SUBSCRIPTION_STATUSES, rollUpSubscriptionStatus } from '../lib/subscriptionStatusRollup'
import {
  CpqAssetAttributeValue,
  CpqInventorySubscription,
  CpqInventorySubscriptionItem,
  CpqInventoryAsset,
  CpqProductSpecification,
  CpqSubscriptionChangeLog,
} from '../data/entities'
import { emitCpqEvent } from '../events'
import {
  INVENTORY_ASSET_STATUSES,
  INVENTORY_SUBSCRIPTION_STATUSES,
  INVENTORY_SUBSCRIPTION_TRANSITIONS,
  INVENTORY_TERMINAL_STATUSES,
  SUBSCRIPTION_STATUS_ACTION_FROM,
  SUBSCRIPTION_STATUS_ACTION_TARGET,
  defaultChargeBehavior,
  isArcSubscriptionStatus,
  type StatusChargeBehavior,
  type SubscriptionStatusAction,
  INVENTORY_ASSET_TRANSITIONS,
  retiredAssetStatus,
  getBaseCurrencyCode,
  type ChangeLogType,
  type InventorySubscriptionStatus,
  type InventoryAssetStatus,
  type TenantScope,
} from './types'
import {
  claimAttributeValues,
  concurrentClaimError,
  findAssetIdsByAttributeValue,
  isUniqueViolationError,
  loadFulfillmentAttributes,
  planFulfillmentCapture,
} from './assetFulfillment'

const INVENTORY_CODE_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))'

/** Advisory lock key of the subscription / asset code allocation of one organization (`lockInventoryCodes`). */
export function inventoryCodeLockKey(scope: TenantScope): string {
  return `cpq-inventory-code:${scope.tenantId}:${scope.organizationId}`
}

// ─── Filter / Input / Result types ───────────────────────────────

const SUBSCRIPTION_SEARCH_COLUMNS: SearchColumns = {
  text: ['code', 'name'],
  currency: 'currencyCode',
  ids: ['id', 'customerId'],
  amounts: ['mrcAmount'],
  days: ['startDate', 'currentTermEnd'],
  labels: [
    { field: 'status', options: enumLabels('cpq.inventory.status', INVENTORY_SUBSCRIPTION_STATUSES) },
    { field: 'billingCycle', options: enumLabels('cpq.inventory.billingCycle', ['monthly', 'quarterly', 'annually']) },
  ],
}

const ASSET_SEARCH_COLUMNS: SearchColumns = {
  text: ['code', 'name'],
  currency: 'currencyCode',
  ids: ['id', 'subscriptionId'],
  amounts: ['purchasePrice'],
  instants: ['createdAt'],
  labels: [
    { field: 'status', options: enumLabels('cpq.inventory.status', INVENTORY_ASSET_STATUSES) },
    { field: 'assetType', options: enumLabels('cpq.inventory.assetType', ['one_time', 'license', 'physical', 'logical']) },
  ],
}

interface SubscriptionListFilters {
  customerId?: string
  sourceOrderId?: string
  status?: string | string[]
  productId?: string
  billingCycle?: string
  /** Any column of the list. */
  search?: string
  /** Customers whose name matches `search` (`findCustomerIdsByName`). */
  searchCustomerIds?: string[]
  /** Only subscriptions whose currentTermEnd falls within the next N days. */
  expiringWithinDays?: number
  sortField?: 'createdAt' | 'updatedAt' | 'code' | 'name' | 'status' | 'startDate' | 'currentTermEnd'
  sortDir?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

interface SubscriptionItemListFilters {
  subscriptionId?: string
  parentItemId?: string
  status?: string
}

interface AssetListFilters {
  customerId?: string
  status?: string | string[]
  assetType?: string
  productId?: string
  subscriptionId?: string
  subscriptionItemId?: string
  /** Any column of the list, or a current searchable fulfillment value (exact, case-insensitive; UC-C2). */
  search?: string
  /** UC-C2: with `attributeValue`, only that attribute code; alone, assets that have a current value for it. */
  attributeKey?: string
  /** UC-C2: assets whose current searchable fulfillment value is this (exact, case-insensitive). */
  attributeValue?: string
  sortField?: 'createdAt' | 'updatedAt' | 'code' | 'name' | 'status' | 'assetType' | 'purchasePrice'
  sortDir?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

interface CustomerInventoryFilters {
  status?: string | string[]
  productId?: string
  includeTerminated?: boolean
}

// ─── Status actions (spec 2026-11-26 line status, D6) ───────────

export interface ApplyStatusActionInput {
  subscriptionId: string
  /** One item; omitted / null = the whole subscription (every live item). */
  subscriptionItemId?: string | null
  action: SubscriptionStatusAction
  /** `YYYY-MM-DD`, default today. Resume: the first day running again. Terminate: the effective end date. */
  fromDate?: string | null
  /** `YYYY-MM-DD` inclusive end of a pause / suspension / grace; null = open-ended. */
  toDate?: string | null
  /** Pause / suspend / grace only; defaults: paused → no_charge, suspended / grace → charge. */
  chargeBehavior?: StatusChargeBehavior | null
  reason?: string | null
  /**
   * Walix L3: structured reason beside the free-text `reason`, e.g.
   * `prepaid.insufficient_funds` (`STATUS_REASON_CODE_PATTERN`). Kept on the
   * row (`statusReasonCode`) and sent in the event (`reasonCode`).
   */
  reasonCode?: string | null
  /**
   * Walix L4, resume only (opt-in): end only the stop in force on `fromDate`
   * and keep the stops scheduled after it. Default: a resume cancels every
   * scheduled stop dated on or after `fromDate`.
   */
  keepLaterStops?: boolean
  performedByUserId?: string | null
}

export interface StatusActionEvent {
  id: 'cpq.subscription_item.status_changed' | 'cpq.subscription.terminated'
  payload: Record<string, unknown>
}

export interface ApplyStatusActionResult {
  subscription: CpqInventorySubscription
  subscriptionItemIds: string[]
  event: StatusActionEvent
  /** `now`: the status changed; `scheduled`: it changes on `fromDate` (daily job); `dates_only`: a stop got an end or was cancelled. */
  effect: StatusPlanEffect
}

type OkStatusPlan = Extract<StatusRowPlan, { ok: true }>
type RefusedStatusPlan = Extract<StatusRowPlan, { ok: false }>

/** Rows per query and rounds per run of the daily status job. */
const DUE_STATUS_BATCH = 200
const DUE_STATUS_MAX_ROUNDS = 50

/** Change-log `reasonCode` of the daily job's entries (scheduled change applied / stop ended). */
export const STATUS_CHANGE_APPLIED_REASON = 'scheduled_change_applied'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** Result of the daily status job (`applyDueStatusChanges`): subscriptions touched and item changes made. */
export type DueStatusChangesResult = { subscriptions: number; items: number }

function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

// ─── ARC (Amend / Renew / Cancel) — XD-250 input shapes ─────────

export type ArcLineAction = 'add' | 'modify' | 'cancel'

export interface ArcLineChange {
  /** Source quote line id (for traceability + sourceQuoteLineId on items). */
  quoteLineId?: string | null
  action: ArcLineAction
  /** Required for action ∈ {cancel, modify} on a subscription item. */
  sourceSubscriptionItemId?: string | null
  /**
   * #126: the line acts on an asset (a device mirrored from the subscription)
   * instead of a subscription item. `modify` keeps it unchanged, `cancel`
   * retires it (`returned`, or `cancelled` when never delivered).
   */
  sourceAssetId?: string | null
  /** Required for action='add'. Used to materialize the new item. */
  itemInput?: Omit<CreateSubscriptionItemInput, 'name'> & { name: string }
  /** XD-250 ARC: source quote line's `parentLineId`. When set, applyLineChanges
   * resolves the resulting `parentItemId` on the new sub item — either from
   * the parent's `sourceSubscriptionItemId` (if parent is a modify line) or
   * from another `add` line's pre-generated id (if parent is also brand new
   * in this apply). Without this, bundle children added through ARC are
   * created as standalone sub items, not nested under the bundle. */
  parentQuoteLineId?: string | null
  /** Optional metadata for action='modify' — the configuration / pricing changes. */
  modifyPatch?: {
    configuration?: Record<string, unknown>
    charges?: Array<Record<string, unknown>>
    mrcAmount?: number
    nrcAmount?: number
    quantity?: number
  }
}

export interface ArcTermInput {
  newTermStart: Date | string
  newTermEnd: Date | string
  newTermMonths?: number | null
}

export interface ArcMergeMeta {
  newSubCode?: string | null
  newSubName?: string | null
}

export interface ApplyAmendmentInput {
  subscriptionId: string
  lineChanges: ArcLineChange[]
  sourceQuoteId: string
  sourceOrderId: string
  performedByUserId?: string | null
  /**
   * UC-C5 rule 11: when the amendment takes effect (the change log's
   * `effectiveAt`). Default now. The items are still replaced at activation;
   * only the recorded date and the event's `effectiveDate` move.
   */
  effectiveAt?: Date | null
}

export interface ApplyRenewalInput extends Omit<ApplyAmendmentInput, 'effectiveAt'> {
  term: ArcTermInput
}

export interface ApplyMergeRenewalInput {
  sourceIds: string[]
  term: ArcTermInput
  mergeMeta: ArcMergeMeta
  lineChanges: ArcLineChange[]
  sourceQuoteId: string
  sourceOrderId: string
  performedByUserId?: string | null
}

export interface ApplyCancelInput {
  subscriptionId: string
  sourceQuoteId: string
  sourceOrderId: string
  performedByUserId?: string | null
  etfAmount?: number | string | null
  etfCurrency?: string | null
  reasonCode?: string | null
  reasonText?: string | null
}

export interface ApplyArcResult {
  changeLog: CpqSubscriptionChangeLog
  /** Subscription as left after mutation (for amend / renew / cancel) or M (for merge-result). */
  subscription: CpqInventorySubscription
}

export interface ApplyMergeRenewalResult {
  /** The new merge sub M. */
  mergedSubscription: CpqInventorySubscription
  /** The merge-result ChangeLog row (on M). */
  mergeResultChangeLog: CpqSubscriptionChangeLog
  /** One per source — change_type='merge-source'. */
  sourceChangeLogs: CpqSubscriptionChangeLog[]
}

export interface CreateSubscriptionInput {
  customerId: string
  code?: string
  name: string
  /** Name the subscription by its code (`subscriptionNaming: 'code'` in the CPQ settings); `name` is ignored. */
  nameFromCode?: boolean
  description?: string
  billingCycle?: string
  currencyCode?: string
  startDate?: string
  termMonths?: number
  autoRenew?: boolean
  sourceQuoteId?: string
  sourceOrderId?: string
  /** UC-C5 rule 12: recorded on the `created` change log (the activating user). */
  performedByUserId?: string | null
  metadata?: Record<string, unknown>
  items: CreateSubscriptionItemInput[]
}

export interface CreateSubscriptionItemInput {
  parentItemId?: string
  productId?: string
  offeringId?: string
  specId?: string
  name: string
  configuration?: Record<string, unknown>
  charges?: Array<Record<string, unknown>>
  mrcAmount?: number
  nrcAmount?: number
  currencyCode?: string
  quantity?: number
  capacityTotal?: number
  capacityUnit?: string
  sourceQuoteLineId?: string
  metadata?: Record<string, unknown>
  sortOrder?: number
}

interface UpdateSubscriptionInput {
  name?: string
  description?: string
  billingCycle?: string
  autoRenew?: boolean
  termMonths?: number
  currentTermEnd?: string
  metadata?: Record<string, unknown>
}

interface UpdateSubscriptionItemInput {
  name?: string
  metadata?: Record<string, unknown>
  capacityTotal?: number
  capacityUsed?: number
  capacityUnit?: string
  sortOrder?: number
}

interface CreateAssetInput {
  customerId: string
  subscriptionId?: string
  subscriptionItemId?: string
  productId?: string
  offeringId?: string
  specId?: string
  code?: string
  name: string
  description?: string
  assetType?: string
  currencyCode?: string
  purchasePrice?: number
  quantity?: number
  purchaseDate?: string
  deliveryDate?: string
  configuration?: Record<string, unknown>
  charges?: Array<Record<string, unknown>>
  sourceQuoteId?: string
  sourceOrderId?: string
  sourceQuoteLineId?: string
  metadata?: Record<string, unknown>
}

interface UpdateAssetInput {
  name?: string
  description?: string
  assetType?: string
  deliveryDate?: string
  metadata?: Record<string, unknown>
  /** UC-C2, rule 7b: a patch of fulfillment-time values (other keys are refused). */
  configuration?: Record<string, unknown>
}

/** Options of `captureFulfillmentValues` (spec 2026-12-10 UC-C2). */
export interface CaptureFulfillmentOptions {
  /** Activation: every required fulfillment-time attribute must end up with a value. */
  requireAll?: boolean
  /** Activation: the order line the asset comes from, echoed in refusals and the change log. */
  orderLineId?: string
  /** Activation: the CPQ order, recorded on the change-log entry. */
  sourceOrderId?: string | null
  performedByUserId?: string | null
  /**
   * Activation of a NEW subscription: the values are part of its initial
   * definition, so they are added to the subscription's `created` change-log
   * entry (same `fulfillment` line entries) instead of a separate
   * `fulfillment` entry. Later captures stay changes.
   */
  initial?: boolean
}

interface PaginatedResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

/**
 * A subscription list row (spec 2026-12-15 Walix iteration 2, C2): the
 * subscription plus its customer's display name and kind, so the list (and
 * the AI tools) can name and link the customer instead of showing the id.
 * Null when the customer cannot be read.
 */
export type SubscriptionListRow = CpqInventorySubscription & {
  customerName: string | null
  customerKind: CustomerRef['kind']
}

interface SubscriptionItemResultNode {
  id: string
  subscriptionId: string
  parentItemId: string | null
  productId: string | null
  offeringId: string | null
  specId: string | null
  name: string
  status: string
  configuration: Record<string, unknown>
  charges: Array<Record<string, unknown>> | null
  mrcAmount: number
  nrcAmount: number
  currencyCode: string
  quantity: number
  capacityTotal: number | null
  capacityUsed: number | null
  capacityUnit: string | null
  metadata: Record<string, unknown> | null
  sortOrder: number
  /** D6: the current stop period (present once a status action ran on the item). */
  statusFromDate?: string | null
  statusToDate?: string | null
  statusChargeBehavior?: string | null
  statusReason?: string | null
  /** Walix L3: structured reason code of the current status period (`metadata.statusReasonCode`), when one was given. */
  statusReasonCode?: string | null
  /** Review #3: status changes waiting for their date, in date order (`lib/statusSchedule.ts`). */
  scheduledStatuses?: ScheduledStatusChange[]
  children: SubscriptionItemResultNode[]
}

// ─── Service implementation ──────────────────────────────────────


/** Names of the top-level items an ARC change removed and added, in line order. */
type TopLevelSwap = { removed: string[]; added: string[] }

export class DefaultCpqInventoryService {
  private em: EntityManager

  constructor(em: EntityManager) {
    this.em = em
  }

  /**
   * The same service on another EntityManager, typically a transaction fork:
   * the order activation (spec 2026-12-10 dated fulfillment, CA1) runs every
   * inventory write of one activation in one transaction.
   */
  withEntityManager(em: EntityManager): DefaultCpqInventoryService {
    return new DefaultCpqInventoryService(em)
  }

  // ═══════════════════════════════════════════════════════════════
  //  Subscriptions
  // ═══════════════════════════════════════════════════════════════

  async listSubscriptions(filters: SubscriptionListFilters, scope: TenantScope): Promise<PaginatedResult<SubscriptionListRow>> {
    const page = Math.max(1, filters.page ?? 1)
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 50))
    const offset = (page - 1) * pageSize

    const where: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }

    if (filters.customerId) where.customerId = filters.customerId
    if (filters.sourceOrderId) where.sourceOrderId = filters.sourceOrderId
    if (filters.billingCycle) where.billingCycle = filters.billingCycle
    if (filters.status) {
      where.status = Array.isArray(filters.status)
        ? { $in: filters.status }
        : filters.status
    }

    const search = cleanSearchTerm(filters.search)
    if (search) {
      const alternatives = await searchAlternatives(search, SUBSCRIPTION_SEARCH_COLUMNS)
      // Without a start date the list shows the activation day.
      for (const activated of await searchAlternatives(search, { instants: ['activatedAt'] })) {
        alternatives.push({ startDate: null, ...activated })
      }
      if (filters.searchCustomerIds?.length) alternatives.push({ customerId: { $in: filters.searchCustomerIds } })
      Object.assign(where, anyOf(alternatives))
    }

    if (filters.productId) {
      const itemIds = await this.em.find(
        CpqInventorySubscriptionItem,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          productId: filters.productId,
        },
        { fields: ['subscriptionId'] as const },
      )
      const subIds = [...new Set(itemIds.map((i) => i.subscriptionId))]
      if (subIds.length === 0) {
        return { items: [], total: 0, page, pageSize, totalPages: 0 }
      }
      where.id = { $in: subIds }
    }

    // Expiring window: subscriptions whose currentTermEnd is between now
    // and now + N days. Replaces the separate /expiring page — operators
    // save this as a perspective on the main list.
    if (filters.expiringWithinDays != null && filters.expiringWithinDays > 0) {
      const now = new Date()
      const cutoff = new Date(now.getTime() + filters.expiringWithinDays * 24 * 60 * 60 * 1000)
      where.currentTermEnd = { $gte: now, $lte: cutoff }
    }

    // Default sort for the expiring view is "soonest first"; otherwise
    // the caller's choice (or newest-first).
    const defaultSortField =
      filters.expiringWithinDays != null && filters.expiringWithinDays > 0
        ? 'currentTermEnd'
        : 'createdAt'
    const sortField = filters.sortField ?? defaultSortField
    const sortDir = filters.sortDir === 'asc' ? 'asc' :
      filters.sortField === undefined && filters.expiringWithinDays != null ? 'asc' : 'desc'

    const [items, total] = await this.em.findAndCount(
      CpqInventorySubscription,
      where,
      { limit: pageSize, offset, orderBy: { [sortField]: sortDir } },
    )

    return {
      items: await this.withCustomerRefs(items, scope),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    }
  }

  async getSubscription(subscriptionId: string, scope: TenantScope) {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id: subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }

    const allItems = await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, { orderBy: { sortOrder: 'asc' } })

    const itemTree = this.buildItemTree(allItems)
    return { ...sub, items: itemTree, ...scheduledStatusField(sub.metadata), ...statusReasonCodeField(sub.metadata) }
  }

  async createSubscription(input: CreateSubscriptionInput, scope: TenantScope) {
    const code = input.code ?? await this.generateSubscriptionCode(scope)

    const subId = crypto.randomUUID()
    const sub = this.em.create(CpqInventorySubscription, {
      id: subId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      customerId: input.customerId,
      code,
      name: input.nameFromCode ? code : input.name,
      description: input.description ?? null,
      status: 'pending',
      billingCycle: input.billingCycle ?? 'monthly',
      currencyCode: input.currencyCode ?? await getBaseCurrencyCode(this.em, scope),
      mrcAmount: '0',
      nrcAmount: '0',
      startDate: toDateColumn(input.startDate),
      termMonths: input.termMonths ?? null,
      autoRenew: input.autoRenew ?? true,
      sourceQuoteId: input.sourceQuoteId ?? null,
      sourceOrderId: input.sourceOrderId ?? null,
      metadata: input.metadata ?? null,
    })
    this.em.persist(sub)

    const items: CpqInventorySubscriptionItem[] = []
    for (const itemInput of input.items) {
      const item = this.em.create(CpqInventorySubscriptionItem, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        subscriptionId: sub.id,
        customerId: input.customerId,
        parentItemId: itemInput.parentItemId ?? null,
        productId: itemInput.productId ?? null,
        offeringId: itemInput.offeringId ?? null,
        specId: itemInput.specId ?? null,
        name: itemInput.name,
        status: 'pending',
        configuration: itemInput.configuration ?? {},
        charges: itemInput.charges ?? null,
        mrcAmount: String(itemInput.mrcAmount ?? 0),
        nrcAmount: String(itemInput.nrcAmount ?? 0),
        currencyCode: itemInput.currencyCode ?? input.currencyCode ?? await getBaseCurrencyCode(this.em, scope),
        quantity: itemInput.quantity ?? 1,
        capacityTotal: itemInput.capacityTotal != null ? String(itemInput.capacityTotal) : null,
        capacityUsed: null,
        capacityUnit: itemInput.capacityUnit ?? null,
        sourceQuoteLineId: itemInput.sourceQuoteLineId ?? null,
        metadata: itemInput.metadata ?? null,
        sortOrder: itemInput.sortOrder ?? 0,
      })
      this.em.persist(item)
      items.push(item)
    }

    const mrcSum = items.reduce((s, i) => s + Number(i.mrcAmount), 0)
    const nrcSum = items.reduce((s, i) => s + Number(i.nrcAmount), 0)
    sub.mrcAmount = String(mrcSum)
    sub.nrcAmount = String(nrcSum)

    // Seed the change log with a `created` entry so the Change History
    // panel always shows where the subscription came from — same shape
    // as the `amend` / `renew` / `cancel` entries written by ARC flows.
    // beforeSnapshot is null because there is no prior state; the after
    // snapshot is the freshly-built subscription so the UI can diff
    // against subsequent changes.
    await this.em.flush() // need sub.id and items persisted before snapshot
    const afterSnapshot = await this.snapshotSubscription(sub, scope)
    const log = this.createChangeLog({
      subscription: sub,
      changeType: 'created',
      sourceQuoteId: input.sourceQuoteId ?? null,
      sourceOrderId: input.sourceOrderId ?? null,
      performedByUserId: input.performedByUserId ?? null,
      beforeSnapshot: null,
      afterSnapshot,
      lineChanges: items.map((item) => ({
        action: 'add' as const,
        itemId: item.id,
        sourceQuoteLineId: item.sourceQuoteLineId ?? null,
        mrcAmount: Number(item.mrcAmount),
        nrcAmount: Number(item.nrcAmount),
        quantity: item.quantity,
      })),
    })
    sub.lastChangeLogId = log.id
    await this.em.flush()
    return sub
  }

  async updateSubscription(id: string, updates: UpdateSubscriptionInput, scope: TenantScope) {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }

    if (updates.name !== undefined) sub.name = updates.name
    if (updates.description !== undefined) sub.description = updates.description
    if (updates.billingCycle !== undefined) sub.billingCycle = updates.billingCycle
    if (updates.autoRenew !== undefined) sub.autoRenew = updates.autoRenew
    if (updates.termMonths !== undefined) sub.termMonths = updates.termMonths
    if (updates.currentTermEnd !== undefined) sub.currentTermEnd = toDateColumn(updates.currentTermEnd)
    if (updates.metadata !== undefined) sub.metadata = updates.metadata

    await this.em.flush()
    return sub
  }

  /**
   * Soft-deletes a subscription together with its items and assets (those
   * with its `subscriptionId`, and those attached to one of its items), with
   * one `deletedAt`, in one flush. Children left live behind a deleted
   * subscription showed on the customer inventory tab and the assets list,
   * offered themselves as add-on parents, and blocked deleting their
   * specification (`SPEC_IN_USE`) forever. The change log rows stay as
   * history.
   *
   * Billing: after the flush it emits `cpq.subscription.terminated` for the
   * whole subscription, effective today, so the connector ends its Billing
   * Items like a terminate (a delete used to leave billing running). Already
   * ended items are left alone by the connector, so deleting a terminated
   * subscription changes nothing in billing.
   */
  async deleteSubscription(id: string, scope: TenantScope) {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }

    const tenant = { organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null }
    const items = (await this.em.find(CpqInventorySubscriptionItem, { subscriptionId: sub.id, ...tenant })) ?? []
    const itemIds = items.map((item) => item.id)
    const assets = (await this.em.find(CpqInventoryAsset, {
      ...tenant,
      $or: itemIds.length > 0
        ? [
            { subscriptionId: sub.id },
            // An asset on an item but without a subscription goes too. An asset
            // moved to another subscription (ARC merge) can keep the id of a
            // source item: it is not taken. (No `null` inside `$in`: SQL
            // `IN (..., NULL)` never matches NULL.)
            { subscriptionId: null, subscriptionItemId: { $in: itemIds } },
          ]
        : [{ subscriptionId: sub.id }],
    })) ?? []

    const deletedAt = new Date()
    sub.deletedAt = deletedAt
    for (const item of items) item.deletedAt = deletedAt
    for (const asset of assets) asset.deletedAt = deletedAt
    await this.em.flush()
    await emitCpqEvent('cpq.subscription.terminated' as never, deletionTerminatedPayload(scope, sub.id, itemIds, true) as never)
    return { success: true }
  }

  /**
   * Plain state-machine move of a subscription with its items and assets.
   * `options.activatedAt` (order activation with an installation date, spec
   * 2026-12-10 UC-C1, CD6) replaces "now" as the first `activatedAt`.
   */
  async transitionSubscriptionStatus(
    id: string,
    targetStatus: string,
    scope: TenantScope,
    options: { activatedAt?: Date } = {},
  ) {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }

    const currentStatus = sub.status as InventorySubscriptionStatus
    const allowed = INVENTORY_SUBSCRIPTION_TRANSITIONS[currentStatus] ?? []
    if (!allowed.includes(targetStatus as InventorySubscriptionStatus)) {
      throw { status: 409, error: `Cannot transition from '${sub.status}' to '${targetStatus}'` }
    }

    const now = new Date()

    if (targetStatus === 'active' && !sub.activatedAt) {
      sub.activatedAt = options.activatedAt ?? now
    }
    if (targetStatus === 'suspended') {
      sub.suspendedAt = now
    }
    if (currentStatus === 'suspended' && targetStatus === 'active') {
      sub.suspendedAt = null
    }
    if (targetStatus === 'terminated' || targetStatus === 'superseded') {
      sub.terminatedAt = now
    }

    const items = await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      status: { $nin: ['terminated', 'expired', 'superseded'] },
    })
    for (const item of items) {
      setRowStatus(item, targetStatus)
    }

    if (targetStatus === 'active' || targetStatus === 'terminated' || targetStatus === 'superseded') {
      // Retired assets (returned / cancelled) stay retired, also when the
      // subscription is re-activated (#126: re-activation used to revive
      // cancelled assets).
      const assets = await this.em.find(CpqInventoryAsset, {
        subscriptionId: sub.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $nin: ['returned', 'cancelled'] },
      })
      for (const asset of assets) {
        // #126: on termination the device comes back (`returned`) unless it was
        // never delivered (`cancelled`). Superseded (merge renew) keeps the
        // previous behaviour: assets left on the source are cancelled.
        asset.status = targetStatus === 'active'
          ? 'active'
          : targetStatus === 'terminated' ? retiredAssetStatus(asset.status) : 'cancelled'
      }
    }

    setRowStatus(sub, targetStatus)
    await this.em.flush()
    return sub
  }

  /**
   * D6: pause, suspend, grace, resume or terminate a whole subscription or
   * one of its items, with effective dates, the billing charge behaviour and a
   * reason. Validates against the XD-215 state machine on the action date,
   * records a `status` change-log entry, flushes, and only then emits the
   * contract C2 event:
   *   - pause / suspend / grace / resume → `cpq.subscription_item.status_changed`
   *     (`status: 'active'` for a resume);
   *   - terminate → `cpq.subscription.terminated` (billing ends the items like
   *     an ARC cancel).
   *
   * Effective-dated (`lib/statusSchedule.ts`): dated today or earlier the
   * status changes now; dated later the change is scheduled on the row and the
   * daily job (`applyDueStatusChanges`) applies it on its date. Billing gets the
   * event at once with the dates either way. A resume dated on or before a
   * scheduled stop cancels it (`cancelledScheduled` in the event). Refusals are
   * 409 with a `code` the UI translates (`StatusActionErrorCode`).
   *
   * A subscription-wide action lists every affected item. An item-level action
   * needs a subscription that has started and not ended. After either one the
   * subscription takes the status its items give it (`lib/subscriptionStatusRollup.ts`).
   */
  async applyStatusAction(input: ApplyStatusActionInput, scope: TenantScope): Promise<ApplyStatusActionResult> {
    const { action } = input
    const target = SUBSCRIPTION_STATUS_ACTION_TARGET[action]
    if (!target) throw { status: 400, error: `Unknown status action '${String(action)}'` }
    const today = todayIso()
    const fromDate = input.fromDate ?? today
    if (!ISO_DATE.test(fromDate)) throw { status: 400, error: 'fromDate must be YYYY-MM-DD', details: { code: 'invalid_date' } }
    const isStop = action === 'pause' || action === 'suspend' || action === 'grace'
    const toDate = isStop ? input.toDate ?? null : null
    if (!isStop && input.toDate) throw { status: 400, error: `toDate is only allowed for pause, suspend and grace` }
    if (toDate && (!ISO_DATE.test(toDate) || toDate < fromDate)) {
      throw { status: 400, error: 'toDate must be YYYY-MM-DD and not before fromDate', details: { code: 'to_before_from' } }
    }
    if (!isStop && input.chargeBehavior) throw { status: 400, error: 'chargeBehavior is only allowed for pause, suspend and grace' }
    const chargeBehavior: StatusChargeBehavior | null = isStop
      ? input.chargeBehavior ?? defaultChargeBehavior(target as 'paused' | 'suspended' | 'grace')
      : null
    const reason = input.reason?.trim() ? input.reason.trim() : null
    const reasonCode = input.reasonCode?.trim() ? input.reasonCode.trim() : null
    if (reasonCode && !isReasonCode(reasonCode)) {
      throw { status: 400, error: 'reasonCode must be 1-64 letters, digits or _ . : - (starting with a letter or digit)', details: { code: 'invalid_reason_code' } }
    }
    if (input.keepLaterStops && action !== 'resume') throw { status: 400, error: 'keepLaterStops is only allowed for resume' }
    const request: StatusActionRequest = {
      action,
      fromDate,
      toDate,
      chargeBehavior,
      reason,
      ...(reasonCode ? { reasonCode } : {}),
      ...(input.keepLaterStops ? { keepLaterStops: true } : {}),
    }

    const sub = await this.em.findOne(CpqInventorySubscription, {
      id: input.subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }
    const beforeSnapshot = await this.snapshotSubscription(sub, scope)

    const planned: Array<{ item: CpqInventorySubscriptionItem; plan: OkStatusPlan }> = []
    let subPlan: OkStatusPlan | null = null
    const itemLevel = typeof input.subscriptionItemId === 'string' && input.subscriptionItemId.length > 0
    if (itemLevel) {
      const item = await this.em.findOne(CpqInventorySubscriptionItem, {
        id: input.subscriptionItemId!,
        subscriptionId: sub.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (!item) throw { status: 404, error: 'Subscription item not found on this subscription' }
      if (!STARTED_SUBSCRIPTION_STATUSES.includes(sub.status)) {
        throw {
          status: 409,
          error: `Subscription is '${sub.status}': item status actions need a subscription that has started and not ended`,
          details: { code: 'subscription_not_running', action, currentStatus: sub.status },
        }
      }
      const plan = planStatusAction(statusRowState(item), request, today)
      if (!plan.ok) throw statusActionRefusal(plan, action, 'item')
      planned.push({ item, plan })
    } else {
      const plan = planStatusAction(statusRowState(sub), request, today)
      if (!plan.ok) throw statusActionRefusal(plan, action, 'subscription')
      subPlan = plan
      const items = await this.em.find(CpqInventorySubscriptionItem, {
        subscriptionId: sub.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $nin: [...INVENTORY_TERMINAL_STATUSES] },
      })
      // Only items the action applies to move (a subscription-wide suspend
      // leaves an item already paused on its own as it is; a resume runs every
      // stopped item again and cancels their scheduled stops). A change already
      // scheduled on or after the action date is replaced, never refused.
      for (const item of items ?? []) {
        const itemPlan = planStatusAction(statusRowState(item), request, today)
        if (itemPlan.ok) planned.push({ item, plan: itemPlan })
      }
    }

    const now = new Date()
    const lineChanges: Array<Record<string, unknown>> = []
    const cancelledScheduled: CancelledScheduledEntry[] = []
    for (const { item, plan } of planned) {
      lineChanges.push({
        action: 'status',
        itemId: item.id,
        fromStatus: plan.fromStatus,
        toStatus: plan.toStatus,
        effectiveDate: fromDate,
        ...(reasonCode ? { statusReasonCode: reasonCode } : {}),
        ...(plan.effect === 'scheduled' ? { scheduled: true } : {}),
        ...(plan.cancelled.length > 0 ? { cancelledScheduled: plan.cancelled } : {}),
      })
      writeStatusRowState(item, plan.next)
      for (const cancelled of plan.cancelled) cancelledScheduled.push({ subscriptionItemId: item.id, ...cancelled })
    }

    const effect: StatusPlanEffect = subPlan ? subPlan.effect : planned[0]?.plan.effect ?? 'now'
    const terminatedNow = planned.filter(({ plan }) => plan.effect === 'now' && plan.toStatus === 'terminated').map(({ item }) => item)
    if (subPlan) {
      writeStatusRowState(sub, subPlan.next)
      if (subPlan.effect === 'now') {
        if (target === 'suspended') sub.suspendedAt = now
        if (target === 'active') sub.suspendedAt = null
        if (target === 'terminated') sub.terminatedAt = now
      }
    }
    if (terminatedNow.length > 0 || (subPlan?.effect === 'now' && target === 'terminated')) {
      await this.finishTermination(sub, terminatedNow, !itemLevel, fromDate, reason, scope, now, reasonCode)
    }

    await this.em.flush()
    // Whole-subscription actions too: they leave items stopped in another way as they are.
    await this.rollUpStatus(sub, scope, now)
    const afterSnapshot = await this.snapshotSubscription(sub, scope)
    const log = this.createChangeLog({
      subscription: sub,
      changeType: 'status',
      performedByUserId: input.performedByUserId ?? null,
      beforeSnapshot,
      afterSnapshot,
      lineChanges,
      reasonCode: action,
      reasonText: reason,
    })
    sub.lastChangeLogId = log.id
    await this.em.flush()

    const subscriptionItemIds = planned.map(({ item }) => item.id)
    const event = statusActionEvent(scope, sub.id, subscriptionItemIds, request, itemLevel, cancelledScheduled)
    // After commit (the flushes above), like every CPQ subscription event.
    if (subscriptionItemIds.length > 0) {
      await emitCpqEvent(event.id as never, event.payload as never)
    }
    return { subscription: sub, subscriptionItemIds, event, effect }
  }

  /**
   * Terminate side effects: the ended items' devices come back (or are
   * cancelled when never delivered), the subscription ends with its last live
   * item (item-level) or as a whole, and the aggregates are recomputed.
   */
  private async finishTermination(
    sub: CpqInventorySubscription,
    endedItems: CpqInventorySubscriptionItem[],
    wholeSubscription: boolean,
    fromDate: string,
    reason: string | null,
    scope: TenantScope,
    now: Date,
    reasonCode: string | null = null,
  ): Promise<void> {
    const itemIds = endedItems.map((item) => item.id)
    const assets = itemIds.length > 0 || wholeSubscription
      ? await this.em.find(CpqInventoryAsset, {
          subscriptionId: sub.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          status: { $nin: ['returned', 'cancelled'] },
          ...(wholeSubscription ? {} : { subscriptionItemId: { $in: itemIds } }),
        })
      : []
    for (const asset of assets ?? []) asset.status = retiredAssetStatus(asset.status)

    if (!wholeSubscription && sub.status !== 'terminated') {
      // The last live item ending ends the subscription too.
      const remaining = await this.em.find(CpqInventorySubscriptionItem, {
        subscriptionId: sub.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $nin: [...INVENTORY_TERMINAL_STATUSES] },
      })
      const live = (remaining ?? []).filter((item) => !itemIds.includes(item.id))
      if (live.length === 0) {
        writeStatusRowState(sub, { ...statusRowState(sub), status: 'terminated', statusFromDate: fromDate, statusToDate: null, statusChargeBehavior: null, statusReason: reason, statusReasonCode: reasonCode, scheduled: [] })
        sub.terminatedAt = now
      }
    }
    await this.em.flush()
    await this.recomputeSubscriptionAggregatesInPlace(sub, scope)
  }

  /**
   * Daily job (review #3): makes the status dates come true for one
   * organization. Stops whose end date has passed run again from the next day,
   * and scheduled changes whose date has come are applied, with the same writes,
   * change-log entry and events as an action taken that day. Billing already
   * holds these dates, so the events are replays there (no-ops).
   *
   * Idempotent: a row that was processed no longer matches the queries.
   *
   * `asOfDate` (spec 2026-12-10, UC-C10, CA4) runs it as of another day:
   * changes due on or before that day are applied. The daily job and the CLI
   * without `--as-of` pass nothing (today, UTC). The caller checks a future
   * day against `allowFutureProcessingDates` (`lib/statusScheduleRun.ts`).
   */
  async applyDueStatusChanges(scope: TenantScope, asOfDate: string = todayIso()): Promise<DueStatusChangesResult> {
    const today = asOfDate
    const base = { organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null }
    const expired = { status: { $in: [...STOP_STATUSES] }, statusToDate: { $lt: today } }
    // JSON property query on the first scheduled date (`metadata.nextScheduledStatusDate`).
    // Ended rows never come back (review #1): their schedules are cleared when
    // they end, and the filter keeps rows written before that out of the batch.
    const due = { status: { $nin: [...INVENTORY_TERMINAL_STATUSES] }, metadata: { [NEXT_SCHEDULED_STATUS_DATE_KEY]: { $lte: today } } }
    let subscriptions = 0
    let items = 0
    for (let round = 0; round < DUE_STATUS_MAX_ROUNDS; round++) {
      const options = { limit: DUE_STATUS_BATCH, orderBy: { id: 'asc' } } as never
      // Sequential: one EntityManager, one connection.
      const expiredSubs = await this.em.find(CpqInventorySubscription, { ...base, ...expired } as never, options)
      const dueSubs = await this.em.find(CpqInventorySubscription, { ...base, ...due } as never, options)
      const expiredItems = await this.em.find(CpqInventorySubscriptionItem, { ...base, ...expired } as never, options)
      const dueItems = await this.em.find(CpqInventorySubscriptionItem, { ...base, ...due } as never, options)
      const subscriptionIds = new Set<string>()
      for (const row of [...(expiredSubs ?? []), ...(dueSubs ?? [])]) subscriptionIds.add(row.id)
      for (const row of [...(expiredItems ?? []), ...(dueItems ?? [])]) subscriptionIds.add(row.subscriptionId)
      if (subscriptionIds.size === 0) break
      for (const subscriptionId of subscriptionIds) {
        const result = await this.applyDueForSubscription(subscriptionId, scope, today)
        if (result > 0) subscriptions += 1
        items += result
      }
    }
    return { subscriptions, items }
  }

  private async applyDueForSubscription(subscriptionId: string, scope: TenantScope, today: string): Promise<number> {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id: subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) return 0
    if (isTerminalStatus(sub.status)) {
      // An ended subscription is never paused or resumed again. Items left
      // live under it drop their schedules so they stop matching the job.
      const stale = (await this.em.find(CpqInventorySubscriptionItem, {
        subscriptionId: sub.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })) ?? []
      clearScheduledStatuses(sub)
      for (const item of stale) clearScheduledStatuses(item)
      await this.em.flush()
      return 0
    }
    const beforeSnapshot = await this.snapshotSubscription(sub, scope)
    const liveItems = (await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      status: { $nin: [...INVENTORY_TERMINAL_STATUSES] },
    })) ?? []

    const now = new Date()
    const subDue = dueStatusSteps(statusRowState(sub), today)
    const lineChanges: Array<Record<string, unknown>> = []
    // One event per distinct change (resume day / scheduled change), like the
    // action that would have been taken that day.
    const groups = new Map<string, { request: StatusActionRequest; itemIds: string[] }>()
    const ended: CpqInventorySubscriptionItem[] = []
    for (const item of liveItems) {
      const steps = dueStatusSteps(statusRowState(item), today)
      if (steps.length === 0) continue
      for (const step of steps) {
        lineChanges.push({
          action: 'status',
          itemId: item.id,
          fromStatus: step.fromStatus,
          toStatus: step.next.status,
          effectiveDate: step.request.fromDate,
          ...(step.request.reasonCode ? { statusReasonCode: step.request.reasonCode } : {}),
          applied: true,
        })
        const key = JSON.stringify(step.request)
        const group = groups.get(key) ?? { request: step.request, itemIds: [] }
        group.itemIds.push(item.id)
        groups.set(key, group)
      }
      const last = steps[steps.length - 1]
      writeStatusRowState(item, last.next)
      if (last.next.status === 'terminated') ended.push(item)
    }
    if (subDue.length > 0) {
      const last = subDue[subDue.length - 1]
      writeStatusRowState(sub, last.next)
      if (last.next.status === 'suspended') sub.suspendedAt = now
      if (last.next.status === 'active') sub.suspendedAt = null
      if (last.next.status === 'terminated') sub.terminatedAt = now
    }
    if (lineChanges.length === 0 && subDue.length === 0) return 0
    const wholeTerminated = subDue.some((step) => step.next.status === 'terminated')
    if (ended.length > 0 || wholeTerminated) {
      const endDate = wholeTerminated ? subDue[subDue.length - 1].request.fromDate : isoDay(ended[0]?.statusFromDate) ?? today
      await this.finishTermination(sub, ended, wholeTerminated, endDate, sub.statusReason ?? null, scope, now, readStatusReasonCode(sub.metadata))
    }

    await this.em.flush()
    await this.rollUpStatus(sub, scope, now)
    const afterSnapshot = await this.snapshotSubscription(sub, scope)
    const log = this.createChangeLog({
      subscription: sub,
      changeType: 'status',
      performedByUserId: null,
      beforeSnapshot,
      afterSnapshot,
      lineChanges,
      reasonCode: STATUS_CHANGE_APPLIED_REASON,
      reasonText: null,
    })
    sub.lastChangeLogId = log.id
    await this.em.flush()

    for (const group of groups.values()) {
      const event = statusActionEvent(scope, sub.id, group.itemIds, group.request, !wholeTerminated, [])
      await emitCpqEvent(event.id as never, event.payload as never)
    }
    return lineChanges.length
  }

  /**
   * Legacy status endpoint (`POST /inventory/subscriptions/status`): a target
   * status that is a D6 action goes through `applyStatusAction`, so it now
   * emits its event too (closes the "suspend/terminate from inventory emits
   * nothing" gap). Other moves (pending → active, expired, superseded) keep the
   * plain state-machine transition.
   */
  async changeSubscriptionStatus(
    id: string,
    targetStatus: string,
    scope: TenantScope,
    options: Omit<ApplyStatusActionInput, 'subscriptionId' | 'action' | 'subscriptionItemId'> = {},
  ) {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }
    const action = statusActionFor(sub.status, targetStatus)
    if (!action) return this.transitionSubscriptionStatus(id, targetStatus, scope)
    const result = await this.applyStatusAction({ ...options, subscriptionId: id, action }, scope)
    return result.subscription
  }

  /** The customer's display name, for read models (null when not found). */
  async resolveCustomerName(customerId: string | null | undefined, scope: TenantScope): Promise<string | null> {
    return resolveCustomerDisplayName(this.em, customerId, scope)
  }

  /** Name and kind of the customer, for the detail page's link. */
  async resolveCustomer(customerId: string | null | undefined, scope: TenantScope): Promise<CustomerRef | null> {
    return resolveCustomerRef(this.em, customerId, scope)
  }

  /**
   * Customer name and kind for a page of subscriptions (spec 2026-12-15, C2),
   * in one batched read of the shared customer entity (person or company).
   */
  private async withCustomerRefs(items: CpqInventorySubscription[], scope: TenantScope): Promise<SubscriptionListRow[]> {
    const customers = await resolveCustomerRefs(this.em, items.map((item) => item.customerId), scope)
    return items.map((item) => {
      const customer = customers.get(item.customerId)
      return { ...item, customerName: customer?.name ?? null, customerKind: customer?.kind ?? null } as SubscriptionListRow
    })
  }

  /**
   * True when the source quote is internal (spec 2026-12-15, C1), so the
   * subscription and asset pages hide its link. False for no / a missing quote.
   */
  async isInternalQuote(quoteId: string | null | undefined, scope: TenantScope): Promise<boolean> {
    if (!quoteId) return false
    return (await findInternalQuoteIds(this.em, [quoteId], scope)).has(quoteId)
  }

  // ═══════════════════════════════════════════════════════════════
  //  Subscription Items
  // ═══════════════════════════════════════════════════════════════

  async listSubscriptionItems(filters: SubscriptionItemListFilters, scope: TenantScope) {
    const where: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }

    if (filters.subscriptionId) where.subscriptionId = filters.subscriptionId
    if (filters.parentItemId) where.parentItemId = filters.parentItemId
    if (filters.status) where.status = filters.status

    return this.em.find(CpqInventorySubscriptionItem, where, {
      orderBy: { sortOrder: 'asc' },
    })
  }

  async addSubscriptionItem(subscriptionId: string, input: CreateSubscriptionItemInput, scope: TenantScope) {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id: subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }

    if (input.parentItemId) {
      const parent = await this.em.findOne(CpqInventorySubscriptionItem, {
        id: input.parentItemId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (!parent) throw { status: 404, error: 'Parent item not found' }
      if (parent.subscriptionId !== subscriptionId) {
        throw { status: 409, error: 'Parent item does not belong to this subscription' }
      }
    }

    const item = this.em.create(CpqInventorySubscriptionItem, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      subscriptionId,
      customerId: sub.customerId,
      parentItemId: input.parentItemId ?? null,
      productId: input.productId ?? null,
      offeringId: input.offeringId ?? null,
      specId: input.specId ?? null,
      name: input.name,
      status: 'pending',
      configuration: input.configuration ?? {},
      charges: input.charges ?? null,
      mrcAmount: String(input.mrcAmount ?? 0),
      nrcAmount: String(input.nrcAmount ?? 0),
      currencyCode: input.currencyCode ?? sub.currencyCode,
      quantity: input.quantity ?? 1,
      capacityTotal: input.capacityTotal != null ? String(input.capacityTotal) : null,
      capacityUsed: null,
      capacityUnit: input.capacityUnit ?? null,
      sourceQuoteLineId: input.sourceQuoteLineId ?? null,
      metadata: input.metadata ?? null,
      sortOrder: input.sortOrder ?? 0,
    })
    this.em.persist(item)

    await this.em.flush()
    await this.recomputeSubscriptionAggregates(subscriptionId, scope)

    return item
  }

  async updateSubscriptionItem(id: string, updates: UpdateSubscriptionItemInput, scope: TenantScope) {
    const item = await this.em.findOne(CpqInventorySubscriptionItem, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!item) throw { status: 404, error: 'Subscription item not found' }

    if (updates.name !== undefined) item.name = updates.name
    if (updates.metadata !== undefined) item.metadata = updates.metadata
    if (updates.capacityTotal !== undefined) item.capacityTotal = updates.capacityTotal != null ? String(updates.capacityTotal) : null
    if (updates.capacityUsed !== undefined) item.capacityUsed = updates.capacityUsed != null ? String(updates.capacityUsed) : null
    if (updates.capacityUnit !== undefined) item.capacityUnit = updates.capacityUnit
    if (updates.sortOrder !== undefined) item.sortOrder = updates.sortOrder

    await this.em.flush()
    return item
  }

  /**
   * Soft-deletes one subscription item. After the flush it emits an
   * item-level `cpq.subscription.terminated`, effective today, so the
   * connector ends the item's Billing Items (and its devices' ones).
   * No event for an item already terminal (terminated / expired /
   * superseded): its billing has ended, or moved with an ARC merge whose
   * Billing Items still carry this source item id, and must not end there.
   */
  async deleteSubscriptionItem(id: string, scope: TenantScope) {
    const item = await this.em.findOne(CpqInventorySubscriptionItem, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!item) throw { status: 404, error: 'Subscription item not found' }

    item.deletedAt = new Date()
    await this.em.flush()
    await this.recomputeSubscriptionAggregates(item.subscriptionId, scope)
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id: item.subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (sub) {
      await this.rollUpStatus(sub, scope, new Date())
      await this.em.flush()
    }
    if (!isTerminalStatus(item.status)) {
      await emitCpqEvent('cpq.subscription.terminated' as never, deletionTerminatedPayload(scope, item.subscriptionId, [item.id], false) as never)
    }

    return { success: true }
  }

  // ═══════════════════════════════════════════════════════════════
  //  Assets
  // ═══════════════════════════════════════════════════════════════

  async listAssets(filters: AssetListFilters, scope: TenantScope): Promise<PaginatedResult<CpqInventoryAsset>> {
    const page = Math.max(1, filters.page ?? 1)
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 50))
    const offset = (page - 1) * pageSize

    const where: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }

    if (filters.customerId) where.customerId = filters.customerId
    if (filters.status) {
      where.status = Array.isArray(filters.status)
        ? { $in: filters.status }
        : filters.status
    }
    if (filters.assetType) where.assetType = filters.assetType
    if (filters.productId) where.productId = filters.productId
    if (filters.subscriptionId) where.subscriptionId = filters.subscriptionId
    if (filters.subscriptionItemId) where.subscriptionItemId = filters.subscriptionItemId

    const search = cleanSearchTerm(filters.search)
    if (search) {
      // UC-C2: a searchable device detail (serial, MAC) matches exactly.
      const byValue = await findAssetIdsByAttributeValue(this.em, scope, { value: search })
      Object.assign(where, anyOf([
        ...(await searchAlternatives(search, ASSET_SEARCH_COLUMNS)),
        ...(byValue.length > 0 ? [{ id: { $in: byValue } }] : []),
      ]))
    }

    const attributeValue = filters.attributeValue?.trim()
    const attributeKey = filters.attributeKey?.trim()
    if (attributeValue) {
      where.id = { $in: await findAssetIdsByAttributeValue(this.em, scope, { value: attributeValue, attributeKey }) }
    } else if (attributeKey) {
      const rows = await this.em.find(CpqAssetAttributeValue, {
        attributeKey,
        releasedAt: null,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      }, { limit: 500 })
      where.id = { $in: [...new Set(rows.map((row) => row.assetId))] }
    }

    const sortField = filters.sortField ?? 'createdAt'
    const sortDir = filters.sortDir === 'asc' ? 'asc' : 'desc'

    const [items, total] = await this.em.findAndCount(
      CpqInventoryAsset,
      where,
      { limit: pageSize, offset, orderBy: { [sortField]: sortDir } },
    )

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    }
  }

  async getAsset(assetId: string, scope: TenantScope) {
    const asset = await this.em.findOne(CpqInventoryAsset, {
      id: assetId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!asset) throw { status: 404, error: 'Asset not found' }
    return asset
  }

  async createAsset(input: CreateAssetInput, scope: TenantScope) {
    const code = input.code ?? await this.generateAssetCode(scope)

    if (input.subscriptionId) {
      const sub = await this.em.findOne(CpqInventorySubscription, {
        id: input.subscriptionId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (!sub) throw { status: 404, error: 'Subscription not found' }
    }

    if (input.subscriptionItemId) {
      const item = await this.em.findOne(CpqInventorySubscriptionItem, {
        id: input.subscriptionItemId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (!item) throw { status: 404, error: 'Subscription item not found' }
    }

    const asset = this.em.create(CpqInventoryAsset, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      customerId: input.customerId,
      subscriptionId: input.subscriptionId ?? null,
      subscriptionItemId: input.subscriptionItemId ?? null,
      productId: input.productId ?? null,
      offeringId: input.offeringId ?? null,
      specId: input.specId ?? null,
      code,
      name: input.name,
      description: input.description ?? null,
      status: 'pending',
      assetType: input.assetType ?? 'one_time',
      currencyCode: input.currencyCode ?? await getBaseCurrencyCode(this.em, scope),
      purchasePrice: String(input.purchasePrice ?? 0),
      quantity: input.quantity ?? 1,
      purchaseDate: toDateColumn(input.purchaseDate),
      deliveryDate: toDateColumn(input.deliveryDate),
      configuration: input.configuration ?? {},
      charges: input.charges ?? null,
      sourceQuoteId: input.sourceQuoteId ?? null,
      sourceOrderId: input.sourceOrderId ?? null,
      sourceQuoteLineId: input.sourceQuoteLineId ?? null,
      metadata: input.metadata ?? null,
    })
    this.em.persist(asset)

    await this.em.flush()
    return asset
  }

  /**
   * Updates an asset's own fields. A `configuration` patch (spec 2026-12-10
   * UC-C2, rule 7b) captures device details after installation: it runs in
   * one transaction with the other fields, through `captureFulfillmentValues`.
   */
  async updateAsset(
    id: string,
    updates: UpdateAssetInput,
    scope: TenantScope,
    options: { performedByUserId?: string | null } = {},
  ): Promise<CpqInventoryAsset> {
    if (updates.configuration !== undefined) {
      const { configuration: patch, ...fields } = updates
      return this.em.transactional(async (transaction): Promise<CpqInventoryAsset> => {
        const bound = this.withEntityManager(transaction as EntityManager)
        const asset: CpqInventoryAsset = await bound.updateAsset(id, fields, scope)
        return bound.captureFulfillmentValues(asset, patch, scope, {
          performedByUserId: options.performedByUserId ?? null,
        })
      })
    }

    const asset = await this.em.findOne(CpqInventoryAsset, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!asset) throw { status: 404, error: 'Asset not found' }

    if (updates.name !== undefined) asset.name = updates.name
    if (updates.description !== undefined) asset.description = updates.description
    if (updates.assetType !== undefined) asset.assetType = updates.assetType
    if (updates.deliveryDate !== undefined) asset.deliveryDate = toDateColumn(updates.deliveryDate)
    if (updates.metadata !== undefined) asset.metadata = updates.metadata

    await this.em.flush()
    return asset
  }

  /**
   * Captures fulfillment-time values (device details) on an asset (spec
   * 2026-12-10 CPQ dated fulfillment operations, UC-C2, rules 7-9): validates
   * the patch against the attributes of the asset's specification, claims
   * unique / searchable values in `CpqAssetAttributeValue` (advisory lock per
   * value, holder must not be a live asset), merges the values into the
   * asset's `configuration` and writes a `fulfillment` change-log entry on the
   * asset's subscription. Design-time and run-time values stay as copied at
   * sale (CD5).
   *
   * Needs an open transaction on this service's EntityManager: the order
   * activation (bound service, CA1) and `updateAsset` provide it, so a
   * refusal leaves nothing written. Refusals are coded 422
   * `CpqCatalogRuleError`s: `cpq.asset.fulfillment_value_invalid`,
   * `cpq.asset.fulfillment_value_required`, `cpq.asset.attribute_value_taken`.
   */
  async captureFulfillmentValues(
    assetOrId: CpqInventoryAsset | string,
    patch: Record<string, unknown>,
    scope: TenantScope,
    options: CaptureFulfillmentOptions = {},
  ): Promise<CpqInventoryAsset> {
    const asset = typeof assetOrId === 'string'
      ? await this.em.findOne(CpqInventoryAsset, {
          id: assetOrId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
      : assetOrId
    if (!asset) throw { status: 404, error: 'Asset not found' }

    const attributes = await loadFulfillmentAttributes(this.em, asset.specId, scope)
    const plan = planFulfillmentCapture(attributes, asset, patch, {
      requireAll: options.requireAll,
      orderLineId: options.orderLineId,
    })
    if (plan.changes.length === 0) return asset

    const now = new Date()
    try {
      await claimAttributeValues(this.em, asset, plan.changes, scope, now)
      asset.configuration = plan.configuration

      const subscription = asset.subscriptionId
        ? await this.em.findOne(CpqInventorySubscription, {
            id: asset.subscriptionId,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
          })
        : null
      if (subscription) {
        const lineChanges = plan.changes.map((change) => ({
          action: 'fulfillment',
          assetId: asset.id,
          assetCode: asset.code,
          assetName: asset.name,
          attributeKey: change.attribute.code,
          attributeName: change.attribute.name,
          previousValue: change.previous ?? null,
          value: change.value ?? null,
          ...(options.orderLineId ? { orderLineId: options.orderLineId } : {}),
          ...(options.sourceOrderId ? { sourceOrderId: options.sourceOrderId } : {}),
        }))
        // A new subscription's device details belong to its initial definition:
        // they join the `created` entry written by the same activation, found by
        // (subscription, source order), which is unique. Not by
        // `lastChangeLogId`: that is assigned before the entry's id exists.
        const createdEntry = options.initial && options.sourceOrderId
          ? await this.em.findOne(CpqSubscriptionChangeLog, {
              subscriptionId: subscription.id,
              sourceOrderId: options.sourceOrderId,
              changeType: 'created',
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
            })
          : null
        if (createdEntry && createdEntry.changeType === 'created') {
          createdEntry.lineChanges = [...(createdEntry.lineChanges ?? []), ...lineChanges]
        } else {
          // The order id goes on the entries, not on the row: the activation's
          // `created` entry already holds (sourceOrderId, subscriptionId).
          this.createChangeLog({
            subscription,
            changeType: 'fulfillment',
            performedByUserId: options.performedByUserId ?? null,
            beforeSnapshot: null,
            afterSnapshot: null,
            lineChanges,
          })
        }
      }
      await this.em.flush()
    } catch (err) {
      // A concurrent claim of the same value passed the check and committed first.
      if (isUniqueViolationError(err)) throw concurrentClaimError(plan.changes)
      throw err
    }
    return asset
  }

  async deleteAsset(id: string, scope: TenantScope) {
    const asset = await this.em.findOne(CpqInventoryAsset, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!asset) throw { status: 404, error: 'Asset not found' }

    asset.deletedAt = new Date()
    await this.em.flush()
    return { success: true }
  }

  async transitionAssetStatus(id: string, targetStatus: string, scope: TenantScope) {
    const asset = await this.em.findOne(CpqInventoryAsset, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!asset) throw { status: 404, error: 'Asset not found' }

    const currentStatus = asset.status as InventoryAssetStatus
    const allowed = INVENTORY_ASSET_TRANSITIONS[currentStatus] ?? []
    if (!allowed.includes(targetStatus as InventoryAssetStatus)) {
      throw { status: 409, error: `Cannot transition from '${asset.status}' to '${targetStatus}'` }
    }

    asset.status = targetStatus
    await this.em.flush()
    return asset
  }

  // ═══════════════════════════════════════════════════════════════
  //  Customer View
  // ═══════════════════════════════════════════════════════════════

  async getCustomerInventory(customerId: string, filters: CustomerInventoryFilters, scope: TenantScope) {
    const baseWhere: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      customerId,
    }

    const subTerminalStatuses = ['terminated', 'expired']
    const itemTerminalStatuses = ['terminated', 'expired']
    const assetTerminalStatuses = ['returned']

    const subWhere: Record<string, unknown> = { ...baseWhere }
    const itemWhere: Record<string, unknown> = { ...baseWhere }
    const assetWhere: Record<string, unknown> = { ...baseWhere }

    if (filters.status) {
      const statuses = Array.isArray(filters.status) ? filters.status : [filters.status]
      subWhere.status = { $in: statuses }
      itemWhere.status = { $in: statuses }
      assetWhere.status = { $in: statuses }
    } else if (!filters.includeTerminated) {
      subWhere.status = { $nin: subTerminalStatuses }
      itemWhere.status = { $nin: itemTerminalStatuses }
      assetWhere.status = { $nin: assetTerminalStatuses }
    }

    if (filters.productId) {
      subWhere.id = { $in: await this.subscriptionIdsForProduct(filters.productId, scope) }
      itemWhere.productId = filters.productId
      assetWhere.productId = filters.productId
    }

    const [subscriptions, subscriptionItems, assets] = await Promise.all([
      this.em.find(CpqInventorySubscription, subWhere, { orderBy: { createdAt: 'desc' } }),
      this.em.find(CpqInventorySubscriptionItem, itemWhere, { orderBy: { sortOrder: 'asc' } }),
      this.em.find(CpqInventoryAsset, assetWhere, { orderBy: { createdAt: 'desc' } }),
    ])

    // Grace keeps the service on (and billed), so it counts as active.
    const inService = subscriptions.filter((s) => s.status === 'active' || s.status === 'grace')
    const activeSubscriptions = inService.length
    const totalMrc = inService
      .reduce((sum, s) => sum + Number(s.mrcAmount), 0)
    const activeAssets = assets.filter((a) => a.status === 'active').length
    const pendingItems = subscriptionItems.filter((i) => i.status === 'pending').length

    const currencyCode = subscriptions[0]?.currencyCode ?? assets[0]?.currencyCode ?? await getBaseCurrencyCode(this.em, scope)

    return {
      customerId,
      subscriptions,
      subscriptionItems,
      assets,
      summary: {
        activeSubscriptions,
        totalMrc,
        activeAssets,
        pendingItems,
        currencyCode,
      },
    }
  }

  async getCustomerParentItems(
    customerId: string,
    filters: { productId?: string; offeringId?: string },
    scope: TenantScope,
  ) {
    const where: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      customerId,
      parentItemId: null,
      status: 'active',
    }

    if (filters.productId) where.productId = filters.productId
    if (filters.offeringId) where.offeringId = filters.offeringId

    return this.em.find(CpqInventorySubscriptionItem, where, {
      orderBy: { sortOrder: 'asc' },
    })
  }

  // ═══════════════════════════════════════════════════════════════
  //  ARC (Amend / Renew / Cancel) — XD-250
  //
  //  Mutate-in-place primitives invoked by cpqOrderService.activateOrder
  //  per attached target subscription. Each method:
  //    • is idempotent on (sourceOrderId, subscriptionId), enforced via the
  //      DB-level UNIQUE on cpq_subscription_change_logs;
  //    • takes optimistic lock on subscription.version (MikroORM auto-bumps);
  //    • writes a CpqSubscriptionChangeLog row and updates
  //      subscription.lastChangeLogId.
  //
  //  Event emission is the caller's job (centralized in cpqOrderService
  //  AFTER the activation transaction commits).
  // ═══════════════════════════════════════════════════════════════

  async findExpiringSubscriptions(
    filters: {
      withinDays?: number
      customerId?: string
      billingCycle?: string
      status?: string
      page?: number
      pageSize?: number
    },
    scope: TenantScope,
  ): Promise<PaginatedResult<SubscriptionListRow>> {
    const withinDays = Math.min(365, Math.max(1, filters.withinDays ?? 30))
    // Default: the subscriptions in service (grace keeps the service on).
    const status = filters.status ?? { $in: ['active', 'grace'] }
    const page = Math.max(1, filters.page ?? 1)
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 50))
    const offset = (page - 1) * pageSize

    const now = new Date()
    const horizon = new Date(now.getTime() + withinDays * 24 * 60 * 60 * 1000)

    const where: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      status,
      currentTermEnd: { $gte: now, $lte: horizon },
    }
    if (filters.customerId) where.customerId = filters.customerId
    if (filters.billingCycle) where.billingCycle = filters.billingCycle

    const [items, total] = await this.em.findAndCount(
      CpqInventorySubscription,
      where,
      { limit: pageSize, offset, orderBy: { currentTermEnd: 'asc' } },
    )

    return { items: await this.withCustomerRefs(items, scope), total, page, pageSize, totalPages: Math.ceil(total / pageSize) }
  }

  async listChangeLog(
    subscriptionId: string,
    filters: { page?: number; pageSize?: number },
    scope: TenantScope,
  ): Promise<PaginatedResult<CpqSubscriptionChangeLog>> {
    const page = Math.max(1, filters.page ?? 1)
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 50))
    const offset = (page - 1) * pageSize

    const where = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      subscriptionId,
    }

    const [items, total] = await this.em.findAndCount(
      CpqSubscriptionChangeLog,
      where,
      { limit: pageSize, offset, orderBy: { createdAt: 'desc' } },
    )

    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) }
  }

  async applyAmendment(input: ApplyAmendmentInput, scope: TenantScope): Promise<ApplyArcResult> {
    const idempotent = await this.findIdempotentChangeLog(
      input.sourceOrderId,
      input.subscriptionId,
      scope,
    )
    if (idempotent) {
      const sub = await this.requireSubscription(input.subscriptionId, scope)
      return { changeLog: idempotent, subscription: sub }
    }

    const sub = await this.requireSubscription(input.subscriptionId, scope)
    const beforeSnapshot = await this.snapshotSubscription(sub, scope)

    const { lineChangeSummary, topLevelSwap } = await this.applyLineChanges(
      sub,
      input.lineChanges,
      scope,
      null,
    )
    // A plan change renames the subscription after the new plan (Walix item 5).
    sub.name = renameAfterItemSwap(sub.name, topLevelSwap.removed, topLevelSwap.added)

    await this.recomputeSubscriptionAggregatesInPlace(sub, scope)

    await this.em.flush()
    await this.rollUpStatus(sub, scope, new Date())

    const afterSnapshot = await this.snapshotSubscription(sub, scope)

    const log = this.createChangeLog({
      subscription: sub,
      changeType: 'amend',
      sourceQuoteId: input.sourceQuoteId,
      sourceOrderId: input.sourceOrderId,
      performedByUserId: input.performedByUserId,
      effectiveAt: input.effectiveAt ?? null,
      beforeSnapshot,
      afterSnapshot,
      lineChanges: lineChangeSummary,
    })

    sub.lastChangeLogId = log.id
    await this.em.flush()

    return { changeLog: log, subscription: sub }
  }

  async applyRenewal(input: ApplyRenewalInput, scope: TenantScope): Promise<ApplyArcResult> {
    const idempotent = await this.findIdempotentChangeLog(
      input.sourceOrderId,
      input.subscriptionId,
      scope,
    )
    if (idempotent) {
      const sub = await this.requireSubscription(input.subscriptionId, scope)
      return { changeLog: idempotent, subscription: sub }
    }

    const sub = await this.requireSubscription(input.subscriptionId, scope)
    const beforeSnapshot = await this.snapshotSubscription(sub, scope)
    const oldTermStart = sub.currentTermStart
    const oldTermEnd = sub.currentTermEnd
    const oldTermMonths = sub.termMonths

    const newStart = toDate(input.term.newTermStart)
    const newEnd = toDate(input.term.newTermEnd)
    sub.currentTermStart = toDateColumn(newStart)
    sub.currentTermEnd = toDateColumn(newEnd)
    if (input.term.newTermMonths != null) sub.termMonths = input.term.newTermMonths

    const { lineChangeSummary, topLevelSwap } = await this.applyLineChanges(
      sub,
      input.lineChanges,
      scope,
      null,
    )
    // A renewal that changes the plan renames the subscription too.
    sub.name = renameAfterItemSwap(sub.name, topLevelSwap.removed, topLevelSwap.added)

    await this.recomputeSubscriptionAggregatesInPlace(sub, scope)

    await this.em.flush()
    await this.rollUpStatus(sub, scope, new Date())

    const afterSnapshot = await this.snapshotSubscription(sub, scope)

    const log = this.createChangeLog({
      subscription: sub,
      changeType: 'renew',
      sourceQuoteId: input.sourceQuoteId,
      sourceOrderId: input.sourceOrderId,
      performedByUserId: input.performedByUserId,
      beforeSnapshot,
      afterSnapshot,
      lineChanges: lineChangeSummary,
      termChange: {
        oldTermStart: toIsoOrNull(oldTermStart),
        newTermStart: newStart.toISOString(),
        oldTermEnd: toIsoOrNull(oldTermEnd),
        newTermEnd: newEnd.toISOString(),
        oldTermMonths: oldTermMonths ?? null,
        newTermMonths: input.term.newTermMonths ?? oldTermMonths ?? null,
      },
    })

    sub.lastChangeLogId = log.id
    await this.em.flush()

    return { changeLog: log, subscription: sub }
  }

  async applyMergeRenewal(
    input: ApplyMergeRenewalInput,
    scope: TenantScope,
  ): Promise<ApplyMergeRenewalResult> {
    if (input.sourceIds.length < 2) {
      throw { status: 400, error: 'Merge requires at least two source subscriptions' }
    }

    // Idempotency: if every source already has a merge-source ChangeLog row
    // for this order, the merge has been applied — re-fetch and return.
    const existingSourceLogs = await this.em.find(CpqSubscriptionChangeLog, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      sourceOrderId: input.sourceOrderId,
      subscriptionId: { $in: input.sourceIds },
      changeType: 'merge-source',
    })
    if (existingSourceLogs.length === input.sourceIds.length) {
      const mergeResult = await this.em.findOne(CpqSubscriptionChangeLog, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        sourceOrderId: input.sourceOrderId,
        changeType: 'merge-result',
      })
      if (mergeResult) {
        const m = await this.requireSubscription(mergeResult.subscriptionId, scope)
        return {
          mergedSubscription: m,
          mergeResultChangeLog: mergeResult,
          sourceChangeLogs: existingSourceLogs,
        }
      }
    }

    // Validate sources: same customer/currency/billingCycle, all in ARC_SUBSCRIPTION_STATUSES.
    const sources = await this.em.find(CpqInventorySubscription, {
      id: { $in: input.sourceIds },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (sources.length !== input.sourceIds.length) {
      throw { status: 404, error: 'One or more source subscriptions not found' }
    }
    const customers = new Set(sources.map((s) => s.customerId))
    const currencies = new Set(sources.map((s) => s.currencyCode))
    const cycles = new Set(sources.map((s) => s.billingCycle))
    if (customers.size > 1 || currencies.size > 1 || cycles.size > 1) {
      throw {
        status: 400,
        error: 'Merge sources must share customer, currency, and billing cycle',
      }
    }
    for (const s of sources) {
      if (!isArcSubscriptionStatus(s.status)) {
        throw {
          status: 409,
          error: `Source subscription ${s.id} is in '${s.status}' status: it must be active, in grace or suspended to merge`,
        }
      }
    }

    const customerId = sources[0].customerId
    const currencyCode = sources[0].currencyCode
    const billingCycle = sources[0].billingCycle

    const beforeSnapshots = new Map<string, Record<string, unknown>>()
    for (const s of sources) {
      beforeSnapshots.set(s.id, await this.snapshotSubscription(s, scope))
    }

    // Create the new merge sub M.
    const newTermStart = toDate(input.term.newTermStart)
    const newTermEnd = toDate(input.term.newTermEnd)
    const code =
      input.mergeMeta.newSubCode ?? (await this.generateSubscriptionCode(scope))
    const name = input.mergeMeta.newSubName ?? `Merged contract`

    // Pre-generate id so child rows referenced before flush (carry-over items
    // FK to subscriptionId, asset migration FK update) don't depend on the
    // intervening flush() to populate it. Matches the createSubscription pattern.
    const newSubId = crypto.randomUUID()
    const m = this.em.create(CpqInventorySubscription, {
      id: newSubId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      customerId,
      code,
      name,
      status: 'active',
      billingCycle,
      currencyCode,
      mrcAmount: '0',
      nrcAmount: '0',
      currentTermStart: toDateColumn(newTermStart),
      currentTermEnd: toDateColumn(newTermEnd),
      termMonths: input.term.newTermMonths ?? null,
      autoRenew: true,
      activatedAt: new Date(),
      sourceQuoteId: input.sourceQuoteId,
      sourceOrderId: input.sourceOrderId,
    })
    this.em.persist(m)
    await this.em.flush()

    // Carry-over phase: clone every source's active items onto M.
    // Build sourceItemId → newItemIdOnM map for line resolution.
    const sourceItemToNewItem = new Map<string, string>()
    // Bundle hierarchy: parents are re-linked once every source is cloned.
    const clonedWithParent: Array<{ cloned: CpqInventorySubscriptionItem; sourceParentId: string }> = []

    for (const source of sources) {
      const activeItems = await this.em.find(CpqInventorySubscriptionItem, {
        subscriptionId: source.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $nin: ['terminated', 'expired', 'superseded'] },
      })
      for (const item of activeItems) {
        // Pre-generate the cloned item id — `defaultRaw: 'gen_random_uuid()'`
        // only fires at INSERT, so without this `cloned.id` is undefined right
        // after em.create(). Then `sourceItemToNewItem.set(item.id, cloned.id)`
        // would store undefined and the line-change translation below would
        // fall back to the source-sub item id, which doesn't exist on the new
        // merged sub M → applyLineChanges throws 404 at activation.
        const clonedId = crypto.randomUUID()
        const cloned = this.em.create(CpqInventorySubscriptionItem, {
          id: clonedId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          subscriptionId: m.id,
          customerId,
          parentItemId: null,
          productId: item.productId ?? null,
          offeringId: item.offeringId ?? null,
          specId: item.specId ?? null,
          name: item.name,
          status: 'active',
          configuration: { ...item.configuration },
          charges: item.charges ? [...item.charges] : null,
          mrcAmount: item.mrcAmount,
          nrcAmount: item.nrcAmount,
          currencyCode: item.currencyCode,
          quantity: item.quantity,
          capacityTotal: item.capacityTotal,
          capacityUsed: item.capacityUsed,
          capacityUnit: item.capacityUnit,
          // Carry-over marker: sourceQuoteLineId stays null so the operator can
          // distinguish from operator-add lines later.
          sourceQuoteLineId: null,
          metadata: item.metadata,
          sortOrder: item.sortOrder,
        })
        this.em.persist(cloned)
        sourceItemToNewItem.set(item.id, clonedId)
        if (item.parentItemId) clonedWithParent.push({ cloned, sourceParentId: item.parentItemId })
      }
    }
    // Keep bundle components under their (cloned) bundle item, so later
    // ARC quotes still price and validate them as a bundle. A parent that was
    // not carried over (no longer live) leaves the child top-level.
    for (const { cloned, sourceParentId } of clonedWithParent) {
      cloned.parentItemId = sourceItemToNewItem.get(sourceParentId) ?? null
    }
    await this.em.flush()

    // Migrate assets: every source's assets switch FK to M (and to the new
    // item id mapped from the original source item id).
    for (const source of sources) {
      const assets = await this.em.find(CpqInventoryAsset, {
        subscriptionId: source.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $nin: ['returned', 'cancelled'] },
      })
      for (const asset of assets) {
        asset.subscriptionId = m.id
        if (asset.subscriptionItemId) {
          const newItemId = sourceItemToNewItem.get(asset.subscriptionItemId)
          if (newItemId) asset.subscriptionItemId = newItemId
        }
      }
    }
    await this.em.flush()

    // Operator-edit phase: apply lineChanges on M's combined item set.
    // For cancel/modify lines, sourceSubscriptionItemId references an item on
    // one of the source subs — translate to the corresponding new item on M.
    const translatedChanges: ArcLineChange[] = input.lineChanges.map((lc) => {
      if (
        (lc.action === 'cancel' || lc.action === 'modify') &&
        lc.sourceSubscriptionItemId
      ) {
        const newItemId = sourceItemToNewItem.get(lc.sourceSubscriptionItemId)
        return {
          ...lc,
          sourceSubscriptionItemId: newItemId ?? lc.sourceSubscriptionItemId,
        }
      }
      return lc
    })

    const { lineChangeSummary } = await this.applyLineChanges(
      m,
      translatedChanges,
      scope,
      null,
    )

    await this.recomputeSubscriptionAggregatesInPlace(m, scope)
    await this.em.flush()

    const afterSnapshot = await this.snapshotSubscription(m, scope)

    // Retire each source: status='superseded', mergedIntoSubscriptionId=M.id,
    // items cascaded to 'superseded'.
    const sourceLogs: CpqSubscriptionChangeLog[] = []
    const now = new Date()
    for (const source of sources) {
      const items = await this.em.find(CpqInventorySubscriptionItem, {
        subscriptionId: source.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $nin: ['terminated', 'expired', 'superseded'] },
      })
      for (const item of items) {
        setRowStatus(item, 'superseded')
      }
      setRowStatus(source, 'superseded')
      source.mergedIntoSubscriptionId = m.id
      source.terminatedAt = now
      // Recompute aggregates: source has no active items left.
      source.mrcAmount = '0'

      const sourceLog = this.createChangeLog({
        subscription: source,
        changeType: 'merge-source',
        sourceQuoteId: input.sourceQuoteId,
        sourceOrderId: input.sourceOrderId,
        performedByUserId: input.performedByUserId,
        beforeSnapshot: beforeSnapshots.get(source.id) ?? null,
        // afterSnapshot intentionally null — terminal state IS the meaningful "after".
        afterSnapshot: null,
        lineChanges: null,
        mergedIntoSubscriptionId: m.id,
      })
      source.lastChangeLogId = sourceLog.id
      sourceLogs.push(sourceLog)
    }

    const mergeResultLog = this.createChangeLog({
      subscription: m,
      changeType: 'merge-result',
      sourceQuoteId: input.sourceQuoteId,
      sourceOrderId: input.sourceOrderId,
      performedByUserId: input.performedByUserId,
      beforeSnapshot: null, // M is brand new — no "before" state.
      afterSnapshot,
      lineChanges: lineChangeSummary,
      termChange: {
        oldTermStart: null,
        newTermStart: newTermStart.toISOString(),
        oldTermEnd: null,
        newTermEnd: newTermEnd.toISOString(),
        oldTermMonths: null,
        newTermMonths: input.term.newTermMonths ?? null,
      },
      mergedFromSubscriptionIds: input.sourceIds,
    })
    m.lastChangeLogId = mergeResultLog.id

    await this.em.flush()

    return {
      mergedSubscription: m,
      mergeResultChangeLog: mergeResultLog,
      sourceChangeLogs: sourceLogs,
    }
  }

  async applyCancel(input: ApplyCancelInput, scope: TenantScope): Promise<ApplyArcResult> {
    const idempotent = await this.findIdempotentChangeLog(
      input.sourceOrderId,
      input.subscriptionId,
      scope,
    )
    if (idempotent) {
      const sub = await this.requireSubscription(input.subscriptionId, scope)
      return { changeLog: idempotent, subscription: sub }
    }

    const sub = await this.requireSubscription(input.subscriptionId, scope)
    if (!isArcSubscriptionStatus(sub.status)) {
      throw {
        status: 409,
        error: `Cannot cancel subscription in '${sub.status}' status`,
      }
    }
    const beforeSnapshot = await this.snapshotSubscription(sub, scope)

    // Reuse the existing cascade. transitionSubscriptionStatus flushes; that's
    // fine — we'll snapshot again afterwards.
    await this.transitionSubscriptionStatus(sub.id, 'terminated', scope)

    const reload = await this.requireSubscription(input.subscriptionId, scope)
    const afterSnapshot = await this.snapshotSubscription(reload, scope)

    const log = this.createChangeLog({
      subscription: reload,
      changeType: 'cancel',
      sourceQuoteId: input.sourceQuoteId,
      sourceOrderId: input.sourceOrderId,
      performedByUserId: input.performedByUserId,
      beforeSnapshot,
      afterSnapshot,
      lineChanges: null,
      reasonCode: input.reasonCode ?? null,
      reasonText: input.reasonText ?? null,
      etfAmount: input.etfAmount != null ? String(input.etfAmount) : null,
      etfCurrency: input.etfCurrency ?? null,
    })

    reload.lastChangeLogId = log.id
    await this.em.flush()

    return { changeLog: log, subscription: reload }
  }

  // ═══════════════════════════════════════════════════════════════
  //  Private helpers
  // ═══════════════════════════════════════════════════════════════

  private async recomputeSubscriptionAggregates(subscriptionId: string, scope: TenantScope) {
    const items = await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })

    const mrcSum = items.reduce((s, i) => s + Number(i.mrcAmount), 0)
    const nrcSum = items.reduce((s, i) => s + Number(i.nrcAmount), 0)

    const sub = await this.em.findOne(CpqInventorySubscription, {
      id: subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    if (sub) {
      sub.mrcAmount = String(mrcSum)
      sub.nrcAmount = String(nrcSum)
      await this.em.flush()
    }
  }

  // ─── ARC private helpers (XD-250) ────────────────────────────────

  private async requireSubscription(
    id: string,
    scope: TenantScope,
  ): Promise<CpqInventorySubscription> {
    const sub = await this.em.findOne(CpqInventorySubscription, {
      id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!sub) throw { status: 404, error: 'Subscription not found' }
    return sub
  }

  private async findIdempotentChangeLog(
    sourceOrderId: string | null | undefined,
    subscriptionId: string,
    scope: TenantScope,
  ): Promise<CpqSubscriptionChangeLog | null> {
    if (!sourceOrderId) return null
    return this.em.findOne(CpqSubscriptionChangeLog, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      sourceOrderId,
      subscriptionId,
    })
  }

  private async snapshotSubscription(
    sub: CpqInventorySubscription,
    scope: TenantScope,
  ): Promise<Record<string, unknown>> {
    // `?? []` is defensive: in unit tests with a partially-mocked EM the
    // `find` call may return undefined. Mikro at runtime always returns an
    // array, so this only matters for harness code.
    const items = (await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })) ?? []
    const assets = (await this.em.find(CpqInventoryAsset, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })) ?? []
    return {
      id: sub.id,
      code: sub.code,
      name: sub.name,
      status: sub.status,
      billingCycle: sub.billingCycle,
      currencyCode: sub.currencyCode,
      mrcAmount: sub.mrcAmount,
      nrcAmount: sub.nrcAmount,
      currentTermStart: toIsoOrNull(sub.currentTermStart),
      currentTermEnd: toIsoOrNull(sub.currentTermEnd),
      termMonths: sub.termMonths ?? null,
      version: sub.version,
      items: items.map((i) => ({
        id: i.id,
        productId: i.productId,
        offeringId: i.offeringId,
        specId: i.specId,
        name: i.name,
        status: i.status,
        configuration: i.configuration,
        mrcAmount: i.mrcAmount,
        nrcAmount: i.nrcAmount,
        currencyCode: i.currencyCode,
        quantity: i.quantity,
        sourceQuoteLineId: i.sourceQuoteLineId,
        // D5: per-charge billing periods, so ARC payloads can split the
        // recurring amount per period (`buildArcAddedItems`).
        ...(Array.isArray(i.charges) && i.charges.length > 0 ? { charges: i.charges } : {}),
      })),
      assets: assets.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        status: a.status,
        subscriptionItemId: a.subscriptionItemId,
        productId: a.productId,
      })),
    }
  }

  /**
   * The devices a plan change carries over, by the quote line of the new
   * device line (`planDeviceCarryOver`). Reads nothing unless the change both
   * cancels items and adds a device under a parent line it adds.
   */
  private async loadDeviceCarryOver(
    sub: CpqInventorySubscription,
    lineChanges: ArcLineChange[],
    isAssetAdd: (lc: ArcLineChange) => boolean,
    scope: TenantScope,
  ): Promise<Map<string, CpqInventoryAsset>> {
    const addedLineIds = new Set(
      lineChanges.filter((lc) => lc.action === 'add' && lc.quoteLineId).map((lc) => lc.quoteLineId as string),
    )
    const lines = lineChanges
      .filter(
        (lc) =>
          lc.action === 'add' &&
          !!lc.quoteLineId &&
          !!lc.itemInput &&
          !lc.itemInput.parentItemId &&
          !!lc.parentQuoteLineId &&
          addedLineIds.has(lc.parentQuoteLineId) &&
          isAssetAdd(lc),
      )
      .map((lc) => ({
        quoteLineId: lc.quoteLineId as string,
        offeringId: lc.itemInput?.offeringId ?? null,
        productId: lc.itemInput?.productId ?? null,
        specId: lc.itemInput?.specId ?? null,
      }))
    const cancelledItemIds = new Set(
      lineChanges
        .filter((lc) => lc.action === 'cancel' && !lc.sourceAssetId && lc.sourceSubscriptionItemId)
        .map((lc) => lc.sourceSubscriptionItemId as string),
    )
    if (lines.length === 0 || cancelledItemIds.size === 0) return new Map()
    const devices = await this.em.find(CpqInventoryAsset, {
      subscriptionId: sub.id,
      subscriptionItemId: { $in: Array.from(cancelledItemIds) },
      status: { $in: [...CARRY_OVER_DEVICE_STATUSES] },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    return planDeviceCarryOver({ devices: devices ?? [], cancelledItemIds, lines })
  }

  /**
   * Apply ARC line changes to a subscription's item set in place.
   * Returns a per-line summary ready to write into ChangeLog.line_changes.
   */
  private async applyLineChanges(
    sub: CpqInventorySubscription,
    lineChanges: ArcLineChange[],
    scope: TenantScope,
    _ignored: null,
  ): Promise<{ lineChangeSummary: Array<Record<string, unknown>>; topLevelSwap: TopLevelSwap }> {
    void _ignored

    const summary: Array<Record<string, unknown>> = []
    // Top-level items this change removes and adds (a plan change), so the
    // caller can rename the subscription (`renameAfterItemSwap`).
    const topLevelSwap: TopLevelSwap = { removed: [], added: [] }
    if (lineChanges.length === 0) return { lineChangeSummary: summary, topLevelSwap }

    // Pre-load assetizable specs for new items to decide whether to materialize
    // assets on add lines.
    const specIdsForAdd = new Set<string>()
    for (const lc of lineChanges) {
      if (lc.action === 'add' && lc.itemInput?.specId) {
        specIdsForAdd.add(lc.itemInput.specId)
      }
    }
    const assetizableSpecs = new Map<string, boolean>()
    if (specIdsForAdd.size > 0) {
      const specs = await this.em.find(CpqProductSpecification, {
        id: { $in: Array.from(specIdsForAdd) },
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      for (const s of specs) assetizableSpecs.set(s.id, s.isAssetizable === true)
    }

    // XD-250 ARC: build quoteLineId → resulting subscriptionItemId map up-front
    // so `add` lines can resolve their parentItemId regardless of the order
    // their parent appears in `lineChanges`. For 'modify' the parent already
    // exists (its sourceSubscriptionItemId is the answer); for sibling 'add'
    // lines we pre-generate the new item id.
    const quoteLineToFinalItemId = new Map<string, string>()
    const preGeneratedAddIds = new Map<string, string>()
    const isAssetAdd = (lc: ArcLineChange) =>
      lc.action === 'add' && !!lc.itemInput?.specId && assetizableSpecs.get(lc.itemInput.specId) === true
    for (const lc of lineChanges) {
      if (!lc.quoteLineId) continue
      if (lc.action === 'add' && !isAssetAdd(lc)) {
        const id = crypto.randomUUID()
        preGeneratedAddIds.set(lc.quoteLineId, id)
        quoteLineToFinalItemId.set(lc.quoteLineId, id)
      } else if (lc.action === 'modify' && lc.sourceSubscriptionItemId) {
        quoteLineToFinalItemId.set(lc.quoteLineId, lc.sourceSubscriptionItemId)
      }
    }

    // Walix item 4: a plan change keeps the loaned device at the customer's
    // site (moves it under the new plan's item) instead of returning it and
    // adding a pending one (`arcDeviceCarryOver.ts`).
    const carryOver = await this.loadDeviceCarryOver(sub, lineChanges, isAssetAdd, scope)
    const carriedAssetIds = new Set(Array.from(carryOver.values(), (asset) => asset.id))

    for (const lc of lineChanges) {
      if (lc.sourceAssetId && (lc.action === 'modify' || lc.action === 'cancel')) {
        // #126: a line mirrored from an asset. Keeping it changes nothing.
        if (lc.action === 'modify') continue
        // Carried over to the new plan: recorded on the new device line.
        if (carriedAssetIds.has(lc.sourceAssetId)) continue
        const asset = await this.em.findOne(CpqInventoryAsset, {
          id: lc.sourceAssetId,
          subscriptionId: sub.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
        if (!asset) {
          throw { status: 404, error: `Asset ${lc.sourceAssetId} not found on subscription ${sub.id}` }
        }
        const before = asset.status
        asset.status = retiredAssetStatus(asset.status)
        if (asset.status !== before) {
          summary.push({ action: 'retire_asset', assetId: asset.id, quoteLineId: lc.quoteLineId ?? null, status: asset.status, name: asset.name })
        }
        continue
      }
      if (lc.action === 'add' && lc.itemInput && isAssetAdd(lc)) {
        // #126: an assetizable offering becomes only an asset, under its parent
        // line's subscription item, exactly like a new sale
        // (`createInventoryFromOrder`). It used to create a billed
        // subscription item as well.
        const parentItemId =
          lc.itemInput.parentItemId ??
          (lc.parentQuoteLineId ? quoteLineToFinalItemId.get(lc.parentQuoteLineId) ?? null : null)
        const carried = lc.quoteLineId ? carryOver.get(lc.quoteLineId) : undefined
        if (carried) {
          // Same device, new plan: keep its id, status, details and billing.
          const fromItemId = carried.subscriptionItemId ?? null
          carried.subscriptionItemId = parentItemId
          summary.push({
            action: 'move_asset',
            assetId: carried.id,
            quoteLineId: lc.quoteLineId ?? null,
            fromItemId,
            toItemId: parentItemId,
            name: carried.name,
            status: carried.status,
          })
          continue
        }
        const code = await this.generateAssetCode(scope)
        const asset = this.em.create(CpqInventoryAsset, {
          id: crypto.randomUUID(),
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          customerId: sub.customerId,
          subscriptionId: sub.id,
          subscriptionItemId: parentItemId,
          productId: lc.itemInput.productId ?? null,
          offeringId: lc.itemInput.offeringId ?? null,
          specId: lc.itemInput.specId,
          code,
          name: lc.itemInput.name,
          status: 'pending',
          assetType: 'one_time',
          currencyCode: lc.itemInput.currencyCode ?? sub.currencyCode,
          purchasePrice: String(lc.itemInput.nrcAmount ?? 0),
          quantity: lc.itemInput.quantity ?? 1,
          configuration: lc.itemInput.configuration ?? {},
          charges: lc.itemInput.charges ?? null,
          sourceOrderId: null,
          sourceQuoteLineId: lc.quoteLineId ?? null,
        })
        this.em.persist(asset)
        summary.push({
          action: 'add_asset',
          assetId: asset.id,
          quoteLineId: lc.quoteLineId ?? null,
          name: lc.itemInput.name,
          mrcAmount: Number(lc.itemInput.mrcAmount ?? 0),
          nrcAmount: Number(lc.itemInput.nrcAmount ?? 0),
          quantity: asset.quantity,
        })
        continue
      }
      if (lc.action === 'add') {
        if (!lc.itemInput) {
          throw { status: 400, error: 'add line is missing itemInput' }
        }
        // Pre-generated id — `defaultRaw: 'gen_random_uuid()'` only fires at
        // INSERT, so without this `item.id` is undefined between em.create()
        // and em.flush(). That breaks: (a) the asset row that references
        // `subscriptionItemId: item.id`, (b) the change-log `itemId` (which
        // the UI joins against the after-snapshot to resolve names), and
        // (c) the parentItemId resolution for sibling `add` children.
        const newItemId = lc.quoteLineId
          ? preGeneratedAddIds.get(lc.quoteLineId) ?? crypto.randomUUID()
          : crypto.randomUUID()
        const parentItemId =
          lc.itemInput.parentItemId ??
          (lc.parentQuoteLineId
            ? quoteLineToFinalItemId.get(lc.parentQuoteLineId) ?? null
            : null)
        const item = this.em.create(CpqInventorySubscriptionItem, {
          id: newItemId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          subscriptionId: sub.id,
          customerId: sub.customerId,
          parentItemId,
          productId: lc.itemInput.productId ?? null,
          offeringId: lc.itemInput.offeringId ?? null,
          specId: lc.itemInput.specId ?? null,
          name: lc.itemInput.name,
          status: 'active',
          configuration: lc.itemInput.configuration ?? {},
          charges: lc.itemInput.charges ?? null,
          mrcAmount: String(lc.itemInput.mrcAmount ?? 0),
          nrcAmount: String(lc.itemInput.nrcAmount ?? 0),
          currencyCode: lc.itemInput.currencyCode ?? sub.currencyCode,
          quantity: lc.itemInput.quantity ?? 1,
          capacityTotal:
            lc.itemInput.capacityTotal != null ? String(lc.itemInput.capacityTotal) : null,
          capacityUsed: null,
          capacityUnit: lc.itemInput.capacityUnit ?? null,
          sourceQuoteLineId: lc.quoteLineId ?? lc.itemInput.sourceQuoteLineId ?? null,
          metadata: lc.itemInput.metadata ?? null,
          sortOrder: lc.itemInput.sortOrder ?? 0,
        })
        this.em.persist(item)
        if (!parentItemId) topLevelSwap.added.push(item.name)

        summary.push({
          action: 'add',
          itemId: item.id,
          quoteLineId: lc.quoteLineId ?? null,
          mrcAmount: Number(item.mrcAmount),
          nrcAmount: Number(item.nrcAmount),
          quantity: item.quantity,
        })
      } else if (lc.action === 'cancel') {
        if (!lc.sourceSubscriptionItemId) {
          throw { status: 400, error: 'cancel line is missing sourceSubscriptionItemId' }
        }
        const item = await this.em.findOne(CpqInventorySubscriptionItem, {
          id: lc.sourceSubscriptionItemId,
          subscriptionId: sub.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
        if (!item) {
          throw {
            status: 404,
            error: `Subscription item ${lc.sourceSubscriptionItemId} not found on subscription ${sub.id}`,
          }
        }
        setRowStatus(item, 'terminated')
        if (!item.parentItemId) topLevelSwap.removed.push(item.name)

        // Retire the devices attached to this item (#126: delivered ones come
        // back as `returned`, undelivered ones are `cancelled`).
        const assets = await this.em.find(CpqInventoryAsset, {
          subscriptionItemId: item.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          status: { $nin: ['returned', 'cancelled'] },
        })
        for (const asset of assets) {
          // Carried over to the new plan's item (plan change): not returned.
          if (carriedAssetIds.has(asset.id)) continue
          asset.status = retiredAssetStatus(asset.status)
          // Recorded like a device line's own return, so billing stops the
          // device too (its line may be processed after this one and then
          // sees nothing left to change).
          summary.push({ action: 'retire_asset', assetId: asset.id, quoteLineId: null, status: asset.status, name: asset.name })
        }

        summary.push({
          action: 'cancel',
          itemId: item.id,
          quoteLineId: lc.quoteLineId ?? null,
          mrcDelta: -Number(item.mrcAmount),
        })
      } else if (lc.action === 'modify') {
        if (!lc.sourceSubscriptionItemId) {
          throw { status: 400, error: 'modify line is missing sourceSubscriptionItemId' }
        }
        const item = await this.em.findOne(CpqInventorySubscriptionItem, {
          id: lc.sourceSubscriptionItemId,
          subscriptionId: sub.id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
        if (!item) {
          throw {
            status: 404,
            error: `Subscription item ${lc.sourceSubscriptionItemId} not found on subscription ${sub.id}`,
          }
        }
        const oldMrc = Number(item.mrcAmount)
        if (lc.modifyPatch?.configuration !== undefined) {
          item.configuration = lc.modifyPatch.configuration
        }
        if (lc.modifyPatch?.charges !== undefined) {
          item.charges = lc.modifyPatch.charges
        }
        if (lc.modifyPatch?.mrcAmount !== undefined) {
          item.mrcAmount = String(lc.modifyPatch.mrcAmount)
        }
        if (lc.modifyPatch?.nrcAmount !== undefined) {
          item.nrcAmount = String(lc.modifyPatch.nrcAmount)
        }
        if (lc.modifyPatch?.quantity !== undefined) {
          item.quantity = lc.modifyPatch.quantity
        }
        const newMrc = Number(item.mrcAmount)
        if (newMrc !== oldMrc || lc.modifyPatch?.configuration || lc.modifyPatch?.charges) {
          summary.push({
            action: 'modify',
            itemId: item.id,
            quoteLineId: lc.quoteLineId ?? null,
            mrcDelta: newMrc - oldMrc,
            // #126: the new recurring amount, so billing can re-rate the item.
            mrcAmount: newMrc,
          })
        }
      }
    }

    return { lineChangeSummary: summary, topLevelSwap }
  }

  /**
   * Walix iteration 6, item 4: sets the subscription's status from its items
   * (`lib/subscriptionStatusRollup.ts`). The caller flushes; the item writes
   * must be flushed before, because the items are read again.
   */
  private async rollUpStatus(sub: CpqInventorySubscription, scope: TenantScope, now: Date): Promise<void> {
    if (!STARTED_SUBSCRIPTION_STATUSES.includes(sub.status)) return
    const items = (await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      status: { $nin: [...INVENTORY_TERMINAL_STATUSES] },
    })) ?? []
    const next = rollUpSubscriptionStatus(
      statusRowState(sub),
      items.map((item) => ({ ...statusRowState(item), id: item.id, parentItemId: item.parentItemId ?? null })),
    )
    if (!next) return
    if (next.status === 'suspended' && sub.status !== 'suspended') sub.suspendedAt = now
    if (next.status === 'active') sub.suspendedAt = null
    writeStatusRowState(sub, next)
  }

  private async recomputeSubscriptionAggregatesInPlace(
    sub: CpqInventorySubscription,
    scope: TenantScope,
  ): Promise<void> {
    const items = await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: sub.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      status: { $nin: ['terminated', 'expired', 'superseded'] },
    })
    const mrcSum = items.reduce((s, i) => s + Number(i.mrcAmount), 0)
    const nrcSum = items.reduce((s, i) => s + Number(i.nrcAmount), 0)
    sub.mrcAmount = String(mrcSum)
    sub.nrcAmount = String(nrcSum)
  }

  private createChangeLog(args: {
    subscription: CpqInventorySubscription
    changeType: ChangeLogType
    sourceQuoteId?: string | null
    sourceOrderId?: string | null
    performedByUserId?: string | null
    /** Default now. */
    effectiveAt?: Date | null
    beforeSnapshot: Record<string, unknown> | null
    afterSnapshot: Record<string, unknown> | null
    lineChanges: Array<Record<string, unknown>> | null
    termChange?: Record<string, unknown> | null
    mergedIntoSubscriptionId?: string | null
    mergedFromSubscriptionIds?: string[] | null
    reasonCode?: string | null
    reasonText?: string | null
    etfAmount?: string | null
    etfCurrency?: string | null
  }): CpqSubscriptionChangeLog {
    const now = new Date()
    const log = this.em.create(CpqSubscriptionChangeLog, {
      organizationId: args.subscription.organizationId,
      tenantId: args.subscription.tenantId,
      subscriptionId: args.subscription.id,
      changeType: args.changeType,
      sourceQuoteId: args.sourceQuoteId ?? null,
      sourceOrderId: args.sourceOrderId ?? null,
      performedByUserId: args.performedByUserId ?? null,
      // UC-C5 rule 12: when the change was performed (the real time), next to
      // when it takes effect.
      performedAt: now,
      effectiveAt: args.effectiveAt ?? now,
      beforeSnapshot: args.beforeSnapshot,
      afterSnapshot: args.afterSnapshot,
      lineChanges: args.lineChanges,
      termChange: args.termChange ?? null,
      mergedIntoSubscriptionId: args.mergedIntoSubscriptionId ?? null,
      mergedFromSubscriptionIds: args.mergedFromSubscriptionIds ?? null,
      reasonCode: args.reasonCode ?? null,
      reasonText: args.reasonText ?? null,
      etfAmount: args.etfAmount ?? null,
      etfCurrency: args.etfCurrency ?? null,
    })
    this.em.persist(log)
    return log
  }

  private buildItemTree(items: CpqInventorySubscriptionItem[]): SubscriptionItemResultNode[] {
    const nodeMap = new Map<string, SubscriptionItemResultNode>()

    for (const item of items) {
      nodeMap.set(item.id, {
        id: item.id,
        subscriptionId: item.subscriptionId,
        parentItemId: item.parentItemId ?? null,
        productId: item.productId ?? null,
        offeringId: item.offeringId ?? null,
        specId: item.specId ?? null,
        name: item.name,
        status: item.status,
        configuration: item.configuration ?? {},
        charges: item.charges ?? null,
        mrcAmount: Number(item.mrcAmount),
        nrcAmount: Number(item.nrcAmount),
        currencyCode: item.currencyCode,
        quantity: item.quantity,
        capacityTotal: item.capacityTotal != null ? Number(item.capacityTotal) : null,
        capacityUsed: item.capacityUsed != null ? Number(item.capacityUsed) : null,
        capacityUnit: item.capacityUnit ?? null,
        metadata: item.metadata ?? null,
        sortOrder: item.sortOrder,
        ...(item.statusFromDate
          ? {
              statusFromDate: toIsoOrNull(item.statusFromDate),
              statusToDate: toIsoOrNull(item.statusToDate),
              statusChargeBehavior: item.statusChargeBehavior ?? null,
              statusReason: item.statusReason ?? null,
            }
          : {}),
        ...scheduledStatusField(item.metadata),
        ...statusReasonCodeField(item.metadata),
        children: [],
      })
    }

    const roots: SubscriptionItemResultNode[] = []

    for (const node of nodeMap.values()) {
      if (node.parentItemId && nodeMap.has(node.parentItemId)) {
        nodeMap.get(node.parentItemId)!.children.push(node)
      } else {
        roots.push(node)
      }
    }

    return roots
  }

  /**
   * Serializes the `SUB-` / `AST-` code allocation of one organization: the
   * next number is "count + 1", so two transactions that count at the same
   * time (parallel order activations) used to pick the same code, and the
   * second insert failed on `cpq_inventory_subscriptions_code_unique` /
   * `cpq_inventory_assets_code_unique` with a 500. The transaction-scoped
   * advisory lock is held until commit, so the next transaction counts after
   * the previous one committed its row (READ COMMITTED reads the latest
   * committed rows in each statement). One key for both kinds, so the two
   * can never be taken in opposite orders; re-taking it in the same
   * transaction (several assets of one activation) does not wait. Protects
   * callers with an open transaction (the order activation, CA1); outside
   * one it is released at once and changes nothing.
   */
  private async lockInventoryCodes(scope: TenantScope): Promise<void> {
    await this.em.execute(INVENTORY_CODE_LOCK_SQL, [inventoryCodeLockKey(scope)])
  }

  private async generateSubscriptionCode(scope: TenantScope): Promise<string> {
    await this.lockInventoryCodes(scope)
    const year = new Date().getFullYear()
    const count = await this.em.count(CpqInventorySubscription, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    const seq = String(count + 1).padStart(5, '0')
    return `SUB-${year}-${seq}`
  }

  private async generateAssetCode(scope: TenantScope): Promise<string> {
    await this.lockInventoryCodes(scope)
    const year = new Date().getFullYear()
    const count = await this.em.count(CpqInventoryAsset, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    const seq = String(count + 1).padStart(5, '0')
    return `AST-${year}-${seq}`
  }

  private async subscriptionIdsForProduct(productId: string, scope: TenantScope): Promise<string[]> {
    const items = await this.em.find(
      CpqInventorySubscriptionItem,
      {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        productId,
      },
      { fields: ['subscriptionId'] as const },
    )
    return [...new Set(items.map((i) => i.subscriptionId))]
  }
}

// ─── Module-private helpers ─────────────────────────────────────

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

/**
 * MikroORM `@Property({ type: 'date' })` columns hydrate as strings on
 * Postgres (YYYY-MM-DD) — calling `.toISOString()` on them throws. This
 * helper accepts either form.
 */
function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function scheduledStatusField(metadata: unknown): { scheduledStatuses?: ScheduledStatusChange[] } {
  const scheduledStatuses = readScheduledStatuses(metadata)
  return scheduledStatuses.length > 0 ? { scheduledStatuses } : {}
}

/** `statusReasonCode` of a read model, present only when the row has one (Walix L3). */
function statusReasonCodeField(metadata: unknown): { statusReasonCode?: string } {
  const statusReasonCode = readStatusReasonCode(metadata)
  return statusReasonCode ? { statusReasonCode } : {}
}

function statusRowState(row: CpqInventorySubscription | CpqInventorySubscriptionItem): StatusRowState {
  const charge = row.statusChargeBehavior
  return {
    status: row.status,
    statusFromDate: isoDay(row.statusFromDate),
    statusToDate: isoDay(row.statusToDate),
    statusChargeBehavior: charge === 'charge' || charge === 'no_charge' ? charge : null,
    statusReason: row.statusReason ?? null,
    statusReasonCode: readStatusReasonCode(row.metadata),
    scheduled: readScheduledStatuses(row.metadata),
  }
}

function writeStatusRowState(row: CpqInventorySubscription | CpqInventorySubscriptionItem, next: StatusRowState): void {
  row.statusFromDate = next.statusFromDate ? toDateColumn(next.statusFromDate) : null
  row.statusToDate = next.statusToDate ? toDateColumn(next.statusToDate) : null
  row.statusChargeBehavior = next.statusChargeBehavior
  row.statusReason = next.statusReason
  // The metadata is reassigned only when it changes (scheduled changes, or
  // the reason code of the period in force).
  let metadata = row.metadata ?? null
  let metadataChanged = false
  if (JSON.stringify(readScheduledStatuses(metadata)) !== JSON.stringify(next.scheduled)) {
    metadata = withScheduledStatuses(metadata, next.scheduled)
    metadataChanged = true
  }
  const reasonCode = next.statusReasonCode ?? null
  if (readStatusReasonCode(metadata) !== reasonCode) {
    metadata = withStatusReasonCode(metadata, reasonCode)
    metadataChanged = true
  }
  if (metadataChanged) row.metadata = metadata
  setRowStatus(row, next.status)
}

function isTerminalStatus(status: string): boolean {
  return (INVENTORY_TERMINAL_STATUSES as readonly string[]).includes(status)
}

/**
 * The one place a subscription or item changes status outside the planner.
 * A row that ends (terminated, expired, superseded) drops its scheduled status
 * changes, so the daily job never pauses or resumes it again (review #1).
 */
function setRowStatus(row: CpqInventorySubscription | CpqInventorySubscriptionItem, status: string): void {
  row.status = status
  if (isTerminalStatus(status)) clearScheduledStatuses(row)
}

function clearScheduledStatuses(row: CpqInventorySubscription | CpqInventorySubscriptionItem): void {
  const metadata = row.metadata
  if (!metadata || typeof metadata !== 'object') return
  if (!(SCHEDULED_STATUS_METADATA_KEY in metadata) && !(NEXT_SCHEDULED_STATUS_DATE_KEY in metadata)) return
  row.metadata = withScheduledStatuses(metadata, [])
}

/** A 409 refusal with a `code` (and the facts) the UI translates. */
function statusActionRefusal(plan: RefusedStatusPlan, action: SubscriptionStatusAction, target: 'item' | 'subscription') {
  const where = target === 'item' ? 'an item' : 'a subscription'
  const error = plan.code === 'nothing_to_resume'
    ? `Nothing to resume on that date for ${where} in status '${plan.status}'`
    : `Cannot ${action} ${where} in status '${plan.status}'`
  return {
    status: 409,
    error,
    details: { code: plan.code, action, currentStatus: plan.status },
  }
}

/**
 * `cpq.subscription.terminated` payload of a delete: billing ends the deleted
 * rows' Billing Items from today, as for a terminate dated today.
 */
function deletionTerminatedPayload(
  scope: TenantScope,
  subscriptionId: string,
  subscriptionItemIds: string[],
  wholeSubscription: boolean,
) {
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    subscriptionId,
    subscriptionItemIds,
    effectiveDate: todayIso(),
    reason: wholeSubscription ? 'subscription_deleted' : 'subscription_item_deleted',
    wholeSubscription,
  }
}

/** The contract C2 event of a status action (or of the daily job applying one). */
function statusActionEvent(
  scope: TenantScope,
  subscriptionId: string,
  subscriptionItemIds: string[],
  request: StatusActionRequest,
  itemLevel: boolean,
  cancelledScheduled: CancelledScheduledEntry[],
): StatusActionEvent {
  const envelope = { tenantId: scope.tenantId, organizationId: scope.organizationId, subscriptionId, subscriptionItemIds }
  const target = SUBSCRIPTION_STATUS_ACTION_TARGET[request.action]
  if (target === 'terminated') {
    // `wholeSubscription` is the action's scope, decided here (review F6): a
    // replayed item-level terminate must not end the other items just because
    // the subscription has since been terminated.
    return {
      id: 'cpq.subscription.terminated',
      payload: {
        ...envelope,
        effectiveDate: request.fromDate,
        reason: request.reason,
        ...(request.reasonCode ? { reasonCode: request.reasonCode } : {}),
        wholeSubscription: !itemLevel,
      },
    }
  }
  return {
    id: 'cpq.subscription_item.status_changed',
    payload: {
      ...envelope,
      status: target,
      fromDate: request.fromDate,
      toDate: request.toDate,
      ...(request.chargeBehavior ? { chargeBehavior: request.chargeBehavior } : {}),
      reason: request.reason,
      ...(request.reasonCode ? { reasonCode: request.reasonCode } : {}),
      // Scheduled stops this action cancelled: billing removes their periods.
      ...(cancelledScheduled.length > 0 ? { cancelledScheduled } : {}),
    },
  }
}

type DueStatusStep = { fromStatus: string; next: StatusRowState; request: StatusActionRequest }

/** One entry of an event's `cancelledScheduled`. */
type CancelledScheduledEntry = { subscriptionItemId: string; status: string; fromDate: string; reasonCode?: string }

/** What the daily job does to one row on `today`: end an expired stop, apply a due scheduled change (in date order). */
export function dueStatusSteps(row: StatusRowState, today: string): DueStatusStep[] {
  const steps: DueStatusStep[] = []
  let state = row
  for (let guard = 0; guard < 4; guard++) {
    const resumed = expiredStopResumed(state, today)
    const scheduled = state.scheduled[0]
    const scheduledFirst = scheduled && scheduled.fromDate <= today && (!resumed || scheduled.fromDate <= (resumed.statusFromDate ?? today))
    if (scheduled && scheduledFirst) {
      const applied = applyScheduledNow(state)!
      steps.push({
        fromStatus: state.status,
        next: applied,
        request: {
          action: scheduled.action,
          fromDate: scheduled.fromDate,
          toDate: scheduled.toDate,
          chargeBehavior: scheduled.chargeBehavior,
          reason: scheduled.reason,
          ...(scheduled.reasonCode ? { reasonCode: scheduled.reasonCode } : {}),
        },
      })
      state = applied
      continue
    }
    if (resumed) {
      steps.push({
        fromStatus: state.status,
        next: resumed,
        request: { action: 'resume', fromDate: resumed.statusFromDate ?? today, toDate: null, chargeBehavior: null, reason: null },
      })
      state = resumed
      continue
    }
    break
  }
  return steps
}

/** The D6 action that moves `current` to `target`, or null for a plain transition. */
export function statusActionFor(current: string, target: string): SubscriptionStatusAction | null {
  if (target === 'paused') return 'pause'
  if (target === 'suspended') return 'suspend'
  if (target === 'grace') return 'grace'
  if (target === 'terminated') return current === 'pending' ? null : 'terminate'
  if (target === 'active' && (current === 'paused' || current === 'suspended' || current === 'grace')) return 'resume'
  return null
}
