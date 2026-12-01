/**
 * Placeholder persistent subscriber for `cpq.subscription.superseded`.
 * Fires once per merge source. The payload has no merge target id; the merged
 * event (`cpq.subscription.merged`) lists the sources.
 */
export const metadata = {
  event: 'cpq.subscription.superseded',
  persistent: true,
  id: 'cpq-subscription-superseded-log',
}

export default async function handler(payload: Record<string, unknown>): Promise<void> {
  console.info(
    '[cpq.arc] superseded',
    payload.subscriptionId,
    'effective=' + payload.effectiveDate,
    'order=' + payload.sourceOrderId,
  )
}
