jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async (locale: string) => (locale === 'pl' ? { 'x.active': 'Aktywny' } : {})),
}))

import { anyOf, enumLabels, findCustomerIdsByName, searchAlternatives, textCondition, type SearchColumns } from '../listSearch'

const SCOPE = { organizationId: 'o-1', tenantId: 't-1' }
const COLUMNS: SearchColumns = {
  text: ['code'],
  currency: 'currencyCode',
  ids: ['id'],
  amounts: ['mrcAmount'],
  summaryAmounts: ['mrcTotal'],
  days: ['startDate'],
  labels: [{ field: 'status', options: enumLabels('x', ['active', 'pending_activation']) }],
}

describe('searchAlternatives', () => {
  it('searches text, and never puts text on a uuid column', async () => {
    expect(await searchAlternatives('SUB-1', COLUMNS)).toEqual([textCondition('code', 'SUB-1')])
    expect(await searchAlternatives('cop', COLUMNS)).toContainEqual({ currencyCode: 'COP' })
    const id = '33333333-3333-4333-8333-333333333333'
    expect(await searchAlternatives(id, COLUMNS)).toContainEqual({ id })
  })

  it('needs every word of the term, in any order', async () => {
    const [match] = await searchAlternatives('x 1', { text: ['name'] })
    expect(match).toEqual({ $and: [{ name: { $re: expect.stringMatching(/^\[xX/) } }, { name: { $re: '1' } }] })
    expect(await searchAlternatives('red', { jsonText: [{ field: 'condition', key: 'value' }] })).toEqual([
      { condition: { value: { $re: expect.any(String) } } },
    ])
  })

  it('reads a version as the list shows it, and a currency in a list of codes', async () => {
    expect(await searchAlternatives('v2', { versions: ['version'] })).toEqual([{ version: 2 }])
    expect(await searchAlternatives('2', { versions: ['version'] })).toEqual([])
    expect(await searchAlternatives('cop', { currencyList: 'codes' })).toEqual([{ codes: { $hasKey: 'COP' } }])
  })

  it('reads amounts, days and status words of any UI language', async () => {
    const amount = await searchAlternatives('79,900.00', COLUMNS)
    expect(amount).toContainEqual({ mrcAmount: { $gte: 79899.995, $lt: 79900.005 } })
    expect(amount).toContainEqual({ pricingSummary: { mrcTotal: { $gte: 79899.995, $lt: 79900.005 } } })
    expect(await searchAlternatives('Dec 16, 2026', COLUMNS)).toContainEqual({ startDate: { $gte: '2026-12-16', $lt: '2026-12-17' } })
    expect(await searchAlternatives('aktywny', COLUMNS)).toContainEqual({ status: { $in: ['active'] } })
    expect(await searchAlternatives('pending', COLUMNS)).toContainEqual({ status: { $in: ['pending_activation'] } })
  })

  it('selects no row when nothing fits, without replacing an id filter', () => {
    expect({ id: 'kept', ...anyOf([]) }).toEqual({ id: 'kept', $and: [{ id: { $in: [] } }] })
  })
})

describe('findCustomerIdsByName', () => {
  it('asks the query engine inside the caller scope', async () => {
    const query = jest.fn(async () => ({ items: [{ id: 'c-1' }] }))
    expect(await findCustomerIdsByName({ resolve: () => ({ query }) }, ' Carlos ', SCOPE)).toEqual(['c-1'])
    expect(query).toHaveBeenCalledWith(
      'customers:customer_entity',
      expect.objectContaining({ tenantId: 't-1', organizationIds: ['o-1'], filters: { display_name: { $ilike: '%Carlos%' } } }),
    )
  })

  it('does not ask without a term and survives a failed lookup', async () => {
    const query = jest.fn(async () => { throw new Error('down') })
    expect(await findCustomerIdsByName({ resolve: () => ({ query }) }, ' ', SCOPE)).toEqual([])
    expect(query).not.toHaveBeenCalled()
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await findCustomerIdsByName({ resolve: () => ({ query }) }, 'Carlos', SCOPE)).toEqual([])
    warn.mockRestore()
  })
})

it.each(['03', '$5'])('customer lookup: "%s" has no search token and matches no customer', async (term) => {
  const query = jest.fn(async () => ({ items: [{ id: 'every-customer' }] }))
  const container = { resolve: () => ({ query }) }
  expect(await findCustomerIdsByName(container, term, { tenantId: 't', organizationId: 'o' })).toEqual([])
  expect(query).not.toHaveBeenCalled()
})
