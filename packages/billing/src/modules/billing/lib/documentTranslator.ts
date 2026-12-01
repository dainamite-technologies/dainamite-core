import { resolveInvoiceLanguage } from './invoiceLanguages'
import type { LabelTranslate } from './itemLabels'

/**
 * Billing words in an invoice's language (`billing_accounts.invoice_language`),
 * never the operator's UI locale. Used where text is frozen into a document at
 * bill time (invoice line descriptions); the PDF renders its own labels the
 * same way (`pdf/invoicePdf.ts` `loadDocumentTranslator`).
 */

function fill(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) => (params[key] === undefined ? match : String(params[key])))
}

/** The English fallback words, with `{placeholders}` filled: no dictionary needed. */
export const fallbackLabelTranslate: LabelTranslate = (key, fallback, params) => fill(fallback ?? key, params)

/** Translator for a document language; falls back to the built-in English words if the dictionary cannot load. */
export async function loadDocumentLabelTranslator(language: string | null | undefined): Promise<LabelTranslate> {
  try {
    const { loadDictionary } = await import('@open-mercato/shared/lib/i18n/server')
    const { createFallbackTranslator } = await import('@open-mercato/shared/lib/i18n/translate')
    const translate = createFallbackTranslator(await loadDictionary(resolveInvoiceLanguage(language ?? null)))
    return (key, fallback, params) => translate(key, fallback, params)
  } catch {
    return fallbackLabelTranslate
  }
}
