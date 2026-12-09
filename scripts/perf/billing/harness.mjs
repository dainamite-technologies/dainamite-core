#!/usr/bin/env node
/**
 * Billing performance harness. Runs the REAL @dainamite/billing code (the
 * built `dist`, same as `yarn dev`) in-process against a perf database, and
 * records wall time, memory and SQL statement counts per operation.
 *
 * Never point it at a database you care about: it bills, posts and imports.
 *
 *   DATABASE_URL=postgres://perf:perf@localhost:5434/perf \
 *   node scripts/perf/billing/harness.mjs <command> [--flags]
 *
 * Commands
 *   run       --as-of YYYY-MM-DD [--mode real|test|dry] [--trigger schedule|manual]
 *             One Bill Run of the whole organization, like the scheduled worker.
 *   post      --run <billRunId> [--max N] [--batch 100]
 *             Posts the run's drafts through `billing.runs.post_drafts` (numbering, PDF).
 *   import    --day YYYY-MM-DD [--rows N]
 *             Builds a bank CSV for open invoices, uploads it (`billing.payments.import`,
 *             queued) and processes it (`billing.payments.import_process`, the worker step).
 *   usage     --day YYYY-MM-DD [--via-command 1000] [--usage-bulk command|sql]
 *             Usage feed: N records one by one, the rest through `billing.usage.bulk_create`.
 *   changes   --day YYYY-MM-DD [--scale 1]
 *             One day of operator / CPQ activity through the billing commands.
 *   simulate  --from YYYY-MM-DD --to YYYY-MM-DD [--scale 1] [--post-max N]
 *             Day by day: changes, usage feed, scheduled run, post, payment import.
 *
 * Common flags: --org <uuid> (default: first organization), --out <file.jsonl>
 */
import path from 'node:path'
import fs from 'node:fs'
import { performance } from 'node:perf_hooks'
import dotenv from 'dotenv'

const appDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..')
process.chdir(appDir)
dotenv.config({ path: path.join(appDir, '.env'), quiet: true }) // never overrides the shell (DATABASE_URL)
if (!process.env.DATABASE_URL?.includes('perf')) {
  console.error('Refusing to run: DATABASE_URL must point at a perf database (name containing "perf").')
  process.exit(2)
}

// ── args ────────────────────────────────────────────────────────────
const [command, ...rest] = process.argv.slice(2)
const args = {}
for (let i = 0; i < rest.length; i++) {
  const t = rest[i]
  if (!t.startsWith('--')) continue
  const next = rest[i + 1]
  if (next === undefined || next.startsWith('--')) args[t.slice(2)] = true
  else { args[t.slice(2)] = next; i++ }
}
const outFile = args.out ?? process.env.PERF_OUT ?? null

// ── bootstrap (same path as the mercato CLI) ────────────────────────
const { bootstrapFromAppRoot } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
await bootstrapFromAppRoot(appDir)
const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
const { runBillRun } = await import('@dainamite/billing/modules/billing/lib/billRunEngine')
const container = await createRequestContainer()
const rootEm = container.resolve('em')

const sql = async (query, params = []) => rootEm.fork().getConnection().execute(query, params)

const [scopeRow] = args.org
  ? await sql('SELECT id, tenant_id FROM organizations WHERE id = ?', [args.org])
  : await sql(`SELECT o.id, o.tenant_id FROM organizations o
                JOIN billing_accounts a ON a.organization_id = o.id
               GROUP BY o.id, o.tenant_id ORDER BY count(*) DESC LIMIT 1`)
