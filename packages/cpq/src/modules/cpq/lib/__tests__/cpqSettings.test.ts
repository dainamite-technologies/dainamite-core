/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, Phase 1: the CPQ settings
 * getter (lazy, race-safe create), serializer, time helpers, the CD2 future
 * date rule and the PUT / run validators.
 */
import {
  CPQ_SETTINGS_DEFAULTS,
  FUTURE_PROCESSING_DATE_NOT_ALLOWED,
  assertProcessingDateAllowed,
  dailyCronAt,
  effectiveStatusScheduleTime,
  getCpqSettings,
  serializeCpqSettings,
  todayUtc,
} from '../cpqSettings'
import { CpqSettings } from '../../data/entities'
import { cpqSettingsPatchSchema, cpqStatusScheduleRunSchema } from '../../data/validators'
import { isCpqCatalogRuleError } from '../../services/catalogRuleError'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

function row(overrides: Partial<CpqSettings> = {}): CpqSettings {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    ...SCOPE,
    allowFutureProcessingDates: false,
    statusScheduleTime: '00:15',
    createdAt: new Date('2026-12-10T08:00:00Z'),
    updatedAt: new Date('2026-12-10T09:00:00Z'),
    deletedAt: null,
    ...overrides,
  } as CpqSettings
}

describe('dailyCronAt', () => {
  it('keeps the historical cron for the default time', () => {
    expect(CPQ_SETTINGS_DEFAULTS.statusScheduleTime).toBe('00:15')
    expect(dailyCronAt('00:15')).toBe('15 0 * * *')
  })

  it('turns HH:MM into minute and hour fields', () => {
    expect(dailyCronAt('05:15')).toBe('15 5 * * *')
    expect(dailyCronAt(' 23:59 ')).toBe('59 23 * * *')
    expect(dailyCronAt('00:00')).toBe('0 0 * * *')
  })

  it.each(['24:00', '5:15', '05:60', '0515', ''])('refuses %p', (time) => {
    expect(() => dailyCronAt(time)).toThrow(/HH:MM/)
  })
})

describe('effectiveStatusScheduleTime', () => {
  it('falls back to 00:15 for a missing or malformed stored value', () => {
    expect(effectiveStatusScheduleTime('05:15')).toBe('05:15')
    expect(effectiveStatusScheduleTime(null)).toBe('00:15')
    expect(effectiveStatusScheduleTime('25:00')).toBe('00:15')
  })
})

