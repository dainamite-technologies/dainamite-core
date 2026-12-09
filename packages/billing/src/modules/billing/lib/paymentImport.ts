import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingPaymentImport, type PaymentImportStatus } from '../data/entities'
import { withAccountLock } from './accountLock'
import {
  allocate,
  applyAccountCredit,
  emptyEffects,
  loadOpenReceivables,
  mergeEffects,
  toCents,
  type AllocationEffects,
  type ArScope,
} from './allocation'
import { parsePaymentCsv, sourceRefsForRows, type PaymentCsvRow } from './paymentCsv'
import { extractInvoiceTokens, matchPayment, type MatchableDocument } from './paymentMatcher'

/**
 * CSV payment import (Spec C, C-D4), run as a queued job (perf spec
 * 2026-12-08, Phases 3 and 3b).
 *
 * The upload request only parses the file and stores the batch
 * (`createPaymentImport`, status `queued`, the file kept in `source_content`).
 * The worker then calls `processPaymentImport`:
 *
 *   1. claims the batch (`queued | processing | failed` -> `processing`);
 *   2. duplicate guard: one query for the file's source refs (P-D7). Rows
 *      already stored by THIS import (an earlier, interrupted attempt) are
 *      resumed, not counted as duplicates;
 *   3. one batched invoice-number lookup for every token of the file (P-D6);
 *   4. inserts the new rows in set-based batches (`ON CONFLICT DO NOTHING`, so
 *      a concurrent import of the same lines costs a duplicate, not a failure);
 *   5. per account, inside `withAccountLock` on a fresh fork: allocates to the
 *      referenced invoices (oldest due first), then spends the remainder as
 *      credit on the account's other open receivables (D12). Payments are
 *      plain data here, so the cost per account stays constant;
 *   6. finalises the batch counts and clears `source_content`.
 *
 * Returns the summary plus the allocation effects; the caller emits events
 * after everything committed.
 */

export const PAYMENT_IMPORT_QUEUE = 'billing-payment-imports'
export const PAYMENT_IMPORT_JOB_TYPE = 'billing.payments.import'
export const PAYMENT_IMPORT_INSERT_BATCH = 500
const MAX_STORED_ERRORS = 200

export type ImportCounts = {
  allocated: number
  partially_allocated: number
  matched: number
  unmatched: number
  duplicate: number
  rejected: number
}

export type ImportSummary = {
  importId: string
  fileName: string
  rowCount: number
  counts: ImportCounts
  errors: Array<{ row: number; message: string }>
}

export type QueuedPaymentImport = {
  importId: string
  fileName: string
  rowCount: number
  status: PaymentImportStatus
  progressJobId: string | null
}

export type PaymentImportJob = {
  importId: string
  progressJobId: string | null
  tenantId: string
  organizationId: string
  userId: string | null
}

export type ImportProgress = (processed: number, total: number) => Promise<void> | void

function emptyCounts(): ImportCounts {
  return { allocated: 0, partially_allocated: 0, matched: 0, unmatched: 0, duplicate: 0, rejected: 0 }
}

function textArray(values: string[]): string {
  return `{${values.map((value) => `"${value.replace(/["\\]/g, '')}"`).join(',')}}`
}

/** Live payments holding one of the refs: `source_ref -> import_id`. */
async function existingSourceRefs(em: EntityManager, scope: ArScope, refs: string[]): Promise<Map<string, string | null>> {
  if (refs.length === 0) return new Map()
  const rows = (await em.execute(
    `SELECT source_ref, import_id FROM billing_payments
      WHERE tenant_id = ? AND organization_id = ? AND deleted_at IS NULL AND source_ref = ANY(?::text[])`,
    [scope.tenantId, scope.organizationId, textArray(refs)],
  )) as unknown as Array<{ source_ref: string; import_id: string | null }>
  return new Map((rows ?? []).map((row) => [row.source_ref, row.import_id]))
}

