/**
 * Run event metadata the server keeps for its own audit and never serves (`runEventToOut`): a personal account read's
 * receipt names each object whose B11 read it recorded (`personalAccountRead`), and a reader of the Run may since have
 * lost that object; it keeps its selector's keyed identity (`personalAccountSelector`), which is derived from the
 * selector as the read received it, before evidence redaction; and a Notes search's receipt names the Spaces it
 * searched and those whose Notes the model was given, with how many (`personalNotesSearch`), which a reader may since
 * have left; and a Task history's receipt names the work events its model page gave (`DELIVERED_TASK_EVENTS`), by
 * which a notice of that delivery is read back. The person's card serves only what of them is still read, and a count
 * of the rest.
 */
export const INTERNAL_RUN_EVENT_METADATA = [
  "read_recorded_rows", "display_read_recorded_rows", "account_read_key", "notes_search_spaces", "model_spaces",
  "delivered_task_events", "row_hint_projection", "note_read_version", "note_inputs", "scoped_note_proof",
] as const;

/** A Task history receipt's key for the work events its model page gave, by id (`INTERNAL_RUN_EVENT_METADATA`). */
export const DELIVERED_TASK_EVENTS = INTERNAL_RUN_EVENT_METADATA[5];
