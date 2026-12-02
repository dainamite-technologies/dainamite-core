import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CpqProductSpecification,
  CpqProductOffering,
  CpqProductRelationship,
  CpqProductAttribute,
  CpqProductCharge,
  CpqPricingTable,
  CpqPricingTableEntry,
} from '../data/entities'
import { CpqCatalogRuleError, type CatalogRuleErrorDetail } from './catalogRuleError'
import { checkNumberConstraints, checkValueType, isEmptyValue, valuesWithin } from './catalogRuleChecks'

export interface ConstrainedAttribute {
  code: string
  name: string
  attributeType: string
  resolutionTime: string
  isRequired: boolean
  options: Array<{ value: string; label: string }> | null
  constraints: Record<string, unknown> | null
  defaultValue: unknown | null
  helpText: string | null
  dependsOn: Record<string, unknown> | null
}

export type DesignTimeValidationError = CatalogRuleErrorDetail & {
  rule: 'V-OFF-3' | 'V-OFF-4' | 'V-OFF-5'
  attribute: string
}

export interface DesignTimeValidationResult {
  valid: boolean
  errors: DesignTimeValidationError[]
}

/**
 * The values with every boolean attribute that has no value (undefined or
 * null) set to its boolean `defaultValue`, else `false`.
 */
function withBooleanDefaults(
  values: Record<string, unknown>,
  attributes: Array<Pick<CpqProductAttribute, 'code' | 'attributeType' | 'defaultValue'>>,
): Record<string, unknown> {
  const out = { ...values }
  for (const attr of attributes) {
    if (attr.attributeType !== 'boolean') continue
    if (out[attr.code] !== undefined && out[attr.code] !== null) continue
    out[attr.code] = typeof attr.defaultValue === 'boolean' ? attr.defaultValue : false
  }
  return out
}

export class DefaultCpqProductService {
  private em: EntityManager

  constructor(em: EntityManager) {
    this.em = em
  }

  /**
   * Load a specification with all related entities: attributes, offerings, and relationships.
   */
  async getSpecificationWithDetails(params: {
    specId: string
    organizationId: string
    tenantId: string
  }) {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }

    const spec = await this.em.findOne(CpqProductSpecification, { id: params.specId, ...scope })
    if (!spec) return null

    const [attributes, offerings, outgoingRelationships, incomingRelationships] = await Promise.all([
      this.em.find(CpqProductAttribute, { specId: spec.id, ...scope }, { orderBy: { sortOrder: 'asc' } }),
      this.em.find(CpqProductOffering, { specId: spec.id, ...scope }, { orderBy: { createdAt: 'asc' } }),
      this.em.find(CpqProductRelationship, { sourceSpecId: spec.id, ...scope }),
      this.em.find(CpqProductRelationship, { targetSpecId: spec.id, ...scope }),
    ])

