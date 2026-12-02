import { readTargetId } from '../requestId'

const del = (url: string, body?: BodyInit) => new Request(url, { method: 'DELETE', body })
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

describe('readTargetId', () => {
  it('reads id from the JSON body', async () => {
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', JSON.stringify({ id: A })))).toBe(A)
  })
  it('reads id from the query string, which wins over the body', async () => {
    expect(await readTargetId(del(`http://x/api/cpq/pricing-tables?id=${A}`, JSON.stringify({ id: B })))).toBe(A)
  })
  it('returns null for an empty body, a non-JSON body, or a body without a string id', async () => {
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables'))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', 'not json'))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', JSON.stringify({ id: 7 })))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/pricing-tables', JSON.stringify({ id: '' })))).toBeNull()
  })
  it('returns null for an id that is not a UUID (400, not a database 500)', async () => {
    expect(await readTargetId(del('http://x/api/cpq/product-offerings?id=notauuid'))).toBeNull()
    expect(await readTargetId(del('http://x/api/cpq/product-offerings', JSON.stringify({ id: 'a1' })))).toBeNull()
  })
})
