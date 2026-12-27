import {contentFullReadSql} from '../../access/contentAccessSql.js';
import {contentResourceDefinition} from '../../access/contentAccessRegistry.js';

/** The read gate `readableGoalSources` applies, as SQL: the connection is live and the viewer reads it in full themselves. */
export function goalSourceFullReadSql(sc:string,user:string){
 const definition=contentResourceDefinition('source_connection')!;
 return `${sc}.deleted_at IS NULL AND ${definition.activePredicate?.(sc)??'true'} AND ${contentFullReadSql('source_connection',sc,user,{includeOversight:false})}`;
}

/**
 * A topic's Source as its list shows it to the viewer (`SourceGoalService.list`): read in full by them and belonging to
 * the topic's owner and Project. `sourceExpr` is the connection id; a Channel topic's own Channel must pass it too.
 */
export function goalSourceAvailableSql(goal:string,sourceExpr:string,user:string){
 return `EXISTS (SELECT 1 FROM source_connections avail_sc WHERE avail_sc.id=${sourceExpr} AND avail_sc.space_id=${goal}.space_id
   AND avail_sc.owner_user_id=${goal}.owner_user_id AND avail_sc.project_id IS NOT DISTINCT FROM ${goal}.project_id AND ${goalSourceFullReadSql('avail_sc',user)})`;
}

/** A Channel topic is listed only while its own Channel's Source is available to the viewer (`goalSourceAvailableSql`). */
export function goalChannelAvailableSql(goal:string,user:string){
 return `(${goal}.legacy_channel_id IS NULL OR EXISTS (SELECT 1 FROM source_channels avail_ch WHERE avail_ch.id=${goal}.legacy_channel_id
   AND avail_ch.space_id=${goal}.space_id AND ${goalSourceAvailableSql(goal,'avail_ch.source_connection_id',user)}))`;
}
