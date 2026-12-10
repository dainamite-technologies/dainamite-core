import { Migration } from '@mikro-orm/migrations'

/**
 * VAT category (spec 2026-12-10 prepaid funding lifecycle, Phase 2, UC-B11).
 *
 *   - `billing_settings.tax_categories`: the organization's list of codes with
 *     localized labels, `[{ code, labels: { <lang>: text } }]`, default `[]`.
 *   - `billing_items.tax_category`: the item's code, null = taxed at the rate
 *     as before.
 *   - `billing_invoice_lines.tax_category_code` / `tax_category_label`: the
 *     snapshot written with the line; the VAT summary groups by
 *     (rate, category).
 *
 * A category never changes an amount. Additive only; existing rows read as
 * "no category". Hand-written like the package's earlier migrations; columns
 * mirror `data/entities.ts` 1:1.
 */
export class Migration20261210010000_billing_vat_category extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "tax_categories" jsonb not null default '[]'::jsonb;`,
    )
    this.addSql(`alter table "billing_items" add column if not exists "tax_category" text null;`)
    this.addSql(`alter table "billing_invoice_lines" add column if not exists "tax_category_code" text null;`)
    this.addSql(`alter table "billing_invoice_lines" add column if not exists "tax_category_label" text null;`)
  }

  async down(): Promise<void> {
    this.addSql(`alter table "billing_invoice_lines" drop column if exists "tax_category_label";`)
    this.addSql(`alter table "billing_invoice_lines" drop column if exists "tax_category_code";`)
    this.addSql(`alter table "billing_items" drop column if exists "tax_category";`)
    this.addSql(`alter table "billing_settings" drop column if exists "tax_categories";`)
  }
}
