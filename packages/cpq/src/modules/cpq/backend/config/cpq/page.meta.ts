import React from 'react'
import { SlidersHorizontal } from 'lucide-react'

const cpqSettingsIcon = React.createElement(SlidersHorizontal, { size: 16 })

// Spec 2026-12-10 CPQ dated fulfillment operations (CD1): per-organization
// CPQ settings, listed in the Settings sidebar next to the other module
// configs. No `navHidden`: the nav builder drops navHidden routes from the
// Settings sidebar too.
export const metadata = {
  requireAuth: true,
  requireFeatures: ['cpq.settings.view'],
  pageTitle: 'CPQ',
  pageTitleKey: 'cpq.settings.title',
  pageGroup: 'Module Configs',
  pageGroupKey: 'settings.sections.moduleConfigs',
  pageOrder: 21,
  icon: cpqSettingsIcon,
  pageContext: 'settings' as const,
  breadcrumb: [{ label: 'CPQ', labelKey: 'cpq.settings.title' }],
} as const
