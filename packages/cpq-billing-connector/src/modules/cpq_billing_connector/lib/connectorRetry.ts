import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { Scope } from './billingApiClient'
import { describeSubscription } from './cpqSubscriptionState'

/**
 * The connector owns the retries of its CPQ event handlers.
 *
 * The connector's subscribers are persistent. A persistent subscriber that
 * throws leaves the event job unstamped, and the events worker then re-runs
 * EVERY persistent subscriber of that event (the wildcard workflow trigger,
 * business rules, webhooks), so a billing hiccup could start a workflow on
 * `cpq.subscription.activated` twice, and a permanent error would retry until
 * the event dead-letters (`.ai/lessons/framework.md`).
 *
 * Instead: each subscriber runs its handler inline inside a never-throw guard
 * (`runConnectorEvent`, which builds the request container too). On any
 * failure it enqueues one job on the connector's own
 * `cpq-billing-connector-retry` queue (event name, original payload,
 * attempt 1) and returns. The worker (`workers/connector-retry.ts`) re-runs
 * the same handler, picked by event name from one map
 * (`lib/connectorEventHandlers.ts`), and on failure re-enqueues itself with a
 * growing delay (1, 5, 15, 60 minutes). After the last attempt it logs an
 * error naming the subscription and what the operator should do, and returns
 * normally: the connector's retry budget is spent, so a queue-level retry
 * would only add noise and a dead letter.
 *
 * Every handler is idempotent after a partial failure (deterministic
 * `source_ref` keys, end dates that never move later, the account recorded
 * on the order setup before items are created). A retry runs minutes later,
 * so a handler can also declare a stale check: a retry whose change CPQ has
 * since overtaken (e.g. an activation retried after the subscription was
 * cancelled) is skipped with an error for the operator instead of writing an
 * older state over a newer one.
 */

const logger = createLogger('cpq_billing_connector')

export const CONNECTOR_RETRY_QUEUE = 'cpq-billing-connector-retry'

/** Delay before retry attempt N (index N - 1). Its length is the number of retry attempts. */
export const CONNECTOR_RETRY_DELAYS_MS: readonly number[] = [1, 5, 15, 60].map((minutes) => minutes * 60_000)

export const CONNECTOR_EVENTS = [
  'cpq.subscription.activated',
  'cpq.subscription.amended',
  'cpq.subscription.renewed',
  'cpq.subscription.cancelled',
  'cpq.subscription.terminated',
  'cpq.subscription.superseded',
  'cpq.subscription.merged',
  'cpq.subscription_item.status_changed',
] as const

export type ConnectorEventName = (typeof CONNECTOR_EVENTS)[number]

export type ConnectorRetryJob = {
  event: ConnectorEventName
  /** The event payload as CPQ emitted it. */
  payload: Record<string, unknown>
  /** 1 for the first retry job, counted up on each re-enqueue. */
  attempt: number
  /** ISO time the inline run started (before the first failure). */
  firstAttemptAt: string
  /**
   * What earlier attempts already wrote and the next attempt must reuse
   * (`ConnectorRunContext.state`), e.g. the id of a billing account the
   * failed run created. Carried from attempt to attempt.
   */
  state?: ConnectorRunState
}

/** Ids written by an attempt that a later attempt must reuse. String values only. */
export type ConnectorRunState = Record<string, string>

/** What a handler knows about the run it is in. */
export type ConnectorRunContext = {
  /** Set on a retry from the connector queue; absent on the inline run. */
  retry?: { attempt: number; firstAttemptAt: Date }
  /**
   * Shared across the attempts of one event: a handler records here what it
   * created before a later step can fail (e.g. `createdBillingAccountId`),
   * and a retry reads it back to reuse that row instead of creating another.
   * A key without a stable lookup in billing has no other way back.
   */
  state?: ConnectorRunState
}

export type ConnectorEventHandler<P> = {
  event: ConnectorEventName
  /** Does the billing work. Throws on failure. Must be idempotent after a partial failure. */
  apply: (container: AwilixContainer, payload: P, ctx: ConnectorRunContext) => Promise<void>
  /**
   * Worker side, before a retry: why the retry no longer applies (CPQ moved
   * on since the event), or `null` to go ahead. Best effort: an unreadable
   * CPQ state means "go ahead".
   */
  staleReason?: (container: AwilixContainer, payload: P) => Promise<string | null>
  /** The CPQ subscription the event is about (named in the operator log). */
  subscriptionIdOf?: (payload: P) => string | null
  /** What the operator does when the connector gives up or skips a stale retry. */
  operatorFix: string
}

