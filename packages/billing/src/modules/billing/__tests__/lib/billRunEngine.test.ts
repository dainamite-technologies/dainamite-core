jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitBillingEvent: jest.fn(async () => undefined) }
})

jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

// Pass-through by default; the per-chunk statement event tests stub it.
jest.mock('../../lib/prepaidPeriodClose', () => {
  const actual = jest.requireActual('../../lib/prepaidPeriodClose')
  return { ...actual, processPrepaidAccount: jest.fn(actual.processPrepaidAccount) }
})

// Pass-through by default; the invoice-at-close tests (spec 2026-12-10, UC-B1) stub it.
jest.mock('../../lib/closeInvoices', () => {
  const actual = jest.requireActual('../../lib/closeInvoices')
  return { ...actual, postCloseInvoices: jest.fn(actual.postCloseInvoices) }
})

import { emitBillingEvent } from '../../events'
import { TransactionContext } from '@mikro-orm/core'
import { postCloseInvoices } from '../../lib/closeInvoices'
import { processPrepaidAccount } from '../../lib/prepaidPeriodClose'
import { invalidateBillingListCache } from '../../lib/crudListCache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  BILL_RUN_CHUNK_SIZE,
  BILL_RUN_DEFAULT_CONCURRENCY,
  BILL_RUN_MAX_CONCURRENCY,
  BillRunSkippedError,
  resolveBillRunConcurrency,
  runBillRun,
  type RunBillRunParams,
} from '../../lib/billRunEngine'
import { __resetInvoiceWriterCacheForTests } from '../../lib/invoiceWriter'
import { BILL_RUN_LOCK_NAME, TenantLockBusyError, buildLockKey } from '../../lib/tenantLock'
import {
  BillingRun,
  BillingRunOutcome,
  BillingAccount,
  BillingAccountUsage,
  BillingItem,
  BillingInvoice,
} from '../../data/entities'

/**
 * End-to-end engine orchestration tests using a thin EM mock.
 *
 * These exercise the *control flow* — lock acquisition, account
 * iteration, savepoint isolation per account, dry/test/real branching,
 * final summary aggregation. The per-account work (period derivation,
 * item selection, invoice writing) is covered by the focused tests in
 * `billPeriod` / `itemSelector` / `invoiceWriter` and is intentionally
 * collapsed in the mock here (`em.execute` no-ops the open-draft check,
 * `em.find(BillingItem, ...)` returns whatever the test stages).
 */

type Captured = {
  persisted: unknown[]
  flushes: number
  findCalls: Array<{ entity: unknown; where: unknown }>
}

const capturedByEm = new WeakMap<object, Captured>()

/** The outcome rows the run wrote, in account order (the run returns light refs). */
function rowsOf(em: unknown): Array<{ status: string; warnings: unknown; cycles?: unknown }> {
  const captured = capturedByEm.get(em as object)
  return (captured?.persisted ?? []).filter(
    (p) => typeof p === 'object' && p !== null && 'billRunId' in p && 'cycles' in p,
  ) as unknown as Array<{ status: string; warnings: unknown; cycles?: unknown }>
}

function createEnvironment(
  options: {
    accounts: BillingAccount[]
    itemsByAccount: Map<string, BillingItem[]>
    usageByAccount?: Map<string, BillingAccountUsage[]>
    openDraftIds?: Map<string, string> // accountId → existing-draft id
    lockAcquired?: boolean
    accountFails?: Set<string>
  },
): {
  em: unknown
  container: unknown
  captured: Captured
  numberGenerator: { generate: jest.MockedFunction<(...args: unknown[]) => unknown> }
  usageMarkedAs: jest.MockedFunction<(entity: unknown, where: unknown, data: unknown) => Promise<number>>
} {
  const captured: Captured = { persisted: [], flushes: 0, findCalls: [] }
  const numberGenerator = {
    generate: jest.fn(async () => ({
      number: 'INV-2026-0000001',
      format: 'INV-{YYYY}-{0000001}',
      sequence: 1,
    })),
  }

  type EmShape = {
    transactional: jest.MockedFunction<(fn: (tem: EmShape) => Promise<unknown>) => Promise<unknown>>
    execute: jest.MockedFunction<(sql: string, params?: unknown[]) => Promise<unknown>>
    create: jest.MockedFunction<(ctor: unknown, data: Record<string, unknown>) => unknown>
    persist: jest.MockedFunction<(entity: unknown) => void>
    flush: jest.MockedFunction<() => Promise<void>>
    find: jest.MockedFunction<(entity: unknown, where: unknown) => Promise<unknown[]>>
    findOne: jest.MockedFunction<(entity: unknown, where: unknown) => Promise<unknown>>
    nativeUpdate: jest.MockedFunction<(entity: unknown, where: unknown, data: unknown) => Promise<number>>
    fork: jest.MockedFunction<() => EmShape>
    clear: jest.MockedFunction<() => void>
    merge: jest.MockedFunction<(entity: unknown) => unknown>
  }

  // Failure injection: the first savepoint opened after an account is loaded
  // is that account's savepoint.
  let currentAccountId: string | null = null

  const em: EmShape = {
    transactional: jest.fn(async function (fn: (tem: EmShape) => Promise<unknown>) {
      const failedAccountId = (this as { __failingAccount?: string })?.__failingAccount
      if (failedAccountId) {
        throw new Error(`mock per-account failure: ${failedAccountId}`)
      }
      return fn(em)
    }),
    execute: jest.fn(async (sql: string, params?: unknown[]) => {
      // Chunk preload: which accounts have any unrated usage.
      if (sql.includes('SELECT DISTINCT bill_account_id FROM billing_account_usage')) {
        const ids = (params ?? []).slice(2) as string[]
        return ids
          .filter((id) => (options.usageByAccount?.get(id) ?? []).some((r) => r.ratedInBillRunId === null))
          .map((id) => ({ bill_account_id: id })) as unknown
      }
      // Usage aggregate: SELECT uom_code, SUM(quantity), COUNT(*) FROM
      // billing_account_usage WHERE ... GROUP BY uom_code. Buckets the
      // test fixture records by uom for the runner.
      if (sql.includes('billing_account_usage') && sql.includes('GROUP BY uom_code')) {
        const accountId = (params?.[2] ?? '') as string
        // Mirror the SQL bounds by calendar day: period_end <= ? [AND period_end > ?]
        const day = (v: unknown) => new Date(v as Date).toISOString().slice(0, 10)
        const upTo = params?.[3] ? day(params[3]) : null
        const after = params?.[4] ? day(params[4]) : null
        const recs = (options.usageByAccount?.get(accountId) ?? []).filter(
          (r) =>
            r.ratedInBillRunId === null &&
            (!upTo || day(r.periodEnd) <= upTo) &&
            (!after || day(r.periodEnd) > after),
        )
        const grouped = new Map<string, { sum: number; count: number }>()
        for (const r of recs) {
          const prev = grouped.get(r.uomCode) ?? { sum: 0, count: 0 }
          prev.sum += Number.parseFloat(r.quantity)
          prev.count += 1
          grouped.set(r.uomCode, prev)
        }
        return Array.from(grouped.entries()).map(([uom, agg]) => ({
          uom_code: uom,
          total_quantity: String(agg.sum),
          record_count: String(agg.count),
        })) as unknown
      }
      // Open-draft check: SELECT id FROM sales_invoices ... bill_account_id = ?
      if (sql.includes('sales_invoices') && params && Array.isArray(params) && params.length >= 3) {
        const accountId = params[2] as string
        const existing = options.openDraftIds?.get(accountId)
        if (existing) return [{ id: existing }] as unknown
      }
      // Advisory-lock acquire query for the outer transaction
      return [{ acquired: options.lockAcquired ?? true }] as unknown
    }),
    create: jest.fn((_ctor: unknown, data: Record<string, unknown>) => ({
      ...data,
      id: (data.id as string | undefined) ?? `gen-${captured.persisted.length + 1}`,
    })),
    persist: jest.fn((entity: unknown) => {
      for (const one of Array.isArray(entity) ? entity : [entity]) captured.persisted.push(one)
    }),
    flush: jest.fn(async () => {
      captured.flushes += 1
    }),
    find: jest.fn(async (entity: unknown, where: unknown) => {
      captured.findCalls.push({ entity, where })
      // The chunk preload asks with `{ $in: [...] }`; the id selection without an id filter.
      const idsOf = (value: unknown): string[] | null => {
        if (typeof value === 'string') return [value]
        const list = (value as { $in?: string[] } | undefined)?.$in
        return Array.isArray(list) ? list : null
      }
      if (entity === BillingAccount) {
        const ids = idsOf((where as { id?: unknown }).id)
        return (ids ? options.accounts.filter((a) => ids.includes(a.id)) : options.accounts) as unknown[]
      }
      if (entity === BillingItem) {
        const ids = idsOf((where as { billAccountId?: unknown }).billAccountId) ?? []
        return ids.flatMap((id) => options.itemsByAccount.get(id) ?? []) as unknown[]
      }
      // Existing invoices of the chunk: `openDraftIds` blocks every bill date in the range.
      if (entity === BillingInvoice) {
        const w = where as { billAccountId?: unknown; billDate?: { $gte?: Date; $lte?: Date } }
        const ids = idsOf(w.billAccountId) ?? []
        const from = w.billDate?.$gte ? new Date(w.billDate.$gte) : null
        const to = w.billDate?.$lte ? new Date(w.billDate.$lte) : null
        const rows: Array<{ id: string; billAccountId: string; billDate: string }> = []
        for (const id of ids) {
          const existing = options.openDraftIds?.get(id)
          if (!existing || !from || !to) continue
          for (let d = new Date(from); d <= to; d = new Date(d.getTime() + 86_400_000)) {
            rows.push({ id: existing, billAccountId: id, billDate: d.toISOString().slice(0, 10) })
          }
        }
        return rows as unknown[]
      }
      if (entity === BillingAccountUsage) {
        const accountId = (where as { billAccountId?: string }).billAccountId
        if (!accountId) return []
        const records = options.usageByAccount?.get(accountId) ?? []
        // Apply mock filtering for rated_in_bill_run_id IS NULL
        return records.filter((r) => r.ratedInBillRunId === null) as unknown[]
      }
      return []
    }),
    // Dedupe check: an existing billing invoice for (account, bill date).
    findOne: jest.fn(async (entity: unknown, where: unknown) => {
      if (entity === BillingAccount) {
        const id = (where as { id?: string }).id
        currentAccountId = id ?? null
        return options.accounts.find((a) => a.id === id) ?? null
      }
      if (entity === BillingInvoice) {
        const accountId = (where as { billAccountId?: string }).billAccountId
        const existing = accountId ? options.openDraftIds?.get(accountId) : undefined
        return existing ? { id: existing } : null
      }
      return null
    }),
    nativeUpdate: jest.fn(async (entity: unknown, where: unknown, data: unknown) => {
      if (entity === BillingAccountUsage) {
        // Predicate-based bulk update (post-Phase-4f refactor): the
        // engine now passes `{ billAccountId, uomCode: { $in: [...] },
        // ratedInBillRunId: null, periodEnd: { $lte: <date> }, ... }`
        // and we never see an explicit id list.
        const w = where as {
          billAccountId?: string
          uomCode?: { $in?: string[] }
          ratedInBillRunId?: null
        }
        const accountId = w.billAccountId
        const uoms = new Set(w.uomCode?.$in ?? [])
        if (!accountId || uoms.size === 0) return 0
        const records = options.usageByAccount?.get(accountId) ?? []
        let touched = 0
        for (const record of records) {
          if (record.ratedInBillRunId !== null) continue
          if (!uoms.has(record.uomCode)) continue
          record.ratedInBillRunId =
            (data as { ratedInBillRunId?: string }).ratedInBillRunId ?? null
          touched += 1
        }
        return touched
      }
      return 0
    }),
    fork: jest.fn(() => em),
    clear: jest.fn(() => undefined),
    // Re-attaching the chunk's rows; attaching an account starts its processing.
    merge: jest.fn((entity: unknown): unknown => {
      if (options.accounts.includes(entity as unknown as BillingAccount)) {
        currentAccountId = (entity as unknown as BillingAccount).id
      }
      return entity
    }),
  }

  // For failure injection: fail the savepoint of the accounts in `accountFails`.
  if (options.accountFails && options.accountFails.size > 0) {
    const passThrough = em.transactional.getMockImplementation()!
    em.transactional = jest.fn(async function (this: unknown, fn: (tem: EmShape) => Promise<unknown>) {
      const accountId = currentAccountId
      currentAccountId = null
      if (accountId && options.accountFails!.has(accountId)) {
        throw new Error(`Synthetic per-account failure: ${accountId}`)
      }
      return passThrough.call(this, fn)
    })
  }

  const container = { resolve: jest.fn((token: string) => {
    if (token === 'salesDocumentNumberGenerator') return numberGenerator
    return null
  }) }

  capturedByEm.set(em, captured)
  return { em, container, captured, numberGenerator, usageMarkedAs: em.nativeUpdate }
}

