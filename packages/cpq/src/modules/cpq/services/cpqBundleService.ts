import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CpqBundleSlot,
  CpqOfferingComponent,
  CpqProductSpecification,
  CpqProductOffering,
  CpqProductCharge,
} from '../data/entities'
import { CpqCatalogRuleError } from './catalogRuleError'
import { lockBundleSpecs } from './bundleSpecLock'
import {
  missingRequiredSlotGroups,
  newlyMissingRequiredSlotGroups,
  SLOT_ORDER_BY,
  type SlotGroupShape,
} from '../lib/bundleSlotGroups'

type TenantScope = { organizationId: string; tenantId: string }

/** Placeholder id of a slot that is about to be created (V-OFF-8 simulation). */
const NEW_SLOT_ID = '__new_slot__'

/** `"a"`, or `"a", "b"`: slot group names in rule messages. */
function quoteList(names: string[]): string {
  return names.map((name) => `"${name}"`).join(', ')
}

export type SlotCreateInput = {
  specId: string
  targetSpecId: string
  componentGroup: string
  name: string
  description?: string | null
  cardinalityMin?: number
  cardinalityMax?: number | null
  sortOrder?: number
  metadata?: Record<string, unknown> | null
}

export type SlotUpdateInput = {
  componentGroup?: string
  name?: string
  description?: string | null
  cardinalityMin?: number
  cardinalityMax?: number | null
  sortOrder?: number
  isActive?: boolean
  metadata?: Record<string, unknown> | null
}

export interface BundleSlotResult {
  id: string
  specId: string
  targetSpecId: string
  targetSpec: { id: string; code: string; name: string; specType: string } | null
  componentGroup: string
  name: string
  description: string | null
  cardinalityMin: number
  cardinalityMax: number | null
  sortOrder: number
  isActive: boolean
}

export interface OfferingComponentResult {
  id: string
  offeringId: string
  slotId: string
  slot: {
    id: string
    componentGroup: string
    name: string
    cardinalityMin: number
    cardinalityMax: number | null
  } | null
  childOfferingId: string
  childOffering: {
    id: string
    code: string
    name: string
    offeringType: string
    specId: string
  } | null
  isDefault: boolean
  sortOrder: number
  isActive: boolean
}

export interface BundleTreeNode {
  offeringId: string
  offeringCode: string
  offeringName: string
  offeringType: string
  /** Whether the offering itself is active (inactive defaults are not added to quotes). */
  isActive: boolean
  /** #133: offering lifecycle; only `active` children are added as defaults. */
  lifecycleStatus: string
  /** #133: false = component-only, can't be quoted as a top-level line. */
  isSellable: boolean
  specId: string
  specType: string
  isAssetizable: boolean
  charges: Array<Record<string, unknown>>
  slots: Array<{
    slotId: string
    componentGroup: string
    name: string
    cardinalityMin: number
    cardinalityMax: number | null
    components: Array<{
      componentId: string
      childOffering: BundleTreeNode
      isDefault: boolean
      sortOrder: number
    }>
  }>
}

export class DefaultCpqBundleService {
  constructor(private em: EntityManager) {}

  // ─── Bundle Slots ─────────────────────────────────────────────

  async getSlots(specId: string, scope: TenantScope): Promise<BundleSlotResult[]> {
    const slots = await this.em.find(
      CpqBundleSlot,
      { specId, ...scope, deletedAt: null },
      { orderBy: SLOT_ORDER_BY },
    )

    const targetSpecIds = [...new Set(slots.map((s) => s.targetSpecId))]
    const targetSpecs = targetSpecIds.length
      ? await this.em.find(CpqProductSpecification, {
          id: { $in: targetSpecIds },
          ...scope,
          deletedAt: null,
        })
      : []
    const specMap = new Map(targetSpecs.map((s) => [s.id, s]))

    return slots.map((s) => {
      const ts = specMap.get(s.targetSpecId)
      return {
        id: s.id,
        specId: s.specId,
        targetSpecId: s.targetSpecId,
        targetSpec: ts
          ? { id: ts.id, code: ts.code, name: ts.name, specType: ts.specType }
          : null,
        componentGroup: s.componentGroup,
        name: s.name,
        description: s.description ?? null,
        cardinalityMin: s.cardinalityMin,
        cardinalityMax: s.cardinalityMax ?? null,
        sortOrder: s.sortOrder,
        isActive: s.isActive,
      }
    })
  }

