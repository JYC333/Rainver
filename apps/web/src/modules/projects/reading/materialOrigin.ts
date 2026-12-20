import type {ReadingItem} from '@rainver/protocol'

export const MATERIAL_ORIGINS=['following','material','supply'] as const
export type MaterialOrigin=typeof MATERIAL_ORIGINS[number]
export type VisibleReason={key:'project_topic'|'project_material'|'private_link'|'supplied'|'project_digest';by?:string}

/** Why an item is in this Project's one material list, from the list's own fields: a Project topic, Project material,
 * the reader's own private link (shown to them alone), a member's supply (with who supplies it) or a Project
 * recommendation. Never the supplier's topic, Sources or reasons. */
export function visibleReasons(item:Pick<ReadingItem,'topics'|'material_links'|'contributions'>,project:string):VisibleReason[]{
 const out:VisibleReason[]=[]
 if(item.topics.some(topic=>topic.project_id===project))out.push({key:'project_topic'})
 if(item.material_links.some(link=>link.kind!=='private_link'))out.push({key:'project_material'})
 if(item.material_links.some(link=>link.kind==='private_link'))out.push({key:'private_link'})
 const suppliers=[...new Set(item.contributions.filter(c=>c.kind==='project_supply').map(c=>c.supplied_by??'—'))]
 for(const by of suppliers)out.push({key:'supplied',by})
 if(item.contributions.some(c=>c.kind!=='project_supply'))out.push({key:'project_digest'})
 return out
}