const scope = { tenantId: scopeRow.tenant_id, organizationId: scopeRow.id }
const [userRow] = await sql(`SELECT id FROM users WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [scope.tenantId])
const auth = { sub: userRow?.id ?? null, tenantId: scope.tenantId, orgId: scope.organizationId, isSuperAdmin: false, roles: ['admin'] }
// A fresh request container (and so a fresh EntityManager) per command, the
// way every HTTP request gets one: a long simulation must not grow one
// shared identity map and measure that instead of the command.
const exec = async (id, input) => {
  const requestContainer = await createRequestContainer()
  const ctx = {
    container: requestContainer,
    auth,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
  const bus = requestContainer.resolve('commandBus')
  return (await bus.execute(id, { input: { ...scope, ...input }, ctx })).result
}

// ── measurement ─────────────────────────────────────────────────────
async function pgCounters() {
  const [row] = await sql(`SELECT coalesce(sum(calls), 0)::bigint AS calls, coalesce(sum(total_exec_time), 0)::float AS ms,
                                  coalesce(sum(rows), 0)::bigint AS rows
                             FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`)
  return { calls: Number(row.calls), ms: Number(row.ms), rows: Number(row.rows) }
}

async function measure(name, meta, fn) {
  global.gc?.()
  const before = await pgCounters()
  const mem0 = process.memoryUsage()
  let peakRss = mem0.rss
  let peakHeap = mem0.heapUsed
  const timer = setInterval(() => {
    const m = process.memoryUsage()
    peakRss = Math.max(peakRss, m.rss)
    peakHeap = Math.max(peakHeap, m.heapUsed)
  }, 250)
  const t0 = performance.now()
  let result
  let error = null
  try {
    result = await fn()
  } catch (err) {
    error = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  } finally {
    clearInterval(timer)
  }
  const wallMs = performance.now() - t0
  const after = await pgCounters()
  const record = {
    at: new Date().toISOString(),
    op: name,
    ...meta,
    wall_ms: Math.round(wallMs),
    sql_statements: after.calls - before.calls - 1,
    sql_exec_ms: Math.round(after.ms - before.ms),
    sql_rows: after.rows - before.rows,
    js_and_wire_ms: Math.round(wallMs - (after.ms - before.ms)),
    peak_rss_mb: Math.round(peakRss / 1048576),
    peak_heap_mb: Math.round(peakHeap / 1048576),
    error,
    ...(result && typeof result === 'object' && result.metrics ? result.metrics : {}),
  }
  console.log(JSON.stringify(record))
  if (outFile) fs.appendFileSync(outFile, JSON.stringify(record) + '\n')
  return { record, result }
}

// deterministic PRNG (mulberry32) so two runs of a scenario do the same changes
let seed = Number(args.seed ?? 7)
const rnd = () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
const iso = (d) => d.toISOString().slice(0, 10)
const addDays = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d) }
const firstCycleDayOnOrAfter = (day, cycleDay) => {
  const d = new Date(`${day}T00:00:00Z`)
  for (let i = 0; i < 62; i++) {
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    if (d.getUTCDate() === Math.min(cycleDay, last)) return iso(d)
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return day
}

// ── operations ──────────────────────────────────────────────────────
async function opRun(asOf, mode = 'real', triggeredBy = 'schedule') {
  const [{ due }] = await sql(`SELECT count(*)::int AS due FROM billing_accounts
     WHERE tenant_id = ? AND organization_id = ? AND deleted_at IS NULL AND next_bill_date <= ?`,
    [scope.tenantId, scope.organizationId, asOf])
  const { record, result } = await measure('bill_run', { as_of: asOf, mode, due_accounts: due }, async () => {
    const res = await runBillRun(rootEm.fork(), container, {
      ...scope, asOfDate: new Date(`${asOf}T00:00:00Z`), triggeredBy, mode,
    })
    const s = res.billRun.summary ?? {}
    return {
      billRunId: res.billRun.id,
      metrics: {
        bill_run_id: res.billRun.id,
        status: res.billRun.status,
        accounts_processed: s.accounts_processed,
        cycles_processed: s.cycles_processed,
        drafts_created: s.drafts_created,
        statements_created: s.statements_created,
        accounts_failed: s.accounts_failed,
        accounts_with_warnings: s.accounts_with_warnings,
        usage_records_rated: s.usage_records_rated,
      },
    }
  })
  if (record.accounts_processed) record.ms_per_account = +(record.wall_ms / record.accounts_processed).toFixed(2)
  if (record.error) {
    const [{ n }] = await sql(`SELECT count(*)::int AS n FROM billing_runs WHERE organization_id = ?`, [scope.organizationId])
    console.error(`run failed (runs in db: ${n})`)
  }
  return result?.billRunId ?? null
}

async function opPost(billRunId, max = Infinity, batch = 100) {
  return measure('post_drafts', { bill_run_id: billRunId, max: Number.isFinite(max) ? max : null }, async () => {
    let posted = 0
    let failed = 0
    let cursor
    const failures = {}
    while (posted + failed < max) {
      const res = await exec('billing.runs.post_drafts', {
        billRunId, limit: Math.min(batch, max - posted - failed), ...(cursor ? { afterInvoiceId: cursor } : {}),
      })
      posted += res.posted
      failed += res.failed.length
      for (const f of res.failed) failures[f.code ?? f.error] = (failures[f.code ?? f.error] ?? 0) + 1
      if (!res.nextCursor || res.remaining === 0 || res.stoppedReason) break
      cursor = res.nextCursor
    }
    return { metrics: { posted, failed, failures } }
  }).then(({ record }) => {
    if (record.posted) record.ms_per_invoice = +(record.wall_ms / record.posted).toFixed(1)
    return record
  })
}

/**
 * Bank statement for `day`: customers pay open invoices a few days after
 * issue (85% on time, some partially), plus 3% noise rows nobody can match.
 */
async function opImport(day, maxRows = 5000) {
  const open = await sql(`SELECT i.number, i.outstanding::text AS outstanding, i.currency_code, a.name, i.issue_date
      FROM billing_invoices i JOIN billing_accounts a ON a.id = i.bill_account_id
     WHERE i.tenant_id = ? AND i.organization_id = ? AND i.document_type = 'invoice' AND i.deleted_at IS NULL
       AND i.status IN ('posted', 'partially_paid') AND i.issue_date BETWEEN ?::date - 20 AND ?::date - 1
       AND i.outstanding > 0
     ORDER BY md5(i.id::text || ?) LIMIT ?`,
    [scope.tenantId, scope.organizationId, day, day, day, Math.floor(maxRows * 0.97)])
  const rows = ['date,amount,currency,reference,payer_name,payer_account']
  for (const inv of open) {
    if (rnd() > 0.55) continue // not everybody pays the same day
    const partial = rnd() < 0.04
    const amount = partial ? (Number(inv.outstanding) / 2).toFixed(2) : Number(inv.outstanding).toFixed(2)
    rows.push(`${day},${amount},${inv.currency_code},"Zaplata za ${inv.number}","${inv.name.replace(/"/g, '""')}",PL${String(Math.floor(rnd() * 1e15)).padStart(26, '0')}`)
  }
  const noise = Math.max(1, Math.floor(rows.length * 0.03))
  for (let i = 0; i < noise; i++) rows.push(`${day},${(10 + rnd() * 90).toFixed(2)},PLN,"przelew ${Math.floor(rnd() * 1e6)}","Nieznany",`)
  const content = rows.join('\n')
  // The upload request only stores the batch and queues it (202); the worker
  // runs `billing.payments.import_process`. Both are measured; the worker step
  // runs here in process instead of through the queue.
  const { result: queued } = await measure('payment_import_upload', { day, csv_rows: rows.length - 1 }, async () => {
    const res = await exec('billing.payments.import', { fileName: `bank-${day}.csv`, content })
    return { importId: res?.importId, metrics: { import_id: res?.importId ?? null, progress_job_id: res?.progressJobId ?? null } }
  })
  if (!queued?.importId) return null
  return measure('payment_import', { day, csv_rows: rows.length - 1 }, async () => {
    const summary = await exec('billing.payments.import_process', { importId: queued.importId })
    return { metrics: { status: summary?.status ?? null, counts: summary?.counts ?? null } }
  }).then(({ record }) => {
    if (record.csv_rows) record.ms_per_row = +(record.wall_ms / record.csv_rows).toFixed(1)
    return record
  })
}

