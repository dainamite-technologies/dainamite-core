/**
 * Posting a real run's draft invoices in cursor batches (`billing.runs.post_drafts`).
 */

jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))
jest.mock('../../lib/billRunEngine', () => ({ runBillRun: jest.fn() }))
// Phase 11: the bulk path is stubbed here; its own tests are in lib/bulkPostDrafts.test.ts.
jest.mock('../../lib/bulkPostDrafts', () => ({
  postDraftsInBulk: jest.fn(async () => null),
  singlePostIsIntercepted: jest.fn(() => false),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { postDraftsCommand } from '../../commands/runs'
import { BillingSettings } from '../../data/entities'
import { postDraftsInBulk, singlePostIsIntercepted } from '../../lib/bulkPostDrafts'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type RunRow = { id: string; dryRun: boolean; testMode: boolean; status: string }

function createEnv(opts: {
  run: RunRow | null
  drafts: Array<{ id: string; number: string }>
  remaining?: number
  failOn?: Record<string, { code: string; error: string }>
  /** Billing settings row; without it the settings lookup returns the run row (seller fields missing). */
  settings?: Record<string, unknown>
  /** Bill date of a cursor draft; an id missing here reads as a draft that no longer exists. Default: every id, 2026-12-01. */
  cursorDates?: Record<string, string>
}) {
  const posted: string[] = []
  const executed: Array<{ sql: string; params: unknown[] }> = []
  const em = {
    findOne: jest.fn(async (entity: unknown) => (entity === BillingSettings && opts.settings ? opts.settings : opts.run)),
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params })
      if (sql.includes('COUNT(*)')) return [{ remaining: opts.remaining ?? 0 }]
      if (sql.includes('AS bill_date')) {
        const id = String(params[3])
        const billDate = opts.cursorDates ? opts.cursorDates[id] : '2026-12-01'
        return billDate ? [{ bill_date: billDate }] : []
      }
      return opts.drafts
    }),
    fork: jest.fn((): unknown => em),
  }
  const commandBus = {
    execute: jest.fn(async (_id: string, args: { input: { invoiceId: string } }) => {
      const failure = opts.failOn?.[args.input.invoiceId]
      if (failure) throw new CrudHttpError(409, failure)
      posted.push(args.input.invoiceId)
      return { result: { status: 'posted' } }
    }),
  }
  const ctx = {
    container: { resolve: jest.fn((name: string) => (name === 'commandBus' ? commandBus : em)) },
    auth: { tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: null,
  }
  return { ctx, posted, executed, commandBus, em }
}

const realRun: RunRow = { id: RUN_ID, dryRun: false, testMode: false, status: 'completed' }
const input = { tenantId: TENANT, organizationId: ORG, billRunId: RUN_ID }

