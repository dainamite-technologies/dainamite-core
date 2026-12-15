/**
 * @jest-environment node
 *
 * The billing item page lists a funded prepaid account's unfunded windows
 * under the status periods (UC-B4, BD6). The funding route answers 409
 * `billing.reservation.not_prepaid` for a postpaid account, so the line view
 * reads it for a prepaid account only (Walix iteration 2 UI test follow-up).
 */
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))

import { readsAccountWindows } from '../ItemScheduleSections'

describe('readsAccountWindows', () => {
  it('reads the funding of a prepaid account the role may read', () => {
    expect(readsAccountWindows('granted', 'prepaid')).toBe(true)
    expect(readsAccountWindows('unknown', 'prepaid')).toBe(true)
  })

  it('never reads the funding of a postpaid account', () => {
    expect(readsAccountWindows('granted', 'postpaid')).toBe(false)
    expect(readsAccountWindows('unknown', 'postpaid')).toBe(false)
  })

  it('does not read while the billing mode is unknown', () => {
    expect(readsAccountWindows('granted', null)).toBe(false)
    expect(readsAccountWindows('granted', undefined)).toBe(false)
  })

  it('does not read without billing.funding.view or while the access is loading', () => {
    expect(readsAccountWindows('denied', 'prepaid')).toBe(false)
    expect(readsAccountWindows('pending', 'prepaid')).toBe(false)
  })
})
