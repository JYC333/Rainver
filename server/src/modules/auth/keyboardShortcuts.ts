import { KeyboardShortcutPreferenceSchema, type KeyboardShortcutPreference } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { ScopedSettingsStore, type ScopedSettingsDescriptor } from "../settings/scopedSettings.js";

const descriptor: ScopedSettingsDescriptor<KeyboardShortcutPreference> = {
  key: "keyboard_shortcuts.voice_record",
  scopeType: "user",
  defaults: { binding: "default" },
  parse: value => KeyboardShortcutPreferenceSchema.parse(value),
};

export function keyboardShortcutSettings(db: Queryable, userId: string) {
  const store = new ScopedSettingsStore(db);
  return {
    read: async () => (await store.get(descriptor, userId)).value,
    save: async (value: KeyboardShortcutPreference, importIfMissing: boolean) => {
      const options = { updatedByUserId: userId };
      const saved = importIfMissing
        ? await store.createIfMissing(descriptor, userId, value, options)
        : await store.upsert(descriptor, userId, value, options);
      return saved.value;
    },
  };
}
