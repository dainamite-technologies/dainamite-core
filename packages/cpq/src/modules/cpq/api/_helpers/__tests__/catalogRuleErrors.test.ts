import { CpqCatalogRuleError } from '../../../services/catalogRuleError'
import { catalogRuleErrorResponse, relationshipUniqueViolationResponse } from '../catalogRuleErrors'

describe('catalogRuleErrorResponse', () => {
  it('answers a rule violation with its status, code and message', async () => {
    const response = catalogRuleErrorResponse(new CpqCatalogRuleError('V-REL-5', 'cardinalityMax must be >= cardinalityMin'))
    expect(response?.status).toBe(400)
    expect(await response?.json()).toEqual({ error: 'V-REL-5: cardinalityMax must be >= cardinalityMin', code: 'V-REL-5' })
  })

  it('passes the per-attribute details through', async () => {
    const details = [{ rule: 'V-OFF-3', attribute: 'bandwidth', message: 'Bandwidth is required' }]
    const response = catalogRuleErrorResponse(new CpqCatalogRuleError('V-OFF-3', 'Bandwidth is required', 400, details))
    expect((await response?.json()).details).toEqual(details)
  })

  it('keeps a 409 status for duplicates', () => {
    expect(catalogRuleErrorResponse(new CpqCatalogRuleError('RELATIONSHIP_EXISTS', 'x', 409))?.status).toBe(409)
  })

  it('returns null for anything else', () => {
    expect(catalogRuleErrorResponse(new Error('boom'))).toBeNull()
  })
})

describe('relationshipUniqueViolationResponse', () => {
  it.each([
    ['a Postgres unique_violation', { code: '23505' }],
    ['a MikroORM UniqueConstraintViolationException', { name: 'UniqueConstraintViolationException' }],
  ])('answers 409 RELATIONSHIP_EXISTS for %s', async (_label, err) => {
    const response = relationshipUniqueViolationResponse(err)
    expect(response?.status).toBe(409)
    expect((await response?.json()).code).toBe('RELATIONSHIP_EXISTS')
  })

  it('returns null for other errors', () => {
    expect(relationshipUniqueViolationResponse(new Error('boom'))).toBeNull()
  })
})
