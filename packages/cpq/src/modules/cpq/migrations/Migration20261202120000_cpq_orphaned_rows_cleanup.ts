import { Migration } from '@mikro-orm/migrations';

/**
 * Data-only clean-up of rows left live behind a deleted parent, before the
 * delete took them along (2026-12-02). It soft-deletes what the delete takes
 * today, nothing more. Same tenant only (organization and tenant of the row
 * equal its parent's); idempotent (only live rows are touched, so a second
 * run changes nothing); each row gets its parent's `deleted_at`, as the
 * delete now writes it.
 *
 * - Bundle components whose child offering is deleted. Deleting an offering
 *   now deletes the components that point at it
 *   (`cpqBundleService.softDeleteOffering`); older ones still showed as
 *   "Unknown" rows on the bundle page.
 * - Assets of a deleted subscription (`subscription_id`), and assets with no
 *   subscription of their own attached to a live item of a deleted
 *   subscription, then the live items of a deleted subscription. Deleting a
 *   subscription now deletes them (`cpqInventoryService.deleteSubscription`);
 *   older ones still showed on the customer inventory tab and the assets
 *   list, offered themselves as add-on parents and blocked deleting their
 *   specification (`SPEC_IN_USE`).
 *
 * Like the delete, it leaves alone an asset that an ARC merge moved to
 * another subscription while it kept a source item id (`subscription_id`
 * set and different from the deleted subscription; such an asset is taken
 * only when its own subscription is deleted), and assets with no
 * `subscription_id` of their own on an item deleted on its own before its
 * subscription (deleting one item leaves its assets). An asset whose own
 * `subscription_id` is the deleted subscription is taken whatever its item
 * (order activation sets it on every asset). The item-based asset
 * statement only follows items that are still live, which is why the asset
 * statements run before the item one.
 *
 * NULL semantics: the joined tenant columns, `child_offering_id` and the
 * item's `subscription_id` are NOT NULL; an asset's `subscription_id` and
 * `subscription_item_id` are nullable and a NULL never satisfies the `=`
 * joins, so an asset without the matching reference is not touched by that
 * statement; "no subscription of its own" is spelled `is null`.
 *
 * Named 120000, not 110000: a draft with that name (which also took
 * ARC-moved assets) existed on a PR branch; a fresh name makes sure this
 * version runs on a database that applied the draft.
 */
export class Migration20261202120000_cpq_orphaned_rows_cleanup extends Migration {

  override name = 'Migration20261202120000_cpq_orphaned_rows_cleanup';

  override up(): void | Promise<void> {
    // Components behind a deleted child offering.
    this.addSql(`update "cpq_offering_components" c
      set "deleted_at" = o."deleted_at", "updated_at" = now()
      from "cpq_product_offerings" o
      where c."child_offering_id" = o."id"
        and c."organization_id" = o."organization_id"
        and c."tenant_id" = o."tenant_id"
        and c."deleted_at" is null
        and o."deleted_at" is not null;`);
    // Assets whose own subscription is deleted.
    this.addSql(`update "cpq_inventory_assets" a
      set "deleted_at" = s."deleted_at", "updated_at" = now()
      from "cpq_inventory_subscriptions" s
      where a."subscription_id" = s."id"
        and a."organization_id" = s."organization_id"
        and a."tenant_id" = s."tenant_id"
        and a."deleted_at" is null
        and s."deleted_at" is not null;`);
    // Assets without a subscription of their own on a live item of a deleted
    // subscription (before the items below are deleted).
    this.addSql(`update "cpq_inventory_assets" a
      set "deleted_at" = s."deleted_at", "updated_at" = now()
      from "cpq_inventory_subscription_items" i, "cpq_inventory_subscriptions" s
      where a."subscription_item_id" = i."id"
        and i."subscription_id" = s."id"
        and a."organization_id" = i."organization_id" and a."tenant_id" = i."tenant_id"
        and i."organization_id" = s."organization_id" and i."tenant_id" = s."tenant_id"
        and a."subscription_id" is null
        and a."deleted_at" is null
        and i."deleted_at" is null
        and s."deleted_at" is not null;`);
    // Live items of a deleted subscription.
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
    // Intentionally a no-op: the clean-up is irreversible. Once cleaned up,
    // these rows cannot be told apart from rows the delete took along after
    // this change (same `deleted_at` as their parent). They were unusable
    // behind their deleted parent, so down() leaves them deleted.
  }

}