  async getSlot(slotId: string, scope: TenantScope): Promise<BundleSlotResult | null> {
    const slot = await this.em.findOne(CpqBundleSlot, { id: slotId, ...scope, deletedAt: null })
    if (!slot) return null

    const targetSpec = await this.em.findOne(CpqProductSpecification, {
      id: slot.targetSpecId,
      ...scope,
      deletedAt: null,
    })

    return {
      id: slot.id,
      specId: slot.specId,
      targetSpecId: slot.targetSpecId,
      targetSpec: targetSpec
        ? { id: targetSpec.id, code: targetSpec.code, name: targetSpec.name, specType: targetSpec.specType }
        : null,
      componentGroup: slot.componentGroup,
      name: slot.name,
      description: slot.description ?? null,
      cardinalityMin: slot.cardinalityMin,
      cardinalityMax: slot.cardinalityMax ?? null,
      sortOrder: slot.sortOrder,
      isActive: slot.isActive,
    }
  }

  /**
   * Creates a slot. Runs in a transaction holding the V-OFF-8 lock of the
   * bundle specification (`bundleSpecLock.ts`), so the "new required group"
   * check and the insert cannot interleave with another V-OFF-8 write.
   */
  async createSlot(input: SlotCreateInput, scope: TenantScope): Promise<BundleSlotResult> {
    return this.withBundleSpecLock([input.specId], scope, (_em, bundles) => bundles.createSlotLocked(input, scope))
  }

  private async createSlotLocked(input: SlotCreateInput, scope: TenantScope): Promise<BundleSlotResult> {
    // V-SLOT-1: spec must be bundle type
    const spec = await this.em.findOne(CpqProductSpecification, {
      id: input.specId,
      ...scope,
      deletedAt: null,
    })
    if (!spec) throw new Error('Specification not found')
    if (spec.specType !== 'bundle') throw new Error('V-SLOT-1: Specification must be bundle type')

    // V-SLOT-2: target spec must exist
    const targetSpec = await this.em.findOne(CpqProductSpecification, {
      id: input.targetSpecId,
      ...scope,
      deletedAt: null,
    })
    if (!targetSpec) throw new Error('V-SLOT-2: Target specification not found')

    // V-SLOT-6: no self-referencing
    if (input.specId === input.targetSpecId) {
      throw new Error('V-SLOT-6: Target specification cannot be the same as the bundle specification')
    }

    // V-SLOT-4 & V-SLOT-5: cardinality
    const cardMin = input.cardinalityMin ?? 0
    if (cardMin < 0) throw new Error('V-SLOT-4: cardinalityMin must be >= 0')
    if (input.cardinalityMax != null && input.cardinalityMax < cardMin) {
      throw new Error('V-SLOT-5: cardinalityMax must be >= cardinalityMin')
    }

    // V-SLOT-3: consistent cardinality within group
    const existingGroupSlots = await this.em.find(CpqBundleSlot, {
      specId: input.specId,
      componentGroup: input.componentGroup,
      ...scope,
      deletedAt: null,
    })
    if (existingGroupSlots.length > 0) {
      const first = existingGroupSlots[0]
      if (first.cardinalityMin !== cardMin || (first.cardinalityMax ?? null) !== (input.cardinalityMax ?? null)) {
        throw new Error(
          'V-SLOT-3: Cardinality must be consistent across slots in the same component group',
        )
      }
    }

    // V-SLOT-7: circular slot chain detection
    if (targetSpec.specType === 'bundle') {
      const isCircular = await this.detectCircularSlotChain(input.specId, input.targetSpecId, scope)
      if (isCircular) {
        throw new Error('V-SLOT-7: Circular slot chain detected')
      }
    }

    // V-OFF-8 on active bundles: a new required group needs a component on
    // every active bundle offering of the spec first.
    if (cardMin > 0) {
      const newSlot: SlotGroupShape = {
        id: NEW_SLOT_ID,
        componentGroup: input.componentGroup,
        cardinalityMin: cardMin,
        sortOrder: input.sortOrder ?? 0,
        createdAt: new Date(),
      }
      await this.assertSlotChangeKeepsActiveBundlesComplete(input.specId, (slots) => [...slots, newSlot], scope, {
        kind: 'require',
      })
    }

    const entity = this.em.create(CpqBundleSlot, { ...input, ...scope })
    await this.em.flush()

    return this.getSlot(entity.id, scope) as Promise<BundleSlotResult>
  }

  /**
   * Updates a slot. Runs in a transaction holding the V-OFF-8 lock of the
   * slot's bundle specification, taken before the check reads anything.
   */
  async updateSlot(slotId: string, input: SlotUpdateInput, scope: TenantScope): Promise<BundleSlotResult | null> {
    return this.inTransaction(async (em, bundles) => {
      const slot = await em.findOne(CpqBundleSlot, { id: slotId, ...scope, deletedAt: null })
      if (!slot) return null
      await lockBundleSpecs(em, scope, [slot.specId])
      return bundles.updateSlotLocked(slotId, input, scope)
    })
  }

