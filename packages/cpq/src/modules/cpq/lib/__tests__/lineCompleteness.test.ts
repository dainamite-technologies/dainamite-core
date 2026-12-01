import { evaluateLineCompleteness, type LineCompletenessInput } from '../lineCompleteness'

const base: LineCompletenessInput = {
  lineId: 'line-1',
  attributeErrors: [],
  chargeCount: 0,
  hasChargeDefinitions: true,
  isBundleOffering: false,
  isArcMirrored: false,
  isArcCancelled: false,
}

describe('evaluateLineCompleteness', () => {
  it.each<[string, Partial<LineCompletenessInput>, boolean]>([
    ['valid line with charges', { chargeCount: 2 }, true],
    ['valid line, offering defines no charges (included equipment, #125)', { hasChargeDefinitions: false }, true],
    ['bundle line without its own charges', { isBundleOffering: true }, true],
    ['ARC mirrored line with stored charges only', { isArcMirrored: true }, true],
    ['ARC cancelled line, even with errors', { isArcCancelled: true, attributeErrors: [{ message: 'x' }] }, true],
    ['charges defined but none applies', {}, false],
    ['attribute errors', { chargeCount: 1, attributeErrors: [{ message: 'speed is required' }] }, false],
    ['bundle slot errors', { isBundleOffering: true, bundleSlotErrors: [{ message: 'V-QBUN-1: …' }] }, false],
  ])('%s → configured=%s', (_label, overrides, expected) => {
    expect(evaluateLineCompleteness({ ...base, ...overrides }).isConfigured).toBe(expected)
  })

  it('names the reason with V-LINE-1 when charges exist but none applies', () => {
    const result = evaluateLineCompleteness(base)
    expect(result.errors).toEqual([
      expect.objectContaining({ lineId: 'line-1', type: 'charge', code: 'V-LINE-1', message: expect.stringMatching(/^V-LINE-1:/) }),
    ])
    expect(result.errors[0].params).toBeUndefined()
  })

  it('returns no errors for a configured line', () => {
    expect(evaluateLineCompleteness({ ...base, chargeCount: 1 }).errors).toEqual([])
  })

  it('returns attribute and slot errors together, without adding V-LINE-1', () => {
    const result = evaluateLineCompleteness({
      ...base,
      attributeErrors: [{ message: 'a' }],
      bundleSlotErrors: [{ message: 'b' }],
    })
    expect(result.errors.map((e) => e.message)).toEqual(['a', 'b'])
  })

  it('is incomplete with V-LINE-2 per unpriceable charge, even when other charges priced', () => {
    const result = evaluateLineCompleteness({
      ...base,
      chargeCount: 2,
      unavailableCharges: [{ chargeCode: 'port-mrc', chargeName: 'Port MRC' }],
    })
    expect(result.isConfigured).toBe(false)
    expect(result.errors).toEqual([
      {
        lineId: 'line-1',
        type: 'charge',
        attribute: 'port-mrc',
        code: 'V-LINE-2',
        params: { chargeName: 'Port MRC', chargeCode: 'port-mrc' },
        message: 'V-LINE-2: Charge "Port MRC" (port-mrc) cannot be priced: its pricing table is missing, inactive or deleted',
      },
    ])
  })

  it('reports V-LINE-2 next to attribute errors', () => {
    const result = evaluateLineCompleteness({
      ...base,
      chargeCount: 1,
      attributeErrors: [{ message: 'a' }],
      unavailableCharges: [{ chargeCode: 'c', chargeName: 'C' }],
    })
    expect(result.errors.map((e) => e.message)).toEqual(['a', expect.stringMatching(/^V-LINE-2:/)])
  })

  it('ignores unpriceable charges on an ARC cancelled line', () => {
    const result = evaluateLineCompleteness({ ...base, isArcCancelled: true, unavailableCharges: [{ chargeCode: 'c', chargeName: 'C' }] })
    expect(result).toEqual({ isConfigured: true, errors: [] })
  })
})
