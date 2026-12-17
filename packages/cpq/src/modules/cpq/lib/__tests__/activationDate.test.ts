import { CpqSettings } from '../../data/entities'
import { isCpqCatalogRuleError } from '../../services/catalogRuleError'
import { ACTIVATION_DATE_OUT_OF_RANGE, resolveActivationDate } from '../activationDate'
import { activationDateErrorText } from '../activationDateText'

const SCOPE = { tenantId: 't-1', organizationId: 'org-1' }
const NOW = new Date('2026-12-09T10:30:00.000Z')
const ORDER_CREATED = new Date('2026-12-01T08:00:00.000Z')

function emWithSettings(allowFutureProcessingDates: boolean | null) {
  return {
    findOne: jest.fn(async (entity: unknown) =>
      entity === CpqSettings && allowFutureProcessingDates !== null ? { id: 's-1', allowFutureProcessingDates } : null,
    ),
    execute: jest.fn(),
  }
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise
  } catch (err) {
    if (isCpqCatalogRuleError(err)) return err
    throw err
  }
  throw new Error('expected a refusal')
}

describe('resolveActivationDate (spec 2026-12-10 UC-C1, CD2, CD6)', () => {
  it('defaults to today (UTC) and now, without reading the settings', async () => {
    const em = emWithSettings(false)
    const result = await resolveActivationDate(em as never, SCOPE, { requested: undefined, orderCreatedAt: ORDER_CREATED }, NOW)
    expect(result).toEqual({ date: '2026-12-09', activatedAt: NOW })
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('stamps a past date at midnight UTC of that day', async () => {
    const em = emWithSettings(false)
    const result = await resolveActivationDate(em as never, SCOPE, { requested: '2026-12-05', orderCreatedAt: ORDER_CREATED }, NOW)
    expect(result).toEqual({ date: '2026-12-05', activatedAt: new Date('2026-12-05T00:00:00.000Z') })
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('keeps the current time when the chosen date is today', async () => {
    const result = await resolveActivationDate(emWithSettings(false) as never, SCOPE, { requested: '2026-12-09', orderCreatedAt: ORDER_CREATED }, NOW)
    expect(result).toEqual({ date: '2026-12-09', activatedAt: NOW })
  })

  it('accepts the order date itself', async () => {
    const result = await resolveActivationDate(emWithSettings(false) as never, SCOPE, { requested: '2026-12-01', orderCreatedAt: ORDER_CREATED }, NOW)
    expect(result.date).toBe('2026-12-01')
  })

  it('refuses a date before the order date with the coded 422', async () => {
    const err = await refusal(resolveActivationDate(emWithSettings(true) as never, SCOPE, { requested: '2026-11-30', orderCreatedAt: ORDER_CREATED }, NOW))
    expect(err.code).toBe(ACTIVATION_DATE_OUT_OF_RANGE)
    expect(err.status).toBe(422)
    expect(err.params).toEqual({ activationDate: '2026-11-30', orderDate: '2026-12-01', today: '2026-12-09', reason: 'before_order_date' })
  })

  it('refuses a future date without allowFutureProcessingDates', async () => {
    const err = await refusal(resolveActivationDate(emWithSettings(false) as never, SCOPE, { requested: '2026-12-10', orderCreatedAt: ORDER_CREATED }, NOW))
    expect(err.code).toBe(ACTIVATION_DATE_OUT_OF_RANGE)
    expect(err.status).toBe(422)
    expect(err.params).toEqual({ activationDate: '2026-12-10', orderDate: '2026-12-01', today: '2026-12-09', reason: 'after_today' })
  })

  it('accepts a future date with allowFutureProcessingDates', async () => {
    const result = await resolveActivationDate(emWithSettings(true) as never, SCOPE, { requested: '2026-12-20', orderCreatedAt: ORDER_CREATED }, NOW)
    expect(result).toEqual({ date: '2026-12-20', activatedAt: new Date('2026-12-20T00:00:00.000Z') })
  })

  it('accepts a date before the order date with allowActivationBeforeOrderDate (orders entered late)', async () => {
    const em = {
      findOne: jest.fn(async () => ({ id: 's-1', allowFutureProcessingDates: false, allowActivationBeforeOrderDate: true })),
      execute: jest.fn(),
    }
    const result = await resolveActivationDate(em as never, SCOPE, { requested: '2026-11-20', orderCreatedAt: ORDER_CREATED }, NOW)
    expect(result).toEqual({ date: '2026-11-20', activatedAt: new Date('2026-11-20T00:00:00.000Z') })
  })

  it('still refuses a future date when only earlier dates are allowed', async () => {
    const em = {
      findOne: jest.fn(async () => ({ id: 's-1', allowFutureProcessingDates: false, allowActivationBeforeOrderDate: true })),
      execute: jest.fn(),
    }
    const err = await refusal(resolveActivationDate(em as never, SCOPE, { requested: '2026-12-10', orderCreatedAt: ORDER_CREATED }, NOW))
    expect(err.params).toMatchObject({ reason: 'after_today' })
  })

  it('has no lower bound when the order date is unknown', async () => {
    const result = await resolveActivationDate(emWithSettings(false) as never, SCOPE, { requested: '2020-01-01', orderCreatedAt: null }, NOW)
    expect(result.date).toBe('2020-01-01')
  })
})

describe('activationDateErrorText', () => {
  const t = (_key: string, fallback: string, params?: Record<string, unknown>) =>
    fallback.replace(/\{(\w+)\}/g, (_m, name: string) => String(params?.[name] ?? ''))
  const fmt = (day: string) => `<${day}>`

  it('names the order date for a date before it', () => {
    const body = { code: ACTIVATION_DATE_OUT_OF_RANGE, params: { reason: 'before_order_date', orderDate: '2026-12-01', today: '2026-12-09' } }
    expect(activationDateErrorText(t as never, body, fmt)).toBe('The activation date cannot be before the order date (<2026-12-01>).')
  })

  it('names today for a future date', () => {
    const body = { code: ACTIVATION_DATE_OUT_OF_RANGE, params: { reason: 'after_today', today: '2026-12-09' } }
    expect(activationDateErrorText(t as never, body, fmt)).toBe(
      'The activation date cannot be after today (<2026-12-09>). An administrator can allow future dates in the CPQ settings.',
    )
  })

  it('returns null for any other body', () => {
    expect(activationDateErrorText(t as never, { error: 'Order not found' }, fmt)).toBeNull()
    expect(activationDateErrorText(t as never, null, fmt)).toBeNull()
  })
})