describe('postDraftsCommand', () => {
  it('posts each draft through billing.invoices.post and returns the cursor + remaining', async () => {
    const env = createEnv({ run: realRun, drafts: [{ id: A, number: 'DRAFT-A' }, { id: B, number: 'DRAFT-B' }], remaining: 5 })
    const result = await postDraftsCommand.execute({ ...input, limit: 2 }, env.ctx as never)
    expect(env.posted).toEqual([A, B])
    expect(env.commandBus.execute).toHaveBeenCalledWith('billing.invoices.post', expect.objectContaining({
      input: { tenantId: TENANT, organizationId: ORG, invoiceId: A },
    }))
    expect(result).toEqual({ posted: 2, failed: [], nextCursor: B, remaining: 5, stoppedReason: null })
    // Draft selection is scoped, real-only and keyset-paged.
    const select = env.executed[0]
    expect(select.sql).toContain("status = 'draft'")
    expect(select.sql).toContain('test_run = false')
    expect(select.params).toEqual([TENANT, ORG, RUN_ID, null, null, null, 2])
    // Bill date order, then id, so one account's numbers follow its bill dates.
    expect(select.sql).toMatch(/ORDER BY COALESCE\(bill_date, DATE '0001-01-01'\), id/)
  })

  it('continues after the cursor draft by its (bill date, id) key', async () => {
    const env = createEnv({ run: realRun, drafts: [{ id: C, number: 'DRAFT-C' }], cursorDates: { [A]: '2026-11-01', [C]: '2026-12-01' } })
    const result = await postDraftsCommand.execute({ ...input, afterInvoiceId: A }, env.ctx as never)
    const keyRead = env.executed[0]
    expect(keyRead.sql).toContain('AS bill_date')
    expect(keyRead.sql).toContain('bill_run_id = ?')
    expect(keyRead.params).toEqual([TENANT, ORG, RUN_ID, A])
    const select = env.executed[1]
    expect(select.sql).toContain("(COALESCE(bill_date, DATE '0001-01-01'), id) > (?::date, ?::uuid)")
    expect(select.params).toEqual([TENANT, ORG, RUN_ID, '2026-11-01', '2026-11-01', A, 25])
    const remainingQuery = env.executed.find((call) => call.sql.includes('COUNT(*)'))!
    expect(remainingQuery.params).toEqual([TENANT, ORG, RUN_ID, '2026-12-01', '2026-12-01', C])
    expect(result.nextCursor).toBe(C)
  })

  it('starts over from the first draft when the cursor draft no longer exists', async () => {
    const env = createEnv({ run: realRun, drafts: [{ id: B, number: 'DRAFT-B' }], cursorDates: { [B]: '2026-12-01' } })
    await postDraftsCommand.execute({ ...input, afterInvoiceId: A }, env.ctx as never)
    const select = env.executed[1]
    expect(select.params).toEqual([TENANT, ORG, RUN_ID, null, null, null, 25])
  })

  it('starts over for a cursor of another run (the key read is scoped to the run)', async () => {
    // The mock knows no key for B: an id outside the run reads nothing, like a deleted draft.
    const env = createEnv({ run: realRun, drafts: [{ id: C, number: 'DRAFT-C' }], cursorDates: { [C]: '2026-12-01' } })
    await postDraftsCommand.execute({ ...input, afterInvoiceId: B }, env.ctx as never)
    expect(env.executed[0].params).toEqual([TENANT, ORG, RUN_ID, B])
    expect(env.executed[1].params).toEqual([TENANT, ORG, RUN_ID, null, null, null, 25])
  })

  it('reports a failing invoice and carries on with the rest', async () => {
    const env = createEnv({
      run: realRun,
      drafts: [{ id: A, number: 'DRAFT-A' }, { id: B, number: 'DRAFT-B' }, { id: C, number: 'DRAFT-C' }],
      failOn: { [B]: { code: 'billing.invoice.number_conflict', error: 'Number already issued' } },
    })
    const result = await postDraftsCommand.execute(input, env.ctx as never)
    expect(env.posted).toEqual([A, C])
    expect(result.failed).toEqual([
      { invoiceId: B, number: 'DRAFT-B', error: 'Number already issued', code: 'billing.invoice.number_conflict' },
    ])
    expect(result.nextCursor).toBe(C)
  })

  it('stops at incomplete seller settings and keeps the starting cursor', async () => {
    const env = createEnv({
      run: realRun,
      drafts: [{ id: A, number: 'DRAFT-A' }, { id: B, number: 'DRAFT-B' }],
      remaining: 2,
      failOn: { [A]: { code: 'billing.settings.incomplete', error: 'Fill in the seller details' } },
    })
    const result = await postDraftsCommand.execute(input, env.ctx as never)
    expect(env.commandBus.execute).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ posted: 0, stoppedReason: 'billing.settings.incomplete', nextCursor: null, remaining: 2 })
  })

  it('refuses test / dry runs (422), running runs (409) and unknown runs (404)', async () => {
    await expect(
      postDraftsCommand.execute(input, createEnv({ run: { ...realRun, testMode: true }, drafts: [] }).ctx as never),
    ).rejects.toMatchObject({ status: 422, body: { code: 'billing.run.not_real' } })
    await expect(
      postDraftsCommand.execute(input, createEnv({ run: { ...realRun, status: 'running' }, drafts: [] }).ctx as never),
    ).rejects.toMatchObject({ status: 409 })
    await expect(postDraftsCommand.execute(input, createEnv({ run: null, drafts: [] }).ctx as never)).rejects.toMatchObject({
      status: 404,
    })
  })
})

