"use client"
import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Plus, Trash2 } from 'lucide-react'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { forgetBillingDisplaySettings } from '../../../components/useBillingDisplaySettings'
import { DOCUMENT_SERIES, type DocumentSeries } from '../../../lib/numbering'
import { SUPPORTED_INVOICE_LANGUAGES } from '../../../lib/invoiceLanguages'
import { MAX_TAX_CATEGORIES, TAX_CATEGORY_CODE_PATTERN, type TaxCategory } from '../../../lib/taxCategories'

/**
 * Billing settings (Spec 0) — per organization:
 *   - document number masks per series, with a live example of the next
 *     number and the counter scope (never / yearly / monthly reset);
 *   - prepaid defaults (moved from core `configs`);
 *   - read-only: whether online top-ups are available (optional gateway);
 *   - Spec B: seller block, payment instructions (bank / IBAN / BIC),
 *     default payment terms and VAT rate, invoice footer and logo. Posting
 *     is blocked until legal name, address, tax id and IBAN are filled — the
 *     page shows what is missing.
 *   - xd-249: the opt-in daily scheduled Bill Run (switch + time, UTC). Off
 *     until the operator turns it on; disabled without the scheduler module.
 *   - UC-B11: the VAT category list (code + label per invoice language).
 *   - UC-B2: the funded prepaid switch (`prepaidFundingMode`: wallet reservation).
 *   - UC-B1: the prepaid close document (`prepaidCloseDocument`: statement or
 *     an invoice settled from the wallet; the invoice needs VAT at billing).
 *   - UC-B3: the default grace days of funded prepaid accounts (renewal and
 *     installation, 0-27), shown while funds are reserved.
 */

type Settings = {
  id: string
  lowBalanceThresholdDefault: number
  nearLimitBufferDefault: number
  statementEnabled: boolean
  topupTaxRate: number
  prepaidTaxPoint: 'topup' | 'consumption'
  topupProvider: string
  numberMasks: Record<DocumentSeries, string>
  legalName: string
  sellerAddress: SellerAddress | null
  taxId: string
  bankName: string
  iban: string
  bic: string
  invoiceFooter: string
  servicePeriodEndDisplay: 'last_day' | 'next_day'
  logoAttachmentId: string | null
  defaultPaymentTermsDays: number
  defaultTaxRate: number
  scheduledRunEnabled: boolean
  scheduledRunTime: string
  allowFutureProcessingDates: boolean
  taxCategories: TaxCategory[]
  prepaidFundingMode: 'off' | 'reserve'
  prepaidCloseDocument: 'statement' | 'invoice'
  defaultRenewalGraceDays: number
  defaultInstallationGraceDays: number
  unfundedDaysPolicy: 'charge' | 'waive'
}

type SellerAddress = { line1: string; line2?: string; city: string; postal_code: string; country: string }

const EMPTY_ADDRESS: SellerAddress = { line1: '', line2: '', city: '', postal_code: '', country: 'PL' }

type SettingsResponse = {
  settings: Settings
  capabilities: { gatewayTopups: boolean; scheduledRuns?: boolean }
  completeness?: { ready: boolean; missing: string[] }
}

/** Address is sent only when the required parts are filled; all blank clears it. */
function addressPayload(address: SellerAddress | null): SellerAddress | null | undefined {
  if (!address) return null
  const trimmed = {
    line1: address.line1.trim(),
    line2: (address.line2 ?? '').trim(),
    city: address.city.trim(),
    postal_code: address.postal_code.trim(),
    country: address.country.trim().toUpperCase(),
  }
  if (!trimmed.line1 && !trimmed.city && !trimmed.postal_code) return null
  const { line2, ...rest } = trimmed
  return line2 ? { ...rest, line2 } : rest
}

const ATTACHMENT_ENTITY_ID = 'billing:billing_settings'

type Preview = { valid: boolean; errors: string[]; example?: string; scopeKey?: string }