/** A handler with its payload type erased, for the event map. */
export type AnyConnectorEventHandler = ConnectorEventHandler<never>

export type EnqueueConnectorRetry = (job: ConnectorRetryJob, delayMs: number) => Promise<void>

/** Enqueues on the connector retry queue (the runtime port). */
export const enqueueConnectorRetry: EnqueueConnectorRetry = async (job, delayMs) => {
  const { createModuleQueue } = await import('@open-mercato/queue')
  const queue = createModuleQueue<ConnectorRetryJob>(CONNECTOR_RETRY_QUEUE)
  try {
    await queue.enqueue(job, { delayMs })
  } finally {
    await queue.close()
  }
}

export type ConnectorRuntime = {
  createContainer: () => Promise<AwilixContainer>
  enqueue: EnqueueConnectorRetry
  now: () => Date
}

async function defaultCreateContainer(): Promise<AwilixContainer> {
  return (await createRequestContainer()) as unknown as AwilixContainer
}

export const defaultConnectorRuntime: ConnectorRuntime = {
  createContainer: defaultCreateContainer,
  enqueue: enqueueConnectorRetry,
  now: () => new Date(),
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object') {
    const record = err as { message?: unknown; error?: unknown }
    if (typeof record.message === 'string') return record.message
    if (typeof record.error === 'string') return record.error
  }
  return String(err)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function subscriptionIdOf(handler: AnyConnectorEventHandler, payload: Record<string, unknown>): string | null {
  if (handler.subscriptionIdOf) return handler.subscriptionIdOf(payload as never)
  return text(payload.subscriptionId)
}

function scopeOf(payload: Record<string, unknown>): Scope | null {
  const tenantId = text(payload.tenantId)
  const organizationId = text(payload.organizationId)
  return tenantId && organizationId ? { tenantId, organizationId } : null
}

/** Log fields that identify the event (ids only; the subscription label is added on give-up). */
function eventFields(event: ConnectorEventName, payload: Record<string, unknown>, subscriptionId: string | null) {
  return {
    event,
    tenantId: text(payload.tenantId),
    organizationId: text(payload.organizationId),
    subscriptionId,
    sourceOrderId: text(payload.sourceOrderId),
  }
}

export type ConnectorEventOutcome = 'applied' | 'retry_queued' | 'retry_enqueue_failed'

/**
 * Subscriber side: runs the handler inline; on any failure (container build
 * included) hands the event to the connector retry queue. Never throws.
 */
export async function runConnectorEvent<P>(
  handler: ConnectorEventHandler<P>,
  payload: P,
  runtime: ConnectorRuntime = defaultConnectorRuntime,
): Promise<ConnectorEventOutcome> {
  const startedAt = runtime.now()
  const state: ConnectorRunState = {}
  try {
    const container = await runtime.createContainer()
    await handler.apply(container, payload, { state })
    return 'applied'
  } catch (err) {
    const record = asRecord(payload)
    const subscriptionId = subscriptionIdOf(handler as unknown as AnyConnectorEventHandler, record)
    const job: ConnectorRetryJob = {
      event: handler.event,
      payload: record,
      attempt: 1,
      firstAttemptAt: startedAt.toISOString(),
      ...(Object.keys(state).length > 0 ? { state: { ...state } } : {}),
    }
    const delayMs = CONNECTOR_RETRY_DELAYS_MS[0]
    try {
      await runtime.enqueue(job, delayMs)
      logger.warn('CPQ event could not be applied to billing; retry queued on the connector retry queue', {
        ...eventFields(handler.event, record, subscriptionId),
        delayMs,
        error: errorMessage(err),
      })
      return 'retry_queued'
    } catch (enqueueErr) {
      logger.error(
        `CPQ event could not be applied to billing and its retry could not be queued. ${handler.operatorFix}`,
        {
          ...eventFields(handler.event, record, subscriptionId),
          error: errorMessage(err),
          enqueueError: errorMessage(enqueueErr),
        },
      )
      return 'retry_enqueue_failed'
    }
  }
}

function readState(value: unknown): ConnectorRunState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return entries.length > 0 ? Object.fromEntries(entries) : null
}

