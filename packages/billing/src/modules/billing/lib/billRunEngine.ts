import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { TransactionContext, UniqueConstraintViolationException } from '@mikro-orm/core'
import {
  BillingAccount,
  BillingAccountUsage,
  BillingItem,
  BillingRun,
  BillingRunOutcome,
} from '../data/entities'
import {
  addDays,
  advanceNextBillDate,
  cloneAtMidnight,
  deriveBillPeriod,
  isCycleDue,
  shiftCycles,
  type BillPeriod,
} from './billPeriod'
import { shouldIncludeItem, type SelectableItem } from './itemSelector'
import {
  buildInvoiceLinesFromItems,
  buildRecurringLineDescriptors,
  displayPeriod,
  writeDraftInvoice,
  type InvoiceLineDescriptor,
  type WriteMode,
} from './invoiceWriter'
import { computeRecurringLines, type RecurringSkip, type StatusAppliedUpdate } from './servicePeriods'
import { loadRecurringSchedules } from './itemSchedules'
import { loadDocumentLabelTranslator } from './documentTranslator'
import { BILL_RUN_LOCK_NAME, withTenantLock } from './tenantLock'
import { processUsageForAccount } from './usageRunner'
import { preloadBillRunChunk, type ChunkPreload } from './billRunPreload'
import { accountCycleSpec } from './accountCycle'
import { processPrepaidAccount, type CloseInvoiceDraft } from './prepaidPeriodClose'
import { postCloseInvoices } from './closeInvoices'
import type { DomainEvent } from './balanceEvents'
import { emitBillingEvent, type BillingEventId } from '../events'
import { BILL_RUN_CACHE_RESOURCES, invalidateBillingListCache } from './crudListCache'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('billing')

/**
 * Bill Run engine — orchestrates one execution of the billing cycle for
 * a single tenant.
 *
 * Concurrency / locking / commits (2026-12-08 billing performance spec):
 *   - `withTenantLock(...)` holds a transaction-scoped Postgres advisory
 *     lock keyed by `hash(tenant_id || ':billing-run')` for the whole run.
 *     That lock transaction runs the `precheck` and nothing else: no row
 *     locks, no writes. A second trigger fired while a run is in flight
 *     short-circuits with `TenantLockBusyError` (HTTP 409).
 *   - The work runs on another EntityManager, forked BEFORE the lock
 *     transaction opens (a fork inherits no transaction context), so it uses
 *     its own pool connection and its transactions really commit:
 *       1. the run row is committed at once as `running`, with
 *          `summary.progress = { done, total }`;
 *       2. accounts are processed in chunks of `BILL_RUN_CHUNK_SIZE`, one
 *          transaction per chunk; each account keeps its own SAVEPOINT, so a
 *          per-account failure rolls back only that account;
 *       3. up to `resolveBillRunConcurrency()` chunks run at once (Phase 12),
 *          each on its own fork and connection. Chunks hold disjoint
 *          accounts; the only shared row is the run row, written last in a
 *          chunk under an in-process mutex together with the commit, so the
 *          stored summary is always "committed chunks + this one";
 *       4. after each chunk commits, its prepaid events are emitted and the
 *          cached lists are cleared.
 *   - The EntityManager is cleared before every account: a savepoint forks
 *     the EM and copies its identity map, so an EM holding every account
 *     made the run quadratic (lessons, "MikroORM / Zod").
 *   - Each chunk reads its accounts, items, phases, status periods and
 *     existing invoices with one query per table (`billRunPreload.ts`); every
 *     account re-attaches its own rows. Usage is still read per account, right
 *     before it is marked rated.
 *   - An exception outside an account's savepoint rolls back its chunk; no
 *     new chunk starts, chunks already running finish and stay, and the run
 *     ends `failed` with `summary.error` (the first error is rethrown).
 *     Earlier chunks stay. A crash leaves the row `running` until the
 *     stale-run reaper marks it `failed`. Accounts not reached are still due
 *     and the next run bills them (catch-up).
 *
 * Cycles (Spec A): every run — manual or scheduled, any mode — bills ALL
 * due bill dates up to `asOfDate`, one draft per bill date (never
 * combined), capped at `CATCH_UP_HARD_CAP` per account. The account's
 * `next_bill_date` and each recurring item's `billed_to_date` watermark are
 * advanced in memory cycle by cycle; only `real` persists them:
 *   - `real` — persist drafts, advance `next_bill_date` / watermarks, mark
 *     usage rated. Production path.
 *   - `test` — persist drafts flagged `metadata.test_run=true` for every
 *     cycle, but do NOT advance state. Repeatable.
 *   - `dry`  — compute every cycle; persist nothing. Preview only.
 *
 * Recurring items are priced by `servicePeriods.computeRecurringLines`
 * (in advance / in arrears, proration, credits). `one_time` items use the
 * selector; usage is always billed in arrears for `[D − cycle, D − 1]`.
 *
 * Anti-duplicate guards (every mode except `dry`):
 *   1. Open draft for the same `(account, bill_date, test_run)`.
 *   2. `billed_to_date` per BillingItem (the watermark).
 */

export type RunMode = WriteMode

