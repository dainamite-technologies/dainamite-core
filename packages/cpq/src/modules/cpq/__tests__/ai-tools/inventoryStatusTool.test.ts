/**
 * D6: `cpq.change_subscription_status`: approval guard, preview card, the
 * built request (parity with the route validator) and route features.
 */
import { createAiApiOperationRunner } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import { cpqSubscriptionStatusActionSchema } from '../../data/validators'
import { CPQ_WRITE_TOOLS } from '../../ai-agents'
import { FakeApi, SUBSCRIPTION_ID, getTool, makeCtx } from './harness'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner')
  return { ...actual, createAiApiOperationRunner: jest.fn() }
})

const mockedCreateRunner = jest.mocked(createAiApiOperationRunner)
const ITEM_ID = '77777777-7777-4777-8777-777777777777'
const approvedCtx = () => makeCtx({ approvedPendingActionId: 'pending-action-1' })

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  mockedCreateRunner.mockReset()
  mockedCreateRunner.mockImplementation(() => ({ run: api.run }) as unknown as ReturnType<typeof createAiApiOperationRunner>)
  api.on('GET', '/cpq/inventory/subscriptions', {
    id: SUBSCRIPTION_ID,
    code: 'SUB-1',
    name: 'Internet + Mobile',
    status: 'active',
    customerName: 'Acme Logistics',
    items: [{ id: 'root', name: 'Internet', status: 'active', children: [{ id: ITEM_ID, name: 'Mobile', status: 'active', children: [] }] }],
  })
})
beforeAll(() => { jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }) })
afterAll(() => { jest.useRealTimers() })

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/
const RAW = /\b(paused|suspended|grace|no_charge|today|active)\b|\d{4}-\d{2}-\d{2}/

