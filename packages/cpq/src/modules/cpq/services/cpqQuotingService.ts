import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { sumMonthlyRecurring } from '../lib/chargeBillingPeriod'
import { dateColumnToIso, toDateColumn } from '../lib/dateColumns'
import { evaluateLineCompleteness, type LineCompletenessInput } from '../lib/lineCompleteness'
import { findUnpricedCharges, PRICING_UNAVAILABLE_ERROR, pricingUnavailableDetails } from '../lib/unpricedCharges'
import { selectDefaultComponents } from '../lib/bundleDefaults'
import { NON_SELLABLE_TOP_LEVEL_CODE, nonSellableTopLevelMessage, violatesSellability } from '../lib/offeringSellability'
import { DefaultCpqBundleService, type BundleTreeNode } from './cpqBundleService'
import { cloneQuoteAdjustments, removeQuoteLineTree } from './priceAdjustments/quoteAdjustmentLifecycle'
import type { PriceAdjustment } from '../data/price-adjustments'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { loadQuoteAdjustments } from './priceAdjustments/loadQuoteAdjustments'
import { resolveManualAdjustments } from './priceAdjustments/resolveManualAdjustments'
import { withChargeWaterfall } from './priceAdjustments/chargeWaterfall'
import { withQuotePricingWrite } from './priceAdjustments/quotePricingWrite'
import { SALES_CACHE_RESOURCES, invalidateSalesListCache } from '../lib/salesListCache'
import { assertAmendEffectiveDateAllowed } from '../lib/arcEffectiveDate'
import { buildPricingConfiguration } from '../lib/pricingContext'
import { emitQuoteWriteEvents, type QuoteWriteEvents } from './priceAdjustments/quotePricingEvents'
import { computeWaterfallSummary } from './priceAdjustments/pricingSnapshot'
import { storedRuleCodes, withoutSchedule } from '../lib/priceSchedule'
import type { EntityManager } from '@mikro-orm/postgresql'
import { SalesQuote, SalesQuoteLine } from '@open-mercato/core/modules/sales/data/entities'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import type { SalesDocumentNumberGenerator } from '@open-mercato/core/modules/sales/services/salesDocumentNumberGenerator'
import {
  CpqQuoteConfiguration,
  CpqQuoteLineConfiguration,
  CpqQuoteTargetSubscription,
  CpqInventorySubscription,
  CpqInventorySubscriptionItem,
  CpqInventoryAsset,
  CpqOrderConfiguration,
  CpqProductAttribute,
  CpqProductCharge,
  CpqProductOffering,
  CpqProductSpecification,
} from '../data/entities'
import type { DefaultCpqPricingService } from './cpqPricingService'
import type { DefaultCpqValidationService } from './cpqValidationService'
import type { DefaultCpqProductService } from './cpqProductService'
import type {
  CreateQuoteInput,
  QuoteItemInput,
  QuoteResult,
  QuoteLineResult,
  PricingSummary,
  ValidationError,
  ResolvedCharge,
  TenantScope,
  CpqStatus,
  CpqQuoteType,
  MergeAction,
  ArcReasonCode,
  ArcLineSource,
} from './types'
import {
  ALLOWED_TRANSITIONS,
  TERMINAL_STATUSES,
  ARC_QUOTE_TYPES,
  LIVE_ASSET_STATUSES,
  getBaseCurrencyCode,
  isPricedCharge,
  type InventoryAssetStatus,
} from './types'
import {
  ARC_PRICE_FROZEN_KEY,
  ARC_REPRICED_KEY,
  arcMirroredAssetId,
  arcPricingInputsChanged,
  buildArcAssetMirrorConfiguration,
  buildArcMirrorConfiguration,
  isFrozenAmendMirrorLine,
  isArcMirrorLine,
  stripArcMarkers,
  stripQuoteOnlyArcMarkers,
} from './arcPriceFreeze'
import { isArcCancelledLine, planArcLineRemoval, planArcLineRestore, removalCancelsItem } from './arcLineRemoval'

interface QuotingServiceDeps {
  em: EntityManager
  cpqPricingService: DefaultCpqPricingService
  cpqValidationService: DefaultCpqValidationService
  cpqProductService: DefaultCpqProductService
  salesDocumentNumberGenerator: SalesDocumentNumberGenerator
  /** Optional for callers that predate bundle expansion; defaults to one on the same EM. */
  cpqBundleService?: DefaultCpqBundleService
}

/** Next SalesQuoteLine number within one add request (null until first counted). */
type LineNumberCounter = { next: number | null }

export class DefaultCpqQuotingService {
  private em: EntityManager
  private pricingService: DefaultCpqPricingService
  private validationService: DefaultCpqValidationService
  private productService: DefaultCpqProductService
  private bundleService: DefaultCpqBundleService
  private numberGenerator: SalesDocumentNumberGenerator

  constructor(deps: QuotingServiceDeps) {
    this.em = deps.em
    this.pricingService = deps.cpqPricingService
    this.validationService = deps.cpqValidationService
    this.productService = deps.cpqProductService
    this.bundleService = deps.cpqBundleService ?? new DefaultCpqBundleService(deps.em)
    this.numberGenerator = deps.salesDocumentNumberGenerator
  }

  // ─── Create Quote ──────────────────────────────────────────────

