import { dateColumnToIso, toDateColumn } from '../lib/dateColumns'
import { storedAdjustmentFailure } from './priceAdjustments/storedAdjustmentFailure'
import { storedBundleSlotErrors } from './storedBundleSlotErrors'
import { NON_SELLABLE_TOP_LEVEL_CODE, nonSellableTopLevelMessage, violatesSellability } from '../lib/offeringSellability'
import { findUnpricedCharges, PRICING_UNAVAILABLE_ERROR, pricingUnavailableDetails } from '../lib/unpricedCharges'
import { withQuotePricingWrite } from './priceAdjustments/quotePricingWrite'
import type { EntityManager } from '@mikro-orm/postgresql'
import { SalesOrder, SalesOrderLine } from '@open-mercato/core/modules/sales/data/entities'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import type { SalesDocumentNumberGenerator } from '@open-mercato/core/modules/sales/services/salesDocumentNumberGenerator'
import {
  CpqQuoteConfiguration,
  CpqQuoteLineConfiguration,
  CpqQuoteTargetSubscription,
  CpqInventorySubscription,
  CpqOrderConfiguration,
  CpqOrderLineConfiguration,
  CpqProductOffering,
  CpqProductSpecification,
  CpqInventorySubscriptionItem,
} from '../data/entities'
import type {
  ApplyArcResult,
  ApplyMergeRenewalResult,
  ArcLineChange,
  CreateSubscriptionItemInput,
  DefaultCpqInventoryService,
} from './cpqInventoryService'
import {
  CPQ_ORDER_STATUSES,
  CPQ_ORDER_TRANSITIONS,
  type CpqOrderStatus,
  type TenantScope,
} from './types'
import { emitCpqEvent } from '../events'
import { buildOneTimePayloadCharge, buildRecurringPayloadCharges } from '../lib/chargeBillingPeriod'
import { buildActivatedEventCustomerFields, type ActivatedEventCustomerFields } from '../lib/activatedEventCustomer'
import { resolveCustomerDisplayName, resolveCustomerRef, resolveCustomerRefs, type CustomerRef } from '../lib/customerDisplayName'
import { SEARCH_ID_LIMIT, anyOf, enumLabels, searchAlternatives, type SearchColumns } from '../lib/listSearch'
import { cleanSearchTerm, likePattern } from '../lib/searchTerm'
import { resolveOrderCustomerReference } from '../lib/salesCustomerSnapshot'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { arcMirroredAssetId, stripQuoteOnlyArcMarkers } from './arcPriceFreeze'
import { summarizeOrderPricing, type OrderWaterfallSummary } from './orderPricingSummary'
import { loadOrderPriceAdjustments, type OrderPriceAdjustment } from './priceAdjustments/adjustmentReadModel'
import { SALES_CACHE_RESOURCES, invalidateSalesListCache } from '../lib/salesListCache'
import { resolveActivationDate, type ResolvedActivation } from '../lib/activationDate'
import { effectiveSubscriptionNaming, getCpqSettings } from '../lib/cpqSettings'
import { amendEffectiveAt, assertAmendEffectiveDateAllowed } from '../lib/arcEffectiveDate'
import { CpqCatalogRuleError } from './catalogRuleError'
import { FULFILLMENT_VALUE_INVALID } from '../lib/fulfillmentAttributes'

// ─── Types ──────────────────────────────────────────────────────

const ORDER_SEARCH_COLUMNS: SearchColumns = {
  currency: 'currencyCode',
  ids: ['id', 'orderId', 'customerId', 'sourceQuoteId'],
  summaryAmounts: ['nrcTotal', 'mrcTotal'],
  instants: ['createdAt', 'activatedAt'],
  labels: [{ field: 'cpqStatus', options: enumLabels('cpq.orders.status', CPQ_ORDER_STATUSES) }],
}

interface OrderListFilters {
  customerId?: string
  sourceQuoteId?: string
  salesOrderId?: string
  cpqStatus?: string | string[]
  currencyCode?: string
  /** Any column of the list. */
  search?: string
  /** Customers whose name matches `search` (`findCustomerIdsByName`). */
  searchCustomerIds?: string[]
  sortField?: 'createdAt' | 'updatedAt' | 'cpqStatus' | 'activatedAt' | 'currencyCode'
  sortDir?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

interface PaginatedResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

interface OrderLineResult {
  lineId: string
  offeringId: string | null
  offeringName: string
  offeringType: string | null
  productId: string | null
  specId: string | null
  action: string
  parentLineId: string | null
  quantity: number
  configuration: Record<string, unknown>
  startDate: string | null
  termMonths: number | null
  endDate: string | null
  nrcTotal: number
  mrcTotal: number
  charges: Array<Record<string, unknown>>
  sourceQuoteLineId: string | null
  /** XD-250 ARC: snapshot of the source subscription item's current state.
   * Null for non-ARC lines and for fresh `add` lines on amend quotes. */
  arcSource: {
    subscriptionItemId: string
    name: string
    mrcAmount: number
    nrcAmount: number
    quantity: number
  } | null
}

interface OrderResult {
  id: string
  orderId: string
  orderNumber: string
  customerId: string
  cpqStatus: string
  sourceQuoteId: string | null
  /**
   * True when the source quote is internal (spec 2026-12-15, C1): created by
   * an order-entry flow, so the order page hides its Source quote link.
   */
  sourceQuoteInternal: boolean
  /** XD-250 ARC quote type carried over from the source quote — used by the
   * order detail page to render the AMEND / RENEW / CANCEL badge. */
  quoteType: string
  currencyCode: string
  /** NRC / MRC totals plus the source quote's list / discount / deal-value figures. */
  pricingSummary: {
    nrcTotal: number
    mrcTotal: number
    currencyCode: string
  } & OrderWaterfallSummary
  activatedAt: string | null
  /** Amend orders (UC-C5): the operator-chosen effective date, `YYYY-MM-DD`; null = the activation day. */
  arcEffectiveDate: string | null
  createdAt: string
  lines: OrderLineResult[]
  /** The source quote's manual price adjustments, read-only (UX feedback spec D8); empty without a source quote. */
  priceAdjustments: OrderPriceAdjustment[]
}

interface OrderServiceDeps {
  em: EntityManager
  cpqInventoryService: DefaultCpqInventoryService
  salesDocumentNumberGenerator: SalesDocumentNumberGenerator
}

const CPQ_TO_SALES_ORDER_STATUS: Record<CpqOrderStatus, string> = {
  draft: 'draft',
  pending_activation: 'pending',
  active: 'active',
  cancelled: 'cancelled',
  fulfilled: 'fulfilled',
}

// ─── Service ────────────────────────────────────────────────────

export class DefaultCpqOrderService {
  private em: EntityManager
  private inventoryService: DefaultCpqInventoryService
  private numberGenerator: SalesDocumentNumberGenerator

  constructor(deps: OrderServiceDeps) {
    this.em = deps.em
    this.inventoryService = deps.cpqInventoryService
    this.numberGenerator = deps.salesDocumentNumberGenerator
  }

  // ─── Convert Quote to Order ─────────────────────────────────

  async convertQuoteToOrder(quoteId: string, scope: TenantScope): Promise<OrderResult> {
    return withQuotePricingWrite(this.em, quoteId, scope,
      (em, quote) => this.convertFromConfig(quote, scope, em),
      (status, message) => new OrderError(status, message))
  }

