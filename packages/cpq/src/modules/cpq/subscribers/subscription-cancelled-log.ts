/**
 * Placeholder persistent subscriber for `cpq.subscription.cancelled`.
 * The ETF amount and the reason live on the ChangeLog row, not in the payload.
 */
export const metadata = {
  event: 'cpq.subscription.cancelled',
  persistent: true,
  id: 'cpq-subscription-cancelled-log',
}

export default async function handler(payload: Record<string, unknown>): Promise<void> {
  console.info(
    '[cpq.arc] cancelled',
    payload.subscriptionId,
    'effective=' + payload.effectiveDate,
    'order=' + payload.sourceOrderId,
  )
}
