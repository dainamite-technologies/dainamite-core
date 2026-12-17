/**
 * UMES component handles of billing screens that an app may hide, wrap or
 * replace from its `widgets/components.ts`. Public contract: renaming or
 * removing a handle, or changing its props incompatibly, is breaking.
 *
 * ```ts
 * import { BILLING_PREPAID_BALANCE_CARD_HANDLE } from '@dainamite/billing/modules/billing/lib/componentHandles'
 * export const componentOverrides: ComponentOverride[] = [
 *   // Hide the "Prepaid balance" card; the "Reservation" card stays.
 *   { target: { componentId: BILLING_PREPAID_BALANCE_CARD_HANDLE }, priority: 100, replacement: () => null },
 * ]
 * ```
 */

/** The "Prepaid balance" card on a prepaid account's Balance tab (props: `PrepaidBalanceCardProps`). */
export const BILLING_PREPAID_BALANCE_CARD_HANDLE = 'section:billing.account.prepaid-balance'