export type RunBillRunParams = {
  tenantId: string
  organizationId: string
  asOfDate: Date
  triggeredBy: 'schedule' | 'manual'
  mode: RunMode
  scopedAccountIds?: string[]
  parentRunId?: string | null
  /**
   * Runs inside the lock transaction right after the tenant advisory lock is
   * taken, before anything is written. Throw `BillRunSkippedError` to abort
   * without creating a run. The scheduled run uses it for its once-per-day
   * check: under the lock no other run can be starting, so the check and the
   * new run row cannot race.
   */
  precheck?: (tem: EntityManager) => Promise<void>
}

/** Thrown by a `precheck` to skip the run; nothing is written. */
export class BillRunSkippedError extends Error {
  readonly reason: string
  readonly existingRunId: string | null

  constructor(reason: string, existingRunId: string | null = null) {
    super(`Bill Run skipped: ${reason}`)
    this.name = 'BillRunSkippedError'
    this.reason = reason
    this.existingRunId = existingRunId
  }
}

/** What a run returns per account: the outcome row's key fields, not the entity. */
export type RunOutcomeRef = {
  id: string
  billAccountId: string
  status: AccountProcessResult['status']
  draftInvoiceId: string | null
  statementId: string | null
}

export type RunBillRunResult = {
  /** Detached; `status`, `finishedAt` and `summary` hold the final values. */
  billRun: BillingRun
  outcomes: RunOutcomeRef[]
}

/** Accounts per committed transaction. Fixed: bounds lock time and lost work on a failure. */
export const BILL_RUN_CHUNK_SIZE = 500

/**
 * Chunks billed at the same time, each on its own connection (perf spec
 * 2026-12-08, Phase 12). A run is mostly waiting on database round trips, so
 * a few chunks in parallel use the time; each one holds one pool connection
 * (pool default `DB_POOL_MAX` = 20) next to the lock connection.
 * `BILLING_RUN_CONCURRENCY` sets it, from 1 (one chunk after another) to 8.
 */
export const BILL_RUN_DEFAULT_CONCURRENCY = 4
export const BILL_RUN_MAX_CONCURRENCY = 8

export function resolveBillRunConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.BILLING_RUN_CONCURRENCY ?? '', 10)
  if (!Number.isFinite(raw)) return BILL_RUN_DEFAULT_CONCURRENCY
  return Math.min(BILL_RUN_MAX_CONCURRENCY, Math.max(1, raw))
}

/** A promise-chain mutex: `await lock()` resolves to its release function. */
function createMutex(): () => Promise<() => void> {
  let tail: Promise<void> = Promise.resolve()
  return async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = tail
    tail = previous.then(() => held)
    await previous
    return release
  }
}

type SkippedItemWarning = {
  item_id: string
  reason: string
  service_period_start: string | null
  service_period_end: string | null
}

type AccountWarnings = {
  currency_mismatch_items?: string[]
  unmatched_usage_uoms?: string[]
  /** Spec A: bill dates whose draft has a negative total (credits > charges). */
  negative_total_bill_dates?: string[]
  /** Spec A: the account hit CATCH_UP_HARD_CAP; later cycles wait for the next run. */
  catch_up_cap_reached?: boolean
  /** Spec A: diagnostic — partial periods not prorated, no-credit ends, caps. */
  skipped_items?: SkippedItemWarning[]
}

/** `charged` is the prepaid analogue of `invoiced` (Spec F, P-D6). */
export type CycleStatus = 'invoiced' | 'charged' | 'previewed' | 'empty' | 'skipped_existing'

export type CycleRecord = {
  bill_date: string
  period_start: string | null
  period_end: string | null
  status: CycleStatus
  line_count: number
  total_net: string
  invoice_id: string | null
  /** Prepaid only: what left the balance, and the statement for the period. */
  total_debit?: string
  statement_id?: string | null
}

type AccountProcessSuccess = {
  status:
    | 'success'
    | 'success_with_warnings'
    | 'skipped_existing_draft'
    | 'skipped_existing_statement'
  warnings: AccountWarnings | Record<string, unknown> | null
  draftInvoiceId: string | null
  // SPEC-002: prepaid accounts produce a statement instead of a draft invoice.
  statementId?: string | null
  statementEvents?: DomainEvent[]
  /** Spec 2026-12-10 UC-B1: prepaid close invoice drafts, posted after the chunk commits. */
  closeInvoiceDrafts?: CloseInvoiceDraft[]
  cyclesEmitted: number
  usageRecordsRated: number
  /** Spec A: per-bill-date breakdown (postpaid). */
  cycles?: CycleRecord[]
}

type AccountProcessFailed = {
  status: 'failed'
  errorMessage: string
}

type AccountProcessResult = AccountProcessSuccess | AccountProcessFailed

export const CATCH_UP_HARD_CAP = 60 // safety net so a misconfigured account can't loop forever
const SKIPPED_ITEMS_WARNING_CAP = 200
/** Skip reasons that are normal state, not worth surfacing on the outcome. */
const QUIET_SKIP_REASONS = new Set(['item-inactive', 'item-soft-deleted'])

