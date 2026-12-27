import {createHash} from 'node:crypto';
import type {PluginOperationManifest} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
import { coreDataToolConsentDescriptor, coreDataToolDescriptor, type CoreDataToolDescriptor } from "./coreDataToolDescriptors.js";

export function coreDataTools(db: Queryable): readonly CoreDataTool[] {
  return requireDatabaseReadAuthority(db).coreDataTools;
}

export function coreDataTool(db: Queryable, actionId: string): CoreDataTool | undefined {
  if (!coreDataToolDescriptor(actionId)) return undefined;
  const tool = coreDataTools(db).find(tool => tool.pin.action_id === actionId);
  if (!tool) throw new Error("Core data tool has not been composed for this entry");
  return tool;
}

export function coreDataToolByConsentId(db: Queryable, consentId: string): CoreDataTool | undefined {
  const descriptor = coreDataToolConsentDescriptor(consentId);
  return descriptor && coreDataTool(db, descriptor.pin.action_id);
}

/**
 * Core Agent tools that reach personal or sensitive data (ADR 0032). They are
 * not plugin operations, but they take ADR 0030's path: the frozen snapshot
 * pin, the scenario table, the data owner's consent row in
 * `plugin_data_grants`, the release gate, Run taint and the Agent-read log.
 * A **Project-bound** tool (`projectBound`, ADR 0033 §6)
 * differs from a sensitive plugin tool in two rules only: it runs
 * on the conversation's own selected runtime (CLI, Host, native login and
 * model — no isolated launch or model-only channel is required), and its
 * result may reach a shared audience, but only one whose every reader still
 * reads the Project its consent is bound to (`audienceWithinProject`); the
 * credential stays on the server and the read goes through its broker. Each has a reserved consent
 * id that no plugin can take (plugin ids are `[a-z][a-z0-9_]*`, so a `:` never
 * matches), and an availability rule its owning module states: a tool that is
 * not available is absent from the snapshot and refused at call time.
 *
 * Their one consent is the data owner's standing, read-only `project` consent
 * (ADR 0033), bound to a Project, one of the owner's connections at its
 * current generation and a purpose, and found by the owning module
 * (`consents`). No per-Run, background or Space-wide consent exists for them,
 * and no write tool is declared. Each tool serves exactly one scenario
 * (`origin`): an on-demand read only the owner's own turn (`manual`), a
 * digest read only its scheduled Run (`scheduled`, ADR 0033 phase B), whose
 * consent is given on the owner's confirmation card, never requested.
 */
export interface CoreDataTool extends CoreDataToolDescriptor {
  /** Whether the person may be offered the tool in this conversation now (snapshot and call time). */
  available(db: Queryable, input: {spaceId: string; userId: string; sessionId: string | null; runId?: string | null}): Promise<boolean>;
  /** The owner's live consents that admit this Run (optionally one bound resource), oldest first. */
  consents(db: Queryable, input: {spaceId: string; ownerUserId: string; runId: string; bindingId?: string | null; lock?: boolean}): Promise<{id: string; expanded_json: unknown}[]>;
  /**
   * What a new consent given from this Run's conversation binds (Project, bound resource and its generation,
   * purpose); refuses when the conversation or resource cannot carry one.
   */
  consentTarget(db: Queryable, input: {spaceId: string; ownerUserId: string; runId: string; bindingId: string | null; lock?: boolean}): Promise<{projectId: string; bindingId: string; generation: number; purpose: string}>;
  /** The purpose a requested consent is stored under when the request asked for more than reading; `afterConsent` writes the rest. */
  readPurpose?: string;
  /** What else the approved request covers, in the approval's transaction; `create` writes another Project consent of the same binding. */
  afterConsent?(db: Queryable, input: {spaceId: string; ownerUserId: string; projectId: string; bindingId: string; purpose: string}, create: (purpose: string) => Promise<string>): Promise<void>;
  /** Ends what only stood beside a consent of this owner's that is gone; asked after one is ended and before one is written. */
  endOrphans?(db: Queryable, input: {spaceId: string; ownerUserId: string}): Promise<void>;
  /**
   * Takes the bound resource's row `FOR SHARE`, whatever its state, and decides nothing: an approval takes it
   * after the Run and before the request row, the order the resource's closing writers keep (resource
   * `FOR UPDATE` → request), so the two never wait on each other in a cycle.
   */
  lockBinding(db: Queryable, input: {spaceId: string; ownerUserId: string; bindingId: string}): Promise<void>;
}

/** The pin a consent freezes, as the one-operation "manifest" ADR 0030's expansion reads. */
export function coreDataToolManifest(tool: CoreDataToolDescriptor): PluginOperationManifest {
  return {
    id: tool.consentId, version: String(tool.pin.action_version), name: tool.name,
    operations: [{id: tool.pin.action_id, version: tool.pin.action_version, kind: 'query', data_class: tool.pin.data_class, side_effects: tool.pin.side_effects, gate_class: tool.pin.gate_class}],
  } as unknown as PluginOperationManifest;
}

/** Contract identity of a core tool: changes exactly when its pin changes, so a changed tool needs re-consent. */
export function coreDataToolIdentity(tool: CoreDataToolDescriptor): string {
  return createHash('sha256').update(JSON.stringify(tool.pin)).digest('hex');
}