function makeAccount(overrides: Partial<BillingAccount>): BillingAccount {
  return {
    id: overrides.id ?? 'acc-1',
    organizationId: overrides.organizationId ?? 'org-1',
    tenantId: overrides.tenantId ?? 'tenant-1',
    customerId: overrides.customerId ?? 'cust-1',
    name: overrides.name ?? 'Acme',
    currencyCode: overrides.currencyCode ?? 'EUR',
    billCycle: overrides.billCycle ?? 'monthly',
    billCycleInterval: overrides.billCycleInterval ?? 1,
    // Unpinned by default: the cycle follows `nextBillDate` (pre-cycle-day behaviour).
    billCycleDay: overrides.billCycleDay ?? null,
    invoiceEmail: overrides.invoiceEmail ?? 'ar@acme.test',
    invoiceLanguage: overrides.invoiceLanguage ?? 'en',
    taxId: overrides.taxId ?? null,
    invoiceAddress: overrides.invoiceAddress ?? {
      line1: 'X',
      city: 'Y',
      postal_code: 'Z',
      country: 'PL',
    },
    nextBillDate: overrides.nextBillDate ?? new Date('2026-06-01T00:00:00Z'),
    lastBillDate: overrides.lastBillDate ?? null,
    isActive: overrides.isActive ?? true,
    createdAt: overrides.createdAt ?? new Date(),
    updatedAt: overrides.updatedAt ?? new Date(),
    deletedAt: overrides.deletedAt ?? null,
  } as BillingAccount
}

function makeRecurringItem(
  billAccountId: string,
  id = 'item-mrc',
  overrides: Partial<BillingItem> = {},
): BillingItem {
  return {
    id,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    billAccountId,
    type: 'recurring',
    // Starts on the account's bill date (Spec A default: billed in advance).
    billStartDate: new Date('2026-06-01T00:00:00Z'),
    chargeTiming: 'in_advance',
    prorate: true,
    billEndDate: null,
    description: 'MRC',
    rateJson: { unit_price: 49.99 },
    uomCode: null,
    subscriptionId: null,
    subscriptionItemId: null,
    sourceRef: null,
    currencyMismatch: false,
    billedToDate: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  } as BillingItem
}

beforeEach(() => {
  __resetInvoiceWriterCacheForTests()
})

const params = (overrides: Partial<RunBillRunParams>): RunBillRunParams => ({
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  asOfDate: new Date('2026-06-01T00:00:00Z'),
  triggeredBy: 'manual',
  mode: 'real',
  ...overrides,
})

describe('runBillRun — orchestration', () => {
  it('happy path: one account, one recurring item → one draft + success outcome', async () => {
    const account = makeAccount({})
    const item = makeRecurringItem(account.id)
    const { em, container, captured } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [item]]]),
    })

    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({}))

    expect(billRun.status).toBe('completed')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].status).toBe('success')
    expect(outcomes[0].draftInvoiceId).toMatch(/^gen-/)
    // Real-mode advances next_bill_date
    expect(account.nextBillDate.toISOString().slice(0, 10)).toBe('2026-07-01')
    // In advance: the June bill date bills June (Spec A).
    expect(item.billedToDate?.toISOString().slice(0, 10)).toBe('2026-06-30')
    // Persisted entities: BillingRun + SalesInvoice + 1 line + BillingAccountUsage advance + BillingRunOutcome
    expect(captured.persisted.length).toBeGreaterThan(0)
  })

  it('zero accounts → completed run with summary={accounts_processed: 0}', async () => {
    const { em, container } = createEnvironment({
      accounts: [],
      itemsByAccount: new Map(),
    })
    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({}))
    expect(billRun.status).toBe('completed')
    expect(billRun.summary).toMatchObject({ accounts_processed: 0 })
    expect(outcomes).toHaveLength(0)
  })

  it('open-draft check: account with existing draft is skipped, no advance', async () => {
    const account = makeAccount({})
    const item = makeRecurringItem(account.id)
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [item]]]),
      openDraftIds: new Map([[account.id, 'existing-draft-1']]),
    })

    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({}))

    expect(outcomes[0].status).toBe('skipped_existing_draft')
    expect(outcomes[0].draftInvoiceId).toBe('existing-draft-1')
    // next_bill_date does NOT advance when we skip
    expect(account.nextBillDate.toISOString().slice(0, 10)).toBe('2026-06-01')
    // Item not marked billed
    expect(item.billedToDate).toBeNull()
    expect(billRun.summary).toMatchObject({ drafts_skipped_existing: 1 })
  })

  it('dry-run mode: persists nothing, advances nothing, computes outcomes', async () => {
    const account = makeAccount({})
    const item = makeRecurringItem(account.id)
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [item]]]),
    })

    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({ mode: 'dry' }))

    expect(billRun.dryRun).toBe(true)
    expect(outcomes[0].status).toBe('success')
    // Dry-run: no draft invoice id stored on the outcome
    expect(outcomes[0].draftInvoiceId).toBeNull()
    // No advancement
    expect(account.nextBillDate.toISOString().slice(0, 10)).toBe('2026-06-01')
    expect(item.billedToDate).toBeNull()
  })

  it('test mode: persists draft with test_run flag, does NOT advance state', async () => {
    const account = makeAccount({})
    const item = makeRecurringItem(account.id)
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [item]]]),
    })

    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({ mode: 'test' }))

    expect(billRun.testMode).toBe(true)
    expect(outcomes[0].status).toBe('success')
    expect(outcomes[0].draftInvoiceId).toMatch(/^gen-/)
    // No state advance
    expect(account.nextBillDate.toISOString().slice(0, 10)).toBe('2026-06-01')
    expect(item.billedToDate).toBeNull()
  })

  it('currency-mismatch item flags the outcome with success_with_warnings', async () => {
    const account = makeAccount({})
    const item = makeRecurringItem(account.id)
    item.currencyMismatch = true
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [item]]]),
    })

    const { outcomes } = await runBillRun(em as never, container as never, params({}))
    expect(outcomes[0].status).toBe('success_with_warnings')
    expect((rowsOf(em)[0].warnings as { currency_mismatch_items?: string[] } | null)
      ?.currency_mismatch_items).toEqual([item.id])
  })

  it('account with no eligible items still advances next_bill_date in real mode', async () => {
    const account = makeAccount({})
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, []]]),
    })

    const { outcomes } = await runBillRun(em as never, container as never, params({}))
    expect(outcomes[0].status).toBe('success')
    expect(account.nextBillDate.toISOString().slice(0, 10)).toBe('2026-07-01')
  })

  // ─── Phase 3 — usage flow ────────────────────────────────────

  function makeUsageItem(
    billAccountId: string,
    uomCode: string,
    rate: Record<string, unknown>,
  ): BillingItem {
    return {
      id: `usage-item-${uomCode}`,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      billAccountId,
      type: 'usage',
      billStartDate: new Date('2026-01-01T00:00:00Z'),
      billEndDate: null,
      description: `Usage — ${uomCode}`,
      rateJson: rate,
      uomCode,
      subscriptionId: null,
      subscriptionItemId: null,
      sourceRef: null,
      currencyMismatch: false,
      billedToDate: null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    } as BillingItem
  }

  function makeUsageRecord(
    id: string,
    billAccountId: string,
    uomCode: string,
    quantity: number,
  ): BillingAccountUsage {
    return {
      id,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      billAccountId,
      uomCode,
      quantity: quantity.toFixed(4),
      periodStart: new Date('2026-05-01T00:00:00Z'),
      periodEnd: new Date('2026-05-31T23:59:59Z'),
      lineDescription: null,
      sourceRef: null,
      ratedInBillRunId: null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    } as BillingAccountUsage
  }

  it('aggregates usage records: graduated 25k → 15 EUR + marks rated_in_bill_run_id', async () => {
    const account = makeAccount({})
    const usageItem = makeUsageItem(account.id, 'api_request', {
      model: 'graduated',
      tiers: [
        { up_to: 10000, unit_price: 0 },
        { up_to: null, unit_price: 0.001 },
      ],
    })
    const u1 = makeUsageRecord('u1', account.id, 'api_request', 10000)
    const u2 = makeUsageRecord('u2', account.id, 'api_request', 15000)
    const { em, container, captured } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [usageItem]]]),
      usageByAccount: new Map([[account.id, [u1, u2]]]),
    })

    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({}))

    expect(outcomes[0].status).toBe('success')
    // Persisted SalesInvoiceLine for the usage item with the right total
    const usageLine = captured.persisted.find((p) => {
      return (p as { billingType?: string }).billingType === 'usage'
    })
    expect(usageLine).toBeDefined()
    expect((usageLine as { netAmount?: string }).netAmount).toBe('15.0000')

    // Real-mode marks records as rated
    expect(u1.ratedInBillRunId).toBe(billRun.id)
    expect(u2.ratedInBillRunId).toBe(billRun.id)
    expect(billRun.summary).toMatchObject({ usage_records_rated: 2 })
  })

  it('unmatched usage uom → success_with_warnings, records left un-rated', async () => {
    const account = makeAccount({})
    const orphan = makeUsageRecord('u-orphan', account.id, 'mystery_meter', 999)
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, []]]),
      usageByAccount: new Map([[account.id, [orphan]]]),
    })

    const { outcomes } = await runBillRun(em as never, container as never, params({}))

    expect(outcomes[0].status).toBe('success_with_warnings')
    expect((rowsOf(em)[0].warnings as { unmatched_usage_uoms?: string[] } | null)
      ?.unmatched_usage_uoms).toEqual(['mystery_meter'])
    // Critically: orphan is NOT marked rated
    expect(orphan.ratedInBillRunId).toBeNull()
  })

  it('simple flat-rate usage emits unit_price on the invoice line', async () => {
    const account = makeAccount({})
    const usageItem = makeUsageItem(account.id, 'api_request', { unit_price: 0.001 })
    const u1 = makeUsageRecord('u1', account.id, 'api_request', 12000)
    const { em, container, captured } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [usageItem]]]),
      usageByAccount: new Map([[account.id, [u1]]]),
    })

    await runBillRun(em as never, container as never, params({}))

    const usageLine = captured.persisted.find((p) => {
      return (p as { billingType?: string }).billingType === 'usage'
    }) as { unitPriceNet?: string; netAmount?: string; quantity?: string } | undefined
    expect(usageLine?.unitPriceNet).toBe('0.0010')
    expect(usageLine?.quantity).toBe('12000.0000')
    expect(usageLine?.netAmount).toBe('12.0000')
  })

  it('test mode: rates usage on draft but does NOT mark records as rated', async () => {
    const account = makeAccount({})
    const usageItem = makeUsageItem(account.id, 'api_request', { unit_price: 0.001 })
    const u1 = makeUsageRecord('u1', account.id, 'api_request', 1000)
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [usageItem]]]),
      usageByAccount: new Map([[account.id, [u1]]]),
    })

    await runBillRun(em as never, container as never, params({ mode: 'test' }))

    expect(u1.ratedInBillRunId).toBeNull()
  })

  it('mixed recurring + usage: invoice has BOTH lines, total = sum', async () => {
    const account = makeAccount({})
    const mrc = makeRecurringItem(account.id, 'mrc')
    const usageItem = makeUsageItem(account.id, 'api_request', { unit_price: 0.001 })
    const u1 = makeUsageRecord('u1', account.id, 'api_request', 12000)
    const { em, container, captured } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [mrc, usageItem]]]),
      usageByAccount: new Map([[account.id, [u1]]]),
    })

    await runBillRun(em as never, container as never, params({}))

    const lines = captured.persisted.filter((p) => {
      const type = (p as { billingType?: string }).billingType
      return type === 'recurring' || type === 'usage'
    })
    expect(lines).toHaveLength(2)
    // Invoice header totalNet should be 49.99 (MRC) + 12.00 (usage) = 61.99
    const invoice = captured.persisted.find(
      (p) => (p as { documentType?: string }).documentType === 'invoice',
    ) as { subtotalNet?: string } | undefined
    expect(invoice?.subtotalNet).toBe('61.9900')
  })

  it('summary aggregates drafts_created / accounts_failed / accounts_with_warnings', async () => {
    const a1 = makeAccount({ id: 'a1' })
    const a2 = makeAccount({ id: 'a2' })
    const i1 = makeRecurringItem('a1')
    const i2 = makeRecurringItem('a2')
    i2.currencyMismatch = true
    const { em, container } = createEnvironment({
      accounts: [a1, a2],
      itemsByAccount: new Map([
        ['a1', [i1]],
        ['a2', [i2]],
      ]),
    })

    const { billRun } = await runBillRun(em as never, container as never, params({}))
    expect(billRun.summary).toMatchObject({
      accounts_processed: 2,
      drafts_created: 2,
      accounts_with_warnings: 1,
      accounts_failed: 0,
    })
  })

  it('skips the usage aggregate for an account the chunk preload found without unrated usage (perf Phase 10)', async () => {
    const withUsage = makeAccount({ id: 'a-usage' })
    const allRated = makeAccount({ id: 'a-rated' })
    const unrated = makeUsageRecord('u1', withUsage.id, 'api_request', 1000)
    const rated = Object.assign(makeUsageRecord('u2', allRated.id, 'api_request', 5000), { ratedInBillRunId: 'old-run' })
    const { em, container } = createEnvironment({
      accounts: [withUsage, allRated],
      itemsByAccount: new Map([
        [withUsage.id, [makeUsageItem(withUsage.id, 'api_request', { unit_price: 0.001 })]],
        [allRated.id, [makeUsageItem(allRated.id, 'api_request', { unit_price: 0.001 })]],
      ]),
      usageByAccount: new Map([
        [withUsage.id, [unrated]],
        [allRated.id, [rated]],
      ]),
    })

    const { billRun, outcomes } = await runBillRun(em as never, container as never, params({}))

    const aggregateAccounts = ((em as { execute: jest.Mock }).execute.mock.calls as Array<[string, unknown[]?]>)
      .filter(([sql]) => sql.includes('GROUP BY uom_code'))
      .map(([, sqlParams]) => sqlParams?.[2])
    expect(aggregateAccounts).toEqual([withUsage.id])
    expect(outcomes.map((o) => o.status)).not.toContain('failed')
    expect(unrated.ratedInBillRunId).toBe(billRun.id)
    expect(rated.ratedInBillRunId).toBe('old-run')
    expect(billRun.summary).toMatchObject({ usage_records_rated: 1 })
  })
})

