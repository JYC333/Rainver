import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it, vi } from "vitest";
import {
  egressGroup, NOTICE_LINK_GROUPS, NOTICE_LINK_GROUPS_KEY, NOTICE_READER_GROUPS, NOTICE_READER_GROUPS_KEY, notifyContentEgress,
} from "../src/modules/crossSpaceRetrieval/egressNotificationPointers.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";

const db = useTestDatabase(import.meta.filename);

it("tells a member only what earlier notices of the record do not still show, and judges no earlier notice that names nothing of it", async () => {
  const space = randomUUID(), owner = randomUUID(), project = randomUUID(), record = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, projectName: "Launch", spaceType: "team" });
  const tasks = Array.from({ length: 12 }, () => randomUUID());
  await db.pool.query(
    `INSERT INTO tasks (id,space_id,project_id,created_by_user_id,owner_user_id,title,status,visibility,access_level,created_at,updated_at)
     SELECT id,$1,$2,$3,$3,'Task','inbox','space_shared','full',now(),now() FROM unnest($4::varchar[]) id`, [space, project, owner, tasks]);
  const task = (id: string) => ({ resource_type: "task", id });
  const notices = async () => (await db.pool.query<{ pointers: { id: string }[] }>(
    "SELECT pointer_metadata_json->'source_pointers' AS pointers FROM space_member_notifications WHERE space_id=$1 ORDER BY created_at", [space])).rows.map(row => row.pointers.map(pointer => pointer.id));
  const announce = async (root: string, ...named: string[]) => {
    const query = pg.Client.prototype.query;
    using trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      return Reflect.apply(query, this, args);
    } as typeof query);
    const group = egressGroup([task(root), ...named.map(id => ({ ...task(id), carriesContent: false as const }))]);
    await notifyContentEgress(db.pool, space, {
      egress_record_id: record, destination: "assistant_model",
      [NOTICE_LINK_GROUPS_KEY]: NOTICE_LINK_GROUPS, [NOTICE_READER_GROUPS_KEY]: NOTICE_READER_GROUPS,
    }, [group], { dedupeRecordId: record });
    return trace.mock.calls.length;
  };

  // Each page of a list is one more notice, and costs what the first did.
  const first = await announce(tasks[0]!);
  for (const id of tasks.slice(1, 11)) expect(await announce(id)).toBe(first);
  expect(await notices()).toEqual(tasks.slice(0, 11).map(id => [id]));

  // Told by one notice, or by two together: nothing more. Beside something new, or withdrawn since: told whole.
  await announce(tasks[3]!);
  await announce(tasks[3]!, tasks[4]!);
  expect(await notices()).toHaveLength(11);
  await announce(tasks[3]!, tasks[11]!);
  expect((await notices()).slice(11)).toEqual([[tasks[3], tasks[11]]]);
  await db.pool.query("UPDATE space_member_notifications SET pointer_metadata_json=jsonb_set(pointer_metadata_json,'{source_pointer_groups}','null') WHERE space_id=$1", [space]);
  await announce(tasks[5]!);
  expect((await notices()).slice(12)).toEqual([[tasks[5]]]);
});
