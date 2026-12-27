import { useCallback, useState } from 'react'

/**
 * What belongs to one identity (a person's access to a Space, say) and ends with it: another identity has its own
 * from the very render that brings it, so nothing drawn for it was ever the earlier one's. The second value begins
 * a new one for the same identity.
 */
export function useLifetime<Value>(identity: string, begin: () => Value): [Value, () => void] {
  const [held, setHeld] = useState(() => ({ identity, value: begin() }))
  let current = held
  if (held.identity !== identity) {
    current = { identity, value: begin() }
    setHeld(current)
  }
  const renew = useCallback(() => setHeld({ identity, value: begin() }), [identity]) // eslint-disable-line react-hooks/exhaustive-deps -- `begin` belongs to the identity
  return [current.value, renew]
}
