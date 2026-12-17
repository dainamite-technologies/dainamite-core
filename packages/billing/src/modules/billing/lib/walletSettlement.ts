import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAllocation, type BillingInvoice } from '../data/entities'
import { emptyEffects, fromCents, recomputeInvoice, toCents, type AllocationEffects, type ArScope } from './allocation'
import { toUtcMidnight } from './dateOnly'
import { todayUtc } from './dueDate'

/**
 * Wallet settlement of a prepaid close invoice (spec 2026-12-10, UC-B1,
 * `prepaidCloseDocument = 'invoice'`).
 *
 * The close writes a draft invoice and, in the same savepoint, the wallet
 * debit that pays it (`billing_account_transactions.invoice_id` = the draft).
 * The post (bulk after the chunk commit, or the single post of a leftover
 * draft) then:
 *   - dates the invoice at its bill date (A1), not at the posting day;
 *   - allocates each linked debit to it as a `wallet` allocation (rule 7):
 *     the invoice ends `paid`, or `partially_paid` when the wallet could not
 *     cover the gross. The rest is settled by the next wallet payment (rule 8).
 *
 * Statement-mode invoices never carry `settled_from_wallet`, so neither
 * helper changes anything for them.
 */

type WalletInvoice = Pick<BillingInvoice, 'id' | 'billAccountId' | 'currencyCode' | 'settledFromWallet' | 'billDate'>

/** Issue date of a post: the bill date for a wallet-settled close invoice, else today (UTC). */
export function issueDateForPost(invoice: Pick<BillingInvoice, 'settledFromWallet' | 'billDate'>): Date {
  return invoice.settledFromWallet && invoice.billDate ? toUtcMidnight(invoice.billDate) : todayUtc()
}

export type WalletSettlement = {
  effects: AllocationEffects
  status: string
  paidTotal: string
  outstanding: string
}

/**
 * Allocates the invoice's wallet debits not yet allocated (idempotent: a
 * debit with an active `wallet` allocation is skipped), never above the
 * outstanding amount, then recomputes the invoice. Runs inside the post's
 * transaction, after the invoice row is `posted`, under the account lock.
 */
export async function settleInvoiceFromWallet(
  tem: EntityManager,
  scope: ArScope,
  invoice: WalletInvoice,
): Promise<WalletSettlement> {
  const effects = emptyEffects()
  const debits = (await tem.execute(
    `SELECT t.id, t.amount
       FROM billing_account_transactions t
      WHERE t.tenant_id = ? AND t.organization_id = ? AND t.bill_account_id = ? AND t.invoice_id = ?
        AND t.deleted_at IS NULL AND t.amount < 0
        AND NOT EXISTS (
          SELECT 1 FROM billing_allocations a
           WHERE a.tenant_id = t.tenant_id AND a.organization_id = t.organization_id
             AND a.source_type = 'wallet' AND a.source_id = t.id AND a.deleted_at IS NULL)
      ORDER BY t.created_at ASC, t.id ASC`,
    [scope.tenantId, scope.organizationId, invoice.billAccountId, invoice.id],
  )) as unknown as Array<{ id: string; amount: string }>
  const current = await readInvoiceAmounts(tem, scope, invoice.id)
  let outstanding = toCents(current?.outstanding ?? '0')
  const now = new Date()
  for (const debit of debits ?? []) {
    const take = Math.min(-toCents(debit.amount), outstanding)
    if (take <= 0) continue
    const row = tem.create(BillingAllocation, {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      sourceType: 'wallet',
      sourceId: debit.id,
      invoiceId: invoice.id,
      billAccountId: invoice.billAccountId,
      amount: fromCents(take),
      currencyCode: invoice.currencyCode,
      allocatedBy: 'auto',
      userId: null,
      createdAt: now,
      updatedAt: now,
    })
    tem.persist(row)
    await tem.flush()
    effects.created.push({ allocationId: row.id, sourceType: 'wallet', sourceId: debit.id, invoiceId: invoice.id, amount: row.amount })
    outstanding -= take
  }
  if (effects.created.length > 0) {
    const change = await recomputeInvoice(tem, scope, invoice.id)
    if (change) effects.invoiceStatusChanges.push(change)
  }
  const after = effects.created.length > 0 ? await readInvoiceAmounts(tem, scope, invoice.id) : current
  return {
    effects,
    status: after?.status ?? 'posted',
    paidTotal: after?.paid_total ?? '0',
    outstanding: after?.outstanding ?? '0',
  }
}

async function readInvoiceAmounts(
  tem: EntityManager,
  scope: ArScope,
  invoiceId: string,
): Promise<{ status: string; paid_total: string; outstanding: string } | null> {
  const rows = (await tem.execute(
    `SELECT status, paid_total, outstanding FROM billing_invoices
      WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [invoiceId, scope.tenantId, scope.organizationId],
  )) as unknown as Array<{ status: string; paid_total: string; outstanding: string }>
  return rows?.[0] ?? null
}
