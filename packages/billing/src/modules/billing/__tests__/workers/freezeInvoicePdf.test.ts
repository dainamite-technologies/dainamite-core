/**
 * The PDF freeze worker (perf spec 2026-12-08, Phase 7): `billing.invoices.post`
 * enqueues one job per posted document; the worker freezes its PDF, idempotently.
 */

jest.mock('../../lib/pdf/invoicePdf', () => ({
  freezeInvoicePdf: jest.fn(async () => ({ attachmentId: 'att-1', bytes: new Uint8Array([1]) })),
}))

import handle, { metadata } from '../../workers/freeze-invoice-pdf'
import { freezeInvoicePdf } from '../../lib/pdf/invoicePdf'
import { handleFreezeInvoicePdfJob, queueInvoicePdfFreeze } from '../../lib/pdf/freezeQueue'
import { FREEZE_INVOICE_PDF_QUEUE } from '../../lib/billingSchedules'
import { BillingInvoice } from '../../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'

// The module logger is cached per namespace: spy on the instance the code uses.
const logError = jest.spyOn(createLogger('billing'), 'error').mockImplementation(() => undefined)

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const job = { tenantId: TENANT, organizationId: ORG, invoiceId: INVOICE_ID }

function invoice(overrides: Record<string, unknown> = {}) {
  return { id: INVOICE_ID, tenantId: TENANT, organizationId: ORG, status: 'posted', testRun: false, pdfAttachmentId: null, ...overrides }
}

function createEm(row: Record<string, unknown> | null) {
  const forked = { findOne: jest.fn(async () => row) }
  const em = { fork: jest.fn(() => forked) }
  return { em, forked }
}

const freeze = freezeInvoicePdf as jest.MockedFunction<typeof freezeInvoicePdf>

beforeEach(() => jest.clearAllMocks())

describe('billing:freeze-invoice-pdf worker', () => {
  it('listens on its own queue, two jobs at a time, outside the scheduler kind map', () => {
    expect(metadata).toEqual({ queue: FREEZE_INVOICE_PDF_QUEUE, id: 'billing:freeze-invoice-pdf', concurrency: 2 })
    expect(FREEZE_INVOICE_PDF_QUEUE).toBe('billing-freeze-invoice-pdf')
  })

  it('freezes a posted document on a fork of the job EntityManager, scoped to the job', async () => {
    const row = invoice()
    const { em, forked } = createEm(row)
    await handle({ id: 'j-1', payload: job, createdAt: '' } as never, { resolve: () => em } as never)
    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(forked.findOne).toHaveBeenCalledWith(BillingInvoice, {
      id: INVOICE_ID,
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
    })
    expect(freeze).toHaveBeenCalledWith(forked, row, {})
  })

  it.each([
    ['already frozen', invoice({ pdfAttachmentId: 'att-0' }), 'already_frozen'],
    ['a draft', invoice({ status: 'draft' }), 'not_posted'],
    ['a test document', invoice({ testRun: true }), 'not_posted'],
    ['deleted or missing', null, 'not_found'],
  ])('is a no-op for a document %s', async (_label, row, outcome) => {
    const { forked } = createEm(row)
    await expect(handleFreezeInvoicePdfJob(forked as never, job)).resolves.toBe(outcome)
    expect(freeze).not.toHaveBeenCalled()
  })

  it('skips a job without scope or invoice id, without reading anything', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { em, forked } = createEm(invoice())
    await handle({ id: 'j-2', payload: { invoiceId: INVOICE_ID }, createdAt: '' } as never, { resolve: () => em } as never)
    expect(forked.findOne).not.toHaveBeenCalled()
    expect(freeze).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped'))
    warn.mockRestore()
  })

  it('a render or storage failure throws so the queue retries the job', async () => {
    freeze.mockRejectedValueOnce(new Error('storage down'))
    const { em } = createEm(invoice())
    await expect(handle({ id: 'j-3', payload: job, createdAt: '' } as never, { resolve: () => em } as never)).rejects.toThrow(
      'storage down',
    )
  })
})

describe('queueInvoicePdfFreeze', () => {
  it('hands the job to the queue port', async () => {
    const enqueue = jest.fn(async () => undefined)
    await expect(queueInvoicePdfFreeze(job, enqueue)).resolves.toBe(true)
    expect(enqueue).toHaveBeenCalledWith(job)
  })

  it('never throws: an enqueue failure is logged and reported', async () => {
    const enqueue = jest.fn(async () => {
      throw new Error('redis down')
    })
    await expect(queueInvoicePdfFreeze(job, enqueue)).resolves.toBe(false)
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('could not be queued'), {
      invoiceId: INVOICE_ID,
      err: expect.any(Error),
    })
  })
})
