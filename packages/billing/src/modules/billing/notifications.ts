import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

/**
 * Billing notification types.
 *
 * `billing.scheduled_run.skipped` (xd-249, decided 2026-12-01): the daily
 * scheduled Bill Run could not take the tenant lock for 4 hours (another
 * Bill Run kept running), so it did not run that day. Sent to users with
 * `billing.run.trigger` of the organization (`lib/scheduledBillRun.ts`, which
 * keeps the same id in `SCHEDULED_RUN_SKIPPED_NOTIFICATION`; this file stays
 * free of server imports).
 */
const RUNS_HREF = '/backend/billing/runs'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'billing.scheduled_run.skipped',
    module: 'billing',
    titleKey: 'billing.notifications.scheduledRunSkipped.title',
    bodyKey: 'billing.notifications.scheduledRunSkipped.body',
    labelKey: 'billing.notifications.scheduledRunSkipped.label',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [{ id: 'view', labelKey: 'common.view', variant: 'outline', href: RUNS_HREF, icon: 'external-link' }],
    linkHref: RUNS_HREF,
  },
]

export default notificationTypes
