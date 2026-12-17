'use client'

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { localToday } from '../../../../../lib/statusActionText'
import { activationDateErrorText } from '../../../../../lib/activationDateText'
import { arcEffectiveDateErrorText } from '../../../../../lib/arcEffectiveDateText'
import { apiErrorText } from '../../../../../lib/quoteErrorText'
import { knownCatalogErrorText } from '../../../../../lib/catalogErrorText'
import {
  filledFulfillmentValues,
  missingRequiredFulfillment,
  type FulfillmentAttributeView,
} from '../../../../../lib/fulfillmentAttributes'
import { FulfillmentValuesEditor } from '../../../../../components/FulfillmentValuesEditor'

/**
 * Activate an order with an installation date (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C1) through `POST /api/cpq/orders/{id}/activate`.
 * The date defaults to the operator's today and is sent only when changed, so
 * the default stays the server's today. New sales can also activate the
 * subscription in the same step, and capture the device details of the lines
 * that become assets (UC-C2: fulfillment-time attributes such as the ONT
 * serial). An amend order shows its effective date (UC-C5), prefilled with
 * the date chosen on the quote and sent only when changed, so a date that
 * went stale can be fixed here (empty = the activation day).
 * Cmd/Ctrl+Enter submits, Escape cancels.
 * The page mounts it only while open, so every opening starts from the defaults.
 */

/** A new-sale order line that becomes an asset, with its active fulfillment-time attributes. */
export type ActivationDeviceLine = {
  lineId: string
  name: string
  attributes: FulfillmentAttributeView[]
}

export type ActivateOrderTarget = {
  orderId: string
  /** `new` for a new sale; amend / renew / cancel orders cannot activate a subscription here. */
  quoteType: string
  /** The order's creation timestamp (ISO); its day is the earliest activation date unless the CPQ settings allow earlier ones. */
  createdAt: string
  /** New sales: the lines whose device details are captured here (none for ARC orders). */
  deviceLines?: ActivationDeviceLine[]
  /** Amend orders (UC-C5): the effective date chosen on the quote, `YYYY-MM-DD`. */
  arcEffectiveDate?: string | null
}

