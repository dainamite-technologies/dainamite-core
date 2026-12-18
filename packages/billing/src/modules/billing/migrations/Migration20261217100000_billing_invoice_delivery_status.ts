import { Migration } from '@mikro-orm/migrations'

/**
 * Invoice email delivery state (spec B, As-built note "Email delivery
 * visibility", 2026-12-17).
 *
 *   - `billing_invoices.delivery_status`: rollup of the `metadata.deliveries`
 *     log ('sent' once any attempt was accepted, else 'failed', null before
 *     the first attempt), written by `appendDelivery` in the same UPDATE as
 *     the log entry.
 *   - Backfilled from the existing log.
 *   - `billing_invoices_delivery_idx` serves the invoice list's `delivery`
 *     filter (`metadata` is never a query key).
 *
 * Additive and idempotent. Hand-written like the package's earlier
 * migrations; the column mirrors `data/entities.ts`.
 */
export class Migration20261217100000_billing_invoice_delivery_status extends Migration {
  async up(): Promise<void> {
    this.addSql(`alter table "billing_invoices" add column if not exists "delivery_status" text null;`)
    this.addSql(`update "billing_invoices"
      set "delivery_status" = case
        when "metadata"->'deliveries' @> '[{"status":"sent"}]'::jsonb then 'sent'
        when "metadata"->'deliveries' @> '[{"status":"failed"}]'::jsonb then 'failed'
      end
      where "delivery_status" is null
        and jsonb_typeof("metadata"->'deliveries') = 'array'
        and jsonb_array_length("metadata"->'deliveries') > 0;`)
    this.addSql(
      `create index if not exists "billing_invoices_delivery_idx" on "billing_invoices" ("tenant_id", "organization_id", "delivery_status", "created_at" desc) where "deleted_at" is null;`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`drop index if exists "billing_invoices_delivery_idx";`)
    this.addSql(`alter table "billing_invoices" drop column if exists "delivery_status";`)
  }
}
