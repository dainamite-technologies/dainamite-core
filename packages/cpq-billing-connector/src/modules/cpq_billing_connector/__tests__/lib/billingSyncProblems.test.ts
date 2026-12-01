/**
 * Review #1 / #2: refused charges and status changes billing could not record
 * are logged with names and notified (never ids), and a resume before a
 * scheduled pause removes the pause from billing.
 */
import {
  CHARGE_REFUSED_NOTIFICATION,
  STATUS_NOT_APPLIED_NOTIFICATION,
  SYNC_PROBLEM_FEATURE,
  chargeNamesFor,
  chargeRefusedNotice,
  noticeToNotificationInput,
  readSyncNames,
  reportBillingSyncProblems,
  statusNotAppliedNotice,
  type SyncNames,
} from '../../lib/billingSyncProblems'
import { planCancelledPeriods, type ExistingStatusPeriod } from '../../lib/itemStatus'
import { mapCharge } from '../../lib/chargeMapper'
import {
  applyCancelledScheduled,
  applyStatusChange,
  type StatusBillingPort,
  type StatusChangedPayload,
} from '../../subscribers/cpq-subscription-item-status-changed'
import { notificationTypes } from '../../notifications'
import en from '../../i18n/en.json'
import pl from '../../i18n/pl.json'
import de from '../../i18n/de.json'
import es from '../../i18n/es.json'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const SUB = '11111111-1111-4111-8111-111111111111'
const t = (_key: string, fallback: string) => fallback

const names: SyncNames = {
  customer: 'Acme Logistics',
  subscription: 'Fleet tracking',
  items: new Map([
    ['si-1', {
      name: 'GPS tracker plan',
      charges: [
        { chargeName: 'Monthly fee', chargeType: 'mrc' },
        { chargeName: 'Data pack', chargeType: 'mrc', billingPeriod: { unit: 'month', interval: 3 } },
        { chargeName: 'Activation', chargeType: 'nrc' },
      ],
    }],
  ]),
}

const refused = {
  kind: 'charge_refused' as const,
  subscriptionId: SUB,
  subscriptionItemId: 'si-1',
  chargeType: 'recurring' as const,
  sourceRef: `cpq-${SUB}-si-1-recurring-3m`,
  reason: 'too_many_phases' as const,
  detail: '13 phases',
  billingPeriod: { unit: 'month' as const, interval: 3 },
}

describe('chargeRefusedNotice', () => {
  it('names customer, subscription, product and the CPQ charges of that period; no ids or sourceRef', () => {
    const notice = chargeRefusedNotice(refused, names, t)
    expect(notice.bodyVariables).toEqual({ customer: 'Acme Logistics', subscription: 'Fleet tracking', product: 'GPS tracker plan', charge: 'Data pack' })
    expect(notice.bodyKey).toBe('cpq_billing_connector.notifications.chargeRefused.body.create.too_many_phases')
    expect(JSON.stringify(notice.bodyVariables)).not.toMatch(/-3m|si-1|1111/)
  })

  it('an ARC re-rate says billing kept the previous price', () => {
    const notice = chargeRefusedNotice({ ...refused, rerate: true }, names, t)
    expect(notice.titleKey).toBe('cpq_billing_connector.notifications.chargeRefused.title.rerate')
    expect(notice.bodyKey).toBe('cpq_billing_connector.notifications.chargeRefused.body.rerate.too_many_phases')
  })

  it('falls back to translated placeholders, never ids', () => {
    const notice = chargeRefusedNotice(refused, { customer: null, subscription: null, items: new Map() }, t)
    expect(notice.bodyVariables).toEqual({ customer: 'the customer', subscription: 'a subscription', product: 'a product', charge: 'recurring charge' })
  })

  it('chargeNamesFor matches type and period', () => {
    const charges = names.items.get('si-1')!.charges
    expect(chargeNamesFor(charges, { chargeType: 'recurring' })).toEqual(['Monthly fee'])
    expect(chargeNamesFor(charges, { chargeType: 'one_time' })).toEqual(['Activation'])
  })

  it('the mapper carries the period on a refused recurring charge', () => {
    const phases = Array.from({ length: 13 }, (_, i) => ({ name: `P${i}`, months: 1, priceType: 'fixed' as const, value: i + 1 }))
    const result = mapCharge({
      subscriptionId: SUB,
      subscriptionItem: { subscriptionItemId: 'si-1', productName: 'GPS', quantity: 1, charges: [] },
      charge: { type: 'recurring', unitPrice: 10, description: 'Recurring charge', billingPeriod: { unit: 'month', interval: 3 }, phases },
      billStartDate: '2027-01-01',
    })
    expect(result).toMatchObject({ ok: false, rejection: { reason: 'too_many_phases', billingPeriod: { unit: 'month', interval: 3 } } })
  })
})