/** Batched lookup of every number-like token of the file (one query). */
export async function lookupDocumentsByNumber(
  em: EntityManager,
  scope: ArScope,
  references: Array<string | null>,
): Promise<Map<string, MatchableDocument>> {
  const tokens = [...new Set(references.flatMap((ref) => extractInvoiceTokens(ref)))]
  if (tokens.length === 0) return new Map()
  const rows = (await em.execute(
    `SELECT i.id, i.number, i.bill_account_id, a.billing_mode, i.currency_code, i.document_type, i.status, i.outstanding
       FROM billing_invoices i
       JOIN billing_accounts a ON a.id = i.bill_account_id AND a.tenant_id = i.tenant_id
      WHERE i.tenant_id = ? AND i.organization_id = ? AND i.deleted_at IS NULL AND i.test_run = false
        AND i.series IS NOT NULL
        AND upper(i.number) = ANY(?::text[])`,
    [scope.tenantId, scope.organizationId, textArray(tokens)],
  )) as unknown as Array<{
    id: string
    number: string
    bill_account_id: string
    billing_mode: string
    currency_code: string
    document_type: string
    status: string
    outstanding: string
  }>
  const map = new Map<string, MatchableDocument>()
  for (const row of rows ?? []) {
    map.set(row.number.toUpperCase(), {
      invoiceId: row.id,
      number: row.number,
      billAccountId: row.bill_account_id,
      billingMode: row.billing_mode,
      currencyCode: row.currency_code,
      documentType: row.document_type,
      status: row.status,
      outstanding: row.outstanding,
    })
  }
  return map
}

// ─── Upload side ─────────────────────────────────────────────────

/**
 * Parses the file and stores the batch as `queued`. A fatal file error
 * (header, empty, too many rows) is a 400 and stores nothing. Row errors are
 * kept on the batch and counted as `rejected`.
 */
export async function createPaymentImport(
  em: EntityManager,
  params: { scope: ArScope; fileName: string; content: string; userId?: string | null },
): Promise<QueuedPaymentImport> {
  const { scope } = params
  const parsed = parsePaymentCsv(params.content)
  if (parsed.fatal) {
    throw new CrudHttpError(400, { error: parsed.fatal, code: 'billing.payment_import.invalid_file' })
  }
  const now = new Date()
  const batch = em.create(BillingPaymentImport, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    fileName: params.fileName,
    rowCount: parsed.rows.length + parsed.errors.length,
    userId: params.userId ?? null,
    status: 'queued',
    counts: { ...emptyCounts(), rejected: parsed.errors.length },
    errors: parsed.errors.slice(0, MAX_STORED_ERRORS),
    sourceContent: params.content,
    createdAt: now,
    updatedAt: now,
  })
  em.persist(batch)
  await em.flush()
  return { importId: batch.id, fileName: batch.fileName, rowCount: batch.rowCount, status: 'queued', progressJobId: null }
}

