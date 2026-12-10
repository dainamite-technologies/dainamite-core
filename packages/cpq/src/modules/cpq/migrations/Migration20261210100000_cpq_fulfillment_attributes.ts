import { Migration } from '@mikro-orm/migrations';

/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, Phase 3 (UC-C2): device
 * details captured at installation.
 *
 * - `cpq_product_attributes.is_unique` / `is_searchable` (default false): flags
 *   of a fulfillment-time attribute (`resolution_time = 'fulfillment_time'`;
 *   the column is free text, so the new value needs no change).
 * - `cpq_asset_attribute_values`: the index of unique / searchable
 *   fulfillment values of assets. The partial unique index over live unique
 *   rows (`is_unique` and not released) is the final guard against two
 *   activations claiming the same serial at once.
 *
 * Additive only: existing attributes get both flags off and no asset has
 * fulfillment values yet, so no data migration is needed.
 *
 * Hand-written: `yarn mercato db generate` writes no migration for
 * `@dainamite/*` package modules (`.ai/lessons/packaging.md`).
 */
export class Migration20261210100000_cpq_fulfillment_attributes extends Migration {

  override name = 'Migration20261210100000_cpq_fulfillment_attributes';

  override up(): void | Promise<void> {
    this.addSql(`alter table "cpq_product_attributes" add column if not exists "is_unique" boolean not null default false;`);
    this.addSql(`alter table "cpq_product_attributes" add column if not exists "is_searchable" boolean not null default false;`);
    this.addSql(`create table if not exists "cpq_asset_attribute_values" ("id" uuid not null default gen_random_uuid(), "organization_id" uuid not null, "tenant_id" uuid not null, "asset_id" uuid not null, "attribute_key" text not null, "value_normalized" text not null, "is_unique" boolean not null default false, "released_at" timestamptz null, "created_at" timestamptz not null, constraint "cpq_asset_attribute_values_pkey" primary key ("id"));`);
    this.addSql(`create unique index if not exists "cpq_asset_attribute_values_unique_live_uq" on "cpq_asset_attribute_values" ("organization_id", "attribute_key", "value_normalized") where "is_unique" and "released_at" is null;`);
    this.addSql(`create index if not exists "cpq_asset_attribute_values_search_idx" on "cpq_asset_attribute_values" ("organization_id", "tenant_id", "value_normalized", "attribute_key");`);
    this.addSql(`create index if not exists "cpq_asset_attribute_values_asset_idx" on "cpq_asset_attribute_values" ("organization_id", "tenant_id", "asset_id");`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index if exists "cpq_asset_attribute_values_asset_idx";`);
    this.addSql(`drop index if exists "cpq_asset_attribute_values_search_idx";`);
    this.addSql(`drop index if exists "cpq_asset_attribute_values_unique_live_uq";`);
    this.addSql(`drop table if exists "cpq_asset_attribute_values" cascade;`);
    this.addSql(`alter table "cpq_product_attributes" drop column if exists "is_searchable";`);
    this.addSql(`alter table "cpq_product_attributes" drop column if exists "is_unique";`);
  }

}