function useMaskPreview(mask: string): Preview | null {
  const [preview, setPreview] = React.useState<Preview | null>(null)
  React.useEffect(() => {
    let cancelled = false
    const handle = setTimeout(() => {
      void apiCall<Preview>(`/api/billing/settings/number-preview?mask=${encodeURIComponent(mask)}`).then((call) => {
        if (!cancelled) setPreview(call.ok ? call.result ?? null : null)
      })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [mask])
  return preview
}

function MaskField({
  series,
  value,
  initial,
  onChange,
}: {
  series: DocumentSeries
  value: string
  initial: string
  onChange: (next: string) => void
}) {
  const t = useT()
  const preview = useMaskPreview(value)
  const seriesLabel: Record<DocumentSeries, string> = {
    invoice: t('billing.settings.series.invoice', 'Invoices and debit memos'),
    credit_memo: t('billing.settings.series.credit_memo', 'Credit memos'),
    receipt: t('billing.settings.series.receipt', 'Top-up receipts'),
  }
  const scopeLabel = (scopeKey: string | undefined) =>
    !scopeKey
      ? t('billing.settings.mask.scope.none', 'Counter never resets')
      : scopeKey.length === 4
        ? t('billing.settings.mask.scope.year', 'Counter resets every year')
        : t('billing.settings.mask.scope.month', 'Counter resets every month')
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-muted-foreground">{seriesLabel[series]}</span>
      <Input value={value} maxLength={64} onChange={(event) => onChange(event.currentTarget.value)} />
      {preview?.valid ? (
        <span className="text-xs text-muted-foreground">
          {t('billing.settings.mask.example', 'Next number looks like')} <span className="font-mono">{preview.example}</span>
          {' · '}
          {scopeLabel(preview.scopeKey)}
        </span>
      ) : preview ? (
        <span className="text-xs text-destructive">
          {preview.errors.map((code) => t(`billing.settings.mask.error.${code}`, code)).join(' ')}
        </span>
      ) : null}
      {value !== initial ? (
        <span className="text-xs text-muted-foreground">
          {t(
            'billing.settings.mask.change_warning',
            'Changing the mask mid-period starts a new counter; a number that was already issued is rejected at post.',
          )}
        </span>
      ) : null}
    </label>
  )
}

function ScheduledRunSection({
  values,
  initialEnabled,
  available,
  onChange,
}: {
  values: Settings
  initialEnabled: boolean
  available: boolean
  onChange: <K extends keyof Settings>(key: K, value: Settings[K]) => void
}) {
  const t = useT()
  const enabled = values.scheduledRunEnabled === true
  return (
    <section className="rounded-lg border bg-card p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div className="sm:col-span-2">
        <h2 className="text-base font-semibold">{t('billing.settings.schedule.title', 'Scheduled Bill Run')}</h2>
        <p className="text-sm text-muted-foreground">
          {t(
            'billing.settings.schedule.help',
            'When on, a real Bill Run starts every day at the time below and bills every account whose next bill date has come, with catch-up. Invoices stay drafts until you post them. A manual run never overlaps a scheduled one.',
          )}
        </p>
      </div>
      <div className="flex items-center justify-between gap-3 sm:col-span-2">
        <span id="billing-settings-schedule-enabled" className="text-sm">
          {t('billing.settings.schedule.enabled', 'Run the Bill Run every day')}
        </span>
        <Switch
          aria-labelledby="billing-settings-schedule-enabled"
          checked={enabled}
          disabled={!available && !enabled}
          onCheckedChange={(next) => onChange('scheduledRunEnabled', next)}
        />
      </div>
      {!available ? (
        <div className="sm:col-span-2">
          <Tag variant="neutral">
            {t('billing.settings.schedule.unavailable', 'Unavailable: the scheduler module is not installed')}
          </Tag>
        </div>
      ) : null}
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted-foreground">{t('billing.settings.schedule.time', 'Time (UTC)')}</span>
        <Input
          type="time"
          step="60"
          value={values.scheduledRunTime}
          disabled={!enabled}
          onChange={(e) => onChange('scheduledRunTime', e.currentTarget.value)}
        />
        <span className="text-xs text-muted-foreground">
          {t('billing.settings.schedule.time.help', '24-hour clock in UTC, for example 02:00.')}
        </span>
      </label>
      {enabled && !initialEnabled ? (
        <div className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-xs text-status-warning-text sm:col-span-2">
          {t(
            'billing.settings.schedule.enable_warning',
            'From the next run time on, draft invoices are created automatically for every account that is due. Check the accounts and their next bill dates first.',
          )}
        </div>
      ) : null}
    </section>
  )
}

/**
 * UC-B11: the organization's VAT categories. Each row is a code (lowercase,
 * used by items and the API) and a label per invoice language (printed on
 * invoices; English, then the code, when a language is empty). The server
 * refuses removing a code that items still use.
 */
function TaxCategoriesSection({
  categories,
  onChange,
}: {
  categories: TaxCategory[]
  onChange: (next: TaxCategory[]) => void
}) {
  const t = useT()
  const update = (index: number, next: TaxCategory) =>
    onChange(categories.map((entry, i) => (i === index ? next : entry)))
  const codes = categories.map((entry) => entry.code)
  return (
    <section className="rounded-lg border bg-card p-6 flex flex-col gap-4">
      <div>
        <h2 className="text-base font-semibold">{t('billing.settings.tax_categories.title', 'VAT categories')}</h2>
        <p className="text-sm text-muted-foreground">
          {t(
            'billing.settings.tax_categories.help',
            'Optional classification of billing items next to their VAT rate, for example exempt, excluded or reverse charge. A category never changes amounts. Invoices print the label in the invoice language and group the VAT summary by rate and category.',
          )}
        </p>
      </div>
      {categories.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('billing.settings.tax_categories.empty', 'No VAT categories. Items are taxed at their rate only.')}
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {categories.map((entry, index) => {
            const invalid = entry.code !== '' && !TAX_CATEGORY_CODE_PATTERN.test(entry.code)
            const duplicate = entry.code !== '' && codes.indexOf(entry.code) !== index
            const rowLabel = entry.code || String(index + 1)
            return (
              <li key={index} className="grid grid-cols-1 gap-3 rounded-md border p-3 sm:grid-cols-[minmax(10rem,14rem)_1fr_auto]">
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">{t('billing.settings.tax_categories.code', 'Code')}</span>
                  <Input
                    value={entry.code}
                    maxLength={32}
                    className="font-mono"
                    placeholder="exempt"
                    aria-invalid={invalid || duplicate}
                    onChange={(e) => update(index, { ...entry, code: e.currentTarget.value.trim().toLowerCase() })}
                  />
                  {invalid ? (
                    <span className="text-xs text-destructive">
                      {t(
                        'billing.settings.error.tax_category_code_invalid',
                        'Use lowercase letters, digits and underscores, starting with a letter (at most 32).',
                      )}
                    </span>
                  ) : duplicate ? (
                    <span className="text-xs text-destructive">
                      {t('billing.settings.error.tax_category_duplicate', 'Each VAT category code can be used once.')}
                    </span>
                  ) : null}
                </label>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {SUPPORTED_INVOICE_LANGUAGES.map((language) => (
                    <label key={language.code} className="flex flex-col gap-1 text-sm">
                      <span className="text-muted-foreground">
                        {t('billing.settings.tax_categories.label', 'Label')} ({language.label})
                      </span>
                      <Input
                        value={entry.labels[language.code] ?? ''}
                        maxLength={100}
                        onChange={(e) =>
                          update(index, { ...entry, labels: { ...entry.labels, [language.code]: e.currentTarget.value } })
                        }
                      />
                    </label>
                  ))}
                </div>
                <div className="flex items-end">
                  <IconButton
                    type="button"
                    variant="ghost"
                    aria-label={t('billing.settings.tax_categories.remove', 'Remove VAT category {code}', { code: rowLabel })}
                    onClick={() => onChange(categories.filter((_, i) => i !== index))}
                  >
                    <Trash2 size={16} />
                  </IconButton>
                </div>
              </li>
            )
          })}
        </ul>
      )}
      <div>
        <Button
          type="button"
          variant="outline"
          disabled={categories.length >= MAX_TAX_CATEGORIES}
          onClick={() => onChange([...categories, { code: '', labels: {} }])}
        >
          <Plus size={16} />
          {t('billing.settings.tax_categories.add', 'Add VAT category')}
        </Button>
      </div>
    </section>
  )
}

