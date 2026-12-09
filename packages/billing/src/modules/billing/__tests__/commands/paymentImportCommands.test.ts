/**
 * `billing.payments.import` (queue side) and `billing.payments.import_process`
 * (worker side), perf spec 2026-12-08 Phase 3b, and the operator retry
 * `billing.payments.import_retry` (follow-up). The lib is mocked: these tests
 * check the progress job lifecycle, the enqueue contract, the events after
 * commit and the failure path. `lib/paymentImport` has its own tests.
 */

jest.mock('../../lib/paymentImport', () => {
  const actual = jest.requireActual('../../lib/paymentImport')
  return {
    ...actual,
    createPaymentImport: jest.fn(),
    setPaymentImportProgressJob: jest.fn(async () => undefined),
    enqueuePaymentImport: jest.fn(async () => undefined),
    failPaymentImport: jest.fn(async () => undefined),
    processPaymentImport: jest.fn(),
    requeueFailedImport: jest.fn(),
  }
})
jest.mock('../../lib/allocationEvents', () => ({ emitAllocationEffects: jest.fn(async () => undefined) }))
jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitBillingEvent: jest.fn(async () => undefined) }
})

import { emptyEffects } from '../../lib/allocation'
import { emitAllocationEffects } from '../../lib/allocationEvents'
import { emitBillingEvent } from '../../events'
import {
  createPaymentImport,
  enqueuePaymentImport,
  failPaymentImport,
  processPaymentImport,
  requeueFailedImport,
  setPaymentImportProgressJob,
} from '../../lib/paymentImport'
import { importPaymentsCommand, processPaymentImportCommand, retryPaymentImportCommand } from '../../commands/payments'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const IMPORT_ID = '33333333-3333-4333-8333-333333333333'
const JOB_ID = '44444444-4444-4444-8444-444444444444'
const USER = '55555555-5555-4555-8555-555555555555'

const create = createPaymentImport as jest.Mock
const enqueue = enqueuePaymentImport as jest.Mock
const fail = failPaymentImport as jest.Mock
const processImport = processPaymentImport as jest.Mock

function makeProgress() {
  return {
    createJob: jest.fn(async () => ({ id: JOB_ID })),
    startJob: jest.fn(async () => undefined),
    updateProgress: jest.fn(async () => undefined),
    completeJob: jest.fn(async () => undefined),
    failJob: jest.fn(async () => undefined),
  }
}

function makeCtx(progress: ReturnType<typeof makeProgress> | null) {
  const em: { fork: jest.Mock } = { fork: jest.fn() }
  em.fork.mockImplementation(() => em)
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'progressService') {
        if (!progress) throw new Error('not registered')
        return progress
      }
      throw new Error(`unexpected ${name}`)
    }),
  }
  return { container, auth: { sub: USER, tenantId: TENANT, orgId: ORG } }
}

const csv = 'date,amount,currency,reference,payer_name,payer_account\n2026-11-20,100.00,PLN,INV/1,ACME,'

beforeEach(() => {
  jest.clearAllMocks()
  create.mockResolvedValue({ importId: IMPORT_ID, fileName: 'bank.csv', rowCount: 1, status: 'queued', progressJobId: null })
})

describe('billing.payments.import', () => {
  it('stores the batch, opens a progress job and enqueues it', async () => {
    const progress = makeProgress()
    const result = await importPaymentsCommand.execute(
      { tenantId: TENANT, organizationId: ORG, fileName: 'bank.csv', content: csv } as never,
      makeCtx(progress) as never,
    )
    expect(result).toEqual({ ok: true, importId: IMPORT_ID, fileName: 'bank.csv', rowCount: 1, status: 'queued', progressJobId: JOB_ID })
    expect(progress.createJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'billing.payments.import', meta: { importId: IMPORT_ID }, cancellable: false }),
      { tenantId: TENANT, organizationId: ORG, userId: USER },
    )
    expect(setPaymentImportProgressJob).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID, JOB_ID)
    expect(enqueue).toHaveBeenCalledWith({ importId: IMPORT_ID, progressJobId: JOB_ID, tenantId: TENANT, organizationId: ORG, userId: USER })
    // Nothing is processed, and no event fires, on the upload request.
    expect(processImport).not.toHaveBeenCalled()
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })

  it('queues without a progress job when the progress module is absent', async () => {
    const result = await importPaymentsCommand.execute(
      { tenantId: TENANT, organizationId: ORG, fileName: 'bank.csv', content: csv } as never,
      makeCtx(null) as never,
    )
    expect(result.progressJobId).toBeNull()
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ importId: IMPORT_ID, progressJobId: null }))
  })

  it('stores only with enqueue: false (seeds run the processing themselves)', async () => {
    const progress = makeProgress()
    await importPaymentsCommand.execute(
      { tenantId: TENANT, organizationId: ORG, fileName: 'bank.csv', content: csv, enqueue: false } as never,
      makeCtx(progress) as never,
    )
    expect(progress.createJob).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('answers 503 and marks the batch and the job failed when the queue is down', async () => {
    const progress = makeProgress()
    enqueue.mockRejectedValueOnce(new Error('redis down'))
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(
      importPaymentsCommand.execute(
        { tenantId: TENANT, organizationId: ORG, fileName: 'bank.csv', content: csv } as never,
        makeCtx(progress) as never,
      ),
    ).rejects.toMatchObject({ status: 503, body: expect.objectContaining({ code: 'billing.payment_import.queue_unavailable' }) })
    expect(fail).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID, expect.any(String))
    expect(progress.failJob).toHaveBeenCalledWith(JOB_ID, expect.objectContaining({ errorMessage: expect.any(String) }), expect.anything())
  })
})

