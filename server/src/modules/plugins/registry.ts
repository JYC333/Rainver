import type { ServerConfig } from "../../config.js";
import type { OfficialPluginDescriptor } from "@rainver/protocol";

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