/** One day of changes, at roughly the rate a 100k-account ISP sees. */
async function opChanges(day, scale = 1) {
  const n = (x) => Math.max(1, Math.round(x * scale))
  const counts = { signup: n(110), churn: n(90), price: n(60), pause: n(15), one_time: n(150) }
  const errors = {}
  const note = (op, err) => {
    const key = `${op}: ${err?.body?.code ?? err?.body?.error ?? err?.message ?? String(err)}`.slice(0, 160)
    errors[key] = (errors[key] ?? 0) + 1
  }
  const timings = {}
  const timed = async (op, fn) => {
    const t0 = performance.now()
    try { await fn() } catch (err) { note(op, err) }
    ;(timings[op] ??= []).push(performance.now() - t0)
  }

  // Candidates, one indexed query each.
  const live = await sql(`SELECT i.id, i.bill_account_id, (i.rate_json->>'unit_price')::float AS price
       FROM billing_items i
      WHERE i.tenant_id = ? AND i.organization_id = ? AND i.type = 'recurring' AND i.deleted_at IS NULL
        AND i.bill_end_date IS NULL AND i.billed_to_date IS NOT NULL AND i.source_ref LIKE 'perf-%-plan'
      ORDER BY md5(i.id::text || ?) LIMIT ?`,
    [scope.tenantId, scope.organizationId, day, counts.churn + counts.price + counts.pause + counts.one_time])
  let cursor = 0
  const take = (k) => live.slice(cursor, (cursor += k))

  const { record } = await measure('changes', { day, ...counts }, async () => {
    for (let s = 0; s < counts.signup; s++) {
      const person = rnd() < 0.7
      const cycleDay = rnd() < 0.4 ? 1 : 2 + Math.floor(rnd() * 27)
      const tag = `${day}-${s}-${Math.floor(rnd() * 1e9)}`
      let accountId = null
      await timed('accounts.create', async () => {
        const res = await exec('billing.accounts.create', {
          customerId: `perf-sim-${tag}`, customerKind: person ? 'person' : 'company',
          name: person ? `Sim Customer ${tag}` : `Sim Company ${tag} Sp. z o.o.`, currencyCode: 'PLN',
          billCycle: 'monthly', billCycleInterval: 1, billCycleDay: String(cycleDay),
          invoiceEmail: `sim+${tag}@perf.invalid`, invoiceLanguage: 'pl',
          invoiceAddress: { line1: 'ul. Nowa 1', city: 'Warszawa', postal_code: '00-001', country: 'PL' },
          nextBillDate: firstCycleDayOnOrAfter(day, cycleDay),
        })
        accountId = res?.id ?? null
      })
      if (!accountId) continue
      const price = person ? pick([39.99, 59.99, 79.99, 119.99]) : pick([199, 499, 999])
      const items = [
        { billAccountId: accountId, type: 'recurring', billStartDate: day, description: person ? 'Fiber (sim)' : 'Business (sim)',
          rateJson: { unit_price: price }, sourceRef: `sim-${tag}-plan`, taxRate: 23,
          ...(rnd() < 0.3 ? { phasesEnabled: true, phases: [{ name: 'Promo', durationUnit: 'month', durationCount: 3, priceType: 'percent_off', value: 50 }] } : {}) },
        { billAccountId: accountId, type: 'one_time', billStartDate: day, description: 'Activation fee',
          rateJson: { amount: person ? 99 : 499 }, sourceRef: `sim-${tag}-act`, taxRate: 23 },
      ]
      if (rnd() < 0.3) items.push({ billAccountId: accountId, type: 'usage', billStartDate: day, description: 'Mobile data over limit',
        rateJson: { unit_price: 5 }, uomCode: 'data_gb', sourceRef: `sim-${tag}-usage`, taxRate: 23 })
      await timed('items.bulk_create', () => exec('billing.items.bulk_create', { items }))
    }
    for (const it of take(counts.churn)) {
      const end = addDays(day, Math.floor(rnd() * 30))
      await timed('items.update(end)', () => exec('billing.items.update', {
        id: it.id, billEndDate: end, creditReasonCode: 'subscription_cancelled', creditReasonParams: { effectiveDate: end },
      }))
    }
    for (const it of take(counts.price)) {
      const up = rnd() < 0.7
      await timed('items.change_price', () => exec('billing.items.change_price', {
        id: it.id, effectiveDate: day, unitPrice: Math.round(it.price * (up ? 1.15 : 0.8) * 100) / 100,
        creditReasonCode: 'subscription_amended', creditReasonParams: { effectiveDate: day },
      }))
    }
    for (const it of take(counts.pause)) {
      await timed('items.status_periods.create', () => exec('billing.items.status_periods.create', {
        billingItemId: it.id, status: 'paused', fromDate: day, toDate: addDays(day, 30), chargeBehavior: 'no_charge', reason: 'Customer request',
      }))
    }
    for (const it of take(counts.one_time)) {
      await timed('items.create(one_time)', () => exec('billing.items.create', {
        billAccountId: it.bill_account_id, type: 'one_time', billStartDate: day, description: pick(['Late payment fee', 'Router', 'Technician visit']),
        rateJson: { amount: pick([10, 149, 199]) }, taxRate: 23,
      }))
    }
    const per_op_ms = Object.fromEntries(Object.entries(timings).map(([k, v]) => {
      const sorted = [...v].sort((a, b) => a - b)
      return [k, { n: v.length, avg: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1), p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(1), max: +sorted.at(-1).toFixed(1) }]
    }))
    return { metrics: { per_op_ms, errors } }
  })
  return record
}

