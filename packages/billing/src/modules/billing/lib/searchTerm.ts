/**
 * What a list search term can mean besides plain text: a calendar day, an
 * amount, an id or the start of a label. Pure, no I/O.
 *
 * Operators type what they see on the screen, in the format of their own
 * language, so days and amounts are read in every format the lists render.
 *
 * `packages/billing` and `packages/cpq` each hold this file (neither package
 * depends on the other). Keep them identical: `searchTerm.test.ts` checks it.
 */

/** A day window: `from` inclusive, `to` exclusive, both `YYYY-MM-DD`. */
export type DayRange = { from: string; to: string }

/** Labels shorter terms would match by accident ("a", "no") are left alone. */
export const MIN_LABEL_TERM = 3

const LOCALES = ['en', 'pl', 'de', 'es'] as const
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** "16 de diciembre de 2026" */
const DATE_FILLERS = new Set(['de', 'del'])

export function isUuid(term: string): boolean {
  return UUID.test(term)
}

/** The term of a request: without control characters (Postgres refuses NUL in a text) and outer spaces. Empty = nothing to search. */
export function cleanSearchTerm(search: unknown): string {
  return typeof search === 'string' ? search.replace(/\p{Cc}/gu, ' ').trim() : ''
}

/** `%term%` with the LIKE wildcards of the term escaped. */
export function likePattern(term: string): string {
  return `%${term.replace(/[%_\\]/g, (char) => `\\${char}`)}%`
}

/** Lower case, without accents. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l').replace(/Ł/g, 'L').toLowerCase().trim()
}

/** Accented Latin letters and the plain letter `fold` turns each into. */
const ACCENTS = Array.from({ length: 0x180 - 0xc0 }, (_, index) => String.fromCharCode(0xc0 + index))
  .map((letter) => [letter, fold(letter)] as const)
  .filter(([, plain]) => /^[a-z]$/.test(plain))
const PLAIN_BY_LETTER = new Map(ACCENTS)
/** The two arguments of a SQL `translate` that drops the accents. */
export const ACCENTED = ACCENTS.map(([letter]) => letter).join('')
export const PLAIN = ACCENTS.map(([, plain]) => plain).join('')

/** More words than a name holds only add scan conditions. */
const MAX_WORDS = 10

/**
 * The words of a term, lower case and without accents. A text matches when it
 * holds every word, in any order. Letters outside the accent table stay as
 * they are, here and in the column.
 */
export function searchWords(term: string): string[] {
  const text = Array.from(term.normalize('NFC'), (letter) => PLAIN_BY_LETTER.get(letter) ?? letter).join('')
  return text.toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_WORDS)
}

/** A regular expression that finds a word of `searchWords` in a text with accents: "perez" finds "Pérez". */
export function wordPattern(word: string): string {
  return Array.from(word, (letter) => {
    if (!/^[a-z]$/.test(letter)) {
      // Matched case-sensitively, so a letter outside a-z ("\u00f8", Cyrillic) needs both cases as well.
      const upper = letter.toUpperCase()
      if (upper !== letter && Array.from(upper).length === 1) return `[${letter}${upper}]`
      return letter.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    }
    const accented = ACCENTS.filter(([, plain]) => plain === letter).map(([variant]) => variant).join('')
    return `[${letter}${letter.toUpperCase()}${accented}]`
  }).join('')
}

/** The term starts the label, or starts one of its words ("paid" finds "Partially paid", "active" does not find "Inactive"). */
export function matchesLabel(term: string, label: string): boolean {
  const needle = fold(term)
  if (needle.length < MIN_LABEL_TERM) return false
  const text = fold(label)
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return true
  }
  return false
}

// ─── Days ────────────────────────────────────────────────────────

/** The end of a range in 9999 is the year 10000, which has no `YYYY-MM-DD` form. */
const MAX_YEAR = 9998

let monthNames: Map<string, number> | null = null

/** Month names as the lists print them: short and long, alone and next to a day. */
function months(): Map<string, number> {
  if (monthNames) return monthNames
  const names = new Map<string, number>()
  for (const locale of LOCALES) {
    for (const month of ['short', 'long'] as const) {
      for (const options of [{ month }, { month, day: 'numeric' }] as Intl.DateTimeFormatOptions[]) {
        const format = new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' })
        for (let index = 0; index < 12; index += 1) {
          const part = format.formatToParts(new Date(Date.UTC(2026, index, 1))).find((p) => p.type === 'month')
          if (part) names.set(fold(part.value).replace(/\./g, ''), index + 1)
        }
      }
    }
  }
  monthNames = names
  return names
}

function iso(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function dayRange(year: number, month: number, day: number): DayRange | null {
  if (year > MAX_YEAR) return null
  const from = new Date(Date.UTC(year, month - 1, day))
  if (from.getUTCFullYear() !== year || from.getUTCMonth() !== month - 1 || from.getUTCDate() !== day) return null
  return { from: iso(from), to: iso(new Date(Date.UTC(year, month - 1, day + 1))) }
}

function monthRange(year: number, month: number): DayRange | null {
  if (year > MAX_YEAR || month < 1 || month > 12) return null
  return { from: iso(new Date(Date.UTC(year, month - 1, 1))), to: iso(new Date(Date.UTC(year, month, 1))) }
}

function present(ranges: Array<DayRange | null>): DayRange[] {
  const seen = new Set<string>()
  return ranges.filter((range): range is DayRange => {
    if (!range || seen.has(range.from)) return false
    seen.add(range.from)
    return true
  })
}

/** The time after a day, as in "Dec 28, 2026, 12:53 PM". */
const TIME_AFTER_DAY = /,?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?\s?m\.?)?$/

