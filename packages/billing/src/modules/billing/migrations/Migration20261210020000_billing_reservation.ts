import { Migration } from '@mikro-orm/migrations'

/**
 * Wallet reservation (spec 2026-12-10 prepaid funding lifecycle, Phase 3, UC-B2).
 *
 *   - `billing_settings.prepaid_funding_mode`: `off` (default, every prepaid
 *     path as before) or `reserve` (BD1).
 *   - `billing_account_reservations`: the money held for the open period of a
 *     prepaid account. The partial unique index keeps at most one `open` row
 *     per account (rule 2); settled and released rows stay as history.
 *
 * Additive only. Hand-written like the package's earlier migrations; columns
 * mirror `data/entities.ts` 1:1.
 */
export class Migration20261210020000_billing_reservation extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "prepaid_funding_mode" text not null default 'off';`,
    )
    this.addSql(`create table if not exists "billing_account_reservations" (
      "id" uuid not null default gen_random_uuid(),
      "organization_id" uuid not null,
      "tenant_id" uuid not null,
      "bill_account_id" uuid not null,
      "period_start" date not null,
      "period_end" date not null,
      "requirement" numeric(18, 4) not null default 0,
      "reserved" numeric(18, 4) not null default 0,
      "status" text not null default 'open',
      "settled_amount" numeric(18, 4) not null default 0,
      "released_amount" numeric(18, 4) not null default 0,
      "invoice_id" uuid null,
      "increases" jsonb not null default '[]'::jsonb,
      "settled_on" date null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      constraint "billing_account_reservations_pkey" primary key ("id")
    );`)
    this.addSql(
      `create unique index if not exists "billing_account_reservations_open_uq" on "billing_account_reservations" ("tenant_id", "bill_account_id") where "status" = 'open';`,
    )
    this.addSql(
      `create index if not exists "billing_account_reservations_account_idx" on "billing_account_reservations" ("tenant_id", "organization_id", "bill_account_id");`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`drop table if exists "billing_account_reservations" cascade;`)
    this.addSql(`alter table "billing_settings" drop column if exists "prepaid_funding_mode";`)
  }
}