// ─── Spec A — cycle semantics ────────────────────────────────────

describe('runBillRun — Spec A cycles', () => {
  const day = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null)
  type Cycle = { bill_date: string; status: string; period_start: string | null; period_end: string | null; invoice_id: string | null }
  const cyclesOf = (outcome: { cycles?: unknown }) => (outcome.cycles ?? []) as Cycle[]
  const invoicesOf = (persisted: unknown[]) =>
    persisted.filter((p) => (p as { documentType?: string }).documentType === 'invoice') as Array<{
      number: string
      billDate: Date
      testRun: boolean
      metadata: Record<string, unknown>
    }>

  function operatorScenario() {
    const account = makeAccount({ nextBillDate: new Date('2026-11-14T00:00:00Z') })
    const item = makeRecurringItem(account.id, 'internet', {
      billStartDate: new Date('2026-11-14T00:00:00Z'),
      rateJson: { unit_price: 100 },
    })
    return { account, item }
  }
  const asOf = new Date('2027-02-01T00:00:00Z')

  it("real: the operator's test bills 3 cycles and advances the account", async () => {
    const { account, item } = operatorScenario()
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })

    const { billRun, outcomes } = await runBillRun(env.em as never, env.container as never, params({ asOfDate: asOf }))

    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => [c.bill_date, c.period_start, c.period_end, c.status])).toEqual([
      ['2026-11-14', '2026-11-14', '2026-12-13', 'invoiced'],
      ['2026-12-14', '2026-12-14', '2027-01-13', 'invoiced'],
      ['2027-01-14', '2027-01-14', '2027-02-13', 'invoiced'],
    ])
    expect(invoicesOf(env.captured.persisted).map((i) => day(i.billDate))).toEqual([
      '2026-11-14',
      '2026-12-14',
      '2027-01-14',
    ])
    expect(day(account.nextBillDate)).toBe('2027-02-14')
    expect(day(item.billedToDate)).toBe('2027-02-13')
    expect(billRun.summary).toMatchObject({ drafts_created: 3, cycles_processed: 3 })
  })

  it('bill cycle day 31 re-pins every advance (31 Jan → 28 Feb → 31 Mar)', async () => {
    const account = makeAccount({ nextBillDate: new Date('2027-01-31T00:00:00Z'), billCycleDay: '31' })
    const item = makeRecurringItem(account.id, 'internet', {
      billStartDate: new Date('2027-01-31T00:00:00Z'),
      rateJson: { unit_price: 100 },
    })
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })
    const { outcomes } = await runBillRun(
      env.em as never,
      env.container as never,
      params({ asOfDate: new Date('2027-03-31T00:00:00Z') }),
    )
    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => c.bill_date)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31'])
    expect(day(account.nextBillDate)).toBe('2027-04-30')
    expect(day(item.billedToDate)).toBe('2027-04-29')
  })

  it('a moved bill cycle day bills one short alignment period, then the new day', async () => {
    // Was billed on the 15th through 14 Nov (items paid ahead to 14 Dec); day changed to 1.
    const account = makeAccount({
      nextBillDate: new Date('2026-12-01T00:00:00Z'),
      lastBillDate: new Date('2026-11-14T00:00:00Z'),
      billCycleDay: '1',
    })
    const item = makeRecurringItem(account.id, 'internet', {
      billStartDate: new Date('2026-10-15T00:00:00Z'),
      billedToDate: new Date('2026-12-14T00:00:00Z'),
      rateJson: { unit_price: 100 },
    })
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })
    const { outcomes } = await runBillRun(
      env.em as never,
      env.container as never,
      params({ asOfDate: new Date('2027-01-01T00:00:00Z') }),
    )
    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => c.bill_date)).toEqual(['2026-12-01', '2027-01-01'])
    expect(day(account.lastBillDate)).toBe('2026-12-31')
    expect(day(account.nextBillDate)).toBe('2027-02-01')
    expect(day(item.billedToDate)).toBe('2027-01-31')
    expect(invoicesOf(env.captured.persisted)).toHaveLength(2)
  })

  it('a scheduled run catches up exactly like a manual one', async () => {
    const { account, item } = operatorScenario()
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })
    const { outcomes } = await runBillRun(
      env.em as never,
      env.container as never,
      params({ asOfDate: asOf, triggeredBy: 'schedule' }),
    )
    expect(cyclesOf(rowsOf(env.em)[0])).toHaveLength(3)
  })

  it('test: writes a TEST draft per cycle and leaves the account untouched', async () => {
    const { account, item } = operatorScenario()
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })

    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ asOfDate: asOf, mode: 'test' }))

    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => c.status)).toEqual(['invoiced', 'invoiced', 'invoiced'])
    const invoices = invoicesOf(env.captured.persisted)
    expect(invoices).toHaveLength(3)
    expect(invoices.every((i) => i.number.startsWith('TEST-') && i.testRun === true)).toBe(true)
    expect(day(account.nextBillDate)).toBe('2026-11-14')
    expect(item.billedToDate).toBeNull()
    expect(env.numberGenerator.generate).not.toHaveBeenCalled()
  })

  it('dry: previews every cycle and persists no invoice', async () => {
    const { account, item } = operatorScenario()
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })

    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ asOfDate: asOf, mode: 'dry' }))

    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => [c.status, c.invoice_id])).toEqual([
      ['previewed', null],
      ['previewed', null],
      ['previewed', null],
    ])
    expect(invoicesOf(env.captured.persisted)).toHaveLength(0)
    expect(day(account.nextBillDate)).toBe('2026-11-14')
    expect(item.billedToDate).toBeNull()
  })

  it('test re-run: existing test drafts are skipped per cycle, simulation continues', async () => {
    const { account, item } = operatorScenario()
    const env = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [item]]]),
      openDraftIds: new Map([[account.id, 'test-draft']]),
    })
    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ asOfDate: asOf, mode: 'test' }))
    expect(outcomes[0].status).toBe('success')
    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => c.status)).toEqual(['skipped_existing', 'skipped_existing', 'skipped_existing'])
    expect(invoicesOf(env.captured.persisted)).toHaveLength(0)
  })

  it('test mode never bills the same usage twice across simulated cycles', async () => {
    const account = makeAccount({ nextBillDate: new Date('2026-06-01T00:00:00Z') })
    const usageItem = {
      ...makeRecurringItem(account.id, 'usage-api'),
      type: 'usage',
      uomCode: 'api_request',
      rateJson: { unit_price: 0.01 },
    } as BillingItem
    const record = {
      id: 'u1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      billAccountId: account.id,
      uomCode: 'api_request',
      quantity: '100.0000',
      periodStart: new Date('2026-05-01T00:00:00Z'),
      periodEnd: new Date('2026-05-31T00:00:00Z'),
      ratedInBillRunId: null,
      deletedAt: null,
    } as BillingAccountUsage
    const env = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [usageItem]]]),
      usageByAccount: new Map([[account.id, [record]]]),
    })

    const { outcomes } = await runBillRun(
      env.em as never,
      env.container as never,
      params({ asOfDate: new Date('2026-08-01T00:00:00Z'), mode: 'test' }),
    )

    expect(cyclesOf(rowsOf(env.em)[0]).map((c) => c.status)).toEqual(['invoiced', 'empty', 'empty'])
    expect(record.ratedInBillRunId).toBeNull()
  })

  it('in advance and in arrears items share one invoice with their own service periods', async () => {
    const account = makeAccount({})
    const advance = makeRecurringItem(account.id, 'adv')
    const arrears = makeRecurringItem(account.id, 'arr', {
      chargeTiming: 'in_arrears',
      billStartDate: new Date('2026-05-01T00:00:00Z'),
    })
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [advance, arrears]]]) })

    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({}))

    const lines = env.captured.persisted.filter((p) => (p as { billingType?: string }).billingType === 'recurring') as Array<{ billingItemId: string; servicePeriodStart: Date; servicePeriodEnd: Date }>
    expect(lines.map((l) => [l.billingItemId, day(l.servicePeriodStart), day(l.servicePeriodEnd)])).toEqual([
      ['adv', '2026-06-01', '2026-06-30'],
      ['arr', '2026-05-01', '2026-05-31'],
    ])
    expect(cyclesOf(rowsOf(env.em)[0])[0]).toMatchObject({ period_start: '2026-05-01', period_end: '2026-06-30' })
  })

  it('an item ended after advance billing gets a credit line (negative total warning)', async () => {
    const account = makeAccount({ nextBillDate: new Date('2026-07-01T00:00:00Z') })
    const item = makeRecurringItem(account.id, 'cancelled', {
      billedToDate: new Date('2026-06-30T00:00:00Z'),
      billEndDate: new Date('2026-06-15T00:00:00Z'),
      rateJson: { unit_price: 30 },
    })
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, [item]]]) })

    const { outcomes } = await runBillRun(
      env.em as never,
      env.container as never,
      params({ asOfDate: new Date('2026-07-01T00:00:00Z') }),
    )

    const line = env.captured.persisted.find((p) => (p as { metadata?: { credit_for?: string } | null }).metadata?.credit_for) as { netAmount: string; description: string }
    expect(line.netAmount).toBe('-15.0000')
    expect(line.description).toBe('MRC · 2026-06-16 – 2026-06-30')
    expect(day(item.billedToDate)).toBe('2026-06-15')
    expect(outcomes[0].status).toBe('success_with_warnings')
    expect((rowsOf(env.em)[0].warnings as { negative_total_bill_dates?: string[] }).negative_total_bill_dates).toEqual(['2026-07-01'])
  })

  it('stops at the hard cap and warns', async () => {
    const account = makeAccount({ nextBillDate: new Date('2020-01-01T00:00:00Z') })
    const env = createEnvironment({ accounts: [account], itemsByAccount: new Map([[account.id, []]]) })
    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    expect(cyclesOf(rowsOf(env.em)[0])).toHaveLength(60)
    expect((rowsOf(env.em)[0].warnings as { catch_up_cap_reached?: boolean }).catch_up_cap_reached).toBe(true)
    expect(outcomes[0].status).toBe('success_with_warnings')
  })
})

