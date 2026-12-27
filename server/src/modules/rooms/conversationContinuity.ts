import { type CliAccountChoiceSave, type ConversationAccountRefusal, type IdleSummarySave } from "@rainver/protocol";
import { loadAccountStates } from "../hosts/accountSelection.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { cliSlot, saveAccountChoice, saveIdleSummary, type ConversationAgent } from "../sessions/accountChoice.js";
import { mayContinueLogin } from "../hosts/loginReserveAuthority.js";
import { reconsiderHeldRuns } from "./quotaRecovery.js";
import { agentRuntimes } from "./conversationAgentAccounts.js";

const refusal = (status: number, code: ConversationAccountRefusal, detail: string) => new HttpError(status, detail, { code, detail });

/** `conversation.session_config.save` with `account_choice` or `idle_summary`; the operation has authorized the person for the conversation. */
export async function saveConversationContinuity(
  db: Queryable, target: ConversationAgent, userId: string, save: { account_choice?: CliAccountChoiceSave; idle_summary?: IdleSummarySave },
): Promise<void> {
  const runtimes = await agentRuntimes(db, target.spaceId, target.sessionId, null);
  const runtime = runtimes.find(entry => entry.agent_id === target.agentId);
  if (!runtime) throw refusal(409, "account_no_cli", "This Agent does not run on a CLI's own account in this conversation");
  if (!await mayContinueLogin(db, target.spaceId, userId, runtime.host_id)) {
    throw refusal(403, "account_not_owner", "Only the person whose Host holds these accounts can choose among them");
  }
  const slotOf = (entry: typeof runtime) => cliSlot(entry.host_id, entry.runtime_key, entry.profile_installation);
  const sameCli = runtimes.filter(entry => slotOf(entry) === slotOf(runtime)).map(entry => entry.agent_id);
  const place = { ...target, hostId: runtime.host_id, runtimeKey: runtime.runtime_key, installation: runtime.profile_installation, userId };
  if (save.idle_summary) return saveIdleSummary(db, place, sameCli, save.idle_summary);
  const choice = save.account_choice!.choice;
  if (choice) {
    const states = await loadAccountStates(db, { target, hostId: runtime.host_id, runtimeKey: runtime.runtime_key,
      installation: runtime.profile_installation, capabilities: runtime.capabilities_json, model: null });
    for (const ref of choice.mode === "fixed" ? [choice.account] : choice.accounts) {
      const account = states.find(state => state.ref === ref);
      if (!account) throw refusal(422, "account_gone", "One of these accounts is no longer on the Host. Refresh and choose again");
      if (choice.mode === "fixed" && !account.usable) throw refusal(409, "account_unusable", "This account cannot be used now");
    }
  }
  await saveAccountChoice(db, place, save.account_choice!);
  for (const agentId of save.account_choice!.scope === "cli" ? sameCli : [target.agentId]) await reconsiderHeldRuns(db, { ...target, agentId });
}
