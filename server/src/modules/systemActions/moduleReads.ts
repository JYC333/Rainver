import type { ServerConfig } from "../../config.js";
import type {
  PersonalAccountReadRequest,
  PersonalAccountReadResult,
  PersonalAssistantRead,
  PersonalAssistantReadResult,
} from "@rainver/protocol";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { personalAssistantModel, personalAssistantSession } from "../agents/personalAssistant.js";
import { keyboardShortcutSettings } from "../auth/keyboardShortcuts.js";
import { ReaderAppearanceSettings } from "../reader/positions.js";
import { wechatConnectorState } from "../notifications/wechatConnectorState.js";
import { readPersonalNotifications } from "../notifications/operationalAlerts.js";
import { createPersonalLookupPointers, resolvePersonalLookupPointers } from "../notifications/wechatLookup.js";
import { readPersonalTasks } from "../notifications/wechatNavigation.js";
import { listReadableProjects } from "../projects/readableProjects.js";
import type { Queryable } from "../routeUtils/common.js";
import { readProjectAgentTasks } from "../tasks/agentTaskRead.js";
import { personReadCatalog, readPersonEntry } from "./personReads.js";
import { readNotesSearch, type NotesSearchScope } from "../agents/personalNotesSearch.js";

/**
 * Module-owned reads, registered once and called through one function per
 * scope. A scope fixes who the read runs as and where its result may go.
 * Each reader calls its owning module's access-checked query; this file adds
 * no access rule and grants no tool. The Run gateway still decides whether a
 * Run may call an action, and the caller still owns delivery.
 */
export interface ModuleReadScopes {
  /**
   * The signed-in person, taken from the authenticated browser request or
   * from a live Web personal Assistant launch that person instructed, never
   * from a model argument. Results go into that person's browser response;
   * the Assistant executor alone decides whether a result may also return to
   * that launch (`personalAccountRead.ts`). Never to WeChat.
   */
  /**
   * `config`: what the browser routes run with, for shared reads whose body
   * depends on it. `redisplay`: the person's card showing a result again.
   * `recordedRows`: the rows a card's receipts already record for a read that
   * records each row (`PersonReadInput.recordedRows`). `model`: the Assistant launch's read for its model, which
   * never runs the browser's read of an entry the model reads by its own page alone (`PersonReadEntry.modelSelector`).
   */
  account: {
    userId: string; config?: ServerConfig; redisplay?: true; recordedRows?: ReadonlySet<string>; model?: true;
    /** The model read's preparation of an entry, done before its transaction (`PersonReadEntry.prepareModelRead`). */
    prepared?: unknown;
    /**
     * The Spaces a Notes search covers (`notesSearchScope`), from the turn it serves: the launch's own, or the card's
     * Run's. Without it a Notes search covers none.
     */
    notesSearch?: NotesSearchScope;
  };
  /**
   * The instructing person of a Project Run, inside that Run's Project.
   * Results may be returned to that Run's Agent.
   */
  project: { spaceId: string; userId: string; projectId: string };
}

type MaterialsRead = Extract<PersonalAssistantRead, { kind: "materials" }>;
/** The Assistant tool's selectors, plus the browser-only material search. */
export type AccountReadRequest = PersonalAccountReadRequest | MaterialsRead;
type AccountReadResult = PersonalAccountReadResult | (MaterialsRead & PersonalAssistantReadResult);
type AccountResultFor<Request extends AccountReadRequest> = Extract<AccountReadResult, { kind: Request["kind"] }>;
type AccountRead<Request extends AccountReadRequest> = (
  db: Queryable, scope: ModuleReadScopes["account"], request: Request,
) => Promise<AccountResultFor<Request>>;

/** One entry per kind. A request kind without a reader does not compile. */
const accountReads: { [Request in AccountReadRequest as Request["kind"]]: AccountRead<Request> } = {
  projects: async (db, { userId }, request) => ({
    ...request, items: await listReadableProjects(db, userId, null, null, null, request.status === "all"),
  }),
  spaces: async (db, { userId }, request) => ({ ...request, items: await listReadableSpaces(db, userId) }),
  tasks: async (db, { userId }, request) => ({
    ...request, items: await readPersonalTasks(db, userId, request.query ?? ""),
  }),
  notifications: async (db, { userId }, request) => ({
    ...request, items: await readPersonalNotifications(db, userId),
  }),
  settings: async (db, { userId }, request) => {
    const session = await personalAssistantSession(db, userId);
    const model = await personalAssistantModel(db, userId, session);
    const shortcut = await keyboardShortcutSettings(db, userId).read();
    return { ...request, model: model.mode === "automatic" ? null : model.model, voice_shortcut: shortcut.binding };
  },
  // The Reader route's own read of the person's user setting: no Space, Project or document in it.
  reader_appearance: async (db, { userId }, request) => ({ ...request, appearance: await new ReaderAppearanceSettings(db).forUser(userId) }),
  // The Connectors page's own read of the person's WeChat connection: a status, no Space, message or credential.
  wechat_connector: async (db, { userId }, request) => ({ ...request, status: (await wechatConnectorState(db, userId)).status }),
  catalog: async (_db, _scope, request) => ({ ...request, items: personReadCatalog() }),
  notes_search: (db, { userId, config, redisplay, model, notesSearch }, request) =>
    readNotesSearch(db, userId, request, notesSearch, config, { ...(redisplay && { redisplay }), ...(model && { model }) }),
  entry: (db, { userId, config, redisplay, recordedRows, model, prepared }, request) => readPersonEntry(db, userId, request, config, { redisplay, recordedRows, model, prepared }),
  materials: async (db, { userId }, request) => {
    const pointers = await createPersonalLookupPointers(db, userId, request, true);
    return { ...request, items: await resolvePersonalLookupPointers(db, userId, pointers) };
  },
};

export function readAccount<Request extends AccountReadRequest>(
  db: Queryable, scope: ModuleReadScopes["account"], request: Request,
): Promise<AccountResultFor<Request>> {
  // The table pairs each kind with its own request type; a lookup by a kind
  // that is only known at run time needs that pairing restated once, here.
  return (accountReads[request.kind] as unknown as AccountRead<Request>)(db, scope, request);
}

/** Keyed by the Run action the read serves. */
const projectReads = {
  "task.list": readProjectAgentTasks,
};
type ProjectReads = typeof projectReads;

export function readProject<Id extends keyof ProjectReads>(
  db: Queryable, scope: ModuleReadScopes["project"], id: Id, input: Parameters<ProjectReads[Id]>[2],
): ReturnType<ProjectReads[Id]> {
  return projectReads[id](db, scope, input) as ReturnType<ProjectReads[Id]>;
}
