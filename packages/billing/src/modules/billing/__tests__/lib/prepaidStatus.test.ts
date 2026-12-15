/**
 * Walix item 12: the wallet card showed "- COP" while the account header
 * showed 79,900 COP. The credit read needs `billing.credit.view`; a role
 * without it got a 403 and the shared load lost the balance too.
 */
import { loadPrepaidStatus } from '../../lib/prepaidStatus'

const balance = { balance: '79900.0000', balanceStatus: 'ok' as const }
const credit = { creditUsed: '0.0000', creditLimit: '100000.0000' }
const forbidden = () => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))

describe('loadPrepaidStatus', () => {
  it('returns both values when both reads succeed', async () => {
    await expect(loadPrepaidStatus(async () => balance, async () => credit)).resolves.toEqual({ balance, credit })
  })

  it('keeps the balance when the credit read is forbidden', async () => {
    await expect(loadPrepaidStatus(async () => balance, forbidden)).resolves.toEqual({ balance, credit: null })
  })

  it('keeps the credit when the balance read fails, and never rejects', async () => {
    await expect(loadPrepaidStatus(forbidden, async () => credit)).resolves.toEqual({ balance: null, credit })
    await expect(loadPrepaidStatus(forbidden, forbidden)).resolves.toEqual({ balance: null, credit: null })
  })

  it('never calls the credit read for a role without billing.credit.view (null loader)', async () => {
    // Walix iteration 2, B3: catching the 403 was not enough, the framework
    // had already toasted "Access denied"; the read must not go out at all.
    await expect(loadPrepaidStatus(async () => balance, null)).resolves.toEqual({ balance, credit: null })
  })

  it('starts both reads at once', async () => {
    const order: string[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const pending = loadPrepaidStatus(
      async () => { order.push('balance'); await gate; return balance },
      async () => { order.push('credit'); return credit },
    )
    await Promise.resolve()
    expect(order).toEqual(['balance', 'credit'])
    release()
    await expect(pending).resolves.toEqual({ balance, credit })
  })
})
