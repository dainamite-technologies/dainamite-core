import { subscriptionItemStops } from '../subscriptionItemStops'

type Item = { id: string; status: string; parentItemId?: string | null; children?: Item[] }
const item = (id: string, status: string, children?: Item[]): Item => ({ id, status, parentItemId: null, ...(children ? { children } : {}) })

/** The same items as the customer inventory returns them: flat, linked by `parentItemId`. */
function flat(items: Item[], parentItemId: string | null = null): Item[] {
  return items.flatMap(({ children, ...rest }) => [{ ...rest, parentItemId }, ...flat(children ?? [], rest.id)])
}

describe('subscriptionItemStops (Walix iteration 3, C1)', () => {
  it('says nothing when every item runs', () => {
    expect(subscriptionItemStops('active', [item('a', 'active'), item('b', 'pending')])).toEqual([])
    expect(subscriptionItemStops('active', [])).toEqual([])
  })

  const cases: Array<[string, string, Item[], unknown[]]> = [
    ['the only item in grace', 'active', [item('a', 'grace')], [{ status: 'grace', count: 1, total: 1 }]],
    [
      'one entry per stop status',
      'active',
      [item('a', 'paused'), item('b', 'grace'), item('c', 'active'), item('d', 'grace')],
      [
        { status: 'grace', count: 2, total: 4 },
        { status: 'paused', count: 1, total: 4 },
      ],
    ],
    ['a status the subscription has too says nothing new', 'suspended', [item('a', 'suspended'), item('b', 'suspended')], []],
    [
      'a bundle stopped as a whole is one item',
      'active',
      [item('bundle', 'suspended', [item('c1', 'suspended'), item('c2', 'suspended')]), item('b', 'active')],
      [{ status: 'suspended', count: 1, total: 2 }],
    ],
    [
      'a child stopped on its own counts next to its bundle',
      'active',
      [item('bundle', 'active', [item('c1', 'grace'), item('c2', 'active')])],
      [{ status: 'grace', count: 1, total: 2 }],
    ],
    [
      'ended items are not counted, a live child of an ended parent is',
      'active',
      [item('old', 'terminated', [item('c1', 'grace')]), item('x', 'superseded'), item('y', 'expired'), item('b', 'active')],
      [{ status: 'grace', count: 1, total: 2 }],
    ],
  ]

  it.each(cases)('%s (tree and flat list)', (_label, status, items, expected) => {
    expect(subscriptionItemStops(status, items)).toEqual(expected)
    expect(subscriptionItemStops(status, flat(items))).toEqual(expected)
  })

  it('a child whose parent is missing from the list stands on its own', () => {
    expect(subscriptionItemStops('active', [{ id: 'c1', status: 'grace', parentItemId: 'gone' }])).toEqual([{ status: 'grace', count: 1, total: 1 }])
  })
})
