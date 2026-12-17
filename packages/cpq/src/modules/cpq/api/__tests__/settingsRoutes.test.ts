/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, Phase 1:
 * `GET/PUT /api/cpq/settings` and `POST /api/cpq/inventory/status-schedule/run`.
 */
const register = jest.fn()
const inventoryService = { applyDueStatusChanges: jest.fn() }
let settingsRow: Record<string, unknown>
const em = {
  findOne: jest.fn(async () => settingsRow),
  execute: jest.fn(),
  flush: jest.fn(async () => undefined),
}
let schedulerInstalled = true
const ctx = {
  auth: { sub: 'user', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  em,
  translate: (_key: string, fallback?: string) => fallback ?? _key,
  container: {
    hasRegistration: (name: string) => schedulerInstalled && name === 'schedulerService',
    resolve: (name: string) => (name === 'schedulerService' ? { register } : inventoryService),
  },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))
jest.mock('../../lib/priceAdjustmentDefaults', () => ({ seedPriceAdjustmentDefaults: jest.fn() }))

import { GET, PUT, metadata as settingsMetadata, openApi as settingsOpenApi } from '../settings/route'
import { POST as runSchedule, metadata as runMetadata, openApi as runOpenApi } from '../inventory/status-schedule/run/route'
import { statusScheduleId } from '../../setup'

const put = (body: unknown) =>
  new Request('http://localhost/api/cpq/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const run = (body?: unknown) =>
  new Request('http://localhost/api/cpq/inventory/status-schedule/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

beforeEach(() => {
  jest.clearAllMocks()
  schedulerInstalled = true
  register.mockResolvedValue(undefined)
  settingsRow = {
    id: '33333333-3333-4333-8333-333333333333',
    tenantId: 'tenant',
    organizationId: 'org',
    allowFutureProcessingDates: false,
    statusScheduleTime: '00:15',
    updatedAt: new Date('2026-12-10T09:00:00Z'),
  }
  inventoryService.applyDueStatusChanges.mockResolvedValue({ subscriptions: 1, items: 2 })
})
beforeAll(() => { jest.useFakeTimers({ now: new Date('2026-12-10T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }) })
afterAll(() => { jest.useRealTimers() })

describe('route metadata and openApi', () => {
  it('guards each method with its feature', () => {
    expect(settingsMetadata).toEqual({
      GET: { requireAuth: true, requireFeatures: ['cpq.settings.view'] },
      PUT: { requireAuth: true, requireFeatures: ['cpq.settings.manage'] },
    })
    expect(runMetadata).toEqual({ POST: { requireAuth: true, requireFeatures: ['cpq.inventory.manage'] } })
  })

  it('documents the methods, bodies and the coded 422s', () => {
    expect(Object.keys(settingsOpenApi.methods).sort()).toEqual(['GET', 'PUT'])
    expect(settingsOpenApi.methods.PUT?.requestBody).toBeDefined()
    expect(settingsOpenApi.methods.PUT?.errors?.map((e) => e.status)).toContain(422)
    expect(settingsOpenApi.methods.PUT?.description).toContain('cpq.settings.schedule_rejected')
    expect(runOpenApi.methods.POST?.requestBody).toBeDefined()
    expect(runOpenApi.methods.POST?.errors?.map((e) => e.status)).toContain(422)
    expect(runOpenApi.methods.POST?.description).toContain('cpq.status_schedule.future_not_allowed')
  })
})

describe('GET /api/cpq/settings', () => {
  it('returns the settings and the scheduler capability', async () => {
    const res = await GET(new Request('http://localhost/api/cpq/settings'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      settings: { id: settingsRow.id, allowFutureProcessingDates: false, allowActivationBeforeOrderDate: false, statusScheduleTime: '00:15', subscriptionNaming: 'lines', updatedAt: '2026-12-10T09:00:00.000Z' },
      capabilities: { scheduler: true },
    })
  })
})

describe('PUT /api/cpq/settings', () => {
  it('moves the status schedule to the new time (same id) and saves', async () => {
    const res = await PUT(put({ statusScheduleTime: '05:15', allowFutureProcessingDates: true }))
    expect(res.status).toBe(200)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: statusScheduleId('org'), scheduleValue: '15 5 * * *' }))
    expect(em.flush).toHaveBeenCalled()
    expect((await res.json()).settings).toMatchObject({ statusScheduleTime: '05:15', allowFutureProcessingDates: true })
  })

  it('does not touch the schedule when the time is not sent', async () => {
    const res = await PUT(put({ allowFutureProcessingDates: true }))
    expect(res.status).toBe(200)
    expect(register).not.toHaveBeenCalled()
    expect(settingsRow.allowFutureProcessingDates).toBe(true)
  })

  it('saves the time without the scheduler module', async () => {
    schedulerInstalled = false
    const res = await PUT(put({ statusScheduleTime: '05:15' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ settings: { statusScheduleTime: '05:15' }, capabilities: { scheduler: false } })
  })

  it('refuses a malformed time with 400', async () => {
    const res = await PUT(put({ statusScheduleTime: '5:15' }))
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toContain('cpq.settings.errors.timeInvalid')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('answers 422 cpq.settings.schedule_rejected and saves nothing when the scheduler refuses', async () => {
    register.mockRejectedValue(new Error('active schedule limit reached'))
    const res = await PUT(put({ statusScheduleTime: '05:15' }))
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'cpq.settings.schedule_rejected', params: { time: '05:15' } })
    expect(em.flush).not.toHaveBeenCalled()
    expect(settingsRow.statusScheduleTime).toBe('00:15')
  })
})

describe('POST /api/cpq/inventory/status-schedule/run', () => {
  it('runs as of today without a body', async () => {
    const res = await runSchedule(run())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ asOfDate: '2026-12-10', subscriptions: 1, items: 2 })
    expect(inventoryService.applyDueStatusChanges).toHaveBeenCalledWith({ organizationId: 'org', tenantId: 'tenant' }, '2026-12-10')
  })

  it('runs as of a past day', async () => {
    const res = await runSchedule(run({ asOfDate: '2026-12-01' }))
    expect(res.status).toBe(200)
    expect(inventoryService.applyDueStatusChanges).toHaveBeenCalledWith(expect.anything(), '2026-12-01')
  })

  it('refuses a future day with 422 cpq.status_schedule.future_not_allowed', async () => {
    const res = await runSchedule(run({ asOfDate: '2027-01-06' }))
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'cpq.status_schedule.future_not_allowed', params: { date: '2027-01-06', today: '2026-12-10' } })
    expect(inventoryService.applyDueStatusChanges).not.toHaveBeenCalled()
  })

  it('runs a future day when allowFutureProcessingDates is on', async () => {
    settingsRow.allowFutureProcessingDates = true
    const res = await runSchedule(run({ asOfDate: '2027-01-06' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ asOfDate: '2027-01-06', subscriptions: 1, items: 2 })
  })

  it('refuses a malformed date with 400', async () => {
    const res = await runSchedule(run({ asOfDate: '06.01.2027' }))
    expect(res.status).toBe(400)
    expect(inventoryService.applyDueStatusChanges).not.toHaveBeenCalled()
  })
})
