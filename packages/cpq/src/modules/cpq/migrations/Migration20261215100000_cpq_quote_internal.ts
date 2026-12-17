import { Migration } from '@mikro-orm/migrations';

/**
 * Spec 2026-12-15 Walix iteration 2 feedback, C1: internal quotes.
 *
 * - `cpq_quote_configurations.is_internal` (boolean, not null, default false):
 *   set on create by an order-entry flow (`POST /api/cpq/quotes { internal: true }`)
 *   so the quote stays out of the operator's quote list and source-quote links.
 * - Index `(organization_id, tenant_id, is_internal)` for the list filter.
 *
 * Additive only: existing quotes read as not internal.
 *
 * Hand-written: `yarn mercato db generate` writes no migration for
 * `@dainamite/*` package modules (`.ai/lessons/packaging.md`).
 */
export class Migration20261215100000_cpq_quote_internal extends Migration {

  override name = 'Migration20261215100000_cpq_quote_internal';

  override up(): void | Promise<void> {
    this.addSql(`alter table "cpq_quote_configurations" add column if not exists "is_internal" boolean not null default false;`);
    this.addSql(`create index if not exists "cpq_quote_configurations_internal_idx" on "cpq_quote_configurations" ("organization_id", "tenant_id", "is_internal");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "cpq_quote_configurations_internal_idx";`);
    this.addSql(`alter table "cpq_quote_configurations" drop column if exists "is_internal";`);
  }

}
