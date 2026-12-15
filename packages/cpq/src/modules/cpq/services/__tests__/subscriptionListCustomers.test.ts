/**
 * Spec 2026-12-15 Walix iteration 2, C2: subscription list rows carry the
 * customer's name and kind (one batched read per page), so the list and the
 * AI tools name and link the customer instead of showing its id.
 */
const resolveCustomerRefs = jest.fn()
jest.mock('../../lib/customerDisplayName', () => ({
  ...jest.requireActual('../../lib/customerDisplayName'),
  resolveCustomerRefs: (...args: unknown[]) => resolveCustomerRefs(...args),
}))
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

import { DefaultCpqInventoryService } from '../cpqInventoryService'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'

const rows = [
  { id: 's1', name: 'Fiber 1G', customerId: 'person-1' },
  { id: 's2', name: 'Fiber 300', customerId: 'company-1' },
  { id: 's3', name: 'Old', customerId: 'gone' },
]

beforeEach(() => {
  resolveCustomerRefs.mockReset()
  resolveCustomerRefs.mockResolvedValue(new Map([
    ['person-1', { name: 'Ana Gómez', kind: 'person' }],
    ['company-1', { name: 'Acme', kind: 'company' }],
  ]))
})

it.each([
  ['listSubscriptions', (service: DefaultCpqInventoryService) => service.listSubscriptions({}, SCOPE)],
  ['findExpiringSubscriptions', (service: DefaultCpqInventoryService) => service.findExpiringSubscriptions({}, SCOPE)],
])('%s adds customerName and customerKind to every row', async (_name, list) => {
  const em = createMockEm()
  em.findAndCount.mockResolvedValueOnce([rows.map((row) => ({ ...row })), 3])
  const service = new DefaultCpqInventoryService(em as unknown as never)

  const result = await list(service)

  expect(result.items.map((row) => [row.id, row.customerName, row.customerKind])).toEqual([
    ['s1', 'Ana Gómez', 'person'],
    ['s2', 'Acme', 'company'],
    ['s3', null, null],
  ])
  expect(result.total).toBe(3)
  expect(resolveCustomerRefs).toHaveBeenCalledTimes(1)
  expect(resolveCustomerRefs).toHaveBeenCalledWith(em, ['person-1', 'company-1', 'gone'], SCOPE)
})