describe('runBillRun - scheduled and manual runs share one tenant lock (xd-249)', () => {
  const lockCalls = (em: unknown) =>
    ((em as { execute: jest.Mock }).execute.mock.calls as Array<[string, unknown[]?]>).filter(([sql]) =>
      sql.includes('pg_try_advisory_xact_lock'),
    )

  it('takes the same advisory lock key for a manual and a scheduled run', async () => {
    const manual = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    await runBillRun(manual.em as never, manual.container as never, params({ triggeredBy: 'manual' }))
    const scheduled = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    const { billRun } = await runBillRun(
      scheduled.em as never,
      scheduled.container as never,
      params({ triggeredBy: 'schedule' }),
    )
    expect(billRun.triggeredBy).toBe('schedule')
    const expectedKey = buildLockKey('tenant-1', BILL_RUN_LOCK_NAME)
    expect(lockCalls(manual.em)).toEqual([[expect.any(String), [expectedKey]]])
    expect(lockCalls(scheduled.em)).toEqual([[expect.any(String), [expectedKey]]])
  })

  it('a scheduled run is refused while another run holds the lock, writing nothing', async () => {
    const { em, container, captured } = createEnvironment({
      accounts: [],
      itemsByAccount: new Map(),
      lockAcquired: false,
    })
    await expect(
      runBillRun(em as never, container as never, params({ triggeredBy: 'schedule' })),
    ).rejects.toBeInstanceOf(TenantLockBusyError)
    expect(captured.persisted).toHaveLength(0)
  })
})

describe('runBillRun - precheck under the lock (xd-249 scheduled-run idempotency)', () => {
  it('runs the precheck after the advisory lock is taken, inside the run transaction', async () => {
    const { em, container } = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    const order: string[] = []
    ;(em as { execute: jest.Mock }).execute.mockImplementationOnce(async () => {
      order.push('lock')
      return [{ acquired: true }]
    })
    const precheck = jest.fn(async () => {
      order.push('precheck')
    })
    await runBillRun(em as never, container as never, params({ triggeredBy: 'schedule', precheck }))
    expect(order).toEqual(['lock', 'precheck'])
    expect(precheck).toHaveBeenCalledWith(em)
  })

  it('a precheck skip aborts before anything is written', async () => {
    const { em, container, captured } = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    await expect(
      runBillRun(em as never, container as never, params({
        triggeredBy: 'schedule',
        precheck: async () => {
          throw new BillRunSkippedError('already_ran', 'run-0')
        },
      })),
    ).rejects.toMatchObject({ reason: 'already_ran', existingRunId: 'run-0' })
    expect(captured.persisted).toHaveLength(0)
    expect(captured.flushes).toBe(0)
  })

  it('the precheck never runs while another run holds the lock', async () => {
    const { em, container } = createEnvironment({ accounts: [], itemsByAccount: new Map(), lockAcquired: false })
    const precheck = jest.fn(async () => undefined)
    await expect(
      runBillRun(em as never, container as never, params({ triggeredBy: 'schedule', precheck })),
    ).rejects.toBeInstanceOf(TenantLockBusyError)
    expect(precheck).not.toHaveBeenCalled()
  })
})

describe('runBillRun - billing.run.completed (emitted after commit, real runs only)', () => {
  const emitMock = emitBillingEvent as jest.MockedFunction<typeof emitBillingEvent>
  const completedCalls = () => emitMock.mock.calls.filter(([id]) => id === 'billing.run.completed')

  beforeEach(() => emitMock.mockClear())

  /** Wraps em.transactional to record the transaction depth at each emit. */
  function trackDepth(em: unknown): { depthAtEmit: number[] } {
    const shape = em as { transactional: jest.Mock }
    const inner = shape.transactional.getMockImplementation()!
    let depth = 0
    const seen = { depthAtEmit: [] as number[] }
    shape.transactional.mockImplementation(async function (this: unknown, fn: (tem: unknown) => Promise<unknown>) {
      depth += 1
      try {
        return await inner.call(this, fn)
      } finally {
        depth -= 1
      }
    })
    emitMock.mockImplementation(async (id) => {
      if (id === 'billing.run.completed') seen.depthAtEmit.push(depth)
    })
    return seen
  }

  it('fires once for a real run, outside the run transaction, with the run payload', async () => {
    const account = makeAccount({})
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [makeRecurringItem(account.id)]]]),
    })
    const seen = trackDepth(em)

    const { billRun } = await runBillRun(em as never, container as never, params({ triggeredBy: 'schedule' }))

    expect(completedCalls()).toHaveLength(1)
    expect(seen.depthAtEmit).toEqual([0])
    const [, payload, options] = completedCalls()[0]
    expect(options).toEqual({ persistent: true })
    expect(payload).toEqual({
      billRunId: billRun.id,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: 'completed',
      mode: 'real',
      triggeredBy: 'schedule',
      asOfDate: '2026-06-01',
      parentRunId: null,
      summary: expect.objectContaining({ accounts_processed: 1, drafts_created: 1, accounts_failed: 0 }),
    })
  })

  it('reports partial_failure when an account failed', async () => {
    const a1 = makeAccount({ id: 'a1' })
    const a2 = makeAccount({ id: 'a2' })
    const { em, container } = createEnvironment({
      accounts: [a1, a2],
      itemsByAccount: new Map([
        ['a1', [makeRecurringItem('a1')]],
        ['a2', [makeRecurringItem('a2')]],
      ]),
      accountFails: new Set(['a2']),
    })
    await runBillRun(em as never, container as never, params({}))
    expect(completedCalls()[0][1]).toMatchObject({ status: 'partial_failure', summary: expect.objectContaining({ accounts_failed: 1 }) })
  })

  it.each(['test', 'dry'] as const)('a %s run does not emit it', async (mode) => {
    const account = makeAccount({})
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [makeRecurringItem(account.id)]]]),
    })
    await runBillRun(em as never, container as never, params({ mode }))
    expect(completedCalls()).toHaveLength(0)
  })

  it('a busy lock or a precheck skip emits nothing', async () => {
    const busy = createEnvironment({ accounts: [], itemsByAccount: new Map(), lockAcquired: false })
    await expect(runBillRun(busy.em as never, busy.container as never, params({}))).rejects.toBeInstanceOf(TenantLockBusyError)
    const skipped = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    await expect(
      runBillRun(skipped.em as never, skipped.container as never, params({
        precheck: async () => {
          throw new BillRunSkippedError('already_ran')
        },
      })),
    ).rejects.toBeInstanceOf(BillRunSkippedError)
    expect(completedCalls()).toHaveLength(0)
  })

  it('a failing emit is logged and never fails the committed run', async () => {
    const error = jest.spyOn(createLogger('billing'), 'error').mockImplementation(() => undefined)
    emitMock.mockImplementation(async (id) => {
      if (id === 'billing.run.completed') throw new Error('bus down')
    })
    const { em, container } = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    await expect(runBillRun(em as never, container as never, params({}))).resolves.toMatchObject({ billRun: { status: 'completed' } })
    expect(error).toHaveBeenCalledWith('Could not emit billing.run.completed', expect.objectContaining({ billRunId: expect.any(String) }))
    error.mockRestore()
    emitMock.mockImplementation(async () => undefined)
  })
})

