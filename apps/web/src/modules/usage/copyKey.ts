/** A CLI copy's stable identity on the quota page: Host, runtime and installation. */
export function copyKey(copy: { host_id: string; runtime_key: string; installation: string }): string {
  return JSON.stringify([copy.host_id, copy.runtime_key, copy.installation])
}

/** The API plan connection a person chose as a copy's billing source, by `copyKey`; `null` when that connection is unavailable. */
export type PlanLinks = Readonly<Record<string, { provider_id: string; name: string } | null>>
