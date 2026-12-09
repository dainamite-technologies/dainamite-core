jest.mock('../../lib/accountLock', () => ({
  withAccountLock: jest.fn(async (em: unknown, _scope: unknown, fn: (tem: unknown) => Promise<unknown>) => fn(em)),
}))
jest.mock('../../lib/allocation', () => {
  const actual = jest.requireActual('../../lib/allocation')
  return {
    ...actual,
    allocate: jest.fn(async () => actual.emptyEffects()),
    applyAccountCredit: jest.fn(async () => actual.emptyEffects()),
    loadOpenReceivables: jest.fn(async (_tem: unknown, _scope: unknown, _account: unknown, ids: string[]) =>
      ids.map((id: string) => ({ id, outstandingCents: 10000, dueDate: null, issueDate: null, number: id })),
    ),
  }
})

import { BillingPaymentImport } from '../../data/entities'
import { allocate, applyAccountCredit } from '../../lib/allocation'
import { withAccountLock } from '../../lib/accountLock'
import {
  FAILED_IMPORT_FILE_RETENTION_DAYS,
  PAYMENT_IMPORT_INSERT_BATCH,
  createPaymentImport,
  failPaymentImport,
  parsePaymentImportJob,
  processPaymentImport,
  purgeFailedImportFiles,
  requeueFailedImport,
} from '../../lib/paymentImport'
import { paymentSourceRef, sourceRefsForRows, parsePaymentCsv } from '../../lib/paymentCsv'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const IMPORT_ID = 'imp-1'
const HEADER = 'date,amount,currency,reference,payer_name,payer_account'
const PARAMS_PER_PAYMENT = 16

const csv = [
  HEADER,
  '2026-11-20,100.00,PLN,Payment INV/2026/11/0001,ACME,',
  '2026-11-21,40.00,PLN,INV/2026/11/0002 again,Globex,',
  '2026-11-22,15.00,PLN,thanks,Unknown,',
  '2026-11-23,10.00,EUR,INV/2026/11/0001,ACME,',
  '2026-11-24,-5,PLN,bad,,',
].join('\n')

type StoredPayment = {
  id: string
  bill_account_id: string | null
  reference: string | null
  currency_code: string
  unallocated_amount: string
  status: string
  match_reason: string | null
  source_ref: string
}

function makeEm(opts: {
  content?: string | null
  claimable?: boolean
  existing?: Array<{ source_ref: string; import_id: string | null }>
  stored?: StoredPayment[]
  loseRefs?: string[]
  statusCounts?: Array<{ status: string; n: number }>
} = {}) {
  const stored: StoredPayment[] = [...(opts.stored ?? [])]
  const updates: Array<{ sql: string; params: unknown[] }> = []
  let seq = 0
  const em: Record<string, jest.Mock> = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("SET status = 'processing'")) {
        if (opts.claimable === false) return []
        return [{ file_name: 'bank.csv', row_count: 5, source_content: opts.content === undefined ? csv : opts.content, progress_job_id: 'job-1' }]
      }
      if (sql.includes('SELECT source_ref, import_id')) return opts.existing ?? []
      if (sql.includes('upper(i.number)')) {
        return [
          { id: 'inv-1', number: 'INV/2026/11/0001', bill_account_id: 'acc-1', billing_mode: 'postpaid', currency_code: 'PLN', document_type: 'invoice', status: 'posted', outstanding: '100.0000' },
          { id: 'inv-2', number: 'INV/2026/11/0002', bill_account_id: 'acc-2', billing_mode: 'postpaid', currency_code: 'PLN', document_type: 'invoice', status: 'paid', outstanding: '0' },
        ]
      }
      if (sql.includes('INSERT INTO billing_payments')) {
        const returned: Array<{ id: string }> = []
        for (let i = 0; i < params.length; i += PARAMS_PER_PAYMENT) {
          const row = params.slice(i, i + PARAMS_PER_PAYMENT)
          const sourceRef = row[14] as string
          if ((opts.loseRefs ?? []).includes(sourceRef)) continue
          const id = `pay-${++seq}`
          stored.push({
            id,
            bill_account_id: row[10] as string | null,
            reference: row[6] as string | null,
            currency_code: row[5] as string,
            unallocated_amount: row[12] as string,
            status: row[11] as string,
            match_reason: row[13] as string | null,
            source_ref: sourceRef,
          })
          returned.push({ id })
        }
        return returned
      }
      if (sql.includes('SELECT id, bill_account_id, reference')) return stored
      if (sql.includes('GROUP BY status')) return opts.statusCounts ?? []
      if (sql.startsWith('UPDATE') || sql.includes('UPDATE billing_payment_imports')) {
        updates.push({ sql, params })
        return []
      }
      return []
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: IMPORT_ID, ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  em.fork = jest.fn(() => em)
  return { em, stored, updates }
}

