import {
  INVOICE_DELIVERY_NOTIFICATION_SOURCE,
  resolveInvoiceDeliveryNotifications,
  type InvoiceDeliveryNotificationService,
} from './invoice-send-failed-notify'

/**
 * `billing.invoice.sent` -> removes the "document was not emailed"
 * notification of that document (`invoice-send-failed-notify.ts`): once a
 * send succeeds (typically the operator's resend after fixing the address)
 * the warning is obsolete. Touches only notifications with the
 * `billing:invoice_delivery` source; never throws (a throwing persistent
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
  return notifications.deleteBySource(INVOICE_DELIVERY_NOTIFICATION_SOURCE, payload.invoiceId, {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? null,
  })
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
