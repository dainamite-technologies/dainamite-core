"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { DetailCard, DetailField } from '../DetailFields'
import { CustomerLabel } from '../CustomerLabel'
import { fetchCustomerNames } from '../customerNames'
import { SUPPORTED_INVOICE_LANGUAGES } from '../../lib/invoiceLanguages'
import { formatBillingMoney } from '../../lib/displayMoney'
import { countText } from '../../lib/plurals'
import type { AccountGraceDays, GraceDaysSource } from '../../lib/accountSummary'
import { formatDate, type AccountRow } from './accountRow'
import { useBillCycleSummary } from './useBillCycleSummary'
import { accountCycleSpec, rowCycle } from '../../lib/accountCycle'
import { useServicePeriodEnd } from '../useBillingDisplaySettings'

/**
 * Read-only account fields (workspace Overview tab). `grace` comes from the
 * account summary: the grace days in force, null outside funded prepaid.
 */
export function AccountView({ row, grace = null }: { row: AccountRow; grace?: AccountGraceDays | null }) {
  const t = useT()
  const locale = useLocale()
  const periodEnd = useServicePeriodEnd()
  const summarizeCycle = useBillCycleSummary()
  const customerKind = row.customer_kind ?? 'company'
  // undefined = lookup still running; null = the customer cannot be read.
  const [customerName, setCustomerName] = React.useState<string | null | undefined>(undefined)
  React.useEffect(() => {
    let cancelled = false
    setCustomerName(undefined)
    void fetchCustomerNames([{ customerId: row.customer_id, customerKind }]).then((names) => {
      if (!cancelled) setCustomerName(names[row.customer_id]?.name ?? null)
    })
    return () => {
      cancelled = true
    }
  }, [row.customer_id, customerKind])
  const languageLabel =
    SUPPORTED_INVOICE_LANGUAGES.find((language) => language.code === row.invoice_language)?.label ??
    row.invoice_language
  const graceText = (days: number, source: GraceDaysSource) => {
    const text = countText(t, 'billing.items.phases.duration.day', { one: '{count} day', other: '{count} days' }, days, locale)
    return source === 'organization'
      ? t('billing.accounts.grace.organization_default', '{days} (organization default)', { days: text })
      : text
  }
  const addr = row.invoice_address
  const addressText = addr
    ? [
        addr.line1,
        addr.line2,
        [addr.postal_code, addr.city].filter(Boolean).join(' '),
        addr.country,
      ]
        .map((part) => (part ?? '').trim())
        .filter(Boolean)
        .join(', ')
    : ''
  return (
    <DetailCard>
      <DetailField label={t('billing.accounts.columns.customer', 'Customer')}>
        <CustomerLabel
          customerId={row.customer_id}
          customerKind={customerKind}
          name={customerName}
          pending={customerName === undefined}
          linkToCustomer
        />
      </DetailField>
      <DetailField label={t('billing.accounts.columns.currency', 'Currency')}>
        {row.currency_code}
      </DetailField>
      <DetailField label={t('billing.accounts.columns.mode', 'Mode')}>
        {row.billing_mode === 'prepaid' ? (
          <Tag variant="brand">{t('billing.mode.prepaid', 'Prepaid')}</Tag>
        ) : (
          <Tag variant="neutral">{t('billing.mode.postpaid', 'Postpaid')}</Tag>
        )}
      </DetailField>
      <DetailField label={t('billing.accounts.columns.credit_limit', 'Credit limit')}>
        <span className="font-mono tabular-nums">{formatBillingMoney(row.credit_limit, row.currency_code, locale)}</span>
      </DetailField>
      <DetailField label={t('billing.accounts.form.payment_terms', 'Payment terms (days)')}>
        {row.payment_terms_days != null
          ? String(row.payment_terms_days)
          : t('billing.accounts.form.payment_terms.default', 'Organization default')}
      </DetailField>
      {grace ? (
        <>
          <DetailField label={t('billing.accounts.grace.installation', 'Installation grace')}>
            {graceText(grace.installation_days, grace.installation_source)}
          </DetailField>
          <DetailField label={t('billing.accounts.grace.renewal', 'Renewal grace')}>
            {graceText(grace.renewal_days, grace.renewal_source)}
          </DetailField>
        </>
      ) : null}
      <DetailField label={t('billing.accounts.form.auto_send', 'Email invoices automatically')}>
        {row.auto_send_invoice ? t('billing.common.yes', 'Yes') : t('billing.common.no', 'No')}
      </DetailField>
      <DetailField label={t('billing.accounts.columns.cycle', 'Cycle')}>
        {summarizeCycle(accountCycleSpec(rowCycle(row)))}
      </DetailField>
      <DetailField label={t('billing.accounts.columns.next_bill', 'Next bill')}>
        {formatDate(row.next_bill_date, locale)}
      </DetailField>
      <DetailField label={t('billing.accounts.columns.last_bill', 'Last bill')}>
        {periodEnd(row.last_bill_date)}
      </DetailField>
      <DetailField label={t('billing.accounts.form.invoice_email', 'Invoice email')}>
        {row.invoice_email}
      </DetailField>
      <DetailField label={t('billing.accounts.form.invoice_language', 'Invoice language')}>
        {languageLabel}
      </DetailField>
      <DetailField label={t('billing.accounts.form.tax_id', 'Tax ID')}>
        {row.tax_id || '—'}
      </DetailField>
      <DetailField
        label={t('billing.accounts.form.address.title', 'Invoice address')}
        fullWidth
      >
        {addressText || '—'}
      </DetailField>
    </DetailCard>
  )
}