beforeEach(() => jest.clearAllMocks())

describe('createPaymentImport', () => {
  it('stores the parsed batch as queued with the file and the row errors', async () => {
    const { em } = makeEm()
    const queued = await createPaymentImport(em as never, { scope, fileName: 'bank.csv', content: csv, userId: 'u-1' })
    expect(queued).toEqual({ importId: IMPORT_ID, fileName: 'bank.csv', rowCount: 5, status: 'queued', progressJobId: null })
    const [entity, data] = em.create.mock.calls[0]
    expect(entity).toBe(BillingPaymentImport)
    expect(data).toMatchObject({
      ...scope,
      fileName: 'bank.csv',
      rowCount: 5,
      userId: 'u-1',
      status: 'queued',
      sourceContent: csv,
      counts: { allocated: 0, partially_allocated: 0, matched: 0, unmatched: 0, duplicate: 0, rejected: 1 },
      errors: [expect.objectContaining({ row: 6 })],
    })
    // Nothing is matched or inserted on the upload request.
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('rejects an invalid file with 400 and stores nothing', async () => {
    const { em } = makeEm()
    await expect(createPaymentImport(em as never, { scope, fileName: 'x.csv', content: 'nope' })).rejects.toMatchObject({
      status: 400,
      body: expect.objectContaining({ code: 'billing.payment_import.invalid_file' }),
    })
    expect(em.persist).not.toHaveBeenCalled()
  })
})

describe('processPaymentImport', () => {
  it('inserts one payment per new row with the matcher outcome, settles per account and completes the batch', async () => {
    const { em, stored, updates } = makeEm({
      statusCounts: [
        { status: 'allocated', n: 1 },
        { status: 'matched', n: 1 },
        { status: 'unmatched', n: 2 },
      ],
    })
    const progress: Array<[number, number]> = []
    const onStart = jest.fn()
    const result = await processPaymentImport(em as never, {
      scope,
      importId: IMPORT_ID,
      onStart,
      onProgress: (done, total) => {
        progress.push([done, total])
      },
    })

    expect(onStart).toHaveBeenCalledWith({ progressJobId: 'job-1' })
    expect(stored.map((p) => [p.status, p.bill_account_id, p.match_reason])).toEqual([
      ['matched', 'acc-1', null],
      ['matched', 'acc-2', 'invoice_already_paid'],
      ['unmatched', null, 'no_reference'],
      ['unmatched', 'acc-1', 'currency_mismatch'],
    ])
    // One insert statement for the whole (small) file.
    expect(em.execute.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO billing_payments'))).toHaveLength(1)

    // One lock per matched account, each on a fresh fork; referenced invoice allocated, then credit.
    expect((withAccountLock as jest.Mock).mock.calls.map((c) => c[1].billAccountId)).toEqual(['acc-1', 'acc-2'])
    expect(em.fork).toHaveBeenCalledTimes(2)
    expect(allocate).toHaveBeenCalledTimes(1)
    expect((allocate as jest.Mock).mock.calls[0][2]).toMatchObject({ invoiceId: 'inv-1', amountCents: 10000, by: 'auto' })
    expect(applyAccountCredit).toHaveBeenCalledTimes(2)
    expect(progress).toEqual([[0, 2], [2, 2]])

    expect(result!.summary).toMatchObject({
      importId: IMPORT_ID,
      fileName: 'bank.csv',
      rowCount: 5,
      counts: { allocated: 1, partially_allocated: 0, matched: 1, unmatched: 2, duplicate: 0, rejected: 1 },
      errors: [expect.objectContaining({ row: 6 })],
    })
    expect(result!.paymentIds).toHaveLength(4)
    expect(result!.progressJobId).toBe('job-1')
    const completed = updates.find((u) => u.sql.includes("SET status = 'completed'"))
    expect(completed?.sql).toContain('source_content = NULL')
  })

  it('counts lines of other imports as duplicates and does not store them again', async () => {
    const line = { receivedAt: '2026-11-20', amount: '100.0000', currency: 'PLN', reference: 'Payment INV/2026/11/0001', payerAccount: null }
    const content = [HEADER, '2026-11-20,100.00,PLN,Payment INV/2026/11/0001,ACME,'].join('\n')
    const { em, stored } = makeEm({ content, existing: [{ source_ref: paymentSourceRef(scope, line, 1), import_id: 'older-import' }] })
    const result = await processPaymentImport(em as never, { scope, importId: IMPORT_ID })
    expect(stored).toHaveLength(0)
    expect(result!.summary.counts.duplicate).toBe(1)
    expect(withAccountLock).not.toHaveBeenCalled()
  })

  it('resumes an interrupted attempt: rows it stored are settled, not duplicated', async () => {
    const content = [HEADER, '2026-11-20,100.00,PLN,Payment INV/2026/11/0001,ACME,', '2026-11-22,15.00,PLN,thanks,Unknown,'].join('\n')
    const refs = sourceRefsForRows(scope, parsePaymentCsv(content).rows)
    const { em, stored } = makeEm({
      content,
      existing: [{ source_ref: refs[0], import_id: IMPORT_ID }],
      stored: [
        { id: 'pay-old', bill_account_id: 'acc-1', reference: 'Payment INV/2026/11/0001', currency_code: 'PLN', unallocated_amount: '100.00', status: 'matched', match_reason: null, source_ref: refs[0] },
      ],
    })
    const result = await processPaymentImport(em as never, { scope, importId: IMPORT_ID })
    // Only the second line is inserted now; the first one is resumed.
    expect(stored.map((p) => p.id)).toEqual(['pay-old', 'pay-1'])
    expect(result!.summary.counts.duplicate).toBe(0)
    expect((allocate as jest.Mock).mock.calls[0][2]).toMatchObject({ source: { type: 'payment', id: 'pay-old' }, invoiceId: 'inv-1' })
    expect(result!.paymentIds).toEqual(['pay-old', 'pay-1'])
  })

  it('resumes an attempt that settled some accounts: their allocation effects are rebuilt for the events', async () => {
    const content = [HEADER, '2026-11-20,100.00,PLN,Payment INV/2026/11/0001,ACME,'].join('\n')
    const refs = sourceRefsForRows(scope, parsePaymentCsv(content).rows)
    const { em } = makeEm({
      content,
      existing: [{ source_ref: refs[0], import_id: IMPORT_ID }],
      stored: [
        { id: 'pay-old', bill_account_id: 'acc-1', reference: 'Payment INV/2026/11/0001', currency_code: 'PLN', unallocated_amount: '0.0000', status: 'allocated', match_reason: null, source_ref: refs[0] },
      ],
    })
    const execute = em.execute as jest.Mock
    const inner = execute.getMockImplementation()!
    execute.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM billing_allocations')) {
        expect(params).toEqual([scope.tenantId, scope.organizationId, 'pay-old'])
        return [{ id: 'alloc-1', source_id: 'pay-old', invoice_id: 'inv-1', amount: '100.0000', invoice_status: 'paid' }]
      }
      return inner(sql, params)
    })

    const result = await processPaymentImport(em as never, { scope, importId: IMPORT_ID })

    // Settled before: not settled again, but its effects are reported.
    expect(withAccountLock).not.toHaveBeenCalled()
    expect(result!.effects.created).toEqual([
      { allocationId: 'alloc-1', sourceType: 'payment', sourceId: 'pay-old', invoiceId: 'inv-1', amount: '100.0000' },
    ])
    expect(result!.effects.invoiceStatusChanges).toEqual([{ invoiceId: 'inv-1', from: 'paid', to: 'paid' }])
  })

  it('reads no allocations on a first attempt', async () => {
    const { em } = makeEm()
    await processPaymentImport(em as never, { scope, importId: IMPORT_ID })
    const sqls = (em.execute as jest.Mock).mock.calls.map(([sql]) => sql as string)
    expect(sqls.some((sql) => sql.includes('FROM billing_allocations'))).toBe(false)
  })

  it('counts a row that lost a concurrent insert as a duplicate', async () => {
    const content = [HEADER, '2026-11-22,15.00,PLN,thanks,Unknown,'].join('\n')
    const refs = sourceRefsForRows(scope, parsePaymentCsv(content).rows)
    const { em, stored } = makeEm({ content, loseRefs: [refs[0]] })
    const result = await processPaymentImport(em as never, { scope, importId: IMPORT_ID })
    expect(stored).toHaveLength(0)
    expect(result!.summary.counts.duplicate).toBe(1)
  })

  it('inserts a large file in batches of PAYMENT_IMPORT_INSERT_BATCH rows', async () => {
    const lines = Array.from({ length: PAYMENT_IMPORT_INSERT_BATCH * 2 + 1 }, (_, i) => `2026-11-20,${i + 1}.00,PLN,thanks ${i},Payer,`)
    const { em, stored } = makeEm({ content: [HEADER, ...lines].join('\n') })
    const result = await processPaymentImport(em as never, { scope, importId: IMPORT_ID })
    const inserts = em.execute.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO billing_payments'))
    expect(inserts.map(([, params]) => (params as unknown[]).length / PARAMS_PER_PAYMENT)).toEqual([
      PAYMENT_IMPORT_INSERT_BATCH,
      PAYMENT_IMPORT_INSERT_BATCH,
      1,
    ])
    expect(stored).toHaveLength(PAYMENT_IMPORT_INSERT_BATCH * 2 + 1)
    expect(result!.summary.counts.duplicate).toBe(0)
  })

  it('reports settle progress at the start, every 25 accounts and at the end', async () => {
    const content = [HEADER, '2026-11-22,15.00,PLN,thanks,Unknown,'].join('\n')
    // 30 matched payments on 30 accounts, stored by an earlier attempt of this import.
    const earlier: StoredPayment[] = Array.from({ length: 30 }, (_, i) => ({
      id: `pay-old-${i}`,
      bill_account_id: `acc-${i}`,
      reference: null,
      currency_code: 'PLN',
      unallocated_amount: '10.00',
      status: 'matched',
      match_reason: null,
      source_ref: `ref-${i}`,
    }))
    const { em } = makeEm({ content, stored: earlier })
    const progress: Array<[number, number]> = []
    await processPaymentImport(em as never, {
      scope,
      importId: IMPORT_ID,
      onProgress: (done, total) => {
        progress.push([done, total])
      },
    })
    expect(withAccountLock).toHaveBeenCalledTimes(30)
    expect(progress).toEqual([[0, 30], [25, 30], [30, 30]])
  })

  it('throws when the stored file no longer parses, before writing any payment', async () => {
    const { em, stored, updates } = makeEm({ content: 'not a payment file' })
    await expect(processPaymentImport(em as never, { scope, importId: IMPORT_ID })).rejects.toThrow('Stored payment file is invalid')
    expect(stored).toHaveLength(0)
    expect(updates.find((u) => u.sql.includes("SET status = 'completed'"))).toBeUndefined()
  })

  it('is a no-op for a batch that cannot be claimed (completed, unknown or without its file)', async () => {
    const { em } = makeEm({ claimable: false })
    await expect(processPaymentImport(em as never, { scope, importId: IMPORT_ID })).resolves.toBeNull()
    expect(em.execute).toHaveBeenCalledTimes(1)
  })
})