describe('postDraftsCommand - bulk post path (perf spec 2026-12-08, Phase 11)', () => {
  const bulkMock = postDraftsInBulk as jest.MockedFunction<typeof postDraftsInBulk>
  const interceptedMock = singlePostIsIntercepted as jest.MockedFunction<typeof singlePostIsIntercepted>
  const completeSettings = {
    tenantId: TENANT,
    organizationId: ORG,
    legalName: 'Seller Ltd',
    sellerAddress: { line1: 'Seller St 1' },
    taxId: 'PL999',
    iban: 'PL61109010140000071219812874',
  }
  const threeDrafts = [
    { id: A, number: 'DRAFT-A' },
    { id: B, number: 'DRAFT-B' },
    { id: C, number: 'DRAFT-C' },
  ]

  beforeEach(() => {
    bulkMock.mockReset()
    bulkMock.mockImplementation(async () => null)
    interceptedMock.mockReset()
    interceptedMock.mockImplementation(() => false)
  })

  it('posts the batch in bulk when the settings are complete and nothing intercepts single posts', async () => {
    const failure = { invoiceId: B, number: 'DRAFT-B', error: 'Only draft invoices can be posted', code: 'billing.invoice.not_draft' }
    bulkMock.mockResolvedValue({ posted: 2, failed: [failure] })
    const env = createEnv({ run: realRun, drafts: threeDrafts, remaining: 4, settings: completeSettings })

    const result = await postDraftsCommand.execute(input, env.ctx as never)

    expect(bulkMock).toHaveBeenCalledTimes(1)
    const [bulkEm, bulkScope, bulkDrafts, bulkSettings] = bulkMock.mock.calls[0]
    expect(bulkEm).toBe(env.em)
    expect(bulkScope).toEqual({ tenantId: TENANT, organizationId: ORG })
    expect(bulkDrafts).toEqual(threeDrafts)
    expect(bulkSettings).toBe(completeSettings)
    expect(env.commandBus.execute).not.toHaveBeenCalled()
    // The cursor is the last draft of the batch, failed or not.
    expect(result).toEqual({ posted: 2, failed: [failure], nextCursor: C, remaining: 4, stoppedReason: null })
    const remainingQuery = env.executed.find((call) => call.sql.includes('COUNT(*)'))!
    expect(remainingQuery.params).toEqual([TENANT, ORG, RUN_ID, '2026-12-01', '2026-12-01', C])
  })

  it('loads the settings once for the whole batch', async () => {
    bulkMock.mockResolvedValue({ posted: 3, failed: [] })
    const env = createEnv({ run: realRun, drafts: threeDrafts, settings: completeSettings })
    await postDraftsCommand.execute(input, env.ctx as never)
    const settingsReads = (env.em.findOne.mock.calls as unknown as Array<[unknown]>).filter(([entity]) => entity === BillingSettings)
    expect(settingsReads).toHaveLength(1)
  })

  it('falls back to one post per draft when the bulk transaction fails (bulk returns null)', async () => {
    bulkMock.mockResolvedValue(null)
    const env = createEnv({
      run: realRun,
      drafts: threeDrafts,
      remaining: 1,
      settings: completeSettings,
      failOn: { [B]: { code: 'billing.invoice.number_conflict', error: 'Number already issued' } },
    })

    const result = await postDraftsCommand.execute(input, env.ctx as never)

    expect(bulkMock).toHaveBeenCalledTimes(1)
    expect(env.commandBus.execute).toHaveBeenCalledTimes(3)
    expect(env.posted).toEqual([A, C])
    expect(result).toEqual({
      posted: 2,
      failed: [{ invoiceId: B, number: 'DRAFT-B', error: 'Number already issued', code: 'billing.invoice.number_conflict' }],
      nextCursor: C,
      remaining: 1,
      stoppedReason: null,
    })
  })

  it('posts one by one when a command interceptor targets billing.invoices.post', async () => {
    interceptedMock.mockReturnValue(true)
    const env = createEnv({ run: realRun, drafts: threeDrafts, settings: completeSettings })
    const result = await postDraftsCommand.execute(input, env.ctx as never)
    expect(bulkMock).not.toHaveBeenCalled()
    expect(env.posted).toEqual([A, B, C])
    expect(result).toMatchObject({ posted: 3, nextCursor: C })
  })

  it('incomplete settings skip the bulk path: the first draft fails, the batch stops and keeps the starting cursor', async () => {
    const env = createEnv({
      run: realRun,
      drafts: threeDrafts,
      remaining: 3,
      settings: { ...completeSettings, iban: '  ' },
      failOn: { [A]: { code: 'billing.settings.incomplete', error: 'Fill in the seller details' } },
    })

    const result = await postDraftsCommand.execute({ ...input, afterInvoiceId: '00000000-0000-4000-8000-000000000000' }, env.ctx as never)

    expect(bulkMock).not.toHaveBeenCalled()
    expect(env.commandBus.execute).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      posted: 0,
      failed: [{ invoiceId: A, number: 'DRAFT-A', error: 'Fill in the seller details', code: 'billing.settings.incomplete' }],
      nextCursor: '00000000-0000-4000-8000-000000000000',
      remaining: 3,
      stoppedReason: 'billing.settings.incomplete',
    })
    const remainingQuery = env.executed.find((call) => call.sql.includes('COUNT(*)'))!
    // The remaining count starts from the starting cursor's key, not from the stopped draft.
    expect(remainingQuery.params.slice(3)).toEqual(['2026-12-01', '2026-12-01', '00000000-0000-4000-8000-000000000000'])
  })

  it('reads no settings and posts nothing when the run has no drafts left', async () => {
    const env = createEnv({ run: realRun, drafts: [], remaining: 0, settings: completeSettings })
    const result = await postDraftsCommand.execute(input, env.ctx as never)
    expect(bulkMock).not.toHaveBeenCalled()
    expect(env.commandBus.execute).not.toHaveBeenCalled()
    expect((env.em.findOne.mock.calls as unknown as Array<[unknown]>).some(([entity]) => entity === BillingSettings)).toBe(false)
    expect(result).toEqual({ posted: 0, failed: [], nextCursor: null, remaining: 0, stoppedReason: null })
  })
})
