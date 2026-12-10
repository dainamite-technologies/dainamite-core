/**
 * Invoice at prepaid close (spec 2026-12-10, Phase 4, UC-B1): the setting,
 * its validation (BD7: `invoice` needs VAT at consumption), its migration,
 * and the top-up capture without a fiscal receipt in `invoice` mode.
 */
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { CLOSE_DOCUMENT_NEEDS_CONSUMPTION, updateSettingsCommand } from '../../commands/settings'
import { BILLING_SETTINGS_DEFAULTS, serializeBillingSettings } from '../../lib/billingSettings'
import { closeDocumentOf } from '../../lib/prepaidConfig'
import { captureTopup } from '../../lib/topupCapture'
import { billingSettingsUpdateSchema } from '../../data/validators'
import { Migration20261210030000_billing_invoice_at_close as InvoiceAtClose } from '../../migrations/Migration20261210030000_billing_invoice_at_close'
import { createPrepaidMockEm } from '../helpers/prepaidMockEm'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const base = { tenantId: TENANT, organizationId: ORG }

function settingsEnv(initial: Record<string, unknown> = {}) {
  const settings: Record<string, unknown> = {
    id: 's-1',
    tenantId: TENANT,
    organizationId: ORG,
    scheduledRunEnabled: false,
    scheduledRunTime: '02:00',
    numberMasks: null,
    defaultPaymentTermsDays: 14,
    defaultTaxRate: '23',
    prepaidTaxPoint: 'topup',
    prepaidCloseDocument: 'statement',
    ...initial,
  }
  const em = {
    findOne: jest.fn(async () => settings),
    execute: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn((): unknown => em),
  }
  const ctx = {
    container: { resolve: jest.fn(() => em), hasRegistration: jest.fn(() => false) },
    auth: { tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    organizationScope: null,
  }
  return { settings, em, ctx }
}

describe('prepaidCloseDocument setting', () => {
  it('defaults to statement, so every organization keeps today\'s close', () => {
    expect(BILLING_SETTINGS_DEFAULTS.prepaidCloseDocument).toBe('statement')
    expect(serializeBillingSettings({ prepaidCloseDocument: undefined } as never).prepaidCloseDocument).toBe('statement')
    expect(serializeBillingSettings({ prepaidCloseDocument: 'invoice' } as never).prepaidCloseDocument).toBe('invoice')
  })

  it('accepts statement and invoice only', () => {
    expect(billingSettingsUpdateSchema.safeParse({ ...base, prepaidCloseDocument: 'invoice' }).success).toBe(true)
    expect(billingSettingsUpdateSchema.safeParse({ ...base, prepaidCloseDocument: 'receipt' }).success).toBe(false)
  })

  it('takes effect only together with VAT at consumption', () => {
    expect(closeDocumentOf({ prepaidCloseDocument: 'invoice', prepaidTaxPoint: 'consumption' })).toBe('invoice')
    expect(closeDocumentOf({ prepaidCloseDocument: 'invoice', prepaidTaxPoint: 'topup' })).toBe('statement')
    expect(closeDocumentOf({ prepaidCloseDocument: 'statement', prepaidTaxPoint: 'consumption' })).toBe('statement')
  })

  it('saves invoice when VAT is charged at consumption (in the same update too)', async () => {
    const env = settingsEnv()
    const result = await updateSettingsCommand.execute(
      { ...base, prepaidTaxPoint: 'consumption', prepaidCloseDocument: 'invoice' },
      env.ctx as never,
    )
    expect(env.settings).toMatchObject({ prepaidTaxPoint: 'consumption', prepaidCloseDocument: 'invoice' })
    expect(env.em.flush).toHaveBeenCalled()
    expect(result.prepaidCloseDocument).toBe('invoice')
  })

  it('refuses invoice with VAT at top-up (422, nothing saved)', async () => {
    const env = settingsEnv()
    await expect(updateSettingsCommand.execute({ ...base, prepaidCloseDocument: 'invoice' }, env.ctx as never)).rejects.toMatchObject({
      status: 422,
      body: expect.objectContaining({
        code: CLOSE_DOCUMENT_NEEDS_CONSUMPTION,
        fieldErrors: { prepaidCloseDocument: CLOSE_DOCUMENT_NEEDS_CONSUMPTION },
      }),
    })
    expect(env.em.flush).not.toHaveBeenCalled()
  })

  it('refuses moving VAT back to top-up while the close writes invoices', async () => {
    const env = settingsEnv({ prepaidTaxPoint: 'consumption', prepaidCloseDocument: 'invoice' })
    await expect(updateSettingsCommand.execute({ ...base, prepaidTaxPoint: 'topup' }, env.ctx as never)).rejects.toMatchObject({
      status: 422,
    })
    expect(env.em.flush).not.toHaveBeenCalled()
  })
})

describe('top-up capture in invoice mode (BD7: the close invoice is the fiscal document)', () => {
  const account = { id: 'acct-1', organizationId: ORG, tenantId: TENANT, currencyCode: 'COP' }
  const topup = () => ({
    id: 'topup-1',
    status: 'pending',
    amount: '50000.0000',
    paymentId: 'pay-1',
    providerKey: 'cash',
    billAccountId: 'acct-1',
    tenantId: TENANT,
    organizationId: ORG,
  })
  const receipts = (em: ReturnType<typeof createPrepaidMockEm>) =>
    em.persisted.filter((row) => (row as { documentType?: string }).documentType === 'receipt')

  it('credits the wallet and writes no receipt', async () => {
    const row = topup()
    const em = createPrepaidMockEm({ topup: row, balance: { tenantId: TENANT, billAccountId: 'acct-1', balance: '0.0000' } })
    const result = await captureTopup(em as never, { topup: row as never, account, taxRate: 0, closeDocument: 'invoice' })
    expect(result).toMatchObject({ status: 'captured', balanceAfter: '50000.0000' })
    expect(result.receiptInvoiceId).toBeUndefined()
    expect(receipts(em)).toHaveLength(0)
    expect(em.sequenceClaims).toHaveLength(0)
    expect(row).toMatchObject({ status: 'captured', receiptInvoiceId: null })
  })

  it('reads the setting when the caller did not pass it', async () => {
    const row = topup()
    const em = createPrepaidMockEm({
      topup: row,
      balance: { tenantId: TENANT, billAccountId: 'acct-1', balance: '0.0000' },
      configs: { 'prepaid.tax_point': 'consumption' },
    })
    const baseFindOne = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation((async (entity: { name?: string }, where: Record<string, unknown>) => {
      const found = await baseFindOne(entity, where)
      return entity.name === 'BillingSettings' ? { ...(found as object), prepaidCloseDocument: 'invoice' } : found
    }) as never)
    await captureTopup(em as never, { topup: row as never, account, taxRate: 0 })
    expect(receipts(em)).toHaveLength(0)
  })

  it('statement mode: the receipt is written as before', async () => {
    const row = topup()
    const em = createPrepaidMockEm({ topup: row, balance: { tenantId: TENANT, billAccountId: 'acct-1', balance: '0.0000' } })
    const result = await captureTopup(em as never, { topup: row as never, account, taxRate: 0 })
    expect(result.receiptInvoiceId).toBeTruthy()
    expect(em.sequenceClaims).toEqual(['receipt'])
  })
})

function sqlOf(method: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const migration = Object.create(InvoiceAtClose.prototype) as InstanceType<typeof InvoiceAtClose>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(migration[method]()).then(() => statements)
}

describe('Migration20261210030000_billing_invoice_at_close', () => {
  it('adds the close document with a statement default and a check on its values', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain(`add column if not exists "prepaid_close_document" text not null default 'statement'`)
    expect(up).toContain(`check ("prepaid_close_document" in ('statement', 'invoice'))`)
  })

  it('links wallet debits to invoices and flags wallet-settled invoices', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain(`alter table "billing_account_transactions" add column if not exists "invoice_id" uuid null`)
    expect(up).toContain(`alter table "billing_invoices" add column if not exists "settled_from_wallet" boolean not null default false`)
  })

  it('never drops or rewrites existing data on the way up', async () => {
    for (const sql of await sqlOf('up')) {
      expect(sql).not.toMatch(/\bdrop\b|\bupdate\b|\bdelete\b/i)
    }
  })

  it('down removes exactly what up adds', async () => {
    const down = (await sqlOf('down')).join('\n')
    expect(down).toContain('drop column if exists "settled_from_wallet"')
    expect(down).toContain('drop index if exists "billing_account_transactions_invoice_idx"')
    expect(down).toContain('drop column if exists "invoice_id"')
    expect(down).toContain('drop constraint if exists "billing_settings_prepaid_close_document_check"')
    expect(down).toContain('drop column if exists "prepaid_close_document"')
  })
})
