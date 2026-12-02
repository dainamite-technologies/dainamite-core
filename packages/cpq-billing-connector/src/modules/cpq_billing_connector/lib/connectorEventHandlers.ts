import type { AnyConnectorEventHandler, ConnectorEventHandler, ConnectorHandlerMap } from './connectorRetry'
import { subscriptionActivatedHandler } from '../subscribers/cpq-subscription-activated'
import { subscriptionAmendedHandler } from '../subscribers/cpq-subscription-amended'
import { subscriptionRenewedHandler } from '../subscribers/cpq-subscription-renewed'
import { subscriptionCancelledHandler } from '../subscribers/cpq-subscription-cancelled'
import { subscriptionTerminatedHandler } from '../subscribers/cpq-subscription-terminated'
import { subscriptionSupersededHandler } from '../subscribers/cpq-subscription-superseded'
import { subscriptionMergedHandler } from '../subscribers/cpq-subscription-merged'
import { subscriptionItemStatusChangedHandler } from '../subscribers/cpq-subscription-item-status-changed'

/**
 * Event name → handler, for the connector retry worker
 * (`workers/connector-retry.ts`). The subscribers run the same handler
 * objects inline, so the retry re-runs exactly the subscriber's logic.
 */

function erase<P>(handler: ConnectorEventHandler<P>): AnyConnectorEventHandler {
  return handler as unknown as AnyConnectorEventHandler
}

export const CONNECTOR_EVENT_HANDLERS: ConnectorHandlerMap = {
  'cpq.subscription.activated': erase(subscriptionActivatedHandler),
  'cpq.subscription.amended': erase(subscriptionAmendedHandler),
  'cpq.subscription.renewed': erase(subscriptionRenewedHandler),
  'cpq.subscription.cancelled': erase(subscriptionCancelledHandler),
  'cpq.subscription.terminated': erase(subscriptionTerminatedHandler),
  'cpq.subscription.superseded': erase(subscriptionSupersededHandler),
  'cpq.subscription.merged': erase(subscriptionMergedHandler),
  'cpq.subscription_item.status_changed': erase(subscriptionItemStatusChangedHandler),
}
