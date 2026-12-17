/**
 * `GET /api/billing/payment-imports/[id]`: an id that is not a uuid answers
 * 404 without touching the database (the raw SQL cast used to answer 500).
 */

const execute = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({ execute }) }
      throw new Error(`unexpected ${name}`)
    },
  })),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'u-1', tenantId: 't-1', orgId: 'o-1' })),
}))
jest.mock('@open-mercato/shared/lib/auth/organizationScope', () => ({
  resolveActiveOrganizationId: jest.fn(() => 'o-1'),
  organizationScopeRequiredResponse: jest.fn(),
}))

import { GET } from '../../api/payment-imports/[id]/route'

const url = 'http://localhost/api/billing/payment-imports/x'
const call = (id: string) => GET(new Request(url), { params: Promise.resolve({ id }) })

beforeEach(() => execute.mockReset())

describe('GET /api/billing/payment-imports/[id]', () => {
  it('answers 404 for an id that is not a uuid, without a query', async () => {
    const res = await call('not-a-uuid')
    expect(res.status).toBe(404)
    expect(execute).not.toHaveBeenCalled()
  })

  it('reads the batch scoped to the tenant and organization', async () => {
    const id = '0b5d7a0e-2c36-4c55-9a39-3e2a4f1d8a11'
    execute.mockResolvedValueOnce([{ id, status: 'completed' }])
    const res = await call(id)
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ import: { id, status: 'completed' } })
    expect(execute.mock.calls[0][1]).toEqual([id, 't-1', 'o-1'])
    // Says whether the file is kept (retry), never returns the file itself.
    expect(execute.mock.calls[0][0]).toContain('(source_content IS NOT NULL) AS file_stored')
    expect(execute.mock.calls[0][0]).not.toMatch(/SELECT[^]*\bsource_content,/)
  })

  it('answers 404 when no batch matches', async () => {
    execute.mockResolvedValueOnce([])
    const res = await call('0b5d7a0e-2c36-4c55-9a39-3e2a4f1d8a11')
    expect(res.status).toBe(404)
  })
})

describe('GET /api/billing/payment-imports (list)', () => {
  it('answers 400 for a page size over the limit, without a query', async () => {
    const { GET: list } = await import('../../api/payment-imports/route')
    const res = await list(new Request('http://localhost/api/billing/payment-imports?pageSize=500'))
    expect(res.status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })
})