export async function runBillRun(
  em: EntityManager,
  container: AwilixContainer,
  params: RunBillRunParams,
): Promise<RunBillRunResult> {
  // Forked before the lock transaction opens, so the chunks below commit on
  // their own connection instead of becoming savepoints of the lock transaction.
  const workEm = em.fork()
  const result = await withTenantLock(
    em,
    { tenantId: params.tenantId, lockName: BILL_RUN_LOCK_NAME },
    async (lockEm) => {
      if (params.precheck) await params.precheck(lockEm)
      // Touching the idle lock connection once per chunk keeps an
      // `idle_in_transaction_session_timeout` from killing it, and stops the
      // run if the lock transaction is gone (the lock would be free).
      const keepLock = async () => {
        await lockEm.execute('SELECT 1')
      }
      return executeRun(workEm, container, params, keepLock)
    },
  )
  if (params.mode === 'real') await emitRunCompleted(result.billRun)
  return result
}

/**
 * The run writes items (`billed_to_date`), accounts, ledger rows, usage
 * (`rated_in_bill_run_id`), prepaid statements, its run row and outcomes
 * directly, so their cached list pages are cleared after each commit (a
 * scheduled run has no CRUD route to do it; `lib/crudListCache.ts`).
 */
async function clearRunCaches(container: AwilixContainer, params: RunBillRunParams): Promise<void> {
  await invalidateBillingListCache(
    container,
    BILL_RUN_CACHE_RESOURCES,
    [{ tenantId: params.tenantId, organizationId: params.organizationId }],
    'bill_run',
  )
}

/** Payload of `billing.run.completed` (see `events.ts`). */
export type BillRunCompletedPayload = {
  billRunId: string
  tenantId: string
  organizationId: string
  status: BillingRun['status']
  mode: 'real'
  triggeredBy: BillingRun['triggeredBy']
  asOfDate: string
  parentRunId: string | null
  summary: Record<string, unknown> | null
}

export function buildRunCompletedPayload(billRun: BillingRun): BillRunCompletedPayload {
  return {
    billRunId: billRun.id,
    tenantId: billRun.tenantId,
    organizationId: billRun.organizationId,
    status: billRun.status,
    mode: 'real',
    triggeredBy: billRun.triggeredBy,
    asOfDate: isoDate(billRun.asOfDate),
    parentRunId: billRun.parentRunId ?? null,
    summary: billRun.summary ?? null,
  }
}

/**
 * `billing.run.completed`, once per REAL run (manual, retry, scheduled, and
 * the one-account run behind prepaid statement generation), after the run transaction
 * committed (the run row and its drafts are visible to consumers). Test and
 * dry runs emit nothing: they change no billing state, and alerts or
 * workflows on "the run finished" must not fire for previews. A failure to
 * emit is logged, never thrown: the run already committed.
 */
async function emitRunCompleted(billRun: BillingRun): Promise<void> {
  try {
    await emitBillingEvent('billing.run.completed', buildRunCompletedPayload(billRun), { persistent: true })
  } catch (err) {
    logger.error('Could not emit billing.run.completed', { billRunId: billRun.id, err })
  }
}

