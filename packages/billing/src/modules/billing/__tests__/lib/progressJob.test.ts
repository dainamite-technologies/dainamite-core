import { resolveProgressService } from '../../lib/progressJob'

describe('resolveProgressService', () => {
  it('returns the progress service registered in DI', () => {
    const service = { createJob: jest.fn() }
    const container = { resolve: jest.fn(() => service) }
    expect(resolveProgressService(container)).toBe(service)
    expect(container.resolve).toHaveBeenCalledWith('progressService')
  })

  it('returns null when the progress module is not registered (resolve throws)', () => {
    const container = {
      resolve: jest.fn(() => {
        throw new Error('Could not resolve progressService')
      }),
    }
    expect(resolveProgressService(container)).toBeNull()
  })

  it('returns null when the registration resolves to nothing', () => {
    expect(resolveProgressService({ resolve: () => undefined })).toBeNull()
  })
})
