/**
 * Funding state wiring (spec 2026-12-10, Phase 5, UC-B3): the grace-days
 * settings and account fields, the migration, the funding events
 * declaration, and the funding check as the last step of the scheduled Bill
 * Run (BD9). `off` mode keeps every outcome exactly as before.
 */
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { updateSettingsCommand } from '../../commands/settings'
import { BillingSettings } from '../../data/entities'
import { billingAccountCreateSchema, billingAccountUpdateSchema, billingFundingCheckSchema, billingSettingsUpdateSchema } from '../../data/validators'
import { eventsConfig } from '../../events'
import { BILLING_SETTINGS_DEFAULTS, serializeBillingSettings } from '../../lib/billingSettings'
import type { FundingCheckResult } from '../../lib/fundingState'
import { runScheduledBillRun } from '../../lib/scheduledBillRun'
import { Migration20261210040000_billing_funding_state as FundingState } from '../../migrations/Migration20261210040000_billing_funding_state'
import cli from '../../cli'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const base = { tenantId: TENANT, organizationId: ORG }
const scope = { tenantId: TENANT, organizationId: ORG }

function sqlOf(method: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const migration = Object.create(FundingState.prototype) as InstanceType<typeof FundingState>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(migration[method]()).then(() => statements)
}

describe('Migration20261210040000_billing_funding_state', () => {
  it('adds the grace-day defaults at 0 and the nullable account overrides', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain(`add column if not exists "default_renewal_grace_days" int not null default 0`)
    expect(up).toContain(`add column if not exists "default_installation_grace_days" int not null default 0`)
    expect(up).toContain(`alter table "billing_accounts" add column if not exists "renewal_grace_days" int null`)
    expect(up).toContain(`alter table "billing_accounts" add column if not exists "installation_grace_days" int null`)
  })

  it('creates the funding table with one row per account', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain('create table if not exists "billing_account_funding"')
    expect(up).toContain(`"state" text not null default 'not_started'`)
    expect(up).toContain(
      'create unique index if not exists "billing_account_funding_account_uq" on "billing_account_funding" ("tenant_id", "bill_account_id")',
    )
  })

  it('never drops or rewrites existing data on the way up', async () => {
    for (const sql of await sqlOf('up')) expect(sql).not.toMatch(/\bdrop\b|\bupdate\b|\bdelete\b/i)
  })

  it('down removes exactly what up adds', async () => {
    const down = (await sqlOf('down')).join('\n')
    expect(down).toContain('drop table if exists "billing_account_funding"')
    for (const column of ['renewal_grace_days', 'installation_grace_days', 'default_renewal_grace_days', 'default_installation_grace_days']) {
      expect(down).toContain(`drop column if exists "${column}"`)
    }
  })
})

describe('grace days settings and account fields (BD3)', () => {
  it('default to 0 and serialize', () => {
    expect(BILLING_SETTINGS_DEFAULTS.defaultRenewalGraceDays).toBe(0)
    expect(BILLING_SETTINGS_DEFAULTS.defaultInstallationGraceDays).toBe(0)
    expect(serializeBillingSettings({} as never)).toMatchObject({ defaultRenewalGraceDays: 0, defaultInstallationGraceDays: 0 })
    expect(serializeBillingSettings({ defaultRenewalGraceDays: 3, defaultInstallationGraceDays: 10 } as never)).toMatchObject({
      defaultRenewalGraceDays: 3,
      defaultInstallationGraceDays: 10,
    })
  })

  it('accept 0-27 days only', () => {
    expect(billingSettingsUpdateSchema.safeParse({ ...base, defaultRenewalGraceDays: 27 }).success).toBe(true)
    expect(billingSettingsUpdateSchema.safeParse({ ...base, defaultRenewalGraceDays: 28 }).success).toBe(false)
    expect(billingSettingsUpdateSchema.safeParse({ ...base, defaultInstallationGraceDays: -1 }).success).toBe(false)
    expect(billingAccountUpdateSchema.safeParse({ ...base, id: '33333333-3333-4333-8333-333333333333', renewalGraceDays: null }).success).toBe(true)
    expect(billingAccountUpdateSchema.safeParse({ ...base, id: '33333333-3333-4333-8333-333333333333', installationGraceDays: 30 }).success).toBe(false)
    const created = billingAccountCreateSchema.safeParse({
      ...base,
      customerId: 'c-1',
      name: 'Acme',
      currencyCode: 'EUR',
      invoiceEmail: 'a@example.com',
      invoiceAddress: { line1: 'Main 1', city: 'Warsaw', postal_code: '00-001', country: 'PL' },
      renewalGraceDays: 3,
      installationGraceDays: 0,
    })
    expect(created.success && created.data).toMatchObject({ renewalGraceDays: 3, installationGraceDays: 0 })
  })

  it('the settings command saves them', async () => {
    const settings: Record<string, unknown> = { id: 's-1', ...base, scheduledRunEnabled: false, scheduledRunTime: '02:00', prepaidCloseDocument: 'statement' }
    const em = { findOne: jest.fn(async () => settings), execute: jest.fn(), flush: jest.fn(async () => undefined), fork: jest.fn((): unknown => em) }
    const ctx = {
      container: { resolve: jest.fn(() => em), hasRegistration: jest.fn(() => false) },
      auth: { tenantId: TENANT, orgId: ORG },
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
      organizationScope: null,
    }
    const result = await updateSettingsCommand.execute({ ...base, defaultRenewalGraceDays: 3, defaultInstallationGraceDays: 10 }, ctx as never)
    expect(settings).toMatchObject({ defaultRenewalGraceDays: 3, defaultInstallationGraceDays: 10 })
    expect(result).toMatchObject({ defaultRenewalGraceDays: 3, defaultInstallationGraceDays: 10 })
  })

  it('the funding check takes an optional processing date and account ids', () => {
    expect(billingFundingCheckSchema.safeParse({ ...base }).success).toBe(true)
    expect(billingFundingCheckSchema.safeParse({ ...base, asOfDate: '2027-01-06' }).success).toBe(true)
    expect(billingFundingCheckSchema.safeParse({ ...base, asOfDate: '2026-13-45' }).success).toBe(false)
    expect(billingFundingCheckSchema.safeParse({ ...base, asOfDate: '6 Jan' }).success).toBe(false)
  })
})