  private async updateSlotLocked(
    slotId: string,
    input: SlotUpdateInput,
    scope: TenantScope,
  ): Promise<BundleSlotResult | null> {
    const slot = await this.em.findOne(CpqBundleSlot, { id: slotId, ...scope, deletedAt: null })
    if (!slot) return null

    if (input.cardinalityMin != null && input.cardinalityMin < 0) {
      throw new Error('V-SLOT-4: cardinalityMin must be >= 0')
    }
    const newMin = input.cardinalityMin ?? slot.cardinalityMin
    const newMax = input.cardinalityMax !== undefined ? input.cardinalityMax : slot.cardinalityMax
    if (newMax != null && newMax < newMin) {
      throw new Error('V-SLOT-5: cardinalityMax must be >= cardinalityMin')
    }

    // V-SLOT-3: if cardinality changed, update all slots in the same group
    const groupChanged =
      (input.cardinalityMin != null && input.cardinalityMin !== slot.cardinalityMin) ||
      (input.cardinalityMax !== undefined && (input.cardinalityMax ?? null) !== (slot.cardinalityMax ?? null))

    // V-OFF-8 on active bundles: the change must not leave a required group
    // of an active bundle offering of the spec without a component. A slot
    // can make a group required (minimum raised, switched back on, moved to
    // another group, or reordered to become the group's first slot), and a
    // slot switched off drops its own requirement AND the components in it,
    // which matters when another required slot keeps the group required.
    const nextGroup = input.componentGroup ?? slot.componentGroup
    const nextActive = input.isActive ?? slot.isActive
    const nextSortOrder = input.sortOrder ?? slot.sortOrder
    const groupMayChange =
      newMin !== slot.cardinalityMin ||
      nextGroup !== slot.componentGroup ||
      nextActive !== slot.isActive ||
      nextSortOrder !== slot.sortOrder
    if (groupMayChange) {
      const merged: SlotGroupShape = {
        id: slot.id,
        componentGroup: nextGroup,
        cardinalityMin: newMin,
        sortOrder: nextSortOrder,
        createdAt: slot.createdAt,
      }
      const switchingOff = slot.isActive && !nextActive
      await this.assertSlotChangeKeepsActiveBundlesComplete(
        slot.specId,
        (slots) => {
          const next = slots.filter((s) => s.id !== slot.id)
          if (nextActive) next.push(merged)
          // The group-wide cardinality propagation below (V-SLOT-3).
          if (!groupChanged) return next
          return next.map((s) => (s.componentGroup === nextGroup ? { ...s, cardinalityMin: newMin } : s))
        },
        scope,
        switchingOff ? { kind: 'switch_off', slotName: input.name ?? slot.name } : { kind: 'require' },
      )
    }

    this.em.assign(slot, input)
    await this.em.flush()

    if (groupChanged) {
      const groupSlots = await this.em.find(CpqBundleSlot, {
        specId: slot.specId,
        componentGroup: slot.componentGroup,
        ...scope,
        deletedAt: null,
        id: { $ne: slotId },
      })
      for (const gs of groupSlots) {
        gs.cardinalityMin = newMin
        gs.cardinalityMax = newMax ?? undefined as any
      }
      await this.em.flush()
    }

    return this.getSlot(slotId, scope)
  }

  async deleteSlot(slotId: string, scope: TenantScope): Promise<boolean> {
    const slot = await this.em.findOne(CpqBundleSlot, { id: slotId, ...scope, deletedAt: null })
    if (!slot) return false

    const activeComponents = await this.em.count(CpqOfferingComponent, {
      slotId,
      ...scope,
      deletedAt: null,
      isActive: true,
    })
    if (activeComponents > 0) {
      throw new Error('Cannot delete slot with active offering components')
    }

    slot.deletedAt = new Date()
    await this.em.flush()
    return true
  }

  // ─── Offering Components ──────────────────────────────────────

