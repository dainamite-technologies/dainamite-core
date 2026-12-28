import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanSearchTerm, likePattern, matchesLabel, parseSearchAmounts, parseSearchDays, parseSearchMoney, searchWords, wordPattern } from '../../lib/searchTerm'

const TODAY = new Date('2026-12-28T10:00:00Z')
const DAY = [{ from: '2026-12-16', to: '2026-12-17' }]

describe('parseSearchDays', () => {
  it.each(['2026-12-16', '16.12.2026', '16. 12. 2026', '12/16/2026', '16/12/2026', 'Dec 16, 2026', 'December 16, 2026', '16 gru 2026', '16 grudnia 2026', '16. Dez. 2026', '16 dic 2026', '16 de diciembre de 2026', 'Dec 16, 2026, 12:53\u202fPM', '16.12.2026, 12:53', '16 dic 2026, 1:05 p. m.'])(
    'reads %s as one day',
    (term) => expect(parseSearchDays(term, TODAY)).toEqual(DAY),
  )

  it('reads an ambiguous slash date both ways', () => {
    expect(parseSearchDays('05/06/2026').map((range) => range.from)).toEqual(['2026-06-05', '2026-05-06'])
  })

  it('reads a month, and a day without a year in the years around today', () => {
    expect(parseSearchDays('2026-12')).toEqual([{ from: '2026-12-01', to: '2027-01-01' }])
    expect(parseSearchDays('Dec 2026')).toEqual([{ from: '2026-12-01', to: '2027-01-01' }])
    expect(parseSearchDays('Jan 18', TODAY).map((range) => range.from)).toEqual(['2025-01-18', '2026-01-18', '2027-01-18', '2028-01-18'])
  })

  it.each(['Carlos', 'mar', '2026', '16', '2026-02-30', '2026-13', 'Dec 16 Carlos', '31.02.2026', ''])('does not read %p as a date', (term) => {
    expect(parseSearchDays(term, TODAY)).toEqual([])
  })
})

describe('parseSearchAmounts', () => {
  it.each([
    ['79900', [79900]],
    ['79,900.00', [79900]],
    ['79.900,00', [79900]],
    ['79 900,50 zł', [79900.5]],
    ['COP 79,900', [79900, 79.9]],
    ['$1,234,567', [1234567]],
    ['-100', [-100]],
    ['-$100', [-100]],
    ['$-100', [-100]],
    ['12,5', [12.5]],
  ])('reads %p', (term, expected) => expect(parseSearchAmounts(term)).toEqual(expected))

  it.each(['Carlos', '2026-12-16', 'INV-1', '', '-', 'Plan 500 MB'])('does not read %p as an amount', (term) => {
    expect(parseSearchAmounts(term)).toEqual([])
  })
})

describe('parseSearchMoney', () => {
  const finds = (term: string, stored: number) =>
    parseSearchMoney(term).some(({ min, max }) => Math.abs(stored) >= min && Math.abs(stored) < max)

  it('finds a stored amount by the rounded amount the list shows', () => {
    for (const [currency, locale] of [['COP', 'en'], ['COP', 'es'], ['EUR', 'de'], ['PLN', 'pl'], ['USD', 'en'], ['USD', 'es'], ['MXN', 'en'], ['CAD', 'en'], ['JPY', 'en']] as const) {
      for (const stored of [33796.32, 192565.68, 77484.5, 0.4, 1000, 12.345]) {
        const shown = new Intl.NumberFormat(locale, { style: 'currency', currency }).format(stored)
        expect([shown, finds(shown, stored)]).toEqual([shown, true])
      }
    }
  })

  it('does not find a neighbour', () => {
    expect(finds('33,796', 33796.5)).toBe(false)
    expect(finds('33,796', 33795.49)).toBe(false)
    expect(finds('33796.32', 33796.33)).toBe(false)
    expect(finds('79,900.00', 79900.4)).toBe(false)
    expect(finds('Carlos', 0)).toBe(false)
  })

  it('keeps the sign as typed', () => {
    expect(parseSearchMoney('-100')).toEqual([{ min: 99.5, max: 100.5, negative: true }])
  })
})

describe('matchesLabel', () => {
  it('matches the start of a word, without accents and case', () => {
    expect(matchesLabel('paid', 'Partially paid')).toBe(true)
    expect(matchesLabel('OPLACONE', 'Częściowo opłacone')).toBe(true)
    expect(matchesLabel('active', 'Inactive')).toBe(false)
    expect(matchesLabel('ac', 'Active')).toBe(false)
  })
})

it('escapes LIKE wildcards', () => {
  expect(likePattern('50%_a\\')).toBe('%50\\%\\_a\\\\%')
})

describe('words', () => {
  const finds = (term: string, text: string) => searchWords(term).every((word) => new RegExp(wordPattern(word)).test(text))

  it('finds a text by its words in any order, without case and accents', () => {
    expect(finds('perez CARLOS', 'Carlos Pérez')).toBe(true)
    expect(finds('Pérez', 'carlos perez')).toBe(true)
    expect(finds('lodz', 'ŁÓDŹ Home')).toBe(true)
    expect(finds('perez maria', 'Carlos Pérez')).toBe(false)
    for (const name of ['Ørsted Fiber', 'Москва', 'Đorđe', 'Straße']) {
      expect(finds(name, name)).toBe(true)
      expect(finds(name.toLowerCase(), name)).toBe(true)
    }
  })

  it('reads the signs of a term literally', () => {
    expect(finds('50%', 'Promo 50% off')).toBe(true)
    expect(finds('a.c', 'abc')).toBe(false)
    for (const term of ['(x', '[a', 'a|b', '^', '$5', '{2}', '\\d', '*', '+1?', 'a-b']) expect(finds(term, `say ${term} here`)).toBe(true)
  })

  it('cleans a term of control characters', () => {
    expect(cleanSearchTerm(' Car\u0000los\n')).toBe('Car los')
    expect(cleanSearchTerm('\u0000')).toBe('')
    expect(cleanSearchTerm(undefined)).toBe('')
  })
})

it('is the same file in the cpq package', () => {
  const copy = join(__dirname, '../../../../../../cpq/src/modules/cpq/lib/searchTerm.ts')
  expect(readFileSync(copy, 'utf8')).toBe(readFileSync(join(__dirname, '../../lib/searchTerm.ts'), 'utf8'))
})

describe('edge cases found in review (Walix iteration 5)', () => {
  it('a month and a day is a date, not an amount', () => {
    for (const term of ['Dec 16', '16 dec', '16 gru', 'Dec 16, 2026']) expect(parseSearchAmounts(term)).toEqual([])
    expect(parseSearchAmounts('COP 16')).toEqual([16])
  })

  it('a range that would end in the year 10000 is no date', () => {
    expect(parseSearchDays('9999-12-31')).toEqual([])
    expect(parseSearchDays('9999-12')).toEqual([])
  })
})
