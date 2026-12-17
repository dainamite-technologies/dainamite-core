/**
 * Batch PDF freeze enqueue for the bulk post of a run's drafts (perf spec
 * 2026-12-08, Phase 11): one queue (one Redis connection) per batch.
 */
const enqueue = jest.fn<Promise<void>, [unknown]>(async () => undefined)
const close = jest.fn<Promise<void>, []>(async () => undefined)
const createModuleQueue = jest.fn((_name: string) => ({ enqueue, close }))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: (name: string) => createModuleQueue(name),
}))


import { queueInvoicePdfFreezes } from '../../../lib/pdf/freezeQueue'
import { FREEZE_INVOICE_PDF_QUEUE } from '../../../lib/billingSchedules'
import { createLogger } from '@open-mercato/shared/lib/logger'

// The module logger is cached per namespace: spy on the instance the code uses.
const logError = jest.spyOn(createLogger('billing'), 'error').mockImplementation(() => undefined)

const job = (invoiceId: string) => ({ tenantId: 't-1', organizationId: 'o-1', invoiceId })

describe('queueInvoicePdfFreezes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    enqueue.mockImplementation(async () => undefined)
    close.mockImplementation(async () => undefined)
    createModuleQueue.mockImplementation(() => ({ enqueue, close }))
  })

  it('opens one queue for the whole batch, enqueues every job in order and closes it once', async () => {
    const jobs = [job('inv-1'), job('inv-2'), job('inv-3')]
    await expect(queueInvoicePdfFreezes(jobs)).resolves.toBe(3)
    expect(createModuleQueue).toHaveBeenCalledTimes(1)
    expect(createModuleQueue).toHaveBeenCalledWith(FREEZE_INVOICE_PDF_QUEUE)
    expect(enqueue.mock.calls.map(([j]) => j)).toEqual(jobs)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('opens no queue for an empty batch', async () => {
    await expect(queueInvoicePdfFreezes([])).resolves.toBe(0)
    expect(createModuleQueue).not.toHaveBeenCalled()
  })

  it('logs a job that could not be queued, carries on with the rest and does not count it', async () => {
    enqueue.mockImplementation(async (j) => {
      if ((j as { invoiceId: string }).invoiceId === 'inv-2') throw new Error('redis hiccup')
    })
    await expect(queueInvoicePdfFreezes([job('inv-1'), job('inv-2'), job('inv-3')])).resolves.toBe(2)
    expect(enqueue).toHaveBeenCalledTimes(3)
    expect(close).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError.mock.calls[0][1]).toMatchObject({ invoiceId: 'inv-2' })
  })

  it('never throws when the queue cannot be created', async () => {
    createModuleQueue.mockImplementation(() => {
      throw new Error('no redis')
    })
    await expect(queueInvoicePdfFreezes([job('inv-1')])).resolves.toBe(0)
    expect(logError).toHaveBeenCalledTimes(1)
  })

  it('never throws when closing the queue fails, and still reports the jobs queued', async () => {
    close.mockImplementation(async () => {
      throw new Error('close failed')
    })
    await expect(queueInvoicePdfFreezes([job('inv-1'), job('inv-2')])).resolves.toBe(2)
    expect(logError).toHaveBeenCalledTimes(1)
  })
})
