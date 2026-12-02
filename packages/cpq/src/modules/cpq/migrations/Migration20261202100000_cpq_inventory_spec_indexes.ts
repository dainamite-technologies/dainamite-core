import { Migration } from '@mikro-orm/migrations';

/**
 * XD-187 `SPEC_IN_USE` (decided 2026-12-02) and XD-223 V-SPEC-5 look up the
 * inventory built on a specification by `spec_id`. Without an index those
 * counts filtered the tenant's rows through the status index. Index
 * `spec_id` per tenant on subscription items and assets, like
 * `cpq_product_offerings_spec_idx`.
 */
export class Migration20261202100000_cpq_inventory_spec_indexes extends Migration {

  override name = 'Migration20261202100000_cpq_inventory_spec_indexes';

  override up(): void | Promise<void> {
    this.addSql(`create index if not exists "cpq_inventory_subscription_items_spec_idx" on "cpq_inventory_subscription_items" ("organization_id", "tenant_id", "spec_id");`);
    this.addSql(`create index if not exists "cpq_inventory_assets_spec_idx" on "cpq_inventory_assets" ("organization_id", "tenant_id", "spec_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "cpq_inventory_subscription_items_spec_idx";`);
    this.addSql(`drop index if exists "cpq_inventory_assets_spec_idx";`);
  }

}
