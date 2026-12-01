/**
 * QuotingError / OrderError must be recognisable across duplicate copies of
 * their module. In a production Next build the page layer and the route layer
 * each bundle @dainamite/cpq, and the DI container is shared via globalThis,
 * so a route handler can catch an error built from the *other* copy. With
 * `instanceof` that silently turned a typed 404 into a 500.
 *
 * `jest.isolateModules` loads a second, independent copy of each module —
 * the same condition the bundler creates.
 */
import { QuotingError, isQuotingError } from '../cpqQuotingService'
import { OrderError, isOrderError } from '../cpqOrderService'
import { CpqCatalogRuleError, isCpqCatalogRuleError } from '../catalogRuleError'

type QuotingModule = typeof import('../cpqQuotingService')
type OrderModule = typeof import('../cpqOrderService')
type CatalogRuleModule = typeof import('../catalogRuleError')

function loadIsolated<T>(load: () => T): T {
  let mod: T | undefined
  jest.isolateModules(() => {
    mod = load()
  })
  if (!mod) throw new Error('[internal] isolated module failed to load')
  return mod
}

describe('isQuotingError', () => {
  it('recognises an error thrown by a separate copy of the module', () => {
    const other = loadIsolated<QuotingModule>(() => require('../cpqQuotingService'))
    const err = new other.QuotingError(404, 'Quote not found')

    // The precondition the guard exists for: the class identities differ.
    expect(other.QuotingError).not.toBe(QuotingError)
    expect(err instanceof QuotingError).toBe(false)

    expect(isQuotingError(err)).toBe(true)
    if (isQuotingError(err)) expect(err.status).toBe(404)
  })

  it('accepts a same-copy error', () => {
    expect(isQuotingError(new QuotingError(409, 'conflict'))).toBe(true)
  })

  it.each([
    ['a plain Error', new Error('x')],
    ['an OrderError', new OrderError(404, 'x')],
    ['a look-alike with the same name and status', Object.assign(new Error('x'), { name: 'QuotingError', status: 404 })],
    ['null', null],
    ['a string', 'QuotingError'],
  ])('rejects %s', (_label, value) => {
    expect(isQuotingError(value)).toBe(false)
  })
})

describe('isOrderError', () => {
  it('recognises an error thrown by a separate copy of the module', () => {
    const other = loadIsolated<OrderModule>(() => require('../cpqOrderService'))
    const err = new other.OrderError(404, 'Order not found')

    expect(other.OrderError).not.toBe(OrderError)
    expect(err instanceof OrderError).toBe(false)

    expect(isOrderError(err)).toBe(true)
  })

  it.each([
    ['a plain Error', new Error('x')],
    ['a QuotingError', new QuotingError(404, 'x')],
    ['undefined', undefined],
  ])('rejects %s', (_label, value) => {
    expect(isOrderError(value)).toBe(false)
  })
})

describe('isCpqCatalogRuleError', () => {
  it('recognises an error thrown by a separate copy of the module', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- a second, isolated copy of the module (same pattern as above)
    const other = loadIsolated<CatalogRuleModule>(() => require('../catalogRuleError'))
    const err = new other.CpqCatalogRuleError('V-REL-1', 'Source and target must be different specifications')

    expect(other.CpqCatalogRuleError).not.toBe(CpqCatalogRuleError)
    expect(err instanceof CpqCatalogRuleError).toBe(false)

    expect(isCpqCatalogRuleError(err)).toBe(true)
    if (isCpqCatalogRuleError(err)) {
      expect(err.code).toBe('V-REL-1')
      expect(err.status).toBe(400)
      expect(err.message).toBe('V-REL-1: Source and target must be different specifications')
    }
  })

  it.each([
    ['a plain Error with a V- message', new Error('V-REL-1: x')],
    ['a QuotingError', new QuotingError(400, 'x')],
    ['null', null],
  ])('rejects %s', (_label, value) => {
    expect(isCpqCatalogRuleError(value)).toBe(false)
  })
})
