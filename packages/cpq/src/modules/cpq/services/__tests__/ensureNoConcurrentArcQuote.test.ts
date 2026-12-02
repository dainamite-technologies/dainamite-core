/**
 * XD-250 ARC: a subscription with another non-terminal ARC quote answers 409.
 * The message names the conflicting quote by its number, never its id
 * (display rule); the id stays in `details` for the "Open quote" redirect.
 */

import { SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import { CpqQuoteConfiguration, CpqQuoteTargetSubscription } from '../../data/entities'
import { QuotingError, ensureNoConcurrentArcQuote } from '../cpqQuotingService'

const SCOPE = { organizationId: 'org-1', tenantId: 'tenant-1' }

function emWith(opts: { status: string; quoteNumber: string | null }) {
  return {
    find: jest.fn(async (entity: unknown) => {
      if (entity === CpqQuoteTargetSubscription) return [{ quoteId: 'cfg-1', subscriptionId: 'sub-1' }]
      if (entity === CpqQuoteConfiguration) return [{ id: 'cfg-1', quoteId: 'sales-quote-uuid', cpqStatus: opts.status }]
      return []
    }),
    findOne: jest.fn(async (entity: unknown) =>
      entity === SalesQuote && opts.quoteNumber ? { id: 'sales-quote-uuid', quoteNumber: opts.quoteNumber } : null,
    ),
  }
}

async function conflict(em: ReturnType<typeof emWith>) {
  return ensureNoConcurrentArcQuote(em as never, 'sub-1', SCOPE).then(
    () => null,
    (err: unknown) => err as QuotingError,
  )
}

describe('ensureNoConcurrentArcQuote', () => {
  it('409 names the conflicting quote by number and keeps its id only in details', async () => {
    const err = await conflict(emWith({ status: 'draft', quoteNumber: 'Q-00042' }))
    expect(err).toBeInstanceOf(QuotingError)
    expect(err?.status).toBe(409)
    expect(err?.message).toBe('Subscription has another ARC quote in progress (Q-00042)')
    expect(err?.message).not.toContain('sales-quote-uuid')
    expect(err?.details).toEqual({ existingQuoteId: 'sales-quote-uuid', existingQuoteNumber: 'Q-00042', existingQuoteStatus: 'draft' })
  })

  it('without a quote number the message carries no id at all', async () => {
    const err = await conflict(emWith({ status: 'draft', quoteNumber: null }))
    expect(err?.message).toBe('Subscription has another ARC quote in progress')
    expect(err?.details).toMatchObject({ existingQuoteId: 'sales-quote-uuid', existingQuoteNumber: null })
  })

  it('a terminal ARC quote is no conflict', async () => {
    await expect(ensureNoConcurrentArcQuote(emWith({ status: 'accepted', quoteNumber: 'Q-1' }) as never, 'sub-1', SCOPE)).resolves.toBeUndefined()
  })
})