/**
 * Usage feed for `day`: each live usage account reports yesterday. A sample
 * goes through `billing.usage.create` (to measure the API path), the rest is
 * bulk-loaded the way a mediation import would land it.
 */
async function opUsage(day, viaCommand = 1000) {
  const accounts = await sql(`SELECT DISTINCT ON (i.bill_account_id) i.bill_account_id, i.uom_code
      FROM billing_items i JOIN billing_accounts a ON a.id = i.bill_account_id
     WHERE i.tenant_id = ? AND i.organization_id = ? AND i.type = 'usage' AND i.deleted_at IS NULL
       AND (i.bill_end_date IS NULL OR i.bill_end_date >= ?) AND a.billing_mode = 'postpaid'
     ORDER BY i.bill_account_id`, [scope.tenantId, scope.organizationId, day])
  const yesterday = addDays(day, -1)
  const sample = accounts.slice(0, viaCommand)
  const { record } = await measure('usage_create_command', { day, records: sample.length }, async () => {
    let failed = 0
    for (const a of sample) {
      try {
        await exec('billing.usage.create', {
          billAccountId: a.bill_account_id, uomCode: a.uom_code, quantity: Math.round(rnd() * 1000) / 100,
          periodStart: `${yesterday}T00:00:00Z`, periodEnd: `${yesterday}T00:00:00Z`, sourceRef: `sim-u-${a.bill_account_id}-${yesterday}`,
        })
      } catch { failed++ }
    }
    return { metrics: { failed } }
  })
  if (sample.length) record.ms_per_record = +(record.wall_ms / sample.length).toFixed(2)
  const restIds = accounts.slice(viaCommand)
  if (restIds.length && args['usage-bulk'] !== 'sql') {
    // The rest through `billing.usage.bulk_create` (POST /api/billing/usage/bulk), 1,000 per call.
    const { record: bulk } = await measure('usage_bulk_command', { day, records: restIds.length }, async () => {
      let created = 0
      let deduplicated = 0
      let failed = 0
      let calls = 0
      for (let i = 0; i < restIds.length; i += 1000) {
        const records = restIds.slice(i, i + 1000).map((a) => ({
          billAccountId: a.bill_account_id, uomCode: a.uom_code, quantity: Math.round(rnd() * 1000) / 100,
          periodStart: `${yesterday}T00:00:00Z`, periodEnd: `${yesterday}T00:00:00Z`, sourceRef: `sim-u-${a.bill_account_id}-${yesterday}`,
        }))
        const res = await exec('billing.usage.bulk_create', { records })
        created += res.created
        deduplicated += res.deduplicated
        failed += res.failed
        calls += 1
      }
      return { metrics: { created, deduplicated, failed, calls } }
    })
    bulk.ms_per_record = +(bulk.wall_ms / restIds.length).toFixed(2)
    bulk.ms_per_call = +(bulk.wall_ms / Math.max(1, bulk.calls)).toFixed(0)
  } else if (restIds.length) {
    await measure('usage_bulk_sql', { day, records: restIds.length }, async () => {
      await sql(`INSERT INTO billing_account_usage (organization_id, tenant_id, bill_account_id, uom_code, quantity,
                   period_start, period_end, source_ref, created_at, updated_at)
                 SELECT ?, ?, x.id::uuid, x.uom, round((random() * CASE WHEN x.uom = 'data_gb' THEN 1.2 ELSE 180 END)::numeric, 4),
                        ?::timestamptz, ?::timestamptz, 'sim-u-' || x.id || '-' || ?, now(), now()
                   FROM jsonb_to_recordset(?::jsonb) AS x(id text, uom text)
                 ON CONFLICT DO NOTHING`,
        [scope.organizationId, scope.tenantId, `${yesterday}T00:00:00Z`, `${yesterday}T00:00:00Z`, yesterday,
          JSON.stringify(restIds.map((a) => ({ id: a.bill_account_id, uom: a.uom_code })))])
      return {}
    })
  }
}

