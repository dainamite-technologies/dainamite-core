/**
 * Daily purge of the stored CSV of failed or deleted payment imports (perf
 * spec 2026-12-08, follow-up). The lib does the UPDATE (tested in
 * `lib/paymentImport.test.ts`); the worker passes the job's tenant scope.
 */

jest.mock('../../lib/paymentImport', () => ({ purgeFailedImportFiles: jest.fn(async () => 0) }))

import handle, { metadata } from '../../workers/purge-payment-import-files'
import { purgeFailedImportFiles } from '../../lib/paymentImport'
import { PURGE_IMPORT_FILES_QUEUE } from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const purge = purgeFailedImportFiles as jest.Mock

function ctx() {
  const fork = { execute: jest.fn() }
  const em = { fork: jest.fn(() => fork) }
  return { resolve: jest.fn(() => em), em, fork }
}

beforeEach(() => purge.mockClear())

describe('purge-payment-import-files worker', () => {
  it('listens on its own queue, one job at a time', () => {
    expect(metadata).toEqual({ queue: PURGE_IMPORT_FILES_QUEUE, id: 'billing:purge-payment-import-files', concurrency: 1 })
  })

  it('purges the tenant of a scheduler job on a fork', async () => {
    const c = ctx()
    await handle({ payload: { scope: { tenantId: TENANT } } } as never, c as never)
    expect(purge).toHaveBeenCalledWith(c.fork, { tenantId: TENANT, organizationId: null })
  })

  it('narrows to one organization when the job names it', async () => {
    const c = ctx()
    await handle({ payload: { scope: { tenantId: TENANT, organizationId: ORG } } } as never, c as never)
    expect(purge).toHaveBeenCalledWith(c.fork, { tenantId: TENANT, organizationId: ORG })
  })

  it('purges every tenant for a job without a scope', async () => {
    const c = ctx()
    await handle({ payload: {} } as never, c as never)
    expect(purge).toHaveBeenCalledWith(c.fork, { tenantId: null, organizationId: null })
  })
})
