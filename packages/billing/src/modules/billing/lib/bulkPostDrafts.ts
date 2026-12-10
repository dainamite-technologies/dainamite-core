import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getAllCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { matchesCommandPattern } from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import { BillingAccount, BillingInvoice, BillingInvoiceLine, type BillingSettings } from '../data/entities'
import { emitBillingEvent, type BillingEventId } from '../events'
import { lockAccounts } from './accountLock'
import { buildPostpaidCreditCrossingEvents } from './accountStatus'
import { buildSellerSnapshot, numberMaskFor } from './billingSettings'
import { buildBuyerSnapshot } from './documentParties'
import { computeDueDate, resolvePaymentTermsDays, todayUtc } from './dueDate'
import { emitInvoicePostedEvents } from './invoicePostEvents'
import { claimDocumentNumbers } from './numbering'
import { queueInvoicePdfFreezes } from './pdf/freezeQueue'
import { emptyEffects, mergeEffects, type AllocationEffects } from './allocation'
import { emitAllocationEffects } from './allocationEvents'
import { toIsoDate } from './dateOnly'
import { issueDateForPost, settleInvoiceFromWallet } from './walletSettlement'

const logger = createLogger('billing')

/**
 * Bulk post of a REAL run's drafts (perf spec 2026-12-08, Phase 11).
 *
 * `billing.runs.post_drafts` used to post every draft through
 * `billing.invoices.post`: about 28 statements, a transaction and a new
 * Redis connection per invoice. This posts one batch (at most 100 drafts) in
 * ONE transaction with the same rules:
 *
 *   1. the drafts are re-read and row-locked (still draft, not test, invoice);
 *      a draft posted or deleted meanwhile is reported as `not_draft`;
 *   2. the accounts are read once; a missing account is `account_missing`;
 *   3. the per-account locks are taken in one sorted statement;
 *   4. the numbers are claimed with one upsert (gap-free: a rollback releases
 *      them all), in the order of `drafts` (bill date, then id), like the
 *      one-by-one loop; rows are locked in id order;
 *   5. every field the single post sets is set here, and one flush writes them.
 *
 * After the commit: one Redis connection queues every PDF freeze, then each
 * invoice fires the same events as a single post, and the postpaid credit
 * crossing is checked per account, invoice by invoice in posting order.
 *
 * Prepaid close invoices (spec 2026-12-10, UC-B1, `settled_from_wallet`)
 * are dated at their bill date (one number claim per issue date, in posting
 * order) and, in the same transaction, settled by their wallet debits; the
 * `billing.invoice.paid` / `partially_paid` events follow the posted events.
 * A batch without such invoices posts exactly as before.
 *
 * Any error in the transaction rolls the whole batch back and returns null;
 * the caller then posts the batch one by one through `billing.invoices.post`,
 * which reports per-invoice failures exactly as before. The bulk path is also
 * skipped when a command interceptor targets `billing.invoices.post`, so an
 * interceptor never misses a post.
 */

export const POST_INVOICE_COMMAND_ID = 'billing.invoices.post'

export type BulkPostFailure = { invoiceId: string; number: string; error: string; code: string | null }

export type BulkPostResult = { posted: number; failed: BulkPostFailure[] }

type Scope = { tenantId: string; organizationId: string }

/** True when some module intercepts single posts: the bulk path would bypass it. */
export function singlePostIsIntercepted(): boolean {
  return getAllCommandInterceptors().some((entry) =>
    matchesCommandPattern(entry.interceptor.targetCommand, POST_INVOICE_COMMAND_ID),
  )
}

