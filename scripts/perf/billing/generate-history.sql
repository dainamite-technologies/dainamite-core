-- Billing performance dataset: 12 months of history for N billing accounts.
--
-- Business story ("Perf Telco"): an ISP / SaaS seller went live on billing
-- on :golive. Customers that existed before go-live were migrated (their
-- cycle anchor is older), the rest signed up during the year. Every account
-- is billed by the daily scheduled Bill Run on its bill cycle day; the data
-- below is what 12 months of those runs, invoice posting and bank imports
-- would have left behind, and the account / item watermarks are consistent
-- with it, so the real engine can continue from :today.
--
-- Run (psql variables):
--   psql -v n=100000 -v org=<uuid> -v tenant=<uuid> -v today=2026-12-08 \
--        -v golive=2025-12-01 -f generate-history.sql
--
-- Everything this script writes carries a `perf-` source_ref / number
-- marker, so it never collides with the demo seed rows.

\set ON_ERROR_STOP on
\timing on

SELECT setseed(0.4242);

-- ── helpers ───────────────────────────────────────────────────────────
-- Day `d` of the month starting at `m`; a day past the month end means
-- the last day (same rule as BL/lib/billPeriod.ts).
CREATE OR REPLACE FUNCTION perf_clamp(m date, d int) RETURNS date
LANGUAGE sql IMMUTABLE AS $$
  SELECT (m + make_interval(days => least(d, extract(day FROM (m + interval '1 month' - interval '1 day'))::int) - 1))::date
$$;

DROP TABLE IF EXISTS perf_acc, perf_bd, perf_run, perf_item, perf_inv, perf_line, perf_pay CASCADE;

-- ── accounts ──────────────────────────────────────────────────────────
CREATE UNLOGGED TABLE perf_acc AS
SELECT
  i,
  gen_random_uuid() AS id,
  random() AS r_kind, random() AS r_mode, random() AS r_cycle, random() AS r_day,
  random() AS r_start, random() AS r_plan, random() AS r_addon, random() AS r_usage,
  random() AS r_churn, random() AS r_churn_at, random() AS r_cur, random() AS r_lang,
  random() AS r_inactive, random() AS r_onetime
FROM generate_series(1, :n) AS i;

ALTER TABLE perf_acc
  ADD COLUMN kind text, ADD COLUMN mode text, ADD COLUMN cycle text, ADD COLUMN step int,
  ADD COLUMN day int, ADD COLUMN anchor date, ADD COLUMN churn_at date, ADD COLUMN currency text,
  ADD COLUMN lang text, ADD COLUMN plan_price numeric, ADD COLUMN plan_name text,
  ADD COLUMN addon_price numeric, ADD COLUMN usage_kind text,
  ADD COLUMN next_bill date, ADD COLUMN last_bill date, ADD COLUMN k_next int,
  ADD COLUMN first_bill date, ADD COLUMN last_bd date;

UPDATE perf_acc SET
  kind = CASE WHEN r_kind < 0.70 THEN 'person' ELSE 'company' END,
  mode = CASE WHEN r_mode < 0.06 THEN 'prepaid' ELSE 'postpaid' END;

UPDATE perf_acc SET
  -- 88% monthly, 6% quarterly, 6% annual (prepaid: always monthly)
  cycle = CASE WHEN mode = 'prepaid' OR r_cycle < 0.94 THEN 'monthly' ELSE 'annually' END,
  step  = CASE WHEN mode = 'prepaid' OR r_cycle < 0.88 THEN 1 WHEN r_cycle < 0.94 THEN 3 ELSE 12 END,
  -- 40% on the default day 1, 3% on day 31 (month end), the rest spread 2..28
  day = CASE WHEN r_day < 0.40 THEN 1 WHEN r_day < 0.43 THEN 31
             ELSE 2 + floor((r_day - 0.43) / 0.57 * 27)::int END,
  -- 70% existed before go-live (anchor up to 3 years back), 30% signed up since
  anchor = CASE WHEN r_start < 0.70
             THEN (date_trunc('month', :'golive'::date) - make_interval(months => 1 + floor(r_start / 0.70 * 36)::int))::date
             ELSE (date_trunc('month', :'golive'::date) + make_interval(months => floor((r_start - 0.70) / 0.30 * 13)::int))::date END,
  currency = CASE WHEN r_cur < 0.92 THEN 'PLN' WHEN r_cur < 0.98 THEN 'EUR' ELSE 'USD' END,
  lang = CASE WHEN r_lang < 0.85 THEN 'pl' ELSE 'en' END;