describe('statusNotAppliedNotice', () => {
  it('names the items and picks the body per requested status', () => {
    const notice = statusNotAppliedNotice({ kind: 'status_not_applied', subscriptionId: SUB, subscriptionItemIds: ['si-1'], requestedStatus: 'suspended', fromDate: '2027-02-01' }, names, t)
    expect(notice.type).toBe(STATUS_NOT_APPLIED_NOTIFICATION)
    expect(notice.bodyKey).toBe('cpq_billing_connector.notifications.statusNotApplied.body.suspended')
    expect(notice.bodyVariables).toEqual({ customer: 'Acme Logistics', subscription: 'Fleet tracking', items: 'GPS tracker plan' })
  })
})

describe('reportBillingSyncProblems', () => {
  it('logs with names and notifies users with cpq.inventory.manage, linked to the subscription', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const createForFeature = jest.fn().mockResolvedValue([])
    await reportBillingSyncProblems([refused], scope, 'cpq.subscription.activated', {
      names: async () => names,
      notifications: { createForFeature },
      translate: t,
    })
    expect(error.mock.calls[0][1]).toMatchObject({ customer: 'Acme Logistics', subscription: 'Fleet tracking', product: 'GPS tracker plan', charge: 'Data pack' })
    expect(createForFeature).toHaveBeenCalledWith(expect.objectContaining({
      requiredFeature: SYNC_PROBLEM_FEATURE,
      type: CHARGE_REFUSED_NOTIFICATION,
      severity: 'warning',
      sourceEntityId: SUB,
      linkHref: `/backend/cpq/inventory/subscriptions/${SUB}`,
      groupKey: `charge_refused:${refused.sourceRef}`,
    }), scope)
    error.mockRestore()
  })

  it('never throws when the notification service fails', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(reportBillingSyncProblems([refused], scope, 'e', {
      names: async () => names,
      notifications: { createForFeature: jest.fn().mockRejectedValue(new Error('down')) },
      translate: t,
    })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    error.mockRestore()
    warn.mockRestore()
  })

  it('readSyncNames reads CPQ names best effort', async () => {
    const container = {
      resolve: () => ({
        getSubscription: async () => ({ name: 'Fleet tracking', customerId: 'c-1', items: [{ id: 'si-1', name: 'GPS', children: [{ id: 'si-2', name: 'SIM', charges: [] }] }] }),
        resolveCustomerName: async () => 'Acme Logistics',
      }),
    }
    const read = await readSyncNames(container as never, scope, SUB)
    expect(read.customer).toBe('Acme Logistics')
    expect([...read.items.keys()]).toEqual(['si-1', 'si-2'])
    const broken = await readSyncNames({ resolve: () => { throw new Error('no cpq') } } as never, scope, SUB)
    expect(broken).toEqual({ customer: null, subscription: null, items: new Map() })
  })

  it('the notification input passes the core schema shape (title fallback, uuid source)', () => {
    const input = noticeToNotificationInput(chargeRefusedNotice(refused, names, t))
    expect(input.title).toBe(input.titleKey)
    expect(input.actions).toEqual([expect.objectContaining({ id: 'view', href: `/backend/cpq/inventory/subscriptions/${SUB}` })])
  })
})