describe('billing.payments.import_process', () => {
  const counts = { allocated: 1, partially_allocated: 0, matched: 0, unmatched: 0, duplicate: 0, rejected: 0 }
  const input = { tenantId: TENANT, organizationId: ORG, importId: IMPORT_ID }

  it('drives the job, then emits the events after the batch committed', async () => {
    const progress = makeProgress()
    processImport.mockImplementation(async (_em, params) => {
      await params.onStart({ progressJobId: JOB_ID })
      await params.onProgress(0, 1)
      await params.onProgress(1, 1)
      return {
        summary: { importId: IMPORT_ID, fileName: 'bank.csv', rowCount: 1, counts, errors: [] },
        effects: emptyEffects(),
        paymentIds: ['pay-1'],
        progressJobId: JOB_ID,
      }
    })
    const result = await processPaymentImportCommand.execute(input as never, makeCtx(progress) as never)

    expect(result).toMatchObject({ importId: IMPORT_ID, status: 'completed', counts })
    expect(progress.startJob).toHaveBeenCalledWith(JOB_ID, expect.anything())
    // No update with a zero total (the progress schema wants a positive total).
    expect(progress.updateProgress).toHaveBeenCalledTimes(2)
    expect(progress.updateProgress).toHaveBeenLastCalledWith(JOB_ID, { processedCount: 1, totalCount: 1 }, expect.anything())
    expect(progress.completeJob).toHaveBeenCalledWith(JOB_ID, { resultSummary: { counts } }, expect.anything())
    expect((emitBillingEvent as jest.Mock).mock.calls.map((c) => c[0])).toEqual([
      'billing.payment.created',
      'billing.payment_import.completed',
    ])
    expect(emitAllocationEffects).toHaveBeenCalledTimes(1)
  })

  it('is a no-op for a batch already processed', async () => {
    const progress = makeProgress()
    processImport.mockResolvedValueOnce(null)
    const result = await processPaymentImportCommand.execute(input as never, makeCtx(progress) as never)
    expect(result).toEqual({ importId: IMPORT_ID, status: 'skipped' })
    expect(emitBillingEvent).not.toHaveBeenCalled()
    expect(progress.completeJob).not.toHaveBeenCalled()
  })

  it('marks the batch and the job failed and rethrows, so the queue retries', async () => {
    const progress = makeProgress()
    processImport.mockImplementation(async (_em, params) => {
      await params.onStart({ progressJobId: JOB_ID })
      throw new Error('db gone')
    })
    await expect(processPaymentImportCommand.execute(input as never, makeCtx(progress) as never)).rejects.toThrow('db gone')
    expect(fail).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID, 'db gone')
    expect(progress.failJob).toHaveBeenCalledWith(JOB_ID, { errorMessage: 'db gone' }, expect.anything())
    expect(emitBillingEvent).not.toHaveBeenCalled()
  })
})

describe('billing.payments.import_retry', () => {
  const requeue = requeueFailedImport as jest.Mock
  const input = { tenantId: TENANT, organizationId: ORG, importId: IMPORT_ID }

  beforeEach(() => {
    requeue.mockResolvedValue({ importId: IMPORT_ID, fileName: 'bank.csv', rowCount: 1, status: 'queued', progressJobId: null })
  })

  it('puts the failed batch back to queued, opens a new progress job and enqueues it', async () => {
    const progress = makeProgress()
    const result = await retryPaymentImportCommand.execute(input as never, makeCtx(progress) as never)
    expect(result).toEqual({ ok: true, importId: IMPORT_ID, fileName: 'bank.csv', rowCount: 1, status: 'queued', progressJobId: JOB_ID })
    expect(requeue).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID)
    expect(progress.createJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'billing.payments.import', meta: { importId: IMPORT_ID } }),
      { tenantId: TENANT, organizationId: ORG, userId: USER },
    )
    expect(setPaymentImportProgressJob).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID, JOB_ID)
    expect(enqueue).toHaveBeenCalledWith({ importId: IMPORT_ID, progressJobId: JOB_ID, tenantId: TENANT, organizationId: ORG, userId: USER })
    expect(create).not.toHaveBeenCalled()
  })

  it('passes a 409 of the lib through and queues nothing', async () => {
    const progress = makeProgress()
    requeue.mockRejectedValueOnce(new CrudHttpError(409, { error: 'x', code: 'billing.payment_import.file_purged' }))
    await expect(retryPaymentImportCommand.execute(input as never, makeCtx(progress) as never)).rejects.toMatchObject({ status: 409 })
    expect(progress.createJob).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('answers 503 and fails the batch again when the queue is down (the file stays for the next retry)', async () => {
    const progress = makeProgress()
    enqueue.mockRejectedValueOnce(new Error('redis down'))
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(retryPaymentImportCommand.execute(input as never, makeCtx(progress) as never)).rejects.toMatchObject({ status: 503 })
    expect(fail).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID, expect.any(String))
  })

  it('fails the batch again (file kept) when the progress job cannot be opened, so it can be retried', async () => {
    const progress = makeProgress()
    progress.createJob.mockRejectedValueOnce(new Error('db busy'))
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(retryPaymentImportCommand.execute(input as never, makeCtx(progress) as never)).rejects.toMatchObject({
      status: 503,
      body: expect.objectContaining({ code: 'billing.payment_import.queue_unavailable' }),
    })
    expect(fail).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG }, IMPORT_ID, expect.any(String))
    expect(enqueue).not.toHaveBeenCalled()
    expect(progress.failJob).not.toHaveBeenCalled()
  })

  it('refuses an input without a uuid import id', async () => {
    await expect(
      retryPaymentImportCommand.execute({ ...input, importId: 'nope' } as never, makeCtx(makeProgress()) as never),
    ).rejects.toThrow()
    expect(requeue).not.toHaveBeenCalled()
  })
})
