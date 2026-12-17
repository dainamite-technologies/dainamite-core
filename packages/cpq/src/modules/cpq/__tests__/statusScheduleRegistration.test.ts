/**
 * Spec 2026-12-10 (CD4, rule 14): the daily status job runs at the
 * organization's `statusScheduleTime`. The default keeps today's cron, the
 * schedule id stays stable (updated in place), and setup reads the settings.
 */
jest.mock('../lib/priceAdjustmentDefaults', () => ({ seedPriceAdjustmentDefaults: jest.fn().mockResolvedValue(undefined) }))
jest.mock('../lib/cpqSettings', () => {
  const actual = jest.requireActual('../lib/cpqSettings')
  return { ...actual, getCpqSettings: jest.fn() }
})

import { getCpqSettings } from '../lib/cpqSettings'
import setup, { registerStatusSchedule, statusScheduleId, statusScheduleRegistration } from '../setup'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

function schedulerContainer(register: jest.Mock = jest.fn().mockResolvedValue(undefined)) {
  return {
    register,
    container: {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: () => ({ register }),
    },
  }
}

describe('statusScheduleRegistration', () => {
  it('keeps the historical cron 15 0 * * * by default', () => {
    expect(statusScheduleRegistration(TENANT, ORG)).toMatchObject({
      id: statusScheduleId(ORG),
      scheduleType: 'cron',
      scheduleValue: '15 0 * * *',
      timezone: 'UTC',
      scopeType: 'organization',
      tenantId: TENANT,
      organizationId: ORG,
      targetQueue: 'cpq-inventory-status-schedule',
      targetPayload: { scope: { tenantId: TENANT, organizationId: ORG } },
    })
  })

  it('runs at the configured time, under the same stable id', () => {
    const registration = statusScheduleRegistration(TENANT, ORG, '05:15')
    expect(registration.scheduleValue).toBe('15 5 * * *')
    expect(registration.id).toBe(statusScheduleRegistration(TENANT, ORG).id)
    expect(registration.description).toContain('05:15 UTC')
  })

  it('falls back to the default for a malformed time', () => {
    expect(statusScheduleRegistration(TENANT, ORG, 'noon').scheduleValue).toBe('15 0 * * *')
  })
})

describe('registerStatusSchedule', () => {
  it('upserts the row at the given time', async () => {
    const { register, container } = schedulerContainer()
    await expect(registerStatusSchedule(container, TENANT, ORG, '05:15')).resolves.toBe(true)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: statusScheduleId(ORG), scheduleValue: '15 5 * * *' }))
  })

  it('is skipped without the scheduler module', async () => {
    await expect(registerStatusSchedule({ hasRegistration: () => false, resolve: jest.fn() }, TENANT, ORG)).resolves.toBe(false)
    await expect(registerStatusSchedule(undefined, TENANT, ORG)).resolves.toBe(false)
  })

  it('swallows scheduler errors by default and throws them on request', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { container } = schedulerContainer(jest.fn().mockRejectedValue(new Error('limit reached')))
    await expect(registerStatusSchedule(container, TENANT, ORG, '05:15')).resolves.toBe(false)
    await expect(registerStatusSchedule(container, TENANT, ORG, '05:15', { throwOnError: true })).rejects.toThrow('limit reached')
    warn.mockRestore()
  })
})

describe('setup.seedDefaults', () => {
  it('creates the settings row and registers the schedule at its time', async () => {
    jest.mocked(getCpqSettings).mockResolvedValue({ statusScheduleTime: '05:15' } as never)
    const { register, container } = schedulerContainer()
    await setup.seedDefaults?.({ em: {} as never, tenantId: TENANT, organizationId: ORG, container } as never)
    expect(getCpqSettings).toHaveBeenCalledWith({}, { tenantId: TENANT, organizationId: ORG })
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ scheduleValue: '15 5 * * *' }))
  })

  it('grants the settings features to admins only', () => {
    expect(setup.defaultRoleFeatures?.admin).toEqual(expect.arrayContaining(['cpq.settings.view', 'cpq.settings.manage']))
    expect(setup.defaultRoleFeatures?.employee).not.toContain('cpq.settings.manage')
  })
})
