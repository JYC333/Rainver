/** Object menu bindings shared by the browser and the full policy registry. */
export const OBJECT_ACTIONS = {
  "note.promote_to_knowledge": ["note"],
  "note.raise_as_question": ["note"],
  "note.link_to_evidence": ["note"],
  "source.raise_as_question": ["source"],
} as const;

type ObjectActionId = keyof typeof OBJECT_ACTIONS;
type ActionFor<Kind extends string> = {
  [Id in ObjectActionId]: Extract<(typeof OBJECT_ACTIONS)[Id][number], Kind> extends never ? never : Id
}[ObjectActionId];

export function objectActionIdsForType<Kind extends string>(kind: Kind): ActionFor<Kind>[] {
  const ids = Object.keys(OBJECT_ACTIONS) as ObjectActionId[];
  return ids.filter((id): id is ActionFor<Kind> => (OBJECT_ACTIONS[id] as readonly string[]).includes(kind));
}
