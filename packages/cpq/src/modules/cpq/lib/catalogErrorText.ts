/**
 * Translated text for catalog rule refusals shown in the backoffice: the
 * specification, offering, relationship, bundle slot and bundle component
 * writes (XD-187 V-REL-1..5, V-OFF-2..7, `SPEC_IN_USE`; XD-223 V-OFF-8,
 * V-SPEC-5, `SLOT_HAS_COMPONENTS`; plus `RELATIONSHIP_EXISTS`,
 * `SPEC_NOT_FOUND`, `CHILD_OFFERING_NOT_FOUND` and `CATALOG_BUSY`).
 *
 * The server answers `{ error, code, params?, details? }`: `error` stays
 * English for API and AI callers, `code` + `params` (and `details[].params`
 * for V-OFF-3..5) carry the names and numbers behind it
 * (`api/_helpers/catalogRuleErrors.ts`). This helper maps a known code to a
 * dictionary key and falls back to the server's `error` text for anything
 * else (an unknown code, an older server without `params`), so the operator
 * always sees something. Translations carry no rule code in front (the
 * operator reads the sentence; the English `error` keeps the code for API and
 * AI callers), while the fallbacks show the server text as it is.
 *
 * Keys are literal (the i18n guard in `__tests__/i18n/sourceScan.ts` only
 * sees literal keys) and avoid plural forms: counts read "offerings (3)".
 *
 * Client-safe and pure: the caller passes its `t` (from `useT()`).
 */
import type { TranslateText } from './quoteErrorText'
import {
  ATTRIBUTE_FLAGS_NOT_SUPPORTED,
  ATTRIBUTE_VALUE_TAKEN,
  FULFILLMENT_TIME_NOT_ASSETIZABLE,
  FULFILLMENT_VALUE_INVALID,
  FULFILLMENT_VALUE_REQUIRED,
} from './fulfillmentAttributes'

type Params = Record<string, unknown>

