import { Migration } from '@mikro-orm/migrations'

/**
 * Reactivation (spec 2026-12-10 prepaid funding lifecycle, Phase 6, UC-B4).
 *
 *   - `billing_settings.unfunded_days_policy`: `charge` (default) bills the
 *     unfunded window of a reactivated account at the next close; `waive`
 *     writes an account no-charge window (BD6, rule 20).
 *   - `billing_account_no_charge_windows`: the unfunded window of each
 *     reactivation, one row per unfunded episode (`source_ref` unique per
 *     account). The engine excludes the days of `unfunded_waived` rows for
 *     every item of the account (days not billed yet only, A3) and prints the
 *     days of `unfunded_charged` rows on their own labeled line.
 *
 * Additive only. Hand-written like the package's earlier migrations; columns
 * mirror `data/entities.ts` 1:1.
 */
export class Migration20261210050000_billing_reactivation extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "unfunded_days_policy" text not null default 'charge';`,
    )
    this.addSql(
      `alter table "billing_settings" add constraint "billing_settings_unfunded_days_policy_check" check ("unfunded_days_policy" in ('charge', 'waive'));`,
    )
    this.addSql(`create table if not exists "billing_account_no_charge_windows" (
      "id" uuid not null default gen_random_uuid(),
      "organization_id" uuid not null,
      "tenant_id" uuid not null,
      "bill_account_id" uuid not null,
      "from_date" date not null,
      "to_date" date not null,
      "reason" text not null,
      "source_ref" text not null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      constraint "billing_account_no_charge_windows_pkey" primary key ("id"),
      constraint "billing_account_no_charge_windows_reason_check" check ("reason" in ('unfunded_waived', 'unfunded_charged')),
      constraint "billing_account_no_charge_windows_dates_check" check ("from_date" <= "to_date")
    );`)
    this.addSql(
      `create unique index if not exists "billing_account_no_charge_windows_ref_uq" on "billing_account_no_charge_windows" ("tenant_id", "bill_account_id", "source_ref");`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`drop table if exists "billing_account_no_charge_windows" cascade;`)
    this.addSql(`alter table "billing_settings" drop constraint if exists "billing_settings_unfunded_days_policy_check";`)
    this.addSql(`alter table "billing_settings" drop column if exists "unfunded_days_policy";`)
  }
}
