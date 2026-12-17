import { deliveryFilterSql, deliveryStatusSql, INVOICE_DELIVERY_STATES } from '../../lib/invoiceDeliveryStatus'

/**
 * Email delivery state on the invoice list: derived from the
 * `metadata.deliveries` log, never for drafts / test documents, and free of
 * `?` placeholders so the list query keeps its parameter order.
 */

describe('invoice delivery status SQL', () => {
  it('derives sent before failed, and nothing for drafts or test documents', () => {
    const sql = deliveryStatusSql('i')
    expect(sql).toContain(`NOT (i.status <> 'draft' AND NOT i.test_run AND i.document_type <> 'receipt') THEN NULL`)
    expect(sql.indexOf(`"status":"sent"`)).toBeLessThan(sql.indexOf(`"status":"failed"`))
    expect(sql).toContain(`COALESCE(i.metadata->'deliveries', '[]'::jsonb)`)
    expect(sql).toContain(`ELSE 'not_sent' END`)
  })

  it('filters every state on posted real documents only, never receipts', () => {
    for (const state of INVOICE_DELIVERY_STATES) {
      expect(deliveryFilterSql('i', state)).toContain(`(i.status <> 'draft' AND NOT i.test_run AND i.document_type <> 'receipt')`)
    }
    expect(deliveryFilterSql('i', 'sent')).not.toContain('NOT COALESCE')
    expect(deliveryFilterSql('i', 'failed')).toMatch(/NOT COALESCE\(.*"status":"sent".*AND COALESCE\(.*"status":"failed"/)
    expect(deliveryFilterSql('i', 'not_sent')).toMatch(/NOT COALESCE\(.*"status":"sent".*NOT COALESCE\(.*"status":"failed"/)
  })

  it('never adds a placeholder', () => {
    expect(deliveryStatusSql('i')).not.toContain('?')
    for (const state of INVOICE_DELIVERY_STATES) expect(deliveryFilterSql('i', state)).not.toContain('?')
  })
})
