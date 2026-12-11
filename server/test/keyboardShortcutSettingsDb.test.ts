import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keyboardShortcutSettings } from "../src/modules/auth/keyboardShortcuts.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);

it("keeps each account's preference and never overwrites it from a legacy browser", async () => {
  if (!db.available) return;
  const first = randomUUID();
  const second = randomUUID();
  for (const id of [first, second]) {
    await db.pool.query(
      "INSERT INTO users (id,email,display_name,status,created_at,updated_at,registration_source) VALUES ($1,$2,'Shortcut tester','active',now(),now(),'system')",
      [id, `${id}@example.test`],
    );
  }

  const binding = { code: "AltRight", alt: false, ctrl: false, meta: false, shift: false };
  const firstSettings = keyboardShortcutSettings(db.pool, first);
  const secondSettings = keyboardShortcutSettings(db.pool, second);
  expect(await firstSettings.save({ binding }, true)).toEqual({ binding });
  expect(await secondSettings.read()).toEqual({ binding: "default" });
  expect(await firstSettings.save({ binding: null }, false)).toEqual({ binding: null });
  expect(await firstSettings.save({ binding }, true)).toEqual({ binding: null });
  expect(await keyboardShortcutSettings(db.pool, first).read()).toEqual({ binding: null });

  await firstSettings.save({ binding: "default" }, false);
  expect(await firstSettings.save({ binding }, true)).toEqual({ binding: "default" });
});
