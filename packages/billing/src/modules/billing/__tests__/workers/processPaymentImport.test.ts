/**
 * `workers/process-payment-import.ts` (perf spec 2026-12-08, Phase 3b): the
 * worker validates the payload and runs `billing.payments.import_process`
 * through the command bus with the job's trusted scope.
 */
const execute = jest.fn(async () => ({ result: { status: 'completed' } }))
const requestContainer = { resolve: jest.fn((name: string) => (name === 'commandBus' ? { execute } : undefined)) }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => requestContainer),
}))

import handle, { metadata } from '../../workers/process-payment-import'
import { PAYMENT_IMPORT_QUEUE } from '../../lib/paymentImport'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const IMPORT_ID = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

beforeEach(() => jest.clearAllMocks())

describe('process-payment-import worker', () => {
  it('listens on the payment import queue, one job at a time', () => {
    expect(metadata).toMatchObject({ queue: PAYMENT_IMPORT_QUEUE, id: 'billing:process-payment-import', concurrency: 1 })
  })

  it('runs the processing command with the job scope', async () => {
    await handle({ payload: { importId: IMPORT_ID, tenantId: TENANT, organizationId: ORG, progressJobId: null, userId: USER } } as never, {} as never)
    expect(execute).toHaveBeenCalledTimes(1)
    const [commandId, { input, ctx }] = execute.mock.calls[0] as unknown as [string, { input: unknown; ctx: Record<string, unknown> }]
    expect(commandId).toBe('billing.payments.import_process')
    expect(input).toEqual({ importId: IMPORT_ID, tenantId: TENANT, organizationId: ORG })
    expect(ctx).toMatchObject({
      auth: { sub: USER, tenantId: TENANT, orgId: ORG, isSuperAdmin: false },
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    })
  })

  it('skips a payload without an import id or scope', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    await handle({ payload: { importId: IMPORT_ID } } as never, {} as never)
    expect(execute).not.toHaveBeenCalled()
  })

  it('lets a command failure propagate, so the queue retries the job', async () => {
    execute.mockRejectedValueOnce(new Error('db gone'))
    await expect(
      handle({ payload: { importId: IMPORT_ID, tenantId: TENANT, organizationId: ORG } } as never, {} as never),
    ).rejects.toThrow('db gone')
  })
})