export async function setPaymentImportProgressJob(em: EntityManager, scope: ArScope, importId: string, progressJobId: string): Promise<void> {
  await em.execute(
    `UPDATE billing_payment_imports SET progress_job_id = ?, updated_at = now()
      WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [progressJobId, importId, scope.tenantId, scope.organizationId],
  )
}

/**
 * Marks a batch `failed` with the reason. The file stays in `source_content`
 * so a queue retry or the operator's retry (`requeueFailedImport`) can resume
 * it (the claim accepts `failed`), until `purgeFailedImportFiles` clears it.
 */
export async function failPaymentImport(em: EntityManager, scope: ArScope, importId: string, message: string): Promise<void> {
  await em.execute(
    `UPDATE billing_payment_imports SET status = 'failed', error_message = ?, updated_at = now()
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND status IN ('queued', 'processing')`,
    [message.slice(0, 2000), importId, scope.tenantId, scope.organizationId],
  )
}

/**
 * Operator retry of a `failed` batch (perf spec 2026-12-08, follow-up):
 * back to `queued` when its file is still stored; the caller opens a progress
 * job and enqueues it. Processing resumes the batch (rows already stored are
 * kept, not counted as duplicates). Errors: 404 no such batch, 409
 * `billing.payment_import.not_failed` (only a failed batch is retried) or
 * `billing.payment_import.file_purged` (upload the file again).
 */
export async function requeueFailedImport(
  em: EntityManager,
  scope: ArScope,
  importId: string,
): Promise<QueuedPaymentImport> {
  const rows = (await em.execute(
    `UPDATE billing_payment_imports SET status = 'queued', error_message = NULL, updated_at = now()
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL
        AND status = 'failed' AND source_content IS NOT NULL
      RETURNING file_name, row_count`,
    [importId, scope.tenantId, scope.organizationId],
  )) as unknown as Array<{ file_name: string; row_count: number }>
  const row = rows?.[0]
  if (row) {
    return { importId, fileName: row.file_name, rowCount: Number(row.row_count), status: 'queued', progressJobId: null }
  }
  const current = (await em.execute(
    `SELECT status, (source_content IS NOT NULL) AS file_stored FROM billing_payment_imports
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL`,
    [importId, scope.tenantId, scope.organizationId],
  )) as unknown as Array<{ status: string; file_stored: boolean }>
  const found = current?.[0]
  if (!found) throw new CrudHttpError(404, { error: 'Import not found', code: 'billing.payment_import.not_found' })
  if (found.status !== 'failed') {
    throw new CrudHttpError(409, { error: 'Only a failed import can be retried', code: 'billing.payment_import.not_failed' })
  }
  throw new CrudHttpError(409, {
    error: 'The file of this import is no longer stored; upload it again',
    code: 'billing.payment_import.file_purged',
  })
}

/** Days a failed import keeps its file (payer bank data) for a retry. */
export const FAILED_IMPORT_FILE_RETENTION_DAYS = 30

/**
 * Clears the stored file (`source_content`, payer names and bank accounts) of
 * imports that will not be processed any more: failed for longer than
 * `FAILED_IMPORT_FILE_RETENTION_DAYS`, or deleted. A completed import clears
 * its file itself; queued and processing batches keep it. Run daily per
 * tenant (`workers/purge-payment-import-files.ts`). Returns how many files
 * were cleared.
 */
export async function purgeFailedImportFiles(
  em: EntityManager,
  scope: { tenantId?: string | null; organizationId?: string | null },
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - FAILED_IMPORT_FILE_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const where: string[] = [
    'source_content IS NOT NULL',
    `((status = 'failed' AND updated_at < ?) OR deleted_at IS NOT NULL)`,
  ]
  const params: unknown[] = [cutoff]
  if (scope.tenantId) {
    where.push('tenant_id = ?')
    params.push(scope.tenantId)
  }
  if (scope.organizationId) {
    where.push('organization_id = ?')
    params.push(scope.organizationId)
  }
  const rows = (await em.execute(
    `UPDATE billing_payment_imports SET source_content = NULL, updated_at = now()
      WHERE ${where.join(' AND ')}
      RETURNING id`,
    params,
  )) as unknown as Array<{ id: string }>
  return rows?.length ?? 0
}

// ─── Worker side ─────────────────────────────────────────────────

type ClaimedImport = {
  file_name: string
  row_count: number
  source_content: string | null
  progress_job_id: string | null
}

async function claimImport(em: EntityManager, scope: ArScope, importId: string): Promise<ClaimedImport | null> {
  const rows = (await em.execute(
    `UPDATE billing_payment_imports SET status = 'processing', error_message = NULL, updated_at = now()
      WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL
        AND status IN ('queued', 'processing', 'failed') AND source_content IS NOT NULL
      RETURNING file_name, row_count, source_content, progress_job_id`,
    [importId, scope.tenantId, scope.organizationId],
  )) as unknown as ClaimedImport[]
  return rows?.[0] ?? null
}

type NewPayment = { row: PaymentCsvRow; sourceRef: string }

/** One multi-row insert; returns the ids written (a row missing lost a source-ref race). */
async function insertPayments(
  em: EntityManager,
  scope: ArScope,
  importId: string,
  documents: Map<string, MatchableDocument>,
  batch: NewPayment[],
): Promise<string[]> {
  if (batch.length === 0) return []
  const params: unknown[] = []
  const values = batch.map(({ row, sourceRef }) => {
    const decision = matchPayment({ reference: row.reference, currency: row.currency }, documents)
    params.push(
      randomUUID(),
      scope.organizationId,
      scope.tenantId,
      row.receivedAt,
      row.amount,
      row.currency,
      row.reference,
      row.payerName,
      row.payerAccount,
      importId,
      decision.billAccountId,
      decision.outcome === 'unmatched' ? 'unmatched' : 'matched',
      row.amount,
      decision.outcome === 'allocate' ? null : decision.reason,
      sourceRef,
      JSON.stringify({ csv_line: row.line }),
    )
    return `(?, ?, ?, ?::date, ?, ?, ?, ?, ?, 'csv', ?, ?, ?, ?, ?, ?, ?::jsonb, now(), now())`
  })
  const inserted = (await em.execute(
    `INSERT INTO billing_payments
       (id, organization_id, tenant_id, received_at, amount, currency_code, reference, payer_name, payer_account,
        source, import_id, bill_account_id, status, unallocated_amount, match_reason, source_ref, metadata,
        created_at, updated_at)
     VALUES ${values.join(',\n            ')}
     ON CONFLICT (tenant_id, organization_id, source_ref) WHERE deleted_at IS NULL DO NOTHING
     RETURNING id`,
    params,
  )) as unknown as Array<{ id: string }>
  return (inserted ?? []).map((row) => row.id)
}

type SettleRow = { id: string; bill_account_id: string; reference: string | null; currency_code: string; unallocated_amount: string }

/** Allocates one matched payment inside the account lock (referenced invoices first, then credit). */
async function settlePayment(
  tem: EntityManager,
  scope: ArScope,
  payment: SettleRow,
  documents: Map<string, MatchableDocument>,
): Promise<AllocationEffects> {
  const effects = emptyEffects()
  const decision = matchPayment({ reference: payment.reference, currency: payment.currency_code }, documents)
  if (decision.outcome === 'unmatched' || decision.billAccountId !== payment.bill_account_id) return effects
  const account = { id: payment.bill_account_id, currencyCode: payment.currency_code }
  const source = { type: 'payment' as const, id: payment.id }
  if (decision.outcome === 'allocate') {
    let available = toCents(payment.unallocated_amount)
    const receivables = await loadOpenReceivables(tem, scope, account, decision.invoiceIds)
    for (const receivable of receivables) {
      if (available <= 0) break
      const take = Math.min(available, receivable.outstandingCents)
      if (take <= 0) continue
      mergeEffects(effects, await allocate(tem, scope, { source, invoiceId: receivable.id, amountCents: take, by: 'auto' }))
      available -= take
    }
  }
  mergeEffects(effects, await applyAccountCredit(tem, scope, account, { onlySources: [source] }))
  return effects
}

export type ProcessedPaymentImport = {
  summary: ImportSummary
  effects: AllocationEffects
  /** Every payment of the batch (created now or by an interrupted earlier attempt). */
  paymentIds: string[]
  progressJobId: string | null
}

/**
 * Processes a queued batch. Idempotent and resume-safe: returns null when the
 * batch is unknown, already completed, or has no file left.
 */
export async function processPaymentImport(
  em: EntityManager,
  params: { scope: ArScope; importId: string; onProgress?: ImportProgress; onStart?: (claimed: { progressJobId: string | null }) => Promise<void> | void },
): Promise<ProcessedPaymentImport | null> {
  const { scope, importId } = params
  const claimed = await claimImport(em, scope, importId)
  if (!claimed || claimed.source_content == null) return null
  await params.onStart?.({ progressJobId: claimed.progress_job_id })

  const parsed = parsePaymentCsv(claimed.source_content)
  if (parsed.fatal) throw new Error(`Stored payment file is invalid: ${parsed.fatal}`)
  const refs = sourceRefsForRows(scope, parsed.rows)
  const existing = await existingSourceRefs(em, scope, refs)
  const fresh: NewPayment[] = []
  const mine: PaymentCsvRow[] = []
  let duplicates = 0
  parsed.rows.forEach((row, i) => {
    if (!existing.has(refs[i])) fresh.push({ row, sourceRef: refs[i] })
    else if (existing.get(refs[i]) === importId) mine.push(row)
    else duplicates += 1
  })

  const documents = await lookupDocumentsByNumber(em, scope, [...fresh.map((f) => f.row.reference), ...mine.map((r) => r.reference)])
  let insertedCount = 0
  for (let start = 0; start < fresh.length; start += PAYMENT_IMPORT_INSERT_BATCH) {
    const batch = fresh.slice(start, start + PAYMENT_IMPORT_INSERT_BATCH)
    insertedCount += (await insertPayments(em, scope, importId, documents, batch)).length
  }
  // A row that lost a concurrent insert belongs to another import: a duplicate.
  duplicates += fresh.length - insertedCount

  const payments = (await em.execute(
    `SELECT id, bill_account_id, reference, currency_code, unallocated_amount, status FROM billing_payments
      WHERE tenant_id = ? AND organization_id = ? AND import_id = ? AND deleted_at IS NULL
      ORDER BY bill_account_id, created_at, id`,
    [scope.tenantId, scope.organizationId, importId],
  )) as unknown as Array<SettleRow & { status: string }>
  const byAccount = new Map<string, SettleRow[]>()
  const settledEarlier: string[] = []
  for (const payment of payments ?? []) {
    if (payment.status === 'allocated' || payment.status === 'partially_allocated') settledEarlier.push(payment.id)
    if (payment.status !== 'matched' || !payment.bill_account_id) continue
    const list = byAccount.get(payment.bill_account_id) ?? []
    list.push(payment)
    byAccount.set(payment.bill_account_id, list)
  }

  // Settle per account, one lock per account (operations queue per account).
  // A fresh fork per account keeps the identity map, and so the cost per
  // account, constant however large the file is.
  // A resumed batch: accounts settled by an earlier attempt committed, but that
  // attempt never emitted their events. Rebuild them from the stored rows.
  const effects = settledEarlier.length ? await loadSettledEffects(em, scope, settledEarlier) : emptyEffects()
  const total = byAccount.size
  let done = 0
  await params.onProgress?.(0, total)
  for (const [billAccountId, items] of byAccount) {
    await withAccountLock(em.fork(), { tenantId: scope.tenantId, billAccountId }, async (tem) => {
      for (const item of items) mergeEffects(effects, await settlePayment(tem, scope, item, documents))
    })
    done += 1
    if (done % 25 === 0 || done === total) await params.onProgress?.(done, total)
  }

  const statuses = (await em.execute(
    `SELECT status, COUNT(*)::int AS n FROM billing_payments
      WHERE tenant_id = ? AND organization_id = ? AND import_id = ? AND deleted_at IS NULL GROUP BY status`,
    [scope.tenantId, scope.organizationId, importId],
  )) as unknown as Array<{ status: string; n: number }>
  const count = (status: string) => Number((statuses ?? []).find((s) => s.status === status)?.n ?? 0)
  const counts: ImportCounts = {
    allocated: count('allocated'),
    partially_allocated: count('partially_allocated'),
    matched: count('matched'),
    unmatched: count('unmatched'),
    duplicate: duplicates,
    rejected: parsed.errors.length,
  }
  const errors = parsed.errors.slice(0, MAX_STORED_ERRORS)
  await em.execute(
    `UPDATE billing_payment_imports
        SET status = 'completed', counts = ?::jsonb, errors = ?::jsonb, source_content = NULL, error_message = NULL, updated_at = now()
      WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [JSON.stringify(counts), JSON.stringify(errors), importId, scope.tenantId, scope.organizationId],
  )

  return {
    summary: { importId, fileName: claimed.file_name, rowCount: claimed.row_count, counts, errors },
    effects,
    paymentIds: (payments ?? []).map((p) => p.id),
    progressJobId: claimed.progress_job_id,
  }
}