  async getComponents(offeringId: string, scope: TenantScope): Promise<OfferingComponentResult[]> {
    const components = await this.em.find(
      CpqOfferingComponent,
      { offeringId, ...scope, deletedAt: null },
      { orderBy: { sortOrder: 'asc', createdAt: 'asc' } },
    )

    const slotIds = [...new Set(components.map((c) => c.slotId))]
    const childOfferingIds = [...new Set(components.map((c) => c.childOfferingId))]

    const [slots, childOfferings] = await Promise.all([
      slotIds.length
        ? this.em.find(CpqBundleSlot, { id: { $in: slotIds }, ...scope, deletedAt: null })
        : [],
      childOfferingIds.length
        ? this.em.find(CpqProductOffering, { id: { $in: childOfferingIds }, ...scope, deletedAt: null })
        : [],
    ])

    const slotMap = new Map(slots.map((s) => [s.id, s]))
    const offeringMap = new Map(childOfferings.map((o) => [o.id, o]))

    return components.map((c) => {
      const slot = slotMap.get(c.slotId)
      const child = offeringMap.get(c.childOfferingId)
      return {
        id: c.id,
        offeringId: c.offeringId,
        slotId: c.slotId,
        slot: slot
          ? {
              id: slot.id,
              componentGroup: slot.componentGroup,
              name: slot.name,
              cardinalityMin: slot.cardinalityMin,
              cardinalityMax: slot.cardinalityMax ?? null,
            }
          : null,
        childOfferingId: c.childOfferingId,
        childOffering: child
          ? {
              id: child.id,
              code: child.code,
              name: child.name,
              offeringType: child.offeringType,
              specId: child.specId,
            }
          : null,
        isDefault: c.isDefault,
        sortOrder: c.sortOrder,
        isActive: c.isActive,
      }
    })
  }

  async addComponent(
    input: {
      offeringId: string
      slotId: string
      childOfferingId: string
      isDefault?: boolean
      sortOrder?: number
      metadata?: Record<string, unknown> | null
    },
    scope: TenantScope,
  ): Promise<OfferingComponentResult> {
    // V-COMP-1: offering must be bundle type
    const offering = await this.em.findOne(CpqProductOffering, {
      id: input.offeringId,
      ...scope,
      deletedAt: null,
    })
    if (!offering) throw new Error('Offering not found')
    if (offering.offeringType !== 'bundle') {
      throw new Error('V-COMP-1: Offering must be bundle type')
    }

    // V-COMP-3: slot must belong to the offering's spec
    const slot = await this.em.findOne(CpqBundleSlot, {
      id: input.slotId,
      ...scope,
      deletedAt: null,
    })
    if (!slot) throw new Error('Slot not found')
    if (slot.specId !== offering.specId) {
      throw new Error('V-COMP-3: Slot must belong to the bundle offering\'s specification')
    }

    // V-COMP-2: child offering's spec must match slot's target_spec_id
    const childOffering = await this.em.findOne(CpqProductOffering, {
      id: input.childOfferingId,
      ...scope,
      deletedAt: null,
    })
    if (!childOffering) throw new Error('Child offering not found')
    if (childOffering.specId !== slot.targetSpecId) {
      throw new Error('V-COMP-2: Child offering spec must match the slot\'s target specification')
    }

    // V-COMP-5: no duplicate
    const existingDup = await this.em.findOne(CpqOfferingComponent, {
      offeringId: input.offeringId,
      childOfferingId: input.childOfferingId,
      ...scope,
      deletedAt: null,
    })
    if (existingDup) {
      throw new Error('V-COMP-5: This child offering is already a component of this bundle')
    }

    // V-COMP-4: circular reference detection
    if (childOffering.offeringType === 'bundle') {
      const isCircular = await this.detectCircularReference(input.offeringId, input.childOfferingId, scope)
      if (isCircular) {
        throw new Error('V-COMP-4: Circular reference detected')
      }
    }

    const entity = this.em.create(CpqOfferingComponent, { ...input, ...scope })
    await this.em.flush()

    const components = await this.getComponents(input.offeringId, scope)
    return components.find((c) => c.id === entity.id)!
  }

  /**
   * Updates a component. Switching it off (`isActive: false`) counts as
   * removing it for V-OFF-8, so that case runs under the bundle
   * specification's lock, like `removeComponent`.
   */
  async updateComponent(
    componentId: string,
    input: {
      isDefault?: boolean
      sortOrder?: number
      isActive?: boolean
      metadata?: Record<string, unknown> | null
    },
    scope: TenantScope,
  ): Promise<OfferingComponentResult | null> {
    return this.inTransaction(async (em, bundles) => {
      const component = await em.findOne(CpqOfferingComponent, { id: componentId, ...scope, deletedAt: null })
      if (!component) return null

      // V-OFF-8 on active bundles: switching a component off counts as removing it.
      if (input.isActive === false && component.isActive) {
        await bundles.lockOfferingBundleSpec(component.offeringId, scope)
        await bundles.assertComponentLossKeepsBundleComplete(component, scope)
      }

      em.assign(component, input)
      await em.flush()

      const components = await bundles.getComponents(component.offeringId, scope)
      return components.find((c) => c.id === componentId) ?? null
    })
  }