UPDATE perf_acc SET
  plan_price = CASE WHEN kind = 'person'
    THEN (ARRAY[39.99, 59.99, 79.99, 119.99])[1 + floor(r_plan * 4)::int]
    ELSE (ARRAY[199, 499, 999, 2499])[1 + floor(r_plan * 4)::int] END,
  plan_name = CASE WHEN kind = 'person'
    THEN (ARRAY['Fiber 300', 'Fiber 600', 'Fiber 1G', 'Fiber 2G + TV'])[1 + floor(r_plan * 4)::int]
    ELSE (ARRAY['Business 500', 'Business 1G', 'Business 2G SLA', 'Enterprise 10G'])[1 + floor(r_plan * 4)::int] END,
  addon_price = CASE WHEN r_addon < 0.18 THEN 15 WHEN r_addon < 0.32 THEN 29.99 ELSE NULL END,
  usage_kind = CASE WHEN mode = 'prepaid' THEN NULL
                    WHEN r_usage < 0.30 THEN (CASE WHEN kind = 'person' THEN 'data' ELSE 'api' END)
                    ELSE NULL END;

-- First bill date = the cycle day in the anchor month.
UPDATE perf_acc SET first_bill = perf_clamp(anchor, day);

-- 9% churned during the year (service ended between max(go-live, first bill) and today).
UPDATE perf_acc SET churn_at = (greatest(:'golive'::date, first_bill)
    + floor(r_churn_at * greatest(1, (:'today'::date - greatest(:'golive'::date, first_bill))))::int)
  WHERE r_churn < 0.09 AND first_bill < :'today'::date;

-- Every bill date of the account from its first one, far enough past today.
CREATE UNLOGGED TABLE perf_bd AS
SELECT a.i, a.id AS account_id, k,
       perf_clamp((a.anchor + make_interval(months => k * a.step))::date, a.day) AS bill_date,
       perf_clamp((a.anchor + make_interval(months => (k + 1) * a.step))::date, a.day) AS next_date
FROM perf_acc a
CROSS JOIN LATERAL generate_series(0, ((date_part('year', age(:'today'::date, a.anchor)) * 12
                                        + date_part('month', age(:'today'::date, a.anchor)))::int / a.step) + 2) AS k;

