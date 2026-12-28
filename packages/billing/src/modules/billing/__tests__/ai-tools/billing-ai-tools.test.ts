/**
 * Billing AI tool pack: registry shape, route coverage, built operations,
 * response mapping and the mutation approval gate.
 *
 * The in-process API operation runner is mocked: every test asserts the exact
 * request a tool sends to the billing route and how it maps the route's
 * response, without loading the routes, the ORM or the DI container.
 */
import type {
  AiApiOperationRequest,
  AiApiOperationResponse,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'

type RunMock = jest.Mock<Promise<AiApiOperationResponse<unknown>>, [AiApiOperationRequest]>

const mockRun: RunMock = jest.fn()
const mockRunnerContexts: Array<{ tool?: { name: string } }> = []

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => ({
  createAiApiOperationRunner: (ctx: { tool?: { name: string } }) => {
    mockRunnerContexts.push(ctx)
    return { run: (request: AiApiOperationRequest) => mockRun(request) }
  },
}))

import { aiTools } from '../../ai-tools'
import { features } from '../../acl'
import { makeToolContext, readRouteFeatures, routeHasOpenApi } from './helpers'
import * as i18nServer from '@open-mercato/shared/lib/i18n/server'
import plMessages from '../../i18n/pl.json'

const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const INVOICE_ID = '66666666-6666-4666-8666-666666666666'

function tool(name: string) {
  const found = aiTools.find((entry) => entry.name === name)
  if (!found) throw new Error(`tool ${name} not registered`)
  return found
}

function ok<T>(data: T, statusCode = 200): AiApiOperationResponse<T> {
  return { success: true, statusCode, data }
}

function fail(statusCode: number, error: string): AiApiOperationResponse<unknown> {
  return { success: false, statusCode, error }
}

const pagedEmpty = { items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 }

beforeEach(() => {
  mockRun.mockReset()
  mockRunnerContexts.length = 0
})

/* ------------------------------------------------------------------------ */
/*  Registry                                                                 */
/* ------------------------------------------------------------------------ */

/** Every route each tool calls: [toolName, [[method, routeFile], ...]]. */
const TOOL_ROUTES: Array<[string, Array<[string, string]>]> = [
  ['billing.list_accounts', [['GET', 'api/accounts/route.ts']]],
  ['billing.get_account', [['GET', 'api/accounts/route.ts'], ['GET', 'api/accounts/[id]/summary/route.ts']]],
  ['billing.get_customer_summary', [['GET', 'api/customers/[id]/summary/route.ts']]],
  ['billing.list_items', [['GET', 'api/items/route.ts']]],
  ['billing.list_usage', [['GET', 'api/usage/route.ts']]],
  ['billing.list_invoices', [['GET', 'api/invoices/route.ts']]],
  ['billing.get_invoice', [['GET', 'api/invoices/[id]/route.ts']]],
  ['billing.list_payments', [['GET', 'api/payments/route.ts']]],
  ['billing.get_payment', [['GET', 'api/payments/[id]/route.ts']]],
  ['billing.get_payment_import', [['GET', 'api/payment-imports/[id]/route.ts']]],
  ['billing.list_transactions', [['GET', 'api/transactions/route.ts']]],
  ['billing.list_statements', [['GET', 'api/statements/route.ts']]],
  ['billing.get_statement', [['GET', 'api/statements/route.ts']]],
  ['billing.list_bill_runs', [['GET', 'api/runs/route.ts']]],
  ['billing.get_bill_run', [['GET', 'api/runs/route.ts'], ['GET', 'api/run-outcomes/route.ts']]],
  ['billing.list_run_outcomes', [['GET', 'api/run-outcomes/route.ts']]],
  ['billing.trigger_bill_run', [['POST', 'api/runs/route.ts']]],
  ['billing.record_payment', [['POST', 'api/payments/route.ts']]],
  ['billing.record_wallet_payment', [['POST', 'api/wallet-payments/route.ts']]],
  ['billing.bulk_create_usage', [['POST', 'api/usage/bulk/route.ts']]],
  ['billing.import_payments', [['POST', 'api/payments/import/route.ts']]],
  ['billing.retry_payment_import', [
    ['POST', 'api/payment-imports/[id]/retry/route.ts'],
    ['GET', 'api/payment-imports/[id]/route.ts'],
  ]],
  ['billing.post_bill_run_drafts', [
    ['POST', 'api/runs/[id]/post-drafts/route.ts'],
    ['GET', 'api/runs/route.ts'],
    ['GET', 'api/invoices/route.ts'],
  ]],
  ['billing.list_item_status_periods', [['GET', 'api/items/status-periods/route.ts']]],
  ['billing.get_item_schedule', [['GET', 'api/items/route.ts']]],
  ['billing.update_item_schedule', [['PUT', 'api/items/route.ts'], ['GET', 'api/items/route.ts']]],
  ['billing.set_item_status', [['POST', 'api/items/status-periods/route.ts'], ['GET', 'api/items/route.ts']]],
  ['billing.end_item_status', [['PUT', 'api/items/status-periods/route.ts'], ['GET', 'api/items/status-periods/route.ts']]],
  ['billing.set_account_lines_status', [
    ['POST', 'api/items/status-periods/bulk/route.ts'],
    ['GET', 'api/items/route.ts'],
    ['GET', 'api/accounts/route.ts'],
  ]],
  ['billing.get_account_funding', [['GET', 'api/accounts/[id]/funding/route.ts']]],
  ['billing.preview_reservation', [['POST', 'api/accounts/[id]/reservation/preview/route.ts']]],
  ['billing.increase_reservation', [['POST', 'api/accounts/[id]/reservation/increase/route.ts']]],
  ['billing.release_reservation_increase', [['POST', 'api/accounts/[id]/reservation/release-increase/route.ts']]],
  ['billing.modify_grace', [['POST', 'api/accounts/[id]/funding/modify-grace/route.ts']]],
  ['billing.run_funding_check', [['POST', 'api/funding-check/route.ts']]],
]

describe('billing AI tool registry', () => {
  it('registers exactly the documented tools with unique billing.* names', () => {
    const names = aiTools.map((entry) => entry.name)
    expect(new Set(names).size).toBe(names.length)
    expect([...names].sort()).toEqual(TOOL_ROUTES.map(([name]) => name).sort())
    for (const name of names) expect(name).toMatch(/^billing\.[a-z_]+$/)
  })

  it('gives every tool a description and non-empty requiredFeatures declared in acl.ts', () => {
    const declared = new Set<string>(features.map((feature) => feature.id))
    for (const entry of aiTools) {
      expect(entry.description.length).toBeGreaterThan(20)
      expect(entry.requiredFeatures?.length ?? 0).toBeGreaterThan(0)
      for (const feature of entry.requiredFeatures ?? []) expect(declared.has(feature)).toBe(true)
    }
  })

  it.each(TOOL_ROUTES)('%s requiredFeatures cover every backing route', async (name, routes) => {
    const entry = tool(name)
    for (const [method, routeFile] of routes) {
      const routeFeatures = await readRouteFeatures(routeFile, method)
      expect(routeFeatures.length).toBeGreaterThan(0)
      for (const feature of routeFeatures) expect(entry.requiredFeatures).toContain(feature)
      // The operation runner refuses undocumented routes.
      await expect(routeHasOpenApi(routeFile)).resolves.toBe(true)
    }
  })

  it('flags only the write tools as mutations, all destructive with a preview resolver', () => {
    const mutations = aiTools.filter((entry) => entry.isMutation === true).map((entry) => entry.name)
    expect(mutations.sort()).toEqual([
      'billing.bulk_create_usage',
      'billing.end_item_status',
      'billing.import_payments',
      'billing.increase_reservation',
      'billing.modify_grace',
      'billing.post_bill_run_drafts',
      'billing.record_payment',
      'billing.record_wallet_payment',
      'billing.release_reservation_increase',
      'billing.retry_payment_import',
      'billing.run_funding_check',
      'billing.set_account_lines_status',
      'billing.set_item_status',
      'billing.trigger_bill_run',
      'billing.update_item_schedule',
    ])
    for (const name of mutations) {
      const entry = tool(name)
      expect(entry.isDestructive).toBe(true)
      expect(typeof entry.loadBeforeRecord).toBe('function')
    }
  })

  it('caps every list tool at 100 rows', () => {
    for (const entry of aiTools.filter((candidate) => candidate.name.startsWith('billing.list_'))) {
      expect(entry.inputSchema.safeParse({ limit: 100 }).success).toBe(true)
      expect(entry.inputSchema.safeParse({ limit: 101 }).success).toBe(false)
      expect(entry.inputSchema.safeParse({ limit: 0 }).success).toBe(false)
    }
  })
})

/* ------------------------------------------------------------------------ */
/*  Read tools                                                               */
/* ------------------------------------------------------------------------ */

