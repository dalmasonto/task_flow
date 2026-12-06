import { useCallback, useInsertionEffect, useRef } from "react"

/// A function whose identity never changes but which always runs the newest
/// `fn`. For handlers passed to a memoised child (#1093): the parent can keep
/// writing plain functions over its latest state, and the child's `React.memo`
/// still sees the same prop every render.
///
/// Call it from event handlers only, never during render: during render the
/// ref may still hold the previous render's `fn`.
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn)
  useInsertionEffect(() => {
    latest.current = fn
  })
  return useCallback((...args: A) => latest.current(...args), [])
}