async function executeRun(
  em: EntityManager,
  container: AwilixContainer,
  params: RunBillRunParams,
  keepLock: () => Promise<void>,
): Promise<RunBillRunResult> {
  const accountIds = await selectTargetAccountIds(em, params)
  const total = accountIds.length
  const now = new Date()
  const billRun = em.create(BillingRun, {
    organizationId: params.organizationId,
    tenantId: params.tenantId,
    triggeredBy: params.triggeredBy,
    parentRunId: params.parentRunId ?? null,
    dryRun: params.mode === 'dry',
    testMode: params.mode === 'test',
    scopedAccountIds: params.scopedAccountIds ?? null,
    asOfDate: params.asOfDate,
    startedAt: now,
    status: 'running',
    summary: { progress: { done: 0, total } },
    isActive: true,
    createdAt: now,
    updatedAt: now,
  })
  em.persist(billRun)
  await em.flush() // no open transaction: commits, the run shows as running
  em.clear() // `billRun` is detached from here on; it is written with nativeUpdate

  // Committed work only: a chunk is merged after its commit, so a failed run
  // reports only work that stayed.
  const committed = new RunSummaryAccumulator(total)
  const chunks: string[][] = []
  for (let start = 0; start < total; start += BILL_RUN_CHUNK_SIZE) {
    chunks.push(accountIds.slice(start, start + BILL_RUN_CHUNK_SIZE))
  }
  const chunkOutcomes: RunOutcomeRef[][] = chunks.map(() => [])
  // One chunk at a time writes the run summary and commits (Phase 12): the
  // summary it writes is "everything committed so far + this chunk".
  const finalizeLock = createMutex()
  // The lock connection is one connection: its keep-alive is never called concurrently.
  let keepLockChain: Promise<void> = Promise.resolve()
  const keepLockSerial = () => (keepLockChain = keepLockChain.then(keepLock))

  const runChunk = async (index: number): Promise<void> => {
    const chunk = chunks[index]
    await keepLockSerial()
    // Each chunk has its own fork, so its own connection and transaction.
    const chunkEm = em.fork()
    const chunkSummary = new RunSummaryAccumulator(total)
    let release: (() => void) | null = null
    let committedChunk: { events: DomainEvent[]; refs: RunOutcomeRef[]; closeInvoiceDrafts: CloseInvoiceDraft[] }
    try {
      committedChunk = await chunkEm.transactional(async (tem) => {
        const events: DomainEvent[] = []
        const closeInvoiceDrafts: CloseInvoiceDraft[] = []
        const pending: PendingOutcome[] = []
        const preload = await preloadBillRunChunk(tem, params, chunk)
        for (const accountId of chunk) {
          tem.clear()
          const account = preload.attachAccount(tem, accountId)
          pending.push(
            await processAndRecord(tem, container, billRun, accountId, account, params, chunkSummary, events, preload, closeInvoiceDrafts),
          )
        }
        // The chunk's outcome rows in one flush (Phase 10), not one per account.
        tem.clear()
        const rows = pending.map((entry) => tem.create(BillingRunOutcome, entry.row))
        tem.persist(rows)
        await tem.flush()
        const refs = rows.map((row, i) => ({ id: row.id, ...pending[i].ref }))
        tem.clear()
        release = await finalizeLock()
        await tem.nativeUpdate(
          BillingRun,
          { id: billRun.id } as never,
          { summary: committed.snapshotWith(chunkSummary), updatedAt: new Date() } as never,
        )
        return { events, refs, closeInvoiceDrafts }
      })
      committed.merge(chunkSummary)
    } finally {
      ;(release as (() => void) | null)?.()
    }
    chunkOutcomes[index] = committedChunk.refs
    // After the chunk commit: a consumer never sees an uncommitted statement.
    // This code still runs inside the lock transaction's context, so the
    // events go out under a fresh fork: a subscriber that resolves `em` must
    // not write into the idle lock transaction (invisible until the run
    // ends, lost if a later chunk fails).
    await TransactionContext.create(chunkEm.fork(), async () => {
      for (const ev of committedChunk.events) {
        await emitBillingEvent(ev.id as BillingEventId, ev.payload, { persistent: true })
      }
      // Spec 2026-12-10 UC-B1 (A1): the prepaid close invoices of this chunk
      // are numbered, dated at their bill date and settled from the wallet
      // only now, so a chunk never holds the organization's number counter.
      if (committedChunk.closeInvoiceDrafts.length > 0) {
        await postCloseInvoices(
          chunkEm.fork(),
          { tenantId: params.tenantId, organizationId: params.organizationId },
          committedChunk.closeInvoiceDrafts,
        )
      }
    })
    await clearRunCaches(container, params)
  }

  // Chunks run on `resolveBillRunConcurrency()` workers. After the first
  // failure no new chunk starts; chunks already running finish and stay.
  let failure: { err: unknown } | null = null
  let nextChunk = 0
  const worker = async () => {
    while (failure === null && nextChunk < chunks.length) {
      const index = nextChunk++
      try {
        await runChunk(index)
      } catch (err) {
        if (failure === null) failure = { err }
      }
    }
  }
  const workers = Math.min(resolveBillRunConcurrency(), chunks.length)
  await Promise.all(Array.from({ length: workers }, worker))

  if (failure !== null) {
    const { err } = failure as { err: unknown }
    try {
      await finishRun(em, billRun, 'failed', {
        ...committed.snapshot(),
        error: err instanceof Error ? err.message : String(err),
      })
    } catch (finishErr) {
      // Never mask the run's own error: the caller and the logs must see it.
      logger.error('Bill Run failed and its failed status could not be stored', { billRunId: billRun.id, err: finishErr })
    }
    await clearRunCaches(container, params)
    throw err
  }

  await finishRun(em, billRun, committed.finalStatus(), committed.snapshot())
  await clearRunCaches(container, params)
  return { billRun, outcomes: chunkOutcomes.flat() }
}

/** An account's outcome row, written with the rest of its chunk. */
type OutcomeRow = {
  organizationId: string
  tenantId: string
  billRunId: string
  billAccountId: string
  status: BillingRunOutcome['status']
  errorMessage: string | null
  warnings: Record<string, unknown> | null
  draftInvoiceId: string | null
  statementId: string | null
  cycles: BillingRunOutcome['cycles'] | null
  isActive: boolean
  createdAt: Date
  updatedAt: Date
}

type PendingOutcome = { row: OutcomeRow; ref: Omit<RunOutcomeRef, 'id'> }

