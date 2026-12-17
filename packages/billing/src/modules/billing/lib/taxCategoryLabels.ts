import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingSettings } from '../data/entities'
import { normalizeTaxCategories, taxCategoryLabel, type TaxCategory } from './taxCategories'

/**
 * Server side of the VAT category snapshot (spec 2026-12-10, UC-B11): fills
 * `taxCategoryLabel` on lines that carry a `taxCategoryCode`, in the account's
 * invoice language (then English, then the code). Reads the organization's
 * settings once per labeler and only when a line has a category, so documents
 * without categories cost no extra query.
 */

export type CategorizedLine = { taxCategoryCode?: string | null; taxCategoryLabel?: string | null }

export type TaxCategoryLabeler = {
  /** Sets the label on every categorized line that has none yet. */
  fill(lines: ReadonlyArray<CategorizedLine>): Promise<void>
}

export function createTaxCategoryLabeler(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  language: string | null | undefined,
): TaxCategoryLabeler {
  let categories: TaxCategory[] | null = null
  return {
    async fill(lines) {
      const pending = lines.filter((line) => line.taxCategoryCode && !line.taxCategoryLabel)
      if (pending.length === 0) return
      if (categories === null) {
        const settings = await em.findOne(BillingSettings, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          deletedAt: null,
        } as never)
        categories = normalizeTaxCategories(settings?.taxCategories)
      }
      for (const line of pending) {
        line.taxCategoryLabel = taxCategoryLabel(categories, line.taxCategoryCode as string, language)
      }
    },
  }
}
