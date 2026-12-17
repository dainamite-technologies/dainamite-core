/**
 * `deleteAttachment` (perf spec 2026-12-08): the loser of a concurrent PDF
 * freeze drops its own copy. It must never throw and never flush the
 * caller's EntityManager.
 */

const resolveForPartition = jest.fn()
jest.mock('@open-mercato/core/modules/attachments/lib/drivers', () => ({
  StorageDriverFactory: jest.fn().mockImplementation(() => ({ resolveForPartition })),
}))
jest.mock('@open-mercato/core/modules/attachments/lib/createFromBuffer', () => ({
  createAttachmentFromBuffer: jest.fn(),
}))

import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { deleteAttachment } from '../../../lib/pdf/attachmentStore'

const scope = { tenantId: 't-1', organizationId: 'o-1' }

function makeEm(found: Record<string, unknown> | null) {
  return {
    findOne: jest.fn(async () => found),
    nativeDelete: jest.fn(async () => 1),
    flush: jest.fn(async () => undefined),
  }
}

describe('deleteAttachment', () => {
  let warn: jest.SpyInstance
  const driver = { delete: jest.fn(async () => undefined) }

  beforeEach(() => {
    jest.clearAllMocks()
    resolveForPartition.mockResolvedValue(driver)
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => warn.mockRestore())

  it('looks the attachment up in the caller scope, deletes the row natively and removes the stored bytes', async () => {
    const em = makeEm({ id: 'att-1', partitionCode: 'billing', storagePath: 'a/b.pdf' })
    await deleteAttachment(em as never, scope, 'att-1')
    expect(em.findOne).toHaveBeenCalledWith(Attachment, { id: 'att-1', tenantId: 't-1', organizationId: 'o-1' })
    expect(em.nativeDelete).toHaveBeenCalledWith(Attachment, { id: 'att-1' })
    expect(resolveForPartition).toHaveBeenCalledWith('billing', scope)
    expect(driver.delete).toHaveBeenCalledWith('billing', 'a/b.pdf')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('does nothing for an attachment of another scope or already gone', async () => {
    const em = makeEm(null)
    await deleteAttachment(em as never, scope, 'att-1')
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(resolveForPartition).not.toHaveBeenCalled()
  })

  it('deletes only the row when nothing was stored', async () => {
    const em = makeEm({ id: 'att-1', partitionCode: 'billing', storagePath: null })
    await deleteAttachment(em as never, scope, 'att-1')
    expect(em.nativeDelete).toHaveBeenCalledTimes(1)
    expect(resolveForPartition).not.toHaveBeenCalled()
  })

  it('never throws: a storage failure is logged', async () => {
    const em = makeEm({ id: 'att-1', partitionCode: 'billing', storagePath: 'a/b.pdf' })
    driver.delete.mockRejectedValueOnce(new Error('disk gone'))
    await expect(deleteAttachment(em as never, scope, 'att-1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith('[billing.pdf] attachment could not be removed', 'att-1', expect.any(Error))
  })

  it('never throws: a database failure is logged and leaves the file alone', async () => {
    const em = makeEm({ id: 'att-1', partitionCode: 'billing', storagePath: 'a/b.pdf' })
    em.nativeDelete.mockRejectedValueOnce(new Error('db gone'))
    await expect(deleteAttachment(em as never, scope, 'att-1')).resolves.toBeUndefined()
    expect(driver.delete).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })
})