function isRecord(value: unknown): value is Params {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function names(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const list = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return list.length === value.length ? list : null
}

/** `"a", "b"` with the locale's quotation marks. */
function quotedList(t: TranslateText, list: string[]): string {
  return list.map((name) => t('cpq.catalogErrors.quoted', '"{name}"', { name })).join(', ')
}

/** `a, b` plus `+N` when the server listed fewer names than the count. */
function nameList(list: string[], total: number): string {
  const shown = list.join(', ')
  const rest = total - list.length
  if (rest <= 0) return shown
  return shown ? `${shown}, +${rest}` : `+${rest}`
}

/** A relationship type as the relationship editor labels it. */
function relationshipTypeLabel(t: TranslateText, type: string): string {
  switch (type) {
    case 'requires':
      return t('cpq.specifications.relationships.type.requires', 'Requires')
    case 'excludes':
      return t('cpq.specifications.relationships.type.excludes', 'Excludes')
    case 'parent_child':
      return t('cpq.specifications.relationships.type.parentChild', 'Parent / Child')
    default:
      return type
  }
}

/** An offering type as the offering editor labels it. */
function offeringTypeLabel(t: TranslateText, type: string): string {
  switch (type) {
    case 'bundle':
      return t('cpq.offerings.type.bundle', 'Bundle')
    case 'simple':
      return t('cpq.offerings.type.simple', 'Simple')
    default:
      return type
  }
}

/** A specification type as the specification editor labels it. */
function specTypeLabel(t: TranslateText, type: string): string {
  switch (type) {
    case 'bundle':
      return t('cpq.specifications.type.bundle', 'Bundle')
    case 'simple':
      return t('cpq.specifications.type.simple', 'Simple')
    default:
      return type
  }
}

/** The pair of specification names (V-REL-2, V-REL-3, RELATIONSHIP_EXISTS), or null. */
function specPair(params: Params): { sourceSpec: string; targetSpec: string } | null {
  const sourceSpec = text(params.sourceSpec)
  const targetSpec = text(params.targetSpec)
  return sourceSpec && targetSpec ? { sourceSpec, targetSpec } : null
}

/** One V-OFF-3..5 detail (a design-time attribute), or null when its params are not understood. */
export function designTimeDetailText(t: TranslateText, detail: unknown): string | null {
  if (!isRecord(detail) || !isRecord(detail.params)) return null
  const params = detail.params
  const attributeName = text(params.attributeName)
  if (!attributeName) return null
  switch (params.check) {
    case 'required':
      return t('cpq.catalogErrors.vOff3', '"{attributeName}" is required', { attributeName })
    case 'number':
      return t('cpq.catalogErrors.vOff4.number', '"{attributeName}" must be a number', { attributeName })
    case 'boolean':
      return t('cpq.catalogErrors.vOff4.boolean', '"{attributeName}" must be yes or no', { attributeName })
    case 'list':
      return t('cpq.catalogErrors.vOff4.list', '"{attributeName}" must be a list of option values', { attributeName })
    case 'text':
      return t('cpq.catalogErrors.vOff4.text', '"{attributeName}" must be a text value', { attributeName })
    case 'min': {
      const min = count(params.min)
      return min === null ? null : t('cpq.catalogErrors.vOff4.min', '"{attributeName}" must be at least {min}', { attributeName, min })
    }
    case 'max': {
      const max = count(params.max)
      return max === null ? null : t('cpq.catalogErrors.vOff4.max', '"{attributeName}" must be at most {max}', { attributeName, max })
    }
    case 'step': {
      const step = count(params.step)
      return step === null ? null : t('cpq.catalogErrors.vOff4.step', '"{attributeName}" must be in increments of {step}', { attributeName, step })
    }
    case 'options': {
      const options = names(params.options)
      return options === null
        ? null
        : t('cpq.catalogErrors.vOff4.options', '"{attributeName}" must be one of: {options}', { attributeName, options: options.join(', ') })
    }
    case 'dependency': {
      const options = names(params.options)
      const parentCode = text(params.parentCode)
      const parentValue = typeof params.parentValue === 'string' ? params.parentValue : null
      if (options === null || !parentCode || parentValue === null) return null
      return t(
        'cpq.catalogErrors.vOff5',
        '"{attributeName}" must be one of: {options} when {parentCode} is {parentValue}',
        { attributeName, options: options.join(', '), parentCode, parentValue },
      )
    }
    default:
      return null
  }
}

/** V-OFF-3..5: every attribute detail, each translated or kept as `<rule>: <server message>`. */
function designTimeText(t: TranslateText, details: unknown): string | null {
  if (!Array.isArray(details) || details.length === 0) return null
  return details
    .map((detail) => {
      const translated = designTimeDetailText(t, detail)
      if (translated) return translated
      const rule = isRecord(detail) ? text(detail.rule) : null
      const message = isRecord(detail) ? text(detail.message) : null
      return rule && message ? `${rule}: ${message}` : message ?? ''
    })
    .filter((line) => line.length > 0)
    .join('; ')
}

function vOff8Text(t: TranslateText, params: Params): string | null {
  const groups = names(params.groups)
  switch (params.reason) {
    case 'activation':
      return groups
        ? t(
            'cpq.catalogErrors.vOff8.activation',
            'A bundle offering can be active only when every required slot group has a component; missing: {groups}',
            { groups: quotedList(t, groups) },
          )
        : null
    case 'component_removal': {
      const offeringName = text(params.offeringName)
      return groups && offeringName
        ? t(
            'cpq.catalogErrors.vOff8.componentRemoval',
            'The active bundle offering "{offeringName}" needs a component in every required slot group; removing this component would leave {groups} without one. Add another component to the group first, or set the offering to draft',
            { offeringName, groups: quotedList(t, groups) },
          )
        : null
    }
    case 'slot_required': {
      const offerings = names(params.offerings)
      return groups && offerings
        ? t(
            'cpq.catalogErrors.vOff8.slotRequired',
            'Required slot group {groups} would have no component on these active bundle offerings: {offerings}. Add the components to those offerings first, set them to draft, or create the slot as optional (minimum 0) and make it required once the components are in place',
            { groups: quotedList(t, groups), offerings: offerings.join(', ') },
          )
        : null
    }
    case 'slot_switch_off': {
      const offerings = names(params.offerings)
      const slotName = text(params.slotName)
      return groups && offerings && slotName
        ? t(
            'cpq.catalogErrors.vOff8.slotSwitchOff',
            'Switching off slot "{slotName}" would leave required slot group {groups} without a component on these active bundle offerings: {offerings}. Add a component in another active slot of the group first, or set those offerings to draft',
            { slotName, groups: quotedList(t, groups), offerings: offerings.join(', ') },
          )
        : null
    }
    case 'slot_delete': {
      const offerings = names(params.offerings)
      const slotName = text(params.slotName)
      return groups && offerings && slotName
        ? t(
            'cpq.catalogErrors.vOff8.slotDelete',
            'Deleting slot "{slotName}" would leave required slot group {groups} without a component on these active bundle offerings: {offerings}. Add the components to those offerings first, or set them to draft',
            { slotName, groups: quotedList(t, groups), offerings: offerings.join(', ') },
          )
        : null
    }
    case 'offering_removal': {
      const offeringName = text(params.offeringName)
      const bundles = Array.isArray(params.bundles) ? params.bundles : null
      if (!offeringName || !bundles || bundles.length === 0) return null
      const where: string[] = []
      for (const bundle of bundles) {
        const bundleName = isRecord(bundle) ? text(bundle.name) : null
        const bundleGroups = isRecord(bundle) ? names(bundle.groups) : null
        if (!bundleName || !bundleGroups) return null
        where.push(
          t('cpq.catalogErrors.vOff8.groupsOfBundle', '{groups} of "{bundle}"', {
            groups: quotedList(t, bundleGroups),
            bundle: bundleName,
          }),
        )
      }
      return t(
        'cpq.catalogErrors.vOff8.offeringRemoval',
        'Offering "{offeringName}" is the last component of a required slot group of an active bundle offering: {where}. Add another component to the group first, or set the bundle offering to draft, then delete it',
        { offeringName, where: where.join('; ') },
      )
    }
    default:
      return null
  }
}

/** What uses a specification (V-SPEC-5, SPEC_IN_USE): one part per kind with a count above zero, or null. */
function specUses(t: TranslateText, params: Params): string[] | null {
  const offeringCount = count(params.offeringCount)
  const slotCount = count(params.slotCount)
  const targetingSlotCount = count(params.targetingSlotCount)
  if (offeringCount === null || slotCount === null || targetingSlotCount === null) return null
  const uses: string[] = []
  if (offeringCount > 0) {
    uses.push(
      t('cpq.catalogErrors.vSpec5.offerings', 'offerings ({count}): {names}', {
        count: offeringCount,
        names: nameList(names(params.offerings) ?? [], offeringCount),
      }),
    )
  }
  if (slotCount > 0) {
    uses.push(
      t('cpq.catalogErrors.vSpec5.slots', 'own bundle slots ({count}): {names}', {
        count: slotCount,
        names: nameList(names(params.slots) ?? [], slotCount),
      }),
    )
  }
  if (targetingSlotCount > 0) {
    const bundleNames = names(params.bundles) ?? []
    uses.push(
      t('cpq.catalogErrors.vSpec5.bundles', 'slots of other bundles ({count}) in: {names}', {
        count: targetingSlotCount,
        names: bundleNames.join(', ') || '-',
      }),
    )
  }
  return uses
}

function vSpec5Text(t: TranslateText, params: Params): string | null {
  const uses = specUses(t, params)
  if (!uses) return null
  return t(
    'cpq.catalogErrors.vSpec5.inUse',
    'The specification type cannot be changed while the specification is in use: {uses}',
    { uses: uses.join('; ') },
  )
}

function specInUseText(t: TranslateText, params: Params): string | null {
  const uses = specUses(t, params)
  const inventoryCount = count(params.inventoryCount)
  if (!uses || inventoryCount === null) return null
  if (inventoryCount > 0) {
    uses.push(t('cpq.catalogErrors.specInUse.inventory', 'active inventory items ({count})', { count: inventoryCount }))
  }
  if (uses.length === 0) return null
  return t('cpq.catalogErrors.specInUse.delete', 'The specification cannot be deleted while it is in use: {uses}', {
    uses: uses.join('; '),
  })
}

function slotHasComponentsText(t: TranslateText, params: Params): string | null {
  const slotName = text(params.slotName)
  const componentCount = count(params.componentCount)
  const childOfferingCount = count(params.childOfferingCount)
  const offeringCount = count(params.offeringCount)
  const components = names(params.components)
  const offerings = names(params.offerings)
  if (!slotName || componentCount === null || childOfferingCount === null || offeringCount === null || !components || !offerings) {
    return null
  }
  return t(
    'cpq.catalogErrors.slotHasComponents',
    'Slot "{slotName}" cannot be deleted: it still holds active components ({count}): {components}, in the bundle offerings {offerings}. Remove those components first, or switch the slot off instead',
    {
      slotName,
      count: componentCount,
      components: nameList(components, childOfferingCount),
      offerings: nameList(offerings, offeringCount),
    },
  )
}

/**
 * Device details captured at installation (spec 2026-12-10 UC-C2): the asset
 * capture refusals (activation, asset update) and the attribute rules.
 */
function fulfillmentText(t: TranslateText, code: string, params: Params): string | null {
  switch (code) {
    case ATTRIBUTE_VALUE_TAKEN: {
      const attributeName = text(params.attributeName)
      const value = text(params.value)
      if (!attributeName || !value) return null
      const assetCode = text(params.assetCode)
      const subscriptionCode = text(params.subscriptionCode)
      if (assetCode && subscriptionCode) {
        return t(
          'cpq.fulfillment.errors.valueTakenOnSubscription',
          '{attributeName} "{value}" is already installed: device {assetCode} on subscription {subscriptionCode} ({subscriptionName}).',
          { attributeName, value, assetCode, subscriptionCode, subscriptionName: text(params.subscriptionName) ?? subscriptionCode },
        )
      }
      if (assetCode) {
        return t('cpq.fulfillment.errors.valueTakenByAsset', '{attributeName} "{value}" is already installed: device {assetCode}.', {
          attributeName,
          value,
          assetCode,
        })
      }
      return t('cpq.fulfillment.errors.valueTaken', '{attributeName} "{value}" is already installed on another device.', { attributeName, value })
    }
    case FULFILLMENT_VALUE_REQUIRED: {
      const attributeName = text(params.attributeName)
      const assetName = text(params.assetName)
      return attributeName && assetName
        ? t('cpq.fulfillment.errors.required', '"{attributeName}" is required for the device "{assetName}".', { attributeName, assetName })
        : null
    }
    case FULFILLMENT_VALUE_INVALID:
      if (params.reason === 'check') return designTimeDetailText(t, { params })
      if (params.reason === 'not_asset_line') {
        return t('cpq.fulfillment.errors.notAssetLine', 'Device details were sent for an order line that does not create a device.')
      }
      if (params.reason === 'not_fulfillment_attribute') {
        const attributeKey = text(params.attributeKey)
        return attributeKey
          ? t('cpq.fulfillment.errors.notFulfillmentAttribute', '"{attributeKey}" is not a device detail of this device; only details captured at installation can be changed.', { attributeKey })
          : null
      }
      return null
    case FULFILLMENT_TIME_NOT_ASSETIZABLE: {
      const specName = text(params.specName)
      return specName
        ? t('cpq.fulfillment.errors.notAssetizable', 'Installation attributes need an assetizable specification; "{specName}" creates no devices.', { specName })
        : t('cpq.fulfillment.errors.notAssetizableGeneric', 'Installation attributes need an assetizable specification.')
    }
    case ATTRIBUTE_FLAGS_NOT_SUPPORTED:
      if (params.reason === 'not_fulfillment_time') {
        return t('cpq.fulfillment.errors.flagsNeedFulfillmentTime', 'Unique and searchable apply only to installation attributes.')
      }
      if (params.reason === 'attribute_type') {
        return t('cpq.fulfillment.errors.flagsAttributeType', 'Unique and searchable need a text, number, select or reference attribute.')
      }
      return null
    default:
      return null
  }
}

/** The translated refusal, or null when the code or its params are not understood. */
function translatedCatalogError(t: TranslateText, code: string, params: Params, details: unknown): string | null {
  switch (code) {
    case 'V-REL-1':
      return t('cpq.catalogErrors.vRel1', 'Source and target must be different specifications')
    case 'V-REL-2': {
      const pair = specPair(params)
      return pair
        ? t('cpq.catalogErrors.vRel2', 'A parent / child relationship from "{sourceSpec}" to "{targetSpec}" would create a circular chain', pair)
        : null
    }
    case 'V-REL-3': {
      const pair = specPair(params)
      const relationshipType = text(params.relationshipType)
      const existingType = text(params.existingType)
      if (!pair || !relationshipType || !existingType) return null
      return t(
        'cpq.catalogErrors.vRel3',
        'A "{relationshipType}" relationship between "{sourceSpec}" and "{targetSpec}" conflicts with their existing "{existingType}" relationship',
        {
          ...pair,
          relationshipType: relationshipTypeLabel(t, relationshipType),
          existingType: relationshipTypeLabel(t, existingType),
        },
      )
    }
    case 'V-REL-4': {
      const cardinalityMin = count(params.cardinalityMin)
      return cardinalityMin === null
        ? null
        : t('cpq.catalogErrors.vRel4', 'The minimum cardinality must be 0 or more (given: {cardinalityMin})', { cardinalityMin })
    }
    case 'V-REL-5': {
      const cardinalityMin = count(params.cardinalityMin)
      const cardinalityMax = count(params.cardinalityMax)
      if (cardinalityMin === null || cardinalityMax === null) return null
      return t(
        'cpq.catalogErrors.vRel5',
        'The maximum cardinality ({cardinalityMax}) cannot be lower than the minimum ({cardinalityMin})',
        { cardinalityMin, cardinalityMax },
      )
    }
    case 'RELATIONSHIP_EXISTS': {
      const pair = specPair(params)
      const relationshipType = text(params.relationshipType)
      if (!pair || !relationshipType) {
        return t('cpq.catalogErrors.relationshipExistsGeneric', 'A relationship of this type between these specifications already exists')
      }
      return t(
        'cpq.catalogErrors.relationshipExists',
        'A "{relationshipType}" relationship from "{sourceSpec}" to "{targetSpec}" already exists',
        { ...pair, relationshipType: relationshipTypeLabel(t, relationshipType) },
      )
    }
    case 'SPEC_NOT_FOUND':
      if (params.side === 'source') return t('cpq.catalogErrors.specNotFound.source', 'The source specification was not found')
      if (params.side === 'target') return t('cpq.catalogErrors.specNotFound.target', 'The target specification was not found')
      return null
    case 'V-OFF-2': {
      const specName = text(params.specName)
      const specCode = text(params.specCode)
      if (!specName || !specCode) return null
      if (params.reason === 'inactive') {
        return t('cpq.catalogErrors.vOff2.inactive', 'Specification "{specName}" ({specCode}) is switched off; offerings need an active specification', { specName, specCode })
      }
      if (params.reason === 'deprecated') {
        return t('cpq.catalogErrors.vOff2.deprecated', 'Specification "{specName}" ({specCode}) is deprecated; offerings need an active specification', { specName, specCode })
      }
      return null
    }
    case 'V-OFF-3':
    case 'V-OFF-4':
    case 'V-OFF-5':
      return designTimeText(t, details)
    case 'V-OFF-6':
      return t('cpq.catalogErrors.vOff6', "The channel offer must be an offer of the specification's catalog product")
    case 'V-OFF-7': {
      const offeringType = text(params.offeringType)
      const specType = text(params.specType)
      return offeringType && specType
        ? t('cpq.catalogErrors.vOff7', 'The offering type "{offeringType}" must match the specification type "{specType}"', {
            offeringType: offeringTypeLabel(t, offeringType),
            specType: specTypeLabel(t, specType),
          })
        : null
    }
    case 'V-OFF-8':
      return vOff8Text(t, params)
    case 'V-SPEC-5':
      return vSpec5Text(t, params)
    case 'SPEC_IN_USE':
      return specInUseText(t, params)
    case 'SLOT_HAS_COMPONENTS':
      return slotHasComponentsText(t, params)
    case 'CHILD_OFFERING_NOT_FOUND':
      return t('cpq.catalogErrors.childOfferingNotFound', 'The child offering does not exist or was deleted')
    case 'CATALOG_BUSY':
      return t('cpq.catalogErrors.catalogBusy', 'The bundle specification changed while this change waited for it; try again')
    default:
      return fulfillmentText(t, code, params)
  }
}

/**
 * The translated refusal of a known catalog rule code, or null for anything
 * else (no code, an unknown code, params not understood). For callers that
 * have their own generic message, such as the list-page delete action.
 */
export function knownCatalogErrorText(t: TranslateText, body: unknown): string | null {
  const json = isRecord(body) ? body : {}
  const code = text(json.code)
  if (!code) return null
  return translatedCatalogError(t, code, isRecord(json.params) ? json.params : {}, json.details)
}

/**
 * The text to show for a refused catalog write: the translated refusal for a
 * known code, else the server's `error`, else `fallback` (for example
 * "Failed to save slot").
 */
export function catalogErrorText(t: TranslateText, body: unknown, fallback: string): string {
  const json = isRecord(body) ? body : {}
  const code = text(json.code)
  if (code) {
    const translated = translatedCatalogError(t, code, isRecord(json.params) ? json.params : {}, json.details)
    if (translated) return translated
  }
  return text(json.error) ?? fallback
}

/** Reads a refused response's JSON and returns `catalogErrorText`; a body that is not JSON falls back. */
export async function catalogResponseErrorText(t: TranslateText, response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => null)
  return catalogErrorText(t, body, fallback)
}
