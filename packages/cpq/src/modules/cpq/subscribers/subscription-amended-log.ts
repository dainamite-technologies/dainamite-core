/**
 * Placeholder persistent subscriber for `cpq.subscription.amended`.
 *
 * Logs the payload for human review until downstream billing /
 * notification modules subscribe with real handlers (XD-250).
 */
export const metadata = {
  event: 'cpq.subscription.amended',
  persistent: true,
  id: 'cpq-subscription-amended-log',
}

const count = (v: unknown): number => (Array.isArray(v) ? v.length : 0)

export default async function handler(payload: Record<string, unknown>): Promise<void> {
  console.info(
    '[cpq.arc] amended',
    payload.subscriptionId,
    'effective=' + payload.effectiveDate,
    `items +${count(payload.addedItems)} -${count(payload.removedSubscriptionItemIds)} ~${count(payload.changedItems)}`,
    'order=' + payload.sourceOrderId,
  )
}
