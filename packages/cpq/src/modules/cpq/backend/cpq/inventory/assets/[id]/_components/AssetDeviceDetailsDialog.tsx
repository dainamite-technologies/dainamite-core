'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { FulfillmentValuesEditor } from '../../../../../../components/FulfillmentValuesEditor'
import { knownCatalogErrorText } from '../../../../../../lib/catalogErrorText'
import { apiErrorText } from '../../../../../../lib/quoteErrorText'
import { changedFulfillmentValues, type FulfillmentAttributeView } from '../../../../../../lib/fulfillmentAttributes'

/**
 * Edit the device details of an asset after installation (spec 2026-12-10 CPQ
 * dated fulfillment operations, UC-C2, rule 7b) through
 * `PUT /api/cpq/inventory/assets` with a `configuration` patch of the changed
 * fulfillment-time values only. Refusals (a serial installed elsewhere, a
 * required value cleared) are shown translated. Cmd/Ctrl+Enter saves, Escape
 * cancels. Mounted only while open, so each opening starts from the asset.
 */
export function AssetDeviceDetailsDialog<TAsset>({
  assetId,
  attributes,
  configuration,
  onClose,
  onSaved,
}: {
  assetId: string
  attributes: FulfillmentAttributeView[]
  configuration: Record<string, unknown>
  onClose: () => void
  onSaved: (asset: TAsset) => void
}) {
  const t = useT()
  const [values, setValues] = React.useState<Record<string, unknown>>(() => ({ ...configuration }))
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const patch = changedFulfillmentValues(attributes, configuration, values)
  const canSave = !saving && Object.keys(patch).length > 0

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      const call = await apiCall<TAsset>('/api/cpq/inventory/assets', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: assetId, configuration: patch }),
      })
      if (!call.ok || call.result === null) {
        setError(knownCatalogErrorText(t, call.result) ?? apiErrorText(t, call.result, call.status))
        return
      }
      onSaved(call.result)
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const saveLabel = saving ? t('cpq.common.saving', 'Saving...') : t('cpq.common.save', 'Save')

  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); void save() }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !saving) onClose() }}>
      <DialogContent onKeyDown={onKeyDown} data-testid="cpq-asset-device-details-dialog">
        <DialogHeader>
          <DialogTitle>{t('cpq.inventory.assets.deviceDetails.editTitle', 'Edit device details')}</DialogTitle>
          <DialogDescription>
            {t('cpq.inventory.assets.deviceDetails.editDescription', 'Details captured at installation. Each change is recorded in the subscription change history.')}
          </DialogDescription>
        </DialogHeader>
        <FulfillmentValuesEditor
          attributes={attributes}
          values={values}
          onChange={setValues}
          disabled={saving}
          testIdPrefix="cpq-asset-device-detail"
        />
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>{t('cpq.common.cancel', 'Cancel')}</Button>
          {/* The shortcut stays a hover hint (title); the accessible name is the button text. */}
          <Button
            onClick={() => void save()}
            disabled={!canSave}
            title={t('cpq.inventory.statusActions.saveShortcut', 'Ctrl/Cmd+Enter')}
            aria-label={saveLabel}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            data-testid="cpq-asset-device-details-save"
          >
            {saveLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default AssetDeviceDetailsDialog
