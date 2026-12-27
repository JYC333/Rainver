import type { StoredNoteProperty } from "@rainver/protocol";
type Values = Record<string, StoredNoteProperty>;

export function projectNotePropertyValues(values: Values, targets: Map<string, string>, showUnavailable = true): Values {
  return Object.fromEntries(Object.entries(values).map(([id, value]) => {
    if (value.definition.kind !== "note" || typeof value.value !== "string") return [id, value];
    if (targets.has(value.value)) return [id, { ...value, target_title: targets.get(value.value) }];
    return [id, { ...value, value: null, target_title: null, ...(showUnavailable && { target_unavailable: true }) }];
  }));
}