/** Processes one account inside its savepoint; returns its outcome row for the chunk's write. */
async function processAndRecord(
  em: EntityManager,
  container: AwilixContainer,
  billRun: BillingRun,
  accountId: string,
  account: BillingAccount | null,
  params: RunBillRunParams,
  summary: RunSummaryAccumulator,
  events: DomainEvent[],
  preload: ChunkPreload,
  closeInvoiceDrafts: CloseInvoiceDraft[] = [],
): Promise<PendingOutcome> {
  // A row hard-deleted since the ids were selected: recorded, never fatal for the run.
  const processResult: AccountProcessResult = account
    ? await processAccountSafely(em, container, billRun, account, params, preload)
    : { status: 'failed', errorMessage: 'Billing account no longer exists' }
  const failed = processResult.status === 'failed'
  const now = new Date()
  const row: OutcomeRow = {
    organizationId: params.organizationId,
    tenantId: params.tenantId,
    billRunId: billRun.id,
    billAccountId: accountId,
    status: processResult.status,
    errorMessage: failed ? processResult.errorMessage : null,
    warnings: failed ? null : (processResult.warnings as Record<string, unknown> | null),
    draftInvoiceId: failed ? null : processResult.draftInvoiceId,
    statementId: failed ? null : (processResult.statementId ?? null),
    cycles: failed ? null : (processResult.cycles ?? null),
    isActive: true,
    createdAt: now,
    updatedAt: now,
  }
  summary.add(processResult)
  if (!failed && processResult.statementEvents) events.push(...processResult.statementEvents)
  if (!failed && processResult.closeInvoiceDrafts) closeInvoiceDrafts.push(...processResult.closeInvoiceDrafts)
  return {
    row,
    ref: {
      billAccountId: accountId,
      status: processResult.status,
      draftInvoiceId: failed ? null : processResult.draftInvoiceId,
      statementId: failed ? null : (processResult.statementId ?? null),
    },
  }
}

/** Writes the run's final state, outside any chunk transaction, and mirrors it on the detached entity. */
async function finishRun(
  em: EntityManager,
  billRun: BillingRun,
  status: BillingRun['status'],
  summary: Record<string, unknown>,
): Promise<void> {
  const finishedAt = new Date()
  billRun.status = status
  billRun.finishedAt = finishedAt
  billRun.updatedAt = finishedAt
  billRun.summary = summary
  await em.nativeUpdate(
    BillingRun,
    { id: billRun.id } as never,
    { status, finishedAt, updatedAt: finishedAt, summary } as never,
  )
}

/** Ids only, in a stable order: each chunk of accounts is loaded by `preloadBillRunChunk` just before it is billed. */
async function selectTargetAccountIds(em: EntityManager, params: RunBillRunParams): Promise<string[]> {
  const where: Record<string, unknown> = {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    deletedAt: null,
    nextBillDate: { $lte: params.asOfDate },
  }
  if (params.scopedAccountIds && params.scopedAccountIds.length > 0) {
    where.id = { $in: params.scopedAccountIds }
  }
  const rows = await em.find(BillingAccount, where as never, {
    fields: ['id'],
    orderBy: { id: 'ASC' },
    disableIdentityMap: true,
  } as never)
  return (rows as Array<{ id: string }>).map((row) => row.id)
}

async function processAccountSafely(
  em: EntityManager,
  container: AwilixContainer,
  billRun: BillingRun,
  account: BillingAccount,
  params: RunBillRunParams,
  preload: ChunkPreload,
): Promise<AccountProcessResult> {
  try {
    return await em.transactional(async (subEm) => {
      return processAccount(subEm, container, billRun, account, params, preload)
    })
  } catch (err) {
    return {
      status: 'failed',
      errorMessage: err instanceof Error ? err.message : String(err),
    }
  }
}

async function processAccount(
  em: EntityManager,
  container: AwilixContainer,
  billRun: BillingRun,
  account: BillingAccount,
  params: RunBillRunParams,
  preload: ChunkPreload,
): Promise<AccountProcessResult> {
  // SPEC-002: a prepaid account never gets a payable draft invoice. It still
  // runs in the Bill Run, but charges recurring / one_time items to the
  // balance and produces a non-fiscal consumption statement.
  if (account.billingMode === 'prepaid') {
    const result = await processPrepaidAccount(em, account, billRun, {
      asOfDate: params.asOfDate,
      mode: params.mode,
      triggeredBy: params.triggeredBy,
    })
    if (result.status === 'failed') {
      return { status: 'failed', errorMessage: result.errorMessage }
    }
    // UC-B1: the last close invoice of the account (one per invoiced cycle).
    const lastInvoice = [...result.cycles].reverse().find((cycle) => cycle.status === 'invoiced' && cycle.invoice_id)
    return {
      status: result.status,
      warnings: result.warnings,
      draftInvoiceId: lastInvoice?.invoice_id ?? null,
      statementId: result.statementId,
      statementEvents: result.statementEvents,
      ...(result.invoiceDrafts?.length ? { closeInvoiceDrafts: result.invoiceDrafts } : {}),
      cyclesEmitted: result.cyclesEmitted,
      cycles: result.cycles,
      usageRecordsRated: 0,
    }
  }

  return processPostpaidAccount(em, container, billRun, account, params, preload)
}

function isoDate(date: Date): string {
  return cloneAtMidnight(date).toISOString().slice(0, 10)
}

function toSkipWarning(skip: RecurringSkip): SkippedItemWarning {
  return {
    item_id: skip.billingItemId,
    reason: skip.reason,
    service_period_start: skip.servicePeriodStart ? isoDate(skip.servicePeriodStart) : null,
    service_period_end: skip.servicePeriodEnd ? isoDate(skip.servicePeriodEnd) : null,
  }
}

/**
 * Postpaid cycle loop (Spec A). Items are loaded once; the bill date and
 * the per-item watermarks advance in memory so test / dry can simulate every
 * due cycle exactly like real does — only persistence differs by mode.
 * Items, schedules and existing invoices come from the chunk preload,
 * attached to this account's savepoint EntityManager.
 */
