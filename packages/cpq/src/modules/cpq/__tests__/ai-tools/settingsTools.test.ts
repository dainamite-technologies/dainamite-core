/**
 * Spec 2026-12-10 Phase 1: approval cards of `cpq.update_settings` and
 * `cpq.run_status_schedule`, and their place on the quoting assistant.
 */
import { createAiApiOperationRunner } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import { CPQ_READ_TOOLS, CPQ_WRITE_TOOLS } from '../../ai-agents'
import { FakeApi, ORG_ID, getTool, makeCtx } from './harness'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner')
  return { ...actual, createAiApiOperationRunner: jest.fn() }
})

const mockedCreateRunner = jest.mocked(createAiApiOperationRunner)
const SETTINGS_ID = '77777777-7777-4777-8777-777777777777'

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  mockedCreateRunner.mockReset()
  mockedCreateRunner.mockImplementation(() => ({ run: api.run }) as unknown as ReturnType<typeof createAiApiOperationRunner>)
  api.on('GET', '/cpq/settings', {
    settings: { id: SETTINGS_ID, allowFutureProcessingDates: false, statusScheduleTime: '00:15', updatedAt: '2026-12-10T09:00:00.000Z' },
    capabilities: { scheduler: true },
  })
})
beforeAll(() => { jest.useFakeTimers({ now: new Date('2026-12-10T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }) })
afterAll(() => { jest.useRealTimers() })

describe('allowlist', () => {
  it('puts the read on the read list and the writes on the write list', () => {
    expect(CPQ_READ_TOOLS).toContain('cpq.get_settings')
    expect(CPQ_WRITE_TOOLS).toEqual(expect.arrayContaining(['cpq.update_settings', 'cpq.run_status_schedule']))
    expect(getTool('cpq.update_settings').isDestructive).toBe(true)
    expect(getTool('cpq.run_status_schedule').isDestructive).toBe(true)
  })
})

describe('cpq.update_settings approval card', () => {
  it('shows only the changed settings, keyed to the settings row and its version', async () => {
    const tool = getTool('cpq.update_settings')
    const card = await tool.loadBeforeRecord!({ statusScheduleTime: '05:15', allowFutureProcessingDates: true }, makeCtx())
    expect(card).toMatchObject({
      recordId: SETTINGS_ID,
      entityType: 'cpq:cpq_settings',
      recordVersion: '2026-12-10T09:00:00.000Z',
      before: { statusScheduleTime: '00:15', allowFutureProcessingDates: false },
      after: { statusScheduleTime: '05:15', allowFutureProcessingDates: true },
      display: { fieldLabels: { statusScheduleTime: 'Daily run time (UTC)', allowFutureProcessingDates: 'Allow processing dates after today' } },
    })
  })

  it('sends only the fields given', async () => {
    api.on('PUT', '/cpq/settings', { settings: { id: SETTINGS_ID, allowFutureProcessingDates: true, statusScheduleTime: '00:15' }, capabilities: { scheduler: true } })
    const tool = getTool('cpq.update_settings')
    await tool.handler(tool.inputSchema.parse({ allowFutureProcessingDates: true }), makeCtx({ approvedPendingActionId: 'pa-1' }))
    expect(api.writes()).toEqual([expect.objectContaining({ method: 'PUT', path: '/cpq/settings', body: { allowFutureProcessingDates: true } })])
  })
})

describe('cpq.run_status_schedule approval card', () => {
  it('names the day the run is made as of, for people', async () => {
    const tool = getTool('cpq.run_status_schedule')
    const card = await tool.loadBeforeRecord!({ asOfDate: '2027-01-06' }, makeCtx())
    expect(card).toMatchObject({ recordId: ORG_ID, before: { asOfDate: null }, after: { asOfDate: 'Jan 6, 2027' } })
    const today = await tool.loadBeforeRecord!({}, makeCtx())
    expect(today).toMatchObject({ after: { asOfDate: 'Dec 10, 2026' } })
  })

  it('posts an empty body for today', async () => {
    api.on('POST', '/cpq/inventory/status-schedule/run', { asOfDate: '2026-12-10', subscriptions: 0, items: 0 })
    const tool = getTool('cpq.run_status_schedule')
    await expect(tool.handler(tool.inputSchema.parse({}), makeCtx({ approvedPendingActionId: 'pa-1' }))).resolves.toEqual({
      asOfDate: '2026-12-10',
      subscriptions: 0,
      items: 0,
    })
    expect(api.writes()[0].body).toEqual({})
  })
})