describe('getCpqSettings', () => {
  it('returns the existing live row without writing', async () => {
    const existing = row()
    const em = { findOne: jest.fn().mockResolvedValue(existing), execute: jest.fn() }
    await expect(getCpqSettings(em as never, SCOPE)).resolves.toBe(existing)
    expect(em.findOne).toHaveBeenCalledWith(CpqSettings, { ...SCOPE, deletedAt: null })
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('creates the row with the defaults (ON CONFLICT DO NOTHING) and re-reads it', async () => {
    const created = row()
    const em = { findOne: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(created), execute: jest.fn().mockResolvedValue(undefined) }
    await expect(getCpqSettings(em as never, SCOPE)).resolves.toBe(created)
    const [sql, params] = em.execute.mock.calls[0]
    expect(sql).toMatch(/INSERT INTO cpq_settings/)
    expect(sql).toMatch(/ON CONFLICT \(tenant_id, organization_id\) WHERE deleted_at IS NULL DO NOTHING/)
    expect(params.slice(0, 4)).toEqual([SCOPE.tenantId, SCOPE.organizationId, false, '00:15'])
  })

  it('fails loudly when the row cannot be read back', async () => {
    const em = { findOne: jest.fn().mockResolvedValue(null), execute: jest.fn().mockResolvedValue(undefined) }
    await expect(getCpqSettings(em as never, SCOPE)).rejects.toThrow('CPQ settings could not be initialised')
  })
})

describe('serializeCpqSettings', () => {
  it('returns the plain view', () => {
    expect(serializeCpqSettings(row({ allowFutureProcessingDates: true, statusScheduleTime: '05:15' }))).toEqual({
      id: '33333333-3333-4333-8333-333333333333',
      allowFutureProcessingDates: true,
      statusScheduleTime: '05:15',
      allowActivationBeforeOrderDate: false,
      subscriptionNaming: 'lines',
      updatedAt: '2026-12-10T09:00:00.000Z',
    })
  })

  it('returns the opt-ins, and the default naming for an unknown stored value', () => {
    const view = serializeCpqSettings(row({ allowActivationBeforeOrderDate: true, subscriptionNaming: 'code' }))
    expect(view.allowActivationBeforeOrderDate).toBe(true)
    expect(view.subscriptionNaming).toBe('code')
    expect(serializeCpqSettings(row({ subscriptionNaming: 'other' as never })).subscriptionNaming).toBe('lines')
  })

  it('shows the default time for a malformed stored value', () => {
    expect(serializeCpqSettings(row({ statusScheduleTime: 'noon' })).statusScheduleTime).toBe('00:15')
  })
})

describe('assertProcessingDateAllowed (CD2)', () => {
  it('allows today and earlier days', () => {
    expect(() => assertProcessingDateAllowed('2026-12-10', row(), '2026-12-10')).not.toThrow()
    expect(() => assertProcessingDateAllowed('2026-12-01', row(), '2026-12-10')).not.toThrow()
  })

  it('refuses a future day with a coded 422 unless the flag is on', () => {
    let error: unknown
    try {
      assertProcessingDateAllowed('2027-01-06', row(), '2026-12-10')
    } catch (err) {
      error = err
    }
    expect(isCpqCatalogRuleError(error)).toBe(true)
    expect(error).toMatchObject({ code: FUTURE_PROCESSING_DATE_NOT_ALLOWED, status: 422, params: { date: '2027-01-06', today: '2026-12-10' } })
    expect(FUTURE_PROCESSING_DATE_NOT_ALLOWED).toBe('cpq.status_schedule.future_not_allowed')
    expect(() => assertProcessingDateAllowed('2027-01-06', row({ allowFutureProcessingDates: true }), '2026-12-10')).not.toThrow()
  })

  it('todayUtc is the UTC day', () => {
    expect(todayUtc(new Date('2026-12-10T23:30:00-05:00'))).toBe('2026-12-11')
  })
})

describe('validators', () => {
  it('cpqSettingsPatchSchema is partial, strict and checks HH:MM', () => {
    expect(cpqSettingsPatchSchema.parse({})).toEqual({})
    expect(cpqSettingsPatchSchema.parse({ statusScheduleTime: ' 05:15 ' })).toEqual({ statusScheduleTime: '05:15' })
    expect(cpqSettingsPatchSchema.parse({ allowFutureProcessingDates: true })).toEqual({ allowFutureProcessingDates: true })
    const bad = cpqSettingsPatchSchema.safeParse({ statusScheduleTime: '5:15' })
    expect(bad.success).toBe(false)
    expect(bad.error?.issues[0]?.message).toBe('cpq.settings.errors.timeInvalid')
    expect(cpqSettingsPatchSchema.safeParse({ statusScheduleTime: '24:00' }).success).toBe(false)
    expect(cpqSettingsPatchSchema.safeParse({ other: 1 }).success).toBe(false)
  })

  it('cpqStatusScheduleRunSchema takes an optional real calendar day', () => {
    expect(cpqStatusScheduleRunSchema.parse({})).toEqual({})
    expect(cpqStatusScheduleRunSchema.parse({ asOfDate: '2027-01-06' })).toEqual({ asOfDate: '2027-01-06' })
    expect(cpqStatusScheduleRunSchema.safeParse({ asOfDate: '2027-02-30' }).success).toBe(false)
    expect(cpqStatusScheduleRunSchema.safeParse({ asOfDate: '06.01.2027' }).success).toBe(false)
    expect(cpqStatusScheduleRunSchema.safeParse({ asOfDate: '2027-01-06', extra: true }).success).toBe(false)
  })
})
