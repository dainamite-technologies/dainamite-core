/**
 * Connector subscribers and the retry queue: every subscriber never throws
 * and hands a failure to `cpq-billing-connector-retry`; the handlers are safe
 * to re-run after a partial failure; a late retry never writes an older
 * state over a newer one (stale checks, events that wait for the activation
 * or the merge).
 */

const queueEnqueue = jest.fn()
const queueClose = jest.fn()
const createModuleQueue = jest.fn(() => ({ enqueue: queueEnqueue, close: queueClose }))
jest.mock('@open-mercato/queue', () => ({ createModuleQueue }))

const createRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer }))

const billing = {
  findAccountById: jest.fn(),
  findCandidateAccounts: jest.fn(),
  findAccountByCustomer: jest.fn(),
  createAccount: jest.fn(),
  findItemsBySubscription: jest.fn(),
  findItemsBySubscriptionItem: jest.fn(),
  bulkCreateItems: jest.fn(),
  updateItem: jest.fn(),
  findStatusPeriods: jest.fn(),
  createStatusPeriod: jest.fn(),
  updateStatusPeriod: jest.fn(),
  deleteStatusPeriod: jest.fn(),
}
jest.mock('../../lib/billingApiClient', () => ({ BillingApiClient: jest.fn().mockImplementation(() => billing) }))

import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { handleConnectorRetryJob, type ConnectorRuntime } from '../../lib/connectorRetry'
import { CONNECTOR_EVENT_HANDLERS } from '../../lib/connectorEventHandlers'
import { SubscriptionNotInBillingError, arcRetryStaleReason } from '../../lib/arcRetry'
import { itemsStillHoldStop } from '../../lib/cpqSubscriptionState'
import handleActivated, { activationStaleReason, applySubscriptionActivated, type ActivatedPayload } from '../../subscribers/cpq-subscription-activated'
import handleAmended, { applySubscriptionAmended } from '../../subscribers/cpq-subscription-amended'
import handleRenewed, { applySubscriptionRenewed } from '../../subscribers/cpq-subscription-renewed'
import handleCancelled from '../../subscribers/cpq-subscription-cancelled'
import handleTerminated from '../../subscribers/cpq-subscription-terminated'
import handleSuperseded, { MergeNotInBillingError, applySubscriptionSuperseded } from '../../subscribers/cpq-subscription-superseded'
import handleMerged, { applySubscriptionMerged } from '../../subscribers/cpq-subscription-merged'
import handleStatusChanged, { statusRetryStaleReason, type StatusChangedPayload } from '../../subscribers/cpq-subscription-item-status-changed'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const findSetup = jest.fn()
const markApplied = jest.fn()
const getSubscription = jest.fn()
const listChangeLog = jest.fn()
const listAssets = jest.fn()
const getOrder = jest.fn()

const container = {
  resolve: (name: string) => {
    if (name === 'cpqBillingOrderSetupService') return { findSetup, markApplied }
    if (name === 'cpqInventoryService') return { getSubscription, listChangeLog, listAssets }
    if (name === 'cpqOrderService') return { getOrder }
    throw new Error(`unexpected resolve ${name}`)
  },
} as unknown as AwilixContainer

const logger = createLogger('cpq_billing_connector')
let warn: jest.SpyInstance
let error: jest.SpyInstance
let info: jest.SpyInstance

beforeEach(() => {
  for (const fn of Object.values(billing)) fn.mockReset()
  billing.findItemsBySubscription.mockResolvedValue([])
  billing.findItemsBySubscriptionItem.mockResolvedValue([])
  billing.findCandidateAccounts.mockResolvedValue([])
  billing.findAccountById.mockResolvedValue(null)
  billing.findAccountByCustomer.mockResolvedValue(null)
  billing.bulkCreateItems.mockResolvedValue({ created: 0, deduplicated: 0, items: [] })
  billing.updateItem.mockResolvedValue({ id: 'x' })
  billing.findStatusPeriods.mockResolvedValue([])
  queueEnqueue.mockReset().mockResolvedValue(undefined)
  queueClose.mockReset().mockResolvedValue(undefined)
  createModuleQueue.mockClear()
  createRequestContainer.mockReset().mockResolvedValue(container)
  findSetup.mockReset().mockResolvedValue(null)
  markApplied.mockReset().mockResolvedValue(undefined)
  getSubscription.mockReset().mockResolvedValue({ id: 'sub-1', code: 'SUB-0042', name: 'Acme Cloud', status: 'active', items: [] })
  listChangeLog.mockReset().mockResolvedValue({ items: [] })
  listAssets.mockReset().mockResolvedValue({ items: [], totalPages: 1 })
  getOrder.mockReset().mockResolvedValue({ orderNumber: 'SO-1' })
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  error = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  info = jest.spyOn(logger, 'info').mockImplementation(() => undefined)
})