describe('runBillRun - cached billing lists are cleared after commit', () => {
  const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>

  beforeEach(() => clear.mockClear())

  it('clears every list the run writes to (items, accounts, runs, outcomes, ledger, usage, statements) after each chunk commit and at the end', async () => {
    const account = makeAccount({})
    const { em, container } = createEnvironment({
      accounts: [account],
      itemsByAccount: new Map([[account.id, [makeRecurringItem(account.id)]]]),
    })
    const shape = em as unknown as { transactional: jest.Mock }
    const inner = shape.transactional.getMockImplementation()!
    let depth = 0
    const depthAtClear: number[] = []
    shape.transactional.mockImplementation(async function (this: unknown, fn: (tem: unknown) => Promise<unknown>) {
      depth += 1
      try {
        return await inner.call(this, fn)
      } finally {
        depth -= 1
      }
    })
    clear.mockImplementation(async () => {
      depthAtClear.push(depth)
    })

    await runBillRun(em as never, container as never, params({ triggeredBy: 'schedule' }))

    // One chunk + the final status write; depth 1 = only the lock transaction is open.
    expect(clear).toHaveBeenCalledTimes(2)
    expect(depthAtClear).toEqual([1, 1])
    expect(clear).toHaveBeenCalledWith(
      container,
      ['billing.item', 'billing.account', 'billing.run', 'billing.run.outcome', 'billing.account.transaction', 'billing.usage', 'billing.statement'],
      [{ tenantId: 'tenant-1', organizationId: 'org-1' }],
      'bill_run',
    )
    clear.mockImplementation(async () => undefined)
  })

  it('a busy lock clears nothing', async () => {
    const busy = createEnvironment({ accounts: [], itemsByAccount: new Map(), lockAcquired: false })
    await expect(runBillRun(busy.em as never, busy.container as never, params({}))).rejects.toBeInstanceOf(TenantLockBusyError)
    expect(clear).not.toHaveBeenCalled()
  })
})


describe('runBillRun - chunked commits (2026-12-08 billing performance spec)', () => {
  // These pin the one-chunk-after-another order; parallel chunks (Phase 12) have their own tests.
  beforeEach(() => {
    process.env.BILLING_RUN_CONCURRENCY = '1'
  })
  afterEach(() => {
    delete process.env.BILLING_RUN_CONCURRENCY
  })

  const emitMock = emitBillingEvent as jest.MockedFunction<typeof emitBillingEvent>
  const accounts = (n: number) => Array.from({ length: n }, (_, i) => makeAccount({ id: `acc-${String(i).padStart(4, '0')}` }))
  const runUpdates = (em: unknown) =>
    ((em as { nativeUpdate: jest.Mock }).nativeUpdate.mock.calls as Array<[unknown, unknown, Record<string, unknown>]>)
      .filter(([entity]) => entity === BillingRun)
      .map(([, , data]) => data)

  beforeEach(() => emitMock.mockClear())

  it('commits one transaction per 500 accounts and records progress after each', async () => {
    const list = accounts(BILL_RUN_CHUNK_SIZE + 1)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const shape = env.em as { transactional: jest.Mock }
    const inner = shape.transactional.getMockImplementation()!
    let depth = 0
    const chunkTransactions: number[] = []
    shape.transactional.mockImplementation(async function (this: unknown, fn: (tem: unknown) => Promise<unknown>) {
      depth += 1
      if (depth === 2) chunkTransactions.push(depth)
      try {
        return await inner.call(this, fn)
      } finally {
        depth -= 1
      }
    })

    const { billRun, outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    expect(chunkTransactions).toHaveLength(2)
    expect(outcomes).toHaveLength(BILL_RUN_CHUNK_SIZE + 1)
    const progress = runUpdates(env.em).map((d) => (d.summary as { progress?: unknown }).progress)
    expect(progress).toEqual([
      { done: BILL_RUN_CHUNK_SIZE, total: BILL_RUN_CHUNK_SIZE + 1 },
      { done: BILL_RUN_CHUNK_SIZE + 1, total: BILL_RUN_CHUNK_SIZE + 1 },
      { done: BILL_RUN_CHUNK_SIZE + 1, total: BILL_RUN_CHUNK_SIZE + 1 },
    ])
    expect(billRun.status).toBe('completed')
    expect(billRun.summary).toMatchObject({ accounts_processed: BILL_RUN_CHUNK_SIZE + 1, progress: { done: BILL_RUN_CHUNK_SIZE + 1 } })
  })

  it('writes the run row as running before any account, with the total to do', async () => {
    const env = createEnvironment({ accounts: accounts(2), itemsByAccount: new Map() })
    await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    const created = ((env.em as { create: jest.Mock }).create.mock.calls as Array<[unknown, Record<string, unknown>]>)
      .find(([ctor]) => ctor === BillingRun)![1]
    expect(created).toMatchObject({ status: 'running', summary: { progress: { done: 0, total: 2 } } })
  })

  it('forks the work EntityManager before the lock transaction opens', async () => {
    const env = createEnvironment({ accounts: [], itemsByAccount: new Map() })
    const shape = env.em as { fork: jest.Mock; transactional: jest.Mock }
    await runBillRun(env.em as never, env.container as never, params({}))
    expect(shape.fork.mock.invocationCallOrder[0]).toBeLessThan(shape.transactional.mock.invocationCallOrder[0])
  })

  it('touches the lock connection once per chunk', async () => {
    const env = createEnvironment({ accounts: accounts(BILL_RUN_CHUNK_SIZE * 2), itemsByAccount: new Map() })
    await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    const pings = ((env.em as { execute: jest.Mock }).execute.mock.calls as Array<[string]>).filter(([sql]) => sql === 'SELECT 1')
    expect(pings).toHaveLength(2)
  })

  it('an error outside an account savepoint leaves the run failed with the error and rethrows', async () => {
    const list = accounts(2)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const shape = env.em as { flush: jest.Mock; nativeUpdate: jest.Mock }
    // The chunk's outcome write fails (outside every account savepoint).
    shape.flush.mockImplementation(async () => {
      const last = env.captured.persisted.at(-1) as { cycles?: unknown } | undefined
      if (last && 'cycles' in last) throw new Error('db gone')
    })

    await expect(runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))).rejects.toThrow('db gone')

    const last = runUpdates(env.em).at(-1)!
    expect(last.status).toBe('failed')
    // Nothing committed: the first account's work rolled back with the chunk.
    expect(last.summary).toMatchObject({ error: 'db gone', progress: { done: 0, total: 2 } })
    expect(emitMock.mock.calls.filter(([id]) => id === 'billing.run.completed')).toHaveLength(0)
  })

  it('rethrows the run error, not the error of storing the failed status', async () => {
    const env = createEnvironment({ accounts: accounts(2), itemsByAccount: new Map() })
    const shape = env.em as { flush: jest.Mock; nativeUpdate: jest.Mock }
    shape.flush.mockImplementation(async () => {
      const last = env.captured.persisted.at(-1) as { cycles?: unknown } | undefined
      if (last && 'cycles' in last) throw new Error('db gone')
    })
    const original = shape.nativeUpdate.getMockImplementation()
    shape.nativeUpdate.mockImplementation(async (...args: unknown[]) => {
      const data = args[2] as { status?: string } | undefined
      if (data?.status === 'failed') throw new Error('status write failed too')
      return original ? original(...args) : 1
    })

    await expect(runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))).rejects.toThrow('db gone')
  })

  it('a failed account does not stop the chunk and makes the run partial_failure', async () => {
    const list = accounts(3)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map(), accountFails: new Set([list[1].id]) })
    const { billRun, outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    expect(outcomes.map((o) => o.status)).toEqual(['success', 'failed', 'success'])
    expect(billRun.status).toBe('partial_failure')
    expect(billRun.summary).toMatchObject({ accounts_failed: 1 })
  })

  it('writes the outcome rows of a chunk in one persist after its last account, the failed account included (Phase 10)', async () => {
    const list = accounts(3)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map(), accountFails: new Set([list[1].id]) })
    const shape = env.em as { persist: jest.Mock; create: jest.Mock; clear: jest.Mock; merge: jest.Mock }

    const { billRun, outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    const outcomePersists = (shape.persist.mock.calls as Array<[unknown]>).filter(
      ([arg]) => Array.isArray(arg) && arg.some((row) => typeof row === 'object' && row !== null && 'cycles' in row),
    )
    expect(outcomePersists).toHaveLength(1)
    const rows = outcomePersists[0][0] as Array<Record<string, unknown>>
    expect(rows.map((row) => row.billAccountId)).toEqual(list.map((a) => a.id))
    expect(rows.every((row) => row.billRunId === billRun.id && row.tenantId === 'tenant-1' && row.organizationId === 'org-1')).toBe(true)
    // The failed account's row: the error, nothing else.
    expect(rows[1]).toMatchObject({
      status: 'failed',
      errorMessage: `Synthetic per-account failure: ${list[1].id}`,
      warnings: null,
      draftInvoiceId: null,
      statementId: null,
      cycles: null,
      isActive: true,
    })
    expect(rows[0]).toMatchObject({ status: 'success', errorMessage: null })
    // The refs carry the ids of the rows written, in account order.
    expect(outcomes.map((o) => o.id)).toEqual(rows.map((row) => row.id))
    expect(outcomes.map((o) => o.billAccountId)).toEqual(list.map((a) => a.id))
    expect(outcomes[1]).toMatchObject({ status: 'failed', draftInvoiceId: null, statementId: null })
    // Built on a cleared unit of work: after the last account, before the first outcome row.
    const lastAttach = Math.max(
      ...shape.merge.mock.calls
        .map((call, i) => [call[0], shape.merge.mock.invocationCallOrder[i]] as const)
        .filter(([entity]) => list.includes(entity as BillingAccount))
        .map(([, order]) => order),
    )
    const firstOutcomeCreate = Math.min(
      ...shape.create.mock.calls
        .map((call, i) => [call[0], shape.create.mock.invocationCallOrder[i]] as const)
        .filter(([ctor]) => ctor === BillingRunOutcome)
        .map(([, order]) => order),
    )
    expect(shape.create.mock.calls.filter(([ctor]) => ctor === BillingRunOutcome)).toHaveLength(3)
    expect(shape.clear.mock.invocationCallOrder.some((order) => order > lastAttach && order < firstOutcomeCreate)).toBe(true)
  })

  it('writes one outcome batch per chunk across chunk boundaries', async () => {
    const list = accounts(BILL_RUN_CHUNK_SIZE + 2)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const shape = env.em as { persist: jest.Mock; create: jest.Mock; flush: jest.Mock }
    // As in production (`defaultRaw: gen_random_uuid()`): an outcome row gets its id at the flush, not at create.
    const create = shape.create.getMockImplementation()!
    shape.create.mockImplementation((ctor: unknown, data: Record<string, unknown>) =>
      ctor === BillingRunOutcome ? { ...data } : create(ctor, data),
    )
    let dbIds = 0
    shape.flush.mockImplementation(async () => {
      for (const row of env.captured.persisted as Array<{ id?: string; cycles?: unknown }>) {
        if ('cycles' in row && !row.id) row.id = `db-${++dbIds}`
      }
    })

    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    expect(new Set(outcomes.map((o) => o.id)).size).toBe(list.length)
    expect(outcomes.every((o) => /^db-\d+$/.test(o.id))).toBe(true)
    const batches = (shape.persist.mock.calls as Array<[unknown]>)
      .filter(([arg]) => Array.isArray(arg))
      .map(([arg]) => arg as Array<{ id: string; billAccountId: string }>)
    expect(batches.map((rows) => rows.length)).toEqual([BILL_RUN_CHUNK_SIZE, 2])
    expect(outcomes.map((o) => o.billAccountId)).toEqual(list.map((a) => a.id))
    // The refs take the ids the rows got at the flush (the DB default in production).
    expect(outcomes.map((o) => o.id)).toEqual(batches.flat().map((row) => row.id))
  })
})

