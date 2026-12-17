import { Migration } from '@mikro-orm/migrations'

/**
 * Funding state (spec 2026-12-10 prepaid funding lifecycle, Phase 5, UC-B3).
 *
 *   - `billing_settings.default_renewal_grace_days` /
 *     `default_installation_grace_days`: organization defaults (0-27, 0 by
 *     default) of the grace an unfunded account gets (BD3).
 *   - `billing_accounts.renewal_grace_days` / `installation_grace_days`: the
 *     account's own value (null = the organization default).
 *   - `billing_account_funding`: the funding state read model, one row per
 *     prepaid account in `reserve` mode (A6: the daily funding check never
 *     touches the account row).
 *
 * Additive only. Hand-written like the package's earlier migrations; columns
 * mirror `data/entities.ts` 1:1.
 */
export class Migration20261210040000_billing_funding_state extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "default_renewal_grace_days" int not null default 0;`,
    )
    this.addSql(
      `alter table "billing_settings" add column if not exists "default_installation_grace_days" int not null default 0;`,
    )
    this.addSql(
      `alter table "billing_settings" add constraint "billing_settings_grace_days_check" check ("default_renewal_grace_days" between 0 and 27 and "default_installation_grace_days" between 0 and 27);`,
    )
    this.addSql(`alter table "billing_accounts" add column if not exists "renewal_grace_days" int null;`)
    this.addSql(`alter table "billing_accounts" add column if not exists "installation_grace_days" int null;`)
    this.addSql(`create table if not exists "billing_account_funding" (
      "id" uuid not null default gen_random_uuid(),
      "organization_id" uuid not null,
      "tenant_id" uuid not null,
      "bill_account_id" uuid not null,
      "state" text not null default 'not_started',
      "grace_until" date null,
      "unfunded_from" date null,
      "last_decision_date" date null,
      "last_trigger" text null,
      "last_transition_key" text null,
      "created_at" timestamptz not null,
      "updated_at" timestamptz not null,
      constraint "billing_account_funding_pkey" primary key ("id"),
      constraint "billing_account_funding_state_check" check ("state" in ('not_started', 'funded', 'grace', 'lapsed'))
    );`)
    this.addSql(
      `create unique index if not exists "billing_account_funding_account_uq" on "billing_account_funding" ("tenant_id", "bill_account_id");`,
    )
    this.addSql(
      `create index if not exists "billing_account_funding_grace_idx" on "billing_account_funding" ("tenant_id", "organization_id", "grace_until") where "state" = 'grace';`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`drop table if exists "billing_account_funding" cascade;`)
    this.addSql(`alter table "billing_accounts" drop column if exists "installation_grace_days";`)
    this.addSql(`alter table "billing_accounts" drop column if exists "renewal_grace_days";`)
    this.addSql(`alter table "billing_settings" drop constraint if exists "billing_settings_grace_days_check";`)
    this.addSql(`alter table "billing_settings" drop column if exists "default_installation_grace_days";`)
    this.addSql(`alter table "billing_settings" drop column if exists "default_renewal_grace_days";`)
  }
}
