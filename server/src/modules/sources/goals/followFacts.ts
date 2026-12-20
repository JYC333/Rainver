import type {SourceGoalBindingSpec} from '@rainver/protocol';
import {goalSourcePreferenceSql} from './sourcePreferences.js';
import type {Queryable} from '../../routeUtils/common.js';
import {goalCollectionReadableSql,goalItemReadableSql} from './itemVisibility.js';
import {GOAL_MEMBERSHIP_SQL} from './membership.js';
import {channelTopicSql} from '../sourceConnectionScheduler.js';

export type BindingRow={id:string;source_connection_id:string;spec_json:SourceGoalBindingSpec;status:string;failures:number;retry_at:string|null;last_success_at:string|null;fixture_json:{collection_error?:string;repair_block_reason?:string;authority_sha256?:string;confirmed_at?:string}|null};
export interface FollowFacts {
 id: string;
 bindings: BindingRow[];
 latest: LatestCheck[];
 counts: FollowCounts;
 flight: { queued: number; running: number };
 schedule: { next_run_at: string | null; status: string } | null;
 /** A channel topic's collection facts, read from its Channel's own scans (`extraction_jobs`); null for planned topics. */
 channel: ChannelCollectionFacts | null;
}
export type ChannelCollectionFacts = {
 channel_id:string;source_connection_id:string;channel_status:string;fetch_frequency:string;connection_status:string;connection_deleted:boolean;repair_status:string|null;
 queued:number;running:number;
 /** The latest finished scan; `created` counts the items it linked to this Channel that the viewer may read. */
 latest:{status:'succeeded'|'failed';ended_at:string;error:string|null;created:number}|null;
 last_success_at:string|null;
 /** Why the last due slot queued nothing (`channelTopics.ts`), and why the topic is held paused (`schedule_hold`). */
 blocked_reason:string|null;blocked_at:string|null;hold_reason:string|null;
 /** The topic's own Source is excluded for it (sourcePreferences.ts): its due slots queue no scan. */
 excluded?:boolean;
};
type LatestCheck = {binding_id:string;status:string;ended_at:string|null;error:string|null;created:number;changed:number};
type FollowCounts = {total:number;important:number;unjudged:number;not_selected:number;judgment_failed:number;baseline:number;new_publication:number;evidenced_change:number;unknown_freshness:number;changes:number};

/** The same viewer-gated facts feed a single detail and a scoped list.
 * Each lateral aggregate sees just its selected goal and denied Source ids. */
