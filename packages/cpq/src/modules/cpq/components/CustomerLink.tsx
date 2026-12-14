"use client"
import * as React from 'react'
import Link from 'next/link'
import { Building2, User } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { customerDetailHref } from '../lib/customerLinks'

/**
 * A CPQ record's customer: kind icon and display name, linked to the
 * customer's page. Never the raw id: without a name it shows "Unknown
 * customer". The link is left out when the kind is unknown (no page to open).
 * Clicks do not bubble, so it is safe inside a clickable table row.
 */
export function CustomerLink({
  customerId,
  customerKind,
  name,
  className,
}: {
  customerId: string | null | undefined
  customerKind?: string | null
  name?: string | null
  className?: string
}) {
  const t = useT()
  const resolved = name?.trim() || null
  const href = resolved ? customerDetailHref(customerKind, customerId) : null
  const kindLabel =
    customerKind === 'person'
      ? t('cpq.customer.kind.person', 'Person')
      : customerKind === 'company'
        ? t('cpq.customer.kind.company', 'Company')
        : null
  const Icon = customerKind === 'person' ? User : customerKind === 'company' ? Building2 : null
  const text = resolved ? (
    <span>{resolved}</span>
  ) : (
    <span className="text-muted-foreground">{t('cpq.common.unknownCustomer', 'Unknown customer')}</span>
  )
  return (
    <span className={`inline-flex items-center gap-1.5 ${className ?? ''}`} title={kindLabel ?? undefined}>
      {Icon ? <Icon size={14} aria-label={kindLabel ?? undefined} className="shrink-0 text-muted-foreground" /> : null}
      {href ? (
        <Link
          href={href}
          className="text-primary underline-offset-2 hover:underline"
          onClick={(event) => event.stopPropagation()}
        >
          {text}
        </Link>
      ) : (
        text
      )}
    </span>
  )
}
