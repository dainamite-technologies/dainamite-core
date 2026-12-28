import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqProductOffering } from '../data/entities'
import { ACTIVE_LABELS, anyOf, enumLabels, matchingValues, searchAlternatives, textCondition, type SearchColumns } from './listSearch'
import { parseSearchAmounts } from './searchTerm'

const PERCENT_TYPES = ['discount_percent', 'surcharge_percent']

/** The columns of the price rules list, for `?search=`. */
const PRICE_RULE_SEARCH_COLUMNS: SearchColumns = {
  text: ['code', 'name', 'description', 'chargeCodeFilter'],
  jsonText: [
    { field: 'applicabilityCondition', key: 'attribute' },
    { field: 'applicabilityCondition', key: 'value' },
  ],
  ids: ['id', 'productOfferingId'],
  amounts: ['value'],
  labels: [
    {
      field: 'ruleType',
      options: [
        ['discount_percent', 'cpq.priceRules.ruleTypes.discountPercent', 'Discount %'],
        ['discount_absolute', 'cpq.priceRules.ruleTypes.discountAbsolute', 'Discount $'],
        ['surcharge_percent', 'cpq.priceRules.ruleTypes.surchargePercent', 'Surcharge %'],
        ['surcharge_absolute', 'cpq.priceRules.ruleTypes.surchargeAbsolute', 'Surcharge $'],
        ['price_override', 'cpq.priceRules.ruleTypes.priceOverride', 'Override'],
      ],
    },
    { field: 'chargeTypeFilter', options: enumLabels('cpq.priceRules.chargeTypes', ['nrc', 'mrc', 'usage']) },
    { field: 'isActive', options: ACTIVE_LABELS },
  ],
}

/** Offerings one name can match. Far above a real catalog, below the bind limit of one statement. */
const OFFERING_SEARCH_LIMIT = 10_000

/**
 * The where of a price rules search. Besides its own columns the list shows
 * the value with its sign ("10%", "= 500") and the scope: the name of the
 * offering, or "Global" for a rule of every offering.
 */
export async function priceRuleSearch(
  em: EntityManager,
  term: string,
  scope: { organizationId: string; tenantId: string; deletedAt: null },
): Promise<Record<string, unknown>> {
  const alternatives = await searchAlternatives(term, PRICE_RULE_SEARCH_COLUMNS)

  const percent = /^(.+?)\s*%$/.exec(term)
  if (percent) {
    for (const value of parseSearchAmounts(percent[1])) alternatives.push({ value, ruleType: { $in: PERCENT_TYPES } })
  }
  const override = /^=\s*(.+)$/.exec(term)
  if (override) {
    for (const value of parseSearchAmounts(override[1])) alternatives.push({ value, ruleType: 'price_override' })
  }

  const global = await matchingValues(term, [['global', 'cpq.priceRules.scope.global', 'Global']])
  if (global.length > 0) alternatives.push({ productOfferingId: null })
  const offerings = await em.find(
    CpqProductOffering,
    { ...scope, ...textCondition('name', term) },
    { fields: ['id'], orderBy: { createdAt: 'desc' }, limit: OFFERING_SEARCH_LIMIT },
  )
  if (offerings.length > 0) alternatives.push({ productOfferingId: { $in: offerings.map((offering) => offering.id) } })
  return anyOf(alternatives)
}
