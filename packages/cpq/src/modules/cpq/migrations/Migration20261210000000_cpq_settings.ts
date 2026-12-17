import { Migration } from '@mikro-orm/migrations';

/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, Phase 1 (CD1, CD2, CD4):
 * per-organization CPQ settings. One live row per organization (partial
 * unique index over live rows), created lazily with the defaults by
 * `getCpqSettings` (`lib/cpqSettings.ts`), so no data migration is needed.
 *
 * `status_schedule_time` defaults to `00:15`, the time of the existing daily
 * status job (`15 0 * * *` UTC), so organizations keep today's schedule.
 *
 * Hand-written: `yarn mercato db generate` writes no migration for
 * `@dainamite/*` package modules (`.ai/lessons/packaging.md`).
 */
export class Migration20261210000000_cpq_settings extends Migration {

  override name = 'Migration20261210000000_cpq_settings';

  override up(): void | Promise<void> {
    this.addSql(`create table if not exists "cpq_settings" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "allow_future_processing_dates" boolean not null default false, "status_schedule_time" text not null default '00:15', "created_at" timestamptz not null, "updated_at" timestamptz not null, "deleted_at" timestamptz null, constraint "cpq_settings_pkey" primary key ("id"));`);
    this.addSql(`create unique index if not exists "cpq_settings_org_uq" on "cpq_settings" ("tenant_id", "organization_id") where "deleted_at" is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "cpq_settings_org_uq";`);
    this.addSql(`drop table if exists "cpq_settings" cascade;`);
  }

}
