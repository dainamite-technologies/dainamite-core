import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'
import { CHARGE_REFUSED_NOTIFICATION, STATUS_NOT_APPLIED_NOTIFICATION } from './lib/billingSyncProblems'

/**
 * Review #1 / #2: billing could not take what CPQ sent (`lib/billingSyncProblems.ts`).
 * Sent to users with `cpq.inventory.manage`; the body key is chosen per
 * reason / status at send time, the variables are names only.
 */
const SUBSCRIPTION_HREF = '/backend/cpq/inventory/subscriptions/{sourceEntityId}'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: CHARGE_REFUSED_NOTIFICATION,
    module: 'cpq_billing_connector',
    titleKey: 'cpq_billing_connector.notifications.chargeRefused.title.create',
    bodyKey: 'cpq_billing_connector.notifications.chargeRefused.body.create.invalid_phase',
    labelKey: 'cpq_billing_connector.notifications.chargeRefused.label',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [{ id: 'view', labelKey: 'common.view', variant: 'outline', href: SUBSCRIPTION_HREF, icon: 'external-link' }],
    linkHref: SUBSCRIPTION_HREF,
  },
  {
    type: STATUS_NOT_APPLIED_NOTIFICATION,
    module: 'cpq_billing_connector',
    titleKey: 'cpq_billing_connector.notifications.statusNotApplied.title',
    bodyKey: 'cpq_billing_connector.notifications.statusNotApplied.body.paused',
    labelKey: 'cpq_billing_connector.notifications.statusNotApplied.label',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [{ id: 'view', labelKey: 'common.view', variant: 'outline', href: SUBSCRIPTION_HREF, icon: 'external-link' }],
    linkHref: SUBSCRIPTION_HREF,
  },
]

export default notificationTypes
