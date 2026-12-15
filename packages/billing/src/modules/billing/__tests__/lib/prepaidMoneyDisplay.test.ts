/**
 * Walix items 12 and 13: balances and transaction amounts read as money in the
 * account currency ("COP 79,900.00"), never as raw decimals ("79900.0000").
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { formatBillingMoney } from '../../lib/displayMoney'

const MODULE = path.resolve(__dirname, '../..')
const read = (relative: string) => fs.readFileSync(path.join(MODULE, relative), 'utf8')

describe('formatBillingMoney for the prepaid wallet', () => {
  it('formats a stored decimal in the account currency and the app locale', () => {
    // The digits after the separator follow the ICU data for the currency
    // (COP shows none in current ICU), so compare with Intl itself.
    const cop = new Intl.NumberFormat('en', { style: 'currency', currency: 'COP' })
    expect(formatBillingMoney('79900.0000', 'COP', 'en')).toBe(cop.format(79900))
    expect(formatBillingMoney('79900.0000', 'COP', 'en')).toMatch(/^COP\s79,900(\.00)?$/)
    expect(formatBillingMoney('-12000.5000', 'COP', 'en')).toBe(cop.format(-12000.5))
    expect(formatBillingMoney('79900.0000', 'EUR', 'de')).toBe(new Intl.NumberFormat('de', { style: 'currency', currency: 'EUR' }).format(79900))
  })

  it('shows a dash when the value is not loaded', () => {
    expect(formatBillingMoney(null, 'COP', 'en')).toBe('-')
    expect(formatBillingMoney(undefined, 'COP', 'en')).toBe('-')
  })
})

describe('prepaid screens render money through formatBillingMoney (source scan)', () => {
  const screens: Array<[string, RegExp[]]> = [
    ['components/PrepaidPanel.tsx', [/\{row\.original\.amount\}/, /\{row\.original\.balance_after\}/, /\{balance\?\.balance \?\?/, /\{credit\.creditUsed\}/]],
    ['backend/billing/transactions/page.tsx', [/\{row\.original\.amount\}/, /\{row\.original\.balance_after\}/]],
    ['backend/billing/transactions/[id]/page.tsx', [/\{row\.amount\}/, /\{row\.balance_after\}/, /`\$\{row\.amount\} \$\{row\.currency_code\}`/]],
    ['backend/billing/topups/page.tsx', [/\{row\.original\.amount\}/]],
    ['backend/billing/statements/[id]/page.tsx', [/\{row\.opening_balance\}/, /\{row\.closing_balance\}/, /\{row\.original\.amount\}/, /\{row\.original\.gross\}/]],
  ]

  it.each(screens)('%s shows no raw amount', (file, raws) => {
    const source = read(file)
    expect(source).toContain('formatBillingMoney')
    for (const raw of raws) expect(source).not.toMatch(raw)
  })

  it('the prepaid panel loads the balance and the credit status independently', () => {
    const source = read('components/PrepaidPanel.tsx')
    expect(source).toContain('loadPrepaidStatus(')
    expect(source).not.toMatch(/Promise\.all\(\[\s*readApiResultOrThrow<BalanceSnapshot>/)
  })

  it('only the latest status request writes balance and credit (the pending-access load could clear credit last)', () => {
    const source = read('components/PrepaidPanel.tsx')
    const body = source.slice(source.indexOf('const loadStatus = React.useCallback('))
    const guard = body.indexOf('if (!request.isCurrent()) return')
    expect(body).toMatch(/const request = statusRequests\.begin\(\)/)
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(body.indexOf('setCredit(status.credit)'))
  })
})
