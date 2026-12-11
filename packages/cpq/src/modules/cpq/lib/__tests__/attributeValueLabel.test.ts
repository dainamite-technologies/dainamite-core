/** Walix item 6: the change log shows option labels, not raw attribute values. */
import { attributeValueLabel } from '../attributeValueLabel'

const brand = [{ value: 'zte', label: 'ZTE' }, { value: 'huawei', label: 'Huawei' }]

describe('attributeValueLabel', () => {
  it('names a select value by its option label', () => {
    expect(attributeValueLabel(brand, 'zte')).toBe('ZTE')
  })

  it('joins the labels of a multi-select value, keeping a value no option names', () => {
    expect(attributeValueLabel(brand, ['zte', 'huawei'])).toBe('ZTE, Huawei')
    expect(attributeValueLabel(brand, ['zte', 'nokia'])).toBe('ZTE, nokia')
  })

  it('is null when there is nothing to label (the reader shows the raw value)', () => {
    expect(attributeValueLabel(brand, 'nokia')).toBeNull()
    expect(attributeValueLabel(brand, ['nokia'])).toBeNull()
    expect(attributeValueLabel(brand, [])).toBeNull()
    expect(attributeValueLabel(brand, '')).toBeNull()
    expect(attributeValueLabel(brand, null)).toBeNull()
    expect(attributeValueLabel(null, 'zte')).toBeNull()
    expect(attributeValueLabel([], 'zte')).toBeNull()
    expect(attributeValueLabel([{ value: 'zte', label: '  ' }], 'zte')).toBeNull()
  })

  it('matches numbers and booleans by their text', () => {
    expect(attributeValueLabel([{ value: '2', label: 'Two ports' }], 2)).toBe('Two ports')
  })
})
