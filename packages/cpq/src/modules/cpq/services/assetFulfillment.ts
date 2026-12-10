import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CpqAssetAttributeValue,
  CpqInventoryAsset,
  CpqInventorySubscription,
  CpqProductAttribute,
  CpqProductSpecification,
} from '../data/entities'
import { CpqCatalogRuleError, type CatalogRuleParams } from './catalogRuleError'
import { checkNumberConstraints, checkValueType, valuesWithin } from './catalogRuleChecks'
import { LIVE_ASSET_STATUSES, type TenantScope } from './types'
import { isSameJsonValue } from '../lib/jsonEquality'
import {
  ATTRIBUTE_FLAGS_NOT_SUPPORTED,
  ATTRIBUTE_VALUE_TAKEN,
  FULFILLMENT_TIME,
  FULFILLMENT_TIME_NOT_ASSETIZABLE,
  FULFILLMENT_VALUE_INVALID,
  FULFILLMENT_VALUE_REQUIRED,
  INDEXABLE_ATTRIBUTE_TYPES,
  isBlankValue,
  normalizeAttributeValue,
} from '../lib/fulfillmentAttributes'

/**
 * Device details captured at installation (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C2, rules 6-9).
 *
 * The values live in the asset's `configuration` next to the design-time and
 * run-time values copied at sale (CD5); only fulfillment-time keys can be
 * written here. Unique and searchable attributes are also indexed in
 * `CpqAssetAttributeValue`.
 *
 * Uniqueness (rule 9) is "one live asset per value and attribute code in the
 * organization": a check-then-write rule, so every claim takes a
 * transaction-scoped advisory lock per claimed value, in sorted order, before
 * the check reads anything (lesson 2026-12-02); the partial unique index is
 * the final guard. A value held by an asset that is no longer live (returned,
 * cancelled, deleted) is free: the claim releases its row.
 */

export type FulfillmentAttribute = Pick<
  CpqProductAttribute,
  'code' | 'name' | 'attributeType' | 'options' | 'constraints' | 'isRequired' | 'isUnique' | 'isSearchable'
>

/** One value that changes on the asset. `value` undefined = cleared. */
export type FulfillmentChange = {
  attribute: FulfillmentAttribute
  previous: unknown
  value: unknown
}

export type FulfillmentPlan = {
  /** The asset's configuration after the capture. */
  configuration: Record<string, unknown>
  changes: FulfillmentChange[]
}

const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))'

/** Active fulfillment-time attributes of a specification, in display order. */
export async function loadFulfillmentAttributes(
  em: EntityManager,
  specId: string | null | undefined,
  scope: TenantScope,
): Promise<CpqProductAttribute[]> {
  if (!specId) return []
  return em.find(
    CpqProductAttribute,
    {
      specId,
      resolutionTime: FULFILLMENT_TIME,
      isActive: true,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    { orderBy: { sortOrder: 'asc' } },
  )
}

function invalid(message: string, params: CatalogRuleParams): CpqCatalogRuleError {
  return new CpqCatalogRuleError(FULFILLMENT_VALUE_INVALID, message, 422, undefined, params)
}

function required(attribute: FulfillmentAttribute, assetName: string, orderLineId?: string): CpqCatalogRuleError {
  return new CpqCatalogRuleError(
    FULFILLMENT_VALUE_REQUIRED,
    `${attribute.name} is required for the device ${assetName}.`,
    422,
    undefined,
    {
      attributeKey: attribute.code,
      attributeName: attribute.name,
      assetName,
      ...(orderLineId ? { orderLineId } : {}),
    },
  )
}

/** The value as stored: strings trimmed, numbers of a number attribute as numbers. */
function storedValue(attribute: FulfillmentAttribute, value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (attribute.attributeType === 'number' && trimmed !== '' && Number.isFinite(Number(trimmed))) return Number(trimmed)
    return trimmed
  }
  return value
}

