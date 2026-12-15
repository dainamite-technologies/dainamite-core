/**
 * Change history device details (spec 2026-12-15 Walix iteration 2, C3): the
 * `fulfillment` entries of a change-log row, grouped by asset, so the page
 * names each device once and lists its attributes under it.
 */

/** The asset identity of a `fulfillment` line-change entry. */
export type FulfillmentEntryAsset = {
  assetId?: string | null
  assetCode?: string | null
  assetName?: string | null
}

export type FulfillmentAssetGroup<T> = {
  /** Stable key: the asset id, else its code, else its name ('' when none). */
  key: string
  /** The asset's name, else its code; null when no entry names it (the page shows "Device"). */
  assetLabel: string | null
  /** The group's entries, in their original order. */
  entries: T[]
}

function present(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

/**
 * Groups entries by asset (`assetId`, else `assetCode`, else `assetName`), in
 * the order each asset first appears; entries keep their order in a group.
 */
export function groupFulfillmentEntries<T extends FulfillmentEntryAsset>(entries: ReadonlyArray<T>): FulfillmentAssetGroup<T>[] {
  const groups = new Map<string, FulfillmentAssetGroup<T>>()
  for (const entry of entries) {
    const key = present(entry.assetId) ?? present(entry.assetCode) ?? present(entry.assetName) ?? ''
    let group = groups.get(key)
    if (!group) {
      group = { key, assetLabel: null, entries: [] }
      groups.set(key, group)
    }
    group.assetLabel ??= present(entry.assetName) ?? present(entry.assetCode)
    group.entries.push(entry)
  }
  return [...groups.values()]
}
