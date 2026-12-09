/**
 * `seedAcmeBilling` bank statement step (perf spec 2026-12-08): the payment
 * import is queued in the app, so the seed stores the batch with
 * `enqueue: false`, processes it itself and only then assigns the unmatched
 * demo payments. Without that order the seed has no payments to assign.
 */
import { BillingInvoice, BillingPayment } from '@dainamite/billing/modules/billing/data/entities'
import { PAYMENT_CSV_HEADER } from '@dainamite/billing/modules/billing/lib/paymentCsv'
import { ACME_ACCOUNTS, ACME_PAYMENT_FILE_NAME, buildAcmePaymentsCsv } from '../billing-data'
import { seedAcmeBilling } from '../billing'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const anchor = new Date(Date.UTC(2026, 10, 18, 15, 30))
const IMPORT_ID = '33333333-3333-4333-8333-333333333333'

function setup(options: { existingAccounts?: number } = {}) {
  const calls: Array<{ commandId: string; input: Record<string, unknown> }> = []
  // No draft is posted (the run finds none), so the CSV keeps only the rows without an invoice placeholder.
  const { rows } = buildAcmePaymentsCsv(PAYMENT_CSV_HEADER.join(','), '2026-11-18', {})
  const importedPayments = rows.map((row, i) => ({ id: `pay-${i}`, reference: row.reference, currencyCode: row.currency }))
  const bus = {
    execute: jest.fn(async (commandId: string, { input }: { input: Record<string, unknown> }) => {
      calls.push({ commandId, input })
      if (commandId === 'billing.accounts.create') return { result: { id: `acc-${String(input.name)}` } }
      if (commandId === 'billing.runs.trigger') return { result: { billRunId: 'run-1' } }
      if (commandId === 'billing.payments.import') return { result: { importId: IMPORT_ID } }
      return { result: { ok: true } }
    }),
  }
  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === BillingInvoice) return []
    if (entity === BillingPayment) {
      // Visible only once the batch was processed.
      const processed = calls.some((c) => c.commandId === 'billing.payments.import_process' && c.input.importId === where.importId)
      return processed ? importedPayments.map((p) => ({ ...p })) : []
    }
    return []
  })
  const em = { count: jest.fn(async () => options.existingAccounts ?? 0), fork: () => ({ find }) }
  const container = {
    resolve: (name: string) => {
      if (name === 'commandBus') return bus
      if (name === 'em') return em
      throw new Error(`unexpected ${name}`)
    },
  }
  const customerIdByName = new Map(ACME_ACCOUNTS.map((a) => [a.customerName, `cust-${a.key}`]))
  const cpqAccountIds = Object.fromEntries(ACME_ACCOUNTS.filter((a) => a.fromCpq).map((a) => [a.key, `acc-cpq-${a.key}`]))
  return { calls, rows, em, container, customerIdByName, cpqAccountIds }
}

describe('seedAcmeBilling - payment import', () => {
  it('stores the batch without queueing, processes it, then assigns the unmatched demo payments', async () => {
    const env = setup()
    const result = await seedAcmeBilling(env.em as never, env.container as never, scope, env.customerIdByName, {
      now: anchor,
      cpqAccountIds: env.cpqAccountIds,
    })

    expect(env.rows.length).toBeGreaterThan(0)
    expect(result).toMatchObject({ skipped: false, payments: env.rows.length })

    const ids = env.calls.map((c) => c.commandId)
    const importAt = ids.indexOf('billing.payments.import')
    const processAt = ids.indexOf('billing.payments.import_process')
    const assignAt = ids.indexOf('billing.payments.assign')
    expect(env.calls[importAt].input).toMatchObject({ ...scope, fileName: ACME_PAYMENT_FILE_NAME, enqueue: false })
    expect(env.calls[processAt].input).toEqual({ ...scope, importId: IMPORT_ID })
    expect(importAt).toBeLessThan(processAt)
    expect(processAt).toBeLessThan(assignAt)

    // Every row marked `assignTo` gets its own payment, each payment assigned once.
    const assigns = env.calls.filter((c) => c.commandId === 'billing.payments.assign')
    const expected = env.rows.filter((r) => r.assignTo)
    expect(expected.length).toBeGreaterThan(0)
    expect(assigns).toHaveLength(expected.length)
    expect(new Set(assigns.map((a) => a.input.paymentId)).size).toBe(expected.length)
    for (const [i, row] of expected.entries()) {
      const spec = ACME_ACCOUNTS.find((a) => a.key === row.assignTo)!
      const target = spec.fromCpq ? env.cpqAccountIds[spec.key] : `acc-${spec.customerName}`
      expect(assigns[i].input.billAccountId).toBe(target)
    }
  })

  it('skips the whole seed, import included, when the demo accounts already exist', async () => {
    const env = setup({ existingAccounts: 1 })
    const result = await seedAcmeBilling(env.em as never, env.container as never, scope, env.customerIdByName, { now: anchor })
    expect(result).toEqual({ skipped: true, reason: 'demo billing accounts already exist' })
    expect(env.calls).toHaveLength(0)
  })
})