export function ActivateOrderDialog<TResult>({
  target,
  onClose,
  onActivated,
}: {
  target: ActivateOrderTarget | null
  onClose: () => void
  onActivated: (result: TResult) => void
}) {
  const t = useT()
  const locale = useLocale()
  const fmtDay = React.useCallback((day: string) => formatDisplayDate(day, locale) ?? day, [locale])
  const open = target !== null
  const isNewSale = (target?.quoteType ?? 'new') === 'new'
  const isAmend = target?.quoteType === 'amend'
  const quoteEffectiveDate = target?.arcEffectiveDate ?? ''
  // The CPQ settings may allow activation dates before the order date (orders
  // entered after the installation). Read best effort: without access to the
  // settings the order date stays the lower bound, and the server decides.
  const [beforeOrderAllowed, setBeforeOrderAllowed] = React.useState(false)
  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    apiCall<{ settings?: { allowActivationBeforeOrderDate?: boolean } }>('/api/cpq/settings')
      .then((response) => {
        if (!cancelled && response.ok) setBeforeOrderAllowed(response.result?.settings?.allowActivationBeforeOrderDate === true)
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [open])
  const minDate = !beforeOrderAllowed && target?.createdAt ? target.createdAt.slice(0, 10) : undefined
  const [activationDate, setActivationDate] = React.useState(localToday())
  const [activateSubscription, setActivateSubscription] = React.useState(false)
  const [effectiveDate, setEffectiveDate] = React.useState(quoteEffectiveDate)
  const [deviceValues, setDeviceValues] = React.useState<Record<string, Record<string, unknown>>>({})
  const [saving, setSaving] = React.useState(false)
  // A server refusal (for example a future activation date) is cleared as soon
  // as the operator changes any input, so it never describes stale values.
  const [error, setError] = React.useState<string | null>(null)

  const deviceLines = isNewSale ? target?.deviceLines ?? [] : []
  const missingDetails = deviceLines.some((line) => missingRequiredFulfillment(line.attributes, deviceValues[line.lineId] ?? {}).length > 0)
  const beforeOrder = !!minDate && !!activationDate && activationDate < minDate
  // The quote's date is before today: the server would refuse it (no backdating).
  const staleEffectiveDate = isAmend && !!effectiveDate && effectiveDate === quoteEffectiveDate && effectiveDate < localToday()
  const canSave = open && !saving && !!activationDate && !beforeOrder && !missingDetails

  const save = async () => {
    if (!target || !canSave) return
    setSaving(true)
    setError(null)
    const fulfillmentValues = Object.fromEntries(
      deviceLines
        .map((line) => [line.lineId, filledFulfillmentValues(deviceValues[line.lineId] ?? {})] as const)
        .filter(([, values]) => Object.keys(values).length > 0),
    )
    const body = {
      ...(activationDate !== localToday() ? { activationDate } : {}),
      ...(isNewSale && activateSubscription ? { activateSubscription: true } : {}),
      ...(Object.keys(fulfillmentValues).length > 0 ? { fulfillmentValues } : {}),
      // Amend only: the override, sent when changed (empty clears the quote's date).
      ...(isAmend && effectiveDate !== quoteEffectiveDate ? { effectiveDate: effectiveDate || null } : {}),
    }
    try {
      const call = await apiCall<TResult>(`/api/cpq/orders/${target.orderId}/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!call.ok || call.result === null) {
        setError(
          activationDateErrorText(t, call.result, fmtDay)
            ?? arcEffectiveDateErrorText(t, call.result, fmtDay)
            ?? knownCatalogErrorText(t, call.result)
            ?? apiErrorText(t, call.result, call.status),
        )
        return
      }
      onActivated(call.result)
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const submitLabel = saving ? t('cpq.orders.activate.saving', 'Activating…') : t('cpq.orders.detail.activate', 'Activate')

  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void save() }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onClose() }}>
      <DialogContent onKeyDown={onKeyDown} data-testid="cpq-activate-order-dialog">
        <DialogHeader>
          <DialogTitle>{t('cpq.orders.activate.title', 'Activate order')}</DialogTitle>
          <DialogDescription>
            {t('cpq.orders.activate.description', 'Creates the customer inventory. Billing starts on the activation date: enter the day the installation was done.')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium">{t('cpq.orders.activate.fields.activationDate', 'Activation date')}</span>
            <Input
              type="date"
              autoFocus
              value={activationDate}
              min={minDate}
              onChange={(event) => { setActivationDate(event.target.value); setError(null) }}
              data-testid="cpq-activate-order-date"
            />
          </label>
          {beforeOrder && minDate && (
            <p className="text-xs text-destructive">
              {t('cpq.orders.activate.errors.beforeOrderDate', 'The activation date cannot be before the order date ({orderDate}).', { orderDate: fmtDay(minDate) })}
            </p>
          )}
          {isAmend && (
            <label className="block space-y-1">
              <span className="text-xs font-medium">{t('cpq.orders.activate.fields.effectiveDate', 'Effective date')}</span>
              <Input
                type="date"
                value={effectiveDate}
                min={activationDate > localToday() ? activationDate : localToday()}
                onChange={(event) => { setEffectiveDate(event.target.value); setError(null) }}
                aria-describedby="cpq-activate-order-effective-date-hint"
                data-testid="cpq-activate-order-effective-date"
              />
              <span id="cpq-activate-order-effective-date-hint" className="block text-xs text-muted-foreground">
                {staleEffectiveDate
                  ? t('cpq.orders.activate.fields.effectiveDateStale', 'The date chosen on the quote ({date}) has passed. Pick a new date or clear it.', { date: fmtDay(quoteEffectiveDate) })
                  : t('cpq.orders.activate.fields.effectiveDateHint', 'The day the amendment takes effect. Empty: the activation day.')}
              </span>
            </label>
          )}
          {isNewSale && (
            <label className="flex items-start gap-2 rounded-md border bg-background px-3 py-2 text-sm cursor-pointer">
              <Checkbox
                checked={activateSubscription}
                onCheckedChange={(checked) => { setActivateSubscription(checked === true); setError(null) }}
                data-testid="cpq-activate-order-subscription"
              />
              <span className="space-y-0.5">
                <span className="block">{t('cpq.orders.activate.fields.activateSubscription', 'Activate the subscription now')}</span>
                <span className="block text-xs text-muted-foreground">
                  {t('cpq.orders.activate.fields.activateSubscriptionHint', 'The new subscription and its items become active from the activation date. Otherwise they stay pending.')}
                </span>
              </span>
            </label>
          )}
          {deviceLines.length > 0 && (
            <div className="space-y-3" data-testid="cpq-activate-order-devices">
              <div>
                <p className="text-xs font-medium">{t('cpq.orders.activate.devices.title', 'Device details')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('cpq.orders.activate.devices.hint', 'Captured at installation, for example the serial number. Fields marked * are required to activate.')}
                </p>
              </div>
              {deviceLines.map((line) => (
                <fieldset key={line.lineId} className="rounded-md border bg-background px-3 py-2 space-y-2">
                  <legend className="px-1 text-xs font-medium">{line.name}</legend>
                  <FulfillmentValuesEditor
                    attributes={line.attributes}
                    values={deviceValues[line.lineId] ?? {}}
                    onChange={(next) => { setDeviceValues((prev) => ({ ...prev, [line.lineId]: next })); setError(null) }}
                    disabled={saving}
                    testIdPrefix={`cpq-activate-order-device-${line.lineId}`}
                  />
                </fieldset>
              ))}
            </div>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>{t('cpq.common.cancel', 'Cancel')}</Button>
          {/* The shortcut stays a hover hint (title); the accessible name is the button text. */}
          <Button
            onClick={() => void save()}
            disabled={!canSave}
            title={t('cpq.inventory.statusActions.saveShortcut', 'Ctrl/Cmd+Enter')}
            aria-label={submitLabel}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            data-testid="cpq-activate-order-submit"
          >
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default ActivateOrderDialog
