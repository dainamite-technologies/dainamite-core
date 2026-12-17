"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { subscriptionItemStops } from '../lib/subscriptionItemStops'
import { subscriptionStatusMap } from './statusMaps'

/**
 * "1 of 3 items in grace period" next to a subscription status: one tag per
 * stop status that some items have and the subscription does not. Nothing when
 * all items follow the subscription.
 */
export function SubscriptionItemStopTags({
  subscriptionStatus,
  items,
}: {
  subscriptionStatus: string
  items: Parameters<typeof subscriptionItemStops>[1]
}) {
  const t = useT()
  const stops = subscriptionItemStops(subscriptionStatus, items)
  return (
    <>
      {stops.map(({ status, count, total }) => {
        const params = { count, total }
        return (
          <Tag key={status} variant={subscriptionStatusMap[status]}>
            {status === 'grace'
              ? t('cpq.inventory.itemStops.grace', '{count} of {total} items in grace period', params)
              : status === 'suspended'
                ? t('cpq.inventory.itemStops.suspended', '{count} of {total} items suspended', params)
                : t('cpq.inventory.itemStops.paused', '{count} of {total} items paused', params)}
          </Tag>
        )
      })}
    </>
  )
}