  async createQuote(input: CreateQuoteInput, scope: TenantScope): Promise<QuoteResult> {
    const em = this.em

    // Validate customer exists (lookup by id + tenantId; organizationId may differ
    // between CPQ scope resolution and how the core customers API resolves it)
    // Customer columns are encrypted: read through the decryption helper so the
    // snapshot and the quote context carry plaintext, not ciphertext.
    const customer = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: input.customerId, tenantId: scope.tenantId },
      { populate: ['personProfile', 'companyProfile'] },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )

    if (!customer) {
      throw new QuotingError(404, 'Customer not found')
    }

    // Build customer snapshot
    const customerSnapshot = buildCustomerSnapshot(customer)

    // Build initial quote context from customer
    const quoteContext: Record<string, string | number | boolean> = {
      ...(input.quoteContext ?? {}),
    }
    if (customer.kind) quoteContext.customer_type = customer.kind
    if (customer.companyProfile?.domain) quoteContext.customer_domain = customer.companyProfile.domain

    const currencyCode = input.currencyCode ?? await getBaseCurrencyCode(em, scope)
    // Internal quote (spec 2026-12-15, C1): stored on the configuration and
    // mirrored into the sales quote metadata, so a core filter or interceptor
    // can find it later. Never changed after create.
    const isInternal = input.internal === true

    let salesQuote: SalesQuote
    let salesQuoteId: string

    if (input.quoteId) {
      // Link to existing SalesQuote
      const existing = await em.findOne(SalesQuote, {
        id: input.quoteId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
      if (!existing) throw new QuotingError(404, 'Sales quote not found')

      // Check if CPQ config already exists
      const existingConfig = await em.findOne(CpqQuoteConfiguration, {
        quoteId: input.quoteId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      if (existingConfig) {
        // Already initialized — just return the existing config
        const lines = await this.loadLineConfigs(em, existingConfig.id, scope)
        return this.buildQuoteResult(em, existingConfig, existing, lines)
      }

      salesQuote = existing
      salesQuoteId = existing.id
      if (isInternal) salesQuote.metadata = { ...(salesQuote.metadata ?? {}), cpqInternal: true }
    } else {
      // Create new SalesQuote — assign UUID upfront so CpqQuoteConfiguration can reference it before flush
      salesQuoteId = crypto.randomUUID()

      const { number: quoteNumber } = await this.numberGenerator.generate({
        kind: 'quote',
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })

      salesQuote = em.create(SalesQuote, {
        id: salesQuoteId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        quoteNumber,
        customerEntityId: input.customerId,
        customerSnapshot,
        currencyCode,
        subtotalNetAmount: '0',
        subtotalGrossAmount: '0',
        discountTotalAmount: '0',
        taxTotalAmount: '0',
        grandTotalNetAmount: '0',
        grandTotalGrossAmount: '0',
        lineItemCount: 0,
        ...(isInternal ? { metadata: { cpqInternal: true } } : {}),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(salesQuote)
    }

    // Create CpqQuoteConfiguration
    const cpqConfig = em.create(CpqQuoteConfiguration, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      quoteId: salesQuoteId,
      customerId: input.customerId,
      cpqStatus: 'new',
      version: 1,
      currencyCode,
      quoteContext,
      validationResult: { valid: true, errors: [] },
      pricingSummary: emptyPricingSummary(currencyCode),
      isInternal,
    })
    em.persist(cpqConfig)

    await em.flush()
    await invalidateSalesListCache(SALES_CACHE_RESOURCES.quote, [{ id: salesQuote.id, ...scopeRef(scope) }], 'quote_create')

    return this.buildQuoteResult(em, cpqConfig, salesQuote, [])
  }

  // ─── Add Quote Item ────────────────────────────────────────────

  async addQuoteItem(quoteId: string, item: QuoteItemInput, scope: TenantScope): Promise<QuoteResult> {
    return this.writeQuote(quoteId, scope, (em, quote) => this.addQuoteItemInTransaction(quoteId, item, scope, em, quote), undefined, undefined, LINE_EVENTS)
  }

  private async addQuoteItemInTransaction(quoteId: string, item: QuoteItemInput, scope: TenantScope, em: EntityManager, cpqConfig: CpqQuoteConfiguration): Promise<QuoteResult> {
    // ARC markers (`_arc*`) are server-owned — never accept them from callers.
    item = { ...item, configuration: stripArcMarkers(item.configuration) }

    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    if (TERMINAL_STATUSES.includes(cpqConfig.cpqStatus as CpqStatus)) {
      throw new QuotingError(409, `Cannot modify quote in '${cpqConfig.cpqStatus}' status`)
    }

    if (item.parentLineId) {
      const parent = await em.findOne(CpqQuoteLineConfiguration, {
        quoteLineId: item.parentLineId,
        quoteConfigurationId: cpqConfig.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      // #133: a child line needs a real parent on this quote, otherwise it is a
      // top-level line in disguise (and could sell a component-only offering).
      if (!parent) throw new QuotingError(404, 'Parent line not found on this quote')
      if (cpqConfig.quoteType && cpqConfig.quoteType !== 'new' && isArcCancelledLine(parent, cpqConfig.quoteType)) {
        throw new QuotingError(409, 'Cannot add a component to a subscription item marked for removal')
      }
    }

    const lineNumbers: LineNumberCounter = { next: null }
    const created = await this.createQuoteLine(em, cpqConfig, salesQuote, item, scope, lineNumbers)

    // #123: add the bundle's default components as child lines, in this same
    // transaction, before the single recalculation below.
    if (item.expandBundleDefaults && (item.action ?? 'add') === 'add' && created.offering?.offeringType === 'bundle') {
      const tree = await this.bundleService.resolveBundleTree(created.offering.id, scope)
      if (tree) {
        await this.addDefaultComponents(em, cpqConfig, salesQuote, tree, created.quoteLineId, created.targetSubscriptionId, scope, lineNumbers, item)
      }
    }

    await em.flush()

    // Recalculate quote-level totals
    return this.recalculateInternal(em, cpqConfig, salesQuote, scope, true)
  }

  /**
   * Creates one priced SalesQuoteLine + CpqQuoteLineConfiguration (not
   * flushed). `isConfigured` is decided later by recalculateInternal.
   */
  private async createQuoteLine(
    em: EntityManager,
    cpqConfig: CpqQuoteConfiguration,
    salesQuote: SalesQuote,
    item: QuoteItemInput,
    scope: TenantScope,
    lineNumbers: LineNumberCounter,
    inheritedTargetSubscriptionId?: string | null,
  ): Promise<{ quoteLineId: string; offering: CpqProductOffering | null; targetSubscriptionId: string | null }> {
    // Resolve offering -> spec -> product
    const { offering, spec } = await this.resolveOffering(em, item, scope)

    // #133: a component-only offering may only be added under a bundle line.
    // Check the line as it will be stored: `createQuoteLine` never stores a
    // caller's `sourceSubscriptionItemId` (only the ARC mirror path sets it),
    // and the configuration is already stripped of `_arc*` markers.
    if (offering && violatesSellability(offering, { parentLineId: item.parentLineId, configuration: item.configuration })) {
      throw new QuotingError(422, nonSellableTopLevelMessage(offering.code), undefined, {
        code: NON_SELLABLE_TOP_LEVEL_CODE,
        offeringId: offering.id,
      })
    }

    // Merge context: quote_type + quoteContext + designTimeValues + user configuration
    const mergedConfig = buildPricingConfiguration({
      quoteType: cpqConfig.quoteType,
      quoteContext: cpqConfig.quoteContext,
      designTimeValues: offering?.designTimeValues,
      configuration: item.configuration,
    })

    // If termMonths is provided, include it in the merged config for pricing
    if (item.termMonths) {
      mergedConfig.term_months = item.termMonths
    }

    // Validate configuration
    let validationErrors: ValidationError[] = []
    if (offering) {
      const validation = await this.validationService.validateOfferingConfiguration({
        offeringId: offering.id,
        configuration: item.configuration,
        scope,
      })
      validationErrors = validation.errors
    }

    // Resolve charges
    const charges = await this.pricingService.resolveProductCharges({
      offeringId: offering?.id,
      productId: item.productId ?? spec?.productId,
      configuration: mergedConfig,
      currencyCode: cpqConfig.currencyCode,
      ...scope,
    })

    const quantity = item.quantity ?? 1

    // Compute line totals
    const { nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated } = computeLineTotals(charges, quantity, item.usageEstimates)


    // Compute end date
    const endDate = computeEndDate(item.startDate, item.termMonths, item.endDate)

    // Line numbers come from one count per add request, then a running
    // counter: lines created in this transaction are not flushed yet, so a
    // fresh count per line would hand out the same number twice.
    if (lineNumbers.next == null) {
      const existingLines = await em.find(SalesQuoteLine, {
        quote: salesQuote,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      lineNumbers.next = existingLines.length + 1
    }
    const lineNumber = lineNumbers.next++

    // Per-instance unit price (NRC + MRC for one instance)
    const perInstanceNrc = charges.filter((c) => c.chargeType === 'nrc').reduce((s, c) => s + (c.totalPrice ?? 0), 0)
    const perInstanceMrc = sumMonthlyRecurring(charges)
    const unitPriceNet = perInstanceNrc + perInstanceMrc
    const totalNetAmount = unitPriceNet * quantity

    // Create SalesQuoteLine — assign UUID upfront so CpqQuoteLineConfiguration can reference it
    const quoteLineId = crypto.randomUUID()
    const quoteLine = em.create(SalesQuoteLine, {
      id: quoteLineId,
      quote: salesQuote,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      lineNumber,
      kind: 'product',
      productId: spec?.productId ?? item.productId ?? null,
      name: offering?.name ?? spec?.name ?? 'Configured Item',
      quantity: String(quantity),
      unitPriceNet: String(unitPriceNet),
      unitPriceGross: String(unitPriceNet),
      totalNetAmount: String(totalNetAmount),
      totalGrossAmount: String(totalNetAmount),
      discountAmount: '0',
      discountPercent: '0',
      taxRate: '0',
      taxAmount: '0',
      currencyCode: cpqConfig.currencyCode,
      configuration: {
        offeringId: offering?.id ?? null,
        offeringCode: offering?.code ?? null,
        action: item.action ?? 'add',
        nrcTotal: Number(nrcTotal),
        mrcTotal: Number(mrcTotal),
        parentLineId: item.parentLineId ?? null,
      },
      normalizedQuantity: String(quantity),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(quoteLine)

    // XD-250 ARC: a new line on an ARC quote must point at one of the
    // attached target subscriptions (validateArcQuote enforces this on
    // submit-for-approval). Auto-inherit when there's exactly one target;
    // for merge-renew (≥2 targets, all 'absorb') leave it null per spec.
    // The operator can override via item.targetSubscriptionId when a quote
    // has multiple non-merge targets.
    // Default components inherit the bundle's already-resolved target.
    const arcTargetSubscriptionId = inheritedTargetSubscriptionId !== undefined
      ? inheritedTargetSubscriptionId
      : await resolveArcLineTargetSubscriptionId(em, cpqConfig, scope, item.targetSubscriptionId ?? undefined)

    // Create CpqQuoteLineConfiguration
    const lineConfig = em.create(CpqQuoteLineConfiguration, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      quoteLineId: quoteLine.id,
      quoteConfigurationId: cpqConfig.id,
      offeringId: offering?.id ?? null,
      productId: spec?.productId ?? item.productId ?? null,
      specId: spec?.id ?? null,
      action: item.action ?? 'add',
      parentLineId: item.parentLineId ?? null,
      startDate: toDateColumn(item.startDate),
      termMonths: item.termMonths ?? null,
      endDate: toDateColumn(endDate),
      configuration: item.configuration,
      quantity,
      charges: charges as unknown as Array<Record<string, unknown>>,
      nrcTotal: String(nrcTotal),
      mrcTotal: String(mrcTotal),
      usageEstimates: usageEstimates ?? null,
      usageTotalEstimated: usageTotalEstimated != null ? String(usageTotalEstimated) : null,
      validationErrors: validationErrors.length > 0 ? validationErrors as unknown as Array<Record<string, unknown>> : null,
      // Decided by recalculateInternal below (lib/lineCompleteness.ts).
      isConfigured: false,
      targetSubscriptionId: arcTargetSubscriptionId,
    })
    em.persist(lineConfig)


    return { quoteLineId: quoteLine.id, offering, targetSubscriptionId: arcTargetSubscriptionId ?? null }
  }

  /**
   * Starting configuration for a default component: for each run-time
   * attribute of its specification, the value the bundle line already
   * carries for the same attribute code (e.g. `region`), otherwise the
   * attribute's own default. Attributes with neither stay empty, so the line
   * shows what the user still has to fill in.
   */
  private async defaultComponentConfiguration(
    em: EntityManager,
    specId: string,
    parentConfiguration: Record<string, unknown>,
    scope: TenantScope,
  ): Promise<Record<string, unknown>> {
    const attributes = await em.find(CpqProductAttribute, {
      specId,
      resolutionTime: 'run_time',
      isActive: true,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    const configuration: Record<string, unknown> = {}
    for (const attribute of attributes) {
      const inherited = parentConfiguration[attribute.code]
      if (inherited !== undefined && inherited !== null && inherited !== '') configuration[attribute.code] = inherited
      else if (attribute.defaultValue !== undefined && attribute.defaultValue !== null) configuration[attribute.code] = attribute.defaultValue
    }
    return configuration
  }

  /**
   * #123 / XD-223 "auto-expand defaults": for each slot group of the bundle,
   * add its active `isDefault` components as child lines (component order,
   * capped at the group's cardinalityMax). A default that is itself a bundle
   * is expanded the same way. `resolveBundleTree` stops at cycles.
   */
  private async addDefaultComponents(
    em: EntityManager,
    cpqConfig: CpqQuoteConfiguration,
    salesQuote: SalesQuote,
    node: BundleTreeNode,
    parentLineId: string,
    targetSubscriptionId: string | null,
    scope: TenantScope,
    lineNumbers: LineNumberCounter,
    parent: Pick<QuoteItemInput, 'configuration' | 'startDate' | 'termMonths' | 'endDate'>,
  ): Promise<void> {
    for (const child of selectDefaultComponents(node)) {
      const created = await this.createQuoteLine(em, cpqConfig, salesQuote, {
        offeringId: child.offeringId,
        configuration: await this.defaultComponentConfiguration(em, child.specId, parent.configuration, scope),
        quantity: 1,
        action: 'add',
        parentLineId,
        startDate: parent.startDate,
        termMonths: parent.termMonths,
        endDate: parent.endDate,
      }, scope, lineNumbers, targetSubscriptionId)
      if (child.offeringType === 'bundle') {
        await this.addDefaultComponents(em, cpqConfig, salesQuote, child, created.quoteLineId, targetSubscriptionId, scope, lineNumbers, parent)
      }
    }
  }

  // ─── Update Quote Item ─────────────────────────────────────────

  async updateQuoteItem(quoteId: string,
    lineId: string,
    update: { configuration: Record<string, unknown>; quantity?: number; usageEstimates?: Array<{ chargeCode: string; estimatedQuantity: number }>; startDate?: string; termMonths?: number; endDate?: string },
    scope: TenantScope): Promise<QuoteResult> {
    return this.writeQuote(quoteId, scope, (em, quote) => this.updateQuoteItemInTransaction(quoteId, lineId, update, scope, em, quote), undefined, undefined, LINE_EVENTS)
  }

  private async updateQuoteItemInTransaction(
    quoteId: string,
    lineId: string,
    update: { configuration: Record<string, unknown>; quantity?: number; usageEstimates?: Array<{ chargeCode: string; estimatedQuantity: number }>; startDate?: string; termMonths?: number; endDate?: string },
    scope: TenantScope, em: EntityManager, cpqConfig: CpqQuoteConfiguration): Promise<QuoteResult> {
    // ARC markers (`_arc*`) are server-owned: the quote page echoes the line's
    // stored configuration (markers included) back, so drop them here and
    // re-apply the server's own markers below.
    update = { ...update, configuration: stripArcMarkers(update.configuration) }

    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    if (TERMINAL_STATUSES.includes(cpqConfig.cpqStatus as CpqStatus)) {
      throw new QuotingError(409, `Cannot modify quote in '${cpqConfig.cpqStatus}' status`)
    }

    const lineConfig = await em.findOne(CpqQuoteLineConfiguration, {
      quoteLineId: lineId,
      quoteConfigurationId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!lineConfig) throw new QuotingError(404, 'Quote line not found')
    if (isArcCancelledLine(lineConfig, cpqConfig.quoteType)) {
      throw new QuotingError(409, 'This subscription item is marked for removal — restore it before changing it')
    }
    if (arcMirroredAssetId(lineConfig.configuration as Record<string, unknown> | null, cpqConfig.quoteType)) {
      // #126: a mirrored device is kept or returned as it is. To swap it,
      // remove it and add the new device under the same parent.
      throw new QuotingError(409, 'A device from the subscription cannot be changed. Remove it and add the new device instead.')
    }

    const quoteLine = await em.findOne(SalesQuoteLine, {
      id: lineId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!quoteLine) throw new QuotingError(404, 'Quote line not found')

    // Load offering for context merge
    let offering: CpqProductOffering | null = null
    if (lineConfig.offeringId) {
      offering = await em.findOne(CpqProductOffering, {
        id: lineConfig.offeringId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
    }

    const mergedConfig = buildPricingConfiguration({
      quoteType: cpqConfig.quoteType,
      quoteContext: cpqConfig.quoteContext,
      designTimeValues: offering?.designTimeValues,
      configuration: update.configuration,
    })

    if (update.termMonths) {
      mergedConfig.term_months = update.termMonths
    }

    // Validate
    let validationErrors: ValidationError[] = []
    if (lineConfig.offeringId) {
      const validation = await this.validationService.validateOfferingConfiguration({
        offeringId: lineConfig.offeringId,
        configuration: update.configuration,
        scope,
      })
      validationErrors = validation.errors
    }

    // Preserve XD-250 ARC markers across edits — client-sent markers were
    // stripped above, so carry `_arcMirroredFromItemId` / `_arcMirroredName`
    // over from the stored configuration (downstream "Mirrored from existing
    // subscription item" rendering plus the recalc / validate paths key off
    // them).
    const existingCfg = lineConfig.configuration as Record<string, unknown> | null
    const arcMarkers: Record<string, unknown> = {}
    if (existingCfg?._arcMirroredFromItemId !== undefined) {
      arcMarkers._arcMirroredFromItemId = existingCfg._arcMirroredFromItemId
    }
    if (existingCfg?._arcMirroredName !== undefined) {
      arcMarkers._arcMirroredName = existingCfg._arcMirroredName
    }
    // A frozen Amend mirror line keeps the subscription's stored price until
    // a pricing input changes; then it is unfrozen, marked re-priced and
    // priced as usual.
    const wasFrozen = isFrozenAmendMirrorLine(existingCfg, cpqConfig.quoteType)
    const pricingInputsChanged =
      wasFrozen &&
      arcPricingInputsChanged(
        {
          configuration: existingCfg,
          quantity: lineConfig.quantity,
          termMonths: lineConfig.termMonths,
          startDate: lineConfig.startDate,
          endDate: lineConfig.endDate,
          usageEstimates: lineConfig.usageEstimates,
        },
        update,
      )
    const staysFrozen = wasFrozen && !pricingInputsChanged
    if (staysFrozen) arcMarkers[ARC_PRICE_FROZEN_KEY] = true
    if (pricingInputsChanged || existingCfg?.[ARC_REPRICED_KEY] === true) arcMarkers[ARC_REPRICED_KEY] = true
    update.configuration = { ...update.configuration, ...arcMarkers }
    mergedConfig._arcMirroredFromItemId = arcMarkers._arcMirroredFromItemId
    mergedConfig._arcMirroredName = arcMarkers._arcMirroredName

    // Re-price — same ARC mirror handling as recalculateInternal: skip the
    // pricing service when the line carries no offering / product (XD-250
    // mirror lines were created free-form). Without this guard, edits like
    // changing quantity wipe the synthesized charges and the line collapses
    // to "incomplete" with mrcTotal=0.
    let charges: ResolvedCharge[]
    if ((lineConfig.offeringId || lineConfig.productId) && !staysFrozen) {
      charges = await this.pricingService.resolveProductCharges({
        offeringId: lineConfig.offeringId ?? undefined,
        productId: lineConfig.productId ?? undefined,
        configuration: mergedConfig,
        currencyCode: cpqConfig.currencyCode,
        ...scope,
      })
    } else {
      charges = (lineConfig.charges ?? []) as unknown as ResolvedCharge[]
    }

    const quantity = update.quantity ?? lineConfig.quantity
    const { nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated } = computeLineTotals(charges, quantity, update.usageEstimates)

    const endDate = computeEndDate(update.startDate ?? (dateColumnToIso(lineConfig.startDate) ?? undefined), update.termMonths ?? lineConfig.termMonths ?? undefined, update.endDate)

    // Update line config
    em.assign(lineConfig, {
      configuration: update.configuration,
      quantity,
      charges: charges as unknown as Array<Record<string, unknown>>,
      nrcTotal: String(nrcTotal),
      mrcTotal: String(mrcTotal),
      usageEstimates: usageEstimates ?? null,
      usageTotalEstimated: usageTotalEstimated != null ? String(usageTotalEstimated) : null,
      validationErrors: validationErrors.length > 0 ? validationErrors as unknown as Array<Record<string, unknown>> : null,
      // isConfigured is decided by recalculateInternal below (lib/lineCompleteness.ts).
      startDate: update.startDate ? toDateColumn(update.startDate) : lineConfig.startDate,
      termMonths: update.termMonths ?? lineConfig.termMonths,
      endDate: endDate ? toDateColumn(endDate) : lineConfig.endDate,
    })

    // Update SalesQuoteLine totals
    const perInstanceNrc = charges.filter((c) => c.chargeType === 'nrc').reduce((s, c) => s + (c.totalPrice ?? 0), 0)
    const perInstanceMrc = sumMonthlyRecurring(charges)
    const unitPriceNet = perInstanceNrc + perInstanceMrc

    em.assign(quoteLine, {
      quantity: String(quantity),
      unitPriceNet: String(unitPriceNet),
      unitPriceGross: String(unitPriceNet),
      totalNetAmount: String(unitPriceNet * quantity),
      totalGrossAmount: String(unitPriceNet * quantity),
      updatedAt: new Date(),
    })

    await em.flush()

    return this.recalculateInternal(em, cpqConfig, salesQuote, scope, true)
  }

  // ─── Remove Quote Item ─────────────────────────────────────────

  async removeQuoteItem(quoteId: string, lineId: string, scope: TenantScope): Promise<QuoteResult> {
    return this.writeQuote(quoteId, scope, (em, quote) => this.removeQuoteItemInTransaction(quoteId, lineId, scope, em, quote), undefined, undefined, LINE_EVENTS)
  }

  private async removeQuoteItemInTransaction(quoteId: string, lineId: string, scope: TenantScope, em: EntityManager, cpqConfig: CpqQuoteConfiguration): Promise<QuoteResult> {

    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    if (TERMINAL_STATUSES.includes(cpqConfig.cpqStatus as CpqStatus)) {
      throw new QuotingError(409, `Cannot modify quote in '${cpqConfig.cpqStatus}' status`)
    }

    // Soft-delete the line and its children
    const lineConfig = await em.findOne(CpqQuoteLineConfiguration, {
      quoteLineId: lineId,
      quoteConfigurationId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!lineConfig) throw new QuotingError(404, 'Quote line not found')

    if (removalCancelsItem(lineConfig, cpqConfig.quoteType)) {
      // Amend / Renew: a line mirroring a live subscription item becomes a
      // `cancel` line so activation terminates the item (see arcLineRemoval.ts).
      if (lineConfig.action === 'cancel') {
        throw new QuotingError(409, 'This subscription item is already marked for removal')
      }
      const plan = planArcLineRemoval(lineConfig, await loadLines(em, cpqConfig.id, scope), cpqConfig.quoteType)
      for (const root of plan.removeRoots) await removeQuoteLineTree(em, cpqConfig.id, root, scope)
      await withAtomicFlush(em, [() => {
        for (const line of plan.cancel) {
          line.action = 'cancel'
          line.charges = []
          line.nrcTotal = '0'
          line.mrcTotal = '0'
          line.isConfigured = true
          line.validationErrors = null
        }
      }])
    } else {
      await removeQuoteLineTree(em, cpqConfig.id, lineConfig, scope)
    }

    return this.recalculateInternal(em, cpqConfig, salesQuote, scope, true)
  }

  // ─── Restore a removed subscription item (Amend / Renew) ───────

  async restoreQuoteItem(quoteId: string, lineId: string, scope: TenantScope): Promise<QuoteResult> {
    return this.writeQuote(quoteId, scope, (em, quote) => this.restoreQuoteItemInTransaction(lineId, scope, em, quote), undefined, undefined, LINE_EVENTS)
  }

  private async restoreQuoteItemInTransaction(lineId: string, scope: TenantScope, em: EntityManager, cpqConfig: CpqQuoteConfiguration): Promise<QuoteResult> {
    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    if (TERMINAL_STATUSES.includes(cpqConfig.cpqStatus as CpqStatus)) {
      throw new QuotingError(409, `Cannot modify quote in '${cpqConfig.cpqStatus}' status`)
    }

    const lines = await loadLines(em, cpqConfig.id, scope)
    const lineConfig = lines.find((line) => line.quoteLineId === lineId)
    if (!lineConfig) throw new QuotingError(404, 'Quote line not found')
    if (!isArcCancelledLine(lineConfig, cpqConfig.quoteType) || !isArcMirrorLine(lineConfig.configuration, cpqConfig.quoteType)) {
      throw new QuotingError(409, 'Only subscription items marked for removal can be restored')
    }

    const plan = planArcLineRestore(lineConfig, lines, cpqConfig.quoteType)
    if (!plan.ok) throw new QuotingError(409, 'Restore the parent item first')

    const assetIdOf = (line: CpqQuoteLineConfiguration) =>
      arcMirroredAssetId(line.configuration as Record<string, unknown> | null, cpqConfig.quoteType)
    const itemIdOf = (line: CpqQuoteLineConfiguration) =>
      line.sourceSubscriptionItemId ?? ((line.configuration as Record<string, unknown> | null)?._arcMirroredFromItemId as string | undefined) ?? null
    // #126: device lines are restored from their asset, item lines from their item.
    const assetLines = plan.restore.filter((line) => assetIdOf(line) !== null)
    const itemLines = plan.restore.filter((line) => assetIdOf(line) === null)
    const assetIds = assetLines.map((line) => assetIdOf(line) as string)
    const assets = assetIds.length
      ? await em.find(CpqInventoryAsset, { id: { $in: assetIds }, organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null })
      : []
    const assetById = new Map(assets.map((asset) => [asset.id, asset]))
    const assetRestores = assetLines.map((line) => {
      const asset = assetById.get(assetIdOf(line) as string)
      if (!asset || !LIVE_ASSET_STATUSES.includes(asset.status as InventoryAssetStatus)) {
        throw new QuotingError(409, 'The device is no longer on the subscription and cannot be restored')
      }
      return { line, asset }
    })
    const itemIds = itemLines.map(itemIdOf).filter((id): id is string => !!id)
    const items = itemIds.length
      ? await em.find(CpqInventorySubscriptionItem, { id: { $in: itemIds }, organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null })
      : []
    const itemById = new Map(items.map((item) => [item.id, item]))
    const salesLines = await em.find(SalesQuoteLine, {
      id: { $in: plan.restore.map((line) => line.quoteLineId) },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    const salesLineById = new Map(salesLines.map((line) => [line.id, line]))

    const restores = itemLines.map((line) => {
      const itemId = itemIdOf(line)
      const item = itemId ? itemById.get(itemId) : undefined
      if (!item || ['terminated', 'expired', 'superseded'].includes(item.status)) {
        throw new QuotingError(409, 'The subscription item is no longer active and cannot be restored')
      }
      return { line, item }
    })
    const arcType = cpqConfig.quoteType as 'amend' | 'renew'
    await withAtomicFlush(em, [() => {
      for (const { line, item } of restores) {
        line.action = 'modify'
        line.configuration = buildArcMirrorConfiguration(item.configuration, item, arcType)
        line.charges = pickArcMirrorCharges(item, cpqConfig.currencyCode)
        line.quantity = item.quantity
        line.nrcTotal = String(item.nrcAmount ?? 0)
        line.mrcTotal = String(item.mrcAmount)
        line.isConfigured = true
        line.validationErrors = null
        const salesLine = salesLineById.get(line.quoteLineId)
        if (salesLine) salesLine.quantity = String(item.quantity)
      }
      for (const { line, asset } of assetRestores) {
        line.action = 'modify'
        line.configuration = buildArcAssetMirrorConfiguration(asset.configuration, asset)
        line.charges = []
        line.quantity = asset.quantity ?? 1
        line.nrcTotal = '0'
        line.mrcTotal = '0'
        line.isConfigured = true
        line.validationErrors = null
      }
    }])

    return this.recalculateInternal(em, cpqConfig, salesQuote, scope, true)
  }

  // ─── Get Quote (read from DB, no recalculation) ────────────────

  async getQuote(quoteId: string, scope: TenantScope): Promise<QuoteResult> {
    const em = this.em

    const cpqConfig = await this.loadCpqConfig(em, quoteId, scope)
    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    const lineConfigs = await em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })

    return this.buildQuoteResult(em, cpqConfig, salesQuote, lineConfigs)
  }

  // ─── Recalculate ───────────────────────────────────────────────

  async recalculate(quoteId: string, options: { save: boolean }, scope: TenantScope): Promise<QuoteResult> {
    if (options.save) {
      return this.writeQuote(quoteId, scope, (em, quote) => this.recalculateFromConfig(em, quote, scope, true), undefined,
        (quote) => {
          if (TERMINAL_STATUSES.includes(quote.cpqStatus as CpqStatus)) throw new QuotingError(409, `Cannot recalculate quote in '${quote.cpqStatus}' status`)
        })
    }
    const cpqConfig = await this.loadCpqConfig(this.em, quoteId, scope)
    return this.recalculateFromConfig(this.em, { ...cpqConfig } as CpqQuoteConfiguration, scope, false)
  }

  private async recalculateFromConfig(em: EntityManager, cpqConfig: CpqQuoteConfiguration, scope: TenantScope, save: boolean): Promise<QuoteResult> {

    // A terminal quote's stored prices are final (accepted quotes are the
    // basis for order conversion) — a saved recalculation must not move them.
    if (save && TERMINAL_STATUSES.includes(cpqConfig.cpqStatus as CpqStatus)) {
      throw new QuotingError(409, `Cannot recalculate quote in '${cpqConfig.cpqStatus}' status`)
    }

    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    return this.recalculateInternal(em, cpqConfig, salesQuote, scope, save)
  }

  // ─── Clone Quote ───────────────────────────────────────────────

  async cloneQuote(quoteId: string, scope: TenantScope): Promise<QuoteResult> {
    const created: { quote?: CpqQuoteConfiguration } = {}
    const result = await this.writeQuote(quoteId, scope,
      (em, quote) => this.cloneQuoteInTransaction(quoteId, scope, em, quote, created),
      undefined, undefined, { pricingCause: 'clone' })
    // The copy is a new aggregate: its first committed snapshot is a pricing signal.
    if (created.quote) await emitQuoteWriteEvents(null, created.quote, { pricingCause: 'clone' })
    return result
  }

  private async cloneQuoteInTransaction(
    quoteId: string, scope: TenantScope, em: EntityManager, original: CpqQuoteConfiguration,
    created: { quote?: CpqQuoteConfiguration } = {},
  ): Promise<QuoteResult> {

    const originalQuote = await this.loadSalesQuote(em, original.quoteId, scope)

    // Generate new quote number
    const { number: quoteNumber } = await this.numberGenerator.generate({
      kind: 'quote',
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })

    // Create new SalesQuote — assign UUID upfront
    const newSalesQuoteId = crypto.randomUUID()
    const newSalesQuote = em.create(SalesQuote, {
      id: newSalesQuoteId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      quoteNumber,
      customerEntityId: originalQuote.customerEntityId,
      customerSnapshot: originalQuote.customerSnapshot,
      currencyCode: original.currencyCode,
      subtotalNetAmount: '0',
      subtotalGrossAmount: '0',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '0',
      grandTotalGrossAmount: '0',
      lineItemCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(newSalesQuote)

    // Create new CpqQuoteConfiguration
    const newCpqConfig = em.create(CpqQuoteConfiguration, {
      id: crypto.randomUUID(),
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      quoteId: newSalesQuoteId,
      customerId: original.customerId,
      cpqStatus: 'new',
      pricingRevision: 1,
      version: original.version + 1,
      parentQuoteId: original.id,
      currencyCode: original.currencyCode,
      quoteContext: original.quoteContext ? { ...original.quoteContext } : null,
      validationResult: { valid: true, errors: [] },
      pricingSummary: emptyPricingSummary(original.currencyCode),
      // A clone is a standard quote even when the original is internal
      // (spec 2026-12-15, C1): the operator cloned it to work on it.
      isInternal: false,
    })
    em.persist(newCpqConfig)
    created.quote = newCpqConfig
    await em.flush()

    // Copy all lines
    const originalLines = await em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: original.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })

    // Map old lineId -> new lineId for parent references
    const lineIdMap = new Map<string, string>()

    for (const origLine of originalLines) {
      const origSalesLine = await em.findOne(SalesQuoteLine, {
        id: origLine.quoteLineId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })

      const newSalesLineId = crypto.randomUUID()
      const newSalesLine = em.create(SalesQuoteLine, {
        id: newSalesLineId,
        quote: newSalesQuote,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        lineNumber: origSalesLine?.lineNumber ?? 1,
        kind: origSalesLine?.kind ?? 'product',
        productId: origSalesLine?.productId ?? null,
        name: origSalesLine?.name ?? null,
        quantity: origSalesLine?.quantity ?? '1',
        unitPriceNet: origSalesLine?.unitPriceNet ?? '0',
        unitPriceGross: origSalesLine?.unitPriceGross ?? '0',
        totalNetAmount: origSalesLine?.totalNetAmount ?? '0',
        totalGrossAmount: origSalesLine?.totalGrossAmount ?? '0',
        discountAmount: origSalesLine?.discountAmount ?? '0',
        discountPercent: origSalesLine?.discountPercent ?? '0',
        taxRate: origSalesLine?.taxRate ?? '0',
        taxAmount: origSalesLine?.taxAmount ?? '0',
        currencyCode: origSalesLine?.currencyCode ?? original.currencyCode,
        configuration: origSalesLine?.configuration ?? null,
        normalizedQuantity: origSalesLine?.normalizedQuantity ?? '0',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      em.persist(newSalesLine)

      lineIdMap.set(origLine.quoteLineId, newSalesLine.id)

      const newLineConfig = em.create(CpqQuoteLineConfiguration, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        quoteLineId: newSalesLine.id,
        quoteConfigurationId: newCpqConfig.id,
        offeringId: origLine.offeringId,
        productId: origLine.productId,
        specId: origLine.specId,
        action: origLine.action,
        parentLineId: null, // Will be resolved after all lines are created
        startDate: origLine.startDate,
        termMonths: origLine.termMonths,
        endDate: origLine.endDate,
        // A clone is a new quote: quote-only ARC pricing markers don't apply.
        configuration: { ...stripQuoteOnlyArcMarkers(origLine.configuration) },
        quantity: origLine.quantity,
        charges: origLine.charges ? [...origLine.charges] : null,
        nrcTotal: origLine.nrcTotal,
        mrcTotal: origLine.mrcTotal,
        usageEstimates: origLine.usageEstimates,
        usageTotalEstimated: origLine.usageTotalEstimated,
        validationErrors: origLine.validationErrors,
        isConfigured: origLine.isConfigured,
      })
      em.persist(newLineConfig)
    }

    // Resolve parent line references
    const newLines = await em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: newCpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    for (const origLine of originalLines) {
      if (origLine.parentLineId) {
        const newParentLineId = lineIdMap.get(origLine.parentLineId)
        const newLine = newLines.find((l) => l.quoteLineId === lineIdMap.get(origLine.quoteLineId))
        if (newLine && newParentLineId) {
          newLine.parentLineId = newParentLineId
        }
      }
    }

    await em.flush()

    // Recalculate the new quote at current rates
    await cloneQuoteAdjustments(em, original.id, newCpqConfig, lineIdMap, scope)
    await em.flush()

    return this.recalculateInternal(em, newCpqConfig, newSalesQuote, scope, true)
  }

  // ─── Transition Status ─────────────────────────────────────────

  async transitionStatus(quoteId: string, targetStatus: string, scope: TenantScope, actorUserId: string | null = null): Promise<QuoteResult> {
    return this.writeQuote(quoteId, scope, (em, quote) => this.transitionStatusInTransaction(quoteId, targetStatus, scope, em, quote),
      undefined, undefined, { pricingCause: 'recalculate', statusCause: 'manual', actorUserId })
  }

  private async transitionStatusInTransaction(quoteId: string, targetStatus: string, scope: TenantScope, em: EntityManager, cpqConfig: CpqQuoteConfiguration): Promise<QuoteResult> {

    const salesQuote = await this.loadSalesQuote(em, cpqConfig.quoteId, scope)

    const currentStatus = cpqConfig.cpqStatus as CpqStatus
    const allowed = ALLOWED_TRANSITIONS[currentStatus] ?? []

    if (!allowed.includes(targetStatus as CpqStatus)) {
      throw new QuotingError(409, `Cannot transition from '${currentStatus}' to '${targetStatus}'`)
    }

    // XD-250 ARC: at submit-for-approval (and the no-approval shortcuts that
    // bypass it), validate ARC invariants. Spec § Services /
    // validateArcQuote: "Called automatically on the submit-for-approval
    // transition." `quoteType ?? 'new'` defends against pre-existing rows
    // (and against test stubs) that may not carry the column — we only run
    // the ARC validator when the quote is explicitly an ARC type.
    const isSubmitForApproval =
      targetStatus === 'in_approval' ||
      targetStatus === 'pre_approved' ||
      targetStatus === 'with_customer'
    const quoteType = cpqConfig.quoteType ?? 'new'
    if (isSubmitForApproval && quoteType !== 'new') {
      const validation = await this.validateArcQuote(quoteId, scope, em)
      if (!validation.ok) {
        throw new QuotingError(
          422,
          `ARC quote validation failed: ${validation.errors.join('; ')}`,
        )
      }
    }

    // xd-186 G-PT-7: a quote with a charge that could not be priced (V-LINE-2)
    // must not reach the customer or be accepted at 0. Once accepted it can
    // no longer be recalculated, and conversion refuses it: a dead end.
    if (targetStatus === 'with_customer' || targetStatus === 'accepted') {
      const lines = await this.loadLineConfigs(em, cpqConfig.id, scope)
      const unpriced = findUnpricedCharges(lines.map((line) => ({ lineId: line.quoteLineId, charges: line.charges })))
      if (unpriced.length > 0) {
        throw new QuotingError(422, PRICING_UNAVAILABLE_ERROR, undefined, pricingUnavailableDetails('transition', unpriced))
      }
    }

    // The previous service-level guard required `with_customer` to come
    // from `approved` / `pre_approved` / `ready`. That conflicted with the
    // product decision to let operators jump between any pair of statuses,
    // so it was removed. ARC validation above remains as the real guard
    // against semantic inconsistency on the submit-for-approval path.

    cpqConfig.cpqStatus = targetStatus
    await em.flush()

    const lines = await this.loadLineConfigs(em, cpqConfig.id, scope)
    return this.buildQuoteResult(em, cpqConfig, salesQuote, lines)
  }

  private async writeQuote(
    quoteId: string,
    scope: TenantScope,
    execute: (em: EntityManager, quote: CpqQuoteConfiguration) => Promise<QuoteResult>,
    expectedRevision?: number,
    validate?: (quote: CpqQuoteConfiguration) => void,
    events: QuoteWriteEvents = { pricingCause: 'recalculate' },
  ): Promise<QuoteResult> {
    return withQuotePricingWrite(this.em, quoteId, scope, execute,
      (status, message) => new QuotingError(status, message), expectedRevision, validate, events)
  }

  /** Called by adjustment commands that already own the quote lock/revision. */
  async recalculateLockedQuote(
    em: EntityManager, quote: CpqQuoteConfiguration, scope: TenantScope,
    save = true, adjustments?: PriceAdjustment[],
  ): Promise<QuoteResult> {
    const salesQuote = await this.loadSalesQuote(em, quote.quoteId, scope)
    const config = save ? quote : { ...quote } as CpqQuoteConfiguration
    return this.recalculateInternal(em, config, salesQuote, scope, save, adjustments)
  }

  // ─── Internal: Recalculate ─────────────────────────────────────

  private async recalculateInternal(
    em: EntityManager,
    cpqConfig: CpqQuoteConfiguration,
    salesQuote: SalesQuote,
    scope: TenantScope,
    save: boolean,
    draftAdjustments?: PriceAdjustment[],
  ): Promise<QuoteResult> {
    const lineConfigs = await em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })

    let allValid = true
    const allErrors: ValidationError[] = []
    const completenessInputs = new Map<string, LineCompletenessInput>()

    // Collect freshly computed data for each line (used for response regardless of save)
    const computedLines: Array<{
      lineConfig: CpqQuoteLineConfiguration
      charges: ResolvedCharge[]
      nrcTotal: number
      mrcTotal: number
      usageEstimates: Array<{ chargeCode: string; estimatedQuantity: number; estimatedTotal: number }> | null
      usageTotalEstimated: number | null
      validationErrors: ValidationError[]
      isConfigured: boolean
    }> = []

    for (const lineConfig of lineConfigs) {
      let offering: CpqProductOffering | null = null
      if (lineConfig.offeringId) {
        offering = await em.findOne(CpqProductOffering, {
          id: lineConfig.offeringId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
      }

      const mergedConfig = buildPricingConfiguration({
        quoteType: cpqConfig.quoteType,
        quoteContext: cpqConfig.quoteContext,
        designTimeValues: offering?.designTimeValues,
        configuration: lineConfig.configuration,
      })

      if (lineConfig.termMonths) {
        mergedConfig.term_months = lineConfig.termMonths
      }

      let validationErrors: ValidationError[] = []
      if (lineConfig.offeringId && !isArcCancelledLine(lineConfig, cpqConfig.quoteType)) {
        const validation = await this.validationService.validateOfferingConfiguration({
          offeringId: lineConfig.offeringId,
          configuration: lineConfig.configuration,
          scope,
        })
        validationErrors = validation.errors
      }

      // ARC-mirrored lines (XD-250) carry no offering/product because the
      // source subscription item was created free-form (e.g. seeded with just
      // a name + mrcAmount). Pricing service has nothing to resolve from, so
      // skip the call and keep the synthesized / copied charges already on
      // lineConfig — otherwise quantity edits would wipe them and flip the
      // line to "incomplete".
      const cfgRecord = lineConfig.configuration as Record<string, unknown> | null
      // #126: a device mirrored from the subscription is never priced.
      const isAssetMirror = arcMirroredAssetId(cfgRecord, cpqConfig.quoteType) !== null
      const isArcMirrored = !!(cfgRecord?._arcMirroredFromItemId) || isAssetMirror
      // Frozen Amend mirror lines keep the subscription item's stored charges
      // (see arcPriceFreeze.ts) — re-pricing them would silently move the
      // contracted price of items the amendment does not touch.
      const isFrozen = isFrozenAmendMirrorLine(cfgRecord, cpqConfig.quoteType)
      let charges: ResolvedCharge[]
      if (isArcCancelledLine(lineConfig, cpqConfig.quoteType) || isAssetMirror) {
        // Item marked for removal: it leaves the subscription, so it adds
        // nothing to the quote (its current price is shown via `arcSource`).
        charges = []
      } else if ((lineConfig.offeringId || lineConfig.productId) && !isFrozen) {
        charges = await this.pricingService.resolveProductCharges({
          offeringId: lineConfig.offeringId ?? undefined,
          productId: lineConfig.productId ?? undefined,
          configuration: mergedConfig,
          currencyCode: cpqConfig.currencyCode,
          // D10: rules this line was already priced with survive the end of their campaign.
          retainRuleCodes: storedRuleCodes(lineConfig.charges),
          ...scope,
        })
        // D8: an existing (mirrored) line continues at the regular price; phases are for new / added lines.
        if (isArcMirrorLine(lineConfig.configuration, cpqConfig.quoteType)) charges = charges.map(withoutSchedule)
      } else {
        charges = (lineConfig.charges ?? []) as unknown as ResolvedCharge[]
      }

      const { nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated } = computeLineTotals(
        charges,
        lineConfig.quantity,
        lineConfig.usageEstimates?.map((e) => ({ chargeCode: e.chargeCode, estimatedQuantity: e.estimatedQuantity })),
      )

      completenessInputs.set(lineConfig.quoteLineId, {
        lineId: lineConfig.quoteLineId,
        attributeErrors: validationErrors,
        chargeCount: charges.length,
        unavailableCharges: charges
          .filter((charge) => !isPricedCharge(charge))
          .map(({ chargeCode, chargeName }) => ({ chargeCode, chargeName })),
        hasChargeDefinitions: true, // resolved below, in one batch, only where it matters
        isBundleOffering: offering?.offeringType === 'bundle',
        isArcMirrored,
        isArcCancelled: isArcCancelledLine(lineConfig, cpqConfig.quoteType),
      })
      computedLines.push({ lineConfig, charges, nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated, validationErrors, isConfigured: false })

    }

    // Bundle slot rules (V-QBUN-*, #124) need the whole quote, so they run
    // once here, before each line's completeness is decided.
    // A Cancel quote terminates the whole subscription: slot rules do not apply.
    if (cpqConfig.quoteType !== 'cancel' && [...completenessInputs.values()].some((input) => input.isBundleOffering)) {
      const slotErrors = await this.validationService.validateBundleSlots({
        lines: computedLines.map(({ lineConfig }) => {
          const input = completenessInputs.get(lineConfig.quoteLineId)!
          return {
            lineId: lineConfig.quoteLineId,
            offeringId: lineConfig.offeringId ?? null,
            specId: lineConfig.specId ?? null,
            parentLineId: lineConfig.parentLineId ?? null,
            action: lineConfig.action,
            isArcCancelled: input.isArcCancelled,
            isArcMirrored: input.isArcMirrored,
          }
        }),
        scope,
      })
      for (const error of slotErrors) {
        const input = error.lineId ? completenessInputs.get(error.lineId) : undefined
        if (input) (input.bundleSlotErrors ??= []).push(error)
      }
    }

    // One rule decides "configured" (lib/lineCompleteness.ts). Charge
    // definitions are only looked up for lines that are otherwise valid but
    // priced nothing — whether the offering is intentionally free (#125).
    const chargelessLines = computedLines.filter(({ lineConfig, charges, validationErrors }) => {
      const input = completenessInputs.get(lineConfig.quoteLineId)!
      return !!lineConfig.offeringId && charges.length === 0 && validationErrors.length === 0 && !input.bundleSlotErrors?.length &&
        !input.isArcCancelled && !input.isArcMirrored && !input.isBundleOffering
    })
    if (chargelessLines.length > 0) {
      const definitions = await this.loadChargeDefinitionKeys(em, chargelessLines.map(({ lineConfig }) => lineConfig), scope)
      for (const { lineConfig } of chargelessLines) {
        // Only offerings can be intentionally free (#125). A line without an
        // offering keeps its previous rule: no charges means incomplete.
        completenessInputs.get(lineConfig.quoteLineId)!.hasChargeDefinitions = lineConfig.offeringId
          ? definitions.has(lineConfig.offeringId)
          : true
      }
    }
    for (const computed of computedLines) {
      const completeness = evaluateLineCompleteness(completenessInputs.get(computed.lineConfig.quoteLineId)!)
      computed.isConfigured = completeness.isConfigured
      computed.validationErrors = completeness.errors
      if (!completeness.isConfigured) allValid = false
      allErrors.push(...completeness.errors)
    }
    const adjustments = draftAdjustments ?? await loadQuoteAdjustments(em, cpqConfig.id, scope)
    const adjusted = resolveManualAdjustments(computedLines.map(({ lineConfig, charges }) => ({
      lineId: lineConfig.quoteLineId, parentLineId: lineConfig.parentLineId ?? null, quantity: lineConfig.quantity,
      termMonths: lineConfig.termMonths ?? null,
      enginePriced: !!(lineConfig.offeringId || lineConfig.productId),
      mirrored: isArcMirrorLine(lineConfig.configuration, cpqConfig.quoteType), charges,
    })), adjustments, cpqConfig.currencyCode)
    const adjustedById = new Map(adjusted.lines.map((line) => [line.lineId, line]))
    const computedIds = new Set(computedLines.map((line) => line.lineConfig.quoteLineId))
    for (const computed of computedLines) {
      const { lineConfig } = computed
      // No adjustments: preserve legacy/frozen snapshots byte-for-byte on disk.
      if (adjustments.length) computed.charges = adjustedById.get(lineConfig.quoteLineId)!.charges
      const adjustmentErrors = adjusted.errors.filter((error) => error.quoteLineId === lineConfig.quoteLineId)
      if (adjustmentErrors.length) {
        computed.isConfigured = false
        allValid = false
        const errors = adjustmentErrors.map((error) => ({ message: error.code, attribute: error.chargeCode, lineId: error.quoteLineId, adjustmentId: error.adjustmentId }))
        computed.validationErrors.push(...errors)
        allErrors.push(...errors)
      }
      Object.assign(computed, computeLineTotals(computed.charges, lineConfig.quantity,
        lineConfig.usageEstimates?.map((entry) => ({ chargeCode: entry.chargeCode, estimatedQuantity: entry.estimatedQuantity }))))
      const { charges, nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated, validationErrors, isConfigured } = computed
      if (save) {
        await withAtomicFlush(em, [
          () => {
            em.assign(lineConfig, {
              charges: charges as unknown as Array<Record<string, unknown>>,
              nrcTotal: String(nrcTotal),
              mrcTotal: String(mrcTotal),
              usageEstimates: usageEstimates ?? null,
              usageTotalEstimated: usageTotalEstimated != null ? String(usageTotalEstimated) : null,
              validationErrors: validationErrors.length > 0 ? validationErrors as unknown as Array<Record<string, unknown>> : null,
              isConfigured,
            })
          },
          async () => {
            const salesLine = await em.findOne(SalesQuoteLine, {
              id: lineConfig.quoteLineId,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
            })
            if (salesLine) {
              const pricedCharges = charges.filter(isPricedCharge)
              const perInstanceNrc = pricedCharges.filter((charge) => charge.chargeType === 'nrc').reduce((sum, charge) => sum + (charge.totalPrice ?? 0), 0)
              const perInstanceMrc = sumMonthlyRecurring(pricedCharges)
              const unitPriceNet = perInstanceNrc + perInstanceMrc
              em.assign(salesLine, {
                quantity: String(lineConfig.quantity),
                unitPriceNet: String(unitPriceNet),
                unitPriceGross: String(unitPriceNet),
                totalNetAmount: String(unitPriceNet * lineConfig.quantity),
                totalGrossAmount: String(unitPriceNet * lineConfig.quantity),
                updatedAt: new Date(),
              })
            }
          },
        ])
      }
    }
    // A missing line target must still invalidate the quote (normally removal
    // soft-deletes its adjustments in the same aggregate transaction).
    for (const error of adjusted.errors.filter((entry) => !computedIds.has(entry.quoteLineId))) {
      allValid = false
      allErrors.push({ message: error.code, attribute: error.chargeCode, lineId: error.quoteLineId, adjustmentId: error.adjustmentId })
    }

    const relationshipErrors = await this.validationService.validateRelationships({
      lines: lineConfigs.map((l) => ({
        lineId: l.quoteLineId,
        specId: l.specId ?? null,
        parentLineId: l.parentLineId ?? null,
      })),
      scope,
    })
    allErrors.push(...relationshipErrors)
    if (relationshipErrors.length > 0) allValid = false

    let cpqStatus: CpqStatus
    if (lineConfigs.length === 0) {
      cpqStatus = 'new'
    } else if (!allValid) {
      cpqStatus = 'incomplete'
    } else {
      cpqStatus = 'ready'
    }

    const autoManagedStatuses: CpqStatus[] = ['new', 'incomplete', 'ready']
    if (autoManagedStatuses.includes(cpqConfig.cpqStatus as CpqStatus)) {
      cpqConfig.cpqStatus = cpqStatus
    }

    // Build pricing summary from freshly computed data (not from stale entity fields)
    const pricingSummary = computePricingSummaryFromComputed(computedLines, cpqConfig.currencyCode)
    Object.assign(pricingSummary, computeWaterfallSummary(computedLines.map(({ lineConfig, charges }) => ({
      lineId: lineConfig.quoteLineId, quantity: lineConfig.quantity, termMonths: lineConfig.termMonths,
      includeInDeal: !isArcMirrorLine(lineConfig.configuration, cpqConfig.quoteType), charges,
    })), adjustments, cpqConfig.currencyCode))

    const validationResult = { valid: allValid, errors: allErrors }

    if (save) {
      cpqConfig.validationResult = validationResult
      cpqConfig.pricingSummary = pricingSummary as unknown as Record<string, unknown>

      const grandTotal = pricingSummary.nrcTotal + pricingSummary.mrcTotal
      em.assign(salesQuote, {
        subtotalNetAmount: String(grandTotal),
        subtotalGrossAmount: String(grandTotal),
        grandTotalNetAmount: String(grandTotal),
        grandTotalGrossAmount: String(grandTotal),
        lineItemCount: lineConfigs.length,
        updatedAt: new Date(),
      })

      await em.flush()
    }

    const result = await this.buildQuoteResultFromComputed(em, cpqConfig, salesQuote, computedLines, validationResult, pricingSummary)
    result.adjustmentErrors = adjusted.errors
    return result
  }

  // ─── Helpers ───────────────────────────────────────────────────

  /** Which of the given offerings define at least one active charge. */
  private async loadChargeDefinitionKeys(
    em: EntityManager,
    lines: CpqQuoteLineConfiguration[],
    scope: TenantScope,
  ): Promise<Set<string>> {
    const offeringIds = [...new Set(lines.map((l) => l.offeringId).filter((id): id is string => !!id))]
    if (offeringIds.length === 0) return new Set()
    const charges = await em.find(CpqProductCharge, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      isActive: true,
      deletedAt: null,
      offeringId: { $in: offeringIds },
    })
    return new Set(charges.map((c) => c.offeringId).filter((id): id is string => !!id))
  }

  private async loadCpqConfig(em: EntityManager, quoteId: string, scope: TenantScope): Promise<CpqQuoteConfiguration> {
    // Try finding by CpqQuoteConfiguration.id first, then by quoteId
    let config = await em.findOne(CpqQuoteConfiguration, {
      id: quoteId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!config) {
      config = await em.findOne(CpqQuoteConfiguration, {
        quoteId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
    }
    if (!config) throw new QuotingError(404, 'Quote not found')
    return config
  }

  private async loadSalesQuote(em: EntityManager, quoteId: string, scope: TenantScope): Promise<SalesQuote> {
    const quote = await em.findOne(SalesQuote, {
      id: quoteId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    if (!quote) throw new QuotingError(404, 'Sales quote not found')
    return quote
  }

  private async loadLineConfigs(em: EntityManager, cpqConfigId: string, scope: TenantScope): Promise<CpqQuoteLineConfiguration[]> {
    return em.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: cpqConfigId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
  }

  private async resolveOffering(
    em: EntityManager,
    item: QuoteItemInput,
    scope: TenantScope,
  ): Promise<{ offering: CpqProductOffering | null; spec: CpqProductSpecification | null }> {
    const dbScope = { organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null }

    if (item.offeringId) {
      const offering = await em.findOne(CpqProductOffering, { id: item.offeringId, ...dbScope })
      if (!offering) throw new QuotingError(404, 'Offering not found')
      const spec = await em.findOne(CpqProductSpecification, { id: offering.specId, ...dbScope })
      return { offering, spec }
    }

    if (item.productId) {
      const spec = await em.findOne(CpqProductSpecification, { productId: item.productId, ...dbScope })
      return { offering: null, spec }
    }

    throw new QuotingError(400, 'Either offeringId or productId is required')
  }

  private async buildQuoteResult(
    em: EntityManager,
    cpqConfig: CpqQuoteConfiguration,
    salesQuote: SalesQuote,
    lineConfigs: CpqQuoteLineConfiguration[],
    validationResult?: { valid: boolean; errors: ValidationError[] },
    pricingSummary?: PricingSummary,
  ): Promise<QuoteResult> {
    const lines: QuoteLineResult[] = []
    const arcSourceMap = await loadArcSourceMap(em, lineConfigs, cpqConfig)

    for (const lc of lineConfigs) {
      let offeringName: string | null = null
      let offeringType: string | null = null
      if (lc.offeringId) {
        const offering = await em.findOne(CpqProductOffering, {
          id: lc.offeringId,
          organizationId: cpqConfig.organizationId,
          tenantId: cpqConfig.tenantId,
        })
        if (offering) {
          offeringName = offering.name
          offeringType = offering.offeringType ?? 'simple'
        }
      }
      if (!offeringName) {
        const cfg = lc.configuration as Record<string, unknown> | null
        offeringName =
          (cfg?._arcMirroredName as string | undefined) ??
          (cfg?.offeringName as string | undefined) ??
          'Configured Item'
      }

      lines.push({
        lineId: lc.quoteLineId,
        offeringId: lc.offeringId ?? null,
        offeringName,
        offeringType,
        productId: lc.productId ?? null,
        action: lc.action,
        parentLineId: lc.parentLineId ?? null,
        quantity: lc.quantity,
        configuration: lc.configuration ?? {},
        startDate: dateColumnToIso(lc.startDate) ?? null,
        termMonths: lc.termMonths ?? null,
        endDate: dateColumnToIso(lc.endDate) ?? null,
        nrcTotal: Number(lc.nrcTotal),
        mrcTotal: Number(lc.mrcTotal),
        usageEstimates: lc.usageEstimates ?? null,
        usageTotalEstimated: lc.usageTotalEstimated != null ? Number(lc.usageTotalEstimated) : null,
        charges: ((lc.charges ?? []) as unknown as ResolvedCharge[]).map(withChargeWaterfall),
        isConfigured: lc.isConfigured,
        validationErrors: lc.validationErrors as unknown as ValidationError[] ?? null,
        arcSource: pickArcSource(lc, arcSourceMap),
        targetSubscriptionId: lc.targetSubscriptionId ?? null,
      })
    }

    const finalValidation = validationResult ?? (cpqConfig.validationResult as { valid: boolean; errors: ValidationError[] }) ?? { valid: true, errors: [] }
    const finalPricing = pricingSummary ?? computePricingSummary(lineConfigs, cpqConfig.currencyCode)
    if (!pricingSummary) {
      const adjustments = await loadQuoteAdjustments(em, cpqConfig.id, { organizationId: cpqConfig.organizationId, tenantId: cpqConfig.tenantId })
      Object.assign(finalPricing, computeWaterfallSummary(lines.map((line) => ({
        lineId: line.lineId, quantity: line.quantity, termMonths: line.termMonths,
        includeInDeal: !isArcMirrorLine(line.configuration, cpqConfig.quoteType), charges: line.charges,
      })), adjustments, cpqConfig.currencyCode))
    }

    const { customerName, customerKind, convertedOrderId } = await resolveQuoteSideData(em, cpqConfig)

    return {
      id: cpqConfig.id,
      quoteId: cpqConfig.quoteId,
      quoteNumber: salesQuote.quoteNumber ?? '',
      customerId: cpqConfig.customerId,
      customerName,
      customerKind,
      cpqStatus: cpqConfig.cpqStatus,
      version: cpqConfig.version,
      pricingRevision: cpqConfig.pricingRevision ?? 0,
      parentQuoteId: cpqConfig.parentQuoteId ?? null,
      currencyCode: cpqConfig.currencyCode,
      convertedOrderId,
      arcEffectiveDate: toDateColumn(cpqConfig.arcEffectiveDate),
      internal: cpqConfig.isInternal === true,
      validationResult: finalValidation,
      pricingSummary: finalPricing,
      lines,
    }
  }

  /**
   * Build quote result from freshly computed line data instead of (potentially stale) entity fields.
   * Used by recalculateInternal to ensure both save:true and save:false return current prices.
   */
  private async buildQuoteResultFromComputed(
    em: EntityManager,
    cpqConfig: CpqQuoteConfiguration,
    salesQuote: SalesQuote,
    computedLines: Array<{
      lineConfig: CpqQuoteLineConfiguration
      charges: ResolvedCharge[]
      nrcTotal: number
      mrcTotal: number
      usageEstimates: Array<{ chargeCode: string; estimatedQuantity: number; estimatedTotal: number }> | null
      usageTotalEstimated: number | null
      validationErrors: ValidationError[]
      isConfigured: boolean
    }>,
    validationResult: { valid: boolean; errors: ValidationError[] },
    pricingSummary: PricingSummary,
  ): Promise<QuoteResult> {
    const lines: QuoteLineResult[] = []
    const arcSourceMap = await loadArcSourceMap(
      em,
      computedLines.map((c) => c.lineConfig),
      cpqConfig,
    )

    for (const { lineConfig: lc, charges, nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated, validationErrors, isConfigured } of computedLines) {
      let offeringName: string | null = null
      let offeringType: string | null = null
      if (lc.offeringId) {
        const offering = await em.findOne(CpqProductOffering, {
          id: lc.offeringId,
          organizationId: cpqConfig.organizationId,
          tenantId: cpqConfig.tenantId,
        })
        if (offering) {
          offeringName = offering.name
          offeringType = offering.offeringType ?? 'simple'
        }
      }
      if (!offeringName) {
        const cfg = lc.configuration as Record<string, unknown> | null
        offeringName =
          (cfg?._arcMirroredName as string | undefined) ??
          (cfg?.offeringName as string | undefined) ??
          'Configured Item'
      }

      lines.push({
        lineId: lc.quoteLineId,
        offeringId: lc.offeringId ?? null,
        offeringName,
        offeringType,
        productId: lc.productId ?? null,
        action: lc.action,
        parentLineId: lc.parentLineId ?? null,
        quantity: lc.quantity,
        configuration: lc.configuration ?? {},
        startDate: dateColumnToIso(lc.startDate) ?? null,
        termMonths: lc.termMonths ?? null,
        endDate: dateColumnToIso(lc.endDate) ?? null,
        nrcTotal,
        mrcTotal,
        usageEstimates,
        usageTotalEstimated,
        charges: charges.map(withChargeWaterfall),
        isConfigured,
        validationErrors: validationErrors.length > 0 ? validationErrors : null,
        arcSource: pickArcSource(lc, arcSourceMap),
        targetSubscriptionId: lc.targetSubscriptionId ?? null,
      })
    }

    const { customerName, customerKind, convertedOrderId } = await resolveQuoteSideData(em, cpqConfig)

    return {
      id: cpqConfig.id,
      quoteId: cpqConfig.quoteId,
      quoteNumber: salesQuote.quoteNumber ?? '',
      customerId: cpqConfig.customerId,
      customerName,
      customerKind,
      cpqStatus: cpqConfig.cpqStatus,
      version: cpqConfig.version,
      pricingRevision: cpqConfig.pricingRevision ?? 0,
      parentQuoteId: cpqConfig.parentQuoteId ?? null,
      currencyCode: cpqConfig.currencyCode,
      convertedOrderId,
      arcEffectiveDate: toDateColumn(cpqConfig.arcEffectiveDate),
      internal: cpqConfig.isInternal === true,
      validationResult,
      pricingSummary,
      lines,
    }
  }
}

// ─── Pure helpers ──────────────────────────────────────────────────

/**
 * Load the bits of `QuoteResult` that don't live on `CpqQuoteConfiguration`
 * itself: the customer display name (for header / drawer labels) and any
 * existing converted order id (locks editing in the UI).
 */
async function resolveQuoteSideData(
  em: EntityManager,
  cpqConfig: CpqQuoteConfiguration,
): Promise<{ customerName: string | null; customerKind: 'person' | 'company' | null; convertedOrderId: string | null }> {
  const scope = {
    organizationId: cpqConfig.organizationId,
    tenantId: cpqConfig.tenantId,
  }

  const [customer, existingOrder] = await Promise.all([
    findOneWithDecryption(em, CustomerEntity, { id: cpqConfig.customerId, ...scope }, undefined, scope),
    em.findOne(
      CpqOrderConfiguration,
      { sourceQuoteId: cpqConfig.id, ...scope, deletedAt: null },
      { fields: ['id', 'orderId'] as never },
    ),
  ])

  return {
    customerName: customer?.displayName ?? null,
    customerKind: customer?.kind === 'person' || customer?.kind === 'company' ? customer.kind : null,
    convertedOrderId: existingOrder?.orderId ?? null,
  }
}

function buildCustomerSnapshot(customer: CustomerEntity): Record<string, unknown> {
  return {
    customer: {
      id: customer.id,
      kind: customer.kind,
      displayName: customer.displayName,
      primaryEmail: customer.primaryEmail ?? null,
      primaryPhone: customer.primaryPhone ?? null,
      personProfile: customer.personProfile
        ? {
            id: customer.personProfile.id,
            firstName: customer.personProfile.firstName ?? null,
            lastName: customer.personProfile.lastName ?? null,
            preferredName: customer.personProfile.preferredName ?? null,
          }
        : null,
      companyProfile: customer.companyProfile
        ? {
            id: customer.companyProfile.id,
            legalName: customer.companyProfile.legalName ?? null,
            brandName: customer.companyProfile.brandName ?? null,
            domain: customer.companyProfile.domain ?? null,
            websiteUrl: customer.companyProfile.websiteUrl ?? null,
          }
        : null,
    },
    contact: null,
  }
}

function computeLineTotals(
  charges: ResolvedCharge[],
  quantity: number,
  usageEstimateInputs?: Array<{ chargeCode: string; estimatedQuantity: number }>,
) {
  // An unpriceable charge (V-LINE-2) is not a valid 0: it adds nothing.
  charges = charges.filter(isPricedCharge)
  const nrcPerInstance = charges.filter((c) => c.chargeType === 'nrc').reduce((s, c) => s + (c.totalPrice ?? 0), 0)
  const mrcPerInstance = sumMonthlyRecurring(charges)

  const nrcTotal = nrcPerInstance * quantity
  const mrcTotal = mrcPerInstance * quantity

  let usageEstimates: Array<{ chargeCode: string; estimatedQuantity: number; estimatedTotal: number }> | null = null
  let usageTotalEstimated: number | null = null

  if (usageEstimateInputs && usageEstimateInputs.length > 0) {
    const usageCharges = charges.filter((c) => c.chargeType === 'usage')
    usageEstimates = usageEstimateInputs.map((est) => {
      const charge = usageCharges.find((c) => c.chargeCode === est.chargeCode)
      const estimatedTotal = (charge?.unitPrice ?? 0) * est.estimatedQuantity
      return {
        chargeCode: est.chargeCode,
        estimatedQuantity: est.estimatedQuantity,
        estimatedTotal,
      }
    })
    usageTotalEstimated = usageEstimates.reduce((s, e) => s + e.estimatedTotal, 0) * quantity
  }

  return { nrcTotal, mrcTotal, usageEstimates, usageTotalEstimated }
}

function computeEndDate(startDate?: string | null, termMonths?: number, endDate?: string | null): string | null {
  if (endDate) return endDate
  if (startDate && termMonths) {
    const start = new Date(startDate)
    start.setMonth(start.getMonth() + termMonths)
    return start.toISOString().split('T')[0]
  }
  return null
}

function aggregateAdjustmentTotals(allCharges: ResolvedCharge[]): { discountTotal: number; surchargeTotal: number } {
  let discountTotal = 0
  let surchargeTotal = 0
  for (const charge of allCharges) {
    if (!charge.adjustments) continue
    for (const adj of charge.adjustments) {
      if (adj.origin === 'manual') continue
      if (adj.delta < 0) {
        discountTotal += Math.abs(adj.delta) * (charge.quantity ?? 1)
      } else if (adj.delta > 0) {
        surchargeTotal += adj.delta * (charge.quantity ?? 1)
      }
    }
  }
  return { discountTotal, surchargeTotal }
}

function computePricingSummary(lineConfigs: CpqQuoteLineConfiguration[], currencyCode: string): PricingSummary {
  let nrcTotal = 0
  let mrcTotal = 0
  let usageTotalEstimated: number | null = null
  const usageCharges: PricingSummary['usageCharges'] = []
  const allCharges: ResolvedCharge[] = []

  for (const lc of lineConfigs) {
    nrcTotal += Number(lc.nrcTotal)
    mrcTotal += Number(lc.mrcTotal)
    if (lc.usageTotalEstimated != null) {
      usageTotalEstimated = (usageTotalEstimated ?? 0) + Number(lc.usageTotalEstimated)
    }

    const charges = (lc.charges ?? []) as unknown as ResolvedCharge[]
    allCharges.push(...charges)
    for (const charge of charges) {
      if (charge.chargeType === 'usage' && isPricedCharge(charge)) {
        usageCharges.push({
          chargeCode: charge.chargeCode,
          chargeName: charge.chargeName,
          unitPrice: charge.unitPrice,
          note: charge.note ?? null,
        })
      }
    }
  }

  const { discountTotal, surchargeTotal } = aggregateAdjustmentTotals(allCharges)

  return {
    nrcTotal,
    mrcTotal,
    usageCharges,
    usageTotalEstimated,
    discountTotal,
    surchargeTotal,
    currencyCode,
  }
}

function computePricingSummaryFromComputed(
  computedLines: Array<{
    lineConfig: CpqQuoteLineConfiguration
    charges: ResolvedCharge[]
    nrcTotal: number
    mrcTotal: number
    usageEstimates: Array<{ chargeCode: string; estimatedQuantity: number; estimatedTotal: number }> | null
    usageTotalEstimated: number | null
  }>,
  currencyCode: string,
): PricingSummary {
  let nrcTotal = 0
  let mrcTotal = 0
  let usageTotalEstimated: number | null = null
  const usageCharges: PricingSummary['usageCharges'] = []
  const allCharges: ResolvedCharge[] = []

  for (const { charges, nrcTotal: lineNrc, mrcTotal: lineMrc, usageTotalEstimated: lineUsageEst } of computedLines) {
    nrcTotal += lineNrc
    mrcTotal += lineMrc
    if (lineUsageEst != null) {
      usageTotalEstimated = (usageTotalEstimated ?? 0) + lineUsageEst
    }

    allCharges.push(...charges)
    for (const charge of charges) {
      if (charge.chargeType === 'usage' && isPricedCharge(charge)) {
        usageCharges.push({
          chargeCode: charge.chargeCode,
          chargeName: charge.chargeName,
          unitPrice: charge.unitPrice,
          note: charge.note ?? null,
        })
      }
    }
  }

  const { discountTotal, surchargeTotal } = aggregateAdjustmentTotals(allCharges)

  return {
    nrcTotal,
    mrcTotal,
    usageCharges,
    usageTotalEstimated,
    discountTotal,
    surchargeTotal,
    currencyCode,
  }
}

const LINE_EVENTS: QuoteWriteEvents = { pricingCause: 'line' }

function emptyPricingSummary(currencyCode: string): Record<string, unknown> {
  return {
    // A new quote starts with a real baseline hash, so its first priced line is
    // a pricing change; only pre-feature quotes have no stored hash.
    snapshotHash: computeWaterfallSummary([], [], currencyCode).snapshotHash,
    nrcTotal: 0,
    mrcTotal: 0,
    usageCharges: [],
    usageTotalEstimated: null,
    discountTotal: 0,
    surchargeTotal: 0,
    currencyCode,
  }
}

// ─── Error class ──────────────────────────────────────────────────

// Cross-realm brand. Next bundles this package once per server layer (page
// SSR vs route handler), and the DI container is shared through globalThis,
// so a route handler can catch a QuotingError built from the *other* copy of
// this class — `instanceof` is then false and a typed 404/409 turns into a
// 500. `Symbol.for` resolves to the same symbol in every copy. Same approach
// as `isCrudHttpError` in @open-mercato/shared. Use `isQuotingError`.
const QUOTING_ERROR_BRAND = Symbol.for('@dainamite/cpq/QuotingError')

export class QuotingError extends Error {
  readonly [QUOTING_ERROR_BRAND] = true

  constructor(
    public status: number,
    message: string,
    public cpqStatus?: string,
    /**
     * Structured payload merged into the route's JSON response body.
     * Used to surface actionable context to the UI — e.g. the
     * `existingQuoteId` of the conflicting ARC quote on a 409 from
     * `ensureNoConcurrentArcQuote`, so the operator can be offered a
     * "Open the existing quote" confirm instead of just a dead alert.
     */
    public details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'QuotingError'
  }
}

export function isQuotingError(err: unknown): err is QuotingError {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[QUOTING_ERROR_BRAND] === true
}

// ─── ARC orchestration (XD-250) ────────────────────────────────────
//
// All ARC user-journey logic lives on the CPQ Quote module:
//   • createQuoteFromSubscription — entry point from "Amend / Renew / Cancel"
//   • setQuoteType                — one-way new → arc transition
//   • attach/detach/updateTargetSubscription — manage attached targets
//   • setCancelMeta / setMergeMeta — stamp ARC-specific meta on the quote
//   • validateArcQuote             — invariants enforced before approval
//   • listTargetSubscriptions      — readonly fetch for UI
//
// The actual subscription mutations happen in cpqInventoryService.apply* at
// order activation. This service only owns the quote-level state.

export interface ArcRenewTermInput {
  newTermStart: string | Date
  newTermEnd: string | Date
  newTermMonths?: number | null
}

export interface AttachTargetInput {
  subscriptionId: string
  quoteType: Exclude<CpqQuoteType, 'new'>
  mergeAction?: MergeAction
  newTermStart?: string | Date | null
  newTermEnd?: string | Date | null
  newTermMonths?: number | null
}

export interface UpdateTargetInput {
  mergeAction?: MergeAction
  newTermStart?: string | Date | null
  newTermEnd?: string | Date | null
  newTermMonths?: number | null
}

export interface CancelMetaInput {
  reasonCode: ArcReasonCode
  reasonText?: string | null
  etfAmount?: string | number | null
  etfCurrency?: string | null
}

/** Amend meta (spec 2026-12-10 dated fulfillment operations, UC-C5): null clears the date. */
export interface AmendMetaInput {
  effectiveDate: string | null
}

export interface MergeMetaInput {
  newTermStart: string | Date
  newTermEnd: string | Date
  newTermMonths?: number | null
  newSubCode?: string | null
  newSubName?: string | null
}

export interface TargetSubscriptionView {
  id: string
  subscriptionId: string
  quoteType: string
  mergeAction: string | null
  newTermStart: string | null
  newTermEnd: string | null
  newTermMonths: number | null
  subscription: {
    code: string
    name: string
    status: string
    customerId: string
    currencyCode: string
    billingCycle: string
    currentTermStart: string | null
    currentTermEnd: string | null
    termMonths: number | null
    mrcAmount: number
  } | null
}

export interface ArcQuoteValidationResult {
  ok: boolean
  errors: string[]
}

const EDITABLE_QUOTE_STATUSES: ReadonlySet<string> = new Set([
  'new',
  'incomplete',
  'ready',
])

/** Tenant + organization of a write, for `invalidateSalesListCache`. */
function scopeRef(scope: TenantScope): { tenantId: string; organizationId: string } {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

function ensureEditable(cpqConfig: CpqQuoteConfiguration): void {
  if (!EDITABLE_QUOTE_STATUSES.has(cpqConfig.cpqStatus)) {
    throw new QuotingError(
      409,
      `Cannot modify ARC attachments — quote is in '${cpqConfig.cpqStatus}' status`,
    )
  }
}

function toDateOrNull(value: string | Date | null | undefined): Date | null {
  if (value == null) return null
  return value instanceof Date ? value : new Date(value)
}

/**
 * Render a Date / string-date value as ISO-8601. MikroORM hydrates
 * `@Property({ type: 'date' })` columns as strings (YYYY-MM-DD) on Postgres
 * — calling `.toISOString()` on them throws. This helper accepts either form.
 */
function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  // String already in ISO-ish form (YYYY-MM-DD or full ISO) — pass through.
  return String(value)
}

// ─── Module helpers extending DefaultCpqQuotingService ─────────────

declare module './cpqQuotingService' {
  interface DefaultCpqQuotingService {
    setQuoteType(quoteId: string, type: CpqQuoteType, scope: TenantScope): Promise<QuoteResult>
    createQuoteFromSubscription(input: {
      subscriptionId: string
      type: Exclude<CpqQuoteType, 'new'>
      renewTerm?: ArcRenewTermInput
      /** Amend only (UC-C5): the day the amendment takes effect, `YYYY-MM-DD`. */
      effectiveDate?: string | null
    }, scope: TenantScope): Promise<{ quoteId: string; cpqConfigId: string }>
    listTargetSubscriptions(quoteId: string, scope: TenantScope): Promise<TargetSubscriptionView[]>
    attachTargetSubscription(
      quoteId: string,
      input: AttachTargetInput,
      scope: TenantScope,
    ): Promise<TargetSubscriptionView>
    detachTargetSubscription(
      quoteId: string,
      targetId: string,
      scope: TenantScope,
    ): Promise<{ ok: true }>
    updateTargetSubscription(
      quoteId: string,
      targetId: string,
      patch: UpdateTargetInput,
      scope: TenantScope,
    ): Promise<TargetSubscriptionView>
    setCancelMeta(quoteId: string, meta: CancelMetaInput, scope: TenantScope): Promise<QuoteResult>
    setMergeMeta(quoteId: string, meta: MergeMetaInput, scope: TenantScope): Promise<QuoteResult>
    setAmendMeta(quoteId: string, meta: AmendMetaInput, scope: TenantScope): Promise<QuoteResult>
    validateArcQuote(quoteId: string, scope: TenantScope, transactionEm?: EntityManager): Promise<ArcQuoteValidationResult>
  }
}

DefaultCpqQuotingService.prototype.setQuoteType = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  type: CpqQuoteType,
  scope: TenantScope,
): Promise<QuoteResult> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  ensureEditable(cpqConfig)

  if (cpqConfig.quoteType === type) {
    // No-op — caller can repeat the PATCH freely.
  } else if (cpqConfig.quoteType !== 'new') {
    throw new QuotingError(409, `Quote type is immutable (current: '${cpqConfig.quoteType}')`)
  } else if (type === 'new') {
    throw new QuotingError(400, `Cannot transition quote type back to 'new'`)
  } else {
    cpqConfig.quoteType = type
    await em.flush()
  }

  const salesQuote = await loadSalesQuoteStrict(em, cpqConfig.quoteId, scope)
  const lines = await loadLines(em, cpqConfig.id, scope)
  return (this as unknown as InternalQuoting).buildQuoteResult(em, cpqConfig, salesQuote, lines)
}

DefaultCpqQuotingService.prototype.createQuoteFromSubscription = async function (
  this: DefaultCpqQuotingService,
  input: {
    subscriptionId: string
    type: Exclude<CpqQuoteType, 'new'>
    renewTerm?: ArcRenewTermInput
    effectiveDate?: string | null
  },
  scope: TenantScope,
): Promise<{ quoteId: string; cpqConfigId: string }> {
  const em = (this as unknown as { em: EntityManager }).em

  // 1. Load source subscription + active items.
  const sub = await em.findOne(CpqInventorySubscription, {
    id: input.subscriptionId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (!sub) throw new QuotingError(404, 'Subscription not found')
  if (sub.status !== 'active' && sub.status !== 'suspended') {
    throw new QuotingError(
      409,
      `Subscription must be active or suspended (current: '${sub.status}')`,
    )
  }

  await ensureNoConcurrentArcQuote(em, sub.id, scope)

  // UC-C5, CD3: an amend effective date is checked now (today) and again at
  // activation, when the processing date is known.
  const effectiveDate = input.effectiveDate ?? null
  if (effectiveDate) {
    if (input.type !== 'amend') throw new QuotingError(400, 'effectiveDate is only allowed for type amend')
    await assertAmendEffectiveDateAllowed(em, scope, { effectiveDate, subscriptions: [sub] })
  }

  const items = await em.find(CpqInventorySubscriptionItem, {
    subscriptionId: sub.id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
    status: { $nin: ['terminated', 'expired', 'superseded'] },
  })

  // 2. Create SalesQuote + CpqQuoteConfiguration with quoteType=type.
  const numberGenerator = (this as unknown as InternalQuoting).numberGenerator
  const { number: quoteNumber } = await numberGenerator.generate({
    kind: 'quote',
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })

  const salesQuoteId = crypto.randomUUID()
  const salesQuote = em.create(SalesQuote, {
    id: salesQuoteId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    quoteNumber,
    customerEntityId: sub.customerId,
    currencyCode: sub.currencyCode,
    subtotalNetAmount: '0',
    subtotalGrossAmount: '0',
    discountTotalAmount: '0',
    taxTotalAmount: '0',
    grandTotalNetAmount: '0',
    grandTotalGrossAmount: '0',
    lineItemCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as never)
  em.persist(salesQuote)

  // Pre-generate id so child rows (target subscription + quote lines) can
  // reference it before flush. The DB-side `defaultRaw: 'gen_random_uuid()'`
  // only fires at INSERT, not at em.create() — so the id would be undefined
  // when CpqQuoteLineConfiguration tries to set quoteConfigurationId.
  const cpqConfigId = crypto.randomUUID()
  const cpqConfig = em.create(CpqQuoteConfiguration, {
    id: cpqConfigId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    quoteId: salesQuoteId,
    customerId: sub.customerId,
    cpqStatus: 'new',
    version: 1,
    currencyCode: sub.currencyCode,
    quoteType: input.type,
    quoteContext: { arcSourceSubscriptionId: sub.id },
    validationResult: { valid: true, errors: [] },
    pricingSummary: emptyArcPricingSummary(sub.currencyCode),
    arcEffectiveDate: effectiveDate,
  })
  em.persist(cpqConfig)

  // 3. Attach the source subscription as the (sole) target. For renew, fall
  //    back to "renew for same length starting at current term end" so the
  //    operator can hit Convert→Activate without opening the drawer at all
  //    when the default behaviour is fine. Operator override is still
  //    available via the drawer's config-renew step.
  const renewDefaults = input.type === 'renew' ? buildRenewDefaults(sub, input.renewTerm) : null
  const target = em.create(CpqQuoteTargetSubscription, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    quoteId: cpqConfig.id,
    subscriptionId: sub.id,
    quoteType: input.type,
    mergeAction: input.type === 'renew' ? 'standalone' : null,
    newTermStart: toDateColumn(renewDefaults?.start),
    newTermEnd: toDateColumn(renewDefaults?.end),
    newTermMonths: renewDefaults?.months ?? null,
  })
  em.persist(target)

  // 4. Pre-fill quote lines from the subscription's active items via the
  //    shared mirror helper (also used when attaching extra targets).
  await mirrorTargetSubscriptionItems(em, cpqConfig, sub, salesQuote, input.type, scope)

  await em.flush()
  await invalidateSalesListCache(SALES_CACHE_RESOURCES.quote, [{ id: salesQuoteId, ...scopeRef(scope) }], 'quote_from_subscription')
  return { quoteId: salesQuoteId, cpqConfigId: cpqConfig.id }
}

DefaultCpqQuotingService.prototype.listTargetSubscriptions = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  scope: TenantScope,
): Promise<TargetSubscriptionView[]> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  const targets = await em.find(CpqQuoteTargetSubscription, {
    quoteId: cpqConfig.id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })

  if (targets.length === 0) return []

  const subs = await em.find(CpqInventorySubscription, {
    id: { $in: targets.map((t) => t.subscriptionId) },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  const subMap = new Map(subs.map((s) => [s.id, s]))

  return targets.map((t) => {
    const s = subMap.get(t.subscriptionId)
    return {
      id: t.id,
      subscriptionId: t.subscriptionId,
      quoteType: t.quoteType,
      mergeAction: t.mergeAction ?? null,
      newTermStart: toIsoOrNull(t.newTermStart),
      newTermEnd: toIsoOrNull(t.newTermEnd),
      newTermMonths: t.newTermMonths ?? null,
      subscription: s
        ? {
            code: s.code,
            name: s.name,
            status: s.status,
            customerId: s.customerId,
            currencyCode: s.currencyCode,
            billingCycle: s.billingCycle,
            currentTermStart: toIsoOrNull(s.currentTermStart),
            currentTermEnd: toIsoOrNull(s.currentTermEnd),
            termMonths: s.termMonths ?? null,
            mrcAmount: Number(s.mrcAmount),
          }
        : null,
    }
  })
}

DefaultCpqQuotingService.prototype.attachTargetSubscription = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  input: AttachTargetInput,
  scope: TenantScope,
): Promise<TargetSubscriptionView> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  ensureEditable(cpqConfig)

  if (cpqConfig.quoteType === 'new') {
    throw new QuotingError(409, `Cannot attach a target subscription — quote_type is 'new'`)
  }
  if (cpqConfig.quoteType !== input.quoteType) {
    throw new QuotingError(
      400,
      `Quote type mismatch: quote is '${cpqConfig.quoteType}', payload says '${input.quoteType}'`,
    )
  }

  // Idempotency on (quote, subscription).
  const existing = await em.findOne(CpqQuoteTargetSubscription, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
    quoteId: cpqConfig.id,
    subscriptionId: input.subscriptionId,
  })
  if (existing) {
    return mapTargetView(em, existing, scope)
  }

  // Subscription must exist and be in {active, suspended}.
  const sub = await em.findOne(CpqInventorySubscription, {
    id: input.subscriptionId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (!sub) throw new QuotingError(404, 'Subscription not found')
  if (sub.status !== 'active' && sub.status !== 'suspended') {
    throw new QuotingError(
      409,
      `Subscription must be active or suspended (current: '${sub.status}')`,
    )
  }

  // Customer / currency / billingCycle must match the quote and any existing targets.
  if (sub.customerId !== cpqConfig.customerId) {
    throw new QuotingError(400, 'Subscription customer must match quote customer')
  }
  if (sub.currencyCode !== cpqConfig.currencyCode) {
    throw new QuotingError(400, 'Subscription currency must match quote currency')
  }

  const otherTargets = await em.find(CpqQuoteTargetSubscription, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
    quoteId: cpqConfig.id,
  })
  if (input.quoteType === 'renew' && otherTargets.length > 0) {
    // Merge mode: every target (existing + this) must share billingCycle.
    const otherSubs = await em.find(CpqInventorySubscription, {
      id: { $in: otherTargets.map((t) => t.subscriptionId) },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    for (const o of otherSubs) {
      if (o.billingCycle !== sub.billingCycle) {
        throw new QuotingError(
          400,
          'Merge targets must share the same billing cycle',
        )
      }
    }
  }

  await ensureNoConcurrentArcQuote(em, input.subscriptionId, scope, cpqConfig.id)

  const target = em.create(CpqQuoteTargetSubscription, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    quoteId: cpqConfig.id,
    subscriptionId: input.subscriptionId,
    quoteType: input.quoteType,
    mergeAction:
      input.quoteType === 'renew'
        ? input.mergeAction ?? (otherTargets.length === 0 ? 'standalone' : 'absorb')
        : null,
    newTermStart: toDateColumn(input.newTermStart),
    newTermEnd: toDateColumn(input.newTermEnd),
    newTermMonths: input.newTermMonths ?? null,
  })
  em.persist(target)
  await em.flush()

  // After attaching a 2nd renew target, retroactively flip the original
  // 'standalone' target to 'absorb' so the whole quote enters merge mode.
  let renewMergeJustEntered = false
  if (input.quoteType === 'renew') {
    const allTargets = await em.find(CpqQuoteTargetSubscription, {
      quoteId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (allTargets.length >= 2) {
      const wasStandalone = allTargets.some((t) => t.mergeAction === 'standalone')
      for (const t of allTargets) {
        t.mergeAction = 'absorb'
        t.newTermStart = null
        t.newTermEnd = null
        t.newTermMonths = null
      }
      await em.flush()
      renewMergeJustEntered = wasStandalone
    }
  }

  // XD-250 multi-target ARC: mirror the newly attached subscription's items
  // so the operator can see / edit / cancel them in the quote UI. Without
  // this the target row existed but the quote had no lines for it, so
  // activation produced an empty change-log entry on that sub. For renew
  // merge, mirrored lines carry `targetSubscriptionId: null` (the merged
  // sub doesn't exist yet at quote time) and any lines created earlier for
  // the original standalone target get re-tagged to null too.
  const salesQuote = await em.findOne(SalesQuote, {
    id: cpqConfig.quoteId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  if (salesQuote) {
    const isRenewMerge = input.quoteType === 'renew' && otherTargets.length > 0
    await mirrorTargetSubscriptionItems(
      em,
      cpqConfig,
      sub,
      salesQuote,
      input.quoteType,
      scope,
      { mergeMode: isRenewMerge },
    )

    if (renewMergeJustEntered) {
      const existingLines = await em.find(CpqQuoteLineConfiguration, {
        quoteConfigurationId: cpqConfig.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
      for (const lc of existingLines) {
        if (lc.targetSubscriptionId !== null) lc.targetSubscriptionId = null
      }
    }

    await em.flush()
    // The mirrored items are new core SalesQuote lines.
    await invalidateSalesListCache(SALES_CACHE_RESOURCES.quote, [{ id: salesQuote.id, ...scopeRef(scope) }], 'quote_attach_target')
  }

  return mapTargetView(em, target, scope)
}

DefaultCpqQuotingService.prototype.detachTargetSubscription = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  targetId: string,
  scope: TenantScope,
): Promise<{ ok: true }> {
  const em = (this as unknown as { em: EntityManager }).em
  // Detaching removes priced lines (rep-added lines may carry negotiated
  // prices), so it takes the same aggregate lock and revision bump as any
  // other pricing write and re-prices the remaining lines.
  await withQuotePricingWrite(em, quoteId, scope, async (tx, cpqConfig) => {
    const target = await tx.findOne(CpqQuoteTargetSubscription, {
      id: targetId,
      quoteId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    if (!target) throw new QuotingError(404, 'Target subscription not found')

    // Drop quote lines that pointed at this target, with their bundle
    // children, sales lines and price adjustments.
    const lines = await tx.find(CpqQuoteLineConfiguration, {
      quoteConfigurationId: cpqConfig.id,
      targetSubscriptionId: target.subscriptionId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    for (const line of lines) {
      if (line.deletedAt) continue
      await removeQuoteLineTree(tx, cpqConfig.id, line, scope)
    }

    // Read the remaining renew targets before mutating, so no query runs
    // between a scalar change and its flush.
    const remaining = target.quoteType === 'renew'
      ? await tx.find(CpqQuoteTargetSubscription, {
        quoteId: cpqConfig.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        id: { $ne: target.id },
      })
      : []
    await withAtomicFlush(tx, [() => {
      target.deletedAt = new Date()
      // Auto-revert merge mode if only one renew target remains.
      if (remaining.length === 1) remaining[0].mergeAction = 'standalone'
    }])
    await this.recalculateLockedQuote(tx, cpqConfig, scope, true)
  }, (status, message) => new QuotingError(status, message), undefined, ensureEditable, { pricingCause: 'line' })
  return { ok: true }
}

DefaultCpqQuotingService.prototype.updateTargetSubscription = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  targetId: string,
  patch: UpdateTargetInput,
  scope: TenantScope,
): Promise<TargetSubscriptionView> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  ensureEditable(cpqConfig)

  const target = await em.findOne(CpqQuoteTargetSubscription, {
    id: targetId,
    quoteId: cpqConfig.id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (!target) throw new QuotingError(404, 'Target subscription not found')

  if (target.quoteType !== 'renew') {
    throw new QuotingError(
      409,
      `Cannot update target on a '${target.quoteType}' quote — only renew targets carry term/merge fields`,
    )
  }

  if (patch.mergeAction !== undefined) target.mergeAction = patch.mergeAction
  if (patch.newTermStart !== undefined) target.newTermStart = toDateColumn(patch.newTermStart)
  if (patch.newTermEnd !== undefined) target.newTermEnd = toDateColumn(patch.newTermEnd)
  if (patch.newTermMonths !== undefined) target.newTermMonths = patch.newTermMonths ?? null

  await em.flush()
  return mapTargetView(em, target, scope)
}

DefaultCpqQuotingService.prototype.setCancelMeta = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  meta: CancelMetaInput,
  scope: TenantScope,
): Promise<QuoteResult> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  ensureEditable(cpqConfig)
  if (cpqConfig.quoteType !== 'cancel') {
    throw new QuotingError(
      409,
      `Cancel meta can only be set on a cancel quote (current: '${cpqConfig.quoteType}')`,
    )
  }
  cpqConfig.arcReasonCode = meta.reasonCode
  cpqConfig.arcReasonText = meta.reasonText ?? null
  cpqConfig.arcEtfAmount = meta.etfAmount != null ? String(meta.etfAmount) : null
  cpqConfig.arcEtfCurrency = meta.etfCurrency ?? cpqConfig.currencyCode
  await em.flush()

  const salesQuote = await loadSalesQuoteStrict(em, cpqConfig.quoteId, scope)
  const lines = await loadLines(em, cpqConfig.id, scope)
  return (this as unknown as InternalQuoting).buildQuoteResult(em, cpqConfig, salesQuote, lines)
}

DefaultCpqQuotingService.prototype.setMergeMeta = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  meta: MergeMetaInput,
  scope: TenantScope,
): Promise<QuoteResult> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  ensureEditable(cpqConfig)
  if (cpqConfig.quoteType !== 'renew') {
    throw new QuotingError(
      409,
      `Merge meta can only be set on a renew quote (current: '${cpqConfig.quoteType}')`,
    )
  }
  cpqConfig.arcMergeNewTermStart = toDateColumn(meta.newTermStart)
  cpqConfig.arcMergeNewTermEnd = toDateColumn(meta.newTermEnd)
  cpqConfig.arcMergeNewTermMonths = meta.newTermMonths ?? null
  cpqConfig.arcMergeNewSubCode = meta.newSubCode ?? null
  cpqConfig.arcMergeNewSubName = meta.newSubName ?? null
  await em.flush()

  const salesQuote = await loadSalesQuoteStrict(em, cpqConfig.quoteId, scope)
  const lines = await loadLines(em, cpqConfig.id, scope)
  return (this as unknown as InternalQuoting).buildQuoteResult(em, cpqConfig, salesQuote, lines)
}

/**
 * UC-C5: set or clear the effective date of an amend quote. The date is
 * checked against today and the start of every attached target (CD2, CD3);
 * activation checks it again against the processing date.
 */
DefaultCpqQuotingService.prototype.setAmendMeta = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  meta: AmendMetaInput,
  scope: TenantScope,
): Promise<QuoteResult> {
  const em = (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  ensureEditable(cpqConfig)
  if (cpqConfig.quoteType !== 'amend') {
    throw new QuotingError(
      409,
      `Amend meta can only be set on an amend quote (current: '${cpqConfig.quoteType}')`,
    )
  }
  const effectiveDate = meta.effectiveDate ?? null
  if (effectiveDate) {
    const targets = await em.find(CpqQuoteTargetSubscription, {
      quoteId: cpqConfig.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
    const subscriptions = targets.length > 0
      ? await em.find(CpqInventorySubscription, {
          id: { $in: targets.map((target) => target.subscriptionId) },
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        })
      : []
    await assertAmendEffectiveDateAllowed(em, scope, { effectiveDate, subscriptions })
  }
  cpqConfig.arcEffectiveDate = effectiveDate
  await em.flush()

  const salesQuote = await loadSalesQuoteStrict(em, cpqConfig.quoteId, scope)
  const lines = await loadLines(em, cpqConfig.id, scope)
  return (this as unknown as InternalQuoting).buildQuoteResult(em, cpqConfig, salesQuote, lines)
}

DefaultCpqQuotingService.prototype.validateArcQuote = async function (
  this: DefaultCpqQuotingService,
  quoteId: string,
  scope: TenantScope,
  transactionEm?: EntityManager,
): Promise<ArcQuoteValidationResult> {
  const em = transactionEm ?? (this as unknown as { em: EntityManager }).em
  const cpqConfig = await loadCpqConfigStrict(em, quoteId, scope)
  const errors: string[] = []

  if (cpqConfig.quoteType === 'new') {
    return { ok: true, errors: [] }
  }
  if (!ARC_QUOTE_TYPES.includes(cpqConfig.quoteType as Exclude<CpqQuoteType, 'new'>)) {
    errors.push(`Unknown quote type '${cpqConfig.quoteType}'`)
    return { ok: false, errors }
  }

  const targets = await em.find(CpqQuoteTargetSubscription, {
    quoteId: cpqConfig.id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (targets.length === 0) {
    errors.push(`ARC quote requires at least one target subscription`)
    return { ok: false, errors }
  }

  // Fetch attached subscriptions and check status + same customer/currency/billingCycle.
  const subs = await em.find(CpqInventorySubscription, {
    id: { $in: targets.map((t) => t.subscriptionId) },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  const subMap = new Map(subs.map((s) => [s.id, s]))
  for (const t of targets) {
    const s = subMap.get(t.subscriptionId)
    if (!s) {
      errors.push(`Target subscription ${t.subscriptionId} not found`)
      continue
    }
    if (s.status !== 'active' && s.status !== 'suspended') {
      errors.push(
        `Target subscription ${s.code} must be active or suspended (current: '${s.status}')`,
      )
    }
    if (s.customerId !== cpqConfig.customerId) {
      errors.push(`Target subscription ${s.code} belongs to a different customer`)
    }
    if (s.currencyCode !== cpqConfig.currencyCode) {
      errors.push(`Target subscription ${s.code} has currency mismatch`)
    }
  }

  // Type-specific invariants.
  if (cpqConfig.quoteType === 'renew') {
    const standaloneCount = targets.filter((t) => t.mergeAction === 'standalone').length
    const absorbCount = targets.filter((t) => t.mergeAction === 'absorb').length

    if (targets.length === 1) {
      if (standaloneCount !== 1) {
        errors.push(`Single-target renew must have merge_action='standalone'`)
      }
      const t = targets[0]
      if (!t.newTermStart || !t.newTermEnd) {
        errors.push(`Standalone renew target must have newTermStart and newTermEnd`)
      } else if (t.newTermStart >= t.newTermEnd) {
        errors.push(`newTermStart must be earlier than newTermEnd`)
      }
    } else {
      if (absorbCount !== targets.length) {
        errors.push(`Multi-target renew (merge) requires every target merge_action='absorb'`)
      }
      if (
        !cpqConfig.arcMergeNewTermStart ||
        !cpqConfig.arcMergeNewTermEnd
      ) {
        errors.push(`Merge renew requires quote-level arc_merge_new_term_start and arc_merge_new_term_end`)
      } else if (cpqConfig.arcMergeNewTermStart >= cpqConfig.arcMergeNewTermEnd) {
        errors.push(`arc_merge_new_term_start must be earlier than arc_merge_new_term_end`)
      }
      // Same billing cycle across all sources.
      const cycles = new Set(
        targets
          .map((t) => subMap.get(t.subscriptionId)?.billingCycle)
          .filter(Boolean),
      )
      if (cycles.size > 1) {
        errors.push(`Merge targets must share the same billing cycle`)
      }
    }
  }

  if (cpqConfig.quoteType === 'cancel') {
    if (!cpqConfig.arcReasonCode) {
      errors.push(`Cancel quote requires arc_reason_code (call /cancel-meta first)`)
    }
  }

  // Quote line invariants.
  const lines = await loadLines(em, cpqConfig.id, scope)
  const targetSubIds = new Set(targets.map((t) => t.subscriptionId))
  const isMerge =
    cpqConfig.quoteType === 'renew' &&
    targets.length >= 2 &&
    targets.every((t) => t.mergeAction === 'absorb')

  for (const line of lines) {
    if (cpqConfig.quoteType === 'amend' || cpqConfig.quoteType === 'cancel') {
      if (!line.targetSubscriptionId) {
        errors.push(`Quote line ${line.quoteLineId} missing target_subscription_id`)
      } else if (!targetSubIds.has(line.targetSubscriptionId)) {
        errors.push(
          `Quote line ${line.quoteLineId} target_subscription_id does not match any attached target`,
        )
      }
    } else if (cpqConfig.quoteType === 'renew') {
      if (isMerge) {
        if (line.targetSubscriptionId) {
          errors.push(
            `Merge-renew line ${line.quoteLineId} must have null target_subscription_id`,
          )
        }
      } else {
        // standalone — single target.
        if (!line.targetSubscriptionId || !targetSubIds.has(line.targetSubscriptionId)) {
          errors.push(
            `Standalone renew line ${line.quoteLineId} must target the renewing subscription`,
          )
        }
      }
    }
    if (
      (line.action === 'cancel' || line.action === 'modify') &&
      cpqConfig.quoteType !== 'cancel' &&
      !line.sourceSubscriptionItemId &&
      // #126: a device line acts on its asset instead of a subscription item.
      !arcMirroredAssetId(line.configuration as Record<string, unknown> | null, cpqConfig.quoteType)
    ) {
      errors.push(
        `Quote line ${line.quoteLineId} action='${line.action}' requires source_subscription_item_id`,
      )
    }
  }

  // Concurrency: each attached sub must not be on another non-terminal ARC quote.
  for (const t of targets) {
    await ensureNoConcurrentArcQuoteForValidation(em, t.subscriptionId, scope, cpqConfig.id, errors)
  }

  return { ok: errors.length === 0, errors }
}

// ─── ARC private/module helpers (XD-250) ───────────────────────────

interface InternalQuoting {
  numberGenerator: SalesDocumentNumberGenerator
  buildQuoteResult: (
    em: EntityManager,
    cpqConfig: CpqQuoteConfiguration,
    salesQuote: SalesQuote,
    lineConfigs: CpqQuoteLineConfiguration[],
    validationResult?: { valid: boolean; errors: ValidationError[] },
  ) => Promise<QuoteResult>
}

async function loadCpqConfigStrict(
  em: EntityManager,
  quoteId: string,
  scope: TenantScope,
): Promise<CpqQuoteConfiguration> {
  let config = await em.findOne(CpqQuoteConfiguration, {
    id: quoteId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (!config) {
    config = await em.findOne(CpqQuoteConfiguration, {
      quoteId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    })
  }
  if (!config) throw new QuotingError(404, 'Quote not found')
  return config
}

async function loadSalesQuoteStrict(
  em: EntityManager,
  quoteId: string,
  scope: TenantScope,
): Promise<SalesQuote> {
  const quote = await em.findOne(SalesQuote, {
    id: quoteId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  if (!quote) throw new QuotingError(404, 'Sales quote not found')
  return quote
}

async function loadLines(
  em: EntityManager,
  cpqConfigId: string,
  scope: TenantScope,
): Promise<CpqQuoteLineConfiguration[]> {
  return em.find(CpqQuoteLineConfiguration, {
    quoteConfigurationId: cpqConfigId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
}

export async function ensureNoConcurrentArcQuote(
  em: EntityManager,
  subscriptionId: string,
  scope: TenantScope,
  excludeQuoteConfigId?: string,
): Promise<void> {
  const conflicting = await em.find(CpqQuoteTargetSubscription, {
    subscriptionId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (conflicting.length === 0) return
  const cfgIds = conflicting.map((c) => c.quoteId)
  const cfgs = await em.find(CpqQuoteConfiguration, {
    id: { $in: cfgIds },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  for (const cfg of cfgs) {
    if (excludeQuoteConfigId && cfg.id === excludeQuoteConfigId) continue
    if (!TERMINAL_STATUSES.includes(cfg.cpqStatus as CpqStatus)) {
      // Name the quote by its number, never its id (display rule).
      const existingQuote = await em.findOne(
        SalesQuote,
        { id: cfg.quoteId, organizationId: scope.organizationId, tenantId: scope.tenantId },
        { fields: ['id', 'quoteNumber'] },
      )
      const existingQuoteNumber = existingQuote?.quoteNumber ?? null
      throw new QuotingError(
        409,
        existingQuoteNumber
          ? `Subscription has another ARC quote in progress (${existingQuoteNumber})`
          : 'Subscription has another ARC quote in progress',
        undefined,
        // Surface the conflicting quote id so the UI can offer "Open the
        // existing quote" instead of just showing a dead-end alert. Use
        // `quoteId` (the SalesQuote UUID, what the URL bar shows after the
        // first Amend) — not `cfg.id` (the CpqQuoteConfiguration UUID) —
        // so the redirect URL matches the URL the operator would see on a
        // fresh first-time create, and so the test assertion can compare
        // the two with `toContain`.
        { existingQuoteId: cfg.quoteId, existingQuoteNumber, existingQuoteStatus: cfg.cpqStatus },
      )
    }
  }
}

async function ensureNoConcurrentArcQuoteForValidation(
  em: EntityManager,
  subscriptionId: string,
  scope: TenantScope,
  excludeQuoteConfigId: string,
  errors: string[],
): Promise<void> {
  try {
    await ensureNoConcurrentArcQuote(em, subscriptionId, scope, excludeQuoteConfigId)
  } catch (err) {
    if (err instanceof QuotingError) errors.push(err.message)
    else throw err
  }
}

async function mapTargetView(
  em: EntityManager,
  target: CpqQuoteTargetSubscription,
  scope: TenantScope,
): Promise<TargetSubscriptionView> {
  const sub = await em.findOne(CpqInventorySubscription, {
    id: target.subscriptionId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  return {
    id: target.id,
    subscriptionId: target.subscriptionId,
    quoteType: target.quoteType,
    mergeAction: target.mergeAction ?? null,
    newTermStart: toIsoOrNull(target.newTermStart),
    newTermEnd: toIsoOrNull(target.newTermEnd),
    newTermMonths: target.newTermMonths ?? null,
    subscription: sub
      ? {
          code: sub.code,
          name: sub.name,
          status: sub.status,
          customerId: sub.customerId,
          currencyCode: sub.currencyCode,
          billingCycle: sub.billingCycle,
          currentTermStart: toIsoOrNull(sub.currentTermStart),
          currentTermEnd: toIsoOrNull(sub.currentTermEnd),
          termMonths: sub.termMonths ?? null,
          mrcAmount: Number(sub.mrcAmount),
        }
      : null,
  }
}

function emptyArcPricingSummary(currencyCode: string): Record<string, unknown> {
  return {
    snapshotHash: computeWaterfallSummary([], [], currencyCode).snapshotHash,
    nrcTotal: 0,
    mrcTotal: 0,
    usageCharges: [],
    usageTotalEstimated: null,
    discountTotal: 0,
    surchargeTotal: 0,
    currencyCode,
  }
}

// XD-250 ARC: batch-load source subscription items referenced by the lines'
// `_arcMirroredFromItemId` markers and / or `sourceSubscriptionItemId`. Used
// by buildQuoteResult / buildOrderResult to surface a "before" snapshot per
// line so the operator can compare current sub state vs. what's about to
// change. Returns a map keyed by subscription-item id.
async function loadArcSourceMap(
  em: EntityManager,
  lineConfigs: Array<{
    configuration?: Record<string, unknown> | null
    sourceSubscriptionItemId?: string | null
  }>,
  scope: { organizationId: string; tenantId: string },
): Promise<Map<string, CpqInventorySubscriptionItem>> {
  const ids = new Set<string>()
  for (const lc of lineConfigs) {
    const fromMarker = (lc.configuration as Record<string, unknown> | null)?._arcMirroredFromItemId
    if (typeof fromMarker === 'string') ids.add(fromMarker)
    if (lc.sourceSubscriptionItemId) ids.add(lc.sourceSubscriptionItemId)
  }
  if (ids.size === 0) return new Map()

  const items = await em.find(CpqInventorySubscriptionItem, {
    id: { $in: Array.from(ids) },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  return new Map(items.map((it) => [it.id, it]))
}

function pickArcSource(
  lc: {
    configuration?: Record<string, unknown> | null
    sourceSubscriptionItemId?: string | null
  },
  map: Map<string, CpqInventorySubscriptionItem>,
): ArcLineSource | null {
  const fromMarker = (lc.configuration as Record<string, unknown> | null)?._arcMirroredFromItemId
  const id =
    (typeof fromMarker === 'string' ? fromMarker : null) ?? lc.sourceSubscriptionItemId ?? null
  if (!id) return null
  const item = map.get(id)
  if (!item) return null
  return {
    subscriptionItemId: item.id,
    name: item.name,
    mrcAmount: Number(item.mrcAmount),
    nrcAmount: Number(item.nrcAmount),
    quantity: item.quantity,
  }
}

// XD-250 ARC renew defaults — when the operator clicks "Renew" we pre-fill
// the target row with "same length starting at current term end" so they
// don't have to open the drawer just to confirm. Honours an explicit
// `input.renewTerm` override and falls back gracefully when the source
// subscription has missing `currentTermEnd` / `termMonths` (e.g. fixture
// data without dates) — start defaults to today and length to 12 months.
function buildRenewDefaults(
  sub: CpqInventorySubscription,
  override?: ArcRenewTermInput,
): { start: Date; end: Date; months: number } {
  if (override) {
    const start = toDateOrNull(override.newTermStart)
    const end = toDateOrNull(override.newTermEnd)
    const months = override.newTermMonths ?? null
    if (start && end && months != null) return { start, end, months }
    // Fall through to derived defaults if override was incomplete.
  }
  const months = sub.termMonths ?? 12
  const start = sub.currentTermEnd ? new Date(sub.currentTermEnd) : new Date()
  const end = new Date(start)
  end.setMonth(end.getMonth() + months)
  return { start, end, months }
}

// XD-250 ARC: mirror a subscription's active items as quote lines on the
// given quote — used both at quote creation (initial target) and when the
// operator attaches additional targets via the modify-subscription drawer.
// For amend → action='modify', for cancel → action='cancel'. Preserves
// parent-child structure (bundle → components) by pre-generating SalesQuote
// line ids before the loop. No-op when the sub has no eligible items.
async function mirrorTargetSubscriptionItems(
  em: EntityManager,
  cpqConfig: CpqQuoteConfiguration,
  sub: CpqInventorySubscription,
  salesQuote: SalesQuote,
  quoteType: 'amend' | 'cancel' | 'renew',
  scope: TenantScope,
  options?: { mergeMode?: boolean },
): Promise<void> {
  const items = await em.find(CpqInventorySubscriptionItem, {
    subscriptionId: sub.id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
    status: { $nin: ['terminated', 'expired', 'superseded'] },
  })
  // #126: devices (assets) of the subscription are mirrored too, so the
  // operator can keep or return them and a bundle slot sees its device.
  // Merge renew keeps its own asset migration (out of scope).
  const assets = options?.mergeMode
    ? []
    : await em.find(CpqInventoryAsset, {
        subscriptionId: sub.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        status: { $in: LIVE_ASSET_STATUSES },
      })
  if (items.length === 0 && assets.length === 0) return

  const existingLines = await em.find(SalesQuoteLine, {
    quote: salesQuote,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  let nextLineNumber = existingLines.length + 1

  const subItemIdToSalesLineId = new Map<string, string>()
  for (const item of items) {
    subItemIdToSalesLineId.set(item.id, crypto.randomUUID())
  }

  const lineAction: 'modify' | 'cancel' = quoteType === 'cancel' ? 'cancel' : 'modify'

  for (const item of items) {
    const salesLineId = subItemIdToSalesLineId.get(item.id)!
    const parentLineId = item.parentItemId
      ? subItemIdToSalesLineId.get(item.parentItemId) ?? null
      : null

    const salesLine = em.create(SalesQuoteLine, {
      id: salesLineId,
      quote: salesQuote,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      lineNumber: nextLineNumber++,
      kind: 'product',
      productId: item.productId ?? null,
      name: item.name,
      quantity: String(item.quantity),
      unitPriceNet: '0',
      unitPriceGross: '0',
      totalNetAmount: '0',
      totalGrossAmount: '0',
      discountAmount: '0',
      discountPercent: '0',
      taxRate: '0',
      taxAmount: '0',
      currencyCode: sub.currencyCode,
      configuration: item.configuration ?? null,
      normalizedQuantity: '0',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    em.persist(salesLine)

    const lineConfig = em.create(CpqQuoteLineConfiguration, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      quoteLineId: salesLineId,
      quoteConfigurationId: cpqConfig.id,
      offeringId: item.offeringId ?? null,
      productId: item.productId ?? null,
      specId: item.specId ?? null,
      action: lineAction,
      parentLineId,
      startDate: null,
      termMonths: null,
      endDate: null,
      configuration: buildArcMirrorConfiguration(item.configuration, item, quoteType),
      quantity: item.quantity,
      charges: pickArcMirrorCharges(item, sub.currencyCode),
      nrcTotal: String(item.nrcAmount ?? 0),
      mrcTotal: String(item.mrcAmount),
      isConfigured: true,
      // XD-250 spec: merge-renew lines must have null `target_subscription_id`
      // (the source subs are absorbed into a brand-new sub at activation, so
      // there's no existing item to bind the line to). For amend / cancel /
      // standalone-renew, bind to the source sub so per-target validation /
      // groupings work.
      targetSubscriptionId: options?.mergeMode ? null : sub.id,
      sourceSubscriptionItemId: item.id,
    })
    em.persist(lineConfig)
  }

  for (const asset of assets) {
    // Nest under the mirrored line of the item the device belongs to. A device
    // whose item is gone (terminated) is not part of the live subscription.
    const parentLineId = asset.subscriptionItemId
      ? subItemIdToSalesLineId.get(asset.subscriptionItemId) ?? undefined
      : null
    if (parentLineId === undefined) continue
    const salesLineId = crypto.randomUUID()
    em.persist(em.create(SalesQuoteLine, {
      id: salesLineId,
      quote: salesQuote,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      lineNumber: nextLineNumber++,
      kind: 'product',
      productId: asset.productId ?? null,
      name: asset.name,
      quantity: String(asset.quantity ?? 1),
      unitPriceNet: '0',
      unitPriceGross: '0',
      totalNetAmount: '0',
      totalGrossAmount: '0',
      discountAmount: '0',
      discountPercent: '0',
      taxRate: '0',
      taxAmount: '0',
      currencyCode: sub.currencyCode,
      configuration: asset.configuration ?? null,
      normalizedQuantity: '0',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never))
    em.persist(em.create(CpqQuoteLineConfiguration, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      quoteLineId: salesLineId,
      quoteConfigurationId: cpqConfig.id,
      offeringId: asset.offeringId ?? null,
      productId: asset.productId ?? null,
      specId: asset.specId ?? null,
      action: lineAction,
      parentLineId,
      startDate: null,
      termMonths: null,
      endDate: null,
      configuration: buildArcAssetMirrorConfiguration(asset.configuration, asset),
      quantity: asset.quantity ?? 1,
      // The device was bought on the original order: keeping or returning it
      // is not priced, so it neither inflates the quote nor bills again.
      charges: [],
      nrcTotal: '0',
      mrcTotal: '0',
      isConfigured: true,
      targetSubscriptionId: sub.id,
      sourceSubscriptionItemId: null,
    }))
  }
}

// XD-250 ARC: when adding a line to an ARC quote, decide which target
// subscription the line acts on. Returns null for non-ARC quotes and for
// merge-renew quotes (per validateArcQuote: merge-renew lines must have null
// target_subscription_id). For amend / cancel / standalone-renew with one
// attached target, returns that target. With multiple targets, the caller
// must pass an explicit targetSubscriptionId in QuoteItemInput.
async function resolveArcLineTargetSubscriptionId(
  em: EntityManager,
  cpqConfig: CpqQuoteConfiguration,
  scope: TenantScope,
  explicit?: string,
): Promise<string | null> {
  const quoteType = cpqConfig.quoteType ?? 'new'
  if (quoteType === 'new') return null

  const targets = await em.find(CpqQuoteTargetSubscription, {
    quoteId: cpqConfig.id,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  if (targets.length === 0) return null

  const isMerge =
    quoteType === 'renew' &&
    targets.length >= 2 &&
    targets.every((t) => t.mergeAction === 'absorb')
  if (isMerge) return null

  if (explicit) {
    if (!targets.some((t) => t.subscriptionId === explicit)) {
      throw new QuotingError(
        422,
        `targetSubscriptionId '${explicit}' is not attached to this quote`,
      )
    }
    return explicit
  }

  if (targets.length === 1) return targets[0].subscriptionId

  throw new QuotingError(
    422,
    `Quote has ${targets.length} attached targets — specify targetSubscriptionId on the line`,
  )
}

// Build the per-instance charges JSON for an ARC-mirrored quote line. If the
// source subscription item already has explicit charges, copy them. Otherwise
// synthesize a flat MRC / NRC charge from the item's stored amounts so that
// recalculate (which scales totalPrice by lineConfig.quantity) has something
// to work with — without this, changing quantity on a mirrored line wipes the
// charges array and the line flips to "incomplete".
function pickArcMirrorCharges(
  item: { mrcAmount: string | number; nrcAmount?: string | number; quantity: number; charges?: unknown },
  currencyCode: string,
): Array<Record<string, unknown>> | null {
  const existing = (item.charges ?? null) as Array<Record<string, unknown>> | null
  if (existing && existing.length > 0) return [...existing]

  const sourceQty = Math.max(1, Number(item.quantity) || 1)
  const mrc = Number(item.mrcAmount) || 0
  const nrc = Number(item.nrcAmount ?? 0) || 0
  const synth: Array<Record<string, unknown>> = []
  if (mrc > 0) {
    const perInstance = mrc / sourceQty
    synth.push({
      chargeCode: 'mrc',
      chargeName: 'Monthly Recurring',
      chargeType: 'mrc',
      pricingMethod: 'flat',
      unitPrice: perInstance,
      quantity: 1,
      totalPrice: perInstance,
      currencyCode,
    })
  }
  if (nrc > 0) {
    const perInstance = nrc / sourceQty
    synth.push({
      chargeCode: 'nrc',
      chargeName: 'Non-Recurring',
      chargeType: 'nrc',
      pricingMethod: 'flat',
      unitPrice: perInstance,
      quantity: 1,
      totalPrice: perInstance,
      currencyCode,
    })
  }
  return synth.length > 0 ? synth : null
}
