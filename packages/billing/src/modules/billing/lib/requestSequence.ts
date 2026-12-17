/**
 * Last-issued-wins guard for a list loader (Walix iteration 2, B2).
 *
 * A billing list loads with `useEffect(() => void loadRows(), [loadRows])`.
 * When a saved Perspective applies its filters right after the first render,
 * two requests go out: one without the filter, one with it. Nothing ordered
 * their answers, so when the unfiltered one arrived last it replaced the
 * filtered rows while the filter chip stayed on.
 *
 * `begin()` starts a request: it aborts the one before and returns a token
 * whose `isCurrent()` is true only until the next `begin()` (or `cancel()` on
 * unmount). A loader applies its answer, its error and its `loading = false`
 * only while its token is current. Pure, no React.
 */
export type RequestToken = {
  /** Aborted when a newer request starts or the owner unmounts. */
  signal: AbortSignal | undefined
  /** True until a newer request starts or the sequence is cancelled. */
  isCurrent: () => boolean
}

export type RequestSequence = {
  begin: () => RequestToken
  cancel: () => void
}

export function createRequestSequence(): RequestSequence {
  let current = 0
  let controller: AbortController | null = null
  const abortPrevious = () => {
    controller?.abort()
    controller = null
  }
  return {
    begin() {
      abortPrevious()
      current += 1
      const id = current
      controller = typeof AbortController === 'function' ? new AbortController() : null
      return { signal: controller?.signal, isCurrent: () => id === current }
    },
    cancel() {
      abortPrevious()
      current += 1
    },
  }
}