describe('cpq.change_subscription_status', () => {
  const tool = () => getTool('cpq.change_subscription_status')

  it('is a destructive mutation allowlisted on the quoting assistant', () => {
    expect(tool().isMutation).toBe(true)
    expect(tool().isDestructive).toBe(true)
    expect(CPQ_WRITE_TOOLS).toContain('cpq.change_subscription_status')
  })

  it('refuses without an approved pending action', async () => {
    const input = tool().inputSchema.parse({ subscriptionId: SUBSCRIPTION_ID, action: 'suspend' })
    await expect(tool().handler(input, makeCtx())).rejects.toMatchObject({ code: 'mutation_not_approved' })
    expect(api.writes()).toHaveLength(0)
  })

  it('posts an item-level pause the route validator accepts', async () => {
    api.on('POST', '/cpq/inventory/subscriptions/actions', { subscription: { id: SUBSCRIPTION_ID }, subscriptionItemIds: [ITEM_ID] })
    const input = tool().inputSchema.parse({
      subscriptionId: SUBSCRIPTION_ID,
      subscriptionItemId: ITEM_ID,
      action: 'pause',
      fromDate: '2027-01-10',
      toDate: '2027-01-19',
      reason: 'Customer travelling',
    })
    await expect(tool().handler(input, approvedCtx())).resolves.toEqual({
      subscription: { id: SUBSCRIPTION_ID, name: 'Internet + Mobile', status: 'Active' },
      customer: 'Acme Logistics',
      action: 'Pause',
      effect: 'Changed now',
      fromDate: 'Jan 10, 2027',
      items: [{ id: ITEM_ID, name: 'Mobile', fromStatus: 'Active', toStatus: 'Active' }],
    })
    const [write] = api.writes()
    expect(write).toMatchObject({ method: 'POST', path: '/cpq/inventory/subscriptions/actions' })
    expect(write.body).toEqual({
      subscriptionId: SUBSCRIPTION_ID,
      subscriptionItemId: ITEM_ID,
      action: 'pause',
      fromDate: '2027-01-10',
      toDate: '2027-01-19',
      reason: 'Customer travelling',
    })
    expect(() => cpqSubscriptionStatusActionSchema.parse(write.body)).not.toThrow()
  })

  it('previews the item with names, labels and the concrete date (review #4)', async () => {
    const preview = await tool().loadBeforeRecord!(
      { subscriptionId: SUBSCRIPTION_ID, subscriptionItemId: ITEM_ID, action: 'suspend', chargeBehavior: 'no_charge' },
      makeCtx(),
    )
    expect(preview).toMatchObject({
      recordId: SUBSCRIPTION_ID,
      before: { customer: 'Acme Logistics', subscription: 'Internet + Mobile', items: '1: Mobile', status: 'Active' },
      after: { items: '1: Mobile', status: 'Suspended', chargeBehavior: 'No charge for these days', fromDate: 'Dec 1, 2026' },
    })
    expect((preview as { display: { fieldLabels: Record<string, string> } }).display.fieldLabels).toMatchObject({ customer: 'Customer', items: 'Items affected' })
    const shown = JSON.stringify([(preview as { before: unknown }).before, (preview as { after: unknown }).after])
    expect(shown).not.toMatch(UUID)
    expect(shown).not.toMatch(RAW)
  })

  it('a whole-subscription pause lists and counts the items, applies the no-charge default and marks a future date as scheduled', async () => {
    const preview = await tool().loadBeforeRecord!({ subscriptionId: SUBSCRIPTION_ID, action: 'pause', fromDate: '2027-02-01' }, makeCtx())
    expect(preview).toMatchObject({
      after: {
        items: '2: Internet, Mobile',
        chargeBehavior: 'No charge for these days',
        status: 'Paused from Feb 1, 2027 (scheduled; the status stays until then)',
        toDate: 'Open-ended',
      },
    })
  })

  it('sends a reason code and an opt-in resume the route validator accepts (Walix L3, L4)', async () => {
    api.on('POST', '/cpq/inventory/subscriptions/actions', { subscription: { id: SUBSCRIPTION_ID }, subscriptionItemIds: [ITEM_ID], effect: 'now' })
    const input = tool().inputSchema.parse({
      subscriptionId: SUBSCRIPTION_ID,
      subscriptionItemId: ITEM_ID,
      action: 'resume',
      reason: 'Balance topped up',
      reasonCode: 'prepaid.topped_up',
      keepLaterStops: true,
    })
    await tool().handler(input, approvedCtx())
    const [write] = api.writes()
    expect(write.body).toEqual({
      subscriptionId: SUBSCRIPTION_ID,
      subscriptionItemId: ITEM_ID,
      action: 'resume',
      reason: 'Balance topped up',
      reasonCode: 'prepaid.topped_up',
      keepLaterStops: true,
    })
    expect(() => cpqSubscriptionStatusActionSchema.parse(write.body)).not.toThrow()
  })

  it('never sends keepLaterStops on another action', async () => {
    api.on('POST', '/cpq/inventory/subscriptions/actions', { subscription: { id: SUBSCRIPTION_ID }, subscriptionItemIds: [ITEM_ID] })
    const input = tool().inputSchema.parse({ subscriptionId: SUBSCRIPTION_ID, subscriptionItemId: ITEM_ID, action: 'pause', keepLaterStops: true })
    await tool().handler(input, approvedCtx())
    expect(api.writes()[0].body).not.toHaveProperty('keepLaterStops')
  })

  it('previews the reason code and the kept later stops', async () => {
    const preview = await tool().loadBeforeRecord!(
      { subscriptionId: SUBSCRIPTION_ID, subscriptionItemId: ITEM_ID, action: 'resume', reason: 'Balance topped up', reasonCode: 'prepaid.topped_up', keepLaterStops: true },
      makeCtx(),
    )
    expect(preview).toMatchObject({
      after: { status: 'Active; the stops scheduled after Dec 1, 2026 stay', reason: 'Balance topped up (prepaid.topped_up)' },
    })
  })

  it('refuses a malformed reason code', () => {
    expect(() => tool().inputSchema.parse({ subscriptionId: SUBSCRIPTION_ID, action: 'pause', reasonCode: 'not a code' })).toThrow()
  })

  it('rejects unknown fields (strict input)', () => {
    expect(() => tool().inputSchema.parse({ subscriptionId: SUBSCRIPTION_ID, action: 'pause', status: 'paused' })).toThrow()
  })
})
