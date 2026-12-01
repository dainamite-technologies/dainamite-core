'use client'

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { withLocale, type Translate } from '../lib/viewText'

/**
 * `useT()` bound to the UI locale, for the pure pricing text helpers
 * (`lib/viewText.ts`, `lib/priceDialogView.ts`): counted texts pick their
 * plural form ("1 phase", Polish "2 fazy" / "5 faz").
 */
export function useViewText(): Translate {
  const t = useT()
  const locale = useLocale()
  return React.useMemo(() => withLocale((key, fallback, params) => t(key, fallback, params), locale), [t, locale])
}