describe('billing list tools', () => {
  it('billing.list_accounts maps filters onto GET /billing/accounts', async () => {
    mockRun.mockResolvedValueOnce(ok({ items: [{ id: ACCOUNT_ID, name: 'Acme' }], total: 1, page: 2, pageSize: 10, totalPages: 1 }))
    const input = tool('billing.list_accounts').inputSchema.parse({
      limit: 10,
      page: 2,
      search: ' Acme ',
      currencyCode: 'eur',
      billingMode: 'prepaid',
      activeOnly: true,
      hasOverdue: false,
    })
    const result = await tool('billing.list_accounts').handler(input, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({
      method: 'GET',
      path: '/billing/accounts',
      query: {
        page: 2,
        pageSize: 10,
        search: 'Acme',
        currencyCode: 'EUR',
        billingMode: 'prepaid',
        isActive: 'true',
        hasOverdue: 'false',
      },
    })
    expect(result).toEqual({ items: [{ id: ACCOUNT_ID, name: 'Acme' }], total: 1, page: 2, pageSize: 10, totalPages: 1 })
    // The runner context carries the tool so the route-feature check works.
    expect(mockRunnerContexts[0]?.tool?.name).toBe('billing.list_accounts')
  })

  it('never sends isActive=false (the route would coerce it to true)', async () => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool('billing.list_accounts').inputSchema.parse({ activeOnly: false })
    await tool('billing.list_accounts').handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0].query).toEqual({ page: 1, pageSize: 25 })
  })

  it('billing.list_accounts maps the attention filters (spec 2026-12-15 B1)', async () => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool('billing.list_accounts').inputSchema.parse({
      fundingState: ['grace', 'lapsed'],
      hasShortfall: true,
      suspended: true,
      needsAttention: true,
    })
    await tool('billing.list_accounts').handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0].query).toEqual({
      page: 1,
      pageSize: 25,
      fundingState: 'grace,lapsed',
      hasShortfall: 'true',
      suspended: 'true',
      needsAttention: 'true',
    })
  })

  it('billing.list_accounts sends no attention filter for false and rejects an unknown funding state', async () => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool('billing.list_accounts').inputSchema.parse({ hasShortfall: false, suspended: false, needsAttention: false })
    await tool('billing.list_accounts').handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0].query).toEqual({ page: 1, pageSize: 25 })
    expect(() => tool('billing.list_accounts').inputSchema.parse({ fundingState: ['unfunded'] })).toThrow()
  })

  it('billing.list_invoices passes the email delivery filter and rejects an unknown state', async () => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool('billing.list_invoices').inputSchema.parse({ delivery: 'failed' })
    await tool('billing.list_invoices').handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0].query).toEqual({ page: 1, pageSize: 25, delivery: 'failed' })
    expect(() => tool('billing.list_invoices').inputSchema.parse({ delivery: 'bounced' })).toThrow()
  })

  it('billing.list_invoices sends testRun / overdue as literal booleans', async () => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool('billing.list_invoices').inputSchema.parse({
      status: 'posted',
      testRun: false,
      overdue: true,
      dueTo: '2026-11-30',
      billAccountId: ACCOUNT_ID,
    })
    await tool('billing.list_invoices').handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0]).toEqual({
      method: 'GET',
      path: '/billing/invoices',
      query: {
        page: 1,
        pageSize: 25,
        status: 'posted',
        billAccountId: ACCOUNT_ID,
        testRun: 'false',
        overdue: 'true',
        dueTo: '2026-11-30',
      },
    })
  })

  it.each(['billing.list_invoices', 'billing.list_payments'])('%s passes the customer filter on', async (name) => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool(name).inputSchema.parse({ customerId: 'cust-1', customerKind: 'person' })
    await tool(name).handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0].query).toEqual({ page: 1, pageSize: 25, customerId: 'cust-1', customerKind: 'person' })
  })

  it('billing.get_customer_summary reads the summary route and returns it unchanged', async () => {
    const summary = { accounts: { total: 1, active: 1, needs_attention: 0 }, totals: [], invoice_count: null, payment_count: 0 }
    mockRun.mockResolvedValueOnce(ok(summary))
    const input = tool('billing.get_customer_summary').inputSchema.parse({ customerId: 'a/b', customerKind: 'company' })
    const result = await tool('billing.get_customer_summary').handler(input, makeToolContext())
    expect(mockRun.mock.calls[0][0]).toEqual({
      method: 'GET',
      path: '/billing/customers/a%2Fb/summary',
      query: { customerKind: 'company' },
    })
    expect(result).toEqual(summary)
  })

  it('rejects malformed filters before calling the route', () => {
    expect(tool('billing.list_invoices').inputSchema.safeParse({ status: 'void' }).success).toBe(false)
    expect(tool('billing.list_invoices').inputSchema.safeParse({ dueFrom: '30.11.2026' }).success).toBe(false)
    expect(tool('billing.list_items').inputSchema.safeParse({ billAccountId: 'not-a-uuid' }).success).toBe(false)
    expect(tool('billing.list_bill_runs').inputSchema.safeParse({ mode: 'live' }).success).toBe(false)
  })

  it.each([
    ['billing.list_items', '/billing/items', { type: 'recurring', activeAt: '2026-11-01' }, { type: 'recurring', activeAt: '2026-11-01' }],
    ['billing.list_usage', '/billing/usage', { uomCode: 'GB', ratedOnly: true, search: 'roaming' }, { uomCode: 'GB', rated: 'true', search: 'roaming' }],
    ['billing.list_payments', '/billing/payments', { status: 'unmatched', receivedFrom: '2026-10-01' }, { status: 'unmatched', receivedFrom: '2026-10-01' }],
    ['billing.list_transactions', '/billing/transactions', { type: 'topup' }, { type: 'topup' }],
    ['billing.list_statements', '/billing/statements', { status: 'sent' }, { status: 'sent' }],
    ['billing.list_bill_runs', '/billing/runs', { mode: 'dry', status: 'failed' }, { mode: 'dry', status: 'failed' }],
    ['billing.list_run_outcomes', '/billing/run-outcomes', { billRunId: RUN_ID, status: 'failed', search: 'carlos' }, { billRunId: RUN_ID, status: 'failed', search: 'carlos' }],
  ])('%s calls GET %s with the mapped filters', async (name, path, rawInput, expectedFilters) => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    const input = tool(name).inputSchema.parse(rawInput)
    const result = await tool(name).handler(input, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path, query: { page: 1, pageSize: 25, ...expectedFilters } })
    expect(result).toEqual(pagedEmpty)
  })

  it('surfaces a route failure as a tool error', async () => {
    mockRun.mockResolvedValueOnce(fail(403, 'Forbidden'))
    const input = tool('billing.list_payments').inputSchema.parse({})
    await expect(tool('billing.list_payments').handler(input, makeToolContext())).rejects.toThrow('Forbidden')
  })

  it('refuses to run without a tenant', async () => {
    const input = tool('billing.list_accounts').inputSchema.parse({})
    await expect(
      tool('billing.list_accounts').handler(input, makeToolContext({ tenantId: null })),
    ).rejects.toThrow(/Tenant context/)
    expect(mockRun).not.toHaveBeenCalled()
  })
})

describe('billing get tools', () => {
  it('billing.get_account combines the account row with its summary', async () => {
    mockRun
      .mockResolvedValueOnce(ok({ items: [{ id: ACCOUNT_ID, name: 'Acme' }], total: 1 }))
      .mockResolvedValueOnce(ok({ open_total: '120.0000', billing_mode: 'postpaid' }))
    const result = await tool('billing.get_account').handler({ accountId: ACCOUNT_ID }, makeToolContext())
    expect(mockRun.mock.calls.map(([request]) => request)).toEqual([
      { method: 'GET', path: '/billing/accounts', query: { id: ACCOUNT_ID, page: 1, pageSize: 1 } },
      { method: 'GET', path: `/billing/accounts/${ACCOUNT_ID}/summary` },
    ])
    expect(result).toEqual({
      found: true,
      account: { id: ACCOUNT_ID, name: 'Acme' },
      summary: { open_total: '120.0000', billing_mode: 'postpaid' },
    })
  })

  it('billing.get_account returns found:false for an empty list', async () => {
    mockRun.mockResolvedValueOnce(ok(pagedEmpty))
    await expect(tool('billing.get_account').handler({ accountId: ACCOUNT_ID }, makeToolContext())).resolves.toEqual({
      found: false,
      accountId: ACCOUNT_ID,
    })
    expect(mockRun).toHaveBeenCalledTimes(1)
  })

  it('billing.get_invoice strips metadata and party snapshots by default', async () => {
    mockRun.mockResolvedValueOnce(
      ok({
        invoice: { id: INVOICE_ID, number: 'FV/1', metadata: { x: 1 }, buyer_snapshot: { name: 'B' }, seller_snapshot: { name: 'S' } },
        lines: [{ id: 'l1', description: 'Plan', tax_category_code: 'exempt', tax_category_label: 'Exempt', metadata: { y: 2 } }],
        allocations: [{ id: 'a1' }],
        corrections: [],
        vat_summary: [{ rate: '0', net: '10.0000', tax: '0.0000', gross: '10.0000', category: 'exempt', categoryLabel: 'Exempt' }],
      }),
    )
    const result = await tool('billing.get_invoice').handler({ invoiceId: INVOICE_ID }, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path: `/billing/invoices/${INVOICE_ID}` })
    expect(result).toEqual({
      found: true,
      invoice: { id: INVOICE_ID, number: 'FV/1' },
      lines: [{ id: 'l1', description: 'Plan', tax_category_code: 'exempt', tax_category_label: 'Exempt' }],
      allocations: [{ id: 'a1' }],
      corrections: [],
      vatSummary: [{ rate: '0', net: '10.0000', tax: '0.0000', gross: '10.0000', category: 'exempt', categoryLabel: 'Exempt' }],
    })
  })

  it('billing.get_invoice keeps party snapshots on request and maps 404 to found:false', async () => {
    mockRun.mockResolvedValueOnce(ok({ invoice: { id: INVOICE_ID, buyer_snapshot: { name: 'B' } }, lines: [] }))
    const withParties = await tool('billing.get_invoice').handler(
      { invoiceId: INVOICE_ID, includeParties: true },
      makeToolContext(),
    )
    expect(withParties).toMatchObject({ found: true, invoice: { buyer_snapshot: { name: 'B' } } })

    mockRun.mockResolvedValueOnce(fail(404, 'Invoice not found'))
    await expect(tool('billing.get_invoice').handler({ invoiceId: INVOICE_ID }, makeToolContext())).resolves.toEqual({
      found: false,
      invoiceId: INVOICE_ID,
    })
  })

  it('billing.get_bill_run returns the run with its first outcomes', async () => {
    mockRun
      .mockResolvedValueOnce(ok({ items: [{ id: RUN_ID, status: 'completed', dry_run: true }], total: 1 }))
      .mockResolvedValueOnce(ok({ items: [{ id: 'o1', status: 'success' }], total: 7, page: 1, pageSize: 5, totalPages: 2 }))
    const result = await tool('billing.get_bill_run').handler({ billRunId: RUN_ID, outcomesLimit: 5 }, makeToolContext())
    expect(mockRun.mock.calls[1][0]).toEqual({
      method: 'GET',
      path: '/billing/run-outcomes',
      query: { billRunId: RUN_ID, page: 1, pageSize: 5 },
    })
    expect(result).toEqual({
      found: true,
      run: { id: RUN_ID, status: 'completed', dry_run: true },
      outcomes: [{ id: 'o1', status: 'success' }],
      outcomesTotal: 7,
    })
  })

  it('billing.get_payment and billing.get_statement map their routes', async () => {
    mockRun.mockResolvedValueOnce(ok({ payment: { id: 'p1', amount: '10.0000' }, allocations: [{ id: 'al1' }] }))
    await expect(tool('billing.get_payment').handler({ paymentId: ACCOUNT_ID }, makeToolContext())).resolves.toEqual({
      found: true,
      payment: { id: 'p1', amount: '10.0000' },
      allocations: [{ id: 'al1' }],
    })
    expect(mockRun.mock.calls[0][0]).toEqual({ method: 'GET', path: `/billing/payments/${ACCOUNT_ID}` })

    mockRun.mockResolvedValueOnce(ok({ items: [{ id: 's1', closing_balance: '5.0000' }], total: 1 }))
    await expect(tool('billing.get_statement').handler({ statementId: ACCOUNT_ID }, makeToolContext())).resolves.toEqual({
      found: true,
      statement: { id: 's1', closing_balance: '5.0000' },
    })
    expect(mockRun.mock.calls[1][0]).toEqual({
      method: 'GET',
      path: '/billing/statements',
      query: { id: ACCOUNT_ID, page: 1, pageSize: 1 },
    })
  })
})

