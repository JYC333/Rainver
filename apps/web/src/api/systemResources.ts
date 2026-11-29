import { get, type RequestOptions } from './transport'

export interface SystemResource {
  id: string
  title: string
  maintainer: string
  current_version: string
  general: boolean
  applicable_agent_ids: string[]
  references: { id: string; name: string }[]
}

export interface DataPack extends SystemResource {
  releases: { content_version: string; content_sha256: string; content: string }[]
}

export interface SystemSkill extends SystemResource {
  package_id: string
  releases: { id: string; version: string }[]
}

export interface SystemResources {
  data_packs: DataPack[]
  skills: SystemSkill[]
}

export function listSystemResources(options: RequestOptions, view?: 'skills' | 'choices'): Promise<SystemResources> {
  return get(view ? `/system-resources?view=${view}` : '/system-resources', options)
}

export type SystemResourceOptions = Record<keyof SystemResources, Pick<SystemResource, 'id' | 'title'>[]>

export function listSystemResourceOptions(options: RequestOptions, roleId?: string): Promise<SystemResourceOptions> {
  const query = roleId ? `?role_id=${encodeURIComponent(roleId)}` : ''
  return get(`/system-resources/options${query}`, options)
}