describe('notification types and translations', () => {
  it('declares both types', () => {
    expect(notificationTypes.map((type) => type.type)).toEqual([CHARGE_REFUSED_NOTIFICATION, STATUS_NOT_APPLIED_NOTIFICATION])
  })

  it.each([['en', en], ['pl', pl], ['de', de], ['es', es]])('%s has every key the notices use, without long dashes', (_lang, dict) => {
    const keys = Object.keys(dict as Record<string, string>)
    const needed = [
      'notifications.categories.cpq_billing_connector',
      ...['too_many_phases', 'invalid_phase', 'invalid_billing_period', 'missing_unit_price', 'missing_amount'].flatMap((reason) => [
        `cpq_billing_connector.notifications.chargeRefused.body.create.${reason}`,
        `cpq_billing_connector.notifications.chargeRefused.body.rerate.${reason}`,
      ]),
      ...['paused', 'suspended', 'grace'].map((status) => `cpq_billing_connector.notifications.statusNotApplied.body.${status}`),
      'cpq_billing_connector.notifications.chargeRefused.title.create',
      'cpq_billing_connector.notifications.chargeRefused.title.rerate',
      'cpq_billing_connector.notifications.statusNotApplied.title',
    ]
    for (const key of needed) expect(keys).toContain(key)
    for (const key of keys.filter((k) => k.includes('.notifications.'))) expect((dict as Record<string, string>)[key]).not.toMatch(/[\u2013\u2014]/)
  })
})

describe('cancelled scheduled stops (review #2)', () => {
  const period = (overrides: Partial<ExistingStatusPeriod>): ExistingStatusPeriod => ({ id: 'sp-1', billingItemId: 'bi-1', status: 'paused', fromDate: '2027-02-01', toDate: null, ...overrides })

  it('removes only the period with that status and start', () => {
    const writes = planCancelledPeriods(
      [{ id: 'bi-1', type: 'recurring' }, { id: 'bi-ot', type: 'one_time' }],
      [period({}), period({ id: 'sp-2', fromDate: '2027-04-01' }), period({ id: 'sp-3', status: 'suspended' })],
      [{ status: 'paused', fromDate: '2027-02-01' }],
    )
    expect(writes).toEqual([{ kind: 'delete', id: 'sp-1', billingItemId: 'bi-1' }])
  })

  function fakeBilling(periods: ExistingStatusPeriod[]) {
    const store = periods.map((p) => ({ ...p }))
    const api = {
      findItemsBySubscriptionItem: jest.fn(async () => [{ id: 'bi-1', type: 'recurring', subscriptionItemId: 'si-1' }]),
      findStatusPeriods: jest.fn(async () => store.filter((p) => !p.deletedAt)),
      createStatusPeriod: jest.fn(async () => ({ id: 'new' })),
      updateStatusPeriod: jest.fn(async () => ({ id: 'x' })),
      deleteStatusPeriod: jest.fn(async (_s: unknown, id: string) => { store.find((p) => p.id === id)!.deletedAt = new Date(); return { id } }),
    }
    return { api: api as unknown as StatusBillingPort & typeof api, store }
  }

  it('resume today before a future pause: billing no longer pauses (and a replay writes nothing)', async () => {
    const { api } = fakeBilling([period({})])
    const resume: StatusChangedPayload = {
      tenantId: 't-1', organizationId: 'o-1', subscriptionId: SUB, subscriptionItemIds: ['si-1'], status: 'active', fromDate: '2026-12-01',
      cancelledScheduled: [{ subscriptionItemId: 'si-1', status: 'paused', fromDate: '2027-02-01' }],
    }
    await applyCancelledScheduled(api, scope, resume.cancelledScheduled!, async (id) => [id])
    await applyStatusChange(api, scope, resume, ['si-1'])
    expect(api.deleteStatusPeriod).toHaveBeenCalledWith(scope, 'sp-1')
    await applyCancelledScheduled(api, scope, resume.cancelledScheduled!, async (id) => [id])
    expect(api.deleteStatusPeriod).toHaveBeenCalledTimes(1)
  })

  it('returns a named problem when another status already starts in the range', async () => {
    const { api } = fakeBilling([period({ status: 'suspended', fromDate: '2027-01-20' })])
    const pause: StatusChangedPayload = { tenantId: 't-1', organizationId: 'o-1', subscriptionId: SUB, subscriptionItemIds: ['si-1'], status: 'paused', fromDate: '2027-01-10', toDate: null }
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(applyStatusChange(api, scope, pause, ['si-1'])).resolves.toEqual({
      kind: 'status_not_applied', subscriptionId: SUB, subscriptionItemIds: ['si-1'], requestedStatus: 'paused', fromDate: '2027-01-10',
    })
    error.mockRestore()
  })
})