/**
 * The days a term names: `2026-12-16`, `2026-12`, `16.12.2026`, `12/16/2026`
 * (both orders when both are possible), `Dec 16, 2026`, `16 gru 2026`,
 * `Dec 2026`, and `Dec 16` in the years around `today`. Empty when the term
 * is not a date. A time after the day is ignored: the whole day is found.
 */
export function parseSearchDays(term: string, today: Date = new Date()): DayRange[] {
  const text = fold(term).replace(TIME_AFTER_DAY, '')
  const isoMatch = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(text)
  if (isoMatch) {
    const [, year, month, day] = isoMatch
    return present([day ? dayRange(Number(year), Number(month), Number(day)) : monthRange(Number(year), Number(month))])
  }
  const numeric = /^(\d{1,2})([./-])\s?(\d{1,2})\2\s?(\d{4})$/.exec(text)
  if (numeric) {
    const [, first, separator, second, year] = numeric
    const dayFirst = dayRange(Number(year), Number(second), Number(first))
    if (separator !== '/') return present([dayFirst])
    return present([dayFirst, dayRange(Number(year), Number(first), Number(second))])
  }

  let month: number | null = null
  let day: number | null = null
  let year: number | null = null
  for (const word of text.split(/[\s,.]+/).filter((part) => part && !DATE_FILLERS.has(part))) {
    if (/^\d{4}$/.test(word) && year === null) year = Number(word)
    else if (/^\d{1,2}$/.test(word) && day === null) day = Number(word)
    else if (month === null && months().has(word)) month = months().get(word) as number
    else return []
  }
  // A month name alone is more likely a word ("mar", "may") than a date.
  if (month === null || (day === null && year === null)) return []
  if (day === null) return present([monthRange(year as number, month)])
  if (year !== null) return present([dayRange(year, month, day)])
  const current = today.getUTCFullYear()
  return present([-1, 0, 1, 2].map((offset) => dayRange(current + offset, month as number, day as number)))
}

// ─── Amounts ─────────────────────────────────────────────────────

/**
 * The amounts a term can mean: `79900`, `79,900.00`, `79.900,00`,
 * `79 900,00 zl`, `COP 79,900`. A single separator before three digits is
 * read both ways (`79.900` = 79900 or 79.9). Empty when it is not an amount.
 */
export function parseSearchAmounts(term: string): number[] {
  return readAmounts(term).map(({ value }) => value)
}

/** Stored amounts shown as the term: `min` inclusive, `max` exclusive, both for the amount without its sign. */
export type AmountRange = { min: number; max: number; negative: boolean }

/**
 * The amounts a list shows as the term. A list rounds to the decimals of the
 * currency (33796.32 pesos are "COP 33,796"), so the term finds every amount
 * that rounds to it at the decimals it was typed with.
 */
export function parseSearchMoney(term: string): AmountRange[] {
  return readAmounts(term).map(({ value, decimals }) => {
    const half = 0.5 / 10 ** decimals
    const edge = (amount: number) => Number(amount.toFixed(Math.min(decimals + 1, 20)))
    return { min: edge(Math.abs(value) - half), max: edge(Math.abs(value) + half), negative: value < 0 }
  })
}

function readAmounts(term: string): Array<{ value: number; decimals: number }> {
  // "Dec 16" is a day, not 16 in a currency "DEC".
  if (fold(term).split(/[\s,.]+/).some((word) => months().has(word))) return []
  const bare = fold(term)
    .replace(/\s+/g, '')
    // A code, a symbol or both, as the locales print them: "COP", "$", "MX$", "zl".
    .replace(/^([+-]?)(?:[a-z]{0,3}\p{Sc}(?=[+-]?\d)|(?:[a-z]{3}|zl)(?=\d))/u, '$1')
    .replace(/(?<=\d)(?:[a-z]{0,3}\p{Sc}|[a-z]{3}|zl)$/u, '')
  if (!/^[+-]?\d[\d.,]*$/.test(bare)) return []
  const separators = bare.match(/[.,]/g) ?? []
  const plain = (text: string) => ({ value: Number(text.replace(/[.,]/g, '')), decimals: 0 })
  const decimalAt = (index: number) => ({
    value: Number(`${bare.slice(0, index).replace(/[.,]/g, '')}.${bare.slice(index + 1) || '0'}`),
    decimals: bare.length - index - 1,
  })
  const last = Math.max(bare.lastIndexOf('.'), bare.lastIndexOf(','))
  let values: Array<{ value: number; decimals: number }>
  if (separators.length === 0) values = [plain(bare)]
  else if (new Set(separators).size === 2) values = [decimalAt(last)]
  else if (separators.length > 1) values = [plain(bare)]
  else values = bare.length - last - 1 === 3 ? [plain(bare), decimalAt(last)] : [decimalAt(last)]
  return values.filter(({ value }) => Number.isFinite(value))
}
