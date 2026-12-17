import type { EntityManager } from '@mikro-orm/postgresql'
import {
  BillingAccount,
  BillingInvoice,
  BillingItem,
  type BillingItemPhase,
  type BillingItemStatusPeriod,
} from '../data/entities'
import { cloneAtMidnight } from './billPeriod'
import { loadPhasesByItem, loadStatusPeriodsByItem } from './itemSchedules'

/**
 * What the Bill Run reads for every account of a chunk, loaded with one query
 * per table for the whole chunk instead of one per account (2026-12-08
 * billing performance spec, Phase 5): the accounts, their items, the items'
 * phases and status periods, and the invoices already written for a bill date
 * the run can reach.
 *
 * The rows are loaded on the chunk's EntityManager, which the engine clears
 * before every account, so they come back detached. Each account re-attaches
 * its own rows with `em.merge` on the EntityManager that bills it (the account
 * on the chunk's, the items and status periods inside the account's
 * savepoint, where the engine loaded them before), so a failed account still
 * rolls back on its own and no row is ever flushed by another account.
 *
 * Usage is NOT preloaded: the engine marks usage as rated with a predicate
 * (`period_end <= X AND rated_in_bill_run_id IS NULL`), so the aggregate it
 * bills must be read right before that update. Read at the chunk start, a
 * record inserted meanwhile would be marked rated without being billed.
 * What the chunk does read is WHICH accounts have any unrated usage (Phase
 * 10): the others skip the aggregate. A record that arrives later for such an
 * account stays unrated and is billed by the next run, never lost.
 */
export type ChunkPreload = {
  /** The account, attached to `em`; null when it was deleted since the ids were selected. */
  attachAccount(em: EntityManager, accountId: string): BillingAccount | null
  /** The account's items (not soft-deleted), attached to `em`. */
  attachItems(em: EntityManager, accountId: string): BillingItem[]
  /** Phases by item id; read-only, so they stay detached. */
  phasesFor(itemIds: readonly string[]): Map<string, BillingItemPhase[]>
  /** Status periods by item id (incl. soft-deleted applied ones), attached to `em`: the engine writes their applied ranges. */
  attachStatusPeriods(em: EntityManager, itemIds: readonly string[]): Map<string, BillingItemStatusPeriod[]>
  /** Id of an invoice already written for `(account, billDate)` with the run's `test_run` flag, if any. */
  existingInvoiceId(accountId: string, billDate: Date): string | null
  /** False when the account had no unrated usage at the chunk start: its usage aggregate can be skipped. */
  hasUnratedUsage(accountId: string): boolean
}

export type ChunkPreloadParams = {
  tenantId: string
  organizationId: string
  asOfDate: Date
  /** `dry` reads no existing invoices (the engine never checks them in dry mode). */
  mode: 'real' | 'test' | 'dry'
}

function dayKey(date: Date | string): string {
  return cloneAtMidnight(date as Date).toISOString().slice(0, 10)
}

export async function preloadBillRunChunk(
  em: EntityManager,
  params: ChunkPreloadParams,
  accountIds: readonly string[],
): Promise<ChunkPreload> {
  const scope = { tenantId: params.tenantId, organizationId: params.organizationId }
  const ids = [...accountIds]
  const accounts = new Map<string, BillingAccount>()
  const itemsByAccount = new Map<string, BillingItem[]>()
  let phases = new Map<string, BillingItemPhase[]>()
  let statuses = new Map<string, BillingItemStatusPeriod[]>()
  const invoices = new Map<string, string>()
  const withUnratedUsage = new Set<string>()

  if (ids.length > 0) {
    const accountRows = (await em.find(BillingAccount, { ...scope, id: { $in: ids } } as never)) as BillingAccount[]
    for (const account of accountRows) accounts.set(account.id, account)

    // Insertion order per account: the order the engine's own per-account
    // query returned in practice, now explicit.
    const itemRows = (await em.find(
      BillingItem,
      { ...scope, billAccountId: { $in: ids }, deletedAt: null } as never,
      { orderBy: { billAccountId: 'asc', createdAt: 'asc', id: 'asc' } } as never,
    )) as BillingItem[]
    for (const id of ids) itemsByAccount.set(id, [])
    for (const item of itemRows) itemsByAccount.get(item.billAccountId)?.push(item)

    const recurringIds = itemRows.filter((it) => it.type === 'recurring').map((it) => it.id)
    phases = await loadPhasesByItem(em, scope, recurringIds)
    statuses = await loadStatusPeriodsByItem(em, scope, recurringIds, { includeDeletedApplied: true })

    const usageRows = (await em.execute(
      `SELECT DISTINCT bill_account_id FROM billing_account_usage
        WHERE tenant_id = ? AND organization_id = ? AND deleted_at IS NULL AND rated_in_bill_run_id IS NULL
          AND bill_account_id IN (${ids.map(() => '?').join(', ')})`,
      [scope.tenantId, scope.organizationId, ...ids],
    )) as unknown as Array<{ bill_account_id: string }> | undefined
    for (const row of usageRows ?? []) withUnratedUsage.add(String(row.bill_account_id))

    if (params.mode !== 'dry' && accounts.size > 0) {
      const earliest = [...accounts.values()].reduce<Date | null>((min, account) => {
        const date = cloneAtMidnight(account.nextBillDate)
        return min === null || date < min ? date : min
      }, null)
      const invoiceRows = (await em.find(
        BillingInvoice,
        {
          ...scope,
          billAccountId: { $in: [...accounts.keys()] },
          billDate: { $gte: earliest, $lte: params.asOfDate },
          testRun: params.mode === 'test',
          documentType: 'invoice',
          deletedAt: null,
        } as never,
        { fields: ['id', 'billAccountId', 'billDate'] } as never,
      )) as Array<Pick<BillingInvoice, 'id' | 'billAccountId' | 'billDate'>>
      for (const row of invoiceRows) {
        if (!row.billDate) continue
        const key = `${row.billAccountId}|${dayKey(row.billDate)}`
        if (!invoices.has(key)) invoices.set(key, row.id)
      }
    }
  }

  return {
    attachAccount(target, accountId) {
      const account = accounts.get(accountId)
      return account ? target.merge(account) : null
    },
    attachItems(target, accountId) {
      return (itemsByAccount.get(accountId) ?? []).map((item) => target.merge(item))
    },
    phasesFor(itemIds) {
      const out = new Map<string, BillingItemPhase[]>()
      for (const id of itemIds) {
        const rows = phases.get(id)
        if (rows) out.set(id, rows)
      }
      return out
    },
    attachStatusPeriods(target, itemIds) {
      const out = new Map<string, BillingItemStatusPeriod[]>()
      for (const id of itemIds) {
        const rows = statuses.get(id)
        if (rows) out.set(id, rows.map((row) => target.merge(row)))
      }
      return out
    },
    existingInvoiceId(accountId, billDate) {
      return invoices.get(`${accountId}|${dayKey(billDate)}`) ?? null
    },
    hasUnratedUsage(accountId) {
      return withUnratedUsage.has(accountId)
    },
  }
}
