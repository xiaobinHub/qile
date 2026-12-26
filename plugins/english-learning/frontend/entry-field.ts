import { useCallback, useRef, useState } from "react"
import { invoke, message, type Context } from "./shared"

// A save only blocks the same field on the same entry. Keep the confirmed
// value in the list so filters change only after the server accepts the save.
export function useEntryField<T, Field extends keyof T & string>(
  context: Context,
  route: "wordbook-mastery" | "sentence-mark",
  patchEntry: (id: string, update: (entry: T) => T) => void,
) {
  const requests = useRef(new Map<string, T[Field]>())
  const [pending, setPending] = useState<ReadonlyMap<string, T[Field]>>(() => new Map())

  const save = useCallback(
    async (id: string, field: Field, value: T[Field]) => {
      const key = `${id}:${field}`
      const active = requests.current
      if (active.has(key) || context.signal.aborted) return
      active.set(key, value)
      setPending(new Map(active))
      try {
        await invoke(context, route, { id, [field]: value })
        if (!context.signal.aborted) patchEntry(id, (entry) => ({ ...entry, [field]: value }))
      } catch (error) {
        if (!context.signal.aborted) context.notify(message(error))
      } finally {
        active.delete(key)
        if (!context.signal.aborted) setPending(new Map(active))
      }
    },
    [context, route, patchEntry],
  )

  return { pendingValue: (id: string, field: Field) => pending.get(`${id}:${field}`), save }
}