async function processPostpaidAccount(
  em: EntityManager,
  container: AwilixContainer,
  billRun: BillingRun,
  account: BillingAccount,
  params: RunBillRunParams,
  preload: ChunkPreload,
): Promise<AccountProcessResult> {
  const cycle = accountCycleSpec(account)
  const items = preload.attachItems(em, account.id)
  const recurringItems = items.filter((it) => it.type === 'recurring')
  const oneTimeItems = items.filter((it) => it.type === 'one_time')
  const usageItems = items.filter((it) => it.type === 'usage')
  // Own period, phases and status periods of the recurring items (2026-11-26 specs).
  const recurringIds = recurringItems.map((it) => it.id)
  const schedules = await loadRecurringSchedules(em, account, recurringItems, {
    phases: preload.phasesFor(recurringIds),
    statuses: preload.attachStatusPeriods(em, recurringIds),
  })
  // Unnamed phases print "Free period" / "Phase N" in the invoice language.
  const documentTranslate = recurringItems.some((it) => it.phasesEnabled)
    ? await loadDocumentLabelTranslator(account.invoiceLanguage)
    : undefined

  // In-memory cycle state — persisted per cycle only in real mode.
  const watermarks = new Map<string, Date | null>(
    recurringItems.map((it) => [it.id, it.billedToDate ? cloneAtMidnight(it.billedToDate) : null]),
  )
  const billedOneTimes = new Set<string>(oneTimeItems.filter((it) => it.billedToDate).map((it) => it.id))
  let billDate = cloneAtMidnight(account.nextBillDate)
  // End of the last billed period — starts the next arrears period, so a
  // short alignment period (bill cycle day change) bills exactly its days.
  let lastBilled: Date | null = account.lastBillDate ? cloneAtMidnight(account.lastBillDate) : null
  // Usage already counted by an earlier cycle of THIS run (test / dry never
  // mark records, so later simulated cycles must not re-count them).
  let usageCountedThrough: Date | null = null

  const cycles: CycleRecord[] = []
  const warnings: AccountWarnings = {}
  const skippedItems: SkippedItemWarning[] = []
  let lastDraftInvoiceId: string | null = null
  let usageRecordsRated = 0

  const pushSkips = (skips: readonly RecurringSkip[]) => {
    for (const skip of skips) {
      if (QUIET_SKIP_REASONS.has(skip.reason)) continue
      if (skippedItems.length < SKIPPED_ITEMS_WARNING_CAP) skippedItems.push(toSkipWarning(skip))
    }
  }
  const addWarning = (key: 'currency_mismatch_items' | 'unmatched_usage_uoms' | 'negative_total_bill_dates', values: string[]) => {
    if (values.length === 0) return
    warnings[key] = Array.from(new Set([...(warnings[key] ?? []), ...values]))
  }

  while (isCycleDue(billDate, params.asOfDate)) {
    if (cycles.length >= CATCH_UP_HARD_CAP) {
      warnings.catch_up_cap_reached = true
      break
    }
    const nextBillDate = advanceNextBillDate(billDate, cycle)
    const arrearsPeriod: BillPeriod = deriveBillPeriod(billDate, cycle, lastBilled)

    // ── Recurring: service periods against the in-memory watermarks ──
    const lines: InvoiceLineDescriptor[] = []
    const watermarkUpdates = new Map<string, Date | null>()
    const statusUpdates: StatusAppliedUpdate[] = []
    const chargedItems: BillingItem[] = []
    for (const item of recurringItems) {
      const unitPrice = (item.rateJson as { unit_price?: number } | null)?.unit_price
      if (typeof unitPrice !== 'number') continue
      const computed = computeRecurringLines(
        schedules.toState(item, watermarks.get(item.id) ?? null, unitPrice),
        { billDate, cycle },
      )
      if (computed.statusApplied.length > 0) statusUpdates.push(...computed.statusApplied)
      pushSkips(computed.skipped)
      if (computed.newBilledToDate?.getTime() !== watermarks.get(item.id)?.getTime()) {
        watermarkUpdates.set(item.id, computed.newBilledToDate)
      }
      if (computed.lines.length > 0) {
        lines.push(...buildRecurringLineDescriptors(item, computed.lines, { translate: documentTranslate }))
        chargedItems.push(item)
      }
    }

    // ── One-time: first bill date whose [D − cycle, D + cycle − 1] window overlaps ──
    const oneTimeWindow: BillPeriod = {
      periodStart: shiftCycles(billDate, cycle, -1),
      periodEnd: addDays(nextBillDate, -1),
    }
    const oneTimesThisCycle = oneTimeItems.filter(
      (it) => !billedOneTimes.has(it.id) && shouldIncludeItem(it as SelectableItem, oneTimeWindow).include,
    )
    lines.push(...buildInvoiceLinesFromItems(oneTimesThisCycle))
    chargedItems.push(...oneTimesThisCycle)

    // ── Usage: always in arrears ──
    const usageResult = await processUsageForAccount(em, account, arrearsPeriod, usageItems, {
      after: usageCountedThrough,
      hasUnratedUsage: preload.hasUnratedUsage(account.id),
    })
    addWarning('unmatched_usage_uoms', usageResult.unmatchedUoms)
    lines.push(
      ...usageResult.lines.map((line) => ({
        ...line,
        servicePeriodStart: arrearsPeriod.periodStart,
        servicePeriodEnd: arrearsPeriod.periodEnd,
      })),
    )
    addWarning(
      'currency_mismatch_items',
      chargedItems.filter((it) => it.currencyMismatch).map((it) => it.id),
    )

    const period = displayPeriod(lines, arrearsPeriod)
    const record: CycleRecord = {
      bill_date: isoDate(billDate),
      period_start: lines.length ? isoDate(period.periodStart) : null,
      period_end: lines.length ? isoDate(period.periodEnd) : null,
      status: 'empty',
      line_count: lines.length,
      total_net: '0.0000',
      invoice_id: null,
    }

    // ── Dedupe: an open draft already exists for this bill date ──
    // Dedupe key `(account, bill_date, test_run)` in ANY status: a posted
    // invoice for the same bill date also blocks re-billing (e.g. after an
    // operator moved `next_bill_date` back). The partial unique index
    // `billing_invoices_bill_date_uq` is the backstop (see `writeDraftOnce`).
    const existing = params.mode === 'dry' ? null : preload.existingInvoiceId(account.id, billDate)
    if (existing && params.mode === 'real') {
      // Real state is inconsistent (draft written, account not advanced) —
      // stop here without advancing, as before Spec A.
      cycles.push({ ...record, status: 'skipped_existing', invoice_id: existing })
      return {
        status: 'skipped_existing_draft',
        warnings: finalizeWarnings(warnings, skippedItems),
        draftInvoiceId: existing,
        cyclesEmitted: cycles.filter((c) => c.status === 'invoiced').length,
        usageRecordsRated,
        cycles,
      }
    }

    if (existing) {
      cycles.push({ ...record, status: 'skipped_existing', invoice_id: existing })
    } else if (lines.length > 0) {
      const written = await writeDraftOnce(em, {
        mode: params.mode,
        account,
        billDate,
        period,
        billRunId: billRun.id,
        lines,
      })
      if (written === 'conflict') {
        // Unique (account, bill_date, test_run) backstop fired: a concurrent
        // writer got there first. Same semantics as the dedupe check above.
        cycles.push({ ...record, status: 'skipped_existing' })
        if (params.mode === 'real') {
          return {
            status: 'skipped_existing_draft',
            warnings: finalizeWarnings(warnings, skippedItems),
            draftInvoiceId: lastDraftInvoiceId,
            cyclesEmitted: cycles.filter((c) => c.status === 'invoiced').length,
            usageRecordsRated,
            cycles,
          }
        }
        billDate = nextBillDate
        lastBilled = arrearsPeriod.periodEnd
        for (const [itemId, date] of watermarkUpdates) watermarks.set(itemId, date)
        schedules.remember(statusUpdates)
        for (const it of oneTimesThisCycle) billedOneTimes.add(it.id)
        usageCountedThrough = arrearsPeriod.periodEnd
        continue
      }
      if (written.invoiceId) lastDraftInvoiceId = written.invoiceId
      if (Number.parseFloat(written.totalNet) < 0) addWarning('negative_total_bill_dates', [record.bill_date])
      cycles.push({
        ...record,
        status: params.mode === 'dry' ? 'previewed' : 'invoiced',
        total_net: written.totalNet,
        invoice_id: written.invoiceId,
      })
    } else {
      cycles.push(record)
    }

    // ── Advance state: in memory always, persisted in real mode ──
    for (const [itemId, date] of watermarkUpdates) watermarks.set(itemId, date)
    schedules.remember(statusUpdates)
    for (const it of oneTimesThisCycle) billedOneTimes.add(it.id)
    usageCountedThrough = arrearsPeriod.periodEnd

    if (params.mode === 'real') {
      const now = new Date()
      for (const item of recurringItems) {
        if (!watermarkUpdates.has(item.id)) continue
        item.billedToDate = watermarkUpdates.get(item.id) ?? null
        item.updatedAt = now
      }
      schedules.persist(statusUpdates, now)
      for (const item of oneTimesThisCycle) {
        item.billedToDate = oneTimeWindow.periodEnd
        item.updatedAt = now
      }
      if (usageResult.matchedUoms.length > 0) {
        // Predicate-based bulk update: marks every still-unrated record for
        // the matched uoms up to the period end with a single SQL UPDATE —
        // no id list ever leaves Postgres (spec Performance "Shape B").
        await em.nativeUpdate(
          BillingAccountUsage,
          {
            tenantId: account.tenantId,
            organizationId: account.organizationId,
            billAccountId: account.id,
            uomCode: { $in: usageResult.matchedUoms },
            ratedInBillRunId: null,
            periodEnd: { $lte: arrearsPeriod.periodEnd },
            deletedAt: null,
          } as never,
          { ratedInBillRunId: billRun.id, updatedAt: now } as never,
        )
        usageRecordsRated += usageResult.ratedCount
      }
      account.nextBillDate = nextBillDate
      account.lastBillDate = arrearsPeriod.periodEnd
      account.updatedAt = now
      await em.flush()
    }

    billDate = nextBillDate
    lastBilled = arrearsPeriod.periodEnd
  }

  const finalWarnings = finalizeWarnings(warnings, skippedItems)
  return {
    status: hasRealWarnings(warnings) ? 'success_with_warnings' : 'success',
    warnings: finalWarnings,
    draftInvoiceId: lastDraftInvoiceId,
    cyclesEmitted: cycles.filter((c) => c.status === 'invoiced').length,
    usageRecordsRated,
    cycles,
  }
}