/**
 * Validates a patch of fulfillment-time values against the attribute
 * definitions (rule 8) and returns the asset's next configuration with the
 * values that change. Throws the first refusal:
 *
 * - `cpq.asset.fulfillment_value_invalid` (422): a key that is not a
 *   fulfillment-time attribute of the asset's specification
 *   (`reason: not_fulfillment_attribute`), or a value of the wrong type,
 *   outside the number constraints or not one of the options
 *   (`reason: check`, with the V-OFF-4 `check` params);
 * - `cpq.asset.fulfillment_value_required` (422): a required attribute
 *   cleared by the patch or, with `requireAll` (activation), left without a
 *   value.
 *
 * Null or a blank string clears a value.
 */
export function planFulfillmentCapture(
  attributes: FulfillmentAttribute[],
  asset: Pick<CpqInventoryAsset, 'name' | 'configuration'>,
  patch: Record<string, unknown>,
  options: { requireAll?: boolean; orderLineId?: string } = {},
): FulfillmentPlan {
  const byCode = new Map(attributes.map((attribute) => [attribute.code, attribute]))
  const current = asset.configuration ?? {}
  const next: Record<string, unknown> = { ...current }
  const lineParam: CatalogRuleParams = options.orderLineId ? { orderLineId: options.orderLineId } : {}

  for (const [key, raw] of Object.entries(patch)) {
    const attribute = byCode.get(key)
    if (!attribute) {
      throw invalid(
        `${key} is not a fulfillment-time attribute of the device ${asset.name}; only device details captured at installation can be set.`,
        { reason: 'not_fulfillment_attribute', attributeKey: key, assetName: asset.name, ...lineParam },
      )
    }
    if (isBlankValue(raw)) {
      if (attribute.isRequired) throw required(attribute, asset.name, options.orderLineId)
      delete next[key]
      continue
    }
    const value = storedValue(attribute, raw)
    const failure = checkValueType(attribute, value) ?? checkNumberConstraints(attribute, value)
    if (failure) {
      const checkParams = Object.fromEntries(
        Object.entries(failure.params).filter(([, param]) => param !== undefined),
      ) as CatalogRuleParams
      throw invalid(failure.message, { reason: 'check', attributeKey: key, assetName: asset.name, ...checkParams, ...lineParam })
    }
    const allowed = (attribute.options ?? []).map((option) => option.value)
    if (allowed.length > 0 && !valuesWithin(value, allowed)) {
      throw invalid(`${attribute.name} must be one of: ${allowed.join(', ')}`, {
        reason: 'check',
        check: 'options',
        attributeKey: key,
        attributeName: attribute.name,
        assetName: asset.name,
        options: allowed,
        ...lineParam,
      })
    }
    next[key] = value
  }

  if (options.requireAll) {
    for (const attribute of attributes) {
      if (attribute.isRequired && isBlankValue(next[attribute.code])) {
        throw required(attribute, asset.name, options.orderLineId)
      }
    }
  }

  const changes: FulfillmentChange[] = []
  for (const attribute of attributes) {
    const previous = current[attribute.code]
    const value = next[attribute.code]
    if (!isSameJsonValue(previous ?? null, value ?? null)) changes.push({ attribute, previous, value })
  }
  return { configuration: next, changes }
}

/** The advisory-lock key of one claimed value: every claimer of the same value waits for the same key. */
export function attributeValueLockKey(scope: TenantScope, attributeKey: string, normalized: string): string {
  return `cpq-asset-attr:${scope.organizationId}:${attributeKey}:${normalized}`
}

function isLiveAsset(asset: Pick<CpqInventoryAsset, 'status' | 'deletedAt'> | null): boolean {
  return !!asset && !asset.deletedAt && (LIVE_ASSET_STATUSES as string[]).includes(asset.status)
}

