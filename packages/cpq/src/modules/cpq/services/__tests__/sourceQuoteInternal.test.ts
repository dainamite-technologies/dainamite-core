import { CpqQuoteConfiguration } from '../../data/entities'
import { findInternalQuoteIds, withSourceQuoteInternal } from '../sourceQuoteInternal'

const scope = { organizationId: 'org', tenantId: 'tenant' }

function emWith(internalIds: string[]) {
  return { find: jest.fn(async () => internalIds.map((id) => ({ id }))) }
}

describe('findInternalQuoteIds (spec 2026-12-15, C1)', () => {
  it('reads only internal quotes of the scope, once for the distinct ids', async () => {
    const em = emWith(['q1'])
    const result = await findInternalQuoteIds(em as never, ['q1', 'q2', 'q1', null, undefined, ''], scope)
    expect([...result]).toEqual(['q1'])
    expect(em.find).toHaveBeenCalledTimes(1)
    expect(em.find).toHaveBeenCalledWith(
      CpqQuoteConfiguration,
      { id: { $in: ['q1', 'q2'] }, organizationId: 'org', tenantId: 'tenant', isInternal: true },
      { fields: ['id'] },
    )
  })

  it('skips the read when no row has a quote', async () => {
    const em = emWith([])
    expect((await findInternalQuoteIds(em as never, [null, undefined], scope)).size).toBe(0)
    expect(em.find).not.toHaveBeenCalled()
  })
})

describe('withSourceQuoteInternal', () => {
  it('marks rows of internal quotes and treats missing quotes as standard', async () => {
    const em = emWith(['q1'])
    const rows = await withSourceQuoteInternal(em as never, [
      { id: 'a', sourceQuoteId: 'q1' },
      { id: 'b', sourceQuoteId: 'missing' },
      { id: 'c', sourceQuoteId: null },
    ], scope)
    expect(rows).toEqual([
      { id: 'a', sourceQuoteId: 'q1', sourceQuoteInternal: true },
      { id: 'b', sourceQuoteId: 'missing', sourceQuoteInternal: false },
      { id: 'c', sourceQuoteId: null, sourceQuoteInternal: false },
    ])
  })
})