-- next_bill_date = the first bill date on or after today (a bill date ON
-- today is due and not yet billed: today's scheduled run picks it up).
UPDATE perf_acc a SET k_next = s.k, next_bill = s.bill_date
FROM (SELECT DISTINCT ON (account_id) account_id, k, bill_date FROM perf_bd
      WHERE bill_date >= :'today'::date ORDER BY account_id, k) s
WHERE s.account_id = a.id;

-- last_bd = the last bill date already billed. The engine stores
-- last_bill_date = (that bill date − 1), the end of the arrears period it
-- closed, and billed_to_date = (next_bill_date − 1) on in-advance items.
UPDATE perf_acc a SET last_bd = b.bill_date, last_bill = b.bill_date - 1
FROM perf_bd b WHERE b.account_id = a.id AND b.k = a.k_next - 1;

-- Only the history the billing system holds: bill dates since go-live, before next.
DELETE FROM perf_bd b USING perf_acc a
 WHERE b.account_id = a.id AND (b.bill_date < :'golive'::date OR b.k >= a.k_next);
CREATE INDEX ON perf_bd (account_id, bill_date);

-- ── one scheduled run per day since go-live ───────────────────────────
CREATE UNLOGGED TABLE perf_run AS
SELECT d::date AS day, gen_random_uuid() AS id
FROM generate_series(:'golive'::date, :'today'::date - 1, interval '1 day') AS d;
CREATE UNIQUE INDEX ON perf_run (day);

INSERT INTO billing_accounts (id, organization_id, tenant_id, customer_id, name, currency_code,
  bill_cycle, bill_cycle_interval, bill_cycle_day, invoice_email, invoice_language, tax_id,
  invoice_address, next_bill_date, last_bill_date, is_active, created_at, updated_at,
  billing_mode, credit_limit, customer_kind, payment_terms_days, auto_send_invoice)
SELECT a.id, :'org', :'tenant',
  'perf-cust-' || a.i,
  CASE WHEN a.kind = 'person' THEN 'Perf Customer ' || a.i ELSE 'Perf Company ' || a.i || ' Sp. z o.o.' END,
  a.currency, a.cycle, CASE WHEN a.cycle = 'annually' THEN 1 ELSE a.step END, a.day::text,
  'billing+' || a.i || '@perf.invalid', a.lang,
  CASE WHEN a.kind = 'company' THEN 'PL' || lpad((a.i::bigint * 7919 % 10000000000)::text, 10, '0') ELSE NULL END,
  jsonb_build_object('line1', 'ul. Testowa ' || (a.i % 200 + 1), 'city', (ARRAY['Warszawa','Kraków','Gdańsk','Wrocław','Poznań'])[1 + a.i % 5],
                     'postal_code', lpad((a.i % 99)::text, 2, '0') || '-' || lpad((a.i % 999)::text, 3, '0'), 'country', 'PL'),
  a.next_bill, a.last_bill,
  NOT (a.churn_at IS NOT NULL AND a.r_inactive < 0.5),
  greatest(a.first_bill::timestamptz, :'golive'::date::timestamptz) - interval '3 days',
  greatest(a.first_bill::timestamptz, :'golive'::date::timestamptz),
  a.mode, CASE WHEN a.mode = 'prepaid' THEN 0 ELSE 0 END, a.kind, NULL, false
FROM perf_acc a;

-- ── items ─────────────────────────────────────────────────────────────
-- The billed_to_date watermark is consistent with next_bill_date: an
-- in-advance item billed through (next − 1). An item that ended before
-- the last billed date already got its credit; one that ended inside the
-- current paid period gets the proration credit on the next run.
CREATE UNLOGGED TABLE perf_item AS
SELECT gen_random_uuid() AS id, a.id AS account_id, a.i, 'plan'::text AS role, 'recurring'::text AS type,
       a.first_bill AS start_date, a.churn_at AS end_date, a.plan_name AS description,
       jsonb_build_object('unit_price', a.plan_price) AS rate_json, NULL::text AS uom
FROM perf_acc a
UNION ALL
SELECT gen_random_uuid(), a.id, a.i, 'addon', 'recurring', a.first_bill, a.churn_at,
       CASE WHEN a.addon_price = 15 THEN 'Static IP' ELSE 'TV Pack' END,
       jsonb_build_object('unit_price', a.addon_price), NULL
FROM perf_acc a WHERE a.addon_price IS NOT NULL
UNION ALL
SELECT gen_random_uuid(), a.id, a.i, 'usage', 'usage', a.first_bill, a.churn_at,
       CASE WHEN a.usage_kind = 'data' THEN 'Mobile data over limit' ELSE 'API calls' END,
       CASE WHEN a.usage_kind = 'data' THEN jsonb_build_object('unit_price', 5)
            ELSE '{"model":"graduated","tiers":[{"up_to":1000,"unit_price":0.5},{"up_to":10000,"unit_price":0.3},{"up_to":null,"unit_price":0.1}]}'::jsonb END,
       CASE WHEN a.usage_kind = 'data' THEN 'data_gb' ELSE 'api_calls_1k' END
FROM perf_acc a WHERE a.usage_kind IS NOT NULL
UNION ALL
-- activation fee for accounts that signed up after go-live (billed on their first invoice)
SELECT gen_random_uuid(), a.id, a.i, 'activation', 'one_time', a.first_bill, NULL, 'Activation fee',
       jsonb_build_object('amount', CASE WHEN a.kind = 'person' THEN 99 ELSE 499 END), NULL
FROM perf_acc a WHERE a.first_bill >= :'golive'::date AND a.first_bill < :'today'::date
UNION ALL
-- 1.5% of live accounts have a pending one-time charge (device instalment) for the coming cycle
SELECT gen_random_uuid(), a.id, a.i, 'device', 'one_time', (:'today'::date + (a.i % 25) - 5), NULL, 'Router replacement',
       jsonb_build_object('amount', 249), NULL
FROM perf_acc a WHERE a.r_onetime < 0.015 AND a.churn_at IS NULL AND a.mode = 'postpaid';

INSERT INTO billing_items (id, organization_id, tenant_id, bill_account_id, type, bill_start_date,
  bill_end_date, description, rate_json, uom_code, source_ref, currency_mismatch, billed_to_date,
  is_active, created_at, updated_at, charge_timing, prorate, tax_rate, price_basis, phases_enabled)
SELECT it.id, :'org', :'tenant', it.account_id, it.type, it.start_date, it.end_date, it.description,
  it.rate_json, it.uom, 'perf-' || it.i || '-' || it.role, false,
  CASE
    WHEN it.type = 'recurring' AND a.last_bill IS NULL THEN NULL
    WHEN it.type = 'recurring' AND it.end_date IS NOT NULL AND it.end_date < a.last_bd THEN it.end_date
    WHEN it.type = 'recurring' THEN a.next_bill - 1
    WHEN it.role = 'activation' THEN it.start_date + 30
    ELSE NULL
  END,
  it.end_date IS NULL OR it.end_date >= :'today'::date,
  a.first_bill::timestamptz - interval '3 days', greatest(a.first_bill::timestamptz, :'golive'::date::timestamptz),
  'in_advance', true, 23, 'net', false
FROM perf_item it JOIN perf_acc a ON a.id = it.account_id;

-- ── invoices (postpaid history) ───────────────────────────────────────
CREATE UNLOGGED TABLE perf_inv AS
SELECT gen_random_uuid() AS id, b.account_id, b.i, b.bill_date, b.next_date, b.k,
       r.id AS run_id, random() AS r_pay, random() AS r_days,
       0::numeric AS net, 0::numeric AS tax, NULL::date AS p_start, NULL::date AS p_end
FROM perf_bd b
JOIN perf_acc a ON a.id = b.account_id
JOIN perf_run r ON r.day = b.bill_date
WHERE a.mode = 'postpaid' AND (a.churn_at IS NULL OR b.bill_date <= a.churn_at);

CREATE UNLOGGED TABLE perf_line AS
SELECT v.id AS invoice_id, it.id AS item_id, it.type, it.role, it.description,
       CASE
         WHEN it.type = 'recurring' THEN 1
         WHEN it.type = 'one_time' THEN 1
         ELSE round((5 + random() * (CASE WHEN it.uom = 'data_gb' THEN 20 ELSE 4000 END))::numeric, 0)
       END AS qty,
       it.rate_json, it.uom,
       CASE WHEN it.type = 'usage' THEN (v.bill_date - (v.next_date - v.bill_date)) ELSE v.bill_date END AS sp_start,
       CASE WHEN it.type = 'usage' THEN v.bill_date - 1 ELSE v.next_date - 1 END AS sp_end
FROM perf_inv v
JOIN perf_item it ON it.account_id = v.account_id
JOIN perf_acc a ON a.id = v.account_id
WHERE (it.type = 'recurring' AND (it.end_date IS NULL OR it.end_date >= v.bill_date))
   OR (it.type = 'usage' AND v.k > 0)
   OR (it.role = 'activation' AND v.bill_date = a.first_bill);

ALTER TABLE perf_line ADD COLUMN unit_price numeric, ADD COLUMN net numeric, ADD COLUMN line_number int;
UPDATE perf_line SET unit_price = CASE
    WHEN type = 'one_time' THEN (rate_json->>'amount')::numeric
    WHEN rate_json ? 'unit_price' THEN (rate_json->>'unit_price')::numeric
    ELSE 0.3 END;
-- graduated API tiers: 0.5 up to 1000, 0.3 up to 10000, 0.1 above
UPDATE perf_line SET net = CASE
    WHEN uom = 'api_calls_1k' THEN round(least(qty, 1000) * 0.5 + greatest(least(qty, 10000) - 1000, 0) * 0.3 + greatest(qty - 10000, 0) * 0.1, 4)
    ELSE round(qty * unit_price, 4) END;
UPDATE perf_line l SET line_number = s.n
FROM (SELECT ctid, row_number() OVER (PARTITION BY invoice_id ORDER BY type DESC, role) AS n FROM perf_line) s
WHERE s.ctid = l.ctid;

UPDATE perf_inv v SET net = s.net, tax = s.tax, p_start = s.p_start, p_end = s.p_end
FROM (SELECT invoice_id, sum(net) AS net, sum(round(net * 0.23, 4)) AS tax, min(sp_start) AS p_start, max(sp_end) AS p_end
        FROM perf_line GROUP BY invoice_id) s
WHERE s.invoice_id = v.id;
DELETE FROM perf_inv WHERE net = 0;

-- Numbers: INV/YYYY/MM/NNNNNN per issue month, after any number already used.
ALTER TABLE perf_inv ADD COLUMN number text, ADD COLUMN status text, ADD COLUMN paid numeric,
  ADD COLUMN paid_on date, ADD COLUMN due date;
UPDATE perf_inv v SET number = 'INV/' || to_char(v.bill_date, 'YYYY/MM') || '/' || lpad((s.n + coalesce((
    SELECT q.next_value - 1 FROM billing_document_sequences q
     WHERE q.organization_id = :'org' AND q.series = 'invoice' AND q.scope_key = to_char(v.bill_date, 'YYYY-MM')), 0))::text, 6, '0')
FROM (SELECT id, row_number() OVER (PARTITION BY date_trunc('month', bill_date) ORDER BY bill_date, i) AS n FROM perf_inv) s
WHERE s.id = v.id;

-- Payment behaviour: 95.5% of past-due invoices paid, 2% half paid, 2.5% overdue;
-- of invoices not yet due, 35% already paid.
UPDATE perf_inv SET due = bill_date + 14;
UPDATE perf_inv SET
  status = CASE
    WHEN due < :'today'::date AND r_pay < 0.955 THEN 'paid'
    WHEN due < :'today'::date AND r_pay < 0.975 THEN 'partially_paid'
    WHEN due < :'today'::date THEN 'posted'
    WHEN r_pay < 0.35 THEN 'paid'
    ELSE 'posted' END;
UPDATE perf_inv SET
  paid = CASE status WHEN 'paid' THEN round(net + tax, 2) WHEN 'partially_paid' THEN round((net + tax) / 2, 2) ELSE 0 END,
  paid_on = least(bill_date + floor(r_days * 21)::int, :'today'::date - 1);

INSERT INTO billing_invoices (id, organization_id, tenant_id, bill_account_id, document_type, number,
  series, status, test_run, bill_run_id, bill_date, period_start, period_end, issue_date, due_date,
  currency_code, subtotal_net, tax_total, total_gross, paid_total, credited_total, outstanding,
  buyer_snapshot, seller_snapshot, posted_at, metadata, created_at, updated_at)
SELECT v.id, :'org', :'tenant', v.account_id, 'invoice', v.number, 'invoice', v.status, false, v.run_id,
  v.bill_date,
  v.p_start, v.p_end,
  v.bill_date, v.due, a.currency, v.net, v.tax, v.net + v.tax, v.paid, 0, (v.net + v.tax) - v.paid,
  jsonb_build_object('name', CASE WHEN a.kind = 'person' THEN 'Perf Customer ' || a.i ELSE 'Perf Company ' || a.i || ' Sp. z o.o.' END,
                     'customer_id', 'perf-cust-' || a.i, 'customer_kind', a.kind, 'bill_account_id', a.id,
                     'invoice_email', 'billing+' || a.i || '@perf.invalid', 'invoice_language', a.lang),
  (SELECT jsonb_build_object('legal_name', s.legal_name, 'tax_id', s.tax_id, 'iban', s.iban, 'bic', s.bic,
          'bank_name', s.bank_name, 'address', s.seller_address, 'organization_id', s.organization_id)
     FROM billing_settings s WHERE s.organization_id = :'org' LIMIT 1),
  v.bill_date::timestamptz + interval '2 hours 5 minutes',
  jsonb_build_object('draft_number', 'DRAFT-PERF-' || v.i || '-' || v.k),
  v.bill_date::timestamptz + interval '2 hours', v.paid_on::timestamptz + interval '9 hours'
FROM perf_inv v JOIN perf_acc a ON a.id = v.account_id;

INSERT INTO billing_invoice_lines (id, organization_id, tenant_id, invoice_id, line_number,
  billing_item_id, billing_type, description, quantity, unit_price_net, tax_rate, net_amount,
  tax_amount, gross_amount, service_period_start, service_period_end, metadata, created_at, updated_at)
SELECT gen_random_uuid(), :'org', :'tenant', l.invoice_id, l.line_number, l.item_id, l.type,
  l.description || CASE WHEN l.type = 'usage' THEN ' - ' || l.qty || ' ' || l.uom ELSE '' END,
  l.qty, CASE WHEN l.uom = 'api_calls_1k' THEN round(l.net / nullif(l.qty, 0), 4) ELSE l.unit_price END,
  23, l.net, round(l.net * 0.23, 4), l.net + round(l.net * 0.23, 4), l.sp_start, l.sp_end,
  CASE WHEN l.type = 'recurring' THEN '{"charge_timing":"in_advance"}'::jsonb ELSE NULL END,
  now(), now()
FROM perf_line l JOIN perf_inv v ON v.id = l.invoice_id;

INSERT INTO billing_document_sequences (id, organization_id, tenant_id, series, scope_key, next_value, created_at, updated_at)
SELECT gen_random_uuid(), :'org', :'tenant', 'invoice', to_char(bill_date, 'YYYY-MM'),
       max(split_part(number, '/', 4)::int) + 1, now(), now()
FROM perf_inv GROUP BY to_char(bill_date, 'YYYY-MM')
ON CONFLICT DO NOTHING;
UPDATE billing_document_sequences q SET next_value = s.nv
FROM (SELECT to_char(bill_date, 'YYYY-MM') AS sk, max(split_part(number, '/', 4)::int) + 1 AS nv FROM perf_inv GROUP BY 1) s
WHERE q.organization_id = :'org' AND q.series = 'invoice' AND q.scope_key = s.sk AND q.next_value < s.nv;

-- ── payments + allocations (bank CSV imports, auto-matched by number) ─
INSERT INTO billing_payments (id, organization_id, tenant_id, received_at, amount, currency_code,
  reference, payer_name, payer_account, source, bill_account_id, status, unallocated_amount,
  match_reason, source_ref, metadata, created_at, updated_at)
SELECT v.id, :'org', :'tenant', v.paid_on, v.paid, a.currency, 'Payment ' || v.number,
  CASE WHEN a.kind = 'person' THEN 'Perf Customer ' || a.i ELSE 'Perf Company ' || a.i END,
  'PL' || lpad((a.i::bigint * 104729 % 100000000)::text, 26, '0'), 'csv', a.id, 'allocated', 0, NULL,
  'perf:' || v.id, NULL, v.paid_on::timestamptz + interval '9 hours', v.paid_on::timestamptz + interval '9 hours'
FROM perf_inv v JOIN perf_acc a ON a.id = v.account_id WHERE v.paid > 0;
-- payment id = invoice id is fine (different tables); allocations link them.
INSERT INTO billing_allocations (id, organization_id, tenant_id, source_type, source_id, invoice_id,
  bill_account_id, amount, currency_code, allocated_by, created_at, updated_at)
SELECT gen_random_uuid(), :'org', :'tenant', 'payment', v.id, v.id, v.account_id, v.paid, a.currency, 'auto',
  v.paid_on::timestamptz + interval '9 hours', v.paid_on::timestamptz + interval '9 hours'
FROM perf_inv v JOIN perf_acc a ON a.id = v.account_id WHERE v.paid > 0;

-- ── prepaid ledger (charges per bill date, top-ups every second cycle) ─
WITH moves AS (
  SELECT a.id AS account_id, a.currency, b.bill_date, 1 AS ord, 'topup'::text AS type,
         CASE WHEN b.k % 2 = 0 OR b.bill_date = (SELECT min(bill_date) FROM perf_bd x WHERE x.account_id = a.id)
              THEN a.plan_price * 2 ELSE 0 END AS amount, 'Top-Up' AS description, NULL::jsonb AS metadata
  FROM perf_acc a JOIN perf_bd b ON b.account_id = a.id
  WHERE a.mode = 'prepaid' AND (a.churn_at IS NULL OR b.bill_date <= a.churn_at)
  UNION ALL
  SELECT a.id, a.currency, b.bill_date, 2, 'recurring', -a.plan_price, a.plan_name,
         jsonb_build_object('bill_date', b.bill_date, 'net', a.plan_price::text, 'tax', '0.0000', 'tax_rate', '0',
                            'tax_point', 'topup', 'charge_timing', 'in_advance', 'bill_run_id', r.id,
                            'service_period_start', b.bill_date, 'service_period_end', b.next_date - 1)
  FROM perf_acc a JOIN perf_bd b ON b.account_id = a.id JOIN perf_run r ON r.day = b.bill_date
  WHERE a.mode = 'prepaid' AND (a.churn_at IS NULL OR b.bill_date <= a.churn_at)
), ledger AS (
  SELECT *, sum(amount) OVER (PARTITION BY account_id ORDER BY bill_date, ord ROWS UNBOUNDED PRECEDING) AS balance_after
  FROM moves WHERE amount <> 0
)
INSERT INTO billing_account_transactions (id, organization_id, tenant_id, bill_account_id, type, amount,
  currency_code, balance_after, description, source_ref, metadata, created_at)
SELECT gen_random_uuid(), :'org', :'tenant', account_id, CASE WHEN type = 'topup' THEN 'adjustment' ELSE type END,
  amount, currency, balance_after, description, 'perf-' || account_id || '-' || bill_date || '-' || ord,
  coalesce(metadata, '{"manual": true}'::jsonb),
  bill_date::timestamptz + make_interval(hours => 2, secs => ord)
FROM ledger;

INSERT INTO billing_account_balances (id, organization_id, tenant_id, bill_account_id, currency_code,
  balance, last_movement_at, created_at, updated_at)
SELECT gen_random_uuid(), :'org', :'tenant', a.id, a.currency,
  coalesce((SELECT sum(t.amount) FROM billing_account_transactions t WHERE t.bill_account_id = a.id), 0),
  (SELECT max(t.created_at) FROM billing_account_transactions t WHERE t.bill_account_id = a.id),
  now(), now()
FROM perf_acc a WHERE a.mode = 'prepaid';

-- ── usage records: one per day for the last 95 days ───────────────────
-- Records up to the last billed arrears end are rated by the run of the
-- bill date that billed them; the rest wait for the next run.
INSERT INTO billing_account_usage (id, organization_id, tenant_id, bill_account_id, uom_code, quantity,
  period_start, period_end, source_ref, rated_in_bill_run_id, created_at, updated_at)
SELECT gen_random_uuid(), :'org', :'tenant', a.id, it.uom,
  round((random() * CASE WHEN it.uom = 'data_gb' THEN 1.2 ELSE 180 END)::numeric, 4),
  d::timestamptz, d::timestamptz, 'perf-u-' || a.i || '-' || d::date,
  CASE WHEN d::date < a.last_bd THEN (
    SELECT r.id FROM perf_bd b JOIN perf_run r ON r.day = b.bill_date
     WHERE b.account_id = a.id AND b.bill_date > d::date ORDER BY b.bill_date LIMIT 1) END,
  d::timestamptz + interval '1 day 1 hour', d::timestamptz + interval '1 day 1 hour'
FROM perf_acc a
JOIN perf_item it ON it.account_id = a.id AND it.type = 'usage'
CROSS JOIN LATERAL generate_series(greatest(:'today'::date - 95, a.first_bill), least(:'today'::date - 1, coalesce(a.churn_at, :'today'::date - 1)), interval '1 day') AS d;

-- ── run history ───────────────────────────────────────────────────────
INSERT INTO billing_runs (id, organization_id, tenant_id, triggered_by, dry_run, test_mode, as_of_date,
  started_at, finished_at, status, summary, is_active, created_at, updated_at)
SELECT r.id, :'org', :'tenant', 'schedule', false, false, r.day,
  r.day::timestamptz + interval '2 hours', r.day::timestamptz + interval '2 hours 4 minutes', 'completed',
  jsonb_build_object('accounts_processed', coalesce(s.n, 0), 'drafts_created', coalesce(s.drafts, 0),
                     'cycles_processed', coalesce(s.n, 0), 'accounts_failed', 0, 'accounts_with_warnings', 0,
                     'drafts_skipped_existing', 0, 'statements_created', 0, 'statements_skipped_existing', 0,
                     'usage_records_rated', 0),
  true, r.day::timestamptz + interval '2 hours', r.day::timestamptz + interval '2 hours 4 minutes'
FROM perf_run r
LEFT JOIN (SELECT b.bill_date, count(*) AS n, count(v.id) AS drafts
             FROM perf_bd b LEFT JOIN perf_inv v ON v.account_id = b.account_id AND v.bill_date = b.bill_date
            GROUP BY b.bill_date) s ON s.bill_date = r.day;

INSERT INTO billing_run_outcomes (id, organization_id, tenant_id, bill_run_id, bill_account_id, status,
  draft_invoice_id, cycles, is_active, created_at, updated_at)
SELECT gen_random_uuid(), :'org', :'tenant', r.id, b.account_id, 'success', v.id,
  jsonb_build_array(jsonb_build_object('bill_date', b.bill_date, 'period_start', b.bill_date,
    'period_end', b.next_date - 1, 'status', CASE WHEN v.id IS NULL THEN 'empty' ELSE 'invoiced' END,
    'line_count', CASE WHEN v.id IS NULL THEN 0 ELSE 1 END, 'total_net', coalesce(v.net, 0)::text, 'invoice_id', v.id)),
  true, b.bill_date::timestamptz + interval '2 hours', b.bill_date::timestamptz + interval '2 hours'
FROM perf_bd b
JOIN perf_run r ON r.day = b.bill_date
LEFT JOIN perf_inv v ON v.account_id = b.account_id AND v.bill_date = b.bill_date;

ANALYZE;

SELECT 'accounts' AS what, count(*) FROM billing_accounts
UNION ALL SELECT 'items', count(*) FROM billing_items
UNION ALL SELECT 'invoices', count(*) FROM billing_invoices
UNION ALL SELECT 'invoice_lines', count(*) FROM billing_invoice_lines
UNION ALL SELECT 'payments', count(*) FROM billing_payments
UNION ALL SELECT 'allocations', count(*) FROM billing_allocations
UNION ALL SELECT 'usage', count(*) FROM billing_account_usage
UNION ALL SELECT 'transactions', count(*) FROM billing_account_transactions
UNION ALL SELECT 'runs', count(*) FROM billing_runs
UNION ALL SELECT 'run_outcomes', count(*) FROM billing_run_outcomes
UNION ALL SELECT 'due_today', count(*) FROM billing_accounts WHERE next_bill_date <= :'today'::date AND deleted_at IS NULL;
