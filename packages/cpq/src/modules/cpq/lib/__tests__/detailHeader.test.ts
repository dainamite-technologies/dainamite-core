import { detailHeaderFromRecord, detailHeaderToShow } from '../detailHeader'

describe('detail page header (stored values, not the edit form)', () => {
  it('takes the name and lifecycle status of the record the server returned', () => {
    expect(detailHeaderFromRecord({ id: 'o1', name: 'Fiber Home', lifecycleStatus: 'draft', isActive: true })).toEqual({
      name: 'Fiber Home',
      lifecycleStatus: 'draft',
    })
  })

  it('tolerates a record without those fields', () => {
    expect(detailHeaderFromRecord({ name: 3 })).toEqual({ name: '', lifecycleStatus: null })
    expect(detailHeaderFromRecord(null)).toEqual({ name: '', lifecycleStatus: null })
  })

  it('after a refused activation the header keeps the stored draft status while the form holds "active"', () => {
    const saved = detailHeaderFromRecord({ name: 'Fiber Home', lifecycleStatus: 'draft' })
    const form = { name: 'Fiber Home renamed', lifecycleStatus: 'active' }
    expect(detailHeaderToShow(saved, form)).toEqual({ name: 'Fiber Home', lifecycleStatus: 'draft' })
  })

  it('after a successful save the header shows the saved values', () => {
    const saved = detailHeaderFromRecord({ name: 'Fiber Home', lifecycleStatus: 'active' })
    expect(detailHeaderToShow(saved, { name: 'Fiber Home', lifecycleStatus: 'active' }).lifecycleStatus).toBe('active')
  })

  it('falls back to the form before a record is loaded (new record)', () => {
    expect(detailHeaderToShow(null, { name: 'New', lifecycleStatus: 'draft' })).toEqual({ name: 'New', lifecycleStatus: 'draft' })
  })
})
