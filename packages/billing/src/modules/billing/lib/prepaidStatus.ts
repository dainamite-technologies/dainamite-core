/**
 * The prepaid panel's two status reads, each on its own (Walix item 12).
 *
 * The balance (`billing.balance.view`) and the credit status
 * (`billing.credit.view`) are separate permissions. Read together with
 * `Promise.all`, a role allowed to see the balance but not the credit got a
 * 403 on the credit read, the whole load failed, and the wallet card showed
 * "- COP" while the account header showed the balance. Each value is now
 * null only when its own read fails. Pure (the readers are passed in).
 */
export async function loadPrepaidStatus<TBalance, TCredit>(
  loadBalance: () => Promise<TBalance>,
  loadCredit: () => Promise<TCredit>,
): Promise<{ balance: TBalance | null; credit: TCredit | null }> {
  const [balance, credit] = await Promise.allSettled([loadBalance(), loadCredit()])
  return {
    balance: balance.status === 'fulfilled' ? balance.value : null,
    credit: credit.status === 'fulfilled' ? credit.value : null,
  }
}