describe('failPaymentImport / parsePaymentImportJob', () => {
  it('marks only a running batch failed and keeps its file for the retry', async () => {
    const { em, updates } = makeEm()
    await failPaymentImport(em as never, scope, IMPORT_ID, 'boom')
    expect(updates[0].sql).toContain("SET status = 'failed'")
    expect(updates[0].sql).toContain("status IN ('queued', 'processing')")
    expect(updates[0].sql).not.toContain('source_content')
    expect(updates[0].params[0]).toBe('boom')
  })

  it('reads a queue payload and refuses one without scope', () => {
    expect(parsePaymentImportJob({ importId: 'i', tenantId: 't', organizationId: 'o', progressJobId: 'j' })).toEqual({
      importId: 'i',
      tenantId: 't',
      organizationId: 'o',
      progressJobId: 'j',
      userId: null,
    })
    expect(parsePaymentImportJob({ importId: 'i', tenantId: 't' })).toBeNull()
    expect(parsePaymentImportJob(null)).toBeNull()
  })
})

describe('requeueFailedImport', () => {
  function sqlEm(...results: unknown[][]) {
    const execute = jest.fn()
    for (const result of results) execute.mockResolvedValueOnce(result)
    return { execute }
  }

  it('puts a failed batch whose file is stored back to queued', async () => {
    const em = sqlEm([{ file_name: 'bank.csv', row_count: '3' }])
    await expect(requeueFailedImport(em as never, scope, IMPORT_ID)).resolves.toEqual({
      importId: IMPORT_ID,
      fileName: 'bank.csv',
      rowCount: 3,
      status: 'queued',
      progressJobId: null,
    })
    const [sql, params] = em.execute.mock.calls[0]
    expect(sql).toContain("SET status = 'queued', error_message = NULL")
    expect(sql).toContain("status = 'failed' AND source_content IS NOT NULL")
    expect(sql).toContain('tenant_id = ? AND organization_id = ?')
    expect(params).toEqual([IMPORT_ID, 't-1', 'o-1'])
    expect(em.execute).toHaveBeenCalledTimes(1)
  })

  it('answers 404 for a batch of no such id in the scope', async () => {
    const em = sqlEm([], [])
    await expect(requeueFailedImport(em as never, scope, IMPORT_ID)).rejects.toMatchObject({
      status: 404,
      body: expect.objectContaining({ code: 'billing.payment_import.not_found' }),
    })
  })

  it.each(['queued', 'processing', 'completed'])('answers 409 not_failed for a %s batch', async (status) => {
    const em = sqlEm([], [{ status, file_stored: true }])
    await expect(requeueFailedImport(em as never, scope, IMPORT_ID)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'billing.payment_import.not_failed' }),
    })
  })

  it('answers 409 file_purged for a failed batch whose file was cleared', async () => {
    const em = sqlEm([], [{ status: 'failed', file_stored: false }])
    await expect(requeueFailedImport(em as never, scope, IMPORT_ID)).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'billing.payment_import.file_purged' }),
    })
  })
})

