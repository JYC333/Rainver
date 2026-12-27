import { registeredEntities } from "../ontology/entities.js";
import type { ContentProjectShareDeclaration } from "../ontology/entities.js";

export interface ContentResourceDefinition {
  resourceType: string;
  tableName: string;
  ownerColumn: string;
  projectFolderColumn?: string;
  projectColumn?: string;
  /** Independent Project ACL; intersects with ownership scope when both exist. */
  accessProjectColumn?: string;
  contextTaintColumn?: string;
  projectShare?: ContentProjectShareDeclaration;
  activePredicate?: (alias: string) => string;
  /** Rows only their owner may read; see the entity declaration. */
  ownerOnlyPredicate?: (alias: string) => string;
  /** Rows no content gate shows to anybody; see the entity declaration. */
  withheldPredicate?: (alias: string) => string;
  publishable: boolean;
  /** Its owner registers a `ContentPolicyGuard`; without one nobody gets through. */
  guarded: boolean;
}

// Derived from the ontology entity registry (ADR 0012 decision 6). Do not
// keep a third type list beside the retrieval enum. `space_object` appears
// once and covers every ontology subtype, which is the granularity the read
// gate works at.
//
// Derived on each read rather than snapshotted at module load: B12F/B12I say
// modules — including plugins — register their own entities, and a plugin that
// registers after this module is first imported would be invisible to a frozen
// array.
function definitions(): readonly ContentResourceDefinition[] {
  return registeredEntities()
    .filter((entity) => entity.contentAccessible)
    .map((entity): ContentResourceDefinition => {
      const declaration = entity.contentAccessible!;
      return {
        resourceType: declaration.resourceType ?? entity.entityType,
        tableName: declaration.tableName,
        ownerColumn: declaration.ownerColumn,
        ...(declaration.projectFolderColumn ? { projectFolderColumn: declaration.projectFolderColumn } : {}),
        ...(declaration.projectColumn ? { projectColumn: declaration.projectColumn } : {}),
        ...(declaration.accessProjectColumn ? { accessProjectColumn: declaration.accessProjectColumn } : {}),
        ...(declaration.contextTaintColumn ? { contextTaintColumn: declaration.contextTaintColumn } : {}),
        ...(declaration.projectShare ? { projectShare: declaration.projectShare } : {}),
        ...(declaration.activePredicate ? { activePredicate: declaration.activePredicate } : {}),
        ...(declaration.ownerOnlyPredicate ? { ownerOnlyPredicate: declaration.ownerOnlyPredicate } : {}),
        ...(declaration.withheldPredicate ? { withheldPredicate: declaration.withheldPredicate } : {}),
        publishable: declaration.publishable,
        guarded: declaration.guarded === true,
      };
    });
}

export type ContentResourceType =
  | "space_object"
  | "memory"
  | "task"
  | "artifact"
  | "run"
  | "proposal"
  | "activity"
  | "agent"
  | "source_connection"
  | "source_item"
  | "source_snapshot"
  | "extracted_evidence"
  | "token_usage_event"
  | "reader_annotation"
  | "imported_session";

export const CONTENT_RESOURCE_TYPES: readonly ContentResourceType[] = [
  "space_object", "memory", "task", "artifact", "run", "proposal", "activity",
  "agent", "source_connection", "source_item", "source_snapshot",
  "extracted_evidence", "token_usage_event", "reader_annotation", "imported_session",
];

export function contentResourceDefinitions(): readonly ContentResourceDefinition[] {
  return definitions();
}

export function contentResourceDefinition(resourceType: string): ContentResourceDefinition | null {
  return definitions().find((definition) => definition.resourceType === resourceType) ?? null;
}
