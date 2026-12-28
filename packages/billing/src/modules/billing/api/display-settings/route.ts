import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { getBillingSettings } from '../../lib/billingSettings'

/**
 * `GET /api/billing/display-settings` (Walix iteration 5): the two settings a
 * screen needs to show and offer the right dates. Any signed-in user of the
 * organization reads them: `GET /api/billing/settings` carries seller and bank
 * data and needs `billing.settings.view`, which operators do not have.
 */

export const metadata = {
  GET: { requireAuth: true },
}

export async function GET(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const organizationId = resolveActiveOrganizationId(auth)
    if (!organizationId) return organizationScopeRequiredResponse()
    const em = (container.resolve('em') as EntityManager).fork()
    const settings = await getBillingSettings(em, { tenantId: auth.tenantId, organizationId })
    return NextResponse.json({
      servicePeriodEndDisplay: settings.servicePeriodEndDisplay === 'next_day' ? 'next_day' : 'last_day',
      allowFutureProcessingDates: settings.allowFutureProcessingDates === true,
    })
  } catch (err) {
    console.error('[billing/display-settings.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi = {
  methods: {
    GET: {
      tags: ['Billing'],
      summary: 'Get the settings that decide which dates the screens show and offer',
      description:
        '`servicePeriodEndDisplay`: `last_day` shows the last service day of a period, `next_day` the day after it ' +
        '(Dec 16 - Jan 16). `allowFutureProcessingDates`: payments and funding checks may be dated after today. ' +
        'Readable by any signed-in user of the organization.',
      responses: [{ status: 200, description: '`{ servicePeriodEndDisplay, allowFutureProcessingDates }`' }],
    },
  },
}
