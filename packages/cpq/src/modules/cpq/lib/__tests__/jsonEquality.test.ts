import { isSameJsonValue } from '../jsonEquality'

describe('isSameJsonValue', () => {
  it.each([
    [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    [{ a: { x: [1, 'y'] } }, { a: { x: [1, 'y'] } }],
    [{}, {}],
    [{ a: 1, b: undefined }, { a: 1 }],
    [null, null],
    ['x', 'x'],
  ])('treats %p and %p as equal', (a, b) => {
    expect(isSameJsonValue(a, b)).toBe(true)
  })

  it.each([
    [{ a: 1 }, { a: 2 }],
    [{ a: 1 }, { a: 1, b: 2 }],
    [[1, 2], [2, 1]],
    [{ a: [] }, { a: {} }],
    [{}, null],
    [1, '1'],
  ])('treats %p and %p as different', (a, b) => {
    expect(isSameJsonValue(a, b)).toBe(false)
  })
})