function finalizeWarnings(
  warnings: AccountWarnings,
  skippedItems: SkippedItemWarning[],
): AccountWarnings | null {
  const merged: AccountWarnings = { ...warnings, ...(skippedItems.length ? { skipped_items: skippedItems } : {}) }
  return Object.keys(merged).length > 0 ? merged : null
}

/** Skipped items are diagnostics; they don't downgrade the outcome status. */
function hasRealWarnings(warnings: AccountWarnings): boolean {
  return Boolean(
    warnings.currency_mismatch_items?.length ||
      warnings.unmatched_usage_uoms?.length ||
      warnings.negative_total_bill_dates?.length ||
      warnings.catch_up_cap_reached,
  )
}

/**
 * Writes the draft inside its own savepoint so a unique-index conflict
 * (concurrent writer for the same bill date) doesn't abort the account's
 * transaction — it is reported as 'conflict' and handled like a dedupe hit.
 */
async function writeDraftOnce(
  em: EntityManager,
  params: Parameters<typeof writeDraftInvoice>[1],
): Promise<Awaited<ReturnType<typeof writeDraftInvoice>> | 'conflict'> {
  if (params.mode === 'dry') return writeDraftInvoice(em, params)
  try {
    return await em.transactional((tem) => writeDraftInvoice(tem as EntityManager, params))
  } catch (err) {
    if (err instanceof UniqueConstraintViolationException) return 'conflict'
    throw err
  }
}

