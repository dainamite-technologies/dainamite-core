/**
 * `GET /api/billing/transactions` lists `invoice_id` (spec 2026-12-10 UC-B1:
 * the close invoice a wallet debit settles), in the selected fields and in the
 * documented list item. The CRUD factory is mocked to capture the route config.
 */

const captured: { config?: { list?: { fields?: string[] } } } = {}
jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((config: unknown) => {
    captured.config = config as typeof captured.config
    return { GET: jest.fn() }
  }),
}))

import { z } from 'zod'
import { openApi } from '../../api/transactions/route'

function findObjectShapes(value: unknown, seen = new Set<unknown>()): Record<string, unknown>[] {
  if (!value || typeof value !== 'object' || seen.has(value)) return []
  seen.add(value)
  if (value instanceof z.ZodObject) {
    const shape = value.shape as Record<string, unknown>
    return [shape, ...Object.values(shape).flatMap((child) => findObjectShapes(child, seen))]
  }
  return Object.values(value as Record<string, unknown>).flatMap((child) => findObjectShapes(child, seen))
}

describe('GET /api/billing/transactions', () => {
  it('selects invoice_id next to the other source references', () => {
    const fields = captured.config?.list?.fields ?? []
    expect(fields).toEqual(expect.arrayContaining(['statement_id', 'invoice_id', 'topup_id']))
  })

  it('documents invoice_id as a nullable uuid in the list item', () => {
    const item = findObjectShapes(openApi).find((shape) => 'statement_id' in shape && 'balance_after' in shape)
    expect(item).toBeDefined()
    const invoiceId = item!.invoice_id as z.ZodTypeAny
    expect(invoiceId.safeParse(null).success).toBe(true)
    expect(invoiceId.safeParse('0b5d7a0e-2c36-4c55-9a39-3e2a4f1d8a11').success).toBe(true)
    expect(invoiceId.safeParse('nope').success).toBe(false)
  })
})
