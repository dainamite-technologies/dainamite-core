import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CpqBundleSlot,
  CpqProductOffering,
  CpqProductRelationship,
  CpqProductSpecification,
} from '../data/entities'
import { CpqCatalogRuleError } from './catalogRuleError'
import { conflictingRelationshipType } from './catalogRuleChecks'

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
 * relationship writes (XD-187 V-REL-1..5, V-OFF-2, V-OFF-6; XD-223 V-SPEC-5).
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
   * A `draft` specification is accepted (see the As-built notes of XD-187:
   * whether draft specs may get offerings is an open question).
   */
  assertSpecificationAcceptsOfferings(spec: Pick<CpqProductSpecification, 'code' | 'isActive' | 'lifecycleStatus'>): void {
    if (spec.isActive === false) {
      throw new CpqCatalogRuleError('V-OFF-2', `Specification ${spec.code} is inactive; offerings need an active specification`)
    }
    if (spec.lifecycleStatus === 'deprecated') {
      throw new CpqCatalogRuleError('V-OFF-2', `Specification ${spec.code} is deprecated; offerings need an active specification`)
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
   * offerings or bundle slots (live rows, active or not).
   */
  async assertSpecTypeChangeAllowed(params: {
    specId: string
    organizationId: string
    tenantId: string
  }): Promise<void> {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }
    const [offerings, slots] = await Promise.all([
      this.em.count(CpqProductOffering, { specId: params.specId, ...scope }),
      this.em.count(CpqBundleSlot, { specId: params.specId, ...scope }),
    ])
    if (offerings > 0 || slots > 0) {
      throw new CpqCatalogRuleError(
        'V-SPEC-5',
        `specType cannot be changed: the specification has ${offerings} offering(s) and ${slots} bundle slot(s)`,
      )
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
   * - V-REL-3 no `requires` together with `excludes` for the same pair;
   *   `excludes` is bidirectional, so `B excludes A` conflicts with `A requires B`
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
        throw new CpqCatalogRuleError('V-REL-4', 'cardinalityMin must be >= 0')
      }
      if (next.cardinalityMax != null && next.cardinalityMax < next.cardinalityMin) {
        throw new CpqCatalogRuleError('V-REL-5', 'cardinalityMax must be >= cardinalityMin')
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
    const specIds = new Set(specs.map((s) => s.id))
    if (!specIds.has(next.sourceSpecId)) {
      throw new CpqCatalogRuleError('SPEC_NOT_FOUND', 'Source specification not found')
    }
    if (!specIds.has(next.targetSpecId)) {
      throw new CpqCatalogRuleError('SPEC_NOT_FOUND', 'Target specification not found')
    }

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
      )
    }

    const conflictingType = conflictingRelationshipType(next.relationshipType)
    if (conflictingType) {
      // `requires` is directional; `excludes` is bidirectional, so it conflicts
      // from either side of the pair.
      const conflict =
        next.relationshipType === 'requires'
          ? pairRows.some((r) => r.relationshipType === 'excludes')
          : pairRows.some((r) => r.relationshipType === 'requires')
      if (conflict) {
        throw new CpqCatalogRuleError(
          'V-REL-3',
          `A ${next.relationshipType} relationship conflicts with the existing ${conflictingType} relationship between these specifications`,
        )
      }
    }

    if (next.relationshipType === 'parent_child') {
      const cycle = await this.reachesViaParentChild(next.targetSpecId, next.sourceSpecId, scope, previous?.id)
      if (cycle) {
        throw new CpqCatalogRuleError(
          'V-REL-2',
          'This parent_child relationship would create a circular chain',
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
