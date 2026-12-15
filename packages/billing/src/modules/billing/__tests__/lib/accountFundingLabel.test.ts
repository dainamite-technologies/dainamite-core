import { accountFundingLabel } from '../../lib/accountFundingLabel'

describe('accountFundingLabel (Walix iteration 3, B3)', () => {
  it('grace: the last day of service', () => {
    expect(accountFundingLabel({ funding_state: 'grace', grace_until: '2026-12-21' }, true)).toEqual({ kind: 'grace', date: '2026-12-21' })
  })

  it('lapsed: the day after the last day of service', () => {
    expect(accountFundingLabel({ funding_state: 'lapsed', grace_until: '2026-12-31' }, true)).toEqual({ kind: 'lapsed', date: '2027-01-01' })
    expect(accountFundingLabel({ funding_state: 'lapsed', grace_until: null }, true)).toEqual({ kind: 'lapsed', date: null })
  })

  it('no label for other states', () => {
    for (const funding_state of ['funded', 'not_started', null, undefined]) {
      expect(accountFundingLabel({ funding_state, grace_until: null }, true)).toBeNull()
    }
  })

  it('no label once the organization left funded prepaid: the stored state is stale', () => {
    expect(accountFundingLabel({ funding_state: 'lapsed', grace_until: '2026-12-31' }, false)).toBeNull()
  })
})
