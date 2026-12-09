import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAccount, BillingAccountBalance } from '../data/entities'
import type { BalanceStatus, BillingMode } from '../data/validators'
import {
  computeBalanceStatus,
  resolveLowBalanceThreshold,
} from './balanceStatus'
import {
  computeCreditSnapshot,
  detectCreditCrossing,
  type CreditSnapshot,
} from './creditStatus'
import type { DomainEvent } from './balanceEvents'
import { addMoney, formatMoney, subMoney, toUnits } from './money'
import {
  getLowBalanceThresholdDefault,
  getNearLimitBufferDefault,
} from './prepaidConfig'

/**
 * Read-model helpers for an account's prepaid balance + credit status
 * (SPEC-002). Shared by `GET …/balance`, `GET …/credit-status`, and the
 * admin Prepaid panel so the math lives in exactly one place.
 */

export type BalanceSnapshot = {
  billAccountId: string
  currencyCode: string
  balance: string
  balanceStatus: BalanceStatus
  /** The resolved threshold (account row → tenant config default). */
  lowBalanceThreshold: string
  lastMovementAt: string | null
}

export async function getBalanceSnapshot(
  em: EntityManager,
  account: BillingAccount,
): Promise<BalanceSnapshot> {
  const row = await em.findOne(BillingAccountBalance, {
    tenantId: account.tenantId,
    billAccountId: account.id,
  })
  const balance = row?.balance ?? '0.0000'
  const threshold = resolveLowBalanceThreshold(
    row?.lowBalanceThreshold ?? null,
    await getLowBalanceThresholdDefault(em, { tenantId: account.tenantId, organizationId: account.organizationId }),
  )
  return {
    billAccountId: account.id,
    currencyCode: account.currencyCode,
    balance: formatMoney(balance),
    balanceStatus: computeBalanceStatus(balance, threshold),
    lowBalanceThreshold: formatMoney(threshold),
    lastMovementAt: row?.lastMovementAt ? row.lastMovementAt.toISOString() : null,
  }
}

/**
 * Σ outstanding of posted / partially paid billing invoices and debit memos
 * of this account (Spec 0: billing-owned `billing_invoices`) — the postpaid `credit_used` (v1; mid-period
 * accrued usage is not counted, see SPEC-002 Open Question #5). Top-up
 * receipts are `paid`, so they never count here.
 */
export async function getPostpaidOutstanding(
  em: EntityManager,
  account: BillingAccount,
): Promise<string> {
  const rows = (await em.execute(
    `SELECT COALESCE(SUM(outstanding), 0) AS total
       FROM billing_invoices
      WHERE tenant_id = ?
        AND organization_id = ?
        AND deleted_at IS NULL
        AND test_run = false
        AND status IN ('posted', 'partially_paid')
        AND document_type IN ('invoice', 'debit_memo')
        AND bill_account_id = ?`,
    [account.tenantId, account.organizationId, account.id],
  )) as unknown as Array<{ total: string }>
  return formatMoney(rows?.[0]?.total ?? 0)
}

export type CreditSnapshotResult = CreditSnapshot & { currencyCode: string }

export async function getCreditSnapshot(
  em: EntityManager,
  account: BillingAccount,
): Promise<CreditSnapshotResult> {
  const mode = (account.billingMode as BillingMode) ?? 'postpaid'
  const nearLimitBuffer = await getNearLimitBufferDefault(em, { tenantId: account.tenantId, organizationId: account.organizationId })

  let balance: string | null = null
  let outstanding: string | null = null
  if (mode === 'prepaid') {
    const row = await em.findOne(BillingAccountBalance, {
      tenantId: account.tenantId,
      billAccountId: account.id,
    })
    balance = row?.balance ?? '0.0000'
  } else {
    outstanding = await getPostpaidOutstanding(em, account)
  }

  const snapshot = computeCreditSnapshot({
    mode,
    creditLimit: account.creditLimit ?? '0',
    nearLimitBuffer,
    balance,
    outstanding,
  })
  return { ...snapshot, currencyCode: account.currencyCode }
}

/**
 * Credit-crossing events for a postpaid account when a draft invoice is posted
 * (SPEC-002 P6). `billing.credit.over_limit` fires once on the upward crossing
 * of `credit_used` (Σ posted-unpaid outstanding) past `credit_limit`. The
 * just-posted invoice's `outstanding` is already included in the current total,
 * so the prior total is `current − justPostedOutstanding`.
 *
 * A bulk post (perf spec 2026-12-08 Phase 11) passes the outstanding of each
 * invoice it posted for the account, in posting order: the crossings are
 * checked invoice by invoice, as if they had been posted one after another.
 */
export async function buildPostpaidCreditCrossingEvents(
  em: EntityManager,
  account: BillingAccount,
  justPostedOutstanding: string | string[],
): Promise<DomainEvent[]> {
  if ((account.billingMode as BillingMode) !== 'postpaid') return []
  const creditLimit = account.creditLimit ?? '0'
  if (toUnits(creditLimit) <= 0) return []

  const nearLimitBuffer = await getNearLimitBufferDefault(em, { tenantId: account.tenantId, organizationId: account.organizationId })
  const usedAfter = await getPostpaidOutstanding(em, account)
  const posted = Array.isArray(justPostedOutstanding) ? justPostedOutstanding : [justPostedOutstanding]
  let used = posted.reduce((total, amount) => subMoney(total, amount), usedAfter)
  // Crossings in the order the invoices made them, so a batch fires them like
  // one-by-one posts would (near limit first when an earlier invoice crossed
  // it); one invoice crossing both keeps the single-post order (over, near).
  const crossed: Array<'billing.credit.over_limit' | 'billing.credit.near_limit'> = []
  for (const amount of posted) {
    const usedBefore = used
    used = addMoney(used, amount)
    const crossing = detectCreditCrossing({ creditLimit, nearLimitBuffer, usedBefore, usedAfter: used })
    if (crossing.overLimitCrossedUp && !crossed.includes('billing.credit.over_limit')) crossed.push('billing.credit.over_limit')
    if (crossing.nearLimitCrossedUp && !crossed.includes('billing.credit.near_limit')) crossed.push('billing.credit.near_limit')
  }

  const events: DomainEvent[] = []
  const base = {
    billAccountId: account.id,
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    currencyCode: account.currencyCode,
    creditLimit,
    creditUsed: usedAfter,
  }
  for (const id of crossed) events.push({ id, payload: { ...base } })
  return events
}