// ── commands ────────────────────────────────────────────────────────
switch (command) {
  case 'run':
    await opRun(args['as-of'], args.mode ?? 'real', args.trigger ?? 'schedule')
    break
  case 'post':
    await opPost(args.run, args.max ? Number(args.max) : Infinity, Number(args.batch ?? 100))
    break
  case 'import':
    await opImport(args.day, Number(args.rows ?? 5000))
    break
  case 'changes':
    await opChanges(args.day, Number(args.scale ?? 1))
    break
  case 'usage':
    await opUsage(args.day, Number(args['via-command'] ?? 1000))
    break
  case 'simulate': {
    const postMax = args['post-max'] ? Number(args['post-max']) : Infinity
    for (let day = args.from; day <= args.to; day = addDays(day, 1)) {
      console.error(`── ${day}`)
      if (!args['no-changes']) await opChanges(day, Number(args.scale ?? 1))
      if (!args['no-usage']) await opUsage(day, Number(args['usage-via-command'] ?? 1000))
      const runId = await opRun(day, 'real', 'schedule')
      if (runId && !args['no-post']) await opPost(runId, postMax)
      if (!args['no-import']) await opImport(day)
    }
    break
  }
  default:
    console.error('Unknown command. See the header of scripts/perf/billing/harness.mjs.')
    process.exitCode = 2
}
await rootEm.getDriver().close?.().catch?.(() => {})
process.exit(process.exitCode ?? 0)