describe('runBillRun - chunk preload (2026-12-08 billing performance spec, Phase 5)', () => {
  const accounts = (n: number) => Array.from({ length: n }, (_, i) => makeAccount({ id: `acc-${String(i).padStart(4, '0')}` }))
  const findsOf = (env: { captured: Captured }, entity: unknown) =>
    env.captured.findCalls.filter((call) => call.entity === entity).map((call) => call.where as Record<string, unknown>)

  it('reads accounts, items and existing invoices once per chunk, not once per account', async () => {
    const list = accounts(BILL_RUN_CHUNK_SIZE + 2)
    const items = new Map(list.map((a) => [a.id, [makeRecurringItem(a.id, `item-${a.id}`)]]))
    const env = createEnvironment({ accounts: list, itemsByAccount: items })
    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({}))

    expect(outcomes).toHaveLength(list.length)
    expect(outcomes.every((o) => o.status === 'success')).toBe(true)
    // The id selection, then one preload per chunk.
    expect(findsOf(env, BillingAccount)).toHaveLength(3)
    expect(findsOf(env, BillingItem)).toHaveLength(2)
    expect(findsOf(env, BillingInvoice)).toHaveLength(2)
    expect((findsOf(env, BillingItem)[0].billAccountId as { $in: string[] }).$in).toHaveLength(BILL_RUN_CHUNK_SIZE)
    expect((env.em as { findOne: jest.Mock }).findOne).not.toHaveBeenCalledWith(BillingAccount, expect.anything())
  })

  it('an account deleted after the id selection is recorded as failed, the others are billed', async () => {
    const list = accounts(2)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const find = (env.em as { find: jest.Mock }).find
    const passThrough = find.getMockImplementation()!
    find.mockImplementation(async (entity: unknown, where: unknown) => {
      const rows = (await passThrough(entity, where)) as BillingAccount[]
      // The preload asks by id: the second account is gone by then.
      if (entity === BillingAccount && (where as { id?: unknown }).id) return rows.filter((a) => a.id !== list[1].id)
      return rows
    })
    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    expect(outcomes.map((o) => o.status)).toEqual(['success', 'failed'])
  })

  it('dry mode reads no existing invoices', async () => {
    const env = createEnvironment({ accounts: accounts(1), itemsByAccount: new Map() })
    await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    expect(findsOf(env, BillingInvoice)).toHaveLength(0)
  })
})