    return {
      ...spec,
      attributes,
      offerings,
      relationships: {
        outgoing: outgoingRelationships,
        incoming: incomingRelationships,
      },
    }
  }

  /**
   * Load an offering with its spec and charges.
   */
  async getOfferingWithDetails(params: {
    offeringId: string
    organizationId: string
    tenantId: string
  }) {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }

    const offering = await this.em.findOne(CpqProductOffering, { id: params.offeringId, ...scope })
    if (!offering) return null

    const [spec, charges] = await Promise.all([
      this.em.findOne(CpqProductSpecification, { id: offering.specId, ...scope }),
      this.em.find(CpqProductCharge, { offeringId: offering.id, ...scope }, { orderBy: { sortOrder: 'asc' } }),
    ])

    return {
      ...offering,
      specification: spec,
      charges,
    }
  }

  /**
   * Get constrained attributes for a specification, applying dependency rules
   * and merging design-time values from an offering if provided.
   */
  async getConstrainedAttributes(params: {
    specId: string
    organizationId: string
    tenantId: string
    currentConfig: Record<string, unknown>
    offeringId?: string
  }): Promise<ConstrainedAttribute[]> {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }

    const attributes = await this.em.find(
      CpqProductAttribute,
      { specId: params.specId, ...scope },
      { orderBy: { sortOrder: 'asc' } },
    )

    // If an offering is specified, merge its design-time values into the evaluation context
    let evaluationContext = { ...params.currentConfig }
    if (params.offeringId) {
      const offering = await this.em.findOne(CpqProductOffering, { id: params.offeringId, ...scope })
      if (offering?.designTimeValues) {
        evaluationContext = { ...offering.designTimeValues, ...evaluationContext }
      }
    }

    const results: ConstrainedAttribute[] = []

    for (const attr of attributes) {
      let resolvedOptions = attr.options ?? null

      // Resolve dynamic options from pricing table if options are null and dynamicOptionsSource is configured
      if (!resolvedOptions && attr.constraints) {
        const dyn = (attr.constraints as Record<string, unknown>).dynamicOptionsSource as {
          type?: string
          tableCode?: string
          dimensionKey?: string
          filterByDimension?: Record<string, string>
        } | undefined

        if (dyn?.type === 'pricing_table' && dyn.tableCode && dyn.dimensionKey) {
          resolvedOptions = await this.resolveDynamicOptions(
            { tableCode: dyn.tableCode, dimensionKey: dyn.dimensionKey, filterByDimension: dyn.filterByDimension },
            evaluationContext,
            scope,
          )
        }
      }

      // Apply dependency rules if present
      if (attr.dependsOn && resolvedOptions) {
        resolvedOptions = this.applyDependencyRules(attr.dependsOn, resolvedOptions, evaluationContext)
      }

      results.push({
        code: attr.code,
        name: attr.name,
        attributeType: attr.attributeType,
        resolutionTime: attr.resolutionTime,
        isRequired: attr.isRequired,
        options: resolvedOptions,
        constraints: attr.constraints ?? null,
        defaultValue: attr.defaultValue ?? null,
        helpText: attr.helpText ?? null,
        dependsOn: attr.dependsOn ?? null,
      })
    }

    return results
  }

  /**
   * Validate design-time values against a specification's active design-time
   * attributes (XD-187):
   *
   * - V-OFF-3: every required design-time attribute has a value
   * - V-OFF-4: each value matches its attribute type (number, boolean, text,
   *   reference, select / enum / multi-select options) and the number
   *   constraints `min` / `max` / `step`; options come from the attribute or
   *   from its `dynamicOptionsSource` pricing table
   * - V-OFF-5: a `filter_options` dependency on another design-time value is
   *   satisfied (the value is among the options its matching rule allows)
   *
   * Keys that are not design-time attributes are left alone: offerings may
   * carry extra values (the Puffin seeds store plan figures there).
   *
   * A boolean attribute without a value counts as its boolean `defaultValue`,
   * else `false`, never as missing: the offering editors write a boolean only
   * when its checkbox is toggled, so an unchecked box sends no key.
   */
  async validateDesignTimeValues(params: {
    specId: string
    organizationId: string
    tenantId: string
    values: Record<string, unknown>
  }): Promise<DesignTimeValidationResult> {
    const scope = { organizationId: params.organizationId, tenantId: params.tenantId, deletedAt: null }

    const designTimeAttrs = await this.em.find(CpqProductAttribute, {
      specId: params.specId,
      resolutionTime: 'design_time',
      isActive: true,
      ...scope,
    })

    const errors: DesignTimeValidationError[] = []
    const values = withBooleanDefaults(params.values, designTimeAttrs)

    for (const attr of designTimeAttrs) {
      const value = values[attr.code]

      if (isEmptyValue(value)) {
        if (attr.isRequired) {
          errors.push({
            rule: 'V-OFF-3',
            attribute: attr.code,
            message: `${attr.name} is required`,
            params: { check: 'required', attributeName: attr.name },
          })
        }
        continue
      }

      const valueFailure = checkValueType(attr, value) ?? checkNumberConstraints(attr, value)
      if (valueFailure) {
        errors.push({ rule: 'V-OFF-4', attribute: attr.code, message: valueFailure.message, params: valueFailure.params })
        continue
      }

      const options = await this.resolveDesignTimeOptions(attr, values, scope)
      if (options.length > 0 && !valuesWithin(value, options)) {
        errors.push({
          rule: 'V-OFF-4',
          attribute: attr.code,
          message: `${attr.name} must be one of: ${options.join(', ')}`,
          params: { check: 'options', attributeName: attr.name, options },
        })
        continue
      }

      const allowedByDependency = this.dependencyAllowedOptions(attr.dependsOn, values)
      if (allowedByDependency && !valuesWithin(value, allowedByDependency.options)) {
        errors.push({
          rule: 'V-OFF-5',
          attribute: attr.code,
          message: `${attr.name} must be one of: ${allowedByDependency.options.join(', ')} when ${allowedByDependency.parentCode} is ${String(values[allowedByDependency.parentCode])}`,
          params: {
            check: 'dependency',
            attributeName: attr.name,
            options: allowedByDependency.options,
            parentCode: allowedByDependency.parentCode,
            parentValue: String(values[allowedByDependency.parentCode]),
          },
        })
      }
    }

    return { valid: errors.length === 0, errors }
  }

  /**
   * Throws V-OFF-3 / V-OFF-4 / V-OFF-5 when the design-time values do not fit
   * the specification. The error code is the first violation's rule; every
   * violation is listed in `details`.
   */
  async assertDesignTimeValues(params: {
    specId: string
    organizationId: string
    tenantId: string
    values: Record<string, unknown>
  }): Promise<void> {
    const result = await this.validateDesignTimeValues(params)
    if (result.valid) return
    const [first] = result.errors
    throw new CpqCatalogRuleError(
      first.rule,
      result.errors.map((e) => e.message).join('; '),
      400,
      result.errors,
    )
  }

  /** Static options of an attribute, or the ones its `dynamicOptionsSource` resolves to. */
  private async resolveDesignTimeOptions(
    attr: CpqProductAttribute,
    context: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; deletedAt: null },
  ): Promise<string[]> {
    if (attr.options && attr.options.length > 0) return attr.options.map((o) => o.value)
    const dyn = (attr.constraints as Record<string, unknown> | null | undefined)?.dynamicOptionsSource as
      | { type?: string; tableCode?: string; dimensionKey?: string; filterByDimension?: Record<string, string> }
      | undefined
    if (dyn?.type !== 'pricing_table' || !dyn.tableCode || !dyn.dimensionKey) return []
    const resolved = await this.resolveDynamicOptions(
      { tableCode: dyn.tableCode, dimensionKey: dyn.dimensionKey, filterByDimension: dyn.filterByDimension },
      context,
      scope,
    )
    return resolved.map((o) => o.value)
  }

  /**
   * The options a `filter_options` dependency allows for the current value of
   * its parent attribute, or null when no rule applies (no dependency, parent
   * not set, no matching rule). Other effects are not evaluated anywhere in
   * CPQ yet, so they are not enforced here either.
   */
  private dependencyAllowedOptions(
    dependsOn: Record<string, unknown> | null | undefined,
    context: Record<string, unknown>,
  ): { parentCode: string; options: string[] } | null {
    const dep = dependsOn as {
      attributeCode?: string
      effect?: string
      rules?: Array<{ when?: { operator?: string; value?: string | string[] }; then?: { options?: string[] } }>
    } | null | undefined
    if (!dep?.attributeCode || dep.effect !== 'filter_options' || !Array.isArray(dep.rules)) return null
    const parentValue = context[dep.attributeCode]
    if (isEmptyValue(parentValue)) return null
    for (const rule of dep.rules) {
      if (!rule.when || !Array.isArray(rule.then?.options)) continue
      if (this.evaluateCondition(rule.when, parentValue)) {
        return { parentCode: dep.attributeCode, options: rule.then.options }
      }
    }
    return null
  }

  /**
   * Resolve dynamic options from a pricing table by querying unique dimension values.
   */
  private async resolveDynamicOptions(
    source: { tableCode: string; dimensionKey: string; filterByDimension?: Record<string, string> },
    context: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; deletedAt: null },
  ): Promise<Array<{ value: string; label: string }>> {
    // Same rule as the price engine (xd-186 G-PT-7): a soft-deleted or
    // inactive table supplies no options.
    const table = await this.em.findOne(CpqPricingTable, { code: source.tableCode, ...scope, isActive: true })
    if (!table) return []

    const entries = await this.em.find(CpqPricingTableEntry, {
      pricingTableId: table.id,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })

    // Filter entries by dimension filters (resolve $variable references from context)
    let filtered = entries
    if (source.filterByDimension) {
      for (const [dimKey, dimValue] of Object.entries(source.filterByDimension)) {
        const resolvedValue = dimValue.startsWith('$')
          ? context[dimValue.slice(1)]
          : dimValue
        if (resolvedValue === undefined || resolvedValue === null || resolvedValue === '') continue
        filtered = filtered.filter((e) => {
          const dims = e.dimensionValues as Record<string, unknown>
          return dims?.[dimKey] === resolvedValue
        })
      }
    }

    // Extract unique values for the target dimension key
    const uniqueValues = new Set<string>()
    for (const entry of filtered) {
      const dims = entry.dimensionValues as Record<string, unknown>
      const val = dims?.[source.dimensionKey]
      if (typeof val === 'string' && val) uniqueValues.add(val)
    }

    return Array.from(uniqueValues).sort().map((v) => ({ value: v, label: v }))
  }

  /**
   * Apply dependency rules to filter attribute options based on evaluation context.
   */
  private applyDependencyRules(
    dependsOn: Record<string, unknown>,
    options: Array<{ value: string; label: string }>,
    context: Record<string, unknown>,
  ): Array<{ value: string; label: string }> {
    const dep = dependsOn as {
      attributeCode?: string
      effect?: string
      rules?: Array<{
        when?: { operator?: string; value?: string | string[] }
        then?: { options?: string[]; value?: unknown; state?: boolean }
      }>
    }

    if (!dep.attributeCode || !dep.rules || dep.effect !== 'filter_options') {
      return options
    }

    const parentValue = context[dep.attributeCode]
    if (parentValue === undefined || parentValue === null) return options

    for (const rule of dep.rules) {
      if (!rule.when || !rule.then?.options) continue

      const matched = this.evaluateCondition(rule.when, parentValue)
      if (matched) {
        const allowedValues = new Set(rule.then.options)
        return options.filter((opt) => allowedValues.has(opt.value))
      }
    }

    return options
  }

  private evaluateCondition(
    when: { operator?: string; value?: string | string[] },
    actualValue: unknown,
  ): boolean {
    const { operator, value } = when
    switch (operator) {
      case 'eq':
        return actualValue === value
      case 'neq':
        return actualValue !== value
      case 'in':
        return Array.isArray(value) && value.includes(String(actualValue))
      case 'not_in':
        return Array.isArray(value) && !value.includes(String(actualValue))
      case 'any':
        return true
      default:
        return false
    }
  }
}
