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
      sourceEntityId: INVOICE_ID,
      bodyVariables: { number: 'INV/2026/12/0001', to: 'ap@acme.test', error: 'RESEND_SEND_FAILED: domain not verified' },
    })
  })

  it('skips manual sends and payloads without scope', () => {
    expect(invoiceSendFailedNotification({ ...payload, trigger: 'manual' })).toBeNull()
    expect(invoiceSendFailedNotification({ ...payload, organizationId: undefined })).toBeNull()
    expect(invoiceSendFailedNotification({ ...payload, invoiceId: undefined })).toBeNull()
  })

  it('shortens a long provider error', () => {
    const n = invoiceSendFailedNotification({ ...payload, error: 'x'.repeat(1000) })!
    expect((n.bodyVariables as { error: string }).error).toHaveLength(303)
  })

  it('sends it in the invoice scope, and does nothing for a manual send', async () => {
    const createForFeature = jest.fn(async () => [])
    await expect(notifyInvoiceSendFailed(payload, { createForFeature })).resolves.toBe(true)
    expect(createForFeature).toHaveBeenCalledWith(expect.objectContaining({ type: 'billing.invoice.send_failed' }), {
      tenantId: 't-1',
      organizationId: 'o-1',
    })
    createForFeature.mockClear()
    await expect(notifyInvoiceSendFailed({ ...payload, trigger: 'manual' }, { createForFeature })).resolves.toBe(false)
    expect(createForFeature).not.toHaveBeenCalled()
  })
})

describe('invoice send failed subscriber handle', () => {
  const createForFeature = jest.fn()
  beforeAll(() => {
    jest.doMock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
      resolveNotificationService: () => ({ createForFeature }),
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
})