describe('runBillRun - chunk boundaries and per-chunk side effects (2026-12-08 billing performance spec)', () => {
  // These pin the one-chunk-after-another order; parallel chunks (Phase 12) have their own tests.
  beforeEach(() => {
    process.env.BILLING_RUN_CONCURRENCY = '1'
  })
  afterEach(() => {
    delete process.env.BILLING_RUN_CONCURRENCY
  })

  const emitMock = emitBillingEvent as jest.MockedFunction<typeof emitBillingEvent>
  const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>
  const prepaidMock = processPrepaidAccount as jest.MockedFunction<typeof processPrepaidAccount>
  const accounts = (n: number) => Array.from({ length: n }, (_, i) => makeAccount({ id: `acc-${String(i).padStart(4, '0')}` }))
  const runUpdates = (em: unknown) =>
    ((em as { nativeUpdate: jest.Mock }).nativeUpdate.mock.calls as Array<[unknown, unknown, Record<string, unknown>]>)
      .filter(([entity]) => entity === BillingRun)
      .map(([, , data]) => data)

  /** Logs `chunk-start` / `chunk-end` for every depth-2 transaction (lock = 1, chunk = 2, account savepoint = 3). */
  function trackChunks(em: unknown, log: string[]): void {
    const shape = em as { transactional: jest.Mock }
    const inner = shape.transactional.getMockImplementation()!
    let depth = 0
    shape.transactional.mockImplementation(async function (this: unknown, fn: (tem: unknown) => Promise<unknown>) {
      depth += 1
      const isChunk = depth === 2
      if (isChunk) log.push('chunk-start')
      try {
        return await inner.call(this, fn)
      } finally {
        if (isChunk) log.push('chunk-end')
        depth -= 1
      }
    })
  }

  beforeEach(() => {
    emitMock.mockClear()
    emitMock.mockImplementation(async () => undefined)
    clear.mockClear()
    clear.mockImplementation(async () => undefined)
  })

  afterEach(() => {
    prepaidMock.mockImplementation(jest.requireActual('../../lib/prepaidPeriodClose').processPrepaidAccount)
  })

  it.each([
    [BILL_RUN_CHUNK_SIZE - 1, [BILL_RUN_CHUNK_SIZE - 1]],
    [BILL_RUN_CHUNK_SIZE, [BILL_RUN_CHUNK_SIZE]],
    [BILL_RUN_CHUNK_SIZE + 1, [BILL_RUN_CHUNK_SIZE, BILL_RUN_CHUNK_SIZE + 1]],
    [BILL_RUN_CHUNK_SIZE * 2 + 1, [BILL_RUN_CHUNK_SIZE, BILL_RUN_CHUNK_SIZE * 2, BILL_RUN_CHUNK_SIZE * 2 + 1]],
  ])('%i accounts: one chunk transaction, one lock ping and one progress write per chunk', async (n, chunkDone) => {
    const env = createEnvironment({ accounts: accounts(n), itemsByAccount: new Map() })
    const log: string[] = []
    trackChunks(env.em, log)

    const { billRun, outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    expect(log.filter((entry) => entry === 'chunk-start')).toHaveLength(chunkDone.length)
    const pings = ((env.em as { execute: jest.Mock }).execute.mock.calls as Array<[string]>).filter(([sql]) => sql === 'SELECT 1')
    expect(pings).toHaveLength(chunkDone.length)
    const updates = runUpdates(env.em)
    // One progress write per chunk, then the final status write.
    expect(updates.map((d) => (d.summary as { progress: { done: number } }).progress.done)).toEqual([...chunkDone, n])
    expect(updates.slice(0, -1).every((d) => d.status === undefined)).toBe(true)
    expect(updates.at(-1)).toMatchObject({ status: 'completed', summary: { accounts_processed: n, progress: { done: n, total: n } } })
    expect(outcomes).toHaveLength(n)
    expect(billRun.status).toBe('completed')
    // Caches: once after each chunk commit, once after the final write.
    expect(clear).toHaveBeenCalledTimes(chunkDone.length + 1)
  })

  it('an error in the second chunk keeps the first chunk progress, writes failed with the error, clears caches and rethrows', async () => {
    const list = accounts(BILL_RUN_CHUNK_SIZE + 1)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const failing = list[BILL_RUN_CHUNK_SIZE].id
    const shape = env.em as { flush: jest.Mock }
    // Chunk 2's outcome write (its only account) fails, outside every account savepoint.
    shape.flush.mockImplementation(async () => {
      const last = env.captured.persisted.at(-1) as { billAccountId?: string; cycles?: unknown } | undefined
      if (last && 'cycles' in last && last.billAccountId === failing) throw new Error('db gone')
    })
    const log: string[] = []
    trackChunks(env.em, log)

    await expect(runBillRun(env.em as never, env.container as never, params({}))).rejects.toThrow('db gone')

    // Chunk 1 committed (its transaction ended normally), chunk 2 started and threw.
    expect(log).toEqual(['chunk-start', 'chunk-end', 'chunk-start', 'chunk-end'])
    const updates = runUpdates(env.em)
    expect(updates).toHaveLength(2)
    expect(updates[0]).toMatchObject({ summary: { progress: { done: BILL_RUN_CHUNK_SIZE, total: BILL_RUN_CHUNK_SIZE + 1 } } })
    expect(updates[0].status).toBeUndefined()
    expect(updates[1]).toMatchObject({
      status: 'failed',
      summary: { error: 'db gone', progress: { done: BILL_RUN_CHUNK_SIZE, total: BILL_RUN_CHUNK_SIZE + 1 } },
    })
    expect(updates[1].finishedAt).toBeInstanceOf(Date)
    // After chunk 1 and after the failure write.
    expect(clear).toHaveBeenCalledTimes(2)
    expect(emitMock.mock.calls.filter(([id]) => id === 'billing.run.completed')).toHaveLength(0)
  })

  it('a failed run reports the summary of the last committed chunk, not the accounts of the chunk that rolled back', async () => {
    const list = accounts(BILL_RUN_CHUNK_SIZE + 3)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const failing = list[BILL_RUN_CHUNK_SIZE + 2].id
    const shape = env.em as { flush: jest.Mock }
    // Three accounts of chunk 2 are processed, then the chunk's outcome write fails.
    shape.flush.mockImplementation(async () => {
      const last = env.captured.persisted.at(-1) as { billAccountId?: string; cycles?: unknown } | undefined
      if (last && 'cycles' in last && last.billAccountId === failing) throw new Error('db gone')
    })

    await expect(runBillRun(env.em as never, env.container as never, params({}))).rejects.toThrow('db gone')

    const last = runUpdates(env.em).at(-1)!
    expect(last.status).toBe('failed')
    expect(last.summary).toMatchObject({
      error: 'db gone',
      cycles_processed: BILL_RUN_CHUNK_SIZE,
      progress: { done: BILL_RUN_CHUNK_SIZE, total: BILL_RUN_CHUNK_SIZE + 3 },
    })
  })

  it('emits the chunk events outside the lock transaction context, so subscribers never write into the lock transaction', async () => {
    const list = accounts(1).map((a) => Object.assign(a, { billingMode: 'prepaid' }))
    prepaidMock.mockImplementation(async (_em, account) => ({
      status: 'success',
      warnings: null,
      statementId: `st-${account.id}`,
      cyclesEmitted: 1,
      cycles: [],
      statementEvents: [{ id: 'billing.statement.generated', payload: { billAccountId: account.id } }],
    }))
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    Object.assign(env.em as object, { name: 'default' })
    // The first transaction is the tenant lock: run it inside its own context, like MikroORM does.
    const lockEm = { name: 'default' }
    const shape = env.em as unknown as { transactional: jest.Mock }
    const inner = shape.transactional.getMockImplementation()!
    let first = true
    shape.transactional.mockImplementation(async function (this: unknown, fn: (tem: unknown) => Promise<unknown>) {
      if (!first) return inner.call(this, fn)
      first = false
      return TransactionContext.create(lockEm as never, () => inner.call(this, fn))
    })
    const contextAtEmit: unknown[] = []
    emitMock.mockImplementation(async (id) => {
      if (id === 'billing.statement.generated') contextAtEmit.push(TransactionContext.getEntityManager())
    })

    await runBillRun(env.em as never, env.container as never, params({}))

    expect(contextAtEmit).toHaveLength(1)
    expect(contextAtEmit[0]).not.toBe(lockEm)
    expect(contextAtEmit[0]).toBe(env.em) // the mock's fork()
  })

  it('emits the prepaid statement events of a chunk right after that chunk commits, before the next chunk starts', async () => {
    const list = accounts(BILL_RUN_CHUNK_SIZE + 1).map((a) => Object.assign(a, { billingMode: 'prepaid' }))
    prepaidMock.mockImplementation(async (_em, account) => ({
      status: 'success',
      warnings: null,
      statementId: `st-${account.id}`,
      cyclesEmitted: 1,
      cycles: [],
      statementEvents: [{ id: 'billing.statement.generated', payload: { billAccountId: account.id } }],
    }))
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const log: string[] = []
    trackChunks(env.em, log)
    emitMock.mockImplementation(async (id, payload) => {
      if (id === 'billing.statement.generated') log.push(`emit:${(payload as { billAccountId: string }).billAccountId}`)
      if (id === 'billing.run.completed') log.push('run-completed')
    })

    const { billRun } = await runBillRun(env.em as never, env.container as never, params({}))

    const chunk1 = list.slice(0, BILL_RUN_CHUNK_SIZE).map((a) => `emit:${a.id}`)
    expect(log).toEqual([
      'chunk-start',
      'chunk-end',
      ...chunk1,
      'chunk-start',
      'chunk-end',
      `emit:${list[BILL_RUN_CHUNK_SIZE].id}`,
      'run-completed',
    ])
    const statementCall = emitMock.mock.calls.find(([id]) => id === 'billing.statement.generated')!
    expect(statementCall[2]).toEqual({ persistent: true })
    expect(billRun.summary).toMatchObject({ statements_created: BILL_RUN_CHUNK_SIZE + 1, drafts_created: 0 })
  })

  it('emits no statement event for a chunk that rolled back', async () => {
    const list = accounts(2).map((a) => Object.assign(a, { billingMode: 'prepaid' }))
    prepaidMock.mockImplementation(async (_em, account) => ({
      status: 'success',
      warnings: null,
      statementId: `st-${account.id}`,
      cyclesEmitted: 1,
      cycles: [],
      statementEvents: [{ id: 'billing.statement.generated', payload: { billAccountId: account.id } }],
    }))
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const shape = env.em as { flush: jest.Mock }
    shape.flush.mockImplementation(async () => {
      const last = env.captured.persisted.at(-1) as { billAccountId?: string; cycles?: unknown } | undefined
      if (last && 'cycles' in last && last.billAccountId === list[1].id) throw new Error('db gone')
    })

    await expect(runBillRun(env.em as never, env.container as never, params({}))).rejects.toThrow('db gone')
    expect(emitMock.mock.calls.filter(([id]) => id === 'billing.statement.generated')).toHaveLength(0)
  })
})

describe('resolveBillRunConcurrency (2026-12-08 billing performance spec, Phase 12)', () => {
  it('defaults to 4 and caps at 8', () => {
    expect(BILL_RUN_DEFAULT_CONCURRENCY).toBe(4)
    expect(BILL_RUN_MAX_CONCURRENCY).toBe(8)
  })

  it.each([
    [undefined, 4],
    ['', 4],
    ['abc', 4],
    ['1', 1],
    ['3', 3],
    ['8', 8],
    ['9', 8],
    ['100', 8],
    ['0', 1],
    ['-2', 1],
    ['2.7', 2],
    ['5x', 5],
  ])('BILLING_RUN_CONCURRENCY=%p -> %i', (value, expected) => {
    const env = value === undefined ? {} : { BILLING_RUN_CONCURRENCY: value }
    expect(resolveBillRunConcurrency(env as NodeJS.ProcessEnv)).toBe(expected)
  })

  it('reads process.env by default', () => {
    const previous = process.env.BILLING_RUN_CONCURRENCY
    process.env.BILLING_RUN_CONCURRENCY = '6'
    try {
      expect(resolveBillRunConcurrency()).toBe(6)
    } finally {
      if (previous === undefined) delete process.env.BILLING_RUN_CONCURRENCY
      else process.env.BILLING_RUN_CONCURRENCY = previous
    }
  })
})

describe('runBillRun - parallel chunks (2026-12-08 billing performance spec, Phase 12)', () => {
  const emitMock = emitBillingEvent as jest.MockedFunction<typeof emitBillingEvent>
  const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>
  const accounts = (n: number) => Array.from({ length: n }, (_, i) => makeAccount({ id: `acc-${String(i).padStart(4, '0')}` }))
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

  type ChunkHooks = {
    /** Before the chunk transaction runs its callback (k = start order). */
    before?: (k: number) => Promise<void>
    /** After the callback, before the commit returns: throwing here is a failed commit. */
    commit?: (k: number) => Promise<void>
  }

  /**
   * The shared mock EM forks to itself; here every `fork()` returns its own
   * object (delegating to the mock), and the transaction of a fork is a chunk
   * transaction. Logs `start:k`, `end:k` (committed) or `fail:k`, and
   * `write:<done>` for each run summary write.
   */
  function withChunkForks(env: { em: unknown }, hooks: ChunkHooks = {}) {
    const base = env.em as Record<string, jest.Mock>
    const baseTx = base.transactional.getMockImplementation()!
    const forks: object[] = []
    const chunkEms: object[] = []
    const log: string[] = []
    let open = 0
    let maxOpen = 0
    base.fork = jest.fn(() => {
      const fork = Object.create(base) as Record<string, unknown>
      fork.transactional = jest.fn(async function (fn: (tem: unknown) => Promise<unknown>) {
        const k = chunkEms.length
        chunkEms.push(fork)
        log.push(`start:${k}`)
        open += 1
        maxOpen = Math.max(maxOpen, open)
        try {
          await hooks.before?.(k)
          const result = await baseTx.call(fork, fn)
          await hooks.commit?.(k)
          log.push(`end:${k}`)
          return result
        } catch (err) {
          log.push(`fail:${k}`)
          throw err
        } finally {
          open -= 1
        }
      })
      forks.push(fork)
      return fork
    })
    const nativeUpdate = base.nativeUpdate.getMockImplementation()!
    base.nativeUpdate.mockImplementation(async (entity: unknown, where: unknown, data: Record<string, unknown>) => {
      if (entity === BillingRun && data.status === undefined) {
        log.push(`write:${(data.summary as { progress: { done: number } }).progress.done}`)
      }
      return nativeUpdate(entity, where, data)
    })
    return { forks, chunkEms, log, maxOpen: () => maxOpen }
  }

  const runUpdates = (em: unknown) =>
    ((em as { nativeUpdate: jest.Mock }).nativeUpdate.mock.calls as Array<[unknown, unknown, Record<string, unknown>]>)
      .filter(([entity]) => entity === BillingRun)
      .map(([, , data]) => data)

  beforeEach(() => {
    emitMock.mockClear()
    emitMock.mockImplementation(async () => undefined)
    clear.mockClear()
    clear.mockImplementation(async () => undefined)
  })

  afterEach(() => {
    delete process.env.BILLING_RUN_CONCURRENCY
  })

  it('runs the chunks at the same time, each in a transaction of its own fork', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '3'
    const list = accounts(BILL_RUN_CHUNK_SIZE * 2 + 1)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const tracked = withChunkForks(env)

    const { billRun } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    expect(billRun.status).toBe('completed')
    // Chunk 2 starts before chunk 1 commits.
    expect(tracked.log.indexOf('start:1')).toBeLessThan(tracked.log.indexOf('end:0'))
    expect(tracked.log.indexOf('start:2')).toBeLessThan(tracked.log.indexOf('end:0'))
    expect(tracked.maxOpen()).toBe(3)
    // Three chunk transactions, on three distinct forks, none of them the work EM (the first fork) or the root EM.
    expect(tracked.chunkEms).toHaveLength(3)
    expect(new Set(tracked.chunkEms).size).toBe(3)
    expect(tracked.chunkEms).not.toContain(env.em)
    expect(tracked.chunkEms).not.toContain(tracked.forks[0])
  })

  it('never has more chunk transactions open than BILLING_RUN_CONCURRENCY', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '2'
    const env = createEnvironment({ accounts: accounts(BILL_RUN_CHUNK_SIZE * 2 + 1), itemsByAccount: new Map() })
    const tracked = withChunkForks(env)
    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))
    expect(tracked.maxOpen()).toBe(2)
    expect(tracked.chunkEms).toHaveLength(3)
    expect(outcomes).toHaveLength(BILL_RUN_CHUNK_SIZE * 2 + 1)
  })

  it('returns the outcomes in chunk order even when a later chunk commits first', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '3'
    const list = accounts(BILL_RUN_CHUNK_SIZE * 2 + 1)
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const tracked = withChunkForks(env)

    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    // The one-account chunk commits before the two full ones.
    expect(tracked.log.indexOf('end:2')).toBeLessThan(tracked.log.indexOf('end:0'))
    expect(outcomes.map((o) => o.billAccountId)).toEqual(list.map((a) => a.id))
  })

  it('writes the run summary under a lock with the commit: every write adds one chunk to what is committed, none is lost', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '3'
    const total = BILL_RUN_CHUNK_SIZE * 2 + 1
    const env = createEnvironment({ accounts: accounts(total), itemsByAccount: new Map() })
    // A slow commit: without the lock another chunk would write its summary in between.
    const tracked = withChunkForks(env, { commit: async () => nextTurn() })

    const { billRun } = await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    // Every summary write is followed by its own commit before the next write.
    const events = tracked.log.filter((entry) => entry.startsWith('write:') || entry.startsWith('end:'))
    for (let i = 0; i < events.length; i += 2) {
      expect(events[i]).toMatch(/^write:/)
      expect(events[i + 1]).toMatch(/^end:/)
    }
    const progress = runUpdates(env.em).map((d) => (d.summary as { progress: { done: number } }).progress.done)
    const writes = progress.slice(0, -1)
    expect(writes).toHaveLength(3)
    // Monotonic, and each step is exactly one chunk.
    const steps = writes.map((done, i) => done - (i === 0 ? 0 : writes[i - 1]))
    expect(steps.every((step) => step > 0)).toBe(true)
    expect([...steps].sort((a, b) => a - b)).toEqual([1, BILL_RUN_CHUNK_SIZE, BILL_RUN_CHUNK_SIZE])
    expect(writes.at(-1)).toBe(total)
    expect(runUpdates(env.em).at(-1)).toMatchObject({ status: 'completed', summary: { accounts_processed: total, progress: { done: total, total } } })
    expect(billRun.summary).toMatchObject({ progress: { done: total, total } })
    // Once per chunk commit, once after the final write.
    expect(clear).toHaveBeenCalledTimes(4)
  })

  it('pings the lock connection once per chunk, never two pings at once', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '4'
    const env = createEnvironment({ accounts: accounts(BILL_RUN_CHUNK_SIZE * 2 + 1), itemsByAccount: new Map() })
    withChunkForks(env)
    const execute = (env.em as { execute: jest.Mock }).execute
    const passThrough = execute.getMockImplementation()!
    let inFlight = 0
    let maxInFlight = 0
    let pings = 0
    execute.mockImplementation(async (sql: string, args?: unknown[]) => {
      if (sql !== 'SELECT 1') return passThrough(sql, args)
      pings += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await nextTurn()
      inFlight -= 1
      return [{ '?column?': 1 }]
    })

    await runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))

    expect(pings).toBe(3)
    expect(maxInFlight).toBe(1)
  })

  it('after a chunk fails no new chunk starts, a running chunk still commits, and the run ends failed with the committed summary', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '2'
    const total = BILL_RUN_CHUNK_SIZE * 3 + 1
    const env = createEnvironment({ accounts: accounts(total), itemsByAccount: new Map() })
    let chunk0Failed!: () => void
    const failedSignal = new Promise<void>((resolve) => {
      chunk0Failed = resolve
    })
    const tracked = withChunkForks(env, {
      // Chunk 1 is open (started) while chunk 0 fails, and goes on afterwards.
      before: async (k) => {
        if (k === 1) await failedSignal
      },
      commit: async (k) => {
        if (k === 0) {
          setImmediate(chunk0Failed)
          throw new Error('chunk 0 commit lost')
        }
      },
    })

    await expect(runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))).rejects.toThrow('chunk 0 commit lost')

    // Chunks 2 and 3 never start; chunk 1, already running, commits.
    expect(tracked.log.filter((entry) => !entry.startsWith('write:'))).toEqual(['start:0', 'start:1', 'fail:0', 'end:1'])
    const last = runUpdates(env.em).at(-1)!
    expect(last).toMatchObject({
      status: 'failed',
      summary: { error: 'chunk 0 commit lost', progress: { done: BILL_RUN_CHUNK_SIZE, total } },
    })
    expect(last.finishedAt).toBeInstanceOf(Date)
    // Chunk 1's own summary write counted only chunk 1: chunk 0 never committed.
    expect(tracked.log.filter((entry) => entry.startsWith('write:'))).toEqual([`write:${BILL_RUN_CHUNK_SIZE}`, `write:${BILL_RUN_CHUNK_SIZE}`])
    // After chunk 1 commits and after the failure write; none for chunk 0.
    expect(clear).toHaveBeenCalledTimes(2)
    expect(emitMock.mock.calls.filter(([id]) => id === 'billing.run.completed')).toHaveLength(0)
  })

  it('when two running chunks fail, the first error is the one stored and rethrown', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '2'
    const total = BILL_RUN_CHUNK_SIZE * 2 + 1
    const env = createEnvironment({ accounts: accounts(total), itemsByAccount: new Map() })
    let chunk0Failed!: () => void
    const failedSignal = new Promise<void>((resolve) => {
      chunk0Failed = resolve
    })
    const tracked = withChunkForks(env, {
      commit: async (k) => {
        if (k === 0) {
          setImmediate(chunk0Failed)
          throw new Error('first failure')
        }
        await failedSignal
        throw new Error('second failure')
      },
    })

    await expect(runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))).rejects.toThrow('first failure')

    expect(tracked.chunkEms).toHaveLength(2)
    expect(runUpdates(env.em).at(-1)).toMatchObject({
      status: 'failed',
      summary: { error: 'first failure', progress: { done: 0, total } },
    })
  })

  it('a failed run keeps the chunks committed before the failure', async () => {
    process.env.BILLING_RUN_CONCURRENCY = '2'
    const total = BILL_RUN_CHUNK_SIZE * 2 + 1
    const env = createEnvironment({ accounts: accounts(total), itemsByAccount: new Map() })
    // Chunk 2 (the one-account chunk) starts after chunk 0 or 1 is done and fails.
    const tracked = withChunkForks(env, {
      commit: async (k) => {
        if (k === 2) throw new Error('late failure')
      },
    })

    await expect(runBillRun(env.em as never, env.container as never, params({ mode: 'dry' }))).rejects.toThrow('late failure')

    expect(tracked.log.filter((entry) => entry.startsWith('end:'))).toHaveLength(2)
    expect(runUpdates(env.em).at(-1)).toMatchObject({
      status: 'failed',
      summary: { error: 'late failure', progress: { done: BILL_RUN_CHUNK_SIZE * 2, total } },
    })
  })
})