describe('funding events', () => {
  it('declares grace started, restored, lapsed and reactivated (Phase 6)', () => {
    const ids = eventsConfig.events.map((event) => event.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'billing.account.funding_grace_started',
        'billing.account.funding_restored',
        'billing.account.funding_lapsed',
        'billing.account.funding_reactivated',
      ]),
    )
  })

  it('ships the funding-check CLI command', () => {
    expect(cli.map((command) => command.command)).toContain('funding-check')
  })
})

describe('funding check as the last step of the scheduled Bill Run (BD9)', () => {
  const NOW = new Date('2027-01-06T02:00:07Z')

  function createEm() {
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === BillingSettings) return { id: 's-1', ...base, scheduledRunEnabled: true, scheduledRunTime: '02:00' }
        // The live-scope guard (directory Organization) and no run of the day yet.
        return (entity as { name?: string }).name === 'BillingRun' ? null : { id: ORG }
      }),
      execute: jest.fn(),
      fork: jest.fn((): unknown => em),
    }
    return em
  }

  const result = (mode: 'off' | 'reserve'): FundingCheckResult => ({
    mode,
    asOfDate: '2027-01-06',
    checked: 1,
    lapsed: 1,
    restored: 0,
    graceStarted: 0,
    skipped: 0,
    failed: 0,
    details: [],
  })

  it('runs after the closes, for the run day, and reports it in reserve mode', async () => {
    const calls: string[] = []
    const runBillRun = jest.fn(async () => {
      calls.push('run')
      return { billRun: { id: 'run-1', status: 'completed' }, outcomes: [] }
    })
    const fundingCheck = jest.fn(async (_em: unknown, _scope: unknown, day: string) => {
      calls.push(`check:${day}`)
      return result('reserve')
    })
    const outcome = await runScheduledBillRun(createEm() as never, {} as never, scope, {
      runBillRun: runBillRun as never,
      fundingCheck: fundingCheck as never,
      now: () => NOW,
    })
    expect(calls).toEqual(['run', 'check:2027-01-06'])
    expect(outcome).toEqual({ status: 'ran', billRunId: 'run-1', runStatus: 'completed', outcomesCount: 0, funding: result('reserve') })
  })

  it('off mode: the outcome is exactly as before', async () => {
    const outcome = await runScheduledBillRun(createEm() as never, {} as never, scope, {
      runBillRun: jest.fn(async () => ({ billRun: { id: 'run-1', status: 'completed' }, outcomes: [] })) as never,
      fundingCheck: jest.fn(async () => result('off')) as never,
      now: () => NOW,
    })
    expect(outcome).toEqual({ status: 'ran', billRunId: 'run-1', runStatus: 'completed', outcomesCount: 0 })
  })

  it('a failing check never fails the committed run', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const outcome = await runScheduledBillRun(createEm() as never, {} as never, scope, {
      runBillRun: jest.fn(async () => ({ billRun: { id: 'run-1', status: 'completed' }, outcomes: [] })) as never,
      fundingCheck: jest.fn(async () => {
        throw new Error('db down')
      }) as never,
      now: () => NOW,
    })
    errorSpy.mockRestore()
    expect(outcome).toEqual({ status: 'ran', billRunId: 'run-1', runStatus: 'completed', outcomesCount: 0 })
  })
})
