import type { phdSearchRunAdmission } from "./phdSearchSchedule.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import type { ServerConfig } from "../../config.js";
import type { OfficialPluginDescriptor, RainverPlugin, PluginOperationManifest, PolicyActionDefinition } from "@rainver/protocol";

/** Official descriptors are derived from validated operation packages per server configuration. */
export function listOfficialPlugins(config: ServerConfig): readonly OfficialPluginDescriptor[] {
  return [...(operationDescriptors.get(config)?.values() ?? [])];
}

export function getOfficialPlugin(pluginId: string, config: ServerConfig): OfficialPluginDescriptor | undefined {
  return operationDescriptors.get(config)?.get(pluginId);
}

const contractsByConfig=new WeakMap<ServerConfig,ReadonlyMap<string,string>>();
export function operationContract(id:string, config: ServerConfig){return contractsByConfig.get(config)?.get(id);}
const pendingByConfig=new WeakMap<ServerConfig,ReadonlySet<string>>();
export function operationPluginPending(id:string, config: ServerConfig){return pendingByConfig.get(config)?.has(id) ?? false;}
const operationDescriptors=new WeakMap<ServerConfig,Map<string,OfficialPluginDescriptor>>();
export function registerOperationDescriptors(config:ServerConfig,descriptors:readonly OfficialPluginDescriptor[],pending:readonly string[]=[],contracts:ReadonlyMap<string,string>=new Map()):()=>void{
  const ids=new Set<string>();
  for(const d of descriptors){if(ids.has(d.id)||getOfficialPlugin(d.id,config))throw new Error('Plugin descriptor collision');ids.add(d.id);}
  const map=new Map(descriptors.map(d=>[d.id,d]));
  operationDescriptors.set(config,map);pendingByConfig.set(config,new Set(pending));contractsByConfig.set(config,contracts);
  return ()=>{operationDescriptors.delete(config);pendingByConfig.delete(config);contractsByConfig.delete(config);};
}

/** Immutable package facts for an installed operation contribution. */
export interface OperationPackageFacts {
  readonly plugin: RainverPlugin;
  readonly manifest: PluginOperationManifest;
  readonly identity: string;
}

interface OperationCatalog {
  packages: readonly RainverPlugin[];
  facts: ReadonlyMap<string, OperationPackageFacts>;
  registrations: readonly OperationRegistration[];
  policies: readonly PolicyActionDefinition[];
  admitPhdSearchRun: typeof phdSearchRunAdmission;
}

/** A catalog is installed and disposed with the PluginHost of this configuration. */
const catalogs = new WeakMap<ServerConfig, OperationCatalog>();

export function operationPackages(config?: ServerConfig): readonly RainverPlugin[] {
  return config ? catalogs.get(config)?.packages ?? [] : [];
}

export function operationPackageFacts(config: ServerConfig | undefined, pluginId: string): OperationPackageFacts | undefined {
  return config ? catalogs.get(config)?.facts.get(pluginId) : undefined;
}

export function pluginOperations(config?: ServerConfig): readonly OperationRegistration[] {
  return config ? catalogs.get(config)?.registrations ?? [] : [];
}

export function pluginPolicies(config?: ServerConfig): readonly PolicyActionDefinition[] {
  return config ? catalogs.get(config)?.policies ?? [] : [];
}

/** The installer binds this optional-module policy with its operation catalog. */
export function phdSearchRunAdmissionFor(config: ServerConfig | undefined): typeof phdSearchRunAdmission | undefined {
  return config ? catalogs.get(config)?.admitPhdSearchRun : undefined;
}

export function hasOperationCatalog(config: ServerConfig): boolean {
  return catalogs.has(config);
}

export function registerOperationCatalog(config: ServerConfig, catalog: OperationCatalog): () => void {
  catalogs.set(config, catalog);
  return () => { catalogs.delete(config); };
}
