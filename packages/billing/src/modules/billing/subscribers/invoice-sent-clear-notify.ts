import {
  EMAIL_SETUP_NOTIFICATION_SOURCE,
  INVOICE_DELIVERY_NOTIFICATION_SOURCE,
  resolveInvoiceDeliveryNotifications,
  type InvoiceDeliveryNotificationService,
} from './invoice-send-failed-notify'

/**
 * `billing.invoice.sent` -> removes the "document was not emailed"
 * notification of that document (`invoice-send-failed-notify.ts`): once a
 * send succeeds (typically the operator's resend after fixing the address)
 * the warning is obsolete, and so is the organization's "email is not set
 * up" notification. Touches only notifications with the
 * `billing:invoice_delivery` / `billing:invoice_email_setup` sources; never throws (a throwing persistent
 * subscriber re-runs every persistent subscriber of the event).
 */

export const metadata = {
  event: 'billing.invoice.sent',
  persistent: true,
  id: 'billing-invoice-sent-clear-notify',
}

export type InvoiceSentPayload = {
  invoiceId?: string
  tenantId?: string
  organizationId?: string
}

export async function clearInvoiceSendFailedNotification(
  payload: InvoiceSentPayload,
  notifications: Pick<InvoiceDeliveryNotificationService, 'deleteBySource'> | null,
): Promise<number> {
  if (!payload?.invoiceId || !payload.tenantId || !notifications) return 0
  const ctx = { tenantId: payload.tenantId, organizationId: payload.organizationId ?? null }
  let removed = await notifications.deleteBySource(INVOICE_DELIVERY_NOTIFICATION_SOURCE, payload.invoiceId, ctx)
  // A send went through, so email is set up again for this organization.
  if (payload.organizationId) {
    removed += await notifications.deleteBySource(EMAIL_SETUP_NOTIFICATION_SOURCE, payload.organizationId, ctx)
  }
  return removed
}

export default async function handle(payload: InvoiceSentPayload): Promise<void> {
  if (!payload?.invoiceId || !payload.tenantId) return
  const notifications = await resolveInvoiceDeliveryNotifications('billing.invoice.sent')
  if (!notifications) return
  try {
    await clearInvoiceSendFailedNotification(payload, notifications)
  } catch (err) {
    console.warn('[billing.invoice.sent] could not clear the send-failed notification', payload.invoiceId, err instanceof Error ? err.message : err)
  }
}
