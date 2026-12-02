import { Migration } from '@mikro-orm/migrations'

/**
 * Scheduled Bill Run settings (xd-249 Phase 2, decided 2026-12-01).
 *
 *   - `billing_settings.scheduled_run_enabled`: opt-in switch, default false,
 *     so no organization starts billing on its own after the upgrade;
 *   - `billing_settings.scheduled_run_time`: daily run time `HH:MM` (UTC),
 *     default `02:00`.
 *
 * Additive only. Hand-written like the package's earlier migrations (`yarn
 * mercato db generate` only diffs `@app` modules); columns mirror
 * `data/entities.ts` 1:1.
 */
export class Migration20261201000000_billing_scheduled_runs extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "scheduled_run_enabled" boolean not null default false, add column if not exists "scheduled_run_time" text not null default '02:00';`,
    )
  }

  async down(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" drop column if exists "scheduled_run_enabled", drop column if exists "scheduled_run_time";`,
    )
  }
}
