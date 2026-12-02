import { Migration } from '@mikro-orm/migrations';

/**
 * XD-187 (decided 2026-12-01): a relationship that was removed (soft-deleted)
 * blocked creating the same (source, target, type) again, because the unique
 * constraint also counted deleted rows. Replace it with a partial unique index
 * over live rows only, as done for offering components in #122. A live
 * duplicate is still refused (409 RELATIONSHIP_EXISTS).
 */
export class Migration20261201100000_cpq_product_relationships_partial_unique extends Migration {

  override name = 'Migration20261201100000_cpq_product_relationships_partial_unique';

  override up(): void | Promise<void> {
    this.addSql(`alter table "cpq_product_relationships" drop constraint if exists "cpq_product_relationships_unique";`);
    this.addSql(`create unique index if not exists "cpq_product_relationships_unique" on "cpq_product_relationships" ("organization_id", "tenant_id", "source_spec_id", "target_spec_id", "relationship_type") where "deleted_at" is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "cpq_product_relationships_unique";`);
    // The full constraint cannot hold once a relationship was removed and
    // created again. Keep one row per (org, tenant, source, target, type): the
    // live row if there is one, otherwise the most recently created. Older
    // soft-deleted copies are discarded; they are history only.
    this.addSql(`delete from "cpq_product_relationships" r using (
      select "id", row_number() over (
        partition by "organization_id", "tenant_id", "source_spec_id", "target_spec_id", "relationship_type"
        order by ("deleted_at" is null) desc, "created_at" desc, "id" desc
      ) as rn from "cpq_product_relationships"
    ) ranked where r."id" = ranked."id" and ranked.rn > 1;`);
    this.addSql(`alter table "cpq_product_relationships" add constraint "cpq_product_relationships_unique" unique ("organization_id", "tenant_id", "source_spec_id", "target_spec_id", "relationship_type");`);
  }

}