/** Reads a connector retry job; `null` when it is not one. */
export function readConnectorRetryJob(value: unknown): ConnectorRetryJob | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const event = (CONNECTOR_EVENTS as readonly string[]).includes(record.event as string) ? (record.event as ConnectorEventName) : null
  const payload = record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload) ? (record.payload as Record<string, unknown>) : null
  const attempt = typeof record.attempt === 'number' && Number.isInteger(record.attempt) && record.attempt > 0 ? record.attempt : null
  const firstAttemptAt = typeof record.firstAttemptAt === 'string' && !Number.isNaN(Date.parse(record.firstAttemptAt)) ? record.firstAttemptAt : null
  if (!event || !payload || !attempt || !firstAttemptAt) return null
  const state = readState(record.state)
  return { event, payload, attempt, firstAttemptAt, ...(state ? { state } : {}) }
}

export type ConnectorRetryResult =
  | { status: 'invalid' }
  | { status: 'stale'; attempt: number; reason: string }
  | { status: 'applied'; attempt: number }
  | { status: 'requeued'; attempt: number; delayMs: number }
  | { status: 'gave_up'; attempts: number }

export type ConnectorHandlerMap = Readonly<Record<ConnectorEventName, AnyConnectorEventHandler>>

async function subscriptionLabel(
  container: AwilixContainer | null,
  payload: Record<string, unknown>,
  subscriptionId: string | null,
): Promise<string> {
  const scope = scopeOf(payload)
  if (!subscriptionId) return 'unknown subscription'
  if (!container || !scope) return `subscription ${subscriptionId}`
  return describeSubscription(container, scope, subscriptionId)
}

/**
 * Worker side: one retry attempt. Never throws: on failure it re-enqueues
 * with the next delay, and after the last attempt logs an error naming the
 * subscription and the operator fix, then stops.
 */
export async function handleConnectorRetryJob(
  value: unknown,
  handlers: ConnectorHandlerMap,
  runtime: ConnectorRuntime = defaultConnectorRuntime,
): Promise<ConnectorRetryResult> {
  const job = readConnectorRetryJob(value)
  const handler = job ? handlers[job.event] : null
  if (!job || !handler) {
    logger.warn('Connector retry job with an invalid payload, skipped', { payload: value })
    return { status: 'invalid' }
  }
  const subscriptionId = subscriptionIdOf(handler, job.payload)
  const fields = eventFields(job.event, job.payload, subscriptionId)
  let container: AwilixContainer | null = null
  let failure: string
  const state: ConnectorRunState = { ...(job.state ?? {}) }
  try {
    container = await runtime.createContainer()
    const stale = handler.staleReason ? await handler.staleReason(container, job.payload as never) : null
    if (stale) {
      const label = await subscriptionLabel(container, job.payload, subscriptionId)
      logger.error(`Connector retry skipped for ${label}: ${stale} The event never reached billing. ${handler.operatorFix}`, {
        ...fields,
        subscription: label,
        attempt: job.attempt,
      })
      return { status: 'stale', attempt: job.attempt, reason: stale }
    }
    await handler.apply(container, job.payload as never, {
      retry: { attempt: job.attempt, firstAttemptAt: new Date(job.firstAttemptAt) },
      state,
    })
    logger.info('CPQ event applied to billing on retry', { ...fields, attempt: job.attempt })
    return { status: 'applied', attempt: job.attempt }
  } catch (err) {
    failure = errorMessage(err)
  }

  const nextDelay = CONNECTOR_RETRY_DELAYS_MS[job.attempt]
  if (nextDelay !== undefined) {
    try {
      // `state` starts as a copy of the job's and only grows.
      const hasState = Object.keys(state).length > 0
      await runtime.enqueue({ ...job, attempt: job.attempt + 1, ...(hasState ? { state } : {}) }, nextDelay)
      logger.warn('CPQ event failed again on retry; re-queued', { ...fields, attempt: job.attempt, delayMs: nextDelay, error: failure })
      return { status: 'requeued', attempt: job.attempt + 1, delayMs: nextDelay }
    } catch (enqueueErr) {
      failure = `${failure}; the next retry could not be queued: ${errorMessage(enqueueErr)}`
    }
  }

  const label = await subscriptionLabel(container, job.payload, subscriptionId)
  logger.error(
    `Connector gave up applying ${job.event} to billing for ${label} after ${job.attempt + 1} attempts. ${handler.operatorFix}`,
    { ...fields, subscription: label, error: failure, ...(Object.keys(state).length > 0 ? { written: state } : {}) },
  )
  return { status: 'gave_up', attempts: job.attempt + 1 }
}
