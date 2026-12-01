/**
 * Counted texts in the reader's language: "1 month" / "2 months", Polish
 * "1 miesiąc" / "2 miesiące" / "5 miesięcy". The plural form comes from
 * `Intl.PluralRules` for the locale, so every language gets its own forms.
 *
 * A counted text is a key family `<base>.one`, `<base>.few`, `<base>.many`,
 * `<base>.other`. Every billing dictionary carries all four keys of a family
 * (a language without few / many repeats its `other` text there).
 */

export type PluralCategory = 'one' | 'few' | 'many' | 'other'

export const PLURAL_CATEGORIES: readonly PluralCategory[] = ['one', 'few', 'many', 'other']

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

/** CLDR plural category of `count` in `locale` (Polish: 1 / 2-4 / 5+). zero / two fold into `other`. */
export function pluralCategory(locale: string | null | undefined, count: number): PluralCategory {
  let rules: Intl.PluralRules
  try {
    rules = new Intl.PluralRules(locale || 'en')
  } catch {
    rules = new Intl.PluralRules('en')
  }
  const category = rules.select(count)
  return category === 'one' || category === 'few' || category === 'many' ? category : 'other'
}

/**
 * The counted text of `baseKey` for `count`, in `locale`. `fallback` is the
 * English text (`one` for 1, `other` for the rest); `{count}` is filled in.
 */
export function countText(
  t: Translate,
  baseKey: string,
  fallback: { one: string; other: string },
  count: number,
  locale?: string | null,
  params: Record<string, string | number> = {},
): string {
  const category = pluralCategory(locale, count)
  return t(`${baseKey}.${category}`, category === 'one' ? fallback.one : fallback.other, { ...params, count })
}
