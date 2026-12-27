import { INFORMATION_RECOMMENDATION_OPERATION_SCHEMAS, type OperationInput, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import { lockPersonalReceiptSpace } from "../../access/personalSpace.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { hidden, markedRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import { readableCopies, type ReadableCopy } from "../resultCopies.js";
import { PERSONAL_WEIGHTS, keyHash, readablePreferenceTarget } from "./preferences.js";

type Id = keyof typeof INFORMATION_RECOMMENDATION_OPERATION_SCHEMAS;
export const INFORMATION_RECOMMENDATION_OPERATION_IDS = Object.keys(INFORMATION_RECOMMENDATION_OPERATION_SCHEMAS) as Id[];

const origins = (copies: ReadableCopy[]) =>
  JSON.stringify([...new Map(copies.map(c => [`${c.space_id}:${c.goal_id}:${c.source_connection_id}`, { space_id: c.space_id, goal_id: c.goal_id, source_connection_id: c.source_connection_id }])).values()]);
const items = (copies: ReadableCopy[]) =>
  JSON.stringify([...new Map(copies.map(c => [`${c.space_id}:${c.source_item_id}`, { space_id: c.space_id, source_item_id: c.source_item_id }])).values()]);
const byKey = (copies: ReadableCopy[]) => {
  const out = new Map<string, ReadableCopy[]>();
  for (const c of copies) out.set(c.key, [...out.get(c.key) ?? [], c]);
  return out;
};

/**
 * Human-only person commands on their own recommendation preferences (`PERSON_OPERATIONS`). No Agent, Run or
 * administrator acts here. Rows live in the Personal Space and name results only by key digest; a result, topic or
 * Source must be one the person reads now. Nothing here touches collection, storage, search or another person.
 */
export function informationRecommendationRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return INFORMATION_RECOMMENDATION_OPERATION_IDS.map(id => ({
    definition: definitions.get(id)!, admission: { kind: "person" as const }, domainAuthorizationFirst: true,
    successStatus: 200,
    async resolve(_db, raw, a) {
      const input = raw as Record<string, unknown>;
      return { authority: `information-recommendation:${a.principal.id}`, targets: input, resourceType: "information_recommendation", resourceId: (input.id ?? null) as string | null };
    },
    async authorize(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      await lockPersonalReceiptSpace(db, userId);
      if (id === "information.recommendation.feedback") {
        const input = raw as OperationInput<"information.recommendation.feedback">;
        // Clearing needs no read (it only deletes the person's own row); marking needs a result they read now.
        if (input.signal && !(await readableCopies(db, userId, { keys: [input.key] })).length) throw hidden();
      } else if (id === "information.recommendation.preference.set") {
        const input = raw as OperationInput<"information.recommendation.preference.set">;
        if (!await readablePreferenceTarget(db, userId, input.target, input.space_id, input.id)) throw hidden();
      }
    },
    async authorizeResult(db, _raw, a) {
      await lockPersonalReceiptSpace(db, a.on_behalf_of_user_id!);
    },
    async execute(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      const personalSpaceId = await lockPersonalReceiptSpace(db, userId);
      if (id === "information.recommendation.feedback") {
        const input = raw as OperationInput<"information.recommendation.feedback">;
        if (!input.signal) {
          await db.query(`DELETE FROM information_recommendation_feedback WHERE user_id=$1 AND key_hash=$2`, [userId, keyHash(input.key)]);
          return { key: input.key, signal: null };
        }
        const copies = await readableCopies(db, userId, { keys: [input.key] });
        if (!copies.length) throw hidden();
        await db.query(
          `INSERT INTO information_recommendation_feedback (user_id,space_id,key_hash,signal,origins_json,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,now())
           ON CONFLICT (user_id,key_hash) DO UPDATE SET signal=EXCLUDED.signal, origins_json=EXCLUDED.origins_json, created_at=now()`,
          [userId, personalSpaceId, keyHash(input.key), input.signal, origins(copies)]);
        return { key: input.key, signal: input.signal };
      }
      if (id === "information.recommendation.shown") {
        const input = raw as OperationInput<"information.recommendation.shown">;
        // Only results the person's Recommended list really holds now; anything else is skipped, never stored.
        const found = byKey(await readableCopies(db, userId, { keys: [...new Set(input.keys)] }, true));
        for (const [key, copies] of found) {
          await db.query(
            `INSERT INTO information_recommendation_shown (user_id,space_id,key_hash,origins_json,items_json,shown_days,first_shown_at,last_shown_at)
             VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,1,now(),now())
             ON CONFLICT (user_id,key_hash) DO UPDATE SET
               shown_days = information_recommendation_shown.shown_days
                 + CASE WHEN (information_recommendation_shown.last_shown_at AT TIME ZONE 'UTC')::date < (now() AT TIME ZONE 'UTC')::date THEN 1 ELSE 0 END,
               origins_json=EXCLUDED.origins_json, items_json=EXCLUDED.items_json, last_shown_at=now()`,
            [userId, personalSpaceId, keyHash(key), origins(copies), items(copies)]);
        }
        return { recorded: found.size };
      }
      if (id === "information.recommendation.preference.set") {
        const input = raw as OperationInput<"information.recommendation.preference.set">;
        if (input.setting === "learned") {
          await db.query(`DELETE FROM information_recommendation_settings WHERE user_id=$1 AND target=$2 AND target_id=$3`, [userId, input.target, input.id]);
        } else {
          if (!(input.setting in PERSONAL_WEIGHTS.setting)) throw new HttpError(422, "Unknown setting");
          await db.query(
            `INSERT INTO information_recommendation_settings (user_id,space_id,target,target_space_id,target_id,setting,updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
             ON CONFLICT (user_id,target,target_id) DO UPDATE SET setting=EXCLUDED.setting, target_space_id=EXCLUDED.target_space_id, updated_at=now()`,
            [userId, personalSpaceId, input.target, input.space_id, input.id, input.setting]);
        }
        return { target: input.target, id: input.id, setting: input.setting };
      }
      // Reset: every feedback, setting and shown record goes, and reading before now no longer counts.
      await resetPreferences(db, userId, personalSpaceId);
      const at = (await db.query<{ reset_at: string }>(`SELECT reset_at::text AS reset_at FROM information_recommendation_profiles WHERE user_id=$1`, [userId])).rows[0]!.reset_at;
      return { reset_at: new Date(at).toISOString() };
    },
    classifyError: error => (error instanceof HttpError ? markedRefusal(error, "informationCenter") : undefined),
  }));
}

async function resetPreferences(db: Queryable, userId: string, personalSpaceId: string) {
  for (const table of ["information_recommendation_feedback", "information_recommendation_settings", "information_recommendation_shown"]) {
    await db.query(`DELETE FROM ${table} WHERE user_id=$1`, [userId]);
  }
  await db.query(
    `INSERT INTO information_recommendation_profiles (user_id,space_id,reset_at,updated_at) VALUES ($1,$2,clock_timestamp(),now())
     ON CONFLICT (user_id) DO UPDATE SET reset_at=clock_timestamp(), updated_at=now()`, [userId, personalSpaceId]);
}
