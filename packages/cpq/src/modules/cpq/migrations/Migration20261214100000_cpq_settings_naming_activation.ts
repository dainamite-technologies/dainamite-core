import { Migration } from '@mikro-orm/migrations';

/**
 * Two opt-in CPQ settings (both default to today's behavior):
 *
 * - `allow_activation_before_order_date` (boolean, default false): an order
 *   may be activated (installed) on a day before it was entered, for orders
 *   entered after the installation.
 * - `subscription_naming` (text, default `lines`): `code` names a new
 *   subscription by its code instead of its offering names.
 *
 * Additive only: existing rows read the defaults.
 *
 * Hand-written: `yarn mercato db generate` writes no migration for
 * `@dainamite/*` package modules (`.ai/lessons/packaging.md`).
 */
export class Migration20261214100000_cpq_settings_naming_activation extends Migration {

  override name = 'Migration20261214100000_cpq_settings_naming_activation';

  override up(): void | Promise<void> {
    this.addSql(`alter table "cpq_settings" add column if not exists "allow_activation_before_order_date" boolean not null default false;`);
    this.addSql(`alter table "cpq_settings" add column if not exists "subscription_naming" text not null default 'lines';`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "cpq_settings" drop column if exists "subscription_naming";`);
    this.addSql(`alter table "cpq_settings" drop column if exists "allow_activation_before_order_date";`);
  }

}
