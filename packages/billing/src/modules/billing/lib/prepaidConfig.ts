import type { EntityManager } from '@mikro-orm/postgresql'
import type { BillingSettings } from '../data/entities'
import { getBillingSettings, receiptTaxRate, type SettingsScope } from './billingSettings'

/**
 * Typed readers for the prepaid billing settings (SPEC-002), stored per
 * organization in `billing_settings` (Spec 0, E-D2 — previously tenant-wide
 * core `configs` rows). Every reader takes the organization scope; the
 * defaults are identical to the old config seed, so behaviour is unchanged.
 */

function asNumberString(value: unknown, fallback: string): string {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return String(Number(value))
  }
  return fallback
}

/** Low-balance threshold default of already loaded settings — numeric string (default '0'). */
export function lowBalanceThresholdDefaultOf(settings: Pick<BillingSettings, 'lowBalanceThresholdDefault'>): string {
  return asNumberString(settings.lowBalanceThresholdDefault, '0')
}

/** Low-balance threshold default — numeric string (default '0'). */
export async function getLowBalanceThresholdDefault(em: EntityManager, scope: SettingsScope): Promise<string> {
  return lowBalanceThresholdDefaultOf(await getBillingSettings(em, scope))
}

/** Near-credit-limit buffer default — numeric string (default '0'). */
export async function getNearLimitBufferDefault(em: EntityManager, scope: SettingsScope): Promise<string> {
  return asNumberString((await getBillingSettings(em, scope)).nearLimitBufferDefault, '0')
}

/** Gateway provider key for top-ups (default 'stripe'). */
export async function getTopupProvider(em: EntityManager, scope: SettingsScope): Promise<string> {
  const value = (await getBillingSettings(em, scope)).topupProvider
  return typeof value === 'string' && value.trim() ? value.trim() : 'stripe'
}

/** Consumption statements master switch (default true). */
export async function getStatementEnabled(em: EntityManager, scope: SettingsScope): Promise<boolean> {
  return (await getBillingSettings(em, scope)).statementEnabled !== false
}

/** VAT percent on top-up receipts (default 0; always 0 when tax is charged at consumption). */
export async function getTopupTaxRate(em: EntityManager, scope: SettingsScope): Promise<number> {
  return receiptTaxRate(await getBillingSettings(em, scope))
}

/** Where prepaid VAT is charged (Spec F, F-D3). Default `topup`. */
export async function getPrepaidTaxPoint(em: EntityManager, scope: SettingsScope): Promise<'topup' | 'consumption'> {
  return (await getBillingSettings(em, scope)).prepaidTaxPoint === 'consumption' ? 'consumption' : 'topup'
}

/** Spec 2026-12-10 (BD1): `reserve` = funded prepaid with a wallet reservation; anything else is `off`. */
export async function getPrepaidFundingMode(em: EntityManager, scope: SettingsScope): Promise<'off' | 'reserve'> {
  return (await getBillingSettings(em, scope)).prepaidFundingMode === 'reserve' ? 'reserve' : 'off'
}

/**
 * Spec 2026-12-10 (BD7, UC-B1): the document a prepaid close writes, as it
 * takes effect. `invoice` only together with VAT at consumption (the save
 * refuses anything else); any other combination reads as `statement`, so a
 * close never writes a fiscal invoice over VAT-inclusive top-up money.
 */
export function closeDocumentOf(
  settings: Pick<BillingSettings, 'prepaidCloseDocument' | 'prepaidTaxPoint'>,
): 'statement' | 'invoice' {
  return settings.prepaidCloseDocument === 'invoice' && settings.prepaidTaxPoint === 'consumption' ? 'invoice' : 'statement'
}

export async function getPrepaidCloseDocument(em: EntityManager, scope: SettingsScope): Promise<'statement' | 'invoice'> {
  return closeDocumentOf(await getBillingSettings(em, scope))
}
