#!/usr/bin/env node
/**
 * Read-path benchmark of the billing REST API against a running app whose
 * DATABASE_URL is the perf database. Picks realistic ids (a big account, a
 * busy run) straight from the database, then times each GET.
 *
 *   BASE_URL=http://localhost:3000 DATABASE_URL=postgres://perf:perf@localhost:5434/perf \
 *   node scripts/perf/billing/api-bench.mjs [--runs 7] [--out results.jsonl]
 */
import fs from 'node:fs'
import { performance } from 'node:perf_hooks'
import pg from 'pg'

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, t, i, all) => {
  if (t.startsWith('--')) acc.push([t.slice(2), all[i + 1]?.startsWith('--') ? true : all[i + 1] ?? true])
  return acc
}, []))
const BASE = process.env.BASE_URL ?? 'http://localhost:3000'
const RUNS = Number(args.runs ?? 7)
if (!process.env.DATABASE_URL?.includes('perf')) throw new Error('DATABASE_URL must point at a perf database')

const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()
const one = async (q, p = []) => (await db.query(q, p)).rows[0]
const bigAccount = await one(`SELECT bill_account_id AS id FROM billing_invoices GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`)
const usageAccount = await one(`SELECT bill_account_id AS id FROM billing_account_usage GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`)
const prepaidAccount = await one(`SELECT id FROM billing_accounts WHERE billing_mode = 'prepaid' AND name LIKE 'Perf%' LIMIT 1`)
const busyRun = await one(`SELECT bill_run_id AS id FROM billing_run_outcomes GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`)
const invoice = await one(`SELECT id, number FROM billing_invoices WHERE number LIKE 'INV/2026/11/%' ORDER BY number LIMIT 1 OFFSET 500`)
const accountCount = await one(`SELECT count(*)::int AS n FROM billing_accounts`)
await db.end()

const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'email=admin@acme.com&password=secret',
})
const token = (await login.json()).token
if (!token) throw new Error(`login failed: ${login.status}`)
const headers = { authorization: `Bearer ${token}` }

const lastPage = Math.floor(accountCount.n / 50)
const endpoints = [
  ['accounts: first page', '/api/billing/accounts?page=1&pageSize=50'],
  ['accounts: deep page (offset)', `/api/billing/accounts?page=${lastPage}&pageSize=50`],
  ['accounts: sort next bill date', '/api/billing/accounts?page=1&pageSize=50&sortField=nextBillDate&sortDir=asc'],
  ['accounts: search by name', '/api/billing/accounts?page=1&pageSize=50&search=Customer%2042'],
  ['accounts: has overdue', '/api/billing/accounts?page=1&pageSize=50&hasOverdue=true'],
  ['accounts: filter prepaid', '/api/billing/accounts?page=1&pageSize=50&billingMode=prepaid'],
  ['account detail (list ?id=)', `/api/billing/accounts?id=${bigAccount.id}`],
  ['account summary', `/api/billing/accounts/${bigAccount.id}/summary`],
  ['account balance (prepaid)', `/api/billing/accounts/${prepaidAccount?.id}/balance`],
  ['account credit status', `/api/billing/accounts/${bigAccount.id}/credit-status`],
  ['items: of account', `/api/billing/items?billAccountId=${bigAccount.id}&pageSize=50`],
  ['items: all, first page', '/api/billing/items?page=1&pageSize=50'],
  ['invoices: first page', '/api/billing/invoices?page=1&pageSize=50'],
  ['invoices: of account', `/api/billing/invoices?billAccountId=${bigAccount.id}&pageSize=50`],
  ['invoices: overdue', '/api/billing/invoices?overdue=true&page=1&pageSize=50'],
  ['invoices: status posted', '/api/billing/invoices?status=posted&page=1&pageSize=50'],
  ['invoices: search by number', `/api/billing/invoices?search=${encodeURIComponent(invoice.number)}&pageSize=50`],
  ['invoices: of a run', `/api/billing/invoices?billRunId=${busyRun.id}&pageSize=50`],
  ['invoice detail', `/api/billing/invoices/${invoice.id}`],
  ['payments: first page', '/api/billing/payments?page=1&pageSize=50'],
  ['payments: unmatched', '/api/billing/payments?status=unmatched&page=1&pageSize=50'],
  ['payments: of account', `/api/billing/payments?billAccountId=${bigAccount.id}&pageSize=50`],
  ['payment imports', '/api/billing/payment-imports?page=1&pageSize=50'],
  ['runs: first page', '/api/billing/runs?page=1&pageSize=50'],
  ['run outcomes: busiest run', `/api/billing/run-outcomes?billRunId=${busyRun.id}&pageSize=50`],
  ['usage: of account', `/api/billing/usage?billAccountId=${usageAccount.id}&pageSize=50`],
  ['usage: unrated, all', '/api/billing/usage?rated=false&page=1&pageSize=50'],
  ['transactions: of prepaid account', `/api/billing/transactions?billAccountId=${prepaidAccount?.id}&pageSize=50`],
  ['statements: first page', '/api/billing/statements?page=1&pageSize=50'],
]

const results = []
for (const [name, url] of endpoints) {
  const times = []
  let status = 0
  let bytes = 0
  let total = null
  for (let i = 0; i < RUNS + 2; i++) {
    const t0 = performance.now()
    const res = await fetch(`${BASE}${url}`, { headers })
    const body = await res.text()
    const ms = performance.now() - t0
    status = res.status
    bytes = body.length
    try { total = JSON.parse(body).total ?? JSON.parse(body).totalCount ?? total } catch {}
    if (i >= 2) times.push(ms) // two warm-ups (dev compile, caches)
  }
  times.sort((a, b) => a - b)
  const row = {
    endpoint: name, url, status, total, kb: +(bytes / 1024).toFixed(1),
    median_ms: Math.round(times[Math.floor(times.length / 2)]),
    p95_ms: Math.round(times[Math.min(times.length - 1, Math.floor(times.length * 0.95))]),
    max_ms: Math.round(times.at(-1)),
  }
  results.push(row)
  console.log(JSON.stringify(row))
  if (args.out) fs.appendFileSync(args.out, JSON.stringify(row) + '\n')
}
