import { readTargetId } from '../requestId'

const del = (url: string, body?: BodyInit) => new Request(url, { method: 'DELETE', body })

describe('readTargetId', () => {
  it('reads id from the JSON body', async () => {
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', JSON.stringify({ id: 'a1' })))).toBe('a1')
  })
  it('reads id from the query string, which wins over the body', async () => {
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables?id=q1', JSON.stringify({ id: 'b1' })))).toBe('q1')
  })
  it('returns null for an empty body, a non-JSON body, or a body without a string id', async () => {
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables'))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', 'not json'))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', JSON.stringify({ id: 7 })))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', JSON.stringify({ id: '' })))).toBeNull()
  })
})
