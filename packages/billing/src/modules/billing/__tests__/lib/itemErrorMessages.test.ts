import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { serverErrorCode, serverErrorField, serverErrorString } from '../../lib/apiErrors'
import { itemWriteErrorMessage } from '../../lib/itemErrorMessages'
import { formatBillingDay } from '../../lib/displayDate'
import type { LabelTranslate } from '../../lib/itemLabels'

/**
 * Billing API errors on the client: `apiCallOrThrow` fails through
 * `raiseCrudError`, which spreads the JSON body onto the thrown Error. The
 * codes (and the context fields) are read from there, then turned into a
 * translated sentence with localized dates.
 */

/** The error `apiCallOrThrow` throws for a JSON error response. */
async function thrown(status: number, body: Record<string, unknown>): Promise<unknown> {
  try {
    await raiseCrudError(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  } catch (err) {
    return err
  }
  throw new Error('raiseCrudError did not throw')
}

/** Echo translator: shows the key, the fallback and the filled params. */
const t: LabelTranslate = (key, fallback, params) => {
  const filled = (fallback ?? key).replace(/\{(\w+)\}/g, (m, k: string) => (params && params[k] !== undefined ? String(params[k]) : m))
  return `[${key}] ${filled}`
}

describe('apiErrors: reading the error apiCallOrThrow throws', () => {
  it('finds the code and extra fields at the top level of the raiseCrudError error (there is no body)', async () => {
    const err = await thrown(422, { error: 'Refused', code: 'billing.item.phase_edit_billed', billedToDate: '2026-12-31' })
    expect((err as { body?: unknown }).body).toBeUndefined()
    expect(serverErrorCode(err)).toBe('billing.item.phase_edit_billed')
    expect(serverErrorString(err, 'billedToDate')).toBe('2026-12-31')
    expect(serverErrorField(err, 'status')).toBe(422)
  })

  it('falls back to a nested body (hand-built errors)', () => {
    const err = { body: { code: 'billing.memo.exceeds_invoice', overlapToDate: null } }
    expect(serverErrorCode(err)).toBe('billing.memo.exceeds_invoice')
    expect(serverErrorField(err, 'overlapToDate')).toBeNull()
  })

  it('returns null for anything without a code', async () => {
    expect(serverErrorCode(null)).toBeNull()
    expect(serverErrorCode(new Error('boom'))).toBeNull()
    expect(serverErrorCode(await thrown(500, { error: 'Internal' }))).toBeNull()
  })
})

describe('itemWriteErrorMessage', () => {
  it('phase_edit_billed names the billed-through day, localized', async () => {
    const err = await thrown(422, { error: 'Refused', code: 'billing.item.phase_edit_billed', billedToDate: '2026-12-31' })
    const message = itemWriteErrorMessage(t, 'en', err, 'Save failed')
    expect(message).toContain('[billing.items.phases.error.edit_billed_through]')
    expect(message).toContain(formatBillingDay('2026-12-31', 'en'))
    expect(message).not.toContain('2026-12-31')
  })

  it('billing_period_change_billed names the billed-through day; without it the plain sentence', async () => {
    const withDate = await thrown(422, { code: 'billing.item.billing_period_change_billed', billedToDate: '2027-01-31' })
    expect(itemWriteErrorMessage(t, 'en', withDate, 'x')).toContain(formatBillingDay('2027-01-31', 'en'))
    const plain = await thrown(422, { code: 'billing.item.billing_period_change_billed' })
    expect(itemWriteErrorMessage(t, 'en', plain, 'x')).toContain('[billing.items.period.error.change_billed]')
  })

  it('overlap names the other period: translated status and localized dates, never the raw English server text', async () => {
    const closed = await thrown(422, {
      error: 'This status overlaps the paused period from 2026-11-16',
      code: 'billing.item.status_period_overlap',
      overlapStatus: 'paused',
      overlapFromDate: '2026-11-16',
      overlapToDate: '2026-11-30',
    })
    const message = itemWriteErrorMessage(t, 'en', closed, 'x')
    expect(message).toContain('[billing.items.status.error.overlap_closed]')
    expect(message).toContain('[billing.items.status.paused] Paused')
    expect(message).toContain(formatBillingDay('2026-11-16', 'en'))
    expect(message).toContain(formatBillingDay('2026-11-30', 'en'))
    expect(message).not.toContain('overlaps the paused period')

    const open = await thrown(422, { code: 'billing.item.status_period_overlap', overlapStatus: 'suspended', overlapFromDate: '2026-11-16', overlapToDate: null })
    expect(itemWriteErrorMessage(t, 'en', open, 'x')).toContain('[billing.items.status.error.overlap_open]')
  })

  it.each([
    ['billing.item.status_period_read_only', 'billing.items.status.error.read_only'],
    ['billing.item.status_period_recurring_only', 'billing.items.status.error.recurring_only'],
    ['billing.item.status_period_end_before_start', 'billing.items.status.error.end_before_start'],
  ])('%s gets its translated sentence', async (code, key) => {
    expect(itemWriteErrorMessage(t, 'en', await thrown(422, { error: 'server text', code }), 'x')).toContain(`[${key}]`)
  })

  it('any other code is looked up as an i18n key with the server text as fallback; no code: server text, then the fallback', async () => {
    const priceChange = await thrown(422, { error: 'The price cannot be changed on this date', code: 'billing.item.price_change_after_end' })
    expect(itemWriteErrorMessage(t, 'en', priceChange, 'x')).toBe('[billing.item.price_change_after_end] The price cannot be changed on this date')
    expect(itemWriteErrorMessage(t, 'en', await thrown(500, { error: 'Database down' }), 'Save failed')).toBe('Database down')
    expect(itemWriteErrorMessage(t, 'en', {}, 'Save failed')).toBe('Save failed')
  })
})
