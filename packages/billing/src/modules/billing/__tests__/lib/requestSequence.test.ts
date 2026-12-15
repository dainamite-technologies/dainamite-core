/**
 * Walix iteration 2, B2: a saved Perspective on the accounts list applies its
 * "Needs attention" filter after the first load; both requests went out and
 * the unfiltered answer, arriving last, replaced the filtered rows. The last
 * request issued must win, whatever order the answers arrive in.
 */
import { createRequestSequence } from '../../lib/requestSequence'

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** The list loader's shape: apply the answer only while the request is current. */
async function load(
  sequence: ReturnType<typeof createRequestSequence>,
  answer: Promise<string>,
  state: { rows: string | null; loading: boolean },
) {
  const request = sequence.begin()
  state.loading = true
  try {
    const rows = await answer
    if (!request.isCurrent()) return
    state.rows = rows
  } finally {
    if (request.isCurrent()) state.loading = false
  }
}

describe('createRequestSequence', () => {
  it('keeps the filtered rows when the earlier, unfiltered answer arrives last', async () => {
    const sequence = createRequestSequence()
    const state = { rows: null as string | null, loading: false }
    const unfiltered = deferred<string>()
    const filtered = deferred<string>()
    const first = load(sequence, unfiltered.promise, state)
    const second = load(sequence, filtered.promise, state)
    filtered.resolve('needsAttention=true')
    await second
    expect(state).toEqual({ rows: 'needsAttention=true', loading: false })
    unfiltered.resolve('all accounts')
    await first
    expect(state).toEqual({ rows: 'needsAttention=true', loading: false })
  })

  it('keeps loading on while the newer request is still in flight', async () => {
    const sequence = createRequestSequence()
    const state = { rows: null as string | null, loading: false }
    const unfiltered = deferred<string>()
    const filtered = deferred<string>()
    const first = load(sequence, unfiltered.promise, state)
    const second = load(sequence, filtered.promise, state)
    unfiltered.resolve('all accounts')
    await first
    expect(state).toEqual({ rows: null, loading: true })
    filtered.resolve('needsAttention=true')
    await second
    expect(state).toEqual({ rows: 'needsAttention=true', loading: false })
  })

  it('aborts the superseded request and makes only the newest token current', () => {
    const sequence = createRequestSequence()
    const first = sequence.begin()
    const second = sequence.begin()
    expect(first.signal?.aborted).toBe(true)
    expect(first.isCurrent()).toBe(false)
    expect(second.signal?.aborted).toBe(false)
    expect(second.isCurrent()).toBe(true)
  })

  it('cancel (unmount) aborts the request in flight and leaves no current token', () => {
    const sequence = createRequestSequence()
    const request = sequence.begin()
    sequence.cancel()
    expect(request.signal?.aborted).toBe(true)
    expect(request.isCurrent()).toBe(false)
    expect(sequence.begin().isCurrent()).toBe(true)
  })
})
