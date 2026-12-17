import { Migration } from '@mikro-orm/migrations'

/**
 * Wallet payments (spec 2026-12-10 prepaid funding lifecycle, Phase 1, UC-B5).
 *
 *   - `billing_payments.method`: how the money arrived (`cash`, `bank_transfer`,
 *     `digital`, ...). With an external reference it makes the payment
 *     idempotent: the deterministic `source_ref` (`ref:<method>:<reference>`)
 *     hits the existing unique index `billing_payments_source_ref_uq`.
 *   - `billing_settings.allow_future_processing_dates`: demo switch (BD8),
 *     default false, so `receivedAt` after today is refused.
 *
 * Additive only. Hand-written like the package's earlier migrations; columns
 * mirror `data/entities.ts` 1:1.
 */
export class Migration20261210000000_billing_wallet_payments extends Migration {
  async up(): Promise<void> {
    this.addSql(`alter table "billing_payments" add column if not exists "method" text null;`)
    this.addSql(
      `alter table "billing_settings" add column if not exists "allow_future_processing_dates" boolean not null default false;`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`alter table "billing_settings" drop column if exists "allow_future_processing_dates";`)
    this.addSql(`alter table "billing_payments" drop column if exists "method";`)
  }
}
