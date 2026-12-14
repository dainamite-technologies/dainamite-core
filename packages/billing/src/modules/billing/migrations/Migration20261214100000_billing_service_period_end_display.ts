import { Migration } from '@mikro-orm/migrations'

/**
 * `billing_settings.service_period_end_display` (display only): how customer
 * documents print the end of a service period. `last_day` (default, today's
 * behavior) prints the last billed day; `next_day` prints the day after it
 * ("14 Dec - 14 Jan"). Billing periods themselves do not change.
 *
 * Additive only. Hand-written like the package's earlier migrations; the
 * column mirrors `data/entities.ts` 1:1.
 */
export class Migration20261214100000_billing_service_period_end_display extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_settings" add column if not exists "service_period_end_display" text not null default 'last_day';`,
    )
    // Re-runnable like the column add: drop the check first, then add it.
    this.addSql(`alter table "billing_settings" drop constraint if exists "billing_settings_service_period_end_display_check";`)
    this.addSql(
      `alter table "billing_settings" add constraint "billing_settings_service_period_end_display_check" check ("service_period_end_display" in ('last_day', 'next_day'));`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`alter table "billing_settings" drop constraint if exists "billing_settings_service_period_end_display_check";`)
    this.addSql(`alter table "billing_settings" drop column if exists "service_period_end_display";`)
  }
}
