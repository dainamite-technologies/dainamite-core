"use client"
import * as React from 'react'
import Link from 'next/link'
import { Building2, User } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { CustomerKind } from '../data/validators'
import { customerDetailHref } from '../lib/customerLookup'

/**
 * Customer reference for billing views (Spec E): kind icon + resolved
 * display name. Never the raw id (owner rule, PR #153): while the lookup is
 * running (`pending`) it shows a placeholder, and when the customer cannot be
 * read (deleted, no access, customers module missing) "Unknown customer".
 * `linkToCustomer` turns a resolved name into a link to the customer record
 * in the customers module.
 */
export function CustomerLabel({
  customerId,
  customerKind,
  name,
  pending = false,
  linkToCustomer = false,
}: {
  customerId: string
  customerKind: CustomerKind
  name?: string | null
  /** The names lookup has not answered yet. */
  pending?: boolean
  linkToCustomer?: boolean
}) {
  const t = useT()
  const kindLabel =
    customerKind === 'person'
      ? t('billing.accounts.kind.person', 'Person')
      : t('billing.accounts.kind.company', 'Company')
  const Icon = customerKind === 'person' ? User : Building2
  const resolved = name?.trim() || null
  const text = resolved ? (
    <span>{resolved}</span>
  ) : pending ? (
    <span className="text-muted-foreground" aria-busy="true">…</span>
  ) : (
    <span className="text-muted-foreground">{t('billing.accounts.customer.unknown', 'Unknown customer')}</span>
  )
  return (
    <span className="inline-flex items-center gap-1.5" title={kindLabel}>
      <Icon size={14} aria-label={kindLabel} className="shrink-0 text-muted-foreground" />
      {linkToCustomer && resolved ? (
        <Link
          href={customerDetailHref(customerKind, customerId)}
          className="underline-offset-2 hover:underline"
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
