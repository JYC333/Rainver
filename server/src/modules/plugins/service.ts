import type { ServerConfig } from "../../config.js";
import type {
  OfficialPluginDescriptor,
  OfficialPluginEffectiveState,
  OfficialPluginListItem,
  OfficialPluginEffectiveMap,
  OfficialPluginSpacesEffectiveResponse,
} from "@rainver/protocol";
import { listReadableSpaces } from "../access/readableSpaces.js";
import type { Queryable } from "../routeUtils/common.js";
import { getOfficialPlugin, listOfficialPlugins,operationPluginPending,operationContract } from "./registry.js";
import {
  pluginRepository,
  type PluginEnablementRow,
  type PluginInstallRow,
} from "./repository.js";
import { HttpError } from "../routeUtils/common.js";

function contractReady(descriptor:OfficialPluginDescriptor,install:PluginInstallRow|null,expected?:string){
  return !!install
    && install.installed_version === descriptor.version
    && install.manifest_json?.operation_api === 1
    && install.manifest_json.operation_contract === expected;
}
function rowToEffective(
  descriptor: OfficialPluginDescriptor,
  row: PluginEnablementRow | null,
  install: PluginInstallRow | null,
  pending=false,
  expected?:string,
): OfficialPluginEffectiveState {
  const ready=contractReady(descriptor,install,expected);
  const installed = install?.status === "active" && (install.lifecycle_state??"installed")==="installed"&&!pending&&ready;
  const lifecycle = {
    lifecycle_state: pending ? "pending_dependency"
      : !ready && install ? "migration_pending"
      : install?.lifecycle_state ?? "registered",
    lifecycle_error: install?.lifecycle_error ?? null,
  } as const;
  if (!row) {
    return {
      ...lifecycle,
      plugin_id: descriptor.id,
      installed,
      install_status: install?.status ?? null,
      installed_version: install?.installed_version ?? null,
      has_row: false,
      enabled: installed && descriptor.default_enabled,
      visible: descriptor.default_visible,
      settings: { ...descriptor.settings_defaults },
    };
  }
  return {
    ...lifecycle,
    plugin_id: descriptor.id,
    installed,
    install_status: install?.status ?? null,
    installed_version: install?.installed_version ?? null,
    has_row: true,
    enabled: installed && row.enabled,
    visible: row.visible,
    settings: { ...descriptor.settings_defaults, ...row.settings_json },
    enabled_at: row.enabled_at?.toISOString() ?? null,
    enabled_by_user_id: row.enabled_by_user_id ?? null,
    disabled_at: row.disabled_at?.toISOString() ?? null,
    disabled_by_user_id: row.disabled_by_user_id ?? null,
    updated_at: row.updated_at?.toISOString() ?? null,
  };
}

/** Resolve the DB keys for a plugin based on its scope.
 * scope=space  → (spaceId, null)
 * scope=user   → (null, userId)
 */
function scopeKeys(
  descriptor: OfficialPluginDescriptor,
  spaceId: string,
  userId: string,
): { scopeSpaceId: string | null; scopeUserId: string | null } {
  if (descriptor.scope === "user") {
    return { scopeSpaceId: null, scopeUserId: userId };
  }
  return { scopeSpaceId: spaceId, scopeUserId: null };
}

function rowMatchesDescriptor(
  descriptor: OfficialPluginDescriptor,
  row: PluginEnablementRow,
): boolean {
  if (descriptor.scope === "user") {
    return row.space_id === null && row.user_id !== null;
  }
  return row.space_id !== null && row.user_id === null;
}

/** Every official plugin with its state in one Space, from rows that may hold several Spaces' own. */
function pluginsIn(
  config: ServerConfig,
  spaceId: string,
  rows: readonly PluginEnablementRow[],
  installs: readonly PluginInstallRow[],
): OfficialPluginListItem[] {
  return listOfficialPlugins(config).map((d) => ({
    descriptor: d,
    effective: rowToEffective(
      d,
      rows.find((row) => row.plugin_id === d.id && rowMatchesDescriptor(d, row) && (row.space_id === null || row.space_id === spaceId)) ?? null,
      installs.find((install) => install.plugin_id === d.id) ?? null,
      operationPluginPending(d.id, config), operationContract(d.id, config),
    ),
  }));
}

const effectiveMap = (items: readonly OfficialPluginListItem[]): OfficialPluginEffectiveMap =>
  Object.fromEntries(items.map(item => [item.descriptor.id, item.effective]));

interface PluginServiceContext {
  config: ServerConfig;
  listPlugins(db: Queryable, spaceId: string, userId: string): Promise<OfficialPluginListItem[]>;
}