  private async convertFromConfig(cpqConfig: CpqQuoteConfiguration, scope: TenantScope, em: EntityManager): Promise<OrderResult> {

    const blockedStatuses = ['cancelled', 'rejected']
    if (blockedStatuses.includes(cpqConfig.cpqStatus)) {
      throw new OrderError(409, `Cannot convert a quote in '${cpqConfig.cpqStatus}' status`)
    }

    // Idempotency guard: a quote may only convert once. If an order with
    // this quote as its `sourceQuoteId` already exists, the UI should
    // surface "Go to order" instead of re-running conversion — return
    // 409 with the existing id so the caller can redirect.
    const existingOrder = await em.findOne(CpqOrderConfiguration, {
      sourceQuoteId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (existingOrder) {
      throw new OrderError(
        409,
        `Quote has already been converted to order ${existingOrder.orderId}`,
      )
    }

    const quoteLines = await em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })

    if (quoteLines.length === 0) {
      throw new OrderError(422, 'Cannot convert a quote with no line items')
    }

    const invalidAdjustment = storedAdjustmentFailure(cpqConfig, quoteLines)
    if (invalidAdjustment) throw new OrderError(422, 'ADJUSTMENT_INVALID', invalidAdjustment)

    // #124: an incomplete bundle must not become an order (and later a
    // subscription missing required components).
    const bundleErrors = storedBundleSlotErrors(cpqConfig)
    if (bundleErrors.length > 0) {
      throw new OrderError(422, 'BUNDLE_INCOMPLETE', {
        errors: bundleErrors.map(({ lineId, slotGroup, slotName, message }) => ({ lineId, slotGroup, slotName, message })),
      })
    }

    // xd-186 G-PT-7: a charge whose pricing table is missing, inactive or
    // deleted stored 0 (V-LINE-2). Converting it would bill nothing, or for
    // ARC re-rate a live item to 0 and end its billing. Read stored data.
    const unpriced = findUnpricedCharges(quoteLines.map((line) => ({ lineId: line.quoteLineId, charges: line.charges })))
    if (unpriced.length > 0) {
      throw new OrderError(422, PRICING_UNAVAILABLE_ERROR, pricingUnavailableDetails('convert', unpriced))
    }

    // #133: re-check sellability, so a quote written before an offering was
    // made component-only can't convert a top-level line for it.
    const nonSellable = await findNonSellableTopLevelLines(em, quoteLines, scope)
    if (nonSellable.length > 0) {
      throw new OrderError(422, NON_SELLABLE_TOP_LEVEL_CODE, {
        errors: nonSellable.map(({ lineId, offeringId, offeringCode }) => ({
          lineId,
          offeringId,
          message: nonSellableTopLevelMessage(offeringCode),
        })),
      })
    }

    const { number: orderNumber } = await this.numberGenerator.generate({
      kind: 'order',
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })

    // Customer snapshot, contact and addresses copied from the sales quote,
    // as the core quote -> order conversion does: the sales order page and
    // the "New orders" widget read the customer's name and kind from them.
    const customerReference = await resolveOrderCustomerReference(
      em,
      { salesQuoteId: cpqConfig.quoteId, customerId: cpqConfig.customerId },
      scope,
    )

    const salesOrderId = crypto.randomUUID()
    const pricingSummary = cpqConfig.pricingSummary as Record<string, unknown> | null
    const nrcTotal = Number(pricingSummary?.nrcTotal ?? 0)
    const mrcTotal = Number(pricingSummary?.mrcTotal ?? 0)
    const grandTotal = nrcTotal + mrcTotal

    const salesOrder = em.create(SalesOrder, {
      id: salesOrderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      orderNumber,
      customerEntityId: cpqConfig.customerId,
      ...customerReference,
      currencyCode: cpqConfig.currencyCode,
      status: 'draft',
      subtotalNetAmount: String(grandTotal),
      subtotalGrossAmount: String(grandTotal),
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      shippingNetAmount: '0',
      shippingGrossAmount: '0',
      surchargeTotalAmount: '0',
      paidTotalAmount: '0',
      grandTotalNetAmount: String(grandTotal),
      grandTotalGrossAmount: String(grandTotal),
      lineItemCount: quoteLines.length,
      metadata: { sourceQuoteId: cpqConfig.id },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    em.persist(salesOrder)

    const cpqOrderConfigId = crypto.randomUUID()
    const cpqOrderConfig = em.create(CpqOrderConfiguration, {
      id: cpqOrderConfigId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      orderId: salesOrderId,
      sourceQuoteId: cpqConfig.id,
      customerId: cpqConfig.customerId,
      cpqStatus: 'draft',
      currencyCode: cpqConfig.currencyCode,
      // UC-C5: the amend effective date travels with the order (checked
      // again at activation against the processing date).
      arcEffectiveDate: cpqConfig.quoteType === 'amend' ? toDateColumn(cpqConfig.arcEffectiveDate) : null,
      pricingSummary: {
        nrcTotal,
        mrcTotal,
        currencyCode: cpqConfig.currencyCode,
      },
    })
    em.persist(cpqOrderConfig)

    const quoteLineIdToOrderLineId = new Map<string, string>()

    for (let i = 0; i < quoteLines.length; i++) {
      const ql = quoteLines[i]

      const perInstanceNrc = Number(ql.nrcTotal)
      const perInstanceMrc = Number(ql.mrcTotal)
      const unitPriceNet = (perInstanceNrc + perInstanceMrc) / ql.quantity
      const totalNet = perInstanceNrc + perInstanceMrc

      const orderLineId = crypto.randomUUID()
      quoteLineIdToOrderLineId.set(ql.quoteLineId, orderLineId)

      const offeringName = await this.resolveOfferingName(
        em,
        ql.offeringId,
        scope,
        ql.configuration as Record<string, unknown> | null,
      )

      const orderLine = em.create(SalesOrderLine, {
        id: orderLineId,
        order: salesOrder,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        lineNumber: i + 1,
        kind: 'product',
        productId: ql.productId ?? null,
        name: offeringName,
        quantity: String(ql.quantity),
        unitPriceNet: String(unitPriceNet),
        unitPriceGross: String(unitPriceNet),
        totalNetAmount: String(totalNet),
        totalGrossAmount: String(totalNet),
        discountAmount: '0',
        discountPercent: '0',
        taxRate: '0',
        taxAmount: '0',
        currencyCode: cpqConfig.currencyCode,
        configuration: {
          offeringId: ql.offeringId ?? null,
          action: ql.action,
          nrcTotal: perInstanceNrc,
          mrcTotal: perInstanceMrc,
          parentLineId: ql.parentLineId ?? null,
        },
        normalizedQuantity: String(ql.quantity),
        reservedQuantity: '0',
        fulfilledQuantity: '0',
        invoicedQuantity: '0',
        returnedQuantity: '0',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never)
      em.persist(orderLine)
      const orderLineConfig = em.create(CpqOrderLineConfiguration, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        orderLineId,
        orderConfigurationId: cpqOrderConfig.id,
        offeringId: ql.offeringId ?? null,
        productId: ql.productId ?? null,
        specId: ql.specId ?? null,
        action: ql.action,
        parentLineId: null,
        startDate: ql.startDate,
        termMonths: ql.termMonths ?? null,
        endDate: ql.endDate,
        // Quote-only ARC pricing markers stay on the quote.
        configuration: { ...stripQuoteOnlyArcMarkers(ql.configuration), offeringName },
        quantity: ql.quantity,
        charges: ql.charges ? [...ql.charges] : null,
        nrcTotal: ql.nrcTotal,
        mrcTotal: ql.mrcTotal,
        sourceQuoteLineId: ql.quoteLineId,
      })
      em.persist(orderLineConfig)
    }

    await em.flush()

    // Resolve parent line references using the quote→order line ID map
    const orderLineConfigs = await em.find(CpqOrderLineConfiguration, {
      orderConfigurationId: cpqOrderConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    for (const olc of orderLineConfigs) {
      if (olc.sourceQuoteLineId) {
        const sourceQl = quoteLines.find((ql) => ql.quoteLineId === olc.sourceQuoteLineId)
        if (sourceQl?.parentLineId) {
          const mappedParent = quoteLineIdToOrderLineId.get(sourceQl.parentLineId)
          if (mappedParent) olc.parentLineId = mappedParent
        }
      }
    }

    await em.flush()

    return this.buildOrderResult(em, cpqOrderConfig, salesOrder, orderLineConfigs, scope)
  }

  // ─── Activate Order ─────────────────────────────────────────

  /**
   * Activates a `draft` / `pending_activation` order: a new sale creates its
   * subscription and assets, an ARC order applies its changes to the target
   * subscriptions.
   *
   * Spec 2026-12-10 dated fulfillment operations (UC-C1):
   *   - `options.activationDate` (`YYYY-MM-DD`) replaces "today" everywhere
   *     the activation stamps a date (CD6): the order's `activatedAt`, the
   *     `cpq.subscription.activated` event's `activationDate`, the assets'
   *     `purchaseDate` and, with `activateSubscription`, the subscription's
   *     `activatedAt`. Bounds: not before the order date, not after today
   *     unless the CPQ settings allow future processing dates (coded 422
   *     `cpq.order.activation_date_out_of_range`, `lib/activationDate.ts`).
   *   - `options.activateSubscription` (new sales only) moves the new
   *     subscription and its items `pending -> active` in the same step.
   *   - `options.fulfillmentValues` (new sales only, UC-C2) captures device
   *     details on the assets the activation creates, keyed by order line id;
   *     a required value missing, an invalid value or a unique value held by
   *     another live asset refuses the activation (coded 422).
   *     `captureFulfillmentValues` runs for every new asset, so required
   *     fulfillment-time attributes are enforced even without a body.
   *   - `options.effectiveDate` (amend orders only, UC-C5 follow-up) replaces
   *     the order's `arcEffectiveDate` for this activation (null clears it)
   *     and is stored on the order in the same transaction; it is checked
   *     like the order's own date. A date on another order type is a 400.
   *   - CA1: every write of the activation (inventory, assets, status moves)
   *     runs in one transaction, so a refusal half-way leaves nothing
   *     activated. Lifecycle events are emitted after the commit.
   */
  async activateOrder(orderId: string, scope: TenantScope, options: ActivateOrderOptions = {}): Promise<OrderResult> {
    const now = new Date()
    const activation = await this.em.transactional(
      (transaction) => this.boundTo(transaction as EntityManager).activateInTransaction(orderId, scope, options, now),
      { clear: true },
    )
    const { orderConfig, salesOrder, orderLines } = activation

    await invalidateSalesListCache(
      SALES_CACHE_RESOURCES.order,
      [{ id: salesOrder.id, tenantId: scope.tenantId, organizationId: scope.organizationId }],
      'order_activate',
    )

    // Emit lifecycle events AFTER the activation transaction commits.
    const postCommitEvents: Array<() => Promise<void>> = [...activation.arcEvents]
    if (activation.inventory) {
      const inventory = activation.inventory
      postCommitEvents.push(async () =>
        emitActivatedEvent(
          orderConfig,
          // Customer fields are best-effort defaults: a failed snapshot
          // read must not suppress the event itself.
          await this.getOrderCustomerFields(orderConfig.id, scope).catch((err) => {
            console.warn('[cpq.orders] customer fields for activated event unavailable', err)
            return {}
          }),
          inventory,
          scope,
          activation.activationDate,
        ),
      )
    }
    for (const fire of postCommitEvents) {
      try {
        await fire()
      } catch (err) {
        // Don't roll back the activation just because a subscriber blew up:
        // events are best-effort once the DB state is committed.
        console.error('[cpq.arc] event emission failed', err)
      }
    }

    return this.buildOrderResult(this.em, orderConfig, salesOrder, orderLines, scope)
  }

  /**
   * What the activation guards are told about an order before it activates
   * (spec 2026-12-10 dated fulfillment operations, CA2): its quote type and,
   * for an amendment, the chosen effective date (`YYYY-MM-DD`, null = the
   * activation day). Null when the order does not exist: the activation
   * answers the 404.
   */
  async getActivationGuardContext(
    orderId: string,
    scope: TenantScope,
  ): Promise<{ quoteType: string; effectiveDate: string | null } | null> {
    const orderConfig = await this.loadOrderConfig(this.em, orderId, scope).catch((err: unknown) => {
      if (isOrderError(err) && err.status === 404) return null
      throw err
    })
    if (!orderConfig) return null
    const sourceQuote = orderConfig.sourceQuoteId
      ? await this.em.findOne(CpqQuoteConfiguration, {
          id: orderConfig.sourceQuoteId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
      : null
    const quoteType = sourceQuote?.quoteType ?? 'new'
    return {
      quoteType,
      effectiveDate: quoteType === 'amend' ? toDateColumn(orderConfig.arcEffectiveDate) : null,
    }
  }

  /** This service on another EntityManager (the activation transaction), with an inventory service on the same one. */
  private boundTo(em: EntityManager): DefaultCpqOrderService {
    return new DefaultCpqOrderService({
      em,
      cpqInventoryService: this.inventoryService.withEntityManager(em),
      salesDocumentNumberGenerator: this.numberGenerator,
    })
  }

  /** The writes of `activateOrder`, run on the transaction's EntityManager (`boundTo`). Emits nothing. */
  private async activateInTransaction(
    orderId: string,
    scope: TenantScope,
    options: ActivateOrderOptions,
    now: Date,
  ): Promise<ActivationOutcome> {
    const em = this.em

    const orderConfig = await this.loadOrderConfig(em, orderId, scope)

    const currentStatus = orderConfig.cpqStatus as CpqOrderStatus
    if (currentStatus !== 'draft' && currentStatus !== 'pending_activation') {
      throw new OrderError(409, `Cannot activate order in '${currentStatus}' status`)
    }

    const activation = await resolveActivationDate(
      em,
      scope,
      { requested: options.activationDate, orderCreatedAt: orderConfig.createdAt },
      now,
    )

    const salesOrder = await this.loadSalesOrder(em, orderConfig.orderId, scope)
    const orderLines = await em.find(CpqOrderLineConfiguration, {
      orderConfigurationId: orderConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })

    // Branch on the source quote's quoteType. ARC quotes mutate existing
    // subscriptions; new-sale quotes materialize a fresh subscription.
    const sourceQuote = orderConfig.sourceQuoteId
      ? await em.findOne(CpqQuoteConfiguration, {
          id: orderConfig.sourceQuoteId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
      : null

    const quoteType = sourceQuote?.quoteType ?? 'new'

    // UC-C5 follow-up: only an amendment has an effective date to override
    // (the route answers the same 400 before the guards run).
    if (options.effectiveDate != null && quoteType !== 'amend') {
      throw new OrderError(400, AMEND_ONLY_EFFECTIVE_DATE_ERROR, {
        details: { fieldErrors: { effectiveDate: [AMEND_ONLY_EFFECTIVE_DATE_ERROR] } },
      })
    }

    // Defence in depth (conversion already refuses): never activate a charge
    // the engine could not price; it would be billed as 0 or end billing.
    const unpriced = findUnpricedCharges(orderLines.map((line) => ({ lineId: line.orderLineId, charges: line.charges })))
    if (unpriced.length > 0) {
      throw new OrderError(422, PRICING_UNAVAILABLE_ERROR, pricingUnavailableDetails('activate', unpriced))
    }

    let inventory: ActivatedInventory | null = null
    let arcEvents: Array<() => Promise<void>> = []
    const fulfillmentValues = options.fulfillmentValues ?? {}
    if (quoteType === 'new') {
      inventory = await this.createInventoryFromOrder(
        orderConfig,
        orderLines,
        scope,
        activation.date,
        fulfillmentValues,
        options.performedByUserId ?? null,
      )
      // Rule 4: new sales only; an ARC order already acts on an active subscription.
      if (inventory && options.activateSubscription === true) {
        await this.inventoryService.transitionSubscriptionStatus(inventory.subscriptionId, 'active', scope, {
          activatedAt: activation.activatedAt,
        })
      }
    } else {
      // UC-C2: device details are captured on new-sale assets only; an ARC
      // order's devices get theirs through the asset update.
      assertFulfillmentLines(fulfillmentValues, new Set())
      arcEvents = await this.applyArcOrder(orderConfig, sourceQuote!, orderLines, scope, {
        activation,
        now,
        performedByUserId: options.performedByUserId ?? null,
        ...(options.effectiveDate !== undefined ? { effectiveDate: options.effectiveDate } : {}),
      })
    }

    orderConfig.cpqStatus = 'active'
    orderConfig.activatedAt = activation.activatedAt
    salesOrder.status = 'active'
    // When the order was placed in the system, not the installation date.
    salesOrder.placedAt = now

    await em.flush()

    return { orderConfig, salesOrder, orderLines, inventory, arcEvents, activationDate: activation.date }
  }

  // ─── ARC activation branch (XD-250) ─────────────────────────
  //
  // Reads the source quote's targets + lines, then dispatches per target to
  // cpqInventoryService.apply* primitives. Returns the list of post-commit
  // event emissions so the caller can fire them outside the activation TX.
  private async applyArcOrder(
    orderConfig: CpqOrderConfiguration,
    sourceQuote: CpqQuoteConfiguration,
    orderLines: CpqOrderLineConfiguration[],
    scope: TenantScope,
    context: ArcActivationContext,
  ): Promise<Array<() => Promise<void>>> {
    const em = this.em
    const quoteType = sourceQuote.quoteType as 'amend' | 'renew' | 'cancel'
    // UC-C5 rule 12: every ARC change log names the operator.
    const performedByUserId = context.performedByUserId

    // Load attached targets.
    const targets = await em.find(CpqQuoteTargetSubscription, {
      quoteId: sourceQuote.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (targets.length === 0) {
      throw new OrderError(
        409,
        `ARC quote ${sourceQuote.id} has no target subscriptions to activate`,
      )
    }

    const inventory = this.inventoryService

    // Group order lines by target_subscription_id — ARC order lines mirror the
    // quote lines' ARC fields (target_subscription_id is preserved through
    // convertQuoteToOrder via line.configuration when needed).
    // Source quote lines are the source of truth for ARC line data because
    // CpqOrderLineConfiguration doesn't carry target/source-item fields.
    const sourceQuoteLines = await em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: sourceQuote.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    // The ARC billing payloads (re-rates, added items) are built from these
    // quote lines, so check them too: a re-rate to 0 would end billing.
    const unpriced = findUnpricedCharges(sourceQuoteLines.map((line) => ({ lineId: line.quoteLineId, charges: line.charges })))
    if (unpriced.length > 0) {
      throw new OrderError(422, PRICING_UNAVAILABLE_ERROR, pricingUnavailableDetails('activate', unpriced))
    }

    const linesByTarget = new Map<string | null, CpqQuoteLineConfiguration[]>()
    for (const line of sourceQuoteLines) {
      const key = line.targetSubscriptionId ?? null
      const list = linesByTarget.get(key) ?? []
      list.push(line)
      linesByTarget.set(key, list)
    }

    // Look up specs for `add` lines so we can build itemInput correctly.
    const specIds = [
      ...new Set(sourceQuoteLines.map((l) => l.specId).filter((x): x is string => Boolean(x))),
    ]
    const specs =
      specIds.length > 0
        ? await em.find(CpqProductSpecification, {
            id: { $in: specIds },
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            deletedAt: null,
          })
        : []
    const specMap = new Map(specs.map((s) => [s.id, s]))

    // Added items take the offering name like a new sale's (not the spec name).
    const orderLineNames = arcOrderLineNames(orderLines)
    const events: Array<() => Promise<void>> = []
    const eventBaseEnvelope: ArcEventEnvelope = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      sourceQuoteId: sourceQuote.id,
      sourceOrderId: orderConfig.id,
      lineRefs: buildArcLineRefs(orderLines),
    }

    if (quoteType === 'amend') {
      // UC-C5 rules 10-11, CD3: the chosen effective date is checked again
      // now, against the processing date (today, or a later activation date)
      // and the start of every target subscription, before anything changes.
      // A date sent with the activation (UC-C5 follow-up) replaces the
      // order's one; null clears it.
      const override = context.effectiveDate !== undefined
      const effectiveDate = override ? context.effectiveDate ?? null : toDateColumn(orderConfig.arcEffectiveDate)
      if (effectiveDate) {
        const subscriptions = await em.find(CpqInventorySubscription, {
          id: { $in: targets.map((target) => target.subscriptionId) },
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
        await assertAmendEffectiveDateAllowed(
          em,
          scope,
          { effectiveDate, processingDate: context.activation.date, subscriptions },
          context.now,
        )
      }
      // Stored on the order once accepted, in the activation transaction.
      if (override) orderConfig.arcEffectiveDate = effectiveDate
      const effectiveAt = amendEffectiveAt(effectiveDate, context.now)
      for (const target of targets) {
        const lines = linesByTarget.get(target.subscriptionId) ?? []
        const result = await inventory.applyAmendment(
          {
            subscriptionId: target.subscriptionId,
            sourceQuoteId: sourceQuote.id,
            sourceOrderId: orderConfig.id,
            performedByUserId,
            effectiveAt,
            lineChanges: lines.map((l) => buildArcLineChange(l, specMap, quoteType, orderLineNames)),
          },
          scope,
        )
        events.push(() => emitAmendedEvent(result, eventBaseEnvelope))
      }
    } else if (quoteType === 'cancel') {
      for (const target of targets) {
        const result = await inventory.applyCancel(
          {
            subscriptionId: target.subscriptionId,
            sourceQuoteId: sourceQuote.id,
            sourceOrderId: orderConfig.id,
            performedByUserId,
            etfAmount: sourceQuote.arcEtfAmount ?? null,
            etfCurrency: sourceQuote.arcEtfCurrency ?? null,
            reasonCode: sourceQuote.arcReasonCode ?? null,
            reasonText: sourceQuote.arcReasonText ?? null,
          },
          scope,
        )
        events.push(() => emitCancelledEvent(result, eventBaseEnvelope))
      }
    } else if (quoteType === 'renew') {
      const standalone = targets.filter((t) => t.mergeAction === 'standalone')
      const absorb = targets.filter((t) => t.mergeAction === 'absorb')

      if (standalone.length > 0 && absorb.length === 0) {
        for (const target of standalone) {
          if (!target.newTermStart || !target.newTermEnd) {
            throw new OrderError(
              409,
              `Standalone renew target ${target.id} missing newTermStart/newTermEnd`,
            )
          }
          const lines = linesByTarget.get(target.subscriptionId) ?? []
          const result = await inventory.applyRenewal(
            {
              subscriptionId: target.subscriptionId,
              sourceQuoteId: sourceQuote.id,
              sourceOrderId: orderConfig.id,
              performedByUserId,
              term: {
                newTermStart: target.newTermStart,
                newTermEnd: target.newTermEnd,
                newTermMonths: target.newTermMonths ?? null,
              },
              lineChanges: lines.map((l) => buildArcLineChange(l, specMap, quoteType, orderLineNames)),
            },
            scope,
          )
          events.push(() => emitRenewedEvent(result, eventBaseEnvelope))
        }
      } else if (absorb.length >= 2 && standalone.length === 0) {
        if (!sourceQuote.arcMergeNewTermStart || !sourceQuote.arcMergeNewTermEnd) {
          throw new OrderError(
            409,
            `Merge renew quote ${sourceQuote.id} missing arc_merge_new_term_*`,
          )
        }
        // Lines targeting null are operator-edits on the new merge sub M.
        const mergeLines = linesByTarget.get(null) ?? []
        const merge = await inventory.applyMergeRenewal(
          {
            sourceIds: absorb.map((t) => t.subscriptionId),
            sourceQuoteId: sourceQuote.id,
            sourceOrderId: orderConfig.id,
            performedByUserId,
            term: {
              newTermStart: sourceQuote.arcMergeNewTermStart,
              newTermEnd: sourceQuote.arcMergeNewTermEnd,
              newTermMonths: sourceQuote.arcMergeNewTermMonths ?? null,
            },
            mergeMeta: {
              newSubCode: sourceQuote.arcMergeNewSubCode ?? null,
              newSubName: sourceQuote.arcMergeNewSubName ?? null,
            },
            lineChanges: mergeLines.map((l) => buildArcLineChange(l, specMap, quoteType, orderLineNames)),
          },
          scope,
        )

        // One event per source (`superseded`) + one for M (`merged`).
        const mergedFromSubscriptionIds = absorb.map((t) => t.subscriptionId)
        events.push(() =>
          emitMergedEvent(merge, eventBaseEnvelope, mergedFromSubscriptionIds),
        )
        for (const sourceLog of merge.sourceChangeLogs) {
          events.push(() =>
            emitSupersededEvent(
              sourceLog,
              iso10(merge.mergedSubscription.currentTermStart),
              eventBaseEnvelope,
            ),
          )
        }
      } else {
        throw new OrderError(
          409,
          `Inconsistent renew targets — must be either single standalone or ≥2 absorb`,
        )
      }
    } else {
      throw new OrderError(500, `Unknown quote_type '${quoteType}' for ARC activation`)
    }

    return events
  }

  // ─── Inventory Creation ─────────────────────────────────────

  private async createInventoryFromOrder(
    orderConfig: CpqOrderConfiguration,
    orderLines: CpqOrderLineConfiguration[],
    scope: TenantScope,
    activationDate: string,
    fulfillmentValues: FulfillmentValuesByLine = {},
    performedByUserId: string | null = null,
  ): Promise<ActivatedInventory | null> {
    if (orderLines.length === 0) {
      assertFulfillmentLines(fulfillmentValues, new Set())
      return null
    }

    const specIds = [...new Set(orderLines.map((l) => l.specId).filter(Boolean))] as string[]
    const specs = specIds.length > 0
      ? await this.em.find(CpqProductSpecification, {
          id: { $in: specIds },
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
      : []
    const specMap = new Map(specs.map((s) => [s.id, s]))

    const subscriptionLines = orderLines.filter((l) => {
      const spec = l.specId ? specMap.get(l.specId) : null
      return !spec?.isAssetizable
    })
    const assetLines = orderLines.filter((l) => {
      const spec = l.specId ? specMap.get(l.specId) : null
      return spec?.isAssetizable === true
    })
    // UC-C2: refuse values for a line that does not become an asset before anything is written.
    assertFulfillmentLines(fulfillmentValues, new Set(assetLines.map((l) => l.orderLineId)))

    const hasSubscriptionContent = subscriptionLines.some(
      (l) => Number(l.mrcTotal) > 0 || Number(l.nrcTotal) > 0,
    )
    if (!hasSubscriptionContent && assetLines.length === 0) return null

    const subscriptionName = await this.buildSubscriptionName(orderConfig, orderLines, scope)
    // Opt-in (CPQ settings): the subscription is named by its code, not its offerings.
    const nameFromCode = effectiveSubscriptionNaming((await getCpqSettings(this.em, scope)).subscriptionNaming) === 'code'

    const lineWithDates = orderLines.find((l) => l.startDate != null) ?? orderLines[0]
    const lineWithTerm = orderLines.find((l) => l.termMonths != null) ?? orderLines[0]
    const subscriptionItems = subscriptionLines.map((line) => ({
      productId: line.productId ?? undefined,
      offeringId: line.offeringId ?? undefined,
      specId: line.specId ?? undefined,
      name: this.getLineName(line),
      configuration: stripQuoteOnlyArcMarkers(line.configuration) ?? {},
      charges: (line.charges ?? []) as Array<Record<string, unknown>>,
      mrcAmount: Number(line.mrcTotal),
      nrcAmount: Number(line.nrcTotal),
      currencyCode: orderConfig.currencyCode,
      quantity: line.quantity,
      sourceQuoteLineId: line.sourceQuoteLineId ?? undefined,
      sortOrder: orderLines.indexOf(line),
    }))

    const subscription = await this.inventoryService.createSubscription(
      {
        customerId: orderConfig.customerId,
        name: subscriptionName,
        nameFromCode,
        // The account-level default cycle. Each item's charges keep their own
        // billing period (D5), carried to billing on the activation payload.
        billingCycle: 'monthly',
        currencyCode: orderConfig.currencyCode,
        startDate: dateColumnToIso(lineWithDates?.startDate) ?? undefined,
        termMonths: lineWithTerm?.termMonths ?? undefined,
        sourceQuoteId: orderConfig.sourceQuoteId ?? undefined,
        sourceOrderId: orderConfig.id,
        performedByUserId,
        items: subscriptionItems.length > 0
          ? subscriptionItems
          : [{ name: subscriptionName, mrcAmount: 0, nrcAmount: 0 }],
      },
      scope,
    )

    const orderLineToSubItem = new Map<string, string>()
    const allSubItems = await this.em.find(CpqInventorySubscriptionItem, {
      subscriptionId: subscription.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }, { orderBy: { sortOrder: 'asc' } })

    for (let i = 0; i < subscriptionLines.length && i < allSubItems.length; i++) {
      orderLineToSubItem.set(subscriptionLines[i].orderLineId, allSubItems[i].id)
    }

    for (let i = 0; i < subscriptionLines.length && i < allSubItems.length; i++) {
      const orderLine = subscriptionLines[i]
      if (orderLine.parentLineId) {
        const parentSubItemId = orderLineToSubItem.get(orderLine.parentLineId)
        if (parentSubItemId) {
          allSubItems[i].parentItemId = parentSubItemId
        }
      }
    }
    await this.em.flush()

    const assetEventItems: ActivatedInventory['items'] = []
    for (const line of assetLines) {
      let subscriptionItemId: string | undefined
      if (line.parentLineId) {
        subscriptionItemId = orderLineToSubItem.get(line.parentLineId) ?? undefined
      }

      const asset = await this.inventoryService.createAsset(
        {
          customerId: orderConfig.customerId,
          subscriptionId: subscription.id,
          subscriptionItemId,
          productId: line.productId ?? undefined,
          offeringId: line.offeringId ?? undefined,
          specId: line.specId ?? undefined,
          name: this.getLineName(line),
          assetType: 'one_time',
          currencyCode: orderConfig.currencyCode,
          purchasePrice: Number(line.nrcTotal),
          quantity: line.quantity,
          // The installation date (spec 2026-12-10 UC-C1, risk table): the day the device was installed.
          purchaseDate: activationDate,
          configuration: stripQuoteOnlyArcMarkers(line.configuration) ?? {},
          charges: (line.charges ?? []) as Array<Record<string, unknown>>,
          sourceOrderId: orderConfig.id,
          sourceQuoteLineId: line.sourceQuoteLineId ?? undefined,
        },
        scope,
      )
      // UC-C2 (rules 7a, 8, 9): device details captured at installation, in
      // the activation transaction. Runs for every new asset so a required
      // fulfillment-time attribute without a value refuses the activation.
      // They are recorded on the subscription's `created` entry, not as a change.
      await this.inventoryService.captureFulfillmentValues(asset, fulfillmentValues[line.orderLineId] ?? {}, scope, {
        requireAll: true,
        orderLineId: line.orderLineId,
        sourceOrderId: orderConfig.id,
        performedByUserId,
        // The subscription is created by this activation: its device details are its initial definition.
        initial: true,
      })
      // #126: the device's own charges (e.g. an ONT's one-time price) are billed
      // too. Billing has no asset concept, so the asset id stands in for the
      // subscription item id (it keys the Billing Item's source ref).
      assetEventItems.push({
        subscriptionItemId: asset.id,
        orderLineId: line.orderLineId,
        startDate: iso10(line.startDate),
        productName: this.getLineName(line),
        mrcTotal: Number(line.mrcTotal),
        nrcTotal: Number(line.nrcTotal),
        charges: (line.charges ?? null) as Array<Record<string, unknown>> | null,
        quantity: line.quantity,
      })
    }

    // Pair each subscription line with its created subscription item —
    // input for the `cpq.subscription.activated` billing-onboarding event.
    const eventItems = subscriptionLines
      .slice(0, allSubItems.length)
      .map((line, i): ActivatedInventory['items'][number] => ({
        subscriptionItemId: allSubItems[i].id,
        orderLineId: line.orderLineId,
        startDate: iso10(line.startDate),
        productName: this.getLineName(line),
        mrcTotal: Number(line.mrcTotal),
        nrcTotal: Number(line.nrcTotal),
        charges: (line.charges ?? null) as Array<Record<string, unknown>> | null,
        quantity: line.quantity,
      }))
      .concat(assetEventItems)
      // Only lines with a billable charge — a zero-value line yields
      // no Billing Item anyway; emitting it would just make the
      // connector create a needless shell account.
      .filter((it) => it.mrcTotal > 0 || it.nrcTotal > 0)
    return { subscriptionId: subscription.id, items: eventItems }
  }

  /**
   * Customer name / kind / email / billing address of a CPQ order, read from
   * its sales order's snapshots. Feeds the `cpq.subscription.activated`
   * payload and lets add-ons (e.g. a billing connector) show the same values
   * before activation. Uses a forked EM with decryption: the snapshots may be
   * encrypted at rest, and decrypting a managed entity must never leak into a
   * flush. Returns `{}` when the order or its sales order is missing.
   */
  async getOrderCustomerFields(orderId: string, scope: TenantScope): Promise<ActivatedEventCustomerFields> {
    const em = this.em.fork()
    const orderConfig = await em.findOne(CpqOrderConfiguration, {
      id: orderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!orderConfig) return {}
    const salesOrder = await findOneWithDecryption(
      em,
      SalesOrder,
      { id: orderConfig.orderId, organizationId: scope.organizationId, tenantId: scope.tenantId },
      undefined,
      scope,
    )
    const fields = buildActivatedEventCustomerFields(salesOrder)
    if (fields.customerName || !orderConfig.customerId) return fields
    // An order without a customer snapshot (e.g. created through the API)
    // still names its customer: read the customer record, never send an id.
    const customer = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: orderConfig.customerId, organizationId: scope.organizationId, tenantId: scope.tenantId },
      undefined,
      scope,
    )
    const displayName = (customer as { displayName?: string | null } | null)?.displayName?.trim()
    return displayName ? { ...fields, customerName: displayName } : fields
  }

  // ─── Get / List ─────────────────────────────────────────────

  async getOrder(orderId: string, scope: TenantScope): Promise<OrderResult> {
    const em = this.em
    const orderConfig = await this.loadOrderConfig(em, orderId, scope)
    const salesOrder = await this.loadSalesOrder(em, orderConfig.orderId, scope)
    const lines = await em.find(CpqOrderLineConfiguration, {
      orderConfigurationId: orderConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    return this.buildOrderResult(em, orderConfig, salesOrder, lines, scope)
  }

  /** The customer's display name (person or company), for read models; null when not found. */
  async resolveCustomerName(customerId: string | null | undefined, scope: TenantScope): Promise<string | null> {
    return resolveCustomerDisplayName(this.em, customerId, scope)
  }

  /** Name and kind of the customer, for the detail page's link. */
  async resolveCustomer(customerId: string | null | undefined, scope: TenantScope): Promise<CustomerRef | null> {
    return resolveCustomerRef(this.em, customerId, scope)
  }

  async listOrders(filters: OrderListFilters, scope: TenantScope) {
    const page = Math.max(1, filters.page ?? 1)
    const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 50))
    const offset = (page - 1) * pageSize

    const where: Record<string, unknown> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    }

    if (filters.customerId) where.customerId = filters.customerId
    if (filters.sourceQuoteId) where.sourceQuoteId = filters.sourceQuoteId
    if (filters.salesOrderId) where.orderId = filters.salesOrderId
    if (filters.currencyCode) where.currencyCode = filters.currencyCode
    if (filters.cpqStatus) {
      where.cpqStatus = Array.isArray(filters.cpqStatus)
        ? { $in: filters.cpqStatus }
        : filters.cpqStatus
    }

    const search = cleanSearchTerm(filters.search)
    if (search) {
      const alternatives = await searchAlternatives(search, ORDER_SEARCH_COLUMNS)
      // The order number lives on the sales order.
      const numbered = await this.em.find(
        SalesOrder,
        {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          orderNumber: { $ilike: likePattern(search) },
        },
        { fields: ['id'], orderBy: { createdAt: 'desc' }, limit: SEARCH_ID_LIMIT },
      )
      if (numbered.length > 0) alternatives.push({ orderId: { $in: numbered.map((order) => order.id) } })
      if (filters.searchCustomerIds?.length) alternatives.push({ customerId: { $in: filters.searchCustomerIds } })
      Object.assign(where, anyOf(alternatives))
    }

    const sortField = filters.sortField ?? 'createdAt'
    const sortDir = filters.sortDir === 'asc' ? 'asc' : 'desc'

    const [configs, total] = await this.em.findAndCount(
      CpqOrderConfiguration,
      where,
      { limit: pageSize, offset, orderBy: { [sortField]: sortDir } },
    )

    const orderIds = configs.map((c) => c.orderId)
    const salesOrders = orderIds.length > 0
      ? await this.em.find(SalesOrder, { id: { $in: orderIds } })
      : []
    const salesOrderMap = new Map(salesOrders.map((o) => [o.id, o]))
    // One lookup for the page's customers, so the list shows names and links.
    const customers = await resolveCustomerRefs(this.em, configs.map((c) => c.customerId), scope)

    const items = configs.map((c) => ({
      ...c,
      orderNumber: salesOrderMap.get(c.orderId)?.orderNumber ?? null,
      customerName: customers.get(c.customerId)?.name ?? null,
      customerKind: customers.get(c.customerId)?.kind ?? null,
    }))

    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) }
  }

  // ─── Status Transition ──────────────────────────────────────

  async transitionOrderStatus(orderId: string, targetStatus: string, scope: TenantScope): Promise<OrderResult> {
    const em = this.em
    const orderConfig = await this.loadOrderConfig(em, orderId, scope)
    const salesOrder = await this.loadSalesOrder(em, orderConfig.orderId, scope)

    const currentStatus = orderConfig.cpqStatus as CpqOrderStatus
    const allowed = CPQ_ORDER_TRANSITIONS[currentStatus] ?? []

    if (!allowed.includes(targetStatus as CpqOrderStatus)) {
      throw new OrderError(409, `Cannot transition from '${currentStatus}' to '${targetStatus}'`)
    }

    if (targetStatus === 'active') {
      return this.activateOrder(orderId, scope)
    }

    orderConfig.cpqStatus = targetStatus
    salesOrder.status = CPQ_TO_SALES_ORDER_STATUS[targetStatus as CpqOrderStatus] ?? targetStatus

    await em.flush()
    await invalidateSalesListCache(
      SALES_CACHE_RESOURCES.order,
      [{ id: salesOrder.id, tenantId: scope.tenantId, organizationId: scope.organizationId }],
      'order_status',
    )

    const lines = await em.find(CpqOrderLineConfiguration, {
      orderConfigurationId: orderConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    return this.buildOrderResult(em, orderConfig, salesOrder, lines, scope)
  }

  // ─── Helpers ────────────────────────────────────────────────

  private async loadOrderConfig(em: EntityManager, orderId: string, scope: TenantScope): Promise<CpqOrderConfiguration> {
    let config = await em.findOne(CpqOrderConfiguration, {
      id: orderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!config) {
      config = await em.findOne(CpqOrderConfiguration, {
        orderId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
    }
    if (!config) throw new OrderError(404, 'Order not found')
    return config
  }

  private async loadSalesOrder(em: EntityManager, orderId: string, scope: TenantScope): Promise<SalesOrder> {
    const order = await em.findOne(SalesOrder, {
      id: orderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    if (!order) throw new OrderError(404, 'Sales order not found')
    return order
  }

  private async resolveOfferingInfo(
    em: EntityManager,
    offeringId: string | null | undefined,
    scope: TenantScope,
    fallbackConfig?: Record<string, unknown> | null,
  ): Promise<{ name: string; type: string | null }> {
    if (offeringId) {
      const offering = await em.findOne(CpqProductOffering, {
        id: offeringId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (offering) return { name: offering.name, type: offering.offeringType ?? 'simple' }
    }
    const cfg = fallbackConfig ?? null
    const fallbackName =
      (cfg?._arcMirroredName as string | undefined) ??
      (cfg?.offeringName as string | undefined) ??
      'Configured Item'
    return { name: fallbackName, type: null }
  }

  private async resolveOfferingName(
    em: EntityManager,
    offeringId: string | null | undefined,
    scope: TenantScope,
    fallbackConfig?: Record<string, unknown> | null,
  ): Promise<string> {
    const info = await this.resolveOfferingInfo(em, offeringId, scope, fallbackConfig)
    return info.name
  }

  private getLineName(line: CpqOrderLineConfiguration): string {
    const config = line.configuration as Record<string, unknown> | null
    return (
      (config?._arcMirroredName as string | undefined) ??
      (config?.offeringName as string | undefined) ??
      (config?.name as string | undefined) ??
      'Configured Item'
    )
  }

  private async buildSubscriptionName(
    orderConfig: CpqOrderConfiguration,
    orderLines: CpqOrderLineConfiguration[],
    scope: TenantScope,
  ): Promise<string> {
    if (orderLines.length === 1 && orderLines[0].offeringId) {
      return this.resolveOfferingName(this.em, orderLines[0].offeringId, scope)
    }
    const names: string[] = []
    for (const line of orderLines.slice(0, 3)) {
      if (line.offeringId) {
        names.push(await this.resolveOfferingName(this.em, line.offeringId, scope))
      }
    }
    if (names.length > 0) {
      const suffix = orderLines.length > 3 ? ` (+${orderLines.length - 3} more)` : ''
      return names.join(', ') + suffix
    }
    return `Order ${orderConfig.orderId.slice(0, 8)}`
  }

  private async buildOrderResult(
    em: EntityManager,
    orderConfig: CpqOrderConfiguration,
    salesOrder: SalesOrder,
    lineConfigs: CpqOrderLineConfiguration[],
    scope: TenantScope,
  ): Promise<OrderResult> {
    const lines: OrderLineResult[] = []

    // XD-250 ARC: batch-load source subscription items so we can render the
    // before/after diff per line on the order detail page.
    const arcItemIds = new Set<string>()
    for (const lc of lineConfigs) {
      const m = (lc.configuration as Record<string, unknown> | null)?._arcMirroredFromItemId
      if (typeof m === 'string') arcItemIds.add(m)
    }
    const arcItemMap = new Map<string, CpqInventorySubscriptionItem>()
    if (arcItemIds.size > 0) {
      const items = await em.find(CpqInventorySubscriptionItem, {
        id: { $in: Array.from(arcItemIds) },
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      for (const it of items) arcItemMap.set(it.id, it)
    }

    for (const lc of lineConfigs) {
      const offeringInfo = await this.resolveOfferingInfo(
        em,
        lc.offeringId,
        scope,
        lc.configuration as Record<string, unknown> | null,
      )
      const arcSource = pickArcSourceFromConfig(lc.configuration as Record<string, unknown> | null, arcItemMap)
      lines.push({
        lineId: lc.orderLineId,
        offeringId: lc.offeringId ?? null,
        offeringName: offeringInfo.name,
        offeringType: offeringInfo.type,
        productId: lc.productId ?? null,
        specId: lc.specId ?? null,
        action: lc.action,
        parentLineId: lc.parentLineId ?? null,
        quantity: lc.quantity,
        configuration: stripQuoteOnlyArcMarkers(lc.configuration) ?? {},
        startDate: dateColumnToIso(lc.startDate) ?? null,
        termMonths: lc.termMonths ?? null,
        endDate: dateColumnToIso(lc.endDate) ?? null,
        nrcTotal: Number(lc.nrcTotal),
        mrcTotal: Number(lc.mrcTotal),
        charges: (lc.charges ?? []) as Array<Record<string, unknown>>,
        sourceQuoteLineId: lc.sourceQuoteLineId ?? null,
        arcSource,
      })
    }

    // Source quote's quoteType — surfaced to the order header so the UI can
    // render an AMEND / RENEW / CANCEL badge alongside the order number.
    // CpqOrderConfiguration.sourceQuoteId stores CpqQuoteConfiguration.id
    // (see convertFromConfig — sourceQuoteId: cpqConfig.id), NOT the
    // SalesQuote.id, so we look it up by `id` rather than by `quoteId`.
    let quoteType = 'new'
    let sourceQuoteInternal = false
    if (orderConfig.sourceQuoteId) {
      const sourceCfg = await em.findOne(CpqQuoteConfiguration, {
        id: orderConfig.sourceQuoteId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
      if (sourceCfg?.quoteType) quoteType = sourceCfg.quoteType
      sourceQuoteInternal = sourceCfg?.isInternal === true
    }

    const pricing = orderConfig.pricingSummary ?? {}

    return {
      id: orderConfig.id,
      orderId: orderConfig.orderId,
      orderNumber: salesOrder.orderNumber ?? '',
      customerId: orderConfig.customerId,
      cpqStatus: orderConfig.cpqStatus,
      sourceQuoteId: orderConfig.sourceQuoteId ?? null,
      sourceQuoteInternal,
      quoteType,
      currencyCode: orderConfig.currencyCode,
      pricingSummary: {
        nrcTotal: Number((pricing as Record<string, unknown>).nrcTotal ?? 0),
        mrcTotal: Number((pricing as Record<string, unknown>).mrcTotal ?? 0),
        currencyCode: orderConfig.currencyCode,
        ...summarizeOrderPricing(lines, quoteType, orderConfig.currencyCode),
      },
      activatedAt: orderConfig.activatedAt?.toISOString() ?? null,
      arcEffectiveDate: toDateColumn(orderConfig.arcEffectiveDate),
      createdAt: orderConfig.createdAt.toISOString(),
      lines,
      priceAdjustments: await loadOrderPriceAdjustments(em, orderConfig.sourceQuoteId, scope),
    }
  }
}

function pickArcSourceFromConfig(
  cfg: Record<string, unknown> | null,
  map: Map<string, CpqInventorySubscriptionItem>,
): OrderLineResult['arcSource'] {
  const m = cfg?._arcMirroredFromItemId
  if (typeof m !== 'string') return null
  const item = map.get(m)
  if (!item) return null
  return {
    subscriptionItemId: item.id,
    name: item.name,
    mrcAmount: Number(item.mrcAmount),
    nrcAmount: Number(item.nrcAmount),
    quantity: item.quantity,
  }
}

// ─── Error class ──────────────────────────────────────────────────

// Cross-realm brand — see QUOTING_ERROR_BRAND in cpqQuotingService.ts for why
// route handlers must not rely on `instanceof`. Use `isOrderError`.
const ORDER_ERROR_BRAND = Symbol.for('@dainamite/cpq/OrderError')

export class OrderError extends Error {
  readonly [ORDER_ERROR_BRAND] = true

  constructor(
    public status: number,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'OrderError'
  }
}

export function isOrderError(err: unknown): err is OrderError {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[ORDER_ERROR_BRAND] === true
}

// ─── ARC helpers (XD-250) ─────────────────────────────────────────

/**
 * Build a service-layer ArcLineChange from a CpqQuoteLineConfiguration.
 * For 'add' actions, materializes the itemInput from line + spec data.
 */
function buildArcLineChange(
  line: CpqQuoteLineConfiguration,
  specMap: Map<string, CpqProductSpecification>,
  quoteType: string,
  orderLineNames?: Map<string, string>,
): ArcLineChange {
  const action = line.action as 'add' | 'modify' | 'cancel'
  // #126: a device line acts on its asset, never on the parent's item.
  const sourceAssetId = arcMirroredAssetId(line.configuration as Record<string, unknown> | null, quoteType)
  if (sourceAssetId && (action === 'modify' || action === 'cancel')) {
    return { quoteLineId: line.quoteLineId, action, sourceAssetId }
  }
  if (action === 'add') {
    const itemInput: Omit<CreateSubscriptionItemInput, 'name'> & { name: string } = {
      productId: line.productId ?? undefined,
      offeringId: line.offeringId ?? undefined,
      specId: line.specId ?? undefined,
      // Named like a new sale's item: the offering name the order line got at
      // conversion; the specification name only when the order has none.
      name: orderLineNames?.get(line.quoteLineId) ?? resolveLineName(line, specMap),
      configuration: stripQuoteOnlyArcMarkers(line.configuration) ?? {},
      charges: (line.charges ?? null) as Array<Record<string, unknown>> | undefined,
      mrcAmount: Number(line.mrcTotal),
      nrcAmount: Number(line.nrcTotal),
      quantity: line.quantity,
      sourceQuoteLineId: line.quoteLineId,
    }
    return {
      quoteLineId: line.quoteLineId,
      action,
      itemInput,
      parentQuoteLineId: line.parentLineId ?? null,
    }
  }
  if (action === 'cancel') {
    return {
      quoteLineId: line.quoteLineId,
      action,
      sourceSubscriptionItemId: line.sourceSubscriptionItemId ?? null,
    }
  }
  // modify
  return {
    quoteLineId: line.quoteLineId,
    action,
    sourceSubscriptionItemId: line.sourceSubscriptionItemId ?? null,
    modifyPatch: {
      configuration: stripQuoteOnlyArcMarkers(line.configuration) ?? undefined,
      charges: (line.charges ?? undefined) as Array<Record<string, unknown>> | undefined,
      mrcAmount: Number(line.mrcTotal),
      nrcAmount: Number(line.nrcTotal),
      quantity: line.quantity,
    },
  }
}

function resolveLineName(
  line: CpqQuoteLineConfiguration,
  specMap: Map<string, CpqProductSpecification>,
): string {
  const cfg = line.configuration as Record<string, unknown> | null
  const cfgName = (cfg?._arcMirroredName as string | undefined) ?? null
  if (cfgName) return cfgName
  if (line.specId) {
    const spec = specMap.get(line.specId)
    if (spec?.name) return spec.name
  }
  return 'Configured Item'
}

/** The generic name `getLineName` / `resolveOfferingName` fall back to when nothing names a line. */
const GENERIC_LINE_NAME = 'Configured Item'

/**
 * Names of an ARC order's lines, by the quote line they were converted from:
 * the offering name conversion stored on the order line
 * (`configuration.offeringName`), which is what a new sale's activation names
 * its items and devices with. Lines whose order line carries only the generic
 * fallback are left out, so the caller can use the specification name.
 */
export function arcOrderLineNames(
  orderLines: Array<Pick<CpqOrderLineConfiguration, 'sourceQuoteLineId' | 'configuration'>>,
): Map<string, string> {
  const names = new Map<string, string>()
  for (const line of orderLines) {
    if (!line.sourceQuoteLineId) continue
    const config = line.configuration as Record<string, unknown> | null
    const name = [config?._arcMirroredName, config?.offeringName, config?.name].find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    )
    if (name && name !== GENERIC_LINE_NAME) names.set(line.sourceQuoteLineId, name)
  }
  return names
}

interface ArcEventEnvelope {
  organizationId: string
  tenantId: string
  sourceQuoteId: string
  sourceOrderId: string
  /** Sales quote line id → the order line built from it (see `buildArcLineRefs`). */
  lineRefs?: Map<string, ArcLineRef>
}

/** The order line behind an ARC change: its id (what the order API calls `lineId`) and service start. */
type ArcLineRef = { orderLineId: string; startDate: string | null }

/**
 * Index order lines by the quote line they were converted from. ARC changes
 * are applied from quote lines (the change log carries `quoteLineId`), while
 * the order page and add-ons address order lines — this map joins the two.
 */
export function buildArcLineRefs(
  orderLines: Array<Pick<CpqOrderLineConfiguration, 'orderLineId' | 'sourceQuoteLineId' | 'startDate'>>,
): Map<string, ArcLineRef> {
  const refs = new Map<string, ArcLineRef>()
  for (const line of orderLines) {
    if (!line.sourceQuoteLineId) continue
    refs.set(line.sourceQuoteLineId, { orderLineId: line.orderLineId, startDate: iso10(line.startDate) })
  }
  return refs
}

// ─── Subscription-activated event (new-sale billing onboarding) ──

/** Fulfillment-time values of an activation: order line id, then attribute code, to value (UC-C2). */
export type FulfillmentValuesByLine = Record<string, Record<string, unknown>>

/** Optional input of `activateOrder` (spec 2026-12-10 dated fulfillment operations, UC-C1, UC-C2). */
export type ActivateOrderOptions = {
  /** Installation date, `YYYY-MM-DD`. Default today (UTC). */
  activationDate?: string | null
  /** New sales only: also move the new subscription and its items `pending -> active`. */
  activateSubscription?: boolean
  /** New sales only: device details per order line that becomes an asset. */
  fulfillmentValues?: FulfillmentValuesByLine
  /** UC-C5 rule 12: the authenticated user, recorded on every change log the activation writes. */
  performedByUserId?: string | null
  /**
   * Amend orders only (UC-C5 follow-up): replaces the order's effective date
   * for this activation and is stored on the order; null clears it, omitted
   * keeps it. A date on another order type is refused with 400.
   */
  effectiveDate?: string | null
}

/** 400 message of an effective date sent with a non-amend activation. */
export const AMEND_ONLY_EFFECTIVE_DATE_ERROR = 'effectiveDate is only allowed for amend orders'

/**
 * UC-C2: every order line named in `fulfillmentValues` must become an asset
 * in this activation; otherwise the values would be dropped silently.
 * Refused with 422 `cpq.asset.fulfillment_value_invalid`, `reason: not_asset_line`.
 */
function assertFulfillmentLines(values: FulfillmentValuesByLine, assetLineIds: Set<string>): void {
  for (const [orderLineId, lineValues] of Object.entries(values)) {
    if (assetLineIds.has(orderLineId) || Object.keys(lineValues ?? {}).length === 0) continue
    throw new CpqCatalogRuleError(
      FULFILLMENT_VALUE_INVALID,
      `Order line ${orderLineId} does not create a device in this activation, so device details cannot be captured for it.`,
      422,
      undefined,
      { reason: 'not_asset_line', orderLineId },
    )
  }
}

/** The activation facts the ARC branch needs (UC-C5). */
type ArcActivationContext = {
  /** The resolved activation date: the processing date of a dated amendment. */
  activation: ResolvedActivation
  /** The activation moment (default `effectiveAt`). */
  now: Date
  performedByUserId: string | null
  /** Amend only: the effective date sent with the activation (null clears); absent keeps the order's. */
  effectiveDate?: string | null
}

/** What the activation transaction committed, for the post-commit events and the result. */
type ActivationOutcome = {
  orderConfig: CpqOrderConfiguration
  salesOrder: SalesOrder
  orderLines: CpqOrderLineConfiguration[]
  /** New sale: the created subscription and the items for the activated event; null for ARC or nothing to create. */
  inventory: ActivatedInventory | null
  /** ARC: the lifecycle event emissions. */
  arcEvents: Array<() => Promise<void>>
  /** `YYYY-MM-DD`: the event's `activationDate`. */
  activationDate: string
}

type ActivatedInventory = {
  subscriptionId: string
  items: Array<{
    subscriptionItemId: string
    /** Sales order line id (`CpqOrderLineConfiguration.orderLineId`) — the line id the order API exposes. */
    orderLineId: string
    /** The line's service start (`YYYY-MM-DD`), or null when the quote set none. */
    startDate: string | null
    productName: string
    /** Line totals: CPQ pricing has already applied line quantity. `mrcTotal` is the monthly equivalent (D5). */
    mrcTotal: number
    nrcTotal: number
    /** The line's per-instance charges (carry each MRC charge's `billingPeriod`). */
    charges?: Array<Record<string, unknown>> | null
    /** Line quantity: only used to turn per-instance prices per period into line totals. */
    quantity?: number
  }>
}

/**
 * Emit `cpq.subscription.activated` after a new-sale order activation.
 *
 * Payload matches the `@dainamite/cpq-billing-connector`
 * `cpq-subscription-activated` subscriber contract: one CPQ charge per
 * non-zero MRC / NRC total on each subscription item. The connector
 * get-or-creates the Billing Account (keyed on `customerId`) and turns
 * each charge into a Billing Item.
 */
async function emitActivatedEvent(
  orderConfig: CpqOrderConfiguration,
  customerFields: ActivatedEventCustomerFields,
  inventory: ActivatedInventory,
  scope: TenantScope,
  activationDate: string,
): Promise<void> {
  const items = inventory.items.map((it) => ({
    subscriptionItemId: it.subscriptionItemId,
    orderLineId: it.orderLineId,
    ...(it.startDate ? { startDate: it.startDate } : {}),
    productName: it.productName,
    // `mrcTotal` / `nrcTotal` are line totals — CPQ pricing already
    // applied the line quantity. Quantity is therefore 1 here so
    // `unitPrice × quantity` stays internally consistent no matter
    // how the connector treats the multiplier.
    quantity: 1,
    // C2: one recurring charge per distinct billing period, priced per that
    // period; `billingPeriod` is omitted for every 1 month (today's payload).
    charges: [
      ...(it.mrcTotal > 0 ? buildRecurringPayloadCharges(it.charges, it.quantity ?? 1, it.mrcTotal) : []),
      ...(it.nrcTotal > 0 ? [buildOneTimePayloadCharge(it.charges, it.nrcTotal)] : []),
    ],
  }))
  await emitCpqEvent('cpq.subscription.activated' as never, {
    subscriptionId: inventory.subscriptionId,
    customerId: orderConfig.customerId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    currencyCode: orderConfig.currencyCode,
    timestamp: new Date().toISOString(),
    // The activation (installation) date: today unless the operator chose one (CD6).
    activationDate,
    sourceQuoteId: orderConfig.sourceQuoteId ?? null,
    sourceOrderId: orderConfig.id,
    // Customer defaults from the sales order snapshot (name, kind, email,
    // billing address). Omitted fields mean "unknown" — subscribers apply
    // their own fallbacks.
    ...customerFields,
    items,
  } as never)
}

/** Coerce a Date or `date`-column string to a `YYYY-MM-DD` string. */
function iso10(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).slice(0, 10)
}

type ArcChargeItem = {
  subscriptionItemId: string
  /** Order line behind the added item (when the order line could be matched). */
  orderLineId?: string
  /** The line's service start, `YYYY-MM-DD`, when the quote set one. */
  startDate?: string
  productName: string
  quantity: number
  charges: Array<Record<string, unknown>>
}

/** A subscription item as stored in a change log's `afterSnapshot`. */
type SnapshotItem = { id?: string; name?: string; quantity?: number; charges?: Array<Record<string, unknown>> }

/**
 * C2 recurring charges of an ARC item: split per billing period using the
 * item's stored charges (after snapshot); `mrc` is the item's monthly-equivalent
 * total. Without stored charges this is the single monthly charge of today.
 */
function recurringFromSnapshot(item: SnapshotItem | undefined, mrc: number): Array<Record<string, unknown>> {
  return buildRecurringPayloadCharges(item?.charges ?? null, Number(item?.quantity ?? 1), mrc)
}

/**
 * Build the connector's `addedItems` from a change log's `add` line
 * changes. `mrcAmount` / `nrcAmount` are line totals (CPQ pricing has
 * already applied quantity) → emit `quantity: 1` with the totals as the
 * charge rate, exactly as `emitActivatedEvent`.
 */
export function buildArcAddedItems(
  changeLog: ApplyArcResult['changeLog'],
  lineRefs?: Map<string, ArcLineRef>,
): ArcChargeItem[] {
  const after = changeLog.afterSnapshot as
    | { items?: SnapshotItem[] }
    | null
  const nameById = new Map(
    (after?.items ?? []).map((i) => [String(i.id), i.name ?? '']),
  )
  const itemById = new Map((after?.items ?? []).map((i) => [String(i.id), i]))
  const summary = (changeLog.lineChanges ?? []) as Array<{
    action?: string
    itemId?: string
    assetId?: string
    name?: string
    quoteLineId?: string | null
    mrcAmount?: unknown
    nrcAmount?: unknown
  }>
  const out: ArcChargeItem[] = []
  for (const change of summary) {
    // #126: an added device (asset) is billed like a new sale's device, keyed
    // by its asset id (billing has no asset concept).
    const billedId = change.action === 'add' ? change.itemId : change.action === 'add_asset' ? change.assetId : undefined
    if (typeof billedId !== 'string') continue
    const mrc = Number(change.mrcAmount)
    const nrc = Number(change.nrcAmount)
    const ref = change.quoteLineId ? lineRefs?.get(change.quoteLineId) : undefined
    out.push({
      subscriptionItemId: billedId,
      ...(ref ? { orderLineId: ref.orderLineId } : {}),
      ...(ref?.startDate ? { startDate: ref.startDate } : {}),
      productName: nameById.get(billedId) || change.name || 'Configured item',
      quantity: 1,
      charges: [
        ...(mrc > 0 ? recurringFromSnapshot(itemById.get(billedId), mrc) : []),
        ...(nrc > 0 ? [buildOneTimePayloadCharge(itemById.get(billedId)?.charges, nrc)] : []),
      ],
    })
  }
  return out
}

/**
 * Billing keys that stop billing after a change log: subscription items of
 * `cancel` line changes, and (#126) devices returned or cancelled through
 * their own line (`retire_asset`, keyed by asset id like `add_asset`).
 */
export function buildArcRemovedItemIds(changeLog: ApplyArcResult['changeLog']): string[] {
  const summary = (changeLog.lineChanges ?? []) as Array<{
    action?: string
    itemId?: string
    assetId?: string
  }>
  const out: string[] = []
  for (const c of summary) {
    if (c.action === 'cancel' && typeof c.itemId === 'string') out.push(c.itemId)
    if (c.action === 'retire_asset' && typeof c.assetId === 'string') out.push(c.assetId)
  }
  return out
}

/**
 * #126: subscription items whose recurring price changed on a `modify` line,
 * with their new recurring amount, so billing can re-rate them. A modify line
 * never re-bills one-time charges.
 */
export function buildArcChangedItems(changeLog: ApplyArcResult['changeLog']): ArcChargeItem[] {
  const after = changeLog.afterSnapshot as { items?: SnapshotItem[] } | null
  const nameById = new Map((after?.items ?? []).map((i) => [String(i.id), i.name ?? '']))
  const itemById = new Map((after?.items ?? []).map((i) => [String(i.id), i]))
  const summary = (changeLog.lineChanges ?? []) as Array<{
    action?: string
    itemId?: string
    mrcDelta?: unknown
    mrcAmount?: unknown
  }>
  const out: ArcChargeItem[] = []
  for (const change of summary) {
    if (change.action !== 'modify' || typeof change.itemId !== 'string') continue
    if (!Number(change.mrcDelta) || change.mrcAmount === undefined) continue
    const mrc = Number(change.mrcAmount)
    out.push({
      subscriptionItemId: change.itemId,
      productName: nameById.get(change.itemId) || 'Configured item',
      quantity: 1,
      charges: mrc > 0 ? recurringFromSnapshot(itemById.get(change.itemId), mrc) : [],
    })
  }
  return out
}

async function emitAmendedEvent(
  result: ApplyArcResult,
  envelope: ArcEventEnvelope,
): Promise<void> {
  await emitCpqEvent('cpq.subscription.amended' as never, {
    tenantId: envelope.tenantId,
    organizationId: envelope.organizationId,
    subscriptionId: result.subscription.id,
    customerId: result.subscription.customerId,
    // UC-C5 rule 11: the operator-chosen effective date (the change log's
    // `effectiveAt`), or the activation day without one. The billing
    // connector ends the old lines the day before and starts the new ones on
    // this date, prorated by the account's billing cycle.
    effectiveDate: iso10(result.changeLog.effectiveAt),
    addedItems: buildArcAddedItems(result.changeLog, envelope.lineRefs),
    removedSubscriptionItemIds: buildArcRemovedItemIds(result.changeLog),
    changedItems: buildArcChangedItems(result.changeLog),
    sourceQuoteId: envelope.sourceQuoteId,
    sourceOrderId: envelope.sourceOrderId,
    timestamp: new Date().toISOString(),
  } as never)
}

async function emitRenewedEvent(
  result: ApplyArcResult,
  envelope: ArcEventEnvelope,
): Promise<void> {
  await emitCpqEvent('cpq.subscription.renewed' as never, {
    tenantId: envelope.tenantId,
    organizationId: envelope.organizationId,
    subscriptionId: result.subscription.id,
    customerId: result.subscription.customerId,
    newTermStart: iso10(result.subscription.currentTermStart),
    newTermEnd: iso10(result.subscription.currentTermEnd),
    addedItems: buildArcAddedItems(result.changeLog, envelope.lineRefs),
    // Items (and devices) dropped at renewal: billing ends them the day
    // before the new term starts.
    removedSubscriptionItemIds: buildArcRemovedItemIds(result.changeLog),
    changedItems: buildArcChangedItems(result.changeLog),
    sourceQuoteId: envelope.sourceQuoteId,
    sourceOrderId: envelope.sourceOrderId,
    timestamp: new Date().toISOString(),
  } as never)
}

async function emitCancelledEvent(
  result: ApplyArcResult,
  envelope: ArcEventEnvelope,
): Promise<void> {
  await emitCpqEvent('cpq.subscription.cancelled' as never, {
    tenantId: envelope.tenantId,
    organizationId: envelope.organizationId,
    subscriptionId: result.subscription.id,
    customerId: result.subscription.customerId,
    effectiveDate: iso10(result.changeLog.effectiveAt),
    sourceQuoteId: envelope.sourceQuoteId,
    sourceOrderId: envelope.sourceOrderId,
    timestamp: new Date().toISOString(),
  } as never)
}

async function emitMergedEvent(
  merge: ApplyMergeRenewalResult,
  envelope: ArcEventEnvelope,
  sourceSubscriptionIds: string[],
): Promise<void> {
  await emitCpqEvent('cpq.subscription.merged' as never, {
    tenantId: envelope.tenantId,
    organizationId: envelope.organizationId,
    mergedSubscriptionId: merge.mergedSubscription.id,
    sourceSubscriptionIds,
    sourceQuoteId: envelope.sourceQuoteId,
    sourceOrderId: envelope.sourceOrderId,
    timestamp: new Date().toISOString(),
  } as never)
}

async function emitSupersededEvent(
  sourceLog: { id: string; subscriptionId: string },
  effectiveDate: string | null,
  envelope: ArcEventEnvelope,
): Promise<void> {
  await emitCpqEvent('cpq.subscription.superseded' as never, {
    tenantId: envelope.tenantId,
    organizationId: envelope.organizationId,
    subscriptionId: sourceLog.subscriptionId,
    effectiveDate,
    sourceQuoteId: envelope.sourceQuoteId,
    sourceOrderId: envelope.sourceOrderId,
    timestamp: new Date().toISOString(),
  } as never)
}

/** #133: top-level quote lines whose offering is component-only (`isSellable = false`). */
async function findNonSellableTopLevelLines(
  em: EntityManager,
  quoteLines: CpqQuoteLineConfiguration[],
  scope: TenantScope,
): Promise<Array<{ lineId: string; offeringId: string; offeringCode: string }>> {
  // A parent that is not on the quote counts as no parent.
  const lineIds = new Set(quoteLines.map((line) => line.quoteLineId))
  const asChecked = (line: CpqQuoteLineConfiguration) => ({
    parentLineId: line.parentLineId && lineIds.has(line.parentLineId) ? line.parentLineId : null,
    sourceSubscriptionItemId: line.sourceSubscriptionItemId,
    configuration: line.configuration as Record<string, unknown> | null,
  })
  const candidates = quoteLines.filter((line) => line.offeringId && violatesSellability({ isSellable: false }, asChecked(line)))
  if (candidates.length === 0) return []
  const offeringIds = [...new Set(candidates.map((line) => line.offeringId as string))]
  const offerings = await em.find(CpqProductOffering, {
    id: { $in: offeringIds },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  const byId = new Map(offerings.map((offering) => [offering.id, offering]))
  return candidates.flatMap((line) => {
    const offering = byId.get(line.offeringId as string)
    if (!offering || !violatesSellability(offering, asChecked(line))) return []
    return [{ lineId: line.quoteLineId, offeringId: offering.id, offeringCode: offering.code }]
  })
}
