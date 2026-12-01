/**
 * Placeholder persistent subscriber for `cpq.subscription.renewed`.
 * Standalone-renew only — merge-renew fires `cpq.subscription.merged`.
 */
export const metadata = {
  event: 'cpq.subscription.renewed',
  persistent: true,
  id: 'cpq-subscription-renewed-log',
}

const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0)

export default async function handler(payload: Record<string, unknown>): Promise<void> {
  console.info(
    '[cpq.arc] renewed',
    payload.subscriptionId,
    `term=${payload.newTermStart}..${payload.newTermEnd}`,
    `items +${count(payload.addedItems)} -${count(payload.removedSubscriptionItemIds)} ~${count(payload.changedItems)}`,
    'order=' + payload.sourceOrderId,
  )
}
