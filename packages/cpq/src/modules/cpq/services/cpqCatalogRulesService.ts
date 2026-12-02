import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CpqBundleSlot,
  CpqInventoryAsset,
  CpqInventorySubscription,
  CpqInventorySubscriptionItem,
  CpqProductOffering,
  CpqProductRelationship,
  CpqProductSpecification,
} from '../data/entities'
import { CATALOG_RULE_NAME_LIMIT, CpqCatalogRuleError } from './catalogRuleError'
import { conflictingRelationshipTypes } from './catalogRuleChecks'
import { INVENTORY_TERMINAL_STATUSES, LIVE_ASSET_STATUSES } from './types'

/** V-SPEC-5 and `SPEC_IN_USE` name at most this many offerings, slots and bundles of each kind. */
export const SPEC_IN_USE_NAME_LIMIT = CATALOG_RULE_NAME_LIMIT

/**
 * V-SPEC-5 / `SPEC_IN_USE` read at most this many slots of other bundles to find the
 * bundle specifications to name. Several slots usually belong to one bundle,
 * so it reads more rows than names it shows; past this many the count stays
 * exact and the names are a sample.
 */
export const SPEC_IN_USE_SLOT_SCAN_LIMIT = SPEC_IN_USE_NAME_LIMIT * 10

/** What uses a specification (V-SPEC-5, `SPEC_IN_USE`): exact counts and up to `SPEC_IN_USE_NAME_LIMIT` names per kind. */
type SpecUsage = {
  offeringCount: number
  slotCount: number
  targetingSlotCount: number
  offerings: string[]
  slots: string[]
  bundles: string[]
}

/** ` (a, b)` after a count, or nothing when no names are listed. */
const named = (names: string[]) => (names.length > 0 ? ` (${names.join(', ')})` : '')

/** The fields of a `CpqProductRelationship` the V-REL rules look at. */
export type RelationshipShape = {
  sourceSpecId: string
  targetSpecId: string
  relationshipType: string
  cardinalityMin: number
  cardinalityMax?: number | null
}

/**
 * Structural catalog rules that guard specification, offering and
 * relationship writes (XD-187 V-REL-1..5, V-OFF-2, V-OFF-6, `SPEC_IN_USE` on
 * delete; XD-223 V-SPEC-5).
 * Design-time value rules (V-OFF-3..5) stay on `cpqProductService`, next to
 * the attribute resolution they reuse; V-OFF-8 lives on `cpqBundleService`.
 *
 * Every method throws a `CpqCatalogRuleError`; the routes answer it with
 * `catalogRuleErrorResponse`.
 */
export class DefaultCpqCatalogRulesService {
  constructor(private em: EntityManager) {}

  /**
   * V-OFF-2: an offering can only be built on a specification that is in use.
   * Refuses a specification switched off (`isActive: false`) or `deprecated`.
   * A `draft` specification is accepted (XD-187, decided 2026-12-01: the
   * catalog is built spec, then offerings, then activation).
   */
  assertSpecificationAcceptsOfferings(
    spec: Pick<CpqProductSpecification, 'code' | 'isActive' | 'lifecycleStatus'> & { name?: string },
  ): void {
    const params = { specCode: spec.code, specName: spec.name ?? spec.code }
    if (spec.isActive === false) {
      throw new CpqCatalogRuleError(
        'V-OFF-2',
        `Specification ${spec.code} is inactive; offerings need an active specification`,
        400,
        undefined,
        { ...params, reason: 'inactive' },
      )
    }
    if (spec.lifecycleStatus === 'deprecated') {
      throw new CpqCatalogRuleError(
        'V-OFF-2',
        `Specification ${spec.code} is deprecated; offerings need an active specification`,
        400,
        undefined,
        { ...params, reason: 'deprecated' },
      )
    }
  }

  /**
   * V-OFF-6: `catalogOfferId` must reference a live catalog offer of the
   * specification's catalog product, in the same organization.
   */
  async assertCatalogOfferForSpecification(params: {
    catalogOfferId: string
    productId: string
    organizationId: string
    tenantId: string
  }): Promise<void> {
    const { CatalogOffer } = await import('@open-mercato/core/modules/catalog/data/entities')
    const offer = await this.em.findOne(CatalogOffer, {
      id: params.catalogOfferId,
      product: params.productId,
      organizationId: params.organizationId,
      tenantId: params.tenantId,
      deletedAt: null,
    } as never)
    if (!offer) {
      throw new CpqCatalogRuleError(
        'V-OFF-6',
        'catalogOfferId must reference an existing catalog offer for the specification\'s product',
      )
    }
  }

