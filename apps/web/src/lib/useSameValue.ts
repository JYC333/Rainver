import { useMemo } from 'react'

/**
 * The value given, as the object it was for as long as it says the same:
 * plain data as the API returns it, which its owner reads or builds again.
 * What it says is the memo's key, so a render React throws away leaves
 * nothing behind that a later one could mistake for a change or miss one by.
 */
export function useSameValue<Value>(value: Value): Value {
  const said = useMemo(() => JSON.stringify(value), [value])
  return useMemo(() => value, [said]) // eslint-disable-line react-hooks/exhaustive-deps
}
