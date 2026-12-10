import { Migration } from '@mikro-orm/migrations'

/**
 * Invoice at prepaid close (spec 2026-12-10 prepaid funding lifecycle, Phase 4, UC-B1).
 *
 *   - `billing_settings.prepaid_close_document`: `statement` (default, every
 *     prepaid close as before) or `invoice` (BD7: one fiscal invoice per
 *     account and bill date, settled from the wallet).
 *   - `billing_account_transactions.invoice_id`: the close invoice a wallet
 *     debit settles (null on every other row).
 *   - `billing_invoices.settled_from_wallet`: marks a close invoice whose post
 *     dates it at the bill date and allocates its wallet debits.
 *
 * Additive only. Hand-written like the package's earlier migrations; columns
 * mirror `data/entities.ts` 1:1.
 */
export class Migration20261210030000_billing_invoice_at_close extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "prepaid_close_document" text not null default 'statement';`,
    )
    this.addSql(
      `alter table "billing_settings" add constraint "billing_settings_prepaid_close_document_check" check ("prepaid_close_document" in ('statement', 'invoice'));`,
    )
    this.addSql(`alter table "billing_account_transactions" add column if not exists "invoice_id" uuid null;`)
    this.addSql(
      `create index if not exists "billing_account_transactions_invoice_idx" on "billing_account_transactions" ("tenant_id", "invoice_id") where "invoice_id" is not null;`,
    )
    this.addSql(
      `alter table "billing_invoices" add column if not exists "settled_from_wallet" boolean not null default false;`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`alter table "billing_invoices" drop column if exists "settled_from_wallet";`)
    this.addSql(`drop index if exists "billing_account_transactions_invoice_idx";`)
    this.addSql(`alter table "billing_account_transactions" drop column if exists "invoice_id";`)
    this.addSql(`alter table "billing_settings" drop constraint if exists "billing_settings_prepaid_close_document_check";`)
    this.addSql(`alter table "billing_settings" drop column if exists "prepaid_close_document";`)
  }
}
