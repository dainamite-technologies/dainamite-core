/**
 * `billing.settings.update` and the opt-in scheduled Bill Run (xd-249,
 * decided 2026-12-01): the scheduler entry follows the setting, and the
 * setting is never saved "on" when nothing would fire.
 */

import { updateSettingsCommand } from '../../commands/settings'
import { BILL_RUN_SCHEDULE_QUEUE } from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

function createEnv(opts: { register?: jest.Mock | null; enabled?: boolean; time?: string }) {
  const settings = {
    id: 's-1',
    tenantId: TENANT,
    organizationId: ORG,
    scheduledRunEnabled: opts.enabled ?? false,
    scheduledRunTime: opts.time ?? '02:00',
    numberMasks: null,
    defaultPaymentTermsDays: 14,
    defaultTaxRate: '23',
  }
  const em = {
    findOne: jest.fn(async () => settings),
    execute: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn((): unknown => em),
  }
  const register = opts.register === undefined ? jest.fn(async (_registration: unknown) => undefined) : opts.register
  const ctx = {
    container: {
      resolve: jest.fn((name: string) => (name === 'schedulerService' ? { register } : em)),
      hasRegistration: jest.fn((name: string) => name === 'schedulerService' && register !== null),
    },
    auth: { tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: null,
  }
  return { settings, em, ctx, register }
}

const base = { tenantId: TENANT, organizationId: ORG }

describe('billing.settings.update - scheduled Bill Run', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined))
  afterEach(() => jest.restoreAllMocks())

  it('turning it on registers the enabled daily entry and saves the setting', async () => {
    const env = createEnv({})
    const result = await updateSettingsCommand.execute(
      { ...base, scheduledRunEnabled: true, scheduledRunTime: '06:45' },
      env.ctx as never,
    )
    expect(env.register).toHaveBeenCalledTimes(1)
    expect(env.register!.mock.calls[0][0]).toMatchObject({
      targetQueue: BILL_RUN_SCHEDULE_QUEUE,
      organizationId: ORG,
      tenantId: TENANT,
      isEnabled: true,
      scheduleValue: '45 6 * * *',
    })
    expect(env.settings).toMatchObject({ scheduledRunEnabled: true, scheduledRunTime: '06:45' })
    expect(env.em.flush).toHaveBeenCalled()
    expect(result).toMatchObject({ scheduledRunEnabled: true, scheduledRunTime: '06:45' })
  })

  it('does not touch the scheduler when the schedule fields did not change', async () => {
    const env = createEnv({ enabled: true, time: '02:00' })
    await updateSettingsCommand.execute(
      { ...base, scheduledRunEnabled: true, scheduledRunTime: '02:00', defaultPaymentTermsDays: 30 },
      env.ctx as never,
    )
    expect(env.register).not.toHaveBeenCalled()
    expect(env.em.flush).toHaveBeenCalled()
  })

  it('refuses to turn it on without the scheduler module (422) and saves nothing', async () => {
    const env = createEnv({ register: null })
    await expect(
      updateSettingsCommand.execute({ ...base, scheduledRunEnabled: true }, env.ctx as never),
    ).rejects.toMatchObject({ status: 422, body: { code: 'billing.settings.error.scheduler_unavailable' } })
    expect(env.em.flush).not.toHaveBeenCalled()
    expect(env.settings.scheduledRunEnabled).toBe(false)
  })

  it('refuses to turn it on when the scheduler rejects the entry (422) and saves nothing', async () => {
    const register = jest.fn(async () => {
      throw new Error('Active scheduled job limit reached')
    })
    const env = createEnv({ register })
    await expect(
      updateSettingsCommand.execute({ ...base, scheduledRunEnabled: true }, env.ctx as never),
    ).rejects.toMatchObject({ status: 422, body: { code: 'billing.settings.error.schedule_rejected' } })
    expect(env.em.flush).not.toHaveBeenCalled()
  })

  it('turning it off always saves, even when the scheduler update fails', async () => {
    const register = jest.fn(async () => {
      throw new Error('scheduler down')
    })
    const env = createEnv({ register, enabled: true })
    await updateSettingsCommand.execute({ ...base, scheduledRunEnabled: false }, env.ctx as never)
    expect(register).toHaveBeenCalledTimes(1)
    expect(env.settings.scheduledRunEnabled).toBe(false)
    expect(env.em.flush).toHaveBeenCalled()
  })

  it('turning it off works without the scheduler module', async () => {
    const env = createEnv({ register: null, enabled: true })
    await updateSettingsCommand.execute({ ...base, scheduledRunEnabled: false }, env.ctx as never)
    expect(env.settings.scheduledRunEnabled).toBe(false)
  })

  it('moving the time of an enabled schedule re-registers it', async () => {
    const env = createEnv({ enabled: true, time: '02:00' })
    await updateSettingsCommand.execute({ ...base, scheduledRunTime: '22:10' }, env.ctx as never)
    expect(env.register!.mock.calls[0][0]).toMatchObject({ isEnabled: true, scheduleValue: '10 22 * * *' })
    expect(env.settings.scheduledRunTime).toBe('22:10')
  })
})
