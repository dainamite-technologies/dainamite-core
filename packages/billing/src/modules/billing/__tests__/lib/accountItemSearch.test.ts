/** Search of the columns only the Items tab of an account shows. */
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: jest.fn(async () => ({})) }))

import type { EntityManager } from '@mikro-orm/postgresql'
import { accountItemConditions } from '../../lib/accountItemSearch'

const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

async function search(term: string, scope: Record<string, unknown> = {}) {
  const execute = jest.fn(async (_sql: string, _params: unknown[]) => [{ id: 'item-1' }])
  const value = { em: { execute } as unknown as EntityManager, tenantId: 't-1', organizationIds: [ORG], billAccountId: ACCOUNT, ...scope }
  const conditions = await accountItemConditions(term, value)
  return { conditions, call: execute.mock.calls[0] }
}

it.each(['79900', 'due since', '2027-01-16', 'suspended', 'tiered', 'gross', 'every year', 'every 3 months', 'open-ended', 'Jan 15'])('"%s": binds every placeholder, inside the account', async (term) => {
  const { conditions, call } = await search(term)
  expect(conditions).toEqual([{ field: 'id', op: 'in', value: ['item-1'] }])
  const [sql, params] = call
  expect((sql.match(/\?/g) ?? []).length).toBe(params.length)
  expect(params.slice(0, 3)).toEqual(['t-1', `{${ORG}}`, ACCOUNT])
})

it('reads the own period of an item with its length', async () => {
  const { call: [sql, params] } = await search('every 3 months')
  expect(sql).toContain('i.billing_period_unit')
  expect(params.slice(-3)).toEqual(['recurring', 'monthly', 3])
  expect((await search('every year')).call[1].slice(-3)).toEqual(['recurring', 'annually', 1])
  for (const term of ['count', 'every 1 month', '3']) expect((await search(term)).call[0]).not.toContain('i.billing_period_unit')
})

it('reads nothing for a list of many accounts, without a scope or without a term', async () => {
  for (const { conditions, call } of [
    await search('79900', { billAccountId: undefined }),
    await search('79900', { organizationIds: [] }),
    await search(' '),
  ]) {
    expect(conditions).toEqual([])
    expect(call).toBeUndefined()
  }
})