export async function goalFollowFacts(db: Queryable, space: string, inputs: { id: string; unavailable: string[] }[], viewer: string) {
 if (!inputs.length) return new Map<string,FollowFacts>();
 const {rows}=await db.query<FollowFacts>(`
  WITH goals AS (
    SELECT selected.id,selected.space_id,selected.active_version_id,ARRAY(
      SELECT jsonb_array_elements_text(input.unavailable)
    ) AS denied
    FROM jsonb_to_recordset($2::jsonb) input(id varchar, unavailable jsonb)
    JOIN source_goals selected ON selected.space_id=$1 AND selected.id=input.id
  )
  SELECT g.id,
    COALESCE((SELECT jsonb_agg(b ORDER BY b.id) FROM (
          SELECT b.id,b.source_connection_id,b.spec_json,b.status,b.failures,b.retry_at,b.last_success_at,b.fixture_json,(${goalSourcePreferenceSql('b.goal_id','b.source_connection_id')}='excluded') AS excluded
          FROM source_goal_bindings b
          WHERE b.goal_id=g.id AND b.space_id=g.space_id
          AND (g.active_version_id IS NULL OR EXISTS(SELECT 1
          FROM source_goal_versions v
          CROSS JOIN LATERAL jsonb_array_elements(v.plan_json->'sources') s
          WHERE v.id=g.active_version_id AND s->>'source_connection_id'=b.source_connection_id))
    ) b),'[]') AS bindings,
    COALESCE((SELECT jsonb_agg(latest) FROM (
          SELECT DISTINCT ON (s.binding_id) s.binding_id,s.status,COALESCE(s.ended_at,s.started_at) AS ended_at,s.result_json->>'error' AS error,(SELECT count(*)::int
          FROM source_goal_items gi JOIN source_items item ON item.id=gi.source_item_id AND item.space_id=gi.space_id
          WHERE gi.goal_id=s.goal_id AND gi.first_goal_run_id=s.id
          AND ${goalItemReadableSql('item','$3')}
          AND NOT(gi.source_connection_id=ANY(g.denied)))
          AS created,(SELECT count(*)::int
          FROM source_goal_item_changes c JOIN source_items item ON item.id=c.source_item_id AND item.space_id=c.space_id
          WHERE c.goal_id=s.goal_id AND c.goal_run_id=s.id AND c.delivered_at IS NOT NULL
          AND ${goalItemReadableSql('item','$3',true)}
          AND ${goalCollectionReadableSql('c','$3')}
          AND NOT(c.binding_id IN (SELECT id
          FROM source_goal_bindings
          WHERE source_connection_id=ANY(g.denied)))) AS changed
          FROM source_goal_runs s
          WHERE s.goal_id=g.id AND s.space_id=g.space_id AND s.binding_id IS NOT NULL AND s.version_id IS NOT DISTINCT FROM g.active_version_id AND s.status IN ('succeeded','insufficient','failed','interrupted')
          ORDER BY s.binding_id,COALESCE(s.ended_at,s.started_at) DESC
    ) latest),'[]') AS latest,
    to_jsonb(counts) AS counts,
    CASE WHEN flight.queued+flight.running>0 THEN to_jsonb(flight)
         ELSE (SELECT to_jsonb(pending) FROM (
          SELECT count(*) FILTER(WHERE status='pending')::int queued,count(*) FILTER(WHERE status IN ('claimed','running'))::int running
          FROM jobs
          WHERE space_id=g.space_id AND job_type='source_goal_tick' AND payload_json->>'goal_id'=g.id AND status IN ('pending','claimed','running')
         ) pending) END AS flight,
    (SELECT to_jsonb(schedule) FROM (
          SELECT next_run_at,status
          FROM scheduler_tasks
          WHERE task_type='source_goal_tick' AND task_key=g.id
    ) schedule LIMIT 1) AS schedule,
    (SELECT jsonb_build_object('channel_id',ch.id,'source_connection_id',sc.id,'channel_status',ch.status,'fetch_frequency',ch.fetch_frequency,'connection_status',sc.status,
          'connection_deleted',sc.deleted_at IS NOT NULL,'repair_status',sc.repair_status,
          'queued',(SELECT count(*)::int FROM extraction_jobs j WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status='pending'),
          'running',(SELECT count(*)::int FROM extraction_jobs j WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status='running'),
          'latest',(SELECT jsonb_build_object('status',j.status,'ended_at',COALESCE(j.completed_at,j.started_at,j.created_at),'error',j.error_code,
             'created',(SELECT count(*)::int FROM source_channel_item_links link JOIN source_items item ON item.id=link.source_item_id AND item.space_id=link.space_id
               WHERE link.source_channel_id=ch.id AND link.space_id=ch.space_id AND link.status='active' AND item.connection_id=sc.id
                 AND link.matched_at>=COALESCE(j.started_at,j.created_at) AND link.matched_at<=COALESCE(j.completed_at,now())
                 AND ${goalItemReadableSql('item','$3')}))
            FROM extraction_jobs j WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status IN ('succeeded','failed')
            ORDER BY COALESCE(j.completed_at,j.started_at,j.created_at) DESC,j.id DESC LIMIT 1),
          'last_success_at',(SELECT max(COALESCE(j.completed_at,j.created_at)) FROM extraction_jobs j WHERE j.space_id=ch.space_id AND j.job_type='connection_scan' AND j.metadata_json->>'source_channel_id'=ch.id AND j.status='succeeded'),
          'blocked_reason',(SELECT t.metadata_json->>'blocked_reason' FROM scheduler_tasks t WHERE t.task_type='source_goal_tick' AND t.task_key=topic.id),
          'blocked_at',(SELECT t.last_run_at FROM scheduler_tasks t WHERE t.task_type='source_goal_tick' AND t.task_key=topic.id),
          'hold_reason',topic.compatibility_json->'schedule_hold'->>'reason',
          'excluded',${goalSourcePreferenceSql('topic.id','sc.id')}='excluded')
       FROM source_goals topic JOIN source_channels ch ON ch.id=topic.legacy_channel_id AND ch.space_id=topic.space_id
       JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
      WHERE topic.id=g.id AND topic.space_id=g.space_id AND ${channelTopicSql('topic')}) AS channel
  FROM goals g
  CROSS JOIN LATERAL (
          SELECT count(*)::int total,
          count(*) FILTER(WHERE selection_status='important')::int important,
          count(*) FILTER(WHERE selection_status='unjudged')::int unjudged,
          count(*) FILTER(WHERE selection_status='not_selected')::int not_selected,
          count(*) FILTER(WHERE selection_status='judgment_failed')::int judgment_failed,
          count(*) FILTER(WHERE delivery_kind='baseline')::int baseline,
          count(*) FILTER(WHERE delivery_kind='new_publication')::int new_publication,
          count(*) FILTER(WHERE delivery_kind='evidenced_change')::int evidenced_change,
          count(*) FILTER(WHERE delivery_kind='unknown_freshness')::int unknown_freshness,
          (SELECT count(*)::int
          FROM source_goal_item_changes c JOIN source_items changed_item ON changed_item.id=c.source_item_id AND changed_item.space_id=c.space_id
          WHERE c.goal_id=g.id AND c.space_id=g.space_id AND c.delivery_kind='evidenced_change'
          AND ${goalItemReadableSql('changed_item','$3',true)}
          AND ${goalCollectionReadableSql('c','$3')}
          AND NOT(c.binding_id IN (SELECT id
          FROM source_goal_bindings
          WHERE source_connection_id=ANY(g.denied)))) changes
          FROM ${GOAL_MEMBERSHIP_SQL} gi JOIN source_items item ON item.id=gi.source_item_id AND item.space_id=gi.space_id
          WHERE gi.goal_id=g.id AND gi.space_id=g.space_id
          AND ${goalItemReadableSql('item','$3')}
          AND NOT(gi.source_connection_id=ANY(g.denied))
  ) counts
  CROSS JOIN LATERAL (
          SELECT count(*) FILTER(WHERE s.status='queued'
          AND (r.id IS NULL OR r.status='queued'))::int queued,count(*) FILTER(WHERE NOT(s.status='queued'
          AND (r.id IS NULL OR r.status='queued')))::int running
          FROM source_goal_runs s
          LEFT JOIN runs r ON r.id=s.result_json->>'native_run_id' AND r.space_id=s.space_id
          WHERE s.goal_id=g.id AND s.space_id=g.space_id AND s.binding_id IS NOT NULL AND s.status IN ('running','queued','accepted','materializing')
  ) flight`,[space,JSON.stringify(inputs),viewer]);
 return new Map(rows.map(row=>[row.id,row]));
}
