/**
 * The connector owns the retries of its CPQ event handlers: a subscriber
 * never throws (a throw re-runs every persistent subscriber of the event),
 * the `cpq-billing-connector-retry` worker retries with growing delays,
 * skips a retry CPQ has overtaken, and gives up with an error that names
 * the subscription.
 */

import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CONNECTOR_EVENTS,
  CONNECTOR_RETRY_DELAYS_MS,
  CONNECTOR_RETRY_QUEUE,
  handleConnectorRetryJob,
  readConnectorRetryJob,
  runConnectorEvent,
  type AnyConnectorEventHandler,
  type ConnectorEventHandler,
  type ConnectorHandlerMap,
  type ConnectorRetryJob,
  type ConnectorRunContext,
  type ConnectorRuntime,
} from '../../lib/connectorRetry'
import { CONNECTOR_EVENT_HANDLERS } from '../../lib/connectorEventHandlers'
import { metadata as workerMetadata } from '../../workers/connector-retry'

type Payload = { tenantId: string; organizationId: string; subscriptionId: string; sourceOrderId?: string }

const payload: Payload = { tenantId: 't-1', organizationId: 'o-1', subscriptionId: 'sub-1', sourceOrderId: 'order-1' }
const NOW = new Date('2026-12-02T10:00:00.000Z')

const getSubscription = jest.fn()
const container = {
  resolve: (name: string) => {
    if (name === 'cpqInventoryService') return { getSubscription }
    throw new Error(`unexpected resolve ${name}`)
  },
} as unknown as AwilixContainer

const apply = jest.fn<Promise<void>, [AwilixContainer, Payload, ConnectorRunContext]>()
const staleReason = jest.fn<Promise<string | null>, [AwilixContainer, Payload]>()
const handler: ConnectorEventHandler<Payload> = {
  event: 'cpq.subscription.activated',
  apply,
  staleReason,
  operatorFix: 'Create the items by hand.',
}
const handlers = { ...CONNECTOR_EVENT_HANDLERS, 'cpq.subscription.activated': handler as unknown as AnyConnectorEventHandler } as ConnectorHandlerMap

const enqueue = jest.fn<Promise<void>, [ConnectorRetryJob, number]>()
const createContainer = jest.fn(async () => container)
const runtime: ConnectorRuntime = { createContainer, enqueue, now: () => NOW }

const logger = createLogger('cpq_billing_connector')
let warn: jest.SpyInstance
let error: jest.SpyInstance
let info: jest.SpyInstance

beforeEach(() => {
  apply.mockReset().mockResolvedValue(undefined)
  staleReason.mockReset().mockResolvedValue(null)
  enqueue.mockReset().mockResolvedValue(undefined)
  createContainer.mockReset().mockResolvedValue(container)
  getSubscription.mockReset().mockResolvedValue({ id: 'sub-1', code: 'SUB-0042', name: 'Acme Cloud', status: 'active' })
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  error = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  info = jest.spyOn(logger, 'info').mockImplementation(() => undefined)
})

afterEach(() => {
  warn.mockRestore()
  error.mockRestore()
  info.mockRestore()
})

function job(overrides: Partial<ConnectorRetryJob> = {}): ConnectorRetryJob {
  return { event: 'cpq.subscription.activated', payload, attempt: 1, firstAttemptAt: NOW.toISOString(), ...overrides }
}

describe('retry schedule and wiring', () => {
  it('retries after 1, 5, 15 and 60 minutes', () => {
    expect(CONNECTOR_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000, 3_600_000])
  })

  it('has one handler per connector event, keyed by its own event name', () => {
    expect(Object.keys(CONNECTOR_EVENT_HANDLERS).sort()).toEqual([...CONNECTOR_EVENTS].sort())
    for (const [event, entry] of Object.entries(CONNECTOR_EVENT_HANDLERS)) expect(entry.event).toBe(event)
  })

  it('the worker listens on the connector queue, owned by the module, one job at a time', () => {
    expect(workerMetadata).toEqual({ queue: CONNECTOR_RETRY_QUEUE, id: 'cpq_billing_connector:retry-event', concurrency: 1 })
    expect(CONNECTOR_RETRY_QUEUE).toBe('cpq-billing-connector-retry')
  })
})