  /**
   * XD-223 V-SPEC-5: `specType` cannot change once the specification has
   * offerings, bundle slots of its own, or is the target of a slot of another
   * bundle (live rows, active or not). The last case was decided on
   * 2026-12-01: turning a slot target into a bundle would bypass the V-SLOT-7
   * cycle check, which only runs when the slot is created.
   *
   * The refusal names what blocks the change (at most
   * `SPEC_IN_USE_NAME_LIMIT` names per kind, ordered by name) next to the
   * counts, so the operator knows where to look.
   */
  async assertSpecTypeChangeAllowed(params: {
    specId: string
    organizationId: string
    tenantId: string
  }): Promise<void> {
    const usage = await this.specUsage(params)
    if (!usage) return
    throw new CpqCatalogRuleError(
      'V-SPEC-5',
      `specType cannot be changed: the specification has ${usage.offeringCount} offering(s)${named(usage.offerings)} and ${usage.slotCount} bundle slot(s)${named(usage.slots)}, and ${usage.targetingSlotCount} slot(s) of other bundles target it${named(usage.bundles)}`,
      400,
      undefined,
      usage,
    )
  }

  /**
   * XD-187 (`DELETE /api/cpq/product-specifications`; decided 2026-12-02 by
   * Kamil, delegated): a specification cannot be deleted while it is in use.
   * Refused with 400 `SPEC_IN_USE` while it has live offerings, live bundle
   * slots of its own, live slots of other bundles that target it (active or
   * not, as for V-SPEC-5), or active inventory: subscription items that have
   * not ended (`INVENTORY_TERMINAL_STATUSES`) and live assets
   * (`LIVE_ASSET_STATUSES`) built on it, the XD-187 "cannot delete if active
   * inventory items exist" rule. Inventory counts only under a live
   * subscription (an asset with no subscription counts on its own): a
   * subscription deleted before its items and assets were deleted with it
   * left them live, and they would block the delete forever while no screen
   * shows them. The refusal names the offerings, slots and bundles like
   * V-SPEC-5 and counts the inventory.
   */
  async assertSpecificationCanBeDeleted(params: {
    specId: string
    organizationId: string
    tenantId: string
  }): Promise<void> {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }
    const [usage, subscriptionItems, assets] = await Promise.all([
      this.specUsage(params),
      this.em.count(CpqInventorySubscriptionItem, {
        specId: params.specId,
        status: { $nin: [...INVENTORY_TERMINAL_STATUSES] },
        subscriptionId: { $in: this.liveSubscriptionIds(scope) },
        ...scope,
      } as never),
      this.em.count(CpqInventoryAsset, {
        specId: params.specId,
        status: { $in: [...LIVE_ASSET_STATUSES] },
        $or: [{ subscriptionId: null }, { subscriptionId: { $in: this.liveSubscriptionIds(scope) } }],
        ...scope,
      } as never),
    ])
    const inventoryCount = subscriptionItems + assets
    if (!usage && inventoryCount === 0) return
    const uses = usage ?? { offeringCount: 0, slotCount: 0, targetingSlotCount: 0, offerings: [], slots: [], bundles: [] }
    const parts: string[] = []
    if (uses.offeringCount > 0) parts.push(`${uses.offeringCount} offering(s)${named(uses.offerings)}`)
    if (uses.slotCount > 0) parts.push(`${uses.slotCount} bundle slot(s)${named(uses.slots)}`)
    if (uses.targetingSlotCount > 0) parts.push(`${uses.targetingSlotCount} slot(s) of other bundles${named(uses.bundles)}`)
    if (inventoryCount > 0) parts.push(`${inventoryCount} active inventory item(s)`)
    throw new CpqCatalogRuleError(
      'SPEC_IN_USE',
      `The specification cannot be deleted while it is in use: ${parts.join('; ')}`,
      400,
      undefined,
      { ...uses, inventoryCount },
    )
  }

  /**
   * Subquery of the tenant's live subscription ids, for `{ subscriptionId: { $in: ... } }`:
   * one round trip, however many subscriptions the tenant has.
   */
  private liveSubscriptionIds(scope: { organizationId: string; tenantId: string; deletedAt: null }) {
    return this.em
      .createQueryBuilder(CpqInventorySubscription, 'live_sub')
      .select('live_sub.id')
      .where(scope)
      .getNativeQuery()
      .toRaw()
  }

  /**
   * What uses a specification: live offerings, its own live bundle slots and
   * live slots of other bundles that target it, with the counts and up to
   * `SPEC_IN_USE_NAME_LIMIT` names per kind (by name). Null when nothing does.
   */
  private async specUsage(params: { specId: string; organizationId: string; tenantId: string }): Promise<SpecUsage | null> {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }
    const [offerings, slots, targetingSlots] = await Promise.all([
      this.em.count(CpqProductOffering, { specId: params.specId, ...scope }),
      this.em.count(CpqBundleSlot, { specId: params.specId, ...scope }),
      this.em.count(CpqBundleSlot, { targetSpecId: params.specId, ...scope }),
    ])
    if (offerings === 0 && slots === 0 && targetingSlots === 0) return null

    const byName = { orderBy: { name: 'asc' as const }, limit: SPEC_IN_USE_NAME_LIMIT }
    const [offeringRows, slotRows, targetingRows] = await Promise.all([
      offerings > 0 ? this.em.find(CpqProductOffering, { specId: params.specId, ...scope }, byName) : [],
      slots > 0 ? this.em.find(CpqBundleSlot, { specId: params.specId, ...scope }, byName) : [],
      targetingSlots > 0
        ? this.em.find(
            CpqBundleSlot,
            { targetSpecId: params.specId, ...scope },
            { orderBy: { specId: 'asc' }, limit: Math.min(targetingSlots, SPEC_IN_USE_SLOT_SCAN_LIMIT) },
          )
        : [],
    ])
    const bundleSpecIds = [...new Set(targetingRows.map((slot) => slot.specId))]
    const bundleSpecs = bundleSpecIds.length > 0
      ? await this.em.find(CpqProductSpecification, { id: { $in: bundleSpecIds }, ...scope }, byName)
      : []
    return {
      offeringCount: offerings,
      slotCount: slots,
      targetingSlotCount: targetingSlots,
      offerings: offeringRows.map((o) => o.name).slice(0, SPEC_IN_USE_NAME_LIMIT),
      slots: slotRows.map((s) => s.name).slice(0, SPEC_IN_USE_NAME_LIMIT),
      bundles: bundleSpecs.map((s) => s.name).slice(0, SPEC_IN_USE_NAME_LIMIT),
    }
  }

  /**
   * Relationship rules (XD-187 V-REL-1..5) plus the
   * `(source, target, type)` uniqueness the table enforces.
   *
   * On update pass `previous` (the stored row): only the rules touched by a
   * changed field run, so the detail page, which resends every field, can
   * still edit a row stored before these rules existed.
   *
   * - V-REL-1 source and target differ
   * - V-REL-2 no `parent_child` cycle (A -> B -> C -> A)
   * - V-REL-3 no `excludes` together with `requires` or `parent_child` for
   *   the same pair; `excludes` is bidirectional, so `B excludes A` conflicts
   *   with `A requires B` and with `A parent_child B` (and the other way round)
   * - V-REL-4 `cardinalityMin >= 0`
   * - V-REL-5 `cardinalityMax >= cardinalityMin` when set
   * - `RELATIONSHIP_EXISTS` (409) the same relationship already exists
   *
   * Every live (not soft-deleted) row counts, active or not, so switching a
   * row back on cannot create a conflict or a cycle.
   */
  async assertRelationshipValid(params: {
    organizationId: string
    tenantId: string
    next: RelationshipShape
    previous?: RelationshipShape & { id: string }
  }): Promise<void> {
    const { next, previous } = params
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }

    const cardinalityChanged =
      !previous ||
      previous.cardinalityMin !== next.cardinalityMin ||
      (previous.cardinalityMax ?? null) !== (next.cardinalityMax ?? null)
    if (cardinalityChanged) {
      if (next.cardinalityMin < 0) {
        throw new CpqCatalogRuleError('V-REL-4', 'cardinalityMin must be >= 0', 400, undefined, {
          cardinalityMin: next.cardinalityMin,
        })
      }
      if (next.cardinalityMax != null && next.cardinalityMax < next.cardinalityMin) {
        throw new CpqCatalogRuleError('V-REL-5', 'cardinalityMax must be >= cardinalityMin', 400, undefined, {
          cardinalityMin: next.cardinalityMin,
          cardinalityMax: next.cardinalityMax,
        })
      }
    }

    const structureChanged =
      !previous ||
      previous.sourceSpecId !== next.sourceSpecId ||
      previous.targetSpecId !== next.targetSpecId ||
      previous.relationshipType !== next.relationshipType
    if (!structureChanged) return

    if (next.sourceSpecId === next.targetSpecId) {
      throw new CpqCatalogRuleError('V-REL-1', 'Source and target must be different specifications')
    }

    const specs = await this.em.find(CpqProductSpecification, {
      id: { $in: [next.sourceSpecId, next.targetSpecId] },
      ...scope,
    })
    const specsById = new Map(specs.map((s) => [s.id, s]))
    const source = specsById.get(next.sourceSpecId)
    const target = specsById.get(next.targetSpecId)
    if (!source) {
      throw new CpqCatalogRuleError('SPEC_NOT_FOUND', 'Source specification not found', 400, undefined, { side: 'source' })
    }
    if (!target) {
      throw new CpqCatalogRuleError('SPEC_NOT_FOUND', 'Target specification not found', 400, undefined, { side: 'target' })
    }
    const pair = { sourceSpec: source.name, targetSpec: target.name }

    const notSelf = previous ? { id: { $ne: previous.id } } : {}
    const pairRows = await this.em.find(CpqProductRelationship, {
      $or: [
        { sourceSpecId: next.sourceSpecId, targetSpecId: next.targetSpecId },
        { sourceSpecId: next.targetSpecId, targetSpecId: next.sourceSpecId },
      ],
      ...notSelf,
      ...scope,
    })
    const sameDirection = pairRows.filter((r) => r.sourceSpecId === next.sourceSpecId)

    if (sameDirection.some((r) => r.relationshipType === next.relationshipType)) {
      throw new CpqCatalogRuleError(
        'RELATIONSHIP_EXISTS',
        `A ${next.relationshipType} relationship from this source to this target already exists`,
        409,
        undefined,
        { ...pair, relationshipType: next.relationshipType },
      )
    }

    // `excludes` is bidirectional, so it conflicts with `requires` and
    // `parent_child` from either side of the pair.
    const conflictingTypes = conflictingRelationshipTypes(next.relationshipType)
    const conflict = pairRows.find((r) => conflictingTypes.includes(r.relationshipType))
    if (conflict) {
      throw new CpqCatalogRuleError(
        'V-REL-3',
        `A ${next.relationshipType} relationship conflicts with the existing ${conflict.relationshipType} relationship between these specifications`,
        400,
        undefined,
        { ...pair, relationshipType: next.relationshipType, existingType: conflict.relationshipType },
      )
    }

    if (next.relationshipType === 'parent_child') {
      const cycle = await this.reachesViaParentChild(next.targetSpecId, next.sourceSpecId, scope, previous?.id)
      if (cycle) {
        throw new CpqCatalogRuleError(
          'V-REL-2',
          'This parent_child relationship would create a circular chain',
          400,
          undefined,
          pair,
        )
      }
    }
  }

  /**
   * True when `to` can be reached from `from` by following live
   * `parent_child` relationships (source -> target). One query per level.
   */
  private async reachesViaParentChild(
    from: string,
    to: string,
    scope: { organizationId: string; tenantId: string; deletedAt: null },
    excludeId?: string,
  ): Promise<boolean> {
    const visited = new Set<string>([from])
    let frontier = [from]
    while (frontier.length > 0) {
      const edges = await this.em.find(CpqProductRelationship, {
        sourceSpecId: { $in: frontier },
        relationshipType: 'parent_child',
        ...(excludeId ? { id: { $ne: excludeId } } : {}),
        ...scope,
      })
      const nextFrontier: string[] = []
      for (const edge of edges) {
        if (edge.targetSpecId === to) return true
        if (visited.has(edge.targetSpecId)) continue
        visited.add(edge.targetSpecId)
        nextFrontier.push(edge.targetSpecId)
      }
      frontier = nextFrontier
    }
    return false
  }
}