afterEach(() => {
  warn.mockRestore()
  error.mockRestore()
  info.mockRestore()
})

const charge = { type: 'recurring' as const, unitPrice: 100, description: 'Monthly' }
const activated: ActivatedPayload = {
  ...scope,
  subscriptionId: 'sub-1',
  customerId: 'cust-1',
  currencyCode: 'EUR',
  sourceOrderId: 'order-1',
  activationDate: '2026-12-01',
  items: [{ subscriptionItemId: 'si-1', productName: 'Fiber', quantity: 1, charges: [charge] }],
}

const subscribers: Array<[string, (payload: never) => Promise<void>, Record<string, unknown>]> = [
  ['cpq.subscription.activated', handleActivated as never, activated],
  ['cpq.subscription.amended', handleAmended as never, { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', effectiveDate: '2026-12-15', removedSubscriptionItemIds: ['si-1'] }],
  ['cpq.subscription.renewed', handleRenewed as never, { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', newTermStart: '2027-01-01' }],
  ['cpq.subscription.cancelled', handleCancelled as never, { ...scope, subscriptionId: 'sub-1', effectiveDate: '2026-12-15' }],
  ['cpq.subscription.terminated', handleTerminated as never, { ...scope, subscriptionId: 'sub-1', subscriptionItemIds: ['si-1'], effectiveDate: '2026-12-15', wholeSubscription: true }],
  ['cpq.subscription.superseded', handleSuperseded as never, { ...scope, subscriptionId: 'sub-1', effectiveDate: '2026-12-15' }],
  ['cpq.subscription.merged', handleMerged as never, { ...scope, mergedSubscriptionId: 'sub-m', sourceSubscriptionIds: ['sub-1'] }],
  ['cpq.subscription_item.status_changed', handleStatusChanged as never, { ...scope, subscriptionId: 'sub-1', subscriptionItemIds: ['si-1'], status: 'paused', fromDate: '2026-12-10' }],
]

describe('every connector subscriber never throws and queues a retry', () => {
  it.each(subscribers)('%s: a container that cannot be built queues attempt 1 on the connector queue', async (event, handle, payload) => {
    createRequestContainer.mockRejectedValue(new Error('no db'))
    await expect(handle(payload as never)).resolves.toBeUndefined()
    expect(createModuleQueue).toHaveBeenCalledWith('cpq-billing-connector-retry')
    expect(queueEnqueue).toHaveBeenCalledWith(
      { event, payload, attempt: 1, firstAttemptAt: expect.any(String) },
      { delayMs: 60_000 },
    )
    expect(queueClose).toHaveBeenCalled()
  })

  it.each(subscribers)('%s: a failing billing read is not thrown, the event is queued', async (event, handle, payload) => {
    billing.findItemsBySubscription.mockRejectedValue(new Error('billing down'))
    billing.findItemsBySubscriptionItem.mockRejectedValue(new Error('billing down'))
    findSetup.mockRejectedValue(new Error('billing down'))
    await expect(handle(payload as never)).resolves.toBeUndefined()
    expect(queueEnqueue).toHaveBeenCalledWith(expect.objectContaining({ event, attempt: 1 }), { delayMs: 60_000 })
  })

  it('a failed enqueue is logged as an error, never thrown', async () => {
    createRequestContainer.mockRejectedValue(new Error('no db'))
    queueEnqueue.mockRejectedValue(new Error('redis down'))
    await expect(handleCancelled({ ...scope, subscriptionId: 'sub-1', effectiveDate: '2026-12-15' })).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/could not be queued/), expect.objectContaining({ enqueueError: 'redis down' }))
  })
})

describe('idempotency after a partial failure', () => {
  it('activation: an account created by a run that failed before recording it is reused by the retry, not created twice', async () => {
    const accounts: Array<{ id: string; createdAt: Date }> = []
    findSetup.mockResolvedValue({ accountMode: 'new', accountOverrides: {}, appliedBillingAccountId: null })
    billing.createAccount.mockImplementation(async () => {
      accounts.push({ id: 'acc-new', createdAt: new Date() })
      return { id: 'acc-new' }
    })
    billing.findCandidateAccounts.mockImplementation(async () => [...accounts])
    markApplied.mockRejectedValueOnce(new Error('connection reset'))

    const firstAttemptAt = new Date(Date.now() - 1000)
    await expect(applySubscriptionActivated(container, activated)).rejects.toThrow('connection reset')
    await applySubscriptionActivated(container, activated, { retry: { attempt: 1, firstAttemptAt } })

    expect(billing.createAccount).toHaveBeenCalledTimes(1)
    expect(markApplied).toHaveBeenLastCalledWith(scope, expect.objectContaining({ billingAccountId: 'acc-new', accountMode: 'new' }))
    expect(billing.bulkCreateItems).toHaveBeenCalledTimes(1)
    expect(billing.bulkCreateItems.mock.calls[0][1]).toEqual([
      expect.objectContaining({ billAccountId: 'acc-new', sourceRef: 'cpq-sub-1-si-1-recurring' }),
    ])
  })

  it('activation: an account older than the failed run is not taken for it', async () => {
    findSetup.mockResolvedValue({ accountMode: 'new', accountOverrides: {}, appliedBillingAccountId: null })
    billing.findCandidateAccounts.mockResolvedValue([{ id: 'acc-old', createdAt: new Date('2026-01-01T00:00:00Z') }])
    billing.createAccount.mockResolvedValue({ id: 'acc-new' })
    await applySubscriptionActivated(container, activated, { retry: { attempt: 1, firstAttemptAt: new Date('2026-12-02T10:00:00Z') } })
    expect(billing.createAccount).toHaveBeenCalledTimes(1)
  })

  it('activation: items failing after the account was recorded reuse that account on retry (items dedupe on source_ref)', async () => {
    findSetup.mockResolvedValue({ accountMode: 'new', accountOverrides: {}, appliedBillingAccountId: 'acc-1' })
    billing.findAccountById.mockResolvedValue({ id: 'acc-1' })
    await applySubscriptionActivated(container, activated, { retry: { attempt: 2, firstAttemptAt: new Date() } })
    expect(billing.createAccount).not.toHaveBeenCalled()
    expect(billing.bulkCreateItems.mock.calls[0][1][0]).toMatchObject({ billAccountId: 'acc-1', sourceRef: 'cpq-sub-1-si-1-recurring' })
  })

  it('amendment before the activation reached billing fails (so it is retried after it), never drops silently', async () => {
    await expect(
      applySubscriptionAmended(container, { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', effectiveDate: '2026-12-15', addedItems: activated.items }),
    ).rejects.toBeInstanceOf(SubscriptionNotInBillingError)
    expect(billing.bulkCreateItems).not.toHaveBeenCalled()
  })

  it('amendment re-run: removed lines already ended are not written again', async () => {
    billing.findItemsBySubscription.mockResolvedValue([{ id: 'bi-1', billAccountId: 'acc-1', billStartDate: '2026-01-01', billEndDate: null }])
    billing.findItemsBySubscriptionItem.mockResolvedValue([{ id: 'bi-1', billAccountId: 'acc-1', billStartDate: '2026-01-01', billEndDate: '2026-12-14' }])
    await applySubscriptionAmended(container, { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', effectiveDate: '2026-12-15', removedSubscriptionItemIds: ['si-1'] })
    expect(billing.updateItem).not.toHaveBeenCalled()
  })

  it('renewal before the activation reached billing: waits when it adds lines, no-op when there is nothing to do', async () => {
    const base = { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', newTermStart: '2027-01-01' }
    await expect(applySubscriptionRenewed(container, { ...base, addedItems: activated.items })).rejects.toBeInstanceOf(SubscriptionNotInBillingError)
    await expect(applySubscriptionRenewed(container, base)).resolves.toBeUndefined()
  })

  it('renewal re-run: items already moved to the new term end are written with the same date only', async () => {
    billing.findItemsBySubscription.mockResolvedValue([{ id: 'bi-1', billAccountId: 'acc-1', billStartDate: '2026-01-01', billEndDate: '2027-12-31' }])
    await applySubscriptionRenewed(container, { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', newTermStart: '2027-01-01', newTermEnd: '2027-12-31' })
    expect(billing.updateItem.mock.calls.map(([, update]) => update.billEndDate)).toEqual(['2027-12-31'])
  })

  it('merge re-run: items already re-linked are no longer under the source, nothing is written', async () => {
    billing.findItemsBySubscription.mockResolvedValueOnce([{ id: 'bi-1' }]).mockResolvedValueOnce([])
    const merged = { ...scope, mergedSubscriptionId: 'sub-m', sourceSubscriptionIds: ['sub-1'] }
    await applySubscriptionMerged(container, merged)
    await applySubscriptionMerged(container, merged)
    expect(billing.updateItem).toHaveBeenCalledTimes(1)
    expect(billing.updateItem).toHaveBeenCalledWith(scope, { id: 'bi-1', subscriptionId: 'sub-m' })
  })
})

describe('ordering: a late retry never overrides a newer state', () => {
  it('superseded waits while the merge has not re-linked the source items, instead of ending them', async () => {
    billing.findItemsBySubscription.mockResolvedValue([{ id: 'bi-1', billStartDate: '2026-01-01', billEndDate: null }])
    getSubscription.mockResolvedValue({ id: 'sub-1', status: 'superseded', mergedIntoSubscriptionId: 'sub-m' })
    const payload = { ...scope, subscriptionId: 'sub-1', effectiveDate: '2027-01-01' }
    await expect(applySubscriptionSuperseded(container, payload)).rejects.toBeInstanceOf(MergeNotInBillingError)
    expect(billing.updateItem).not.toHaveBeenCalled()
    // After the merge retry moved the items, the superseded retry is a no-op.
    billing.findItemsBySubscription.mockResolvedValue([])
    await expect(applySubscriptionSuperseded(container, payload)).resolves.toBeUndefined()
  })

  it('superseded without a merge target still ends the stragglers', async () => {
    billing.findItemsBySubscription.mockResolvedValue([{ id: 'bi-1', billStartDate: '2026-01-01', billEndDate: null }])
    getSubscription.mockResolvedValue({ id: 'sub-1', status: 'superseded', mergedIntoSubscriptionId: null })
    await applySubscriptionSuperseded(container, { ...scope, subscriptionId: 'sub-1', effectiveDate: '2027-01-01' })
    expect(billing.updateItem).toHaveBeenCalledWith(scope, expect.objectContaining({ id: 'bi-1', billEndDate: '2026-12-31' }))
  })

  it.each([
    ['terminated', true],
    ['expired', true],
    ['superseded', true],
    ['active', false],
    ['paused', false],
  ])('activation retry with the CPQ subscription %s: stale = %s', async (status, stale) => {
    getSubscription.mockResolvedValue({ id: 'sub-1', status })
    const reason = await activationStaleReason(container, activated)
    expect(Boolean(reason)).toBe(stale)
  })

  it('activation retry: a deleted subscription is stale, an unreadable CPQ is not', async () => {
    getSubscription.mockRejectedValueOnce({ status: 404, error: 'Subscription not found' })
    await expect(activationStaleReason(container, activated)).resolves.toMatch(/no longer has/)
    getSubscription.mockRejectedValueOnce(new Error('timeout'))
    await expect(activationStaleReason(container, activated)).resolves.toBeNull()
  })

  it('amend / renew retry is stale after a newer change from another order, not after its own', async () => {
    const amend = { ...scope, subscriptionId: 'sub-1', sourceOrderId: 'order-1' }
    listChangeLog.mockResolvedValue({ items: [{ sourceOrderId: 'order-1', changeType: 'amend' }] })
    await expect(arcRetryStaleReason(container, amend)).resolves.toBeNull()
    listChangeLog.mockResolvedValue({ items: [{ sourceOrderId: 'order-2', changeType: 'amend' }] })
    await expect(arcRetryStaleReason(container, amend)).resolves.toMatch(/newer change/)
    expect(listChangeLog).toHaveBeenCalledWith('sub-1', { page: 1, pageSize: 1 }, scope)
    getSubscription.mockResolvedValue({ id: 'sub-1', status: 'terminated' })
    await expect(arcRetryStaleReason(container, amend)).resolves.toMatch(/terminated/)
  })

  const pause: StatusChangedPayload = { ...scope, subscriptionId: 'sub-1', subscriptionItemIds: ['si-1'], status: 'paused', fromDate: '2026-12-10' }

  it('pause retry goes ahead while CPQ still holds the pause, current or scheduled', async () => {
    getSubscription.mockResolvedValue({ status: 'active', items: [{ id: 'si-1', status: 'paused', statusFromDate: '2026-12-10T00:00:00.000Z' }] })
    await expect(statusRetryStaleReason(container, pause)).resolves.toBeNull()
    getSubscription.mockResolvedValue({ status: 'active', items: [{ id: 'si-1', status: 'active', scheduledStatuses: [{ status: 'paused', fromDate: '2026-12-10' }] }] })
    await expect(statusRetryStaleReason(container, pause)).resolves.toBeNull()
  })

  it('pause retry after its resume is stale (it would leave billing paused); a resume retry never is', async () => {
    getSubscription.mockResolvedValue({ status: 'active', items: [{ id: 'si-1', status: 'active', statusFromDate: '2026-12-20' }] })
    await expect(statusRetryStaleReason(container, pause)).resolves.toMatch(/no longer holds the paused status/)
    await expect(statusRetryStaleReason(container, { ...pause, status: 'active' })).resolves.toBeNull()
  })

  it('itemsStillHoldStop finds the stop on nested items and is unknown for items CPQ does not list', () => {
    const sub = { items: [{ id: 'si-1', status: 'active', children: [{ id: 'si-2', status: 'grace', statusFromDate: '2026-12-10' }] }] }
    expect(itemsStillHoldStop(sub, ['si-1', 'si-2'], 'grace', '2026-12-10')).toBe(true)
    expect(itemsStillHoldStop(sub, ['si-1'], 'grace', '2026-12-10')).toBe(false)
    expect(itemsStillHoldStop(sub, ['si-9'], 'grace', '2026-12-10')).toBeNull()
  })

  it('worker: an activation retried after the subscription was cancelled writes nothing and tells the operator', async () => {
    getSubscription.mockResolvedValue({ id: 'sub-1', code: 'SUB-0042', name: 'Acme Cloud', status: 'terminated' })
    const runtime: ConnectorRuntime = { createContainer: async () => container, enqueue: jest.fn(), now: () => new Date() }
    const result = await handleConnectorRetryJob(
      { event: 'cpq.subscription.activated', payload: activated, attempt: 1, firstAttemptAt: new Date().toISOString() },
      CONNECTOR_EVENT_HANDLERS,
      runtime,
    )
    expect(result).toMatchObject({ status: 'stale' })
    expect(billing.createAccount).not.toHaveBeenCalled()
    expect(billing.bulkCreateItems).not.toHaveBeenCalled()
    expect(error.mock.calls[0][0]).toContain('subscription SUB-0042 (Acme Cloud)')
  })

  it('worker: an amendment waiting for its activation is re-queued, then applied once the account exists', async () => {
    const enqueue = jest.fn(async () => undefined)
    const runtime: ConnectorRuntime = { createContainer: async () => container, enqueue, now: () => new Date() }
    const amendJob = {
      event: 'cpq.subscription.amended' as const,
      payload: { ...scope, subscriptionId: 'sub-1', customerId: 'cust-1', effectiveDate: '2026-12-15', addedItems: activated.items, sourceOrderId: 'order-2' },
      attempt: 1,
      firstAttemptAt: new Date().toISOString(),
    }
    listChangeLog.mockResolvedValue({ items: [{ sourceOrderId: 'order-2' }] })
    await expect(handleConnectorRetryJob(amendJob, CONNECTOR_EVENT_HANDLERS, runtime)).resolves.toMatchObject({ status: 'requeued', attempt: 2 })
    billing.findAccountByCustomer.mockResolvedValue({ id: 'acc-1', currencyCode: 'EUR' })
    billing.findAccountById.mockResolvedValue({ id: 'acc-1', currencyCode: 'EUR' })
    await expect(handleConnectorRetryJob({ ...amendJob, attempt: 2 }, CONNECTOR_EVENT_HANDLERS, runtime)).resolves.toEqual({ status: 'applied', attempt: 2 })
    expect(billing.bulkCreateItems.mock.calls[0][1][0]).toMatchObject({ billAccountId: 'acc-1', sourceRef: 'cpq-sub-1-si-1-recurring' })
  })
})