async function valueTaken(
  em: EntityManager,
  scope: TenantScope,
  attribute: FulfillmentAttribute,
  value: unknown,
  holder: CpqInventoryAsset | null,
): Promise<CpqCatalogRuleError> {
  const subscription = holder?.subscriptionId
    ? await em.findOne(CpqInventorySubscription, {
        id: holder.subscriptionId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
    : null
  const where = holder
    ? `the device ${holder.code} (${holder.name})${subscription ? ` on subscription ${subscription.code} (${subscription.name})` : ''}`
    : 'another device'
  return new CpqCatalogRuleError(
    ATTRIBUTE_VALUE_TAKEN,
    `${attribute.name} ${String(value)} is already held by ${where}.`,
    422,
    undefined,
    {
      attributeKey: attribute.code,
      attributeName: attribute.name,
      value: String(value),
      ...(holder ? { assetId: holder.id, assetCode: holder.code, assetName: holder.name } : {}),
      ...(subscription ? { subscriptionId: subscription.id, subscriptionCode: subscription.code, subscriptionName: subscription.name } : {}),
    },
  )
}

/**
 * Writes the index rows of the changed unique / searchable values of one
 * asset. Needs an open transaction on `em` (the advisory locks are
 * transaction-scoped). Throws `cpq.asset.attribute_value_taken` (422) when a
 * unique value is held by another live asset, naming that asset and its
 * subscription. Flushes the released rows before the new ones are inserted,
 * so the partial unique index never sees two live rows of one value.
 */
export async function claimAttributeValues(
  em: EntityManager,
  asset: Pick<CpqInventoryAsset, 'id'>,
  changes: FulfillmentChange[],
  scope: TenantScope,
  now: Date = new Date(),
): Promise<void> {
  const indexed = changes.filter((change) => change.attribute.isUnique || change.attribute.isSearchable)
  if (indexed.length === 0) return

  const claims = indexed
    .map((change) => ({ change, normalized: normalizeAttributeValue(change.attribute.attributeType, change.value) }))
    .filter((claim): claim is { change: FulfillmentChange; normalized: string } => claim.normalized !== null)

  // Lock before the first read of the check, every key in sorted order.
  const lockKeys = [
    ...new Set(
      claims
        .filter((claim) => claim.change.attribute.isUnique)
        .map((claim) => attributeValueLockKey(scope, claim.change.attribute.code, claim.normalized)),
    ),
  ].sort()
  for (const key of lockKeys) await em.execute(LOCK_SQL, [key])

  // The asset's current rows of the changed keys leave with the old values.
  const ownRows = await em.find(CpqAssetAttributeValue, {
    assetId: asset.id,
    attributeKey: { $in: indexed.map((change) => change.attribute.code) },
    releasedAt: null,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  for (const row of ownRows) row.releasedAt = now

  for (const { change, normalized } of claims) {
    if (!change.attribute.isUnique) continue
    const held = await em.find(CpqAssetAttributeValue, {
      attributeKey: change.attribute.code,
      valueNormalized: normalized,
      isUnique: true,
      releasedAt: null,
      assetId: { $ne: asset.id },
      organizationId: scope.organizationId,
    })
    for (const row of held) {
      const holder = await em.findOne(CpqInventoryAsset, {
        id: row.assetId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
      if (isLiveAsset(holder)) throw await valueTaken(em, scope, change.attribute, change.value, holder)
      // Returned, cancelled or deleted: the value is free again.
      row.releasedAt = now
    }
  }
  await em.flush()

  for (const { change, normalized } of claims) {
    em.persist(
      em.create(CpqAssetAttributeValue, {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        assetId: asset.id,
        attributeKey: change.attribute.code,
        valueNormalized: normalized,
        isUnique: change.attribute.isUnique === true,
        releasedAt: null,
      }),
    )
  }
}

/** Postgres unique violation (the partial unique index caught a concurrent claim). */
export function isUniqueViolationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const candidate = err as { code?: unknown; name?: unknown }
  return candidate.code === '23505' || candidate.name === 'UniqueConstraintViolationException'
}

/** The coded refusal for a unique violation on the index: the holder is not known here. */
export function concurrentClaimError(changes: FulfillmentChange[]): CpqCatalogRuleError {
  const unique = changes.find((change) => change.attribute.isUnique && !isBlankValue(change.value))
  return new CpqCatalogRuleError(
    ATTRIBUTE_VALUE_TAKEN,
    unique
      ? `${unique.attribute.name} ${String(unique.value)} is already held by another device.`
      : 'A unique value is already held by another device.',
    422,
    undefined,
    unique ? { attributeKey: unique.attribute.code, attributeName: unique.attribute.name, value: String(unique.value) } : {},
  )
}

/**
 * Asset ids whose current (not released) indexed value matches `value`
 * (normalized like the index), optionally for one attribute code. Feeds the
 * asset list search (rule 9, `isSearchable`).
 */
export async function findAssetIdsByAttributeValue(
  em: EntityManager,
  scope: TenantScope,
  filter: { value: string; attributeKey?: string | null },
): Promise<string[]> {
  const normalized = normalizeAttributeValue('text', filter.value)
  if (!normalized) return []
  const rows = await em.find(
    CpqAssetAttributeValue,
    {
      valueNormalized: normalized,
      releasedAt: null,
      ...(filter.attributeKey ? { attributeKey: filter.attributeKey } : {}),
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    },
    { limit: 500 },
  )
  return [...new Set(rows.map((row) => row.assetId))]
}

/**
 * Rules 6 and 9 for an attribute write: `fulfillment_time` only on an
 * assetizable specification (400 `cpq.attribute.fulfillment_time_not_assetizable`),
 * `isUnique` / `isSearchable` only on a fulfillment-time attribute of an
 * indexable type (400 `cpq.attribute.flags_not_supported`). On update the
 * check runs only when a field it reads changes (lesson 2026-12-01), so
 * legacy rows stay editable.
 */
export async function assertAttributeFulfillmentConfig(
  em: EntityManager,
  scope: TenantScope,
  next: {
    specId?: string | null
    resolutionTime?: string | null
    attributeType?: string | null
    isUnique?: boolean | null
    isSearchable?: boolean | null
  },
  previous?: typeof next,
): Promise<void> {
  if (previous) {
    const fields = ['specId', 'resolutionTime', 'attributeType', 'isUnique', 'isSearchable'] as const
    if (fields.every((field) => (next[field] ?? null) === (previous[field] ?? null))) return
  }
  const isFulfillment = next.resolutionTime === FULFILLMENT_TIME
  if (next.isUnique === true || next.isSearchable === true) {
    if (!isFulfillment) {
      throw new CpqCatalogRuleError(
        ATTRIBUTE_FLAGS_NOT_SUPPORTED,
        'Unique and searchable apply only to fulfillment-time attributes.',
        400,
        undefined,
        { reason: 'not_fulfillment_time' },
      )
    }
    if (!INDEXABLE_ATTRIBUTE_TYPES.includes(next.attributeType ?? '')) {
      throw new CpqCatalogRuleError(
        ATTRIBUTE_FLAGS_NOT_SUPPORTED,
        `Unique and searchable need a text, number, select or reference attribute (given: ${next.attributeType ?? 'none'}).`,
        400,
        undefined,
        { reason: 'attribute_type', attributeType: next.attributeType ?? '' },
      )
    }
  }
  if (!isFulfillment) return
  const spec = next.specId
    ? await em.findOne(CpqProductSpecification, {
        id: next.specId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      })
    : null
  if (spec?.isAssetizable === true) return
  throw new CpqCatalogRuleError(
    FULFILLMENT_TIME_NOT_ASSETIZABLE,
    spec
      ? `Fulfillment-time attributes need an assetizable specification; ${spec.name} (${spec.code}) creates no assets.`
      : 'Fulfillment-time attributes need an assetizable specification.',
    400,
    undefined,
    spec ? { specName: spec.name, specCode: spec.code } : {},
  )
}
