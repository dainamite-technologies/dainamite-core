"use client"
import * as React from 'react'
import { createRequestSequence, type RequestSequence } from '../lib/requestSequence'

/**
 * One `RequestSequence` per mounted list: the loader calls `begin()` for each
 * request and ignores any answer whose token is no longer current (see
 * `lib/requestSequence.ts`). Unmount cancels the request in flight.
 */
export function useLatestRequest(): RequestSequence {
  const [sequence] = React.useState(createRequestSequence)
  React.useEffect(() => () => sequence.cancel(), [sequence])
  return sequence
}
