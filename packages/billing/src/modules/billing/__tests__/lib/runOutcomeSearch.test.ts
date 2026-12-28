/** Search of the bill run outcomes: columns that live on the run, the invoices and the cycles. */
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: jest.fn(async () => ({})) }))

import type { EntityManager } from '@mikro-orm/postgresql'
import { buildRunOutcomeSearch, type RunOutcomeList } from '../../lib/runOutcomeSearch'

const RUN = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

async function search(term: string, list: RunOutcomeList, organizationIds: string[] = [ORG]) {
  const execute = jest.fn(async (sql: string, _params: unknown[]) =>
    sql.includes('billing_run_outcomes o') ? [{ id: 'outcome-1' }] : sql.includes('billing_accounts') ? [{ id: ACCOUNT }] : [],
  )
  const scope = { em: { execute } as unknown as EntityManager, tenantId: 't-1', organizationIds, billAccountId: list.billAccountId }
  const conditions = await buildRunOutcomeSearch(term, scope, list)
  const queries = execute.mock.calls.filter(([sql]) => sql.includes('billing_run_outcomes o'))
  return { conditions, queries }
}

it('finds outcomes by the invoice number, narrowed to the run', async () => {
  const { conditions, queries } = await search('INV-7', { billRunId: RUN })
  expect(conditions).toContainEqual({ field: 'id', op: 'in', value: ['outcome-1'] })
  const [sql, params] = queries.find(([text]) => text.includes('billing_invoices'))!
  expect(params).toEqual(['t-1', `{${ORG}}`, RUN, '%inv-7%'])
  // Text compared with a uuid column would read every invoice of the tenant.
  expect(sql).not.toContain('id::text')
})

it('binds every placeholder in the order of the SQL', async () => {
  const { queries } = await search('2026-12-16', { billAccountId: ACCOUNT })
  // Error, document, run and bill date.
  expect(queries).toHaveLength(4)
  for (const [sql, params] of queries) {
    expect((sql.match(/\?/g) ?? []).length).toBe(params.length)
    expect(params.slice(0, 3)).toEqual(['t-1', `{${ORG}}`, ACCOUNT])
  }
})

it('searches only the columns the table shows', async () => {
  // One run: the mode is the same for every row and not a column. One account: neither is its name.
  expect((await search('real', { billRunId: RUN })).queries.some(([sql]) => sql.includes('billing_runs'))).toBe(false)
  expect((await search('real', { billAccountId: ACCOUNT })).queries.some(([sql]) => sql.includes('billing_runs'))).toBe(true)
  const byAccount = { field: 'bill_account_id', op: 'in', value: [ACCOUNT] }
  expect((await search('Carlos', { billRunId: RUN })).conditions).toContainEqual(byAccount)
  expect((await search('Carlos', { billAccountId: ACCOUNT })).conditions).not.toContainEqual(byAccount)
})

it('finds the bill dates shown as "Statement <date>"', async () => {
  const { queries } = await search('statement', { billAccountId: ACCOUNT })
  expect(queries.some(([sql]) => sql.includes("c.cycle ->> 'statement_id' IS NOT NULL"))).toBe(true)
})

it('searches the warnings of a run by their words and values, and not on the account tab', async () => {
  const warnings = (queries: Array<[string, unknown[]]>) => queries.filter(([sql]) => sql.includes('o.warnings'))
  const byValue = warnings((await search('sms', { billRunId: RUN })).queries)
  expect(byValue).toHaveLength(2)
  for (const [, params] of byValue) expect(params).toEqual(['t-1', `{${ORG}}`, RUN, '%sms%'])
  const [[sql]] = warnings((await search('no matching item', { billRunId: RUN })).queries).slice(-1)
  expect(sql).toContain("o.warnings ->> 'unmatched_usage_uoms'")
  expect(warnings((await search('sms', { billAccountId: ACCOUNT })).queries)).toHaveLength(0)
  // "{units}" is a placeholder of the text, not a word the page shows.
  expect(warnings((await search('units', { billRunId: RUN })).queries).some(([text]) => text.includes('COALESCE'))).toBe(false)
})

it('reads the error text of this run only', async () => {
  const { queries } = await search('timeout', { billRunId: RUN })
  const [, params] = queries.find(([sql]) => sql.includes('o.error_message'))!
  expect(params).toEqual(['t-1', `{${ORG}}`, RUN, '%timeout%'])
})

it('refuses to search the outcomes of a whole organization', async () => {
  await expect(search('INV-7', {})).rejects.toMatchObject({ status: 400 })
})

it('reads no outcome without an organization scope, and is null without a term', async () => {
  expect((await search('INV-7', { billRunId: RUN }, [])).queries).toHaveLength(0)
  expect((await search(' ', {})).conditions).toBeNull()
})