describe('runBillRun - prepaid close invoices are posted after the chunk commits (spec 2026-12-10, UC-B1, A1)', () => {
  const prepaidMock = processPrepaidAccount as jest.MockedFunction<typeof processPrepaidAccount>
  const postMock = postCloseInvoices as jest.MockedFunction<typeof postCloseInvoices>
  const prepaidAccounts = (n: number) =>
    Array.from({ length: n }, (_, i) => Object.assign(makeAccount({ id: `acc-${String(i).padStart(4, '0')}` }), { billingMode: 'prepaid' }))

  function trackChunks(em: unknown, log: string[]): void {
    const shape = em as { transactional: jest.Mock }
    const inner = shape.transactional.getMockImplementation()!
    let depth = 0
    shape.transactional.mockImplementation(async function (this: unknown, fn: (tem: unknown) => Promise<unknown>) {
      depth += 1
      const isChunk = depth === 2
      if (isChunk) log.push('chunk-start')
      try {
        return await inner.call(this, fn)
      } finally {
        if (isChunk) log.push('chunk-end')
        depth -= 1
      }
    })
  }

  const invoicedResult = (accountId: string) => ({
    status: 'success' as const,
    warnings: null,
    statementId: null,
    cyclesEmitted: 1,
    cycles: [
      {
        bill_date: '2026-06-01',
        period_start: '2026-05-01',
        period_end: '2026-05-31',
        status: 'invoiced' as const,
        line_count: 2,
        total_net: '76706.7200',
        total_debit: '79900.0000',
        invoice_id: `inv-${accountId}`,
        statement_id: null,
      },
    ],
    statementEvents: [],
    invoiceDrafts: [{ id: `inv-${accountId}`, number: `DRAFT-${accountId}`, billDate: '2026-06-01' }],
  })

  beforeEach(() => {
    // One chunk after another, so the order below is deterministic.
    process.env.BILLING_RUN_CONCURRENCY = '1'
    postMock.mockReset()
    postMock.mockImplementation(async () => ({ posted: 0, failed: [], skippedReason: null }))
  })
  afterEach(() => {
    delete process.env.BILLING_RUN_CONCURRENCY
    prepaidMock.mockImplementation(jest.requireActual('../../lib/prepaidPeriodClose').processPrepaidAccount)
    postMock.mockImplementation(jest.requireActual('../../lib/closeInvoices').postCloseInvoices)
  })

  it('posts each chunk\'s drafts once, after that chunk commits and before the next chunk starts', async () => {
    const list = prepaidAccounts(BILL_RUN_CHUNK_SIZE + 1)
    prepaidMock.mockImplementation(async (_em, account) => invoicedResult(account.id))
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const log: string[] = []
    trackChunks(env.em, log)
    postMock.mockImplementation(async (_em, _scope, drafts) => {
      log.push(`post:${drafts.length}`)
      return { posted: drafts.length, failed: [], skippedReason: null }
    })

    const { billRun, outcomes } = await runBillRun(env.em as never, env.container as never, params({}))

    expect(log).toEqual(['chunk-start', 'chunk-end', `post:${BILL_RUN_CHUNK_SIZE}`, 'chunk-start', 'chunk-end', 'post:1'])
    expect(postMock.mock.calls[0][1]).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(postMock.mock.calls[1][2]).toEqual([{ id: `inv-${list[BILL_RUN_CHUNK_SIZE].id}`, number: `DRAFT-${list[BILL_RUN_CHUNK_SIZE].id}`, billDate: '2026-06-01' }])
    // The outcome names the close invoice; the summary counts it as a draft the run wrote.
    expect(outcomes[0].draftInvoiceId).toBe(`inv-${list[0].id}`)
    expect(billRun.summary).toMatchObject({ drafts_created: BILL_RUN_CHUNK_SIZE + 1, statements_created: 0 })
  })

  it('posts nothing for a chunk that rolled back', async () => {
    const list = prepaidAccounts(1)
    prepaidMock.mockImplementation(async (_em, account) => invoicedResult(account.id))
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const shape = env.em as { flush: jest.Mock }
    shape.flush.mockImplementation(async () => {
      const last = env.captured.persisted.at(-1) as { cycles?: unknown } | undefined
      if (last && 'cycles' in last) throw new Error('db gone')
    })

    await expect(runBillRun(env.em as never, env.container as never, params({}))).rejects.toThrow('db gone')
    expect(postMock).not.toHaveBeenCalled()
  })

  it('statement mode: no drafts, no post', async () => {
    const list = prepaidAccounts(2)
    prepaidMock.mockImplementation(async (_em, account) => ({
      status: 'success',
      warnings: null,
      statementId: `st-${account.id}`,
      cyclesEmitted: 1,
      cycles: [],
      statementEvents: [],
    }))
    const env = createEnvironment({ accounts: list, itemsByAccount: new Map() })
    const { outcomes } = await runBillRun(env.em as never, env.container as never, params({}))
    expect(postMock).not.toHaveBeenCalled()
    expect(outcomes.every((outcome) => outcome.draftInvoiceId === null)).toBe(true)
  })
})
