jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))

import {
  invoiceSendFailedNotification,
  metadata,
  notifyInvoiceSendFailed,
  type InvoiceSendFailedPayload,
} from '../../subscribers/invoice-send-failed-notify'

/** A failed AUTOMATIC invoice email notifies the organization's senders, once per invoice. */

const INVOICE_ID = '11111111-1111-4111-8111-111111111111'
const payload: InvoiceSendFailedPayload = {
  invoiceId: INVOICE_ID,
  invoiceNumber: 'INV/2026/12/0001',
  to: 'ap@acme.test',
  error: 'RESEND_SEND_FAILED: domain not verified',
  trigger: 'auto',
  tenantId: 't-1',
  organizationId: 'o-1',
}

describe('invoice send failed notification', () => {
  it('listens to billing.invoice.send_failed', () => {
    expect(metadata.event).toBe('billing.invoice.send_failed')
  })

  it('targets billing.invoice.send users of the organization and links to the invoice', () => {
    const n = invoiceSendFailedNotification(payload)!
    expect(n).toMatchObject({
      type: 'billing.invoice.send_failed',
      requiredFeature: 'billing.invoice.send',
      restrictRecipientsToOrganization: true,
      severity: 'error',
      linkHref: `/backend/billing/invoices/${INVOICE_ID}`,
      groupKey: `billing:invoice_send_failed:${INVOICE_ID}`,
      sourceEntityType: 'billing:invoice_delivery',
      sourceEntityId: INVOICE_ID,
      bodyVariables: { number: 'INV/2026/12/0001', to: 'ap@acme.test', error: 'RESEND_SEND_FAILED: domain not verified' },
    })
  })

  it('skips manual sends and payloads without scope', () => {
    expect(invoiceSendFailedNotification({ ...payload, trigger: 'manual' })).toBeNull()
    expect(invoiceSendFailedNotification({ ...payload, organizationId: undefined })).toBeNull()
    expect(invoiceSendFailedNotification({ ...payload, invoiceId: undefined })).toBeNull()
  })

  it('collapses "email is not set up" errors into one notification per organization', () => {
    for (const error of [
      'EMAIL_TRANSPORT_NOT_CONFIGURED: enable an outbound email provider module',
      'EMAIL_FROM_NOT_CONFIGURED: set NOTIFICATIONS_EMAIL_FROM, EMAIL_FROM, or ADMIN_EMAIL',
      'SYSTEM_EMAIL_CHANNEL_NOT_CONFIGURED: configure a tenant-wide email channel',
      'SYSTEM_EMAIL_CHANNEL_UNAVAILABLE: channel is disconnected',
    ]) {
      expect(invoiceSendFailedNotification({ ...payload, error })).toMatchObject({
        titleKey: 'billing.notifications.emailSetupFailed.title',
        groupKey: 'billing:invoice_email_setup:o-1',
        sourceEntityType: 'billing:invoice_email_setup',
        sourceEntityId: 'o-1',
        linkHref: '/backend/billing/invoices',
      })
    }
    // A provider rejecting one document stays per document.
    expect(invoiceSendFailedNotification(payload)).toMatchObject({ groupKey: `billing:invoice_send_failed:${INVOICE_ID}` })
  })

  it('shortens a long provider error', () => {
    const n = invoiceSendFailedNotification({ ...payload, error: 'x'.repeat(1000) })!
    expect((n.bodyVariables as { error: string }).error).toHaveLength(303)
  })

  it('sends it in the invoice scope, and does nothing for a manual send', async () => {
    const createForFeature = jest.fn(async () => [])
    const deleteBySource = jest.fn(async () => 0)
    await expect(notifyInvoiceSendFailed(payload, { createForFeature, deleteBySource })).resolves.toBe(true)
    expect(createForFeature).toHaveBeenCalledWith(expect.objectContaining({ type: 'billing.invoice.send_failed' }), {
      tenantId: 't-1',
      organizationId: 'o-1',
    })
    createForFeature.mockClear()
    await expect(notifyInvoiceSendFailed({ ...payload, trigger: 'manual' }, { createForFeature, deleteBySource })).resolves.toBe(false)
    expect(createForFeature).not.toHaveBeenCalled()
  })
})

describe('invoice send failed subscriber handle', () => {
  const createForFeature = jest.fn()
  beforeAll(() => {
    jest.doMock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
      resolveNotificationService: () => ({ createForFeature, deleteBySource: jest.fn() }),
    }))
  })

  it('never throws when the notification cannot be created (persistent subscribers must not re-run)', async () => {
    const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
      createRequestContainer: jest.Mock
    }
    createRequestContainer.mockResolvedValue({ resolve: () => null })
    createForFeature.mockRejectedValueOnce(new Error('db down'))
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { default: handle } = await import('../../subscribers/invoice-send-failed-notify')
    await expect(handle(payload)).resolves.toBeUndefined()
    expect(createForFeature).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('skips the notification when the invoice was already sent (out-of-order jobs)', async () => {
    const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
      createRequestContainer: jest.Mock
    }
    const execute = jest.fn().mockResolvedValue([{ delivery_status: 'sent' }])
    createRequestContainer.mockResolvedValue({ resolve: (name: string) => (name === 'em' ? { execute } : null) })
    createForFeature.mockClear()
    const { default: handle } = await import('../../subscribers/invoice-send-failed-notify')
    await expect(handle(payload)).resolves.toBeUndefined()
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('SELECT delivery_status FROM billing_invoices'), [
      payload.invoiceId,
      payload.tenantId,
      payload.organizationId,
    ])
    expect(createForFeature).not.toHaveBeenCalled()
  })

  it('still notifies when the invoice is not sent', async () => {
    const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
      createRequestContainer: jest.Mock
    }
    const execute = jest.fn().mockResolvedValue([{ delivery_status: 'failed' }])
    createRequestContainer.mockResolvedValue({ resolve: (name: string) => (name === 'em' ? { execute } : null) })
    createForFeature.mockReset().mockResolvedValue(undefined)
    const { default: handle } = await import('../../subscribers/invoice-send-failed-notify')
    await handle(payload)
    expect(createForFeature).toHaveBeenCalledTimes(1)
  })
})

describe('invoice sent clears the send-failed notification', () => {
  it('deletes the delivery notification of that document and the organization setup one, in scope', async () => {
    const { clearInvoiceSendFailedNotification, metadata: sentMetadata } = await import(
      '../../subscribers/invoice-sent-clear-notify'
    )
    expect(sentMetadata.event).toBe('billing.invoice.sent')
    const deleteBySource = jest.fn(async () => 1)
    await expect(clearInvoiceSendFailedNotification(payload, { deleteBySource })).resolves.toBe(2)
    expect(deleteBySource).toHaveBeenCalledWith('billing:invoice_delivery', INVOICE_ID, { tenantId: 't-1', organizationId: 'o-1' })
    // A send went through: the organization's "email is not set up" notification goes too.
    expect(deleteBySource).toHaveBeenCalledWith('billing:invoice_email_setup', 'o-1', { tenantId: 't-1', organizationId: 'o-1' })
    deleteBySource.mockClear()
    await expect(clearInvoiceSendFailedNotification({ ...payload, invoiceId: undefined }, { deleteBySource })).resolves.toBe(0)
    expect(deleteBySource).not.toHaveBeenCalled()
  })
})
