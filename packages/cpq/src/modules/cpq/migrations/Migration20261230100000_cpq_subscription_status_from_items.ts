import { Migration } from '@mikro-orm/migrations';

/**
 * Data-only (Walix iteration 6, item 4): a subscription takes the status of
 * its items. Until now an item-level stop left the subscription `active` (or
 * in `grace`) even when every item was suspended. New writes keep the two in
 * step (`lib/subscriptionStatusRollup.ts`); this brings the stored rows in
 * line, by the same rule:
 *
 * - counted are the live top-level items; a child counts only when its parent
 *   ended or is deleted; a pending item is not counted;
 * - the subscription takes the status in which the most of it still runs:
 *   active, else grace, else suspended, else paused;
 * - the period starts with the last item that stopped, ends with the first
 *   one that runs again, and keeps the charge behaviour, the reason and the
 *   reason code only when the items agree.
 *
 * Only `active` and `grace` subscriptions change: a paused or suspended one
 * was stopped as a whole, and pending and ended ones are never touched. A
 * subscription with a running item stays as it is. Same tenant only.
 * Idempotent: a second run finds the statuses equal. No event is emitted:
 * billing already holds the periods of the items.
 */
export class Migration20261230100000_cpq_subscription_status_from_items extends Migration {

  override name = 'Migration20261230100000_cpq_subscription_status_from_items';

  override up(): void | Promise<void> {
    this.addSql(`with counted as (
        select i.*
        from "cpq_inventory_subscription_items" i
        where i."deleted_at" is null
          and i."status" in ('active', 'grace', 'suspended', 'paused')
          and not exists (
            select 1 from "cpq_inventory_subscription_items" p
            where p."id" = i."parent_item_id"
              and p."subscription_id" = i."subscription_id"
              and p."organization_id" = i."organization_id"
              and p."tenant_id" = i."tenant_id"
              and p."deleted_at" is null
              and p."status" in ('pending', 'active', 'grace', 'suspended', 'paused')
          )
      ), rolled as (
        select c."subscription_id", c."organization_id", c."tenant_id",
          case
            when bool_or(c."status" = 'active') then 'active'
            when bool_or(c."status" = 'grace') then 'grace'
            when bool_or(c."status" = 'suspended') then 'suspended'
            else 'paused'
          end as "status"
        from counted c
        group by c."subscription_id", c."organization_id", c."tenant_id"
      ), periods as (
        select r."subscription_id", r."organization_id", r."tenant_id", r."status",
          max(c."status_from_date") as "from_date",
          min(c."status_to_date") as "to_date",
          case when count(distinct coalesce(c."status_charge_behavior", '')) = 1 then min(c."status_charge_behavior") end as "charge_behavior",
          case when count(distinct coalesce(c."status_reason", '')) = 1 then min(c."status_reason") end as "reason",
          case when count(distinct coalesce(c."metadata" ->> 'statusReasonCode', '')) = 1 then min(c."metadata" ->> 'statusReasonCode') end as "reason_code"
        from rolled r
        join counted c
          on c."subscription_id" = r."subscription_id"
          and c."organization_id" = r."organization_id"
          and c."tenant_id" = r."tenant_id"
          and c."status" = r."status"
        where r."status" <> 'active'
        group by r."subscription_id", r."organization_id", r."tenant_id", r."status"
      )
      update "cpq_inventory_subscriptions" s
      set "status" = p."status",
        "status_from_date" = p."from_date",
        "status_to_date" = p."to_date",
        "status_charge_behavior" = p."charge_behavior",
        "status_reason" = p."reason",
        "metadata" = case
          when p."reason_code" is not null then coalesce(s."metadata", '{}'::jsonb) || jsonb_build_object('statusReasonCode', p."reason_code")
          else s."metadata" - 'statusReasonCode'
        end,
        "suspended_at" = case when p."status" = 'suspended' then coalesce(p."from_date"::timestamptz, now()) else s."suspended_at" end,
        "updated_at" = now()
      from periods p
      where s."id" = p."subscription_id"
        and s."organization_id" = p."organization_id"
        and s."tenant_id" = p."tenant_id"
        and s."deleted_at" is null
        and s."status" in ('active', 'grace')
        and s."status" <> p."status";`);
  }

  override down(): void | Promise<void> {
    // Intentionally a no-op: once written, a status taken from the items cannot
    // be told apart from one set on the whole subscription.
  }

}