export const pluginService = {
  async listPlugins(
    this: PluginServiceContext,
    db: Queryable,
    spaceId: string,
    userId: string,
  ): Promise<OfficialPluginListItem[]> {
    const rows = await pluginRepository.findAllForContext(db, [spaceId], userId);
    return pluginsIn(this.config, spaceId, rows, await pluginRepository.findAllInstalls(db));
  },

  async getEffectiveMap(
    this: PluginServiceContext,
    db: Queryable,
    spaceId: string,
    userId: string,
  ): Promise<OfficialPluginEffectiveMap> {
    return effectiveMap(await this.listPlugins(db, spaceId, userId));
  },

  /** {@link getEffectiveMap} of every Space the person is an active member of, read once for all of them. */
  async getEffectiveMaps(this: PluginServiceContext, db: Queryable, userId: string): Promise<OfficialPluginSpacesEffectiveResponse> {
    const spaceIds = (await listReadableSpaces(db, userId)).map(space => space.id);
    const rows = await pluginRepository.findAllForContext(db, spaceIds, userId);
    const installs = await pluginRepository.findAllInstalls(db);
    return { spaces: spaceIds.map(space_id => ({ space_id, plugins: effectiveMap(pluginsIn(this.config, space_id, rows, installs)) })) };
  },

  async getPlugin(
    this: PluginServiceContext,
    db: Queryable,
    pluginId: string,
    spaceId: string,
    userId: string,
  ): Promise<OfficialPluginListItem> {
    const descriptor = getOfficialPlugin(pluginId,this.config);
    if (!descriptor) {
      throw new HttpError(404, `Plugin not found: ${pluginId}`);
    }
    const { scopeSpaceId, scopeUserId } = scopeKeys(descriptor, spaceId, userId);
    const row = await pluginRepository.findEnablement(db, pluginId, scopeSpaceId, scopeUserId);
    const install = await pluginRepository.findInstall(db, pluginId);
    return { descriptor, effective: rowToEffective(descriptor, row, install,operationPluginPending(pluginId,this.config),operationContract(pluginId,this.config)) };
  },

  async enablePlugin(
    this: PluginServiceContext,
    db: Queryable,
    pluginId: string,
    spaceId: string,
    userId: string,
    opts: { settings?: Record<string, unknown> },
  ): Promise<OfficialPluginListItem> {
    const descriptor = getOfficialPlugin(pluginId,this.config);
    if (!descriptor) {
      throw new HttpError(404, `Plugin not found: ${pluginId}`);
    }
    const install = await pluginRepository.findInstall(db, pluginId);
    if (install?.status !== "active"||(install.lifecycle_state??"installed")!=="installed"||!contractReady(descriptor,install,operationContract(pluginId,this.config))) {
      throw new HttpError(409, `Plugin is not installed: ${pluginId}`);
    }
    const { scopeSpaceId, scopeUserId } = scopeKeys(descriptor, spaceId, userId);
    const row = await pluginRepository.upsertEnablement(db, {
      spaceId: scopeSpaceId,
      userId: scopeUserId,
      pluginId,
      enabled: true,
      settings: opts.settings,
      actorUserId: userId,
    });
    return { descriptor, effective: rowToEffective(descriptor, row, install,operationPluginPending(pluginId,this.config),operationContract(pluginId,this.config)) };
  },

  async disablePlugin(
    this: PluginServiceContext,
    db: Queryable,
    pluginId: string,
    spaceId: string,
    userId: string,
  ): Promise<OfficialPluginListItem> {
    const descriptor = getOfficialPlugin(pluginId,this.config);
    if (!descriptor) {
      throw new HttpError(404, `Plugin not found: ${pluginId}`);
    }
    const { scopeSpaceId, scopeUserId } = scopeKeys(descriptor, spaceId, userId);
    const row = await pluginRepository.upsertEnablement(db, {
      spaceId: scopeSpaceId,
      userId: scopeUserId,
      pluginId,
      enabled: false,
      actorUserId: userId,
    });
    const install = await pluginRepository.findInstall(db, pluginId);
    return { descriptor, effective: rowToEffective(descriptor, row, install,operationPluginPending(pluginId,this.config),operationContract(pluginId,this.config)) };
  },

  async patchSettings(
    this: PluginServiceContext,
    db: Queryable,
    pluginId: string,
    spaceId: string,
    userId: string,
    settings: Record<string, unknown>,
  ): Promise<OfficialPluginListItem> {
    const descriptor = getOfficialPlugin(pluginId,this.config);
    if (!descriptor) {
      throw new HttpError(404, `Plugin not found: ${pluginId}`);
    }
    const { scopeSpaceId, scopeUserId } = scopeKeys(descriptor, spaceId, userId);

    const row = await pluginRepository.patchSettings(db, {
      spaceId: scopeSpaceId,
      userId: scopeUserId,
      pluginId,
      settings,
      defaultEnabled: descriptor.default_enabled,
      actorUserId: userId,
    });

    const install = await pluginRepository.findInstall(db, pluginId);
    return { descriptor, effective: rowToEffective(descriptor, row, install,operationPluginPending(pluginId,this.config),operationContract(pluginId,this.config)) };
  },

  /** Check whether a plugin is enabled for the given space/user. Used by guards. */
  async isEnabled(
    this: PluginServiceContext,
    db: Queryable,
    pluginId: string,
    spaceId: string,
    userId: string | null,
  ): Promise<{ exists: boolean; installed: boolean; enabled: boolean }> {
    const descriptor = getOfficialPlugin(pluginId,this.config);
    if (!descriptor) return { exists: false, installed: false, enabled: false };

    // User-scoped plugins require a concrete userId — fail closed when absent.
    if (descriptor.scope === "user" && !userId) {
      return { exists: true, installed: false, enabled: false };
    }

    const install = await pluginRepository.findInstall(db, pluginId);
    const installed=install?.status==='active'&&(install.lifecycle_state??'installed')==='installed'&&!operationPluginPending(pluginId,this.config)&&contractReady(descriptor,install,operationContract(pluginId,this.config));
    if (!installed) return { exists: true, installed: false, enabled: false };

    const { scopeSpaceId, scopeUserId } = scopeKeys(descriptor, spaceId, userId ?? "");
    const row = await pluginRepository.findEnablement(db, pluginId, scopeSpaceId, scopeUserId);
    if (!row) return { exists: true, installed, enabled: descriptor.default_enabled };
    return { exists: true, installed, enabled: row.enabled };
  },
};

/** Config-local view of the registered operation package descriptors. */
export function pluginServiceFor(config: ServerConfig) {
  return { ...pluginService, config };
}