export async function postDraftsInBulk(
  em: EntityManager,
  scope: Scope,
  drafts: Array<{ id: string; number: string }>,
  settings: BillingSettings,
): Promise<BulkPostResult | null> {
  if (drafts.length === 0) return { posted: 0, failed: [] }
  const today = todayUtc()
  const settlement: AllocationEffects = emptyEffects()
  const mask = numberMaskFor(settings, 'invoice')
  const failed: BulkPostFailure[] = []
  let posted: BillingInvoice[] = []
  const order = new Map(drafts.map((draft, index) => [draft.id, index]))
  const accountsById = new Map<string, BillingAccount>()

  try {
    await em.transactional(async (tem) => {
      const targets = await (tem as EntityManager).find(
        BillingInvoice,
        {
          id: { $in: drafts.map((draft) => draft.id) },
          ...scope,
          deletedAt: null,
          status: 'draft',
          testRun: false,
          documentType: 'invoice',
        } as never,
        { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' } } as never,
      )
      const found = new Set(targets.map((target) => target.id))
      // Locked in id order (no lock-order deadlocks); numbered in the caller's order.
      targets.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      for (const draft of drafts) {
        if (!found.has(draft.id)) {
          failed.push({
            invoiceId: draft.id,
            number: draft.number,
            error: 'Only draft invoices can be posted',
            code: 'billing.invoice.not_draft',
          })
        }
      }

      const accountIds = Array.from(new Set(targets.map((target) => target.billAccountId)))
      const accounts = accountIds.length
        ? await (tem as EntityManager).find(BillingAccount, { id: { $in: accountIds }, ...scope } as never)
        : []
      for (const account of accounts) accountsById.set(account.id, account)
      const postable = targets.filter((target) => {
        if (accountsById.has(target.billAccountId)) return true
        failed.push({
          invoiceId: target.id,
          number: target.number,
          error: 'Billing account not found',
          code: 'billing.invoice.account_missing',
        })
        return false
      })
      if (postable.length === 0) return

      await lockAccounts(tem as EntityManager, scope.tenantId, postable.map((target) => target.billAccountId))
      // One claim per issue date, in posting order: every invoice is dated
      // today unless it is a wallet-settled close invoice (dated at its bill date).
      const issueDates = postable.map((target) => (target.settledFromWallet ? issueDateForPost(target) : today))
      const numbers = await claimNumbersByIssueDate(tem as EntityManager, scope, mask, issueDates)
      const now = new Date()
      postable.forEach((target, index) => {
        const account = accountsById.get(target.billAccountId) as BillingAccount
        const issueDate = issueDates[index]
        target.metadata = { ...(target.metadata ?? {}), draft_number: target.number }
        target.number = numbers[index]
        target.series = 'invoice'
        target.issueDate = issueDate
        target.dueDate = computeDueDate(
          issueDate,
          resolvePaymentTermsDays(account.paymentTermsDays, settings.defaultPaymentTermsDays),
        )
        target.postedAt = now
        target.buyerSnapshot = buildBuyerSnapshot(account)
        target.sellerSnapshot = buildSellerSnapshot(settings)
        target.status = 'posted'
        target.paidTotal = '0'
        target.outstanding = target.totalGross
        target.updatedAt = now
      })
      await tem.flush()
      for (const target of postable) {
        if (!target.settledFromWallet) continue
        const settled = await settleInvoiceFromWallet(tem as EntityManager, scope, target)
        mergeEffects(settlement, settled.effects)
        target.status = settled.status
        target.paidTotal = settled.paidTotal
        target.outstanding = settled.outstanding
      }
      posted = postable
    })
  } catch (err) {
    logger.warn('Bulk post of run drafts failed; posting the batch one by one', {
      drafts: drafts.length,
      err: err instanceof Error ? err.message : String(err),
    })
    return null
  }

  if (posted.length > 0) await afterBulkCommit(em, scope, posted, accountsById, settlement)
  // Failures in draft order, like the one-by-one loop reports them.
  failed.sort((a, b) => (order.get(a.invoiceId) ?? 0) - (order.get(b.invoiceId) ?? 0))
  return { posted: posted.length, failed }
}

/**
 * Side effects after the commit; never undoes the post and never throws: the
 * batch is already posted, so a failure is logged per invoice (or account)
 * and the other invoices still get their events, as in the one-by-one loop.
 */
async function afterBulkCommit(
  em: EntityManager,
  scope: Scope,
  posted: BillingInvoice[],
  accountsById: Map<string, BillingAccount>,
  settlement: AllocationEffects = emptyEffects(),
): Promise<void> {
  await queueInvoicePdfFreezes(posted.map((invoice) => ({ ...scope, invoiceId: invoice.id })))

  // One read for every line of the batch; when it fails, each invoice reads its own.
  let linesByInvoice: Map<string, BillingInvoiceLine[]> | null = null
  try {
    const lines = await em.find(
      BillingInvoiceLine,
      { invoiceId: { $in: posted.map((invoice) => invoice.id) }, ...scope, deletedAt: null } as never,
    )
    linesByInvoice = new Map()
    for (const line of lines) {
      const list = linesByInvoice.get(line.invoiceId) ?? []
      list.push(line)
      linesByInvoice.set(line.invoiceId, list)
    }
  } catch (err) {
    logger.error('Bulk post: could not read the lines of the batch; reading them per invoice', { err })
  }
  for (const invoice of posted) {
    try {
      const lines =
        linesByInvoice?.get(invoice.id) ??
        (linesByInvoice
          ? []
          : await em.find(BillingInvoiceLine, { invoiceId: invoice.id, ...scope, deletedAt: null } as never))
      await emitInvoicePostedEvents(invoice, lines)
    } catch (err) {
      logger.error('Bulk post: posted events not emitted for an invoice', { invoiceId: invoice.id, err })
    }
  }

  // Spec 2026-12-10 UC-B1: wallet settlements of close invoices, after their posted events.
  if (settlement.created.length > 0 || settlement.invoiceStatusChanges.length > 0) {
    try {
      await emitAllocationEffects(scope, settlement)
    } catch (err) {
      logger.error('Bulk post: wallet settlement events not emitted', { err })
    }
  }

  // SPEC-002 P6, per account: a catch-up account can have several drafts in
  // one batch; their amounts are checked in posting order.
  const postedByAccount = new Map<string, string[]>()
  for (const invoice of posted) {
    const amounts = postedByAccount.get(invoice.billAccountId) ?? []
    amounts.push(invoice.outstanding)
    postedByAccount.set(invoice.billAccountId, amounts)
  }
  for (const [accountId, justPosted] of postedByAccount) {
    const account = accountsById.get(accountId)
    if (!account) continue
    try {
      const creditEvents = await buildPostpaidCreditCrossingEvents(em, account, justPosted)
      for (const ev of creditEvents) {
        await emitBillingEvent(ev.id as BillingEventId, ev.payload, { persistent: true })
      }
    } catch (err) {
      logger.error('Bulk post: credit limit check failed for an account', { billAccountId: accountId, err })
    }
  }
}

/**
 * Numbers for `issueDates.length` invoices in that order: consecutive
 * invoices with the same issue date share one claim (the usual batch is one
 * claim dated today, as before).
 */
async function claimNumbersByIssueDate(
  em: EntityManager,
  scope: Scope,
  mask: string,
  issueDates: Date[],
): Promise<string[]> {
  const numbers: string[] = []
  let start = 0
  while (start < issueDates.length) {
    const day = toIsoDate(issueDates[start])
    let end = start + 1
    while (end < issueDates.length && toIsoDate(issueDates[end]) === day) end += 1
    const claimed = await claimDocumentNumbers(em, scope, 'invoice', mask, issueDates[start], end - start)
    numbers.push(...claimed.numbers)
    start = end
  }
  return numbers
}