export default function BillingSettingsPage() {
  const t = useT()
  const [loaded, setLoaded] = React.useState<SettingsResponse | null>(null)
  const [values, setValues] = React.useState<Settings | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  const load = React.useCallback(async () => {
    setError(null)
    try {
      const result = await readApiResultOrThrow<SettingsResponse>('/api/billing/settings')
      setLoaded(result)
      setValues(result.settings)
    } catch (err) {
      setError(normalizeCrudServerError(err).message || t('billing.settings.error.load', 'Could not load billing settings'))
    }
  }, [t])

  React.useEffect(() => {
    void load()
  }, [load])

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setValues((prev) => (prev ? { ...prev, [key]: value } : prev))

  const fieldLabel = React.useCallback(
    (field: string): string => {
      const labels: Record<string, string> = {
        legalName: t('billing.settings.seller.legal_name', 'Legal name'),
        sellerAddress: t('billing.settings.seller.address', 'Address'),
        taxId: t('billing.settings.seller.tax_id', 'Tax ID'),
        iban: 'IBAN',
        bic: 'BIC',
        bankName: t('billing.settings.payment.bank_name', 'Bank'),
        topupProvider: t('billing.settings.prepaid.topup_provider', 'Top-up payment provider'),
        topupTaxRate: t('billing.settings.prepaid.topup_tax_rate', 'VAT on top-up receipts (%)'),
        defaultPaymentTermsDays: t('billing.settings.payment.terms', 'Default payment terms (days)'),
        defaultTaxRate: t('billing.settings.payment.tax_rate', 'Default VAT rate (%)'),
        numberMasks: t('billing.settings.numbering.title', 'Document numbering'),
        scheduledRunEnabled: t('billing.settings.schedule.title', 'Scheduled Bill Run'),
        scheduledRunTime: t('billing.settings.schedule.time', 'Time (UTC)'),
        taxCategories: t('billing.settings.tax_categories.title', 'VAT categories'),
        prepaidCloseDocument: t('billing.settings.prepaid.close_document', 'Document at period close'),
        defaultRenewalGraceDays: t('billing.settings.prepaid.renewal_grace_days', 'Renewal grace (days)'),
        defaultInstallationGraceDays: t('billing.settings.prepaid.installation_grace_days', 'Installation grace (days)'),
        unfundedDaysPolicy: t('billing.settings.prepaid.unfunded_days_policy', 'Unfunded days on reactivation'),
        servicePeriodEndDisplay: t('billing.settings.document.period_end', 'Service period end on documents and screens'),
      }
      const root = field.split('.')[0]
      const rest = field.slice(root.length + 1)
      return `${labels[root] ?? root}${rest ? ` (${rest})` : ''}`
    },
    [t],
  )

  const handleSave = React.useCallback(async () => {
    if (!values) return
    setSaving(true)
    try {
      await apiCallOrThrow('/api/billing/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...values, sellerAddress: addressPayload(values.sellerAddress) }),
      })
      forgetBillingDisplaySettings()
      flash(t('billing.settings.saved', 'Billing settings saved'), 'success')
      await load()
    } catch (err) {
      // Name the failing fields — the API's top-level message is just
      // "Invalid input". Codes such as `billing.settings.error.iban_invalid`
      // and mask error codes are translated; anything else is shown as sent.
      const { message, fieldErrors } = normalizeCrudServerError(err)
      const details = Object.entries(fieldErrors ?? {})
        .map(([field, fieldMessage]) => {
          const text = String(fieldMessage)
          const translated = text.startsWith('billing.') ? t(text, text) : text
          return `${fieldLabel(field)}: ${translated}`
        })
        .join('; ')
      flash(
        details
          ? `${t('billing.settings.error.fields', 'Check these fields')} — ${details}`
          : message || t('billing.settings.error.save', 'Saving failed'),
        'error',
      )
    } finally {
      setSaving(false)
    }
  }, [fieldLabel, load, t, values])

  const [uploading, setUploading] = React.useState(false)
  const handleLogoUpload = React.useCallback(
    async (file: File | null) => {
      if (!file || !values) return
      setUploading(true)
      try {
        const form = new FormData()
        form.set('entityId', ATTACHMENT_ENTITY_ID)
        form.set('recordId', loaded?.settings.id ?? 'settings')
        form.set('file', file)
        const call = await apiCall<{ item?: { id: string }; error?: string }>('/api/attachments', {
          method: 'POST',
          body: form,
        })
        if (!call.ok || !call.result?.item?.id) {
          throw new Error(call.result?.error || t('billing.settings.logo.upload_failed', 'Logo upload failed'))
        }
        set('logoAttachmentId', call.result.item.id)
      } catch (err) {
        flash(err instanceof Error ? err.message : t('billing.settings.logo.upload_failed', 'Logo upload failed'), 'error')
      } finally {
        setUploading(false)
      }
    },
    [loaded?.settings.id, t, values],
  )

  const address = values?.sellerAddress ?? EMPTY_ADDRESS
  const setAddress = (key: keyof SellerAddress, value: string) =>
    set('sellerAddress', { ...(values?.sellerAddress ?? EMPTY_ADDRESS), [key]: value })

  const missingLabels: Record<string, string> = {
    legalName: t('billing.settings.seller.legal_name', 'Legal name'),
    sellerAddress: t('billing.settings.seller.address', 'Address'),
    taxId: t('billing.settings.seller.tax_id', 'Tax ID'),
    iban: t('billing.settings.payment.iban', 'IBAN'),
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSave()
    } else if (event.key === 'Escape' && loaded) {
      event.preventDefault()
      setValues(loaded.settings)
    }
  }

  return (
    <Page>
      <PageHeader title={t('billing.settings.title', 'Billing')} />
      <PageBody>
        {error ? (
          <ErrorMessage label={error} />
        ) : !values || !loaded ? (
          <LoadingMessage label={t('billing.settings.loading', 'Loading billing settings…')} />
        ) : (
          <div className="flex flex-col gap-6" onKeyDown={handleKeyDown}>
            {loaded.completeness && !loaded.completeness.ready ? (
              <div className="rounded-lg border border-status-warning-border bg-status-warning-bg p-4 text-sm">
                <div className="font-medium">
                  {t('billing.settings.incomplete.title', 'Invoices cannot be posted yet')}
                </div>
                <div className="text-muted-foreground">
                  {t('billing.settings.incomplete.help', 'Fill in the seller details printed on every invoice:')}{' '}
                  {loaded.completeness.missing.map((field) => missingLabels[field] ?? field).join(', ')}
                </div>
              </div>
            ) : null}

            <section className="rounded-lg border bg-card p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <h2 className="text-base font-semibold sm:col-span-2">{t('billing.settings.seller.title', 'Seller')}</h2>
              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.seller.legal_name', 'Legal name')} *</span>
                <Input value={values.legalName} maxLength={255} onChange={(e) => set('legalName', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.seller.line1', 'Address line 1')} *</span>
                <Input value={address.line1} onChange={(e) => setAddress('line1', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.seller.line2', 'Address line 2')}</span>
                <Input value={address.line2 ?? ''} onChange={(e) => setAddress('line2', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.seller.postal_code', 'Postal code')} *</span>
                <Input value={address.postal_code} onChange={(e) => setAddress('postal_code', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.seller.city', 'City')} *</span>
                <Input value={address.city} onChange={(e) => setAddress('city', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.seller.country', 'Country (ISO code)')} *</span>
                <Input value={address.country} maxLength={3} onChange={(e) => setAddress('country', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.seller.tax_id', 'Tax ID')} *</span>
                <Input value={values.taxId} maxLength={64} onChange={(e) => set('taxId', e.currentTarget.value)} />
              </label>
            </section>

            <section className="rounded-lg border bg-card p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <h2 className="text-base font-semibold sm:col-span-2">{t('billing.settings.payment.title', 'Payment and invoicing')}</h2>
              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.payment.bank_name', 'Bank name')}</span>
                <Input value={values.bankName} maxLength={255} onChange={(e) => set('bankName', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.payment.iban', 'IBAN')} *</span>
                <Input value={values.iban} className="font-mono" onChange={(e) => set('iban', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.payment.bic', 'BIC / SWIFT')}</span>
                <Input value={values.bic} className="font-mono" maxLength={11} onChange={(e) => set('bic', e.currentTarget.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.payment.terms', 'Default payment terms (days)')}</span>
                <Input
                  type="number"
                  min="0"
                  max="365"
                  step="1"
                  value={String(values.defaultPaymentTermsDays)}
                  onChange={(e) => set('defaultPaymentTermsDays', Number.parseInt(e.currentTarget.value, 10) || 0)}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.payment.tax_rate', 'Default VAT rate (%)')}</span>
                <Input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={String(values.defaultTaxRate)}
                  onChange={(e) => set('defaultTaxRate', Number(e.currentTarget.value) || 0)}
                />
                <span className="text-xs text-muted-foreground">
                  {t('billing.settings.payment.tax_rate.help', 'Applied to new billing items only; existing items keep their rate.')}
                </span>
              </label>
              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.document.footer', 'Invoice footer')}</span>
                <Textarea
                  rows={2}
                  maxLength={2000}
                  value={values.invoiceFooter}
                  onChange={(e) => set('invoiceFooter', e.currentTarget.value)}
                />
                <span className="text-xs text-muted-foreground">
                  {t('billing.settings.document.footer.help', 'Registration court, share capital and similar legal notes.')}
                </span>
              </label>
              <div className="flex flex-col gap-2 text-sm sm:col-span-2">
                <span className="text-muted-foreground" id="billing-settings-period-end">
                  {t('billing.settings.document.period_end', 'Service period end on documents and screens')}
                </span>
                <RadioGroup
                  aria-labelledby="billing-settings-period-end"
                  value={values.servicePeriodEndDisplay ?? 'last_day'}
                  onValueChange={(next) => set('servicePeriodEndDisplay', next === 'next_day' ? 'next_day' : 'last_day')}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                >
                  <RadioField
                    value="last_day"
                    label={t('billing.settings.document.period_end.last_day', 'Last day of the period')}
                    description={t(
                      'billing.settings.document.period_end.last_day_help',
                      'A November period reads 01/11 to 30/11.',
                    )}
                  />
                  <RadioField
                    value="next_day"
                    label={t('billing.settings.document.period_end.next_day', 'Day after the period')}
                    description={t(
                      'billing.settings.document.period_end.next_day_help',
                      'A November period reads 01/11 to 01/12. Display only: what is charged does not change.',
                    )}
                  />
                </RadioGroup>
              </div>
              <div className="flex flex-col gap-2 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.document.logo', 'Logo (PNG or JPEG)')}</span>
                {values.logoAttachmentId ? (
                  <div className="flex items-center gap-3">
                    <img
                      src={`/api/attachments/file/${encodeURIComponent(values.logoAttachmentId)}`}
                      alt={t('billing.settings.document.logo', 'Logo (PNG or JPEG)')}
                      className="h-12 max-w-[200px] object-contain rounded border bg-background"
                    />
                    <Button type="button" variant="outline" size="sm" onClick={() => set('logoAttachmentId', null)}>
                      {t('billing.settings.document.logo.remove', 'Remove')}
                    </Button>
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {t('billing.settings.document.logo.fallback', 'No logo — the organization logo is used when set.')}
                  </span>
                )}
                <Input
                  type="file"
                  accept="image/png,image/jpeg"
                  disabled={uploading}
                  onChange={(e) => void handleLogoUpload(e.currentTarget.files?.[0] ?? null)}
                />
              </div>
            </section>

            <TaxCategoriesSection
              categories={values.taxCategories ?? []}
              onChange={(next) => set('taxCategories', next)}
            />

            <ScheduledRunSection
              values={values}
              initialEnabled={loaded.settings.scheduledRunEnabled === true}
              available={loaded.capabilities.scheduledRuns !== false}
              onChange={set}
            />

            <section className="rounded-lg border bg-card p-6 flex flex-col gap-4">
              <div>
                <h2 className="text-base font-semibold">{t('billing.settings.numbering.title', 'Document numbering')}</h2>
                <p className="text-sm text-muted-foreground">
                  {t(
                    'billing.settings.numbering.help',
                    'Use date tokens and exactly one counter token. The counter token decides when numbering restarts. Add :N to zero-pad the counter.',
                  )}
                </p>
                {/* Tokens are rendered literally — never through i18n interpolation. */}
                <ul className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
                  {[
                    ['{YYYY} {YY} {MM} {DD}', t('billing.settings.token.date', 'Issue date parts')],
                    ['{SEQUENCE_NUM}', t('billing.settings.mask.scope.none', 'Counter never resets')],
                    ['{SEQUENCE_NUM_YEAR}', t('billing.settings.mask.scope.year', 'Counter resets every year')],
                    ['{SEQUENCE_NUM_MONTH}', t('billing.settings.mask.scope.month', 'Counter resets every month')],
                    [':N  ({SEQUENCE_NUM_MONTH:4} → 0007)', t('billing.settings.token.pad', 'Zero-pad the counter to N digits')],
                  ].map(([token, label]) => (
                    <li key={token}>
                      <span className="font-mono">{token}</span> — {label}
                    </li>
                  ))}
                </ul>
              </div>
              {DOCUMENT_SERIES.map((series) => (
                <MaskField
                  key={series}
                  series={series}
                  value={values.numberMasks[series]}
                  initial={loaded.settings.numberMasks[series]}
                  onChange={(next) => set('numberMasks', { ...values.numberMasks, [series]: next })}
                />
              ))}
            </section>

            <section className="rounded-lg border bg-card p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <h2 className="text-base font-semibold sm:col-span-2">{t('billing.settings.prepaid.title', 'Prepaid defaults')}</h2>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.prepaid.low_balance', 'Low-balance threshold')}</span>
                <Input
                  type="number"
                  min="0"
                  step="0.01"
                  value={String(values.lowBalanceThresholdDefault)}
                  onChange={(e) => set('lowBalanceThresholdDefault', Number(e.currentTarget.value) || 0)}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.prepaid.near_limit', 'Near credit-limit buffer')}</span>
                <Input
                  type="number"
                  min="0"
                  step="0.01"
                  value={String(values.nearLimitBufferDefault)}
                  onChange={(e) => set('nearLimitBufferDefault', Number(e.currentTarget.value) || 0)}
                />
              </label>
              <div className="flex flex-col gap-2 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.prepaid.tax_point', 'When is VAT charged on prepaid accounts?')}</span>
                <RadioGroup
                  value={values.prepaidTaxPoint ?? 'topup'}
                  onValueChange={(next) => set('prepaidTaxPoint', next === 'consumption' ? 'consumption' : 'topup')}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                >
                  <RadioField
                    value="topup"
                    label={t('billing.settings.prepaid.tax_point.topup', 'At top-up')}
                    description={t(
                      'billing.settings.prepaid.tax_point.topup_help',
                      'The top-up receipt includes VAT. Charges take the item amount from the balance as entered; item VAT rates do not apply.',
                    )}
                  />
                  <RadioField
                    value="consumption"
                    label={t('billing.settings.prepaid.tax_point.consumption', 'At billing')}
                    description={t(
                      'billing.settings.prepaid.tax_point.consumption_help',
                      'Top-ups carry no VAT. Each charge takes its gross amount (at the item VAT rate) from the balance; statements show the VAT. Check with your accountant.',
                    )}
                  />
                </RadioGroup>
                {(values.prepaidTaxPoint ?? 'topup') !== (loaded.settings.prepaidTaxPoint ?? 'topup') ? (
                  <div className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-xs text-status-warning-text">
                    {t(
                      'billing.settings.prepaid.tax_point.change_warning',
                      'Applies to new top-ups and charges only. Balances topped up under the other setting keep their tax treatment; switching from top-up to billing taxes the remaining balance again when it is used.',
                    )}
                  </div>
                ) : null}
              </div>
              {(values.prepaidTaxPoint ?? 'topup') === 'topup' ? (
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">{t('billing.settings.prepaid.topup_tax_rate', 'VAT on top-up receipts (%)')}</span>
                  <Input
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    value={String(values.topupTaxRate)}
                    onChange={(e) => set('topupTaxRate', Number(e.currentTarget.value) || 0)}
                  />
                </label>
              ) : null}
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.settings.prepaid.topup_provider', 'Top-up payment provider')}</span>
                <Input value={values.topupProvider} onChange={(e) => set('topupProvider', e.currentTarget.value)} />
              </label>
              <div className="flex items-center justify-between gap-3 sm:col-span-2">
                <span id="billing-settings-statements" className="text-sm">
                  {t('billing.settings.prepaid.statements', 'Generate consumption statements at period close')}
                </span>
                <Switch
                  aria-labelledby="billing-settings-statements"
                  checked={values.statementEnabled}
                  onCheckedChange={(next) => set('statementEnabled', next)}
                />
              </div>
              <div className="flex items-start justify-between gap-3 sm:col-span-2">
                <span className="flex flex-col gap-1 text-sm">
                  <span id="billing-settings-future-dates">
                    {t('billing.settings.prepaid.future_dates', 'Allow processing dates after today')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'billing.settings.prepaid.future_dates_help',
                      'For demo instances only: payments, closes and funding checks may then be dated in the future.',
                    )}
                  </span>
                </span>
                <Switch
                  aria-labelledby="billing-settings-future-dates"
                  checked={values.allowFutureProcessingDates === true}
                  onCheckedChange={(next) => set('allowFutureProcessingDates', next)}
                />
              </div>
              <div className="flex items-start justify-between gap-3 sm:col-span-2">
                <span className="flex flex-col gap-1 text-sm">
                  <span id="billing-settings-funding-mode">{t('billing.settings.prepaid.funding_mode', 'Reserve funds for the open period')}</span>
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'billing.settings.prepaid.funding_mode_help',
                      'Funded prepaid: each prepaid account holds back what its next close will charge, and shows reserved, available and shortfall. Usage is never rejected. Turning it off releases the open reservations.',
                    )}
                  </span>
                </span>
                <Switch
                  aria-labelledby="billing-settings-funding-mode"
                  checked={values.prepaidFundingMode === 'reserve'}
                  onCheckedChange={(next) => set('prepaidFundingMode', next ? 'reserve' : 'off')}
                />
              </div>
              {values.prepaidFundingMode === 'reserve' ? (
                <>
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('billing.settings.prepaid.renewal_grace_days', 'Renewal grace (days)')}
                    </span>
                    <Input
                      type="number"
                      min="0"
                      max="27"
                      step="1"
                      value={String(values.defaultRenewalGraceDays ?? 0)}
                      onChange={(e) => set('defaultRenewalGraceDays', Number.parseInt(e.currentTarget.value, 10) || 0)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('billing.settings.prepaid.installation_grace_days', 'Installation grace (days)')}
                    </span>
                    <Input
                      type="number"
                      min="0"
                      max="27"
                      step="1"
                      value={String(values.defaultInstallationGraceDays ?? 0)}
                      onChange={(e) => set('defaultInstallationGraceDays', Number.parseInt(e.currentTarget.value, 10) || 0)}
                    />
                  </label>
                  <span className="text-xs text-muted-foreground sm:col-span-2">
                    {t(
                      'billing.settings.prepaid.grace_days_help',
                      'Days of service an unfunded account keeps after a close (renewal) or after its first item starts (installation). The first day counts: 7 days from 24 Dec end on 30 Dec. With 0 it lapses the next day. An account can override both.',
                    )}
                  </span>
                  <div className="flex flex-col gap-2 text-sm sm:col-span-2">
                    <span className="text-muted-foreground" id="billing-settings-unfunded-days">
                      {t('billing.settings.prepaid.unfunded_days_policy', 'Unfunded days on reactivation')}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {t(
                        'billing.settings.prepaid.unfunded_days_policy_help',
                        'A lapsed account is reactivated by a payment that covers a full period and the unfunded days charged below. Its cycle day moves to the payment day.',
                      )}
                    </span>
                    <RadioGroup
                      aria-labelledby="billing-settings-unfunded-days"
                      value={values.unfundedDaysPolicy ?? 'charge'}
                      onValueChange={(next) => set('unfundedDaysPolicy', next === 'waive' ? 'waive' : 'charge')}
                      className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                    >
                      <RadioField
                        value="charge"
                        label={t('billing.settings.prepaid.unfunded_days_policy.charge', 'Charge them')}
                        description={t(
                          'billing.settings.prepaid.unfunded_days_policy.charge_help',
                          'A payment must also cover the days from the first unfunded day to the payment day. The next invoice bills them on their own line.',
                        )}
                      />
                      <RadioField
                        value="waive"
                        label={t('billing.settings.prepaid.unfunded_days_policy.waive', 'Waive the days after the grace')}
                        description={t(
                          'billing.settings.prepaid.unfunded_days_policy.waive_help',
                          'A payment must cover one full period and the grace days, because the service was on. The days after the grace, until the payment, are not charged.',
                        )}
                      />
                    </RadioGroup>
                  </div>
                </>
              ) : null}
              <div className="flex flex-col gap-2 text-sm sm:col-span-2">
                <span className="text-muted-foreground" id="billing-settings-close-document">
                  {t('billing.settings.prepaid.close_document', 'Document at period close')}
                </span>
                <RadioGroup
                  aria-labelledby="billing-settings-close-document"
                  value={values.prepaidCloseDocument ?? 'statement'}
                  onValueChange={(next) => set('prepaidCloseDocument', next === 'invoice' ? 'invoice' : 'statement')}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                >
                  <RadioField
                    value="statement"
                    label={t('billing.settings.prepaid.close_document.statement', 'Statement')}
                    description={t(
                      'billing.settings.prepaid.close_document.statement_help',
                      'Each close takes the charges from the balance and writes a non-fiscal consumption statement.',
                    )}
                  />
                  <RadioField
                    value="invoice"
                    disabled={(values.prepaidTaxPoint ?? 'topup') !== 'consumption'}
                    label={t('billing.settings.prepaid.close_document.invoice', 'Invoice settled from the wallet')}
                    description={t(
                      'billing.settings.prepaid.close_document.invoice_help',
                      'Each close issues one invoice per account, dated at the bill date and paid from the wallet. What the wallet cannot cover stays open and the next payment settles it first. Top-ups then get no receipt.',
                    )}
                  />
                </RadioGroup>
                {(values.prepaidTaxPoint ?? 'topup') !== 'consumption' ? (
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'billing.settings.prepaid.close_document.needs_consumption',
                      'An invoice at close needs VAT charged at billing.',
                    )}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2 text-sm sm:col-span-2">
                <span className="text-muted-foreground">{t('billing.settings.prepaid.gateway', 'Online top-ups')}</span>
                {loaded.capabilities.gatewayTopups ? (
                  <Tag variant="success">{t('billing.settings.prepaid.gateway.available', 'Available')}</Tag>
                ) : (
                  <Tag variant="neutral">
                    {t('billing.settings.prepaid.gateway.unavailable', 'Unavailable — payment gateways module not installed')}
                  </Tag>
                )}
              </div>
            </section>

            <div className="flex items-center justify-end gap-3">
              <span className="text-xs text-muted-foreground">
                <KbdShortcut keys={['Ctrl/⌘', 'Enter']} /> {t('billing.settings.save_hint', 'to save')}
              </span>
              <Button type="button" variant="outline" onClick={() => setValues(loaded.settings)} disabled={saving}>
                {t('billing.common.cancel', 'Cancel')}
              </Button>
              <Button type="button" onClick={() => void handleSave()} disabled={saving}>
                {saving ? t('billing.settings.saving', 'Saving…') : t('billing.common.save', 'Save')}
              </Button>
            </div>
          </div>
        )}
      </PageBody>
    </Page>
  )
}