describe('purgeFailedImportFiles', () => {
  const now = new Date('2026-12-31T04:00:00.000Z')

  it('clears the file of batches failed before the retention cutoff, or deleted, in one tenant', async () => {
    const execute = jest.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }])
    await expect(purgeFailedImportFiles({ execute } as never, { tenantId: 't-1' }, now)).resolves.toBe(2)
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain('SET source_content = NULL')
    expect(sql).toContain('source_content IS NOT NULL')
    expect(sql).toContain("(status = 'failed' AND updated_at < ?) OR deleted_at IS NOT NULL")
    expect(sql).toContain('tenant_id = ?')
    expect(sql).not.toContain('organization_id = ?')
    const cutoff = params[0] as Date
    expect(now.getTime() - cutoff.getTime()).toBe(FAILED_IMPORT_FILE_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    expect(params.slice(1)).toEqual(['t-1'])
  })

  it('narrows to one organization when given, and covers every tenant without a scope', async () => {
    const execute = jest.fn().mockResolvedValue([])
    await expect(purgeFailedImportFiles({ execute } as never, { tenantId: 't-1', organizationId: 'o-1' }, now)).resolves.toBe(0)
    expect(execute.mock.calls[0][1].slice(1)).toEqual(['t-1', 'o-1'])
    await purgeFailedImportFiles({ execute } as never, {}, now)
    expect(execute.mock.calls[1][0]).not.toContain('tenant_id = ?')
    expect(execute.mock.calls[1][1]).toHaveLength(1)
  })
})