/* ------------------------------------------------------------------------ */
/*  Mutation tools                                                           */
/* ------------------------------------------------------------------------ */

describe('billing.trigger_bill_run', () => {
  const triggerTool = () => tool('billing.trigger_bill_run')

  it('accepts only dry and test modes and rejects unknown keys', () => {
    expect(triggerTool().inputSchema.safeParse({ mode: 'dry' }).success).toBe(true)
    expect(triggerTool().inputSchema.safeParse({ mode: 'test', asOfDate: '2026-11-30' }).success).toBe(true)
    expect(triggerTool().inputSchema.safeParse({ mode: 'Real' }).success).toBe(false)
    expect(triggerTool().inputSchema.safeParse({}).success).toBe(false)
    expect(triggerTool().inputSchema.safeParse({ mode: 'dry', catchUp: true }).success).toBe(false)
  })

  it('builds a preview without calling any route', async () => {
    const preview = await triggerTool().loadBeforeRecord!({ mode: 'test', scopedAccountIds: [ACCOUNT_ID] }, makeToolContext())
    expect(preview).toMatchObject({
      entityType: 'billing:billing_run',
      recordVersion: null,
      before: {},
      after: { mode: 'test', asOfDate: null, scopedAccountIds: [ACCOUNT_ID] },
    })
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('fails closed without an approved pending action', async () => {
    await expect(triggerTool().handler({ mode: 'dry' }, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('posts the run to /billing/runs once approved', async () => {
    mockRun.mockResolvedValueOnce(ok({ billRunId: RUN_ID, status: 'completed', outcomesCount: 3 }, 201))
    const result = await triggerTool().handler(
      { mode: 'dry', asOfDate: '2026-11-30' },
      makeToolContext({ approvedPendingActionId: 'pa-1' }),
    )
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: '/billing/runs',
      body: { mode: 'dry', asOfDate: '2026-11-30' },
    })
    expect(result).toEqual({ billRunId: RUN_ID, status: 'completed', outcomesCount: 3, mode: 'dry' })
  })

  it('re-validates the input at execution time (never a real run)', async () => {
    await expect(
      triggerTool().handler({ mode: 'Real' } as never, makeToolContext({ approvedPendingActionId: 'pa-1' })),
    ).rejects.toThrow()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('surfaces the run lock error', async () => {
    mockRun.mockResolvedValueOnce(fail(409, 'billing.run.lock_busy'))
    await expect(
      triggerTool().handler({ mode: 'test' }, makeToolContext({ approvedPendingActionId: 'pa-1' })),
    ).rejects.toThrow('billing.run.lock_busy')
  })
})

describe('billing.record_payment', () => {
  const paymentTool = () => tool('billing.record_payment')
  const valid = { receivedAt: '2026-11-15', amount: 120.5, currencyCode: 'eur', billAccountId: ACCOUNT_ID }

  it('validates the payment input', () => {
    expect(paymentTool().inputSchema.safeParse(valid).success).toBe(true)
    expect(paymentTool().inputSchema.safeParse({ ...valid, amount: 0 }).success).toBe(false)
    expect(paymentTool().inputSchema.safeParse({ ...valid, receivedAt: '15.11.2026' }).success).toBe(false)
    expect(paymentTool().inputSchema.safeParse({ ...valid, currencyCode: 'EURO' }).success).toBe(false)
    expect(paymentTool().inputSchema.safeParse({ ...valid, status: 'allocated' }).success).toBe(false)
  })

  it('previews the new payment', async () => {
    const preview = await paymentTool().loadBeforeRecord!(paymentTool().inputSchema.parse(valid), makeToolContext())
    expect(preview).toMatchObject({
      entityType: 'billing:billing_payment',
      before: {},
      after: { receivedAt: '2026-11-15', amount: 120.5, currencyCode: 'EUR', billAccountId: ACCOUNT_ID },
    })
  })

  it('fails closed without approval and posts once approved', async () => {
    const input = paymentTool().inputSchema.parse(valid)
    await expect(paymentTool().handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    mockRun.mockResolvedValueOnce(ok({ paymentId: 'p1', status: 'matched', unallocatedAmount: '0.0000' }))
    const result = await paymentTool().handler(input, makeToolContext({ approvedPendingActionId: 'pa-2' }))
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: '/billing/payments',
      body: { receivedAt: '2026-11-15', amount: 120.5, currencyCode: 'EUR', billAccountId: ACCOUNT_ID },
    })
    expect(result).toEqual({ paymentId: 'p1', status: 'matched', unallocatedAmount: '0.0000' })
  })
})

describe('billing.record_wallet_payment', () => {
  const walletTool = () => tool('billing.record_wallet_payment')
  const valid = {
    accountId: ACCOUNT_ID,
    amount: 59900,
    currencyCode: 'cop',
    receivedAt: '2026-12-05',
    method: 'cash',
    externalReference: 'DEMO-CASH-001',
  }

  it('requires the method; the reference is optional', () => {
    expect(walletTool().inputSchema.safeParse(valid).success).toBe(true)
    expect(walletTool().inputSchema.safeParse({ ...valid, externalReference: undefined }).success).toBe(true)
    expect(walletTool().inputSchema.safeParse({ ...valid, method: undefined }).success).toBe(false)
    expect(walletTool().inputSchema.safeParse({ ...valid, amount: 0 }).success).toBe(false)
  })

  it('fails closed without approval and posts once approved', async () => {
    const input = walletTool().inputSchema.parse(valid)
    await expect(walletTool().handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    mockRun.mockResolvedValueOnce(
      ok({ paymentId: 'p1', status: 'converted_to_topup', topupId: 't1', allocatedAmount: '0.0000', creditedAmount: '59900.0000', replayed: false }),
    )
    const result = await walletTool().handler(input, makeToolContext({ approvedPendingActionId: 'pa-9' }))
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: '/billing/wallet-payments',
      body: { ...valid, currencyCode: 'COP' },
    })
    expect(result).toMatchObject({ paymentId: 'p1', topupId: 't1', replayed: false })
  })
})

describe('funded prepaid tools (spec 2026-12-10, UC-B2)', () => {
  it('billing.get_account_funding reads the funding route and maps a 404 to found: false', async () => {
    mockRun.mockResolvedValueOnce(ok({ mode: 'reserve', state: 'funded', reservation: { reserved: '100.0000' } }))
    const result = await tool('billing.get_account_funding').handler({ accountId: ACCOUNT_ID }, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path: `/billing/accounts/${ACCOUNT_ID}/funding` })
    expect(result).toEqual({ found: true, funding: { mode: 'reserve', state: 'funded', reservation: { reserved: '100.0000' } } })

    mockRun.mockResolvedValueOnce(fail(404, 'Billing account not found'))
    await expect(tool('billing.get_account_funding').handler({ accountId: ACCOUNT_ID }, makeToolContext())).resolves.toEqual({
      found: false,
      accountId: ACCOUNT_ID,
    })
  })

  it('describes reactivation of a lapsed account (UC-B4) to the assistant', () => {
    expect(tool('billing.get_account_funding').description).toContain('reactivation')
    expect(tool('billing.get_account_funding').description).toContain('unfundedWindows')
    expect(tool('billing.record_wallet_payment').description).toContain('reactivates a lapsed account')
  })

  it('billing.preview_reservation posts the proposal and is not a mutation', async () => {
    const previewTool = tool('billing.preview_reservation')
    expect(previewTool.isMutation).not.toBe(true)
    const input = previewTool.inputSchema.parse({
      accountId: ACCOUNT_ID,
      addItems: [{ type: 'recurring', billStartDate: '2026-12-10', rateJson: { unit_price: 20000 } }],
    })
    mockRun.mockResolvedValueOnce(ok({ requirement: '79900.0000', requirementIncrease: '20000.0000' }))
    const result = await previewTool.handler(input, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: `/billing/accounts/${ACCOUNT_ID}/reservation/preview`,
      body: { addItems: [{ type: 'recurring', billStartDate: '2026-12-10', rateJson: { unit_price: 20000 } }], endItems: [] },
    })
    expect(result).toEqual({ requirement: '79900.0000', requirementIncrease: '20000.0000' })
  })

  it('billing.increase_reservation fails closed without approval and posts once approved', async () => {
    const increaseTool = tool('billing.increase_reservation')
    const input = increaseTool.inputSchema.parse({ accountId: ACCOUNT_ID, amount: 20000, reason: 'Upgrade', idempotencyKey: 'up-1' })
    await expect(increaseTool.handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    mockRun.mockResolvedValueOnce(ok({ reserved: '79900.0000', available: '0.0000', shortfall: '0.0000', replayed: false }))
    const result = await increaseTool.handler(input, makeToolContext({ approvedPendingActionId: 'pa-10' }))
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: `/billing/accounts/${ACCOUNT_ID}/reservation/increase`,
      body: { amount: 20000, reason: 'Upgrade', idempotencyKey: 'up-1' },
    })
    expect(result).toMatchObject({ reserved: '79900.0000', replayed: false })

    mockRun.mockResolvedValueOnce(fail(409, 'The wallet does not hold enough available money for this increase'))
    await expect(increaseTool.handler(input, makeToolContext({ approvedPendingActionId: 'pa-11' }))).rejects.toThrow(/available money/)
  })

  it('billing.modify_grace fails closed without approval, posts only the given fields, and suspends only when asked', async () => {
    const graceTool = tool('billing.modify_grace')
    expect(graceTool.inputSchema.safeParse({ accountId: ACCOUNT_ID }).success).toBe(false)
    expect(graceTool.inputSchema.safeParse({ accountId: ACCOUNT_ID, renewalGraceDays: 28 }).success).toBe(false)
    const input = graceTool.inputSchema.parse({ accountId: ACCOUNT_ID, graceUntil: '2027-01-18' })
    await expect(graceTool.handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    const path = `/billing/accounts/${ACCOUNT_ID}/funding/modify-grace`
    mockRun.mockResolvedValueOnce(ok({ state: 'grace', graceUntil: '2027-01-18', outcome: 'grace_changed' }))
    await graceTool.handler(input, makeToolContext({ approvedPendingActionId: 'pa-21' }))
    expect(mockRun).toHaveBeenLastCalledWith({ method: 'POST', path, body: { graceUntil: '2027-01-18' } })

    mockRun.mockResolvedValueOnce(ok({ state: 'lapsed', outcome: 'lapsed' }))
    const both = graceTool.inputSchema.parse({ accountId: ACCOUNT_ID, graceUntil: '2027-01-17', renewalGraceDays: null, suspendIfPassed: true })
    await graceTool.handler(both, makeToolContext({ approvedPendingActionId: 'pa-22' }))
    expect(mockRun).toHaveBeenLastCalledWith({
      method: 'POST',
      path,
      body: { graceUntil: '2027-01-17', renewalGraceDays: null, confirmLapse: true },
    })
  })

  it('billing.run_funding_check fails closed without approval and posts the processing date once approved', async () => {
    const checkTool = tool('billing.run_funding_check')
    const input = checkTool.inputSchema.parse({ asOfDate: '2027-01-06' })
    await expect(checkTool.handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()
    mockRun.mockResolvedValueOnce(ok({ mode: 'reserve', asOfDate: '2027-01-06', checked: 1, lapsed: 1, restored: 0 }))
    const result = await checkTool.handler(input, makeToolContext({ approvedPendingActionId: 'pa-20' }))
    expect(mockRun).toHaveBeenCalledWith({ method: 'POST', path: '/billing/funding-check', body: { asOfDate: '2027-01-06' } })
    expect(result).toMatchObject({ lapsed: 1 })
  })

  it('billing.release_reservation_increase fails closed without approval and posts the key once approved', async () => {
    const releaseTool = tool('billing.release_reservation_increase')
    const input = releaseTool.inputSchema.parse({ accountId: ACCOUNT_ID, idempotencyKey: 'up-1' })
    await expect(releaseTool.handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    mockRun.mockResolvedValueOnce(ok({ reserved: '59900.0000', released: true }))
    await releaseTool.handler(input, makeToolContext({ approvedPendingActionId: 'pa-12' }))
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: `/billing/accounts/${ACCOUNT_ID}/reservation/release-increase`,
      body: { idempotencyKey: 'up-1' },
    })
  })
})

describe('billing.bulk_create_usage', () => {
  const usageTool = () => tool('billing.bulk_create_usage')
  const OTHER_ACCOUNT = '77777777-7777-4777-8777-777777777777'
  const record = (overrides: Record<string, unknown> = {}) => ({
    billAccountId: ACCOUNT_ID,
    uomCode: 'GB',
    quantity: 12,
    periodStart: '2026-12-01',
    periodEnd: '2026-12-01',
    ...overrides,
  })

  it('validates 1 to 1,000 records with the single-record shape', () => {
    const schema = usageTool().inputSchema
    expect(schema.safeParse({ records: [record({ sourceRef: 'm-1', lineDescription: 'Storage' })] }).success).toBe(true)
    expect(schema.safeParse({ records: Array.from({ length: 1000 }, () => record()) }).success).toBe(true)
    expect(schema.safeParse({ records: Array.from({ length: 1001 }, () => record()) }).success).toBe(false)
    expect(schema.safeParse({ records: [] }).success).toBe(false)
    expect(schema.safeParse({ records: [record({ quantity: -1 })] }).success).toBe(false)
    expect(schema.safeParse({ records: [record({ periodEnd: '2026-11-30' })] }).success).toBe(false)
    expect(schema.safeParse({ records: [record({ periodStart: '01.12.2026' })] }).success).toBe(false)
    expect(schema.safeParse({ records: [record({ tenantId: ACCOUNT_ID })] }).success).toBe(false)
  })

  it('previews counts, units and the period, never account ids', async () => {
    const input = usageTool().inputSchema.parse({
      records: [
        record({ sourceRef: 'm-1' }),
        record({ quantity: 3, periodStart: '2026-12-02', periodEnd: '2026-12-03' }),
        record({ billAccountId: OTHER_ACCOUNT, uomCode: 'api_call', quantity: 500 }),
      ],
    })
    const preview = await usageTool().loadBeforeRecord!(input, makeToolContext())
    expect(preview).toMatchObject({
      entityType: 'billing:billing_account_usage',
      before: {},
      after: { records: 3, accounts: 2, quantities: 'GB: 15, api_call: 500', period: '2026-12-01 to 2026-12-03', withSourceRef: 1 },
    })
    expect(JSON.stringify(preview)).not.toContain(ACCOUNT_ID)
  })

  it('fails closed without approval and posts once approved', async () => {
    const input = usageTool().inputSchema.parse({ records: [record({ sourceRef: 'm-1' }), record()] })
    await expect(usageTool().handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    const results = [
      { index: 0, id: RUN_ID, deduplicated: false },
      { index: 1, id: null, deduplicated: false, error: { code: 'billing.usage.account_not_found', message: 'Billing account not found' } },
    ]
    mockRun.mockResolvedValueOnce(ok({ created: 1, deduplicated: 0, failed: 1, results }))
    const result = await usageTool().handler(input, makeToolContext({ approvedPendingActionId: 'pa-3' }))
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: '/billing/usage/bulk',
      body: { records: [record({ sourceRef: 'm-1' }), record()] },
    })
    expect(result).toEqual({ created: 1, deduplicated: 0, failed: 1, results })
  })

  it('surfaces a refused call', async () => {
    mockRun.mockResolvedValueOnce(fail(400, 'Invalid request'))
    const input = usageTool().inputSchema.parse({ records: [record()] })
    await expect(usageTool().handler(input, makeToolContext({ approvedPendingActionId: 'pa-4' }))).rejects.toThrow(
      'Invalid request',
    )
  })
})

describe('billing.import_payments', () => {
  const importTool = () => tool('billing.import_payments')
  const IMPORT_ID = '88888888-8888-4888-8888-888888888888'
  const csv = [
    'date,amount,currency,reference,payer_name,payer_account',
    '2026-12-01,100.00,PLN,INV/2026/12/0001,ACME,',
    '2026-12-02,20.50,PLN,INV/2026/12/0002,ACME,',
    '2026-12-02,10.00,EUR,misc,Globex,',
    '2026-12-03,-5,PLN,bad,,',
  ].join('\n')

  it('previews the file: lines, rejected lines and totals per currency', async () => {
    const input = importTool().inputSchema.parse({ fileName: 'bank.csv', content: csv })
    const preview = await importTool().loadBeforeRecord!(input, makeToolContext())
    expect(preview).toMatchObject({
      entityType: 'billing:billing_payment_import',
      before: {},
      after: { fileName: 'bank.csv', rows: 3, rejectedRows: 1, totals: '120.50 PLN, 10.00 EUR', fileError: null },
    })
  })

  it('rejects extra keys and an empty file', () => {
    const schema = importTool().inputSchema
    expect(schema.safeParse({ fileName: 'a.csv', content: csv, tenantId: ACCOUNT_ID }).success).toBe(false)
    expect(schema.safeParse({ fileName: 'a.csv', content: '' }).success).toBe(false)
  })

  it('fails closed without approval and posts the file once approved', async () => {
    const input = importTool().inputSchema.parse({ fileName: 'bank.csv', content: csv })
    await expect(importTool().handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    mockRun.mockResolvedValueOnce(ok({ ok: true, importId: IMPORT_ID, progressJobId: null, fileName: 'bank.csv', rowCount: 4, status: 'queued' }))
    const result = await importTool().handler(input, makeToolContext({ approvedPendingActionId: 'pa-5' }))
    expect(mockRun).toHaveBeenCalledWith({ method: 'POST', path: '/billing/payments/import', body: { fileName: 'bank.csv', content: csv } })
    expect(result).toEqual({ importId: IMPORT_ID, status: 'queued', rowCount: 4 })
  })

  it('surfaces a refused file', async () => {
    mockRun.mockResolvedValueOnce(fail(400, 'Missing header'))
    const input = importTool().inputSchema.parse({ fileName: 'bank.csv', content: 'nope' })
    await expect(importTool().handler(input, makeToolContext({ approvedPendingActionId: 'pa-6' }))).rejects.toThrow('Missing header')
  })
})

describe('billing.retry_payment_import', () => {
  const retryTool = () => tool('billing.retry_payment_import')
  const IMPORT_ID = '88888888-8888-4888-8888-888888888888'
  const failedImport = {
    id: IMPORT_ID,
    file_name: 'bank.csv',
    row_count: 120,
    status: 'failed',
    error_message: 'Worker stopped',
    file_stored: true,
  }

  it('accepts only an import uuid', () => {
    const schema = retryTool().inputSchema
    expect(schema.safeParse({ importId: IMPORT_ID }).success).toBe(true)
    expect(schema.safeParse({ importId: 'imp-1' }).success).toBe(false)
    expect(schema.safeParse({ importId: IMPORT_ID, tenantId: ACCOUNT_ID }).success).toBe(false)
  })

  it('previews the failed import: file, rows, failure reason and that it can be retried', async () => {
    mockRun.mockResolvedValueOnce(ok({ import: failedImport }))
    const preview = await retryTool().loadBeforeRecord!({ importId: IMPORT_ID }, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path: `/billing/payment-imports/${IMPORT_ID}` })
    expect(preview).toMatchObject({
      recordId: IMPORT_ID,
      entityType: 'billing:billing_payment_import',
      before: { status: 'Failed' },
      after: { fileName: 'bank.csv', status: 'Queued', rows: 120, failureReason: 'Worker stopped', retryable: 'Yes' },
    })
  })

  it('says on the card when the import cannot be retried', async () => {
    mockRun.mockResolvedValueOnce(ok({ import: { ...failedImport, file_stored: false } }))
    const purged = await retryTool().loadBeforeRecord!({ importId: IMPORT_ID }, makeToolContext())
    expect(purged?.after).toMatchObject({ retryable: 'No, the file is no longer stored; upload it again' })

    mockRun.mockResolvedValueOnce(ok({ import: { ...failedImport, status: 'completed', error_message: null } }))
    const completed = await retryTool().loadBeforeRecord!({ importId: IMPORT_ID }, makeToolContext())
    expect(completed?.after).toMatchObject({ retryable: 'No, only a failed import can be retried', failureReason: '' })
  })

  it('tells a missing import from one that could not be loaded', async () => {
    mockRun.mockResolvedValueOnce(fail(404, 'Import not found'))
    const missing = await retryTool().loadBeforeRecord!({ importId: IMPORT_ID }, makeToolContext())
    expect(missing?.after).toEqual({ fileName: 'Import not found' })

    mockRun.mockResolvedValueOnce(fail(500, 'Internal error'))
    const broken = await retryTool().loadBeforeRecord!({ importId: IMPORT_ID }, makeToolContext())
    expect(broken?.after).toEqual({ fileName: 'Could not load the import' })
  })

  it('builds the approval card in the operator language (pl)', async () => {
    const messages = plMessages as Record<string, string>
    const spy = jest.spyOn(i18nServer, 'resolveTranslations').mockResolvedValue({
      locale: 'pl',
      translate: (key: string, fallback?: string, params?: Record<string, unknown>) =>
        (messages[key] ?? fallback ?? key).replace(/\{(\w+)\}/g, (_m: string, name: string) => String(params?.[name] ?? '')),
    } as unknown as Awaited<ReturnType<typeof i18nServer.resolveTranslations>>)
    try {
      mockRun.mockResolvedValueOnce(ok({ import: failedImport }))
      const preview = await retryTool().loadBeforeRecord!({ importId: IMPORT_ID }, makeToolContext())
      expect(preview?.after).toMatchObject({ retryable: 'Tak' })
      expect(preview?.display?.fieldLabels).toMatchObject({
        fileName: 'Import płatności',
        rows: 'Wiersze płatności',
        failureReason: 'Przyczyna błędu',
        retryable: 'Można ponowić',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('fails closed without approval and queues the import once approved', async () => {
    await expect(retryTool().handler({ importId: IMPORT_ID }, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()

    mockRun.mockResolvedValueOnce(
      ok({ ok: true, importId: IMPORT_ID, progressJobId: null, fileName: 'bank.csv', rowCount: 120, status: 'queued' }, 202),
    )
    const result = await retryTool().handler({ importId: IMPORT_ID }, makeToolContext({ approvedPendingActionId: 'pa-7' }))
    expect(mockRun).toHaveBeenCalledWith({ method: 'POST', path: `/billing/payment-imports/${IMPORT_ID}/retry`, body: {} })
    expect(result).toEqual({ importId: IMPORT_ID, status: 'queued', rowCount: 120 })
    expect(mockRunnerContexts[0]?.tool?.name).toBe('billing.retry_payment_import')
  })

  it('surfaces a refused retry', async () => {
    mockRun.mockResolvedValueOnce(fail(409, 'The file of this import is no longer stored; upload it again'))
    await expect(
      retryTool().handler({ importId: IMPORT_ID }, makeToolContext({ approvedPendingActionId: 'pa-8' })),
    ).rejects.toThrow('no longer stored')
  })
})

describe('billing.get_payment_import', () => {
  const IMPORT_ID = '88888888-8888-4888-8888-888888888888'

  it('reads one import by id', async () => {
    const batch = { id: IMPORT_ID, file_name: 'bank.csv', status: 'completed', counts: { allocated: 2 } }
    mockRun.mockResolvedValueOnce(ok({ import: batch }))
    const result = await tool('billing.get_payment_import').handler({ importId: IMPORT_ID }, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path: `/billing/payment-imports/${IMPORT_ID}` })
    expect(result).toEqual({ found: true, import: batch })
  })

  it('answers found: false on 404', async () => {
    mockRun.mockResolvedValueOnce(fail(404, 'Import not found'))
    const result = await tool('billing.get_payment_import').handler({ importId: IMPORT_ID }, makeToolContext())
    expect(result).toEqual({ found: false, importId: IMPORT_ID })
  })
})

/* ------------------------------------------------------------------------ */
/*  Line period / phases / status tools (2026-11-26 specs)                   */
/* ------------------------------------------------------------------------ */

const ITEM_ID = '77777777-7777-4777-8777-777777777777'
const STATUS_ID = '88888888-8888-4888-8888-888888888888'
const OTHER_ITEM_ID = '99999999-9999-4999-8999-999999999999'
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
/** Raw enum codes an operator must never see on a card. */
const RAW_CODES = /\b(percent_off|amount_off|no_charge|read_only|not_recurring|paused|suspended|annually|monthly)\b/

/** An items-list row (`GET /api/billing/items`) of a phased, invoiced line. */
const itemRow = (overrides: Record<string, unknown> = {}) => ({
  id: ITEM_ID,
  description: 'Internet 200 Mb',
  bill_account_id: ACCOUNT_ID,
  bill_account_name: 'Acme Telecom',
  bill_account_currency: 'COP',
  type: 'recurring',
  bill_start_date: '2026-12-01',
  bill_end_date: null,
  billed_to_date: '2026-12-31',
  rate_json: { unit_price: 79900 },
  billing_period_unit: null,
  billing_period_interval: null,
  phases_enabled: true,
  phases: [
    { id: 'p1', sequence: 0, name: null, durationUnit: 'month', durationCount: 1, untilDate: null, startDate: '2026-12-01', endDate: '2026-12-31', priceType: 'free', value: null },
    { id: 'p2', sequence: 1, name: 'Promo 50%', durationUnit: 'month', durationCount: 2, untilDate: null, startDate: '2027-01-01', endDate: '2027-02-28', priceType: 'percent_off', value: 50 },
  ],
  statusPeriods: [{ id: STATUS_ID, status: 'paused', fromDate: '2027-03-10', toDate: null, chargeBehavior: 'no_charge', reason: 'Travel' }],
  updated_at: '2026-12-01T10:00:00.000Z',
  ...overrides,
})

function cardText(preview: unknown): string {
  const card = preview as { after?: unknown; before?: unknown; display?: { fieldLabels?: unknown } }
  return JSON.stringify([card.before, card.after, card.display?.fieldLabels])
}

describe('billing.list_item_status_periods', () => {
  it('maps filters onto GET /billing/items/status-periods and labels each row with its line name', async () => {
    mockRun.mockResolvedValueOnce(
      ok({
        ...pagedEmpty,
        total: 1,
        items: [{ id: STATUS_ID, billing_item_id: ITEM_ID, billing_item_description: 'Internet 200 Mb', status: 'paused', from_date: '2027-01-10', to_date: null, charge_behavior: 'no_charge', reason: null }],
      }),
    )
    const result = (await tool('billing.list_item_status_periods').handler(
      tool('billing.list_item_status_periods').inputSchema.parse({ billingItemId: ITEM_ID, status: 'paused' }),
      makeToolContext(),
    )) as { items: Array<Record<string, unknown>> }
    expect(mockRun).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        path: '/billing/items/status-periods',
        query: expect.objectContaining({ billingItemId: ITEM_ID, status: 'paused' }),
      }),
    )
    expect(result.items[0]).toMatchObject({
      id: STATUS_ID,
      billing_item_id: ITEM_ID,
      line: 'Internet 200 Mb',
      statusLabel: 'Paused',
      chargeLabel: 'No charge',
      datesLabel: expect.stringContaining('open-ended'),
    })
  })
})

describe('billing.get_item_schedule', () => {
  it('returns the resolved phase schedule with names, dates and money labels, ids next to names', async () => {
    mockRun.mockResolvedValueOnce(ok({ items: [itemRow()] }))
    const schedule = (await tool('billing.get_item_schedule').handler({ id: ITEM_ID }, makeToolContext())) as Record<string, any>
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path: '/billing/items', query: { id: ITEM_ID, page: 1, pageSize: 1 } })
    expect(schedule).toMatchObject({
      id: ITEM_ID,
      description: 'Internet 200 Mb',
      account: { id: ACCOUNT_ID, name: 'Acme Telecom' },
      billingPeriod: { unit: null, label: 'Same as account' },
      billedToDate: '2026-12-31',
      phasesEnabled: true,
      regularPriceFrom: '2027-03-01',
    })
    expect(schedule.regularPrice.label).toMatch(/79,900/)
    expect(schedule.regularPrice.label).toMatch(/COP|\$/)
    expect(schedule.phases).toEqual([
      expect.objectContaining({ position: 1, name: null, displayName: 'Free period', priceType: 'free', priceLabel: 'Free', lengthLabel: '1 month', startDate: '2026-12-01', endDate: '2026-12-31' }),
      expect.objectContaining({ position: 2, displayName: 'Promo 50%', priceTypeLabel: '% off', priceLabel: '50% off', lengthLabel: '2 months', endDate: '2027-02-28' }),
    ])
    expect(schedule.statusPeriods[0]).toMatchObject({ id: STATUS_ID, statusLabel: 'Paused', chargeLabel: 'No charge', reason: 'Travel' })
  })

  it('names an unnamed phase priced fixed 0 "Free period", like the item screens and the invoice', async () => {
    const phases = [
      { id: 'p1', sequence: 0, name: null, durationUnit: 'month', durationCount: 1, untilDate: null, startDate: '2026-12-01', endDate: '2026-12-31', priceType: 'fixed', value: 0 },
      { id: 'p2', sequence: 1, name: null, durationUnit: 'month', durationCount: 3, untilDate: null, startDate: '2027-01-01', endDate: '2027-03-31', priceType: 'fixed', value: 50 },
    ]
    mockRun.mockResolvedValueOnce(ok({ items: [itemRow({ phases })] }))
    const schedule = (await tool('billing.get_item_schedule').handler({ id: ITEM_ID }, makeToolContext())) as Record<string, any>
    expect(schedule.phases.map((p: { displayName: string }) => p.displayName)).toEqual(['Free period', 'Phase 2'])
  })

  it('says when the item is not visible', async () => {
    mockRun.mockResolvedValueOnce(ok({ items: [] }))
    await expect(tool('billing.get_item_schedule').handler({ id: ITEM_ID }, makeToolContext())).rejects.toThrow(/not found/)
  })
})

describe('billing.update_item_schedule', () => {
  const schedule = () => tool('billing.update_item_schedule')
  const valid = {
    id: ITEM_ID,
    phasesEnabled: true,
    phases: [
      { name: 'Free trial', durationUnit: 'month', durationCount: 1, priceType: 'free' },
      { durationUnit: 'month', durationCount: 2, priceType: 'percent_off', value: 25 },
    ],
  }

  it('validates the input (strict, cap 12, known price types)', () => {
    expect(schedule().inputSchema.safeParse(valid).success).toBe(true)
    expect(schedule().inputSchema.safeParse({ ...valid, unknown: 1 }).success).toBe(false)
    expect(schedule().inputSchema.safeParse({ id: ITEM_ID, phases: [{ priceType: 'gift' }] }).success).toBe(false)
    const tooMany = schedule().inputSchema.safeParse({ id: ITEM_ID, phases: Array.from({ length: 13 }, () => ({ priceType: 'free', durationUnit: 'day', durationCount: 1 })) })
    expect(tooMany.success).toBe(false)
    expect(tooMany.success ? '' : tooMany.error.issues.map((issue) => issue.message).join(' ')).toContain('at most 12 price phases')
  })

  it('explains ramp deals in its description', () => {
    expect(schedule().description).toMatch(/ramp/i)
    expect(schedule().description).toMatch(/Year 1/)
    expect(schedule().description).toMatch(/billing\.get_item_schedule/)
  })

  it('previews names, labels, dates and money: never ids or raw codes', async () => {
    mockRun.mockResolvedValueOnce(ok({ items: [itemRow({ billed_to_date: null, phases_enabled: false, phases: [] })] }))
    const preview = await schedule().loadBeforeRecord!(
      schedule().inputSchema.parse({ ...valid, billingPeriodUnit: 'annually', billingPeriodInterval: 1 }),
      makeToolContext(),
    )
    expect(mockRun).toHaveBeenCalledWith({ method: 'GET', path: '/billing/items', query: { id: ITEM_ID, page: 1, pageSize: 1 } })
    expect(preview).toMatchObject({
      recordId: ITEM_ID,
      entityType: 'billing:billing_item',
      before: { billingPeriod: 'Same as account', phases: 'Off' },
      after: {
        line: 'Internet 200 Mb',
        account: 'Acme Telecom',
        billedThrough: 'Not invoiced yet',
        billingPeriod: 'every year',
        phases: [expect.stringContaining('Free trial: Free, 1 month'), expect.stringContaining('Phase 2: 25% off, 2 months')],
      },
      display: { fieldLabels: expect.objectContaining({ line: 'Line', phases: 'Price phases' }) },
    })
    expect((preview!.after as Record<string, string>).regularPrice).toMatch(/79,900/)
    const text = cardText(preview)
    expect(text).not.toMatch(UUID_RE)
    expect(text).not.toMatch(RAW_CODES)
  })

  it('fails closed without approval, PUTs once approved and returns the saved schedule', async () => {
    const input = schedule().inputSchema.parse({ ...valid, billingPeriodUnit: 'annually', billingPeriodInterval: 1 })
    await expect(schedule().handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()
    mockRun.mockResolvedValueOnce(ok({ ok: true })).mockResolvedValueOnce(ok({ items: [itemRow()] }))
    const result = (await schedule().handler(input, makeToolContext({ approvedPendingActionId: 'pa-3' }))) as Record<string, any>
    expect(mockRun).toHaveBeenNthCalledWith(1, {
      method: 'PUT',
      path: '/billing/items',
      body: { id: ITEM_ID, billingPeriodUnit: 'annually', billingPeriodInterval: 1, phasesEnabled: true, phases: valid.phases },
    })
    expect(result).toMatchObject({ ok: true, id: ITEM_ID, schedule: { description: 'Internet 200 Mb', phasesEnabled: true } })
    expect(result.schedule.phases.map((p: { displayName: string }) => p.displayName)).toEqual(['Free period', 'Promo 50%'])
  })

  it('refuses an unsupported billing period in the input, with a readable reason', () => {
    const parsed = schedule().inputSchema.safeParse({ id: ITEM_ID, billingPeriodUnit: 'monthly', billingPeriodInterval: 30 })
    expect(parsed.success).toBe(false)
    expect(JSON.stringify(parsed.error?.issues)).toContain('The billing period can be at most every 24 months.')
    expect(schedule().inputSchema.safeParse({ id: ITEM_ID, billingPeriodUnit: 'annually', billingPeriodInterval: 6 }).success).toBe(false)
    expect(schedule().inputSchema.safeParse({ id: ITEM_ID, billingPeriodUnit: 'monthly', billingPeriodInterval: 24 }).success).toBe(true)
    const badPhase = schedule().inputSchema.safeParse({ id: ITEM_ID, phases: [{ durationUnit: 'month', durationCount: 1, priceType: 'percent_off', value: 150 }] })
    expect(badPhase.success).toBe(false)
    expect(JSON.stringify(badPhase.error?.issues)).toContain('Phase 1: enter a value of 0 or more')
  })

  it('shows no approval card for a period past the limit on the stored unit (only the interval sent)', async () => {
    mockRun.mockResolvedValueOnce(ok({ items: [itemRow({ billed_to_date: null, billing_period_unit: 'monthly', billing_period_interval: 3 })] }))
    await expect(
      schedule().loadBeforeRecord!(schedule().inputSchema.parse({ id: ITEM_ID, billingPeriodInterval: 30 }), makeToolContext()),
    ).rejects.toThrow('Not proposed: The billing period can be at most every 24 months.')
    expect(mockRun).toHaveBeenCalledTimes(1)
  })

  it('shows no approval card for phases that do not resolve from the item start', async () => {
    mockRun.mockResolvedValueOnce(ok({ items: [itemRow({ billed_to_date: null })] }))
    const input = schedule().inputSchema.parse({ id: ITEM_ID, phasesEnabled: true, phases: [{ endDate: '2026-11-15', priceType: 'free' }] })
    await expect(schedule().loadBeforeRecord!(input, makeToolContext())).rejects.toThrow(
      'Not proposed: Phase 1: pick a last day on or after the phase start (phases run back to back)',
    )
  })

  it('surfaces the phase_edit_billed refusal', async () => {
    mockRun.mockResolvedValueOnce(fail(422, 'billing.item.phase_edit_billed'))
    await expect(
      schedule().handler(schedule().inputSchema.parse(valid), makeToolContext({ approvedPendingActionId: 'pa-4' })),
    ).rejects.toThrow(/phase_edit_billed/)
  })
})

describe('billing line status write tools', () => {
  it('billing.set_item_status previews the line by name and posts the status period once approved', async () => {
    const entry = tool('billing.set_item_status')
    const input = entry.inputSchema.parse({ billingItemId: ITEM_ID, status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19' })
    mockRun.mockResolvedValueOnce(ok({ items: [itemRow({ statusPeriods: [] })] }))
    const preview = await entry.loadBeforeRecord!(input, makeToolContext())
    expect(preview).toMatchObject({
      after: { line: 'Internet 200 Mb', account: 'Acme Telecom', currentStatus: 'Active', status: 'Paused', charging: 'No charge', reason: 'No reason given' },
    })
    expect(cardText(preview)).not.toMatch(UUID_RE)
    expect(cardText(preview)).not.toMatch(RAW_CODES)
    mockRun.mockReset()
    await expect(entry.handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    mockRun.mockResolvedValueOnce(ok({ id: STATUS_ID }, 201)).mockResolvedValueOnce(ok({ items: [itemRow()] }))
    await expect(entry.handler(input, makeToolContext({ approvedPendingActionId: 'pa-5' }))).resolves.toMatchObject({
      id: STATUS_ID,
      billingItemId: ITEM_ID,
      line: 'Internet 200 Mb',
      statusLabel: 'Paused',
    })
    expect(mockRun).toHaveBeenNthCalledWith(1, {
      method: 'POST',
      path: '/billing/items/status-periods',
      body: { billingItemId: ITEM_ID, status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19' },
    })
  })

  it('billing.end_item_status previews the line and status by name and PUTs toDate', async () => {
    const entry = tool('billing.end_item_status')
    const input = entry.inputSchema.parse({ id: STATUS_ID, toDate: '2027-01-14' })
    const period = { id: STATUS_ID, billing_item_id: ITEM_ID, billing_item_description: 'Internet 200 Mb', status: 'paused', from_date: '2027-01-10', to_date: null }
    mockRun.mockResolvedValueOnce(ok({ items: [period] }))
    const preview = await entry.loadBeforeRecord!(input, makeToolContext())
    expect(preview).toMatchObject({ before: { lastDay: 'open-ended' }, after: { line: 'Internet 200 Mb', status: 'Paused' } })
    expect(cardText(preview)).not.toMatch(UUID_RE)
    expect(cardText(preview)).not.toMatch(RAW_CODES)
    mockRun.mockResolvedValueOnce(ok({ ok: true })).mockResolvedValueOnce(ok({ items: [{ ...period, to_date: '2027-01-14' }] }))
    await expect(entry.handler(input, makeToolContext({ approvedPendingActionId: 'pa-6' }))).resolves.toMatchObject({
      ok: true,
      id: STATUS_ID,
      line: 'Internet 200 Mb',
      statusLabel: 'Paused',
      resumesOn: '2027-01-15',
    })
    expect(mockRun).toHaveBeenNthCalledWith(2, { method: 'PUT', path: '/billing/items/status-periods', body: { id: STATUS_ID, toDate: '2027-01-14' } })
  })

  it('billing.set_account_lines_status previews the account by name with the line count, reports skipped lines by name', async () => {
    const entry = tool('billing.set_account_lines_status')
    const input = entry.inputSchema.parse({ billAccountId: ACCOUNT_ID, status: 'suspended', fromDate: '2027-02-01', chargeBehavior: 'no_charge' })
    mockRun.mockResolvedValueOnce(ok({ items: [{ id: ACCOUNT_ID, name: 'Acme Telecom' }] })).mockResolvedValueOnce(ok({ ...pagedEmpty, total: 4 }))
    const preview = await entry.loadBeforeRecord!(input, makeToolContext())
    expect(mockRun).toHaveBeenNthCalledWith(1, { method: 'GET', path: '/billing/accounts', query: { id: ACCOUNT_ID, page: 1, pageSize: 1 } })
    expect(mockRun).toHaveBeenNthCalledWith(2, {
      method: 'GET',
      path: '/billing/items',
      query: { billAccountId: ACCOUNT_ID, type: 'recurring', isActive: true, page: 1, pageSize: 1 },
    })
    expect(preview).toMatchObject({
      recordId: ACCOUNT_ID,
      after: { account: 'Acme Telecom', lines: expect.stringContaining('Active recurring lines: 4'), status: 'Suspended', charging: 'No charge' },
    })
    expect(cardText(preview)).not.toMatch(UUID_RE)
    expect(cardText(preview)).not.toMatch(RAW_CODES)

    mockRun.mockReset()
    await expect(entry.handler(input, makeToolContext())).rejects.toThrow(/approval card/)
    mockRun
      .mockResolvedValueOnce(
        ok({
          created: [{ id: STATUS_ID, billingItemId: ITEM_ID, description: 'Internet 200 Mb' }],
          skipped: [
            { billingItemId: OTHER_ITEM_ID, description: 'Mobile data', reason: 'not_recurring' },
            { billingItemId: 'x', description: '', reason: 'read_only' },
          ],
        }),
      )
      .mockResolvedValueOnce(ok({ items: [{ id: ACCOUNT_ID, name: 'Acme Telecom' }] }))
    await expect(entry.handler(input, makeToolContext({ approvedPendingActionId: 'pa-7' }))).resolves.toEqual({
      account: 'Acme Telecom',
      statusLabel: 'Suspended',
      created: 1,
      createdLines: [{ billingItemId: ITEM_ID, description: 'Internet 200 Mb' }],
      skipped: [
        { billingItemId: OTHER_ITEM_ID, description: 'Mobile data', reason: 'not_recurring', reasonLabel: 'Usage line: billed from usage, never paused' },
        { billingItemId: 'x', description: 'Unknown line', reason: 'read_only', reasonLabel: 'CPQ line: its status comes from the CPQ subscription' },
      ],
      summary: 'Lines set to Suspended: 1; skipped: 2',
    })
    expect(mockRun).toHaveBeenNthCalledWith(1, {
      method: 'POST',
      path: '/billing/items/status-periods/bulk',
      body: { billAccountId: ACCOUNT_ID, status: 'suspended', fromDate: '2027-02-01', chargeBehavior: 'no_charge' },
    })
  })
})

describe('billing.post_bill_run_drafts', () => {
  const postTool = () => tool('billing.post_bill_run_drafts')
  const NEXT_ID = '99999999-9999-4999-8999-999999999999'

  it('builds the approval card in the operator language (pl)', async () => {
    const messages = plMessages as Record<string, string>
    const spy = jest.spyOn(i18nServer, 'resolveTranslations').mockResolvedValue({
      locale: 'pl',
      translate: (key: string, fallback?: string, params?: Record<string, unknown>) =>
        (messages[key] ?? fallback ?? key).replace(/\{(\w+)\}/g, (_m: string, name: string) => String(params?.[name] ?? '')),
    } as unknown as Awaited<ReturnType<typeof i18nServer.resolveTranslations>>)
    try {
      mockRun.mockImplementation(async (request) =>
        request.path === '/billing/runs'
          ? ok({ items: [{ id: RUN_ID, as_of_date: '2026-12-01', dry_run: false, test_mode: true }], total: 1 })
          : ok({ items: [], total: 0 }),
      )
      const preview = await postTool().loadBeforeRecord!({ billRunId: RUN_ID }, makeToolContext())
      expect(preview?.after).toMatchObject({
        mode: 'Testowy (nie ma czego księgować)',
        continuesBatch: 'Nie, pierwsza paczka',
      })
      expect(String(preview?.after?.billRun)).toMatch(/^BILL_RUN_2026-12-01 \(.*2026.*\)$/)
      expect(preview?.display?.fieldLabels).toMatchObject({
        billRun: 'Przebieg',
        draftsWaiting: 'Faktury robocze do zaksięgowania',
        toPost: 'Faktury księgowane teraz (najwyżej)',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('validates the input: run id, cursor, limit 1..100, no extra keys', () => {
    const schema = postTool().inputSchema
    expect(schema.safeParse({ billRunId: RUN_ID }).success).toBe(true)
    expect(schema.safeParse({ billRunId: RUN_ID, afterInvoiceId: INVOICE_ID, limit: 100 }).success).toBe(true)
    expect(schema.safeParse({ billRunId: 'run-1' }).success).toBe(false)
    expect(schema.safeParse({ billRunId: RUN_ID, limit: 101 }).success).toBe(false)
    expect(schema.safeParse({ billRunId: RUN_ID, limit: 0 }).success).toBe(false)
    expect(schema.safeParse({ billRunId: RUN_ID, tenantId: ACCOUNT_ID }).success).toBe(false)
  })

  it('previews the run date, mode and drafts waiting from the run and invoice lists', async () => {
    mockRun.mockImplementation(async (request) =>
      request.path === '/billing/runs'
        ? ok({ items: [{ id: RUN_ID, as_of_date: '2026-12-01', dry_run: false, test_mode: false }], total: 1 })
        : ok({ items: [], total: 40, page: 1, pageSize: 1, totalPages: 40 }),
    )
    const preview = await postTool().loadBeforeRecord!({ billRunId: RUN_ID }, makeToolContext())
    expect(mockRun).toHaveBeenCalledWith({
      method: 'GET',
      path: '/billing/runs',
      query: { id: RUN_ID, page: 1, pageSize: 1 },
    })
    expect(mockRun).toHaveBeenCalledWith({
      method: 'GET',
      path: '/billing/invoices',
      query: { billRunId: RUN_ID, status: 'draft', documentType: 'invoice', page: 1, pageSize: 1 },
    })
    expect(preview).toMatchObject({
      recordId: RUN_ID,
      entityType: 'billing:billing_run',
      before: {},
      after: {
        billRun: 'BILL_RUN_2026-12-01 (Dec 1, 2026)',
        mode: 'Real',
        draftsWaiting: 40,
        toPost: 25,
        continuesBatch: 'No, first batch',
      },
    })
  })

  it('previews a test run and a missing run without throwing', async () => {
    mockRun.mockImplementation(async (request) =>
      request.path === '/billing/runs'
        ? ok({ items: [{ id: RUN_ID, as_of_date: '2026-12-01', dry_run: false, test_mode: true }], total: 1 })
        : ok({ items: [], total: 0 }),
    )
    const testPreview = await postTool().loadBeforeRecord!(
      { billRunId: RUN_ID, afterInvoiceId: INVOICE_ID, limit: 10 },
      makeToolContext(),
    )
    expect(testPreview?.after).toMatchObject({ mode: 'Test (nothing to post)', draftsWaiting: 0, toPost: 0, continuesBatch: 'Yes, next batch' })

    mockRun.mockReset()
    mockRun.mockResolvedValue(fail(404, 'Not found'))
    const missing = await postTool().loadBeforeRecord!({ billRunId: RUN_ID }, makeToolContext())
    expect(missing?.after).toMatchObject({ billRun: 'Bill Run not found', mode: 'Bill Run not found', draftsWaiting: 0 })
  })

  it('says the run could not be loaded on a 5xx, not that it does not exist (404 / 403 read as not visible)', async () => {
    mockRun.mockImplementation(async (request) =>
      request.path === '/billing/runs' ? fail(500, 'Internal error') : ok({ items: [], total: 3 }),
    )
    const preview = await postTool().loadBeforeRecord!({ billRunId: RUN_ID }, makeToolContext())
    expect(preview?.after).toMatchObject({ billRun: 'Failed to load run', mode: 'Failed to load run', draftsWaiting: 3 })
  })

  it('fails closed without an approved pending action', async () => {
    await expect(postTool().handler({ billRunId: RUN_ID }, makeToolContext())).rejects.toThrow(/approval card/)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('posts one batch through the route once approved and maps the result', async () => {
    mockRun.mockResolvedValueOnce(
      ok({
        posted: 9,
        failed: [{ invoiceId: INVOICE_ID, number: 'DRAFT-1', error: 'Account missing', code: 'billing.invoice.account_missing' }],
        nextCursor: NEXT_ID,
        remaining: 30,
        stoppedReason: null,
      }),
    )
    const result = await postTool().handler(
      { billRunId: RUN_ID, afterInvoiceId: INVOICE_ID, limit: 10 },
      makeToolContext({ approvedPendingActionId: 'pa-9' }),
    )
    expect(mockRun).toHaveBeenCalledWith({
      method: 'POST',
      path: `/billing/runs/${RUN_ID}/post-drafts`,
      body: { afterInvoiceId: INVOICE_ID, limit: 10 },
    })
    expect(result).toEqual({
      posted: 9,
      failed: [{ invoiceId: INVOICE_ID, number: 'DRAFT-1', error: 'Account missing', code: 'billing.invoice.account_missing' }],
      nextCursor: NEXT_ID,
      remaining: 30,
      stoppedReason: null,
    })
    expect(mockRunnerContexts[0]?.tool?.name).toBe('billing.post_bill_run_drafts')
  })

  it('sends an empty body for the first default batch and surfaces route errors', async () => {
    mockRun.mockResolvedValueOnce(fail(422, 'billing.run.not_real'))
    await expect(
      postTool().handler({ billRunId: RUN_ID }, makeToolContext({ approvedPendingActionId: 'pa-9' })),
    ).rejects.toThrow('billing.run.not_real')
    expect(mockRun.mock.calls[0][0]).toEqual({ method: 'POST', path: `/billing/runs/${RUN_ID}/post-drafts`, body: {} })
  })

  it('requires exactly the post feature of the route plus the view features of the preview reads', async () => {
    const routeFeatures = new Set<string>([
      ...(await readRouteFeatures('api/runs/[id]/post-drafts/route.ts', 'POST')),
      ...(await readRouteFeatures('api/runs/route.ts', 'GET')),
      ...(await readRouteFeatures('api/invoices/route.ts', 'GET')),
    ])
    expect([...(postTool().requiredFeatures ?? [])].sort()).toEqual([...routeFeatures].sort())
    expect(postTool().requiredFeatures).toEqual(['billing.invoice.post', 'billing.run.view', 'billing.invoice.view'])
  })

  it('refuses without a tenant scope even when approved, before calling the route', async () => {
    await expect(
      postTool().handler(
        { billRunId: RUN_ID },
        makeToolContext({ tenantId: null, approvedPendingActionId: 'pa-9' }),
      ),
    ).rejects.toThrow(/Tenant context is required/)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('re-validates the input in the handler, so an approved call with limit 101 never reaches the route', async () => {
    await expect(
      postTool().handler(
        { billRunId: RUN_ID, limit: 101 } as never,
        makeToolContext({ approvedPendingActionId: 'pa-9' }),
      ),
    ).rejects.toMatchObject({ name: 'ZodError' })
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('maps a sparse route body to safe defaults and drops non-object failed rows', async () => {
    mockRun.mockResolvedValueOnce(ok({ failed: ['junk', null, { invoiceId: INVOICE_ID, error: 'x' }] }))
    const result = await postTool().handler({ billRunId: RUN_ID }, makeToolContext({ approvedPendingActionId: 'pa-9' }))
    expect(result).toEqual({
      posted: 0,
      failed: [{ invoiceId: INVOICE_ID, error: 'x' }],
      nextCursor: null,
      remaining: 0,
      stoppedReason: null,
    })
  })

  it('passes through stoppedReason when seller settings are incomplete', async () => {
    mockRun.mockResolvedValueOnce(
      ok({ posted: 0, failed: [], nextCursor: null, remaining: 40, stoppedReason: 'billing.settings.incomplete' }),
    )
    const result = await postTool().handler({ billRunId: RUN_ID }, makeToolContext({ approvedPendingActionId: 'pa-9' }))
    expect(result).toEqual({
      posted: 0,
      failed: [],
      nextCursor: null,
      remaining: 40,
      stoppedReason: 'billing.settings.incomplete',
    })
  })

  it('previews a dry run, caps toPost at the requested limit, and shows 0 drafts when the invoice read fails', async () => {
    mockRun.mockImplementation(async (request) =>
      request.path === '/billing/runs'
        ? ok({ items: [{ id: RUN_ID, as_of_date: '2026-12-01T00:00:00.000Z', dry_run: true, test_mode: false }], total: 1 })
        : ok({ items: [], total: 40 }),
    )
    const dry = await postTool().loadBeforeRecord!({ billRunId: RUN_ID, limit: 10 }, makeToolContext())
    expect(dry?.after).toMatchObject({
      billRun: 'BILL_RUN_2026-12-01 (Dec 1, 2026)',
      mode: 'Dry-run (nothing to post)',
      draftsWaiting: 40,
      toPost: 10,
    })
    expect(dry?.display?.fieldLabels).toMatchObject({ draftsWaiting: 'Draft invoices waiting' })

    mockRun.mockReset()
    mockRun.mockImplementation(async (request) =>
      request.path === '/billing/runs'
        ? ok({ items: [{ id: RUN_ID, as_of_date: '2026-12-01', dry_run: false, test_mode: false }], total: 1 })
        : fail(403, 'Forbidden'),
    )
    const noInvoices = await postTool().loadBeforeRecord!({ billRunId: RUN_ID }, makeToolContext())
    expect(noInvoices?.after).toMatchObject({ mode: 'Real', draftsWaiting: 0, toPost: 0 })
  })
})
