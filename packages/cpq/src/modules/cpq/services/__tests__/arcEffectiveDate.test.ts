/**
 * Amend with an effective date (spec 2026-12-10 CPQ dated fulfillment
 * operations, UC-C5, rules 10-12, CD2, CD3): the bounds, the effectiveAt rule,
 * the operator text, the quote-side writes (from-subscription and amend-meta)
 * and the performer on every change log.
 */
jest.mock('../../lib/salesListCache', () => {
  const actual = jest.requireActual('../../lib/salesListCache')
  return { ...actual, invalidateSalesListCache: jest.fn(async () => undefined) }
})

import {
  CpqInventorySubscription,
  CpqQuoteConfiguration,
  CpqQuoteTargetSubscription,
  CpqSettings,
  CpqSubscriptionChangeLog,
} from '../../data/entities'
import { SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import { amendEffectiveAt, assertAmendEffectiveDateAllowed, effectiveDateOf } from '../../lib/arcEffectiveDate'
import { ARC_EFFECTIVE_DATE_OUT_OF_RANGE, arcEffectiveDateErrorText } from '../../lib/arcEffectiveDateText'
import { DefaultCpqQuotingService } from '../cpqQuotingService'
import { DefaultCpqInventoryService } from '../cpqInventoryService'
import { isCpqCatalogRuleError } from '../catalogRuleError'
import type { TenantScope } from '../types'

const SCOPE: TenantScope = { tenantId: 't-1', organizationId: 'o-1' }
const NOW = new Date('2026-12-10T09:00:00.000Z')

function settingsEm(allowFutureProcessingDates?: boolean) {
  return {
    findOne: jest.fn(async (entity: unknown) =>
      entity === CpqSettings && allowFutureProcessingDates !== undefined ? { id: 's', allowFutureProcessingDates } : null),
    execute: jest.fn(async () => undefined),
  }
}

async function refusalOf(promise: Promise<unknown>) {
  const err = await promise.then(() => null, (e: unknown) => e)
  if (!isCpqCatalogRuleError(err)) throw new Error(`expected a coded refusal, got ${String(err)}`)
  return err
}

describe('assertAmendEffectiveDateAllowed (CD2, CD3)', () => {
  it('accepts today without reading the settings', async () => {
    const em = settingsEm()
    await assertAmendEffectiveDateAllowed(em as never, SCOPE, { effectiveDate: '2026-12-10' }, NOW)
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('refuses a past day: no backdating', async () => {
    const err = await refusalOf(assertAmendEffectiveDateAllowed(settingsEm(true) as never, SCOPE, { effectiveDate: '2026-12-09' }, NOW))
    expect(err).toMatchObject({ code: ARC_EFFECTIVE_DATE_OUT_OF_RANGE, status: 422 })
    expect(err.params).toEqual({ effectiveDate: '2026-12-09', processingDate: '2026-12-10', today: '2026-12-10', reason: 'before_processing_date' })
  })

  it('refuses a future day without allowFutureProcessingDates and accepts it with the flag', async () => {
    const refused = await refusalOf(assertAmendEffectiveDateAllowed(settingsEm(false) as never, SCOPE, { effectiveDate: '2026-12-20' }, NOW))
    expect(refused.params).toEqual({ effectiveDate: '2026-12-20', today: '2026-12-10', reason: 'after_today' })
    await expect(assertAmendEffectiveDateAllowed(settingsEm(true) as never, SCOPE, { effectiveDate: '2026-12-20' }, NOW)).resolves.toBeUndefined()
  })

  it('takes a later processing date (a future activation date) as the lower bound', async () => {
    const err = await refusalOf(assertAmendEffectiveDateAllowed(
      settingsEm(true) as never, SCOPE, { effectiveDate: '2026-12-15', processingDate: '2026-12-18' }, NOW,
    ))
    expect(err.params).toMatchObject({ processingDate: '2026-12-18', reason: 'before_processing_date' })
    // An earlier (backdated) activation date does not lower the bound below today.
    const backdated = await refusalOf(assertAmendEffectiveDateAllowed(
      settingsEm(true) as never, SCOPE, { effectiveDate: '2026-12-06', processingDate: '2026-12-05' }, NOW,
    ))
    expect(backdated.params).toMatchObject({ processingDate: '2026-12-10' })
  })

  it('refuses a day before the start of a target subscription', async () => {
    const err = await refusalOf(assertAmendEffectiveDateAllowed(
      settingsEm(true) as never,
      SCOPE,
      { effectiveDate: '2026-12-12', subscriptions: [{ id: 'sub-1', code: 'SUB-1', startDate: '2026-12-15' }] },
      NOW,
    ))
    expect(err.params).toEqual({
      effectiveDate: '2026-12-12', subscriptionId: 'sub-1', subscriptionCode: 'SUB-1', subscriptionStartDate: '2026-12-15', today: '2026-12-10', reason: 'before_subscription_start',
    })
    await expect(assertAmendEffectiveDateAllowed(
      settingsEm(true) as never,
      SCOPE,
      { effectiveDate: '2026-12-15', subscriptions: [{ id: 'sub-1', code: 'SUB-1', startDate: new Date('2026-12-15T00:00:00.000Z') }, { id: 'sub-2', code: 'SUB-2', startDate: null }] },
      NOW,
    )).resolves.toBeUndefined()
  })
})

describe('amendEffectiveAt', () => {
  it('is now without a date or for today, midnight UTC of a chosen day otherwise', () => {
    expect(amendEffectiveAt(null, NOW)).toBe(NOW)
    expect(amendEffectiveAt('2026-12-10', NOW)).toBe(NOW)
    expect(amendEffectiveAt('2026-12-20', NOW)).toEqual(new Date('2026-12-20T00:00:00.000Z'))
    expect(effectiveDateOf(new Date('2026-12-20T00:00:00.000Z'))).toBe('2026-12-20')
  })
})

describe('arcEffectiveDateErrorText', () => {
  const t = (_key: string, fallback: string, params?: Record<string, unknown>) =>
    fallback.replace(/\{(\w+)\}/g, (m, k: string) => String(params?.[k] ?? m))
  const day = (value: string) => `[${value}]`

  it('names each refusal reason in the operator language', () => {
    expect(arcEffectiveDateErrorText(t as never, { code: ARC_EFFECTIVE_DATE_OUT_OF_RANGE, params: { reason: 'before_processing_date', processingDate: '2026-12-10' } }, day))
      .toBe('The effective date cannot be before [2026-12-10]: an amendment cannot be backdated.')
    expect(arcEffectiveDateErrorText(t as never, { code: ARC_EFFECTIVE_DATE_OUT_OF_RANGE, params: { reason: 'before_subscription_start', subscriptionCode: 'SUB-1', subscriptionStartDate: '2026-12-15' } }, day))
      .toContain('SUB-1 ([2026-12-15])')
    expect(arcEffectiveDateErrorText(t as never, { code: ARC_EFFECTIVE_DATE_OUT_OF_RANGE, params: { reason: 'after_today', today: '2026-12-10' } }, day))
      .toContain('after today ([2026-12-10])')
  })

  it('returns null for other bodies', () => {
    expect(arcEffectiveDateErrorText(t as never, { code: 'cpq.order.activation_date_out_of_range' }, day)).toBeNull()
    expect(arcEffectiveDateErrorText(t as never, null, day)).toBeNull()
  })
})

describe('quote side: from-subscription and amend-meta (rule 10)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'] })
  })
  afterEach(() => jest.useRealTimers())

  const subscription = { id: 'sub-1', code: 'SUB-1', status: 'active', customerId: 'cust', currencyCode: 'EUR', startDate: '2026-11-01' }

  function quotingService(opts: { quote?: Record<string, unknown>; allowFutureProcessingDates?: boolean } = {}) {
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === CpqInventorySubscription) return subscription
        if (entity === CpqQuoteConfiguration) return opts.quote ?? null
        if (entity === SalesQuote) return { id: 'sq-1', quoteNumber: 'Q-1' }
        if (entity === CpqSettings && opts.allowFutureProcessingDates !== undefined) return { id: 's', allowFutureProcessingDates: opts.allowFutureProcessingDates }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === CpqQuoteTargetSubscription && opts.quote) return [{ id: 't1', subscriptionId: 'sub-1' }]
        if (entity === CpqInventorySubscription) return [subscription]
        return []
      }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
      execute: jest.fn(async () => undefined),
    }
    const service = new DefaultCpqQuotingService({
      em: em as never,
      cpqPricingService: {} as never,
      cpqValidationService: {} as never,
      cpqProductService: {} as never,
      salesDocumentNumberGenerator: { generate: jest.fn(async () => ({ number: 'Q-1' })) } as never,
      cpqBundleService: {} as never,
    })
    jest.spyOn(service as unknown as { buildQuoteResult: () => Promise<unknown> }, 'buildQuoteResult').mockResolvedValue({ id: 'q1' })
    return { em, service }
  }

  it('an amend quote from a subscription stores the chosen effective date', async () => {
    const { em, service } = quotingService({ allowFutureProcessingDates: true })
    await service.createQuoteFromSubscription({ subscriptionId: 'sub-1', type: 'amend', effectiveDate: '2026-12-20' }, SCOPE)
    expect(em.create).toHaveBeenCalledWith(CpqQuoteConfiguration, expect.objectContaining({ quoteType: 'amend', arcEffectiveDate: '2026-12-20' }))
  })

  it('the ARC sales quote carries the customer snapshot core sales reads (B4)', async () => {
    const { em, service } = quotingService()
    const person = { id: 'cust', kind: 'person', displayName: 'Ana Gómez', primaryEmail: null, personProfile: null, companyProfile: null }
    const lookup = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (entity: unknown) => ((entity as { name?: string })?.name === 'CustomerEntity' ? person : lookup(entity)))
    await service.createQuoteFromSubscription({ subscriptionId: 'sub-1', type: 'renew' }, SCOPE)
    expect(em.create).toHaveBeenCalledWith(SalesQuote, expect.objectContaining({
      customerEntityId: 'cust',
      customerSnapshot: expect.objectContaining({ customer: expect.objectContaining({ id: 'cust', kind: 'person', displayName: 'Ana Gómez' }) }),
    }))
  })

  it('without a date the amend quote stores null (unchanged behaviour)', async () => {
    const { em, service } = quotingService()
    await service.createQuoteFromSubscription({ subscriptionId: 'sub-1', type: 'amend' }, SCOPE)
    expect(em.create).toHaveBeenCalledWith(CpqQuoteConfiguration, expect.objectContaining({ arcEffectiveDate: null }))
    expect(em.findOne).not.toHaveBeenCalledWith(CpqSettings, expect.anything())
  })

  it('refuses a past date and creates nothing', async () => {
    const { em, service } = quotingService()
    await expect(service.createQuoteFromSubscription({ subscriptionId: 'sub-1', type: 'amend', effectiveDate: '2026-12-01' }, SCOPE))
      .rejects.toMatchObject({ code: ARC_EFFECTIVE_DATE_OUT_OF_RANGE, params: { reason: 'before_processing_date' } })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('refuses an effective date on a renew or cancel quote', async () => {
    const { em, service } = quotingService()
    await expect(service.createQuoteFromSubscription({ subscriptionId: 'sub-1', type: 'cancel', effectiveDate: '2026-12-10' }, SCOPE))
      .rejects.toMatchObject({ status: 400 })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('amend-meta sets, checks and clears the date on an editable amend quote', async () => {
    const quote: Record<string, unknown> = { id: 'q1', quoteId: 'sq-1', quoteType: 'amend', cpqStatus: 'new', arcEffectiveDate: null }
    const { em, service } = quotingService({ quote, allowFutureProcessingDates: false })

    await expect(service.setAmendMeta('q1', { effectiveDate: '2026-12-20' }, SCOPE))
      .rejects.toMatchObject({ code: ARC_EFFECTIVE_DATE_OUT_OF_RANGE, params: { reason: 'after_today' } })
    expect(quote.arcEffectiveDate).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()

    await service.setAmendMeta('q1', { effectiveDate: '2026-12-10' }, SCOPE)
    expect(quote.arcEffectiveDate).toBe('2026-12-10')
    await service.setAmendMeta('q1', { effectiveDate: null }, SCOPE)
    expect(quote.arcEffectiveDate).toBeNull()
  })

  it('amend-meta is refused on other quote types and on a locked quote', async () => {
    const renew = quotingService({ quote: { id: 'q1', quoteId: 'sq-1', quoteType: 'renew', cpqStatus: 'new' } })
    await expect(renew.service.setAmendMeta('q1', { effectiveDate: null }, SCOPE)).rejects.toMatchObject({ status: 409 })
    const accepted = quotingService({ quote: { id: 'q1', quoteId: 'sq-1', quoteType: 'amend', cpqStatus: 'accepted' } })
    await expect(accepted.service.setAmendMeta('q1', { effectiveDate: null }, SCOPE)).rejects.toMatchObject({ status: 409 })
  })
})

describe('change log performer and times (rule 12)', () => {
  it('every change log records performedAt (now) next to effectiveAt; an amendment may take effect later', () => {
    const em = { create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'log-1', ...data })), persist: jest.fn() }
    const inventory = new DefaultCpqInventoryService(em as never)
    const createChangeLog = (inventory as unknown as {
      createChangeLog: (args: Record<string, unknown>) => Record<string, unknown>
    }).createChangeLog.bind(inventory)
    const subscription = { id: 'sub-1', organizationId: 'o-1', tenantId: 't-1' }
    const base = { subscription, beforeSnapshot: null, afterSnapshot: null, lineChanges: [] }

    const before = Date.now()
    const plain = createChangeLog({ ...base, changeType: 'cancel', performedByUserId: 'user-1' })
    expect(plain.performedByUserId).toBe('user-1')
    expect(plain.performedAt).toBeInstanceOf(Date)
    expect((plain.performedAt as Date).getTime()).toBeGreaterThanOrEqual(before)
    expect(plain.effectiveAt).toBe(plain.performedAt)

    const dated = createChangeLog({ ...base, changeType: 'amend', effectiveAt: new Date('2026-12-20T00:00:00.000Z') })
    expect(dated.effectiveAt).toEqual(new Date('2026-12-20T00:00:00.000Z'))
    expect(dated.performedAt).not.toEqual(dated.effectiveAt)
    expect(em.create).toHaveBeenCalledWith(CpqSubscriptionChangeLog, expect.objectContaining({ performedByUserId: null }))
  })
})
