import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { INVOICES_LIST_HREF, invoiceDetailHref } from '../lib/navigation'

/**
 * `billing.invoice.send_failed` -> in-app notification when an AUTOMATIC
 * document email (invoice, credit or debit memo) failed (auto-send on post). Nobody watches those sends, so
 * without it a failed one is visible only on the invoice detail. A manual
 * send shows its result to the operator who clicked, so it is not notified.
 *
 * Recipients: users with `billing.invoice.send` (they can fix the address
 * and resend) of the invoice's organization. One active notification per
 * invoice (`groupKey`): a repeated failure updates it instead of stacking.
 * Errors that mean email is not set up at all (`isEmailSetupError`) collapse
 * into one notification per organization, so a Bill Run on an instance
 * without email raises one notification, not one per document.
 * A later successful send removes it (`invoice-sent-clear-notify.ts`); a
 * failure job processed after that send is skipped (`isInvoiceAlreadySent`).
 */

export const metadata = {
  event: 'billing.invoice.send_failed',
  persistent: true,
  id: 'billing-invoice-send-failed-notify',
}

export const INVOICE_SEND_FAILED_NOTIFICATION = 'billing.invoice.send_failed'
export const INVOICE_SEND_FAILED_NOTIFY_FEATURE = 'billing.invoice.send'
/** Source of these notifications only, so clearing them never touches others about the invoice. */
export const INVOICE_DELIVERY_NOTIFICATION_SOURCE = 'billing:invoice_delivery'
/** Source of the organization-level "email sending is not configured" notification (source id = organization id). */
export const EMAIL_SETUP_NOTIFICATION_SOURCE = 'billing:invoice_email_setup'

/**
 * Errors that say the instance cannot send email at all (Open Mercato
 * `sendEmail` / system email channel). They fail every document the same way,
 * so a Bill Run with auto-send would otherwise raise one notification per
 * document: they collapse into ONE notification per organization instead.
 */
const EMAIL_SETUP_ERROR = /^(EMAIL_TRANSPORT_NOT_CONFIGURED|EMAIL_FROM_NOT_CONFIGURED|SYSTEM_EMAIL_CHANNEL_NOT_CONFIGURED|SYSTEM_EMAIL_CHANNEL_UNAVAILABLE)\b/

export function isEmailSetupError(error: string | null | undefined): boolean {
  return EMAIL_SETUP_ERROR.test((error ?? '').trim())
}

const MAX_ERROR_LENGTH = 300

export type InvoiceSendFailedPayload = {
  invoiceId?: string
  invoiceNumber?: string
  to?: string
  error?: string | null
  trigger?: 'manual' | 'auto'
  tenantId?: string
  organizationId?: string
}

export type InvoiceDeliveryNotificationService = {
  createForFeature(input: Record<string, unknown>, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  deleteBySource(sourceEntityType: string, sourceEntityId: string, ctx: { tenantId: string; organizationId?: string | null }): Promise<number>
}
type NotificationService = InvoiceDeliveryNotificationService

/** The notification for a failed automatic invoice email, or null when none is due (pure). */
export function invoiceSendFailedNotification(payload: InvoiceSendFailedPayload): Record<string, unknown> | null {
  if (payload?.trigger !== 'auto') return null
  if (!payload.invoiceId || !payload.tenantId || !payload.organizationId) return null
  const error = (payload.error ?? '').trim()
  const setup = isEmailSetupError(error)
  const titleKey = setup ? 'billing.notifications.emailSetupFailed.title' : 'billing.notifications.invoiceSendFailed.title'
  const bodyKey = setup ? 'billing.notifications.emailSetupFailed.body' : 'billing.notifications.invoiceSendFailed.body'
  const linkHref = setup ? INVOICES_LIST_HREF : invoiceDetailHref(payload.invoiceId)
  return {
    requiredFeature: INVOICE_SEND_FAILED_NOTIFY_FEATURE,
    // Core fans out to the whole tenant unless this is set.
    restrictRecipientsToOrganization: true,
    type: INVOICE_SEND_FAILED_NOTIFICATION,
    titleKey,
    bodyKey,
    title: titleKey,
    body: bodyKey,
    titleVariables: { number: payload.invoiceNumber ?? '' },
    bodyVariables: {
      number: payload.invoiceNumber ?? '',
      to: payload.to ?? '',
      error: error.length > MAX_ERROR_LENGTH ? `${error.slice(0, MAX_ERROR_LENGTH)}...` : error,
    },
    icon: 'mail',
    severity: 'error',
    sourceModule: 'billing',
    sourceEntityType: setup ? EMAIL_SETUP_NOTIFICATION_SOURCE : INVOICE_DELIVERY_NOTIFICATION_SOURCE,
    sourceEntityId: setup ? payload.organizationId : payload.invoiceId,
    linkHref,
    actions: [{ id: 'view', label: 'common.view', labelKey: 'common.view', variant: 'outline', href: linkHref, icon: 'external-link' }],
    // Setup errors: one active notification per organization, updated with the latest document.
    groupKey: setup
      ? `billing:invoice_email_setup:${payload.organizationId}`
      : `billing:invoice_send_failed:${payload.invoiceId}`,
  }
}

export async function notifyInvoiceSendFailed(
  payload: InvoiceSendFailedPayload,
  notifications: NotificationService | null,
): Promise<boolean> {
  const notification = invoiceSendFailedNotification(payload)
  if (!notification || !notifications) return false
  await notifications.createForFeature(notification, {
    tenantId: payload.tenantId as string,
    organizationId: payload.organizationId,
  })
  return true
}

/** The core notification service, or null when the notifications module is unavailable (optional). */
export async function resolveInvoiceDeliveryNotifications(logTag: string): Promise<NotificationService | null> {
  try {
    const container = await createRequestContainer()
    const { resolveNotificationService } = await import('@open-mercato/core/modules/notifications/lib/notificationService')
    return resolveNotificationService(container as never) as unknown as NotificationService
  } catch (err) {
    // The notifications module is optional: the delivery log on the invoice stays the record.
    console.warn(`[${logTag}] notification service unavailable`, err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * True when the invoice's rollup already says `sent`. Event jobs can run out of
 * order: a `send_failed` processed after a later successful send would raise a
 * notification nothing clears. Any read error answers false (notify anyway).
 */
export async function isInvoiceAlreadySent(payload: InvoiceSendFailedPayload): Promise<boolean> {
  try {
    const container = await createRequestContainer()
    const em = container.resolve('em') as { execute(sql: string, params: unknown[]): Promise<Array<{ delivery_status?: string | null }>> }
    const rows = await em.execute(
      'SELECT delivery_status FROM billing_invoices WHERE id = ? AND tenant_id = ? AND organization_id = ?',
      [payload.invoiceId, payload.tenantId, payload.organizationId],
    )
    return rows?.[0]?.delivery_status === 'sent'
  } catch {
    return false
  }
}

export default async function handle(payload: InvoiceSendFailedPayload): Promise<void> {
  if (!invoiceSendFailedNotification(payload)) return
  if (await isInvoiceAlreadySent(payload)) return
  const notifications = await resolveInvoiceDeliveryNotifications('billing.invoice.send_failed')
  if (!notifications) return
  try {
    await notifyInvoiceSendFailed(payload, notifications)
  } catch (err) {
    // Never throw: a throwing persistent subscriber makes the events worker re-run every
    // persistent subscriber of this event (workflow triggers included). The failure itself
    // stays on the invoice's delivery log.
    console.warn('[billing.invoice.send_failed] could not send the notification', payload.invoiceId, err instanceof Error ? err.message : err)
  }
}
