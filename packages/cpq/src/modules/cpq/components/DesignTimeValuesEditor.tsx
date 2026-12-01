"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { TagsInput } from '@open-mercato/ui/backend/inputs'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { NumberInput } from './NumberInput'
import {
  activeDesignTimeAttributes,
  dynamicOptionsKey,
  effectiveBoolean,
  formatDesignTimeValue,
  isChoiceAttribute,
  toValueList,
  type DesignTimeAttribute,
  type DesignTimeAttributeOption,
} from '../lib/designTimeAttributes'

type Props = {
  /** All attributes of the specification; only active design-time ones are shown. */
  attributes: DesignTimeAttribute[]
  values: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
  /** Specification the attributes belong to; used to resolve dynamic options. */
  specId: string | null
  readOnly?: boolean
  /** Shown when the specification has no active design-time attribute; nothing is rendered when omitted. */
  emptyMessage?: string
}

/**
 * Editor for an offering's design-time values, shared by the offering detail
 * page and the offering form on the specification page. Matches the server
 * rules (V-OFF-3..5): inactive attributes are hidden, `multi-select` stores a
 * list picked from the options, and a select whose options come from a
 * pricing table (`dynamicOptionsSource`) loads them from
 * `GET /api/cpq/attribute-options`.
 */
export function DesignTimeValuesEditor({ attributes, values, onChange, specId, readOnly = false, emptyMessage }: Props) {
  const t = useT()
  const visible = React.useMemo(() => activeDesignTimeAttributes(attributes), [attributes])
  const dynamicOptions = useDynamicOptions(visible, values, specId)

  if (visible.length === 0) {
    return emptyMessage ? <div className="text-xs text-muted-foreground py-1">{emptyMessage}</div> : null
  }

  const setValue = (code: string, value: unknown) => onChange({ ...values, [code]: value })
  const yesNo = { yes: t('cpq.common.yes', 'Yes'), no: t('cpq.common.no', 'No') }

  return (
    <div className="grid grid-cols-2 gap-3">
      {visible.map((attr) => {
        const value = values[attr.code]
        const options: DesignTimeAttributeOption[] =
          attr.options && attr.options.length > 0 ? attr.options : dynamicOptions[attr.code] ?? []
        return (
          <div key={attr.code}>
            <label className="block text-xs font-medium mb-1">
              {attr.name}
              {attr.isRequired && attr.attributeType !== 'boolean' && <span className="text-destructive ml-0.5">*</span>}
            </label>
            {readOnly ? (
              <p className="text-sm py-2">
                {attr.attributeType === 'boolean' ? (
                  <Tag variant={effectiveBoolean(attr, value) ? 'success' : 'neutral'} dot>
                    {effectiveBoolean(attr, value) ? yesNo.yes : yesNo.no}
                  </Tag>
                ) : formatDesignTimeValue(attr, value, options, yesNo) || (
                  <span className="text-muted-foreground">-</span>
                )}
              </p>
            ) : attr.attributeType === 'multi-select' ? (
              <TagsInput
                value={toValueList(value)}
                onChange={(next) => setValue(attr.code, next.length > 0 ? next : null)}
                suggestions={options}
                allowCustomValues={options.length === 0}
                placeholder={t('cpq.offerings.detail.selectAttribute', 'Select {name}...', { name: attr.name })}
              />
            ) : isChoiceAttribute(attr) && options.length > 0 ? (
              <select
                value={String(value ?? '')}
                onChange={(e) => setValue(attr.code, e.target.value || null)}
                className="w-full rounded-md border px-2 py-1.5 text-sm"
              >
                <option value="">{t('cpq.offerings.detail.selectAttribute', 'Select {name}...', { name: attr.name })}</option>
                {options.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            ) : attr.attributeType === 'number' ? (
              <NumberInput
                value={typeof value === 'number' ? value : null}
                onChange={(n) => setValue(attr.code, n)}
              />
            ) : attr.attributeType === 'boolean' ? (
              <div className="pt-1">
                <label className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={effectiveBoolean(attr, value)}
                    onChange={(e) => setValue(attr.code, e.target.checked)}
                    className="rounded border"
                  />
                  {attr.name}
                </label>
              </div>
            ) : (
              <input
                type="text"
                value={String(value ?? '')}
                onChange={(e) => setValue(attr.code, e.target.value || null)}
                className="w-full rounded-md border px-2 py-1.5 text-sm"
                placeholder={attr.helpText ?? undefined}
              />
            )}
            {attr.helpText && <p className="text-xs text-muted-foreground mt-0.5">{attr.helpText}</p>}
          </div>
        )
      })}
    </div>
  )
}

/**
 * Options of attributes without static options but with a
 * `dynamicOptionsSource`, keyed by attribute code. Reloaded only when a value
 * the source filters on changes. A failed load leaves the attribute without
 * options, so the editor falls back to a text input.
 */
function useDynamicOptions(
  attributes: DesignTimeAttribute[],
  values: Record<string, unknown>,
  specId: string | null,
): Record<string, DesignTimeAttributeOption[]> {
  const [optionsByCode, setOptionsByCode] = React.useState<Record<string, DesignTimeAttributeOption[]>>({})
  const requests = React.useMemo(
    () =>
      attributes
        .map((attr) => ({ code: attr.code, key: dynamicOptionsKey(attr, values) }))
        .filter((r): r is { code: string; key: string } => r.key !== null),
    [attributes, values],
  )
  const requestKey = JSON.stringify(requests.map((r) => r.key))
  const valuesRef = React.useRef(values)
  // Keep the latest values for the fetch below without re-running it on every
  // keystroke. Updated in an effect (declared before the fetch effect, so it runs
  // first), not during render.
  React.useEffect(() => {
    valuesRef.current = values
  }, [values])

  React.useEffect(() => {
    if (!specId || requests.length === 0) return
    let cancelled = false
    void Promise.all(
      requests.map(async ({ code }) => {
        const params = new URLSearchParams({
          specId,
          attributeCode: code,
          configuration: JSON.stringify(valuesRef.current),
        })
        const call = await apiCall<{ items?: DesignTimeAttributeOption[] }>(`/api/cpq/attribute-options?${params}`)
        return [code, call.ok && Array.isArray(call.result?.items) ? call.result.items : []] as const
      }),
    ).then((entries) => {
      if (!cancelled) setOptionsByCode((prev) => ({ ...prev, ...Object.fromEntries(entries) }))
    })
    return () => {
      cancelled = true
    }
    // `requestKey` captures every input that changes the requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [specId, requestKey])

  return optionsByCode
}
