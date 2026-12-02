"use client"
import * as React from 'react'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import {
  assetStatusMap,
  subscriptionStatusMap,
  type AssetStatus,
  type SubscriptionStatus,
} from '../../../components/statusMaps'
import { inventoryStatusText } from '../../../lib/statusActionText'

/**
 * Translated display label for a subscription / subscription-item / asset
 * status (`inventoryStatusText`); an unknown value reads "Other status",
 * never the raw code.
 */
export function inventoryStatusLabel(t: TranslateFn, status: string): string {
  return inventoryStatusText(t, status)
}

/** `{ value: label }` map for the given statuses, translated at render time. */
export function buildInventoryStatusLabels(t: TranslateFn, statuses: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const status of statuses) out[status] = inventoryStatusLabel(t, status)
  return out
}

/** Select options for the given statuses, translated at render time. */
export function buildInventoryStatusOptions(
  t: TranslateFn,
  statuses: readonly string[],
): { value: string; label: string }[] {
  return statuses.map((value) => ({ value, label: inventoryStatusLabel(t, value) }))
}

/**
 * Subscription / asset status pill. Looks up the OM Tag variant from the
 * shared maps so palettes stay consistent with the rest of the CPQ surface.
 * Falls back to `neutral` for unknown values so a renamed enum value still
 * renders without crashing.
 */
export function StatusBadge({ status }: { status: string }) {
  const t = useT()
  const variant =
    subscriptionStatusMap[status as SubscriptionStatus] ??
    assetStatusMap[status as AssetStatus] ??
    'neutral'
  return (
    <Tag variant={variant} dot>
      {inventoryStatusLabel(t, status)}
    </Tag>
  )
}

export function formatCurrency(amount: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount)
}
