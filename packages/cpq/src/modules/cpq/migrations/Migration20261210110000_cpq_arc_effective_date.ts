import { Migration } from '@mikro-orm/migrations';

/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, Phase 4 (UC-C5): amend
 * with an effective date, and the performer on every change log.
 *
 * - `cpq_quote_configurations.arc_effective_date` / `cpq_order_configurations.arc_effective_date`
 *   (date, null): the operator-chosen day an amendment takes effect. Null keeps
 *   the old behaviour (the activation moment).
 * - `cpq_subscription_change_logs.performed_at` (timestamptz, null): when the
 *   operator performed the change; `performed_by_user_id` already exists.
 *
 * Additive only: existing quotes, orders and change logs keep null, which
 * reads as "no chosen date" and "performed time not recorded".
 *
 * Hand-written: `yarn mercato db generate` writes no migration for
 * `@dainamite/*` package modules (`.ai/lessons/packaging.md`).
 */
export class Migration20261210110000_cpq_arc_effective_date extends Migration {

  override name = 'Migration20261210110000_cpq_arc_effective_date';

  override up(): void | Promise<void> {
    this.addSql(`alter table "cpq_quote_configurations" add column if not exists "arc_effective_date" date null;`);
    this.addSql(`alter table "cpq_order_configurations" add column if not exists "arc_effective_date" date null;`);
    this.addSql(`alter table "cpq_subscription_change_logs" add column if not exists "performed_at" timestamptz null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "cpq_subscription_change_logs" drop column if exists "performed_at";`);
    this.addSql(`alter table "cpq_order_configurations" drop column if exists "arc_effective_date";`);
    this.addSql(`alter table "cpq_quote_configurations" drop column if exists "arc_effective_date";`);
  }

}
