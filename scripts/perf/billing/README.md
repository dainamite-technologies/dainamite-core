# Billing performance kit

Tools to measure `@dainamite/billing` at scale: a 100k-account dataset with
12 months of consistent history, an in-process harness that runs the real
engine and commands, and a read-path API benchmark. Results of the first run
(2026-12-08) are in the "Billing 100k" report; lessons in
`.ai/lessons/billing.md` and `.ai/lessons/mikro-orm-zod.md`.

Never point any of this at a database you care about. The harness refuses a
`DATABASE_URL` without `perf` in it.

## 1. A throwaway Postgres

```bash
docker run -d --name dainamite-perf-pg -p 5434:5432 \
  -e POSTGRES_USER=perf -e POSTGRES_PASSWORD=perf -e POSTGRES_DB=perf --shm-size=1g \
  pgvector/pgvector:pg17-trixie -c shared_buffers=1GB -c work_mem=32MB \
  -c maintenance_work_mem=512MB -c max_wal_size=8GB -c shared_preload_libraries=pg_stat_statements

yarn build:packages
DATABASE_URL=postgres://perf:perf@localhost:5434/perf QUEUE_BASE_DIR=/tmp/perf-queue yarn initialize
docker exec dainamite-perf-pg psql -U perf -d perf -c "CREATE EXTENSION pg_stat_statements"
docker exec dainamite-perf-pg psql -U perf -d postgres -c "CREATE DATABASE perf_clean TEMPLATE perf"
```

`localhost:5432` may be an SSH tunnel to a shared database (`.ai/lessons/environment.md`), hence port 5434.
Use a separate `QUEUE_BASE_DIR` so a running `yarn dev` does not drain the perf queue.

## 2. The dataset

`generate-history.sql` writes N accounts of the organization you pass, as a
business that went live on `golive` and is billed daily up to `today`:
70% B2C, 6% prepaid, 88% monthly / 6% quarterly / 6% annual cycles, 40% on
cycle day 1, 9% churned, add-ons, usage items with 95 days of daily usage,
activation fees, pending one-time charges, posted invoices with numbering,
payments with allocations (95.5% paid on time), prepaid ledgers, one
scheduled run per day with its outcomes. Account `next_bill_date`, item
`billed_to_date` and usage `rated_in_bill_run_id` match the history, so the
real engine continues from `today` without warnings. 100k accounts: about 2
minutes, 6 GB.

```bash
ORG=$(docker exec dainamite-perf-pg psql -U perf -d perf -XAtc "select id from organizations order by created_at limit 1")
TENANT=$(docker exec dainamite-perf-pg psql -U perf -d perf -XAtc "select tenant_id from organizations where id='$ORG'")
docker exec -i dainamite-perf-pg psql -U perf -d perf -X -q -v n=100000 -v org=$ORG -v tenant=$TENANT \
  -v today=2026-12-08 -v golive=2025-12-01 < scripts/perf/billing/generate-history.sql
docker exec dainamite-perf-pg psql -U perf -d postgres -c "CREATE DATABASE perf_seed TEMPLATE perf"
```

`today=2026-12-08` gives a normal day (about 1,900 accounts due). `today=2027-01-01`
gives the month-start peak (about 36,500 due: every cycle-day-1 account).
Reset between runs with `DROP DATABASE perf; CREATE DATABASE perf TEMPLATE perf_seed`
(a few seconds). `pg_stat_statements_reset()` without arguments resets every
database of the cluster: pass the database oid when other runs are going.

## 3. The harness (real engine, in process)

```bash
export DATABASE_URL=postgres://perf:perf@localhost:5434/perf QUEUE_BASE_DIR=/tmp/perf-queue
node scripts/perf/billing/harness.mjs run --as-of 2026-12-08 --mode real     # one Bill Run
node scripts/perf/billing/harness.mjs post --run <billRunId>                  # post its drafts (numbering, PDF)
node scripts/perf/billing/harness.mjs import --day 2026-12-08 --rows 5000     # bank CSV import (upload + worker step)
node scripts/perf/billing/harness.mjs usage --day 2026-12-08                  # usage feed (single + bulk)
node scripts/perf/billing/harness.mjs changes --day 2026-12-08                # a day of commands
node scripts/perf/billing/harness.mjs simulate --from 2026-12-08 --to 2026-12-12 --out sim.jsonl
```

Each operation prints one JSON line: wall time, SQL time and statement count
(from `pg_stat_statements`), JS-and-wire time, peak RSS / heap, and the
operation's own result. It imports the built `dist`, so run
`yarn workspace @dainamite/billing build` after a change. CPU profile:
`node --cpu-prof --cpu-prof-dir=<dir> scripts/perf/billing/harness.mjs run ...`.

A run commits in chunks of 500 accounts, so its progress is visible while it
runs: `select status, summary->'progress' from billing_runs order by created_at desc limit 1`.

`import` measures the two halves of a bank CSV import: the upload
(`billing.payments.import`, stores and queues the batch) and the worker step
(`billing.payments.import_process`), run here in process instead of through
the queue. `usage` sends N records one by one and the rest through
`billing.usage.bulk_create`, 1,000 per call (`--usage-bulk sql` for the old
raw SQL load). Every command runs in a fresh request container, like an HTTP
request.

## 4. Read-path API benchmark

```bash
DATABASE_URL=postgres://perf:perf@localhost:5434/perf AUTO_SPAWN_WORKERS=false \
  ENABLE_CRUD_API_CACHE=false OM_SEARCH_ENABLED=false yarn dev:bare
BASE_URL=http://localhost:3000 DATABASE_URL=postgres://perf:perf@localhost:5434/perf \
  node scripts/perf/billing/api-bench.mjs --runs 7
```

29 GET endpoints with ids picked from the data (the account with the most
invoices, the busiest run), two warm-ups then N timed calls each.
