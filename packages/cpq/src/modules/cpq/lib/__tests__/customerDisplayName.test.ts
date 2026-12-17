const findOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))
jest.mock('@open-mercato/core/modules/customers/data/entities', () => ({ CustomerEntity: class CustomerEntity {} }))

import { resolveCustomerDisplayName } from '../customerDisplayName'

const em = {} as never
const scope = { organizationId: 'org', tenantId: 'tenant' }

beforeEach(() => findOneWithDecryption.mockReset())

describe('resolveCustomerDisplayName', () => {
  it('reads the shared customer entity, so a person resolves like a company', async () => {
    findOneWithDecryption.mockResolvedValue({ kind: 'person', displayName: '  Ana Gómez ' })
    await expect(resolveCustomerDisplayName(em, 'person-1', scope)).resolves.toBe('Ana Gómez')
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { id: 'person-1', organizationId: 'org', tenantId: 'tenant' },
      undefined,
      scope,
    )
  })

  it('returns null without a read for an empty id', async () => {
    await expect(resolveCustomerDisplayName(em, null, scope)).resolves.toBeNull()
    await expect(resolveCustomerDisplayName(em, '', scope)).resolves.toBeNull()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns null when the customer is missing, unnamed or the read fails', async () => {
    findOneWithDecryption.mockResolvedValueOnce(null)
    await expect(resolveCustomerDisplayName(em, 'c1', scope)).resolves.toBeNull()
    findOneWithDecryption.mockResolvedValueOnce({ displayName: '   ' })
    await expect(resolveCustomerDisplayName(em, 'c1', scope)).resolves.toBeNull()
    findOneWithDecryption.mockRejectedValueOnce(new Error('db down'))
    await expect(resolveCustomerDisplayName(em, 'c1', scope)).resolves.toBeNull()
  })
})