/**
 * Run summary counted account by account, so the run never keeps its outcome
 * rows in memory. Keys are the run summary contract (Runs list, AI tools,
 * `billing.run.completed`); `progress` is added while and after the run.
 */
class RunSummaryAccumulator {
  private done = 0
  private draftsCreated = 0
  private cyclesProcessed = 0
  private draftsSkippedExisting = 0
  private statementsCreated = 0
  private statementsSkippedExisting = 0
  private accountsFailed = 0
  private accountsWithWarnings = 0
  private usageRecordsRated = 0

  constructor(private readonly total: number) {}

  add(result: AccountProcessResult): void {
    this.done += 1
    if (result.status === 'failed') {
      this.accountsFailed += 1
      return
    }
    this.usageRecordsRated += result.usageRecordsRated
    const cycles = result.cycles ?? []
    this.cyclesProcessed += cycles.length
    // Spec A: one draft per invoiced cycle (catch-up writes several per account).
    this.draftsCreated += cycles.filter((c) => c.status === 'invoiced' && c.invoice_id).length
    if (result.status === 'skipped_existing_draft') this.draftsSkippedExisting += 1
    // SPEC-002 prepaid period close.
    if (result.status === 'skipped_existing_statement') this.statementsSkippedExisting += 1
    else if ((result.statementId ?? null) !== null) this.statementsCreated += 1
    if (result.status === 'success_with_warnings') this.accountsWithWarnings += 1
  }

  /** Adds another accumulator's counts (a committed chunk). */
  merge(other: RunSummaryAccumulator): void {
    this.done += other.done
    this.draftsCreated += other.draftsCreated
    this.cyclesProcessed += other.cyclesProcessed
    this.draftsSkippedExisting += other.draftsSkippedExisting
    this.statementsCreated += other.statementsCreated
    this.statementsSkippedExisting += other.statementsSkippedExisting
    this.accountsFailed += other.accountsFailed
    this.accountsWithWarnings += other.accountsWithWarnings
    this.usageRecordsRated += other.usageRecordsRated
  }

  /** The snapshot this accumulator would have after merging `other`; changes neither. */
  snapshotWith(other: RunSummaryAccumulator): Record<string, unknown> {
    const merged = new RunSummaryAccumulator(this.total)
    merged.merge(this)
    merged.merge(other)
    return merged.snapshot()
  }

  /** Any failed account makes the run `partial_failure` (also when every account failed). */
  finalStatus(): BillingRun['status'] {
    return this.accountsFailed > 0 ? 'partial_failure' : 'completed'
  }

  snapshot(): Record<string, unknown> {
    return {
      accounts_processed: this.total,
      drafts_created: this.draftsCreated,
      cycles_processed: this.cyclesProcessed,
      drafts_skipped_existing: this.draftsSkippedExisting,
      statements_created: this.statementsCreated,
      statements_skipped_existing: this.statementsSkippedExisting,
      accounts_failed: this.accountsFailed,
      accounts_with_warnings: this.accountsWithWarnings,
      usage_records_rated: this.usageRecordsRated,
      progress: { done: this.done, total: this.total },
    }
  }
}
