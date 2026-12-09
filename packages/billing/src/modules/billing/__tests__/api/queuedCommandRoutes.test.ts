/**
 * Route handlers added or changed by the perf spec 2026-12-08:
 * `POST /api/billing/payments/import` (202, queued) and
 * `POST /api/billing/usage/bulk` (1 to 1,000 records) and
 * `POST /api/billing/payment-imports/{id}/retry` (202, queued again). The command bus is
 * mocked; the shared `runCommandRoute` runs for real.
 */

const execute = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'commandBus') return { execute }
      throw new Error(`unexpected ${name}`)
    },
  })),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'u-1', tenantId: 't-1', orgId: 'o-1' })),
}))
jest.mock('@open-mercato/shared/lib/auth/organizationScope', () => ({
  resolveActiveOrganizationId: jest.fn(() => 'o-1'),
  organizationScopeRequiredResponse: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => ({
  bridgeLegacyGuard: jest.fn(() => null),
  runMutationGuards: jest.fn(),
}))

import { POST as importPost, metadata as importMetadata } from '../../api/payments/import/route'
import { POST as bulkPost, metadata as bulkMetadata } from '../../api/usage/bulk/route'
import { POST as retryPost, metadata as retryMetadata } from '../../api/payment-imports/[id]/retry/route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BILLING_USAGE_BULK_MAX_RECORDS, PAYMENT_IMPORT_MAX_BYTES } from '../../data/validators'

const CSV = 'date,amount,currency,reference,payer_name,payer_account\n2026-11-20,100.00,PLN,INV/1,ACME,'

function jsonRequest(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

beforeEach(() => execute.mockReset())

describe('POST /api/billing/payments/import', () => {
  const url = 'http://localhost/api/billing/payments/import'
  const queued = { ok: true, importId: '0b5d7a0e-2c36-4c55-9a39-3e2a4f1d8a11', progressJobId: null, fileName: 'bank.csv', rowCount: 1, status: 'queued' }

  it('requires billing.payment.import', () => {
    expect(importMetadata.POST).toEqual({ requireAuth: true, requireFeatures: ['billing.payment.import'] })
  })

  it('answers 202 with the queued batch from the command', async () => {
    execute.mockResolvedValueOnce({ result: queued })
    const res = await importPost(jsonRequest(url, { fileName: 'bank.csv', content: CSV }))
    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toEqual(queued)
    const [commandId, { input }] = execute.mock.calls[0]
    expect(commandId).toBe('billing.payments.import')
    expect(input).toEqual({ fileName: 'bank.csv', content: CSV, tenantId: 't-1', organizationId: 'o-1' })
  })

  it('never passes enqueue from the body: an upload is always queued', async () => {
    execute.mockResolvedValueOnce({ result: queued })
    await importPost(jsonRequest(url, { fileName: 'bank.csv', content: CSV, enqueue: false }))
    expect(execute.mock.calls[0][1].input).not.toHaveProperty('enqueue')
  })

  it('answers 413 from the declared size without running the command', async () => {
    const res = await importPost(
      jsonRequest(url, { fileName: 'bank.csv', content: CSV }, { 'content-length': String(PAYMENT_IMPORT_MAX_BYTES + 64 * 1024 + 1) }),
    )
    expect(res.status).toBe(413)
    await expect(res.json()).resolves.toMatchObject({ code: 'billing.payment_import.too_large' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('answers 400 for a body without a file name', async () => {
    const res = await importPost(jsonRequest(url, { content: CSV }))
    expect(res.status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('POST /api/billing/usage/bulk', () => {
  const url = 'http://localhost/api/billing/usage/bulk'

  it('uses the single-create feature billing.usage.ingest', () => {
    expect(bulkMetadata.POST).toEqual({ requireAuth: true, requireFeatures: ['billing.usage.ingest'] })
  })

  it.each([0, BILLING_USAGE_BULK_MAX_RECORDS + 1])('answers 400 for %i records without running the command', async (n) => {
    const res = await bulkPost(jsonRequest(url, { records: Array.from({ length: n }, () => ({})) }))
    expect(res.status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  it('passes records through unparsed (each is validated by the command) and answers 200 with the per-record results', async () => {
    const result = { created: 0, deduplicated: 0, failed: 1, results: [{ index: 0, id: null, deduplicated: false, error: { code: 'invalid', message: 'x' } }] }
    execute.mockResolvedValueOnce({ result })
    const res = await bulkPost(jsonRequest(url, { records: [{ quantity: 'not a number' }] }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual(result)
    const [commandId, { input }] = execute.mock.calls[0]
    expect(commandId).toBe('billing.usage.bulk_create')
    expect(input).toEqual({ records: [{ quantity: 'not a number' }], tenantId: 't-1', organizationId: 'o-1' })
  })
})

describe('POST /api/billing/payment-imports/{id}/retry', () => {
  const IMPORT_ID = '0b5d7a0e-2c36-4c55-9a39-3e2a4f1d8a11'
  const url = `http://localhost/api/billing/payment-imports/${IMPORT_ID}/retry`
  const queued = { ok: true, importId: IMPORT_ID, progressJobId: null, fileName: 'bank.csv', rowCount: 1, status: 'queued' }
  const call = (id: string, body: unknown = {}) => retryPost(jsonRequest(url, body), { params: Promise.resolve({ id }) })

  it('requires billing.payment.import', () => {
    expect(retryMetadata.POST).toEqual({ requireAuth: true, requireFeatures: ['billing.payment.import'] })
  })

  it('answers 202 and passes only the path id and the scope to the command', async () => {
    execute.mockResolvedValueOnce({ result: queued })
    const res = await call(IMPORT_ID, { importId: 'ignored', tenantId: 'other' })
    expect(res.status).toBe(202)
    await expect(res.json()).resolves.toEqual(queued)
    const [commandId, { input }] = execute.mock.calls[0]
    expect(commandId).toBe('billing.payments.import_retry')
    expect(input).toEqual({ tenantId: 't-1', organizationId: 'o-1', importId: IMPORT_ID })
  })

  it('answers 404 for an id that is not a uuid, without running the command', async () => {
    const res = await call('nope')
    expect(res.status).toBe(404)
    expect(execute).not.toHaveBeenCalled()
  })

  it('passes the 409 of the command through', async () => {
    execute.mockRejectedValueOnce(new CrudHttpError(409, { error: 'gone', code: 'billing.payment_import.file_purged' }))
    const res = await call(IMPORT_ID)
    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toMatchObject({ code: 'billing.payment_import.file_purged' })
  })
})