describe('runConnectorEvent (subscriber side)', () => {
  it('applies inline and queues nothing on success', async () => {
    await expect(runConnectorEvent(handler, payload, runtime)).resolves.toBe('applied')
    expect(apply).toHaveBeenCalledWith(container, payload, {})
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('a failing handler is not thrown: attempt 1 is queued after the first delay with the original payload', async () => {
    apply.mockRejectedValue(new Error('billing down'))
    await expect(runConnectorEvent(handler, payload, runtime)).resolves.toBe('retry_queued')
    expect(enqueue).toHaveBeenCalledWith(
      { event: 'cpq.subscription.activated', payload, attempt: 1, firstAttemptAt: NOW.toISOString() },
      60_000,
    )
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/retry queued/), expect.objectContaining({ subscriptionId: 'sub-1', error: 'billing down' }))
  })

  it('a container that cannot be built counts as a failure and queues the retry', async () => {
    createContainer.mockRejectedValue(new Error('no db'))
    await expect(runConnectorEvent(handler, payload, runtime)).resolves.toBe('retry_queued')
    expect(apply).not.toHaveBeenCalled()
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('a failed enqueue is logged as an error with the operator fix, never thrown', async () => {
    apply.mockRejectedValue({ status: 500, error: 'boom' })
    enqueue.mockRejectedValue(new Error('redis down'))
    await expect(runConnectorEvent(handler, payload, runtime)).resolves.toBe('retry_enqueue_failed')
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain('Create the items by hand.')
    expect(error.mock.calls[0][1]).toMatchObject({ subscriptionId: 'sub-1', error: 'boom', enqueueError: 'redis down' })
  })
})

describe('readConnectorRetryJob', () => {
  it('accepts a well-formed job and rejects anything else', () => {
    expect(readConnectorRetryJob(job())).toEqual(job())
    expect(readConnectorRetryJob({ ...job(), event: 'cpq.quote.created' })).toBeNull()
    expect(readConnectorRetryJob({ ...job(), attempt: 0 })).toBeNull()
    expect(readConnectorRetryJob({ ...job(), payload: null })).toBeNull()
    expect(readConnectorRetryJob({ ...job(), payload: [] })).toBeNull()
    expect(readConnectorRetryJob({ ...job(), firstAttemptAt: 'yesterday' })).toBeNull()
    expect(readConnectorRetryJob(null)).toBeNull()
  })
})

describe('handleConnectorRetryJob (worker side)', () => {
  it('re-runs the same handler with the retry context and queues nothing on success', async () => {
    await expect(handleConnectorRetryJob(job({ attempt: 3 }), handlers, runtime)).resolves.toEqual({ status: 'applied', attempt: 3 })
    expect(apply).toHaveBeenCalledWith(container, payload, { retry: { attempt: 3, firstAttemptAt: NOW } })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it.each([
    [1, 300_000],
    [2, 900_000],
    [3, 3_600_000],
  ])('attempt %i fails: re-queued as the next attempt after %i ms', async (attempt, delay) => {
    apply.mockRejectedValue(new Error('still down'))
    await expect(handleConnectorRetryJob(job({ attempt }), handlers, runtime)).resolves.toEqual({ status: 'requeued', attempt: attempt + 1, delayMs: delay })
    expect(enqueue).toHaveBeenCalledWith(job({ attempt: attempt + 1 }), delay)
    expect(error).not.toHaveBeenCalled()
  })

  it('gives up after the last attempt with an error naming the subscription by code and name, never thrown', async () => {
    apply.mockRejectedValue(new Error('still down'))
    await expect(handleConnectorRetryJob(job({ attempt: 4 }), handlers, runtime)).resolves.toEqual({ status: 'gave_up', attempts: 5 })
    expect(enqueue).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain('subscription SUB-0042 (Acme Cloud)')
    expect(error.mock.calls[0][0]).toContain('Create the items by hand.')
    expect(error.mock.calls[0][1]).toMatchObject({ subscriptionId: 'sub-1', error: 'still down' })
  })

  it('gives up when the next retry cannot be queued', async () => {
    apply.mockRejectedValue(new Error('still down'))
    enqueue.mockRejectedValue(new Error('redis down'))
    await expect(handleConnectorRetryJob(job({ attempt: 2 }), handlers, runtime)).resolves.toEqual({ status: 'gave_up', attempts: 3 })
    expect(error.mock.calls[0][1].error).toContain('redis down')
  })

  it('names the subscription by id when CPQ cannot be read', async () => {
    apply.mockRejectedValue(new Error('still down'))
    getSubscription.mockRejectedValue(new Error('cpq down'))
    await handleConnectorRetryJob(job({ attempt: 4 }), handlers, runtime)
    expect(error.mock.calls[0][0]).toContain('subscription sub-1')
  })

  it('a container that cannot be built counts as a failed attempt', async () => {
    createContainer.mockRejectedValue(new Error('no db'))
    await expect(handleConnectorRetryJob(job({ attempt: 1 }), handlers, runtime)).resolves.toEqual({ status: 'requeued', attempt: 2, delayMs: 300_000 })
  })

  it('skips a stale retry without writing, with an error for the operator', async () => {
    staleReason.mockResolvedValue('the subscription is terminated in CPQ since the event.')
    await expect(handleConnectorRetryJob(job({ attempt: 2 }), handlers, runtime)).resolves.toEqual({
      status: 'stale',
      attempt: 2,
      reason: 'the subscription is terminated in CPQ since the event.',
    })
    expect(apply).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
    expect(error.mock.calls[0][0]).toMatch(/SUB-0042 \(Acme Cloud\): the subscription is terminated/)
  })

  it('a stale check that throws is a failed attempt, not a skip', async () => {
    staleReason.mockRejectedValue(new Error('cpq timeout'))
    await expect(handleConnectorRetryJob(job({ attempt: 1 }), handlers, runtime)).resolves.toMatchObject({ status: 'requeued' })
    expect(apply).not.toHaveBeenCalled()
  })

  it('skips an invalid job', async () => {
    await expect(handleConnectorRetryJob({ event: 'nope' }, handlers, runtime)).resolves.toEqual({ status: 'invalid' })
    expect(apply).not.toHaveBeenCalled()
  })
})
