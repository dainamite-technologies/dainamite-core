import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { withLocale, type Translate } from '../lib/viewText'

/**
 * Server-side translation for AI tool output and approval cards (review #4):
 * the operator's language from the request (cookie / Accept-Language), the
 * default language elsewhere (MCP, tests). Dates are formatted for people,
 * never as ISO strings.
 */
export type ToolText = { t: TranslateFn; locale: string; day: (isoDay: string) => string }

function interpolate(text: string, params?: Record<string, unknown>): string {
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}

export function formatDay(isoDay: string, locale: string): string {
  const date = new Date(`${isoDay.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return isoDay
  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date)
  } catch {
    return new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date)
  }
}

export async function toolText(): Promise<ToolText> {
  let locale = 'en'
  let t: TranslateFn = (key, fallbackOrParams, params) =>
    typeof fallbackOrParams === 'string' ? interpolate(fallbackOrParams, params) : key
  try {
    const { resolveTranslations } = await import('@open-mercato/shared/lib/i18n/server')
    const resolved = await resolveTranslations()
    locale = resolved.locale
    t = (key, fallbackOrParams, params) =>
      typeof fallbackOrParams === 'string'
        ? resolved.translate(key, fallbackOrParams, params as never)
        : resolved.translate(key, key, fallbackOrParams as never)
  } catch {
    // Default-language fallbacks.
  }
  return { t, locale, day: (isoDay) => formatDay(isoDay, locale) }
}

/** `toolText()` as the pricing view helpers take it (`lib/viewText.ts`): the operator's language, with its plural forms. */
export async function toolTranslate(): Promise<Translate> {
  const { t, locale } = await toolText()
  return withLocale((key, fallback, params) => t(key, fallback, params), locale)
}
