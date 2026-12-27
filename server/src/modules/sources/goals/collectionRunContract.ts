import type { CollectionDiscoveryContext } from "./collectionDiscovery.js";
import { sha256Json } from "../../evolution/hash.js";

export interface SourceCollectionContext {
 schema_version:'source_collection.v1';
 project_id:string|null;
 context_hash:string;
 discovery:CollectionDiscoveryContext;
}
export function freezeCollectionContext(projectId:string|null,context:unknown,discovery:CollectionDiscoveryContext):SourceCollectionContext{
 return {schema_version:'source_collection.v1',project_id:projectId,discovery,context_hash:sha256Json({context,discovery})};
}
export function sourceCollectionContextOf(run:{contract_snapshot_json?:unknown}):SourceCollectionContext|null{
 return (run.contract_snapshot_json as {workflow_input_json?:{source_collection?:SourceCollectionContext}}|null)?.workflow_input_json?.source_collection??null;
}
