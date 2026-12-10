/**
 * Reactivation wiring (spec 2026-12-10, Phase 6, UC-B4): the
 * `unfundedDaysPolicy` setting (default `charge`), the migration of the
 * account windows, and the labeled invoice line of a charged window.
 */
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { updateSettingsCommand } from '../../commands/settings'
import { billingSettingsUpdateSchema } from '../../data/validators'
import { BILLING_SETTINGS_DEFAULTS, serializeBillingSettings } from '../../lib/billingSettings'
import { buildRecurringLineDescriptors } from '../../lib/invoiceWriter'
import { Migration20261210050000_billing_reactivation as Reactivation } from '../../migrations/Migration20261210050000_billing_reactivation'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const base = { tenantId: TENANT, organizationId: ORG }

function sqlOf(method: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const migration = Object.create(Reactivation.prototype) as InstanceType<typeof Reactivation>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(migration[method]()).then(() => statements)
}

describe('Migration20261210050000_billing_reactivation', () => {
  it('adds the policy setting with charge as the default and the windows table, unique per account and episode', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain(`add column if not exists "unfunded_days_policy" text not null default 'charge'`)
    expect(up).toContain('create table if not exists "billing_account_no_charge_windows"')
    expect(up).toContain(`check ("reason" in ('unfunded_waived', 'unfunded_charged'))`)
    expect(up).toContain(
      'create unique index if not exists "billing_account_no_charge_windows_ref_uq" on "billing_account_no_charge_windows" ("tenant_id", "bill_account_id", "source_ref")',
    )
  })

  it('never drops or rewrites existing data on the way up', async () => {
    for (const sql of await sqlOf('up')) expect(sql).not.toMatch(/\bdrop\b|\bupdate\b|\bdelete\b/i)
  })

  it('down removes exactly what up adds', async () => {
    const down = (await sqlOf('down')).join('\n')
    expect(down).toContain('drop table if exists "billing_account_no_charge_windows"')
    expect(down).toContain('drop column if exists "unfunded_days_policy"')
  })
})

describe('unfundedDaysPolicy setting (BD6)', () => {
  it('defaults to charge, serializes and accepts charge or waive only', () => {
    expect(BILLING_SETTINGS_DEFAULTS.unfundedDaysPolicy).toBe('charge')
    expect(serializeBillingSettings({} as never)).toMatchObject({ unfundedDaysPolicy: 'charge' })
    expect(serializeBillingSettings({ unfundedDaysPolicy: 'waive' } as never)).toMatchObject({ unfundedDaysPolicy: 'waive' })
    expect(billingSettingsUpdateSchema.safeParse({ ...base, unfundedDaysPolicy: 'waive' }).success).toBe(true)
    expect(billingSettingsUpdateSchema.safeParse({ ...base, unfundedDaysPolicy: 'forgive' }).success).toBe(false)
  })

  it('the settings command saves it', async () => {
    const settings: Record<string, unknown> = { id: 's-1', ...base, scheduledRunEnabled: false, scheduledRunTime: '02:00', prepaidCloseDocument: 'statement' }
    const em = { findOne: jest.fn(async () => settings), execute: jest.fn(), flush: jest.fn(async () => undefined), fork: jest.fn((): unknown => em) }
    const ctx = {
      container: { resolve: jest.fn(() => em), hasRegistration: jest.fn(() => false) },
      auth: { tenantId: TENANT, orgId: ORG },
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
      organizationScope: null,
    }
    const result = await updateSettingsCommand.execute({ ...base, unfundedDaysPolicy: 'waive' }, ctx as never)
    expect(settings).toMatchObject({ unfundedDaysPolicy: 'waive' })
    expect(result).toMatchObject({ unfundedDaysPolicy: 'waive' })
  })
})

describe('the charged window line (product decision Q4)', () => {
  const item = { id: 'item-1', description: 'Internet 300', chargeTiming: 'in_arrears', taxRate: '0', priceBasis: 'gross' } as never
  const line = {
    billingItemId: 'item-1',
    kind: 'charge' as const,
    servicePeriodStart: new Date('2027-01-05'),
    servicePeriodEnd: new Date('2027-01-05'),
    amount: 1932.26,
    proration: { activeDays: 1, periodDays: 31 },
    quantity: 1,
    unitAmount: 1932.26,
    phase: null,
    reason: null,
  }

  it('has its own label in the invoice language and its window in the metadata', () => {
    const translate = (key: string, fallback?: string) => (key === 'billing.funding.window.charged_line' ? 'Dni bez środków, naliczone' : (fallback ?? key))
    const [descriptor] = buildRecurringLineDescriptors(
      item,
      [{ ...line, unfundedWindow: { fromDate: new Date('2027-01-05'), toDate: new Date('2027-01-05') } }],
      { translate },
    )
    expect(descriptor.description.startsWith('Internet 300: Dni bez środków, naliczone · 2027-01-05')).toBe(true)
    expect(descriptor.metadataExtra).toMatchObject({ unfunded_window: { from_date: '2027-01-05', to_date: '2027-01-05', policy: 'charge' } })
  })

  it('a line without a window is unchanged', () => {
    const [descriptor] = buildRecurringLineDescriptors(item, [line])
    expect(descriptor.description.startsWith('Internet 300 · 2027-01-05')).toBe(true)
    expect(descriptor.metadataExtra).not.toHaveProperty('unfunded_window')
  })
})
