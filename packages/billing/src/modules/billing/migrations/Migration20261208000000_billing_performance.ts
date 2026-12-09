import { Migration } from '@mikro-orm/migrations'

/**
 * Billing performance at 100k accounts (`.ai/specs/2026-12-08-billing-performance-100k.md`).
 *
 *   - `billing_payment_imports`: the CSV import runs as a queued job (Phase 3b).
 *     `status` (`queued`, `processing`, `completed`, `failed`; existing rows
 *     are finished imports, so the default backfills `completed`),
 *     `error_message`, `source_content` (the file text, kept until the batch
 *     completes so a failed one can be retried) and `progress_job_id` (the
 *     framework `ProgressJob`).
 *   - Indexes measured on 876k invoices / 821k payments (Phase 6): the
 *     invoice list's first page 294 ms -> 0.08 ms, number search 416 ms ->
 *     0.3 ms, the payment list's first page 101 ms -> 0.06 ms. `pg_trgm` is
 *     already required by the core catalog module; the guard only makes this
 *     migration independent of that order.
 *
 * Hand-written like the package's earlier migrations (`yarn mercato db
 * generate` only diffs `@app` modules); mirrors `data/entities.ts`. The index
 * builds lock writes to these tables for a few seconds on a large tenant.
 */
const ensurePgTrgm = `
  do $$
  begin
    if not exists (select 1 from pg_extension where extname = 'pg_trgm') then
      begin
        execute 'create extension if not exists "pg_trgm" schema public';
      exception when insufficient_privilege or feature_not_supported then
        raise exception using
          errcode = 'insufficient_privilege',
          message = 'Billing requires the PostgreSQL "pg_trgm" extension for invoice number and account name search, and this role may not create it.',
          hint = 'Connect as a superuser (or allowlist the extension on managed PostgreSQL) and run: CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA public; then re-run yarn db:migrate.';
      end;
    end if;
  end
  $$;
`

export class Migration20261208000000_billing_performance extends Migration {
  async up(): Promise<void> {
    this.addSql(
      `alter table "billing_payment_imports" add column if not exists "status" text not null default 'completed', add column if not exists "error_message" text null, add column if not exists "source_content" text null, add column if not exists "progress_job_id" uuid null;`,
    )
    this.addSql(ensurePgTrgm)
    this.addSql(
      `create index if not exists "billing_invoices_created_idx" on "billing_invoices" ("tenant_id", "organization_id", "created_at" desc) where "deleted_at" is null;`,
    )
    this.addSql(
      `create index if not exists "billing_invoices_number_trgm_idx" on "billing_invoices" using gin ("number" gin_trgm_ops);`,
    )
    this.addSql(
      `create index if not exists "billing_payments_received_idx" on "billing_payments" ("tenant_id", "organization_id", "received_at" desc, "created_at" desc) where "deleted_at" is null;`,
    )
    this.addSql(
      `create index if not exists "billing_accounts_name_trgm_idx" on "billing_accounts" using gin ("name" gin_trgm_ops);`,
    )
  }

  async down(): Promise<void> {
    this.addSql(`drop index if exists "billing_accounts_name_trgm_idx";`)
    this.addSql(`drop index if exists "billing_payments_received_idx";`)
    this.addSql(`drop index if exists "billing_invoices_number_trgm_idx";`)
    this.addSql(`drop index if exists "billing_invoices_created_idx";`)
    this.addSql(
      `alter table "billing_payment_imports" drop column if exists "progress_job_id", drop column if exists "source_content", drop column if exists "error_message", drop column if exists "status";`,
    )
  }
}
