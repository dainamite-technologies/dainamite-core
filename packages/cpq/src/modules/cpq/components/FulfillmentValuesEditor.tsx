"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { TagsInput } from '@open-mercato/ui/backend/inputs'
import { NumberInput } from './NumberInput'
import { toValueList } from '../lib/designTimeAttributes'
import type { FulfillmentAttributeView } from '../lib/fulfillmentAttributes'

export type FulfillmentValuesEditorProps = {
  /** Active fulfillment-time attributes, in display order (`activeFulfillmentAttributes`). */
  attributes: ReadonlyArray<FulfillmentAttributeView>
  values: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
  disabled?: boolean
  /** Prefix of the inputs' test ids, so several editors on one screen stay distinguishable. */
  testIdPrefix?: string
}

/**
 * Inputs for device details captured at installation (spec 2026-12-10 CPQ
 * dated fulfillment operations, UC-C2): the order activation dialog and the
 * asset page. Options are the attribute's own options (the server checks
 * those); a cleared field is null. Required attributes carry a marker, unique
 * ones a hint that the value can be installed on one device only.
 */
export function FulfillmentValuesEditor({ attributes, values, onChange, disabled = false, testIdPrefix = 'cpq-fulfillment' }: FulfillmentValuesEditorProps) {
  const t = useT()
  const setValue = (code: string, value: unknown) => onChange({ ...values, [code]: value })

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {attributes.map((attr) => {
        const value = values[attr.code]
        const options = attr.options ?? []
        const inputId = `${testIdPrefix}-${attr.code}`
        return (
          <div key={attr.code}>
            <label htmlFor={inputId} className="block text-xs font-medium mb-1">
              {attr.name}
              {attr.isRequired === true && attr.attributeType !== 'boolean' && (
                <span className="text-destructive ml-0.5" aria-hidden="true">*</span>
              )}
            </label>
            {attr.attributeType === 'multi-select' ? (
              <TagsInput
                value={toValueList(value)}
                onChange={(next) => setValue(attr.code, next.length > 0 ? next : null)}
                suggestions={[...options]}
                allowCustomValues={options.length === 0}
                placeholder={t('cpq.offerings.detail.selectAttribute', 'Select {name}...', { name: attr.name })}
              />
            ) : (attr.attributeType === 'select' || attr.attributeType === 'enum') && options.length > 0 ? (
              <select
                id={inputId}
                value={String(value ?? '')}
                onChange={(e) => setValue(attr.code, e.target.value || null)}
                className="w-full rounded-md border px-2 py-1.5 text-sm"
                disabled={disabled}
                data-testid={inputId}
              >
                <option value="">{t('cpq.offerings.detail.selectAttribute', 'Select {name}...', { name: attr.name })}</option>
                {options.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            ) : attr.attributeType === 'number' ? (
              <NumberInput
                id={inputId}
                disabled={disabled}
                data-testid={inputId}
                value={typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null}
                onChange={(n) => setValue(attr.code, n)}
              />
            ) : attr.attributeType === 'boolean' ? (
              <label className="flex items-center gap-1.5 text-sm pt-1">
                <input
                  id={inputId}
                  type="checkbox"
                  checked={value === true}
                  onChange={(e) => setValue(attr.code, e.target.checked)}
                  className="rounded border"
                  disabled={disabled}
                  data-testid={inputId}
                />
                {attr.name}
              </label>
            ) : (
              <input
                id={inputId}
                type="text"
                value={String(value ?? '')}
                onChange={(e) => setValue(attr.code, e.target.value === '' ? null : e.target.value)}
                className="w-full rounded-md border px-2 py-1.5 text-sm"
                placeholder={attr.helpText ?? undefined}
                disabled={disabled}
                data-testid={inputId}
              />
            )}
            {attr.isUnique === true && (
              <p className="text-xs text-muted-foreground mt-0.5">
                {t('cpq.fulfillment.uniqueHint', 'Unique: can be installed on one device only.')}
              </p>
            )}
            {attr.helpText && attr.attributeType !== 'text' && (
              <p className="text-xs text-muted-foreground mt-0.5">{attr.helpText}</p>
            )}
          </div>
        )
      })}
    </div>
  )
}

export default FulfillmentValuesEditor