  /**
   * Removes a component (soft delete). The V-OFF-8 check and the write run in
   * one transaction holding the bundle specification's lock, so two removals
   * of a required group's last two components cannot both pass.
   */
  async removeComponent(componentId: string, scope: TenantScope): Promise<boolean> {
    return this.inTransaction(async (em, bundles) => {
      const component = await em.findOne(CpqOfferingComponent, { id: componentId, ...scope, deletedAt: null })
      if (!component) return false

      await bundles.lockOfferingBundleSpec(component.offeringId, scope)
      await bundles.assertComponentLossKeepsBundleComplete(component, scope)

      component.deletedAt = new Date()
      await em.flush()
      return true
    })
  }

  /**
   * Soft-deletes an offering, refusing it with V-OFF-8 while it is the last
   * component of a required slot group of an active bundle offering
   * (`assertOfferingRemovalKeepsBundlesComplete`). Check and write run in one
   * transaction holding the lock of every bundle specification that uses the
   * offering as a component. Returns false when the offering does not exist.
   */
  async softDeleteOffering(offeringId: string, scope: TenantScope): Promise<boolean> {
    return this.inTransaction(async (em, bundles) => {
      const offering = await em.findOne(CpqProductOffering, { id: offeringId, ...scope, deletedAt: null })
      if (!offering) return false

      const asChild = await em.find(CpqOfferingComponent, {
        childOfferingId: offering.id,
        ...scope,
        deletedAt: null,
        isActive: true,
      })
      if (asChild.length > 0) {
        const parents = await em.find(CpqProductOffering, {
          id: { $in: [...new Set(asChild.map((c) => c.offeringId))] },
          ...scope,
          deletedAt: null,
        })
        await lockBundleSpecs(em, scope, parents.map((p) => p.specId))
      }
      await bundles.assertOfferingRemovalKeepsBundlesComplete(offering, scope)

      offering.deletedAt = new Date()
      await em.flush()
      return true
    })
  }

  // ─── V-OFF-8 locking ──────────────────────────────────────────

  /**
   * Runs `work` in a database transaction that holds the V-OFF-8 lock of
   * each bundle specification (`bundleSpecLock.ts`), taken before `work`
   * starts. `work` gets the transaction's EntityManager and a bundle service
   * bound to it: the check and the write must both go through them, or they
   * run outside the transaction. The routes use it for bundle activation.
   */
  async withBundleSpecLock<T>(
    specIds: string[],
    scope: TenantScope,
    work: (em: EntityManager, bundles: DefaultCpqBundleService) => Promise<T>,
  ): Promise<T> {
    return this.inTransaction(async (em, bundles) => {
      await lockBundleSpecs(em, scope, specIds)
      return work(em, bundles)
    })
  }

  /**
   * Runs `work` in a transaction on a clean fork of this service's
   * EntityManager (no entities carried in from the caller; MikroORM merges
   * the committed ones back afterwards).
   */
  private inTransaction<T>(work: (em: EntityManager, bundles: DefaultCpqBundleService) => Promise<T>): Promise<T> {
    return this.em.transactional(
      async (transaction) => {
        const em = transaction as EntityManager
        return work(em, new DefaultCpqBundleService(em))
      },
      { clear: true },
    )
  }

  /**
   * Takes the V-OFF-8 lock of a bundle offering's specification. Reads the
   * offering again after the lock: if a concurrent write moved it to another
   * specification meanwhile, that one is locked too.
   */
  private async lockOfferingBundleSpec(offeringId: string, scope: TenantScope): Promise<void> {
    const locked = new Set<string>()
    for (;;) {
      const offering = await this.em.findOne(CpqProductOffering, { id: offeringId, ...scope, deletedAt: null })
      if (!offering || locked.has(offering.specId)) return
      await lockBundleSpecs(this.em, scope, [offering.specId])
      locked.add(offering.specId)
    }
  }

  // ─── Bundle Resolution ────────────────────────────────────────

