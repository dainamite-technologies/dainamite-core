import { Migration } from '@mikro-orm/migrations';

/**
 * Data-only clean-up of rows left live behind a deleted parent, before the
 * delete took them along (2026-12-02). Same tenant only, idempotent (only
 * live rows are touched, so a second run changes nothing); each row gets its
 * parent's `deleted_at`, as the delete now writes it.
 *
 * - Bundle components whose child offering is deleted. Deleting an offering
 *   now deletes the components that point at it
 *   (`cpqBundleService.softDeleteOffering`); older ones still showed as
 *   "Unknown" rows on the bundle page.
 * - Subscription items and assets of a deleted subscription, and assets
 *   attached to an item of one. Deleting a subscription now deletes them
 *   (`cpqInventoryService.deleteSubscription`); older ones still showed on
 *   the customer inventory tab and the assets list, offered themselves as
 *   add-on parents and blocked deleting their specification.
 */
export class Migration20261202110000_cpq_orphaned_rows_cleanup extends Migration {

  override name = 'Migration20261202110000_cpq_orphaned_rows_cleanup';

  override up(): void | Promise<void> {
    this.addSql(`update "cpq_offering_components" c
      set "deleted_at" = o."deleted_at", "updated_at" = now()
      from "cpq_product_offerings" o
      where c."child_offering_id" = o."id"
        and c."organization_id" = o."organization_id"
        and c."tenant_id" = o."tenant_id"
        and c."deleted_at" is null
        and o."deleted_at" is not null;`);
    this.addSql(`update "cpq_inventory_assets" a
      set "deleted_at" = s."deleted_at", "updated_at" = now()
      from "cpq_inventory_subscription_items" i, "cpq_inventory_subscriptions" s
      where a."subscription_item_id" = i."id"
        and i."subscription_id" = s."id"
        and a."organization_id" = i."organization_id" and a."tenant_id" = i."tenant_id"
        and i."organization_id" = s."organization_id" and i."tenant_id" = s."tenant_id"
        and a."deleted_at" is null
        and s."deleted_at" is not null;`);
    this.addSql(`update "cpq_inventory_assets" a
      set "deleted_at" = s."deleted_at", "updated_at" = now()
      from "cpq_inventory_subscriptions" s
      where a."subscription_id" = s."id"
        and a."organization_id" = s."organization_id"
        and a."tenant_id" = s."tenant_id"
        and a."deleted_at" is null
        and s."deleted_at" is not null;`);
    this.addSql(`update "cpq_inventory_subscription_items" i
      set "deleted_at" = s."deleted_at", "updated_at" = now()
      from "cpq_inventory_subscriptions" s
      where i."subscription_id" = s."id"
        and i."organization_id" = s."organization_id"
        and i."tenant_id" = s."tenant_id"
        and i."deleted_at" is null
        and s."deleted_at" is not null;`);
  }

  override down(): void | Promise<void> {
    // Lossy: once cleaned up, these rows cannot be told apart from rows the
    // delete took along after this change. They were unusable behind their
    // deleted parent, so down() leaves them deleted.
  }

}
