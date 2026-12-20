import { INFORMATION_ALERT_OPERATION_SCHEMAS, type OperationInput, type RegisteredSystemActionDefinition } from "@rainver/protocol";
import { lockPersonalReceiptSpace } from "../../access/personalSpace.js";
import { HttpError } from "../../routeUtils/common.js";
import { hidden, markedRefusal } from "../../systemActions/operations/errors.js";
import type { OperationRegistration } from "../../systemActions/operations/types.js";
import { readablePreferenceTarget } from "../recommendation/preferences.js";
import { cancelRule, createRule, ruleExists, updateRule, writeSettings } from "./store.js";

type Id = keyof typeof INFORMATION_ALERT_OPERATION_SCHEMAS;
export const INFORMATION_ALERT_OPERATION_IDS = Object.keys(INFORMATION_ALERT_OPERATION_SCHEMAS) as Id[];

/**
 * Human-only person commands on their own alert rules and settings (`PERSON_OPERATIONS`). No Agent, Run or
 * administrator acts here (the person's own Assistant uses the same writers through `assistant.ts`). Rows live in the
 * Personal Space; a rule names only a topic or Source the person reads now.
 */
export function informationAlertRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return INFORMATION_ALERT_OPERATION_IDS.map(id => ({
    definition: definitions.get(id)!, admission: { kind: "person" as const }, domainAuthorizationFirst: true,
    successStatus: id === "information.alert.rule.create" ? 201 : 200,
    async resolve(_db, raw, a) {
      const input = raw as Record<string, unknown>;
      return { authority: `information-alert:${a.principal.id}`, targets: input, resourceType: "information_alert_rule", resourceId: (input.rule_id ?? null) as string | null };
    },
    async authorize(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      await lockPersonalReceiptSpace(db, userId);
      if (id === "information.alert.rule.create") {
        const input = raw as OperationInput<"information.alert.rule.create">;
        if (input.goal_id && !await readablePreferenceTarget(db, userId, "topic", input.space_id!, input.goal_id)) throw hidden();
        if (input.source_connection_id && !await readablePreferenceTarget(db, userId, "source", input.space_id!, input.source_connection_id)) throw hidden();
      } else if (id === "information.alert.rule.update" || id === "information.alert.rule.cancel") {
        if (!await ruleExists(db, userId, (raw as { rule_id: string }).rule_id)) throw hidden();
      }
    },
    async authorizeResult(db, _raw, a) {
      await lockPersonalReceiptSpace(db, a.on_behalf_of_user_id!);
    },
    async execute(db, raw, a) {
      const userId = a.on_behalf_of_user_id!;
      const personalSpaceId = await lockPersonalReceiptSpace(db, userId);
      if (id === "information.alert.rule.create") return { rule: await createRule(db, userId, personalSpaceId, raw as OperationInput<"information.alert.rule.create">, { createdBy: "person" }) };
      if (id === "information.alert.rule.update") return { rule: await updateRule(db, userId, raw as OperationInput<"information.alert.rule.update">) };
      if (id === "information.alert.rule.cancel") return cancelRule(db, userId, (raw as { rule_id: string }).rule_id);
      return { settings: await writeSettings(db, userId, personalSpaceId, raw as OperationInput<"information.alert.settings.set">) };
    },
    classifyError: error => (error instanceof HttpError ? markedRefusal(error, "informationCenter") : undefined),
  }));
}