  async resolveBundleTree(
    offeringId: string,
    scope: TenantScope,
    visited: Set<string> = new Set(),
  ): Promise<BundleTreeNode | null> {
    if (visited.has(offeringId)) return null
    visited.add(offeringId)

    const offering = await this.em.findOne(CpqProductOffering, {
      id: offeringId,
      ...scope,
      deletedAt: null,
    })
    if (!offering) return null

    const spec = await this.em.findOne(CpqProductSpecification, {
      id: offering.specId,
      ...scope,
      deletedAt: null,
    })
    if (!spec) return null

    const charges = await this.em.find(CpqProductCharge, {
      offeringId: offering.id,
      ...scope,
      deletedAt: null,
    })

    const node: BundleTreeNode = {
      offeringId: offering.id,
      offeringCode: offering.code,
      offeringName: offering.name,
      offeringType: offering.offeringType,
      isActive: offering.isActive,
      lifecycleStatus: offering.lifecycleStatus,
      isSellable: offering.isSellable,
      specId: spec.id,
      specType: spec.specType,
      isAssetizable: spec.isAssetizable,
      charges: charges.map((c) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        chargeType: c.chargeType,
        pricingMethod: c.pricingMethod,
        fixedPrice: c.fixedPrice,
        currencyCode: c.currencyCode,
        billingPeriodUnit: c.billingPeriodUnit,
        billingPeriodInterval: c.billingPeriodInterval,
      })),
      slots: [],
    }

    if (offering.offeringType !== 'bundle') return node

    const slots = await this.em.find(CpqBundleSlot, {
      specId: spec.id,
      ...scope,
      deletedAt: null,
      isActive: true,
    }, { orderBy: SLOT_ORDER_BY })

    const components = await this.em.find(CpqOfferingComponent, {
      offeringId: offering.id,
      ...scope,
      deletedAt: null,
      isActive: true,
    }, { orderBy: { sortOrder: 'asc' } })

    const componentsBySlot = new Map<string, CpqOfferingComponent[]>()
    for (const comp of components) {
      const arr = componentsBySlot.get(comp.slotId) ?? []
      arr.push(comp)
      componentsBySlot.set(comp.slotId, arr)
    }

    for (const slot of slots) {
      const slotComponents = componentsBySlot.get(slot.id) ?? []
      const resolvedComponents: BundleTreeNode['slots'][0]['components'] = []

      for (const comp of slotComponents) {
        const childNode = await this.resolveBundleTree(comp.childOfferingId, scope, new Set(visited))
        if (childNode) {
          resolvedComponents.push({
            componentId: comp.id,
            childOffering: childNode,
            isDefault: comp.isDefault,
            sortOrder: comp.sortOrder,
          })
        }
      }

      node.slots.push({
        slotId: slot.id,
        componentGroup: slot.componentGroup,
        name: slot.name,
        cardinalityMin: slot.cardinalityMin,
        cardinalityMax: slot.cardinalityMax ?? null,
        components: resolvedComponents,
      })
    }

    return node
  }

  async validateBundleCompleteness(
    offeringId: string,
    scope: TenantScope,
  ): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = []

    const offering = await this.em.findOne(CpqProductOffering, {
      id: offeringId,
      ...scope,
      deletedAt: null,
    })
    if (!offering || offering.offeringType !== 'bundle') {
      return { valid: false, errors: ['Not a bundle offering'] }
    }

    for (const group of await this.requiredSlotGroupsWithoutComponents(offering.specId, offeringId, scope)) {
      errors.push(`Required slot group "${group}" has no components assigned`)
    }

    return { valid: errors.length === 0, errors }
  }

  /**
   * The required slot groups (`cardinalityMin >= 1`) of a bundle
   * specification that have no live, active component on the offering. Pass
   * `offeringId: null` for an offering that does not exist yet: every required
   * group is then missing. A group's minimum is read from its first slot
   * (`missingRequiredSlotGroups`), as the quote-time check (V-QBUN-1 in
   * `validateBundleSlots`) does, so data written around V-SLOT-3 (the Puffin
   * seeds) is judged the same way in both places.
   */
  async requiredSlotGroupsWithoutComponents(
    specId: string,
    offeringId: string | null,
    scope: TenantScope,
  ): Promise<string[]> {
    const slots = await this.activeSlots(specId, scope)
    const required = missingRequiredSlotGroups(slots, new Set())
    if (required.length === 0 || !offeringId) return required

    const components = await this.liveActiveComponents([offeringId], scope)
    return missingRequiredSlotGroups(slots, new Set(components.map((c) => c.slotId)))
  }

  /**
   * XD-223 V-OFF-8: a bundle offering can become `active` only when every
   * required slot group has at least one component.
   */
  async assertBundleCanBeActive(specId: string, offeringId: string | null, scope: TenantScope): Promise<void> {
    const missing = await this.requiredSlotGroupsWithoutComponents(specId, offeringId, scope)
    if (missing.length === 0) return
    throw new CpqCatalogRuleError(
      'V-OFF-8',
      `A bundle offering can be active only when every required slot group has a component; missing: ${missing.join(', ')}`,
      400,
      undefined,
      { reason: 'activation', groups: missing },
    )
  }

  /**
   * XD-223 V-OFF-8 on an active bundle (decided 2026-12-01): removing (or
   * switching off) a component must not leave a required slot group of an
   * `active` bundle offering without a component. Draft bundles are not checked.
   */
  private async assertComponentLossKeepsBundleComplete(
    component: CpqOfferingComponent,
    scope: TenantScope,
  ): Promise<void> {
    if (!component.isActive) return // an inactive component fills no group
    const offering = await this.em.findOne(CpqProductOffering, {
      id: component.offeringId,
      ...scope,
      deletedAt: null,
    })
    if (!offering || offering.offeringType !== 'bundle' || offering.lifecycleStatus !== 'active') return

    const [slots, components] = await Promise.all([
      this.activeSlots(offering.specId, scope),
      this.liveActiveComponents([offering.id], scope),
    ])
    const missing = newlyMissingRequiredSlotGroups(
      { slots, componentSlotIds: new Set(components.map((c) => c.slotId)) },
      { slots, componentSlotIds: new Set(components.filter((c) => c.id !== component.id).map((c) => c.slotId)) },
    )
    if (missing.length === 0) return
    throw new CpqCatalogRuleError(
      'V-OFF-8',
      `The active bundle offering ${offering.name} needs a component in every required slot group; removing this component would leave ${quoteList(missing)} without one. Add another component to the group first, or set the offering to draft`,
      400,
      undefined,
      { reason: 'component_removal', offeringName: offering.name, groups: missing },
    )
  }

  /**
   * XD-223 V-OFF-8 on active bundles (decided 2026-12-01): a slot change that
   * makes a slot group required must not leave an `active` bundle offering of
   * the specification without a component for it. `applyChange` maps the
   * live, active slots of the spec to the slots the write would leave. Draft
   * bundles are not checked; groups already missing before the change are
   * not blamed on it.
   */
  private async assertSlotChangeKeepsActiveBundlesComplete(
    specId: string,
    applyChange: (slots: SlotGroupShape[]) => SlotGroupShape[],
    scope: TenantScope,
    change: { kind: 'require' } | { kind: 'switch_off'; slotName: string },
  ): Promise<void> {
    const offerings = await this.em.find(CpqProductOffering, {
      specId,
      offeringType: 'bundle',
      lifecycleStatus: 'active',
      ...scope,
      deletedAt: null,
    })
    if (offerings.length === 0) return

    const [slots, components] = await Promise.all([
      this.activeSlots(specId, scope),
      this.liveActiveComponents(offerings.map((o) => o.id), scope),
    ])
    const current: SlotGroupShape[] = slots.map((s) => ({
      id: s.id,
      componentGroup: s.componentGroup,
      cardinalityMin: s.cardinalityMin,
      sortOrder: s.sortOrder,
      createdAt: s.createdAt,
    }))
    const next = applyChange(current)

    const affected: Array<{ name: string; missing: string[] }> = []
    for (const offering of offerings) {
      const componentSlotIds = new Set(components.filter((c) => c.offeringId === offering.id).map((c) => c.slotId))
      const missing = newlyMissingRequiredSlotGroups(
        { slots: current, componentSlotIds },
        { slots: next, componentSlotIds },
      )
      if (missing.length > 0) affected.push({ name: offering.name, missing })
    }
    if (affected.length === 0) return

    const missingGroups = [...new Set(affected.flatMap((a) => a.missing))]
    const groups = quoteList(missingGroups)
    const names = affected.map((a) => a.name).join(', ')
    const message =
      change.kind === 'switch_off'
        ? `Switching off slot ${change.slotName} would leave required slot group ${groups} without a component on these active bundle offerings: ${names}. Add a component in another active slot of the group first, or set those offerings to draft`
        : `Required slot group ${groups} would have no component on these active bundle offerings: ${names}. Add the components to those offerings first, set them to draft, or create the slot as optional (cardinalityMin 0) and make it required once the components are in place`
    throw new CpqCatalogRuleError(
      'V-OFF-8',
      message,
      400,
      affected.map((a) => ({
        rule: 'V-OFF-8',
        message: `${a.name}: no component for ${quoteList(a.missing)}`,
        params: { offeringName: a.name, groups: a.missing },
      })),
      change.kind === 'switch_off'
        ? { reason: 'slot_switch_off', slotName: change.slotName, groups: missingGroups, offerings: affected.map((a) => a.name) }
        : { reason: 'slot_required', groups: missingGroups, offerings: affected.map((a) => a.name) },
    )
  }

  /**
   * XD-223 V-OFF-8 (decided 2026-12-01): deleting an offering that is the
   * last component of a required slot group of an `active` bundle offering
   * is refused. The components that point at it would otherwise stay live
   * behind a deleted child. Draft bundles are not checked.
   */
  async assertOfferingRemovalKeepsBundlesComplete(
    offering: { id: string; name: string },
    scope: TenantScope,
  ): Promise<void> {
    const asChild = await this.em.find(CpqOfferingComponent, {
      childOfferingId: offering.id,
      ...scope,
      deletedAt: null,
      isActive: true,
    })
    if (asChild.length === 0) return
    const bundles = await this.em.find(CpqProductOffering, {
      id: { $in: [...new Set(asChild.map((c) => c.offeringId))] },
      offeringType: 'bundle',
      lifecycleStatus: 'active',
      ...scope,
      deletedAt: null,
    })
    if (bundles.length === 0) return

    const specIds = [...new Set(bundles.map((b) => b.specId))]
    const [slots, components] = await Promise.all([
      this.em.find(
        CpqBundleSlot,
        { specId: specIds.length === 1 ? specIds[0] : { $in: specIds }, ...scope, deletedAt: null, isActive: true },
        { orderBy: SLOT_ORDER_BY },
      ),
      this.liveActiveComponents(bundles.map((b) => b.id), scope),
    ])

    const affected: Array<{ name: string; missing: string[] }> = []
    for (const bundle of bundles) {
      const bundleSlots = slots.filter((s) => s.specId === bundle.specId)
      const bundleComponents = components.filter((c) => c.offeringId === bundle.id)
      const missing = newlyMissingRequiredSlotGroups(
        { slots: bundleSlots, componentSlotIds: new Set(bundleComponents.map((c) => c.slotId)) },
        {
          slots: bundleSlots,
          componentSlotIds: new Set(bundleComponents.filter((c) => c.childOfferingId !== offering.id).map((c) => c.slotId)),
        },
      )
      if (missing.length > 0) affected.push({ name: bundle.name, missing })
    }
    if (affected.length === 0) return

    const where = affected.map((a) => `${quoteList(a.missing)} of ${a.name}`).join('; ')
    throw new CpqCatalogRuleError(
      'V-OFF-8',
      `Offering ${offering.name} is the last component of a required slot group of an active bundle offering: ${where}. Add another component to the group first, or set the bundle offering to draft, then delete it`,
      400,
      affected.map((a) => ({
        rule: 'V-OFF-8',
        message: `${a.name}: no component left for ${quoteList(a.missing)}`,
        params: { offeringName: a.name, groups: a.missing },
      })),
      {
        reason: 'offering_removal',
        offeringName: offering.name,
        bundles: affected.map((a) => ({ name: a.name, groups: a.missing })),
      },
    )
  }

  /** Live, active slots of a specification, in canonical slot order. */
  private activeSlots(specId: string, scope: TenantScope): Promise<CpqBundleSlot[]> {
    return this.em.find(
      CpqBundleSlot,
      { specId, ...scope, deletedAt: null, isActive: true },
      { orderBy: SLOT_ORDER_BY },
    )
  }

  /** Live, active components of the given bundle offerings. */
  private liveActiveComponents(offeringIds: string[], scope: TenantScope): Promise<CpqOfferingComponent[]> {
    return this.em.find(CpqOfferingComponent, {
      offeringId: offeringIds.length === 1 ? offeringIds[0] : { $in: offeringIds },
      ...scope,
      deletedAt: null,
      isActive: true,
    })
  }

  async detectCircularReference(
    offeringId: string,
    childOfferingId: string,
    scope: TenantScope,
  ): Promise<boolean> {
    if (offeringId === childOfferingId) return true

    const visited = new Set<string>([offeringId])
    const queue = [childOfferingId]

    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) return true
      visited.add(current)

      const childComponents = await this.em.find(CpqOfferingComponent, {
        offeringId: current,
        ...scope,
        deletedAt: null,
      })

      for (const comp of childComponents) {
        if (comp.childOfferingId === offeringId) return true
        queue.push(comp.childOfferingId)
      }
    }

    return false
  }

  private async detectCircularSlotChain(
    rootSpecId: string,
    targetSpecId: string,
    scope: TenantScope,
  ): Promise<boolean> {
    const visited = new Set<string>([rootSpecId])
    const queue = [targetSpecId]

    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) return true
      visited.add(current)

      const spec = await this.em.findOne(CpqProductSpecification, {
        id: current,
        ...scope,
        deletedAt: null,
      })
      if (!spec || spec.specType !== 'bundle') continue

      const childSlots = await this.em.find(CpqBundleSlot, {
        specId: current,
        ...scope,
        deletedAt: null,
      })

      for (const slot of childSlots) {
        if (slot.targetSpecId === rootSpecId) return true
        queue.push(slot.targetSpecId)
      }
    }

    return false
  }
}
