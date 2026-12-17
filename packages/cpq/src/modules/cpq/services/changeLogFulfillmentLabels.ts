import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqInventoryAsset, CpqProductAttribute } from '../data/entities'
import { attributeValueLabel, type AttributeOption } from '../lib/attributeValueLabel'
import type { TenantScope } from './types'

type ChangeLogRow = { changeType?: string | null; lineChanges?: unknown }
type Entry = Record<string, unknown>

/**
 * Device-detail entries (`fulfillment`) of a change-log row: a `fulfillment`
 * row, or the `created` row of a subscription whose activation captured them.
 */
function fulfillmentEntries(row: ChangeLogRow): Entry[] {
  if ((row.changeType !== 'fulfillment' && row.changeType !== 'created') || !Array.isArray(row.lineChanges)) return []
  return (row.lineChanges as unknown[]).filter(
    (entry): entry is Entry => typeof entry === 'object' && entry !== null && (entry as Entry).action === 'fulfillment',
  )
}

/**
 * Option labels for the device details of change-log rows (Walix item 6): a
 * `fulfillment` entry stores the raw value of a select attribute (`zte`,
 * `zte_f670l`); this adds `valueLabel` / `previousValueLabel` ("ZTE",
 * "ZTE F670L") from the attribute's options, so the history reads like the
 * device form. Two batched reads (the entries' assets, then their
 * specifications' attributes), none when no row has device details. Deleted
 * assets and attributes still label old rows; a label is added only when an
 * option names the value. Works for rows written before the labels existed.
 */
export async function withFulfillmentLabels<T extends ChangeLogRow>(
  em: EntityManager,
  rows: ReadonlyArray<T>,
  scope: TenantScope,
): Promise<T[]> {
  const entries = rows.flatMap(fulfillmentEntries)
  const assetIds = [...new Set(entries.map((entry) => entry.assetId).filter((id): id is string => typeof id === 'string' && id.length > 0))]
  if (assetIds.length === 0) return [...rows]

  const assets = await em.find(CpqInventoryAsset, {
    id: { $in: assetIds },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  const specByAsset = new Map(assets.map((asset) => [asset.id, asset.specId ?? null]))
  const specIds = [...new Set(assets.map((asset) => asset.specId).filter((id): id is string => typeof id === 'string'))]
  if (specIds.length === 0) return [...rows]
  const attributes = await em.find(
    CpqProductAttribute,
    { specId: { $in: specIds }, organizationId: scope.organizationId, tenantId: scope.tenantId },
    // A live attribute wins over a deleted one with the same code.
    { orderBy: { deletedAt: 'desc' } },
  )
  const optionsBy = new Map<string, AttributeOption[]>()
  for (const attribute of attributes) {
    const key = `${attribute.specId}:${attribute.code}`
    const options = Array.isArray(attribute.options) ? attribute.options : null
    if (!options || (optionsBy.has(key) && attribute.deletedAt)) continue
    optionsBy.set(key, options)
  }

  return rows.map((row) => {
    if (fulfillmentEntries(row).length === 0) return row
    const lineChanges = (row.lineChanges as unknown[]).map((entry) => {
      if (typeof entry !== 'object' || entry === null || (entry as Entry).action !== 'fulfillment') return entry
      const e = entry as Entry
      const specId = typeof e.assetId === 'string' ? specByAsset.get(e.assetId) : null
      const options = specId ? optionsBy.get(`${specId}:${String(e.attributeKey ?? '')}`) : undefined
      const valueLabel = e.valueLabel ?? attributeValueLabel(options, e.value)
      const previousValueLabel = e.previousValueLabel ?? attributeValueLabel(options, e.previousValue)
      return {
        ...e,
        ...(valueLabel ? { valueLabel } : {}),
        ...(previousValueLabel ? { previousValueLabel } : {}),
      }
    })
    return { ...row, lineChanges }
  })
}
