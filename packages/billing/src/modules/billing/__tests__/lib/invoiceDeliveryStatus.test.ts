import { deliveryFilterSql, deliveryStatusSql, INVOICE_DELIVERY_STATES } from '../../lib/invoiceDeliveryStatus'

/**
 * Email delivery state on the invoice list: read from the indexed
 * `delivery_status` rollup column, never for drafts / test documents /
 * receipts, and free of `?` placeholders so the list query keeps its
 * parameter order.
 */

const APPLICABLE = `(i.status <> 'draft' AND NOT i.test_run AND i.document_type <> 'receipt')`

describe('invoice delivery status SQL', () => {
  it('reads the rollup column, not_sent before the first attempt, nothing for documents never emailed', () => {
    expect(deliveryStatusSql('i')).toBe(`CASE WHEN NOT ${APPLICABLE} THEN NULL ELSE COALESCE(i.delivery_status, 'not_sent') END`)
  })

  it('filters each state on the column, on posted real documents only', () => {
    expect(deliveryFilterSql('i', 'sent')).toBe(`(${APPLICABLE} AND i.delivery_status = 'sent')`)
    expect(deliveryFilterSql('i', 'failed')).toBe(`(${APPLICABLE} AND i.delivery_status = 'failed')`)
    expect(deliveryFilterSql('i', 'not_sent')).toBe(`(${APPLICABLE} AND i.delivery_status IS NULL)`)
  })

  it('never reads metadata (not a query key) and never adds a placeholder', () => {
    for (const sql of [deliveryStatusSql('i'), ...INVOICE_DELIVERY_STATES.map((s) => deliveryFilterSql('i', s))]) {
      expect(sql).not.toContain('metadata')
      expect(sql).not.toContain('?')
    }
  })
})
