import amended from '../subscription-amended-log'
import cancelled from '../subscription-cancelled-log'
import merged from '../subscription-merged-log'
import renewed from '../subscription-renewed-log'
import superseded from '../subscription-superseded-log'

// The ARC log subscribers must read the fields the emitters in
// services/cpqOrderService.ts really send (no `undefined` in the log line).
const envelope = { tenantId: 't', organizationId: 'o', sourceQuoteId: 'q1', sourceOrderId: 'o1', timestamp: '2026-12-01T00:00:00Z' }

describe('ARC log subscribers', () => {
  let info: jest.SpyInstance
  beforeEach(() => {
    info = jest.spyOn(console, 'info').mockImplementation(() => undefined)
  })
  afterEach(() => info.mockRestore())

  const line = () => info.mock.calls[0].map(String).join(' ')

  it('amended logs effective date and item counts', async () => {
    await amended({ ...envelope, subscriptionId: 's1', customerId: 'c', effectiveDate: '2026-12-01', addedItems: [{}], removedSubscriptionItemIds: ['x', 'y'], changedItems: [] })
    expect(line()).toBe('[cpq.arc] amended s1 effective=2026-12-01 items +1 -2 ~0 order=o1')
  })

  it('renewed logs the new term', async () => {
    await renewed({ ...envelope, subscriptionId: 's1', customerId: 'c', newTermStart: '2027-01-01', newTermEnd: '2027-12-31', addedItems: [], removedSubscriptionItemIds: [], changedItems: [{}] })
    expect(line()).toBe('[cpq.arc] renewed s1 term=2027-01-01..2027-12-31 items +0 -0 ~1 order=o1')
  })

  it('cancelled logs the effective date', async () => {
    await cancelled({ ...envelope, subscriptionId: 's1', customerId: 'c', effectiveDate: '2026-12-31' })
    expect(line()).toBe('[cpq.arc] cancelled s1 effective=2026-12-31 order=o1')
  })

  it('merged logs the merged subscription and source count', async () => {
    await merged({ ...envelope, mergedSubscriptionId: 'm1', sourceSubscriptionIds: ['a', 'b'] })
    expect(line()).toBe('[cpq.arc] merged m1 from 2 sources order=o1')
  })

  it('superseded logs the effective date', async () => {
    await superseded({ ...envelope, subscriptionId: 'a', effectiveDate: '2027-01-01' })
    expect(line()).toBe('[cpq.arc] superseded a effective=2027-01-01 order=o1')
  })

  it('never logs undefined for a real payload', async () => {
    await amended({ ...envelope, subscriptionId: 's1', customerId: 'c', effectiveDate: '2026-12-01', addedItems: [], removedSubscriptionItemIds: [], changedItems: [] })
    expect(line()).not.toContain('undefined')
  })
})