/**
 * Allocation effects of payments an earlier attempt of the batch settled:
 * their live allocations and the current status of the invoices they paid.
 */
async function loadSettledEffects(em: EntityManager, scope: ArScope, paymentIds: string[]): Promise<AllocationEffects> {
  const effects = emptyEffects()
  for (let start = 0; start < paymentIds.length; start += PAYMENT_IMPORT_INSERT_BATCH) {
    const ids = paymentIds.slice(start, start + PAYMENT_IMPORT_INSERT_BATCH)
    const rows = (await em.execute(
      `SELECT a.id, a.source_id, a.invoice_id, a.amount::text AS amount, i.status AS invoice_status
         FROM billing_allocations a
         JOIN billing_invoices i ON i.id = a.invoice_id AND i.tenant_id = a.tenant_id AND i.organization_id = a.organization_id
        WHERE a.tenant_id = ? AND a.organization_id = ? AND a.source_type = 'payment'
          AND a.source_id IN (${ids.map(() => '?').join(', ')}) AND a.deleted_at IS NULL
        ORDER BY a.created_at, a.id`,
      [scope.tenantId, scope.organizationId, ...ids],
    )) as unknown as Array<{ id: string; source_id: string; invoice_id: string; amount: string; invoice_status: string }>
    for (const row of rows ?? []) {
      effects.created.push({ allocationId: row.id, sourceType: 'payment', sourceId: row.source_id, invoiceId: row.invoice_id, amount: row.amount })
      effects.invoiceStatusChanges.push({ invoiceId: row.invoice_id, from: row.invoice_status, to: row.invoice_status })
    }
  }
  return effects
}

/** Enqueues one batch on the payment import queue (the runtime port). */
export async function enqueuePaymentImport(job: PaymentImportJob): Promise<void> {
  const { createModuleQueue } = await import('@open-mercato/queue')
  const queue = createModuleQueue<PaymentImportJob>(PAYMENT_IMPORT_QUEUE)
  try {
    await queue.enqueue(job)
  } finally {
    await queue.close()
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** Reads a queue payload; null when it does not name a batch and its scope. */
export function parsePaymentImportJob(payload: unknown): PaymentImportJob | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const importId = str(record.importId)
  const tenantId = str(record.tenantId)
  const organizationId = str(record.organizationId)
  if (!importId || !tenantId || !organizationId) return null
  return { importId, tenantId, organizationId, progressJobId: str(record.progressJobId), userId: str(record.userId) }
}
