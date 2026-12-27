import {goalCollectionReadableSql} from '../sources/goals/itemVisibility.js';
import type { ReadingContribution, ReadingItem } from '@rainver/protocol';
import { escapeLikePattern, type Queryable, type SpaceUserIdentity } from '../routeUtils/common.js';
import { contentAccessLevelSql } from '../access/contentAccessSql.js';
import { contentResourceDefinition } from '../access/contentAccessRegistry.js';
import { sourceItemConnectionGateClause, sourceItemDocumentReadableClause } from '../sources/sourceItemAccess.js';
import { readingFamilySql, readingIdentityCtesSql, readingStatusSql, readingVersionCurrentSql } from '../sources/readingIdentity.js';
import { personalMaterialOfReadableClause, projectMaterialRowsSql, projectReadingAudienceClause } from '../sources/readingMaterial.js';
import { GOAL_MEMBERSHIP_SQL } from '../sources/goals/membership.js';
import { projectSupplyRowsSql } from '../informationCenter/repository.js';

const itemAccess = contentResourceDefinition('source_item')!;
export interface ReadingRow {
  material_project_id?:string|null;
  topic_change?:ReadingItem['topic_change'];
  result_provenance?:'agent_provided_unverified'|null;
  key: string; source_item_id: string; source_item_ids: string[]; title: string; source_uri: string | null;
  occurred_at: string | null; summary: string | null; access_level: 'full' | 'summary';
  read_status: 'unread' | 'skimmed' | 'read' | 'discussed'; dismissed: boolean; available_at: string; opened_at?: string;
  contributions: ReadingContribution[]; material_links: ReadingItem['material_links']; topics: ReadingItem['topics'];
}

/**
 * Query all eligible deliveries, then authorize, group, filter and paginate; what a row shows is composed for the page
 * alone. No per-source truncation. Every page re-evaluates live permissions/preferences.
 */
export class ReadingRepository {
  constructor(private readonly db: Queryable) {}
  async rows(identity: SpaceUserIdentity, enabled: string[], input: {
    view: string; limit: number; asOf: string; before?: { at: string; key: string };
    q?: string; projectId?: string; anchorId?: string; topic?: string; topicSelection?: 'important' | 'all';
    /** `oldest` pages from the longest-waiting item forward; the cursor's comparison flips with it. `opened` keeps only
     * material this person opened (any copy of it) and pages by that time; their own state only, inside the same gates. */
    favorite?: 'only'; sort?: 'newest' | 'oldest' | 'opened';
    /** The reader's own private Project links (`projectMaterialRowsSql`'s `privateReader`): only for a result shown
     * to that person alone (their HTTP Reading), never a Project conversation's audience. */
    privateLinks?: boolean;
    /** Live supply grants into `projectId` (`liveProjectSupplyGrantIds`); their items join as `project_supply` deliveries. */
    supplyGrantIds?: string[];
    /** Why the item is in this Project's list: a Project topic, Project material (incl. the reader's private link), or a supply. */
    origin?: 'following' | 'material' | 'supply';
    /** Adds to the fingerprint what may bring a row into the list behind a place that is not one of its own rows (a
     * list merged over Spaces). What only takes a pending row out, reading or dismissing it, is not part of it. */
    bindEntries?: boolean;
  }): Promise<{ rows: ReadingRow[]; total: number; fingerprint: string }> {
    const oldest = input.sort === 'oldest';
    const opened = input.sort === 'opened';
    const pending = input.view === 'pending';
    const onlyFavorites = input.favorite === 'only';
    const { projectId } = input;
    // Only what this read asks for is written into the statement, so parameters are numbered as they are used.
    const values: unknown[] = [];
    const bind = (value: unknown) => `$${values.push(value)}`;
    const space = bind(identity.spaceId), user = bind(identity.userId), asOf = `${bind(input.asOf)}::timestamptz`;
    const project = projectId ? bind(projectId) : null;
    const anchor = input.anchorId ? bind(input.anchorId) : null;
    const topic = input.topic ? bind(input.topic) : null;
    const importantOnly = topic !== null && input.topicSelection === 'important';
    const search = input.q === undefined ? null : bind(`%${escapeLikePattern(input.q)}%`);
    // The Projects this list takes from: its own, or in the personal list the ones the reader opted into.
    const projects = project ? `=${project}` : enabled.length ? `=ANY(${bind(enabled)}::varchar[])` : null;
    const supplied = projectId && input.supplyGrantIds?.length ? projectSupplyRowsSql(bind(input.supplyGrantIds), project!) : null;
    const matches = (...columns: string[]) => columns.map(column => `${column} ILIKE ${search} ESCAPE chr(92)`).join(' OR ');
    // By code point, not the database's collation: a list merged from several Spaces compares keys outside it.
    const byKey = 'key COLLATE "C"';
    const direction = oldest ? 'ASC' : 'DESC';
    // The first copy speaks for its group.
    const copyOrder = "effective_level='full' DESC,kind='personal_digest' DESC NULLS LAST,available_at DESC,id";
    const inView = input.view === 'all' ? 'true' : input.view === 'read' ? "read_status IN ('read','discussed')"
      : pending ? "read_status IN ('unread','skimmed') AND NOT dismissed" : 'false';
    // `item` is qualified: a bare `source_item_id` would be the state's own column.
    const favorite = (item: string) => `EXISTS(SELECT 1 FROM source_item_user_states fs WHERE fs.space_id=${space} AND fs.user_id=${user} AND fs.favorite AND fs.source_item_id=${item})`;
    const title = (goal: string) => `left(COALESCE(NULLIF(${goal}.compatibility_json->>'display_title',''),${goal}.compatibility_json->>'conversation_base_intent',${goal}.intent_json->>'intent',''),200)`;
    // Directly followed collections are reading intake, not fabricated digest
    // recommendations. Eligibility comes only from server-recorded goal
    // membership (source_goal_items, written by the goal materializer from the
    // actual goal/binding/collection, or a channel topic's own Channel links:
    // GOAL_MEMBERSHIP_SQL); model-authored metadata never counts.
    const goalScope = (goal: string, inProjects: string | null) => project ? `${goal}.project_id${inProjects}`
      : `((${goal}.project_id IS NULL AND ${goal}.owner_user_id=${user})${inProjects ? ` OR ${goal}.project_id${inProjects}` : ''})`;
    const followed = input.view === 'all' ? '' : `AND EXISTS (
          SELECT 1 FROM ${GOAL_MEMBERSHIP_SQL} membership
          JOIN source_goals goal ON goal.id=membership.goal_id AND goal.space_id=membership.space_id
          WHERE membership.space_id=i.space_id AND membership.source_item_id=i.id
            AND goal.project_id IS NOT DISTINCT FROM i.project_id AND ${goalScope('goal', projects)})`;

    // A `scoped` row passed the item's own access and its connection's consent, without oversight: `effective_level`
    // tells the rest of that rule, so later gates on the same row ask only what they add to it. The rows stay narrow,
    // as the list is authorized, counted and paged whole; what is shown of an item is read for the page alone.
    const scoped = `SELECT i.id,i.space_id,i.project_id,i.owner_user_id,i.visibility,i.access_level,i.connection_id,i.first_seen_at,i.created_at,
          i.canonical_uri,i.reading_initial_hash,i.reading_body_hash,i.reading_body_revision,i.reading_body_changed_at${search ? ',i.title,i.source_uri,i.source_domain,i.excerpt' : ''},
          ${readingFamilySql('i')} AS family_key,${contentAccessLevelSql({ definition: itemAccess, alias: 'i', userExpr: user, includeOversight: false })} AS effective_level
        FROM ${anchor ? 'base_items' : 'source_items'} i
        WHERE i.space_id=${space} AND i.deleted_at IS NULL AND ${sourceItemDocumentReadableClause('i', user, { includeOversight: false })}`;
    const searched = (summary: string) => !search ? '' : `,COALESCE(${matches('i.title', 'i.source_domain', ...(summary ? [summary] : []))}
          OR (i.effective_level='full' AND (${matches('i.source_uri', 'i.excerpt')})),false) AS search_match`;
    const annotation = search ? 'LEFT JOIN source_item_annotations a ON a.space_id=i.space_id AND a.source_item_id=i.id' : '';
    const copy = 'i.reading_key,i.id,i.project_id,i.effective_level';

    // One aggregation of narrow facts by reading key, instead of joining the groups with their states and topics:
    // PostgreSQL cannot estimate these relations, and a wrong guess would scan one of them for each group.
    const facts: Array<{ from: 'authorized' | 'states' | 'topic_links' | 'openings'; name: string; type: string; value: string; keep: string }> = [
      { from: 'authorized', name: 'available_at', type: 'timestamptz', value: 'available_at', keep: 'min(available_at)' },
      { from: 'states', name: 'read_status', type: 'text', value: 'read_status', keep: "COALESCE(max(read_status),'unread')" },
      { from: 'states', name: 'dismissed', type: 'boolean', value: 'dismissed', keep: 'COALESCE(bool_or(dismissed),false)' },
    ];
    const wanted: string[] = [];
    const want = (from: 'authorized' | 'topic_links', name: string, value: string) => {
      facts.push({ from, name, type: 'boolean', value, keep: `COALESCE(bool_or(${name}),false)` });
      wanted.push(name);
    };
    if (search) want('authorized', 'search_match', 'search_match');
    if (anchor) want('authorized', 'anchored', `id=${anchor}`);
    if (input.origin === 'supply') want('authorized', 'of_origin', "COALESCE(kind='project_supply',false)");
    if (input.origin === 'material') want('authorized', 'of_origin', project ? 'kind IS NULL' : 'false');
    if (input.origin === 'following') want('topic_links', 'of_origin', 'true');
    if (topic) want('topic_links', 'of_topic', `goal_id=${topic}${importantOnly ? " AND selection_status='important'" : ''}`);
    if (onlyFavorites) facts.push({ from: 'authorized', name: 'full_copy', type: 'varchar', value: "CASE WHEN effective_level='full' THEN id END",
      keep: `(array_agg(full_copy ORDER BY of_digest DESC NULLS LAST,available_at DESC,full_copy) FILTER (WHERE full_copy IS NOT NULL))[1]` },
    { from: 'authorized', name: 'of_digest', type: 'boolean', value: "kind='personal_digest'", keep: 'bool_or(of_digest)' });
    if (opened) facts.push({ from: 'openings', name: 'opened_at', type: 'timestamptz', value: 'opened_at', keep: 'max(opened_at)' });
    if (input.bindEntries && pending) for (const name of ['set_unread', 'undismissed']) facts.push({ from: 'states', name, type: 'boolean', value: name, keep: `COALESCE(bool_or(${name}),false)` });
    const parts = [...new Set(facts.map(fact => fact.from))].map(from => `SELECT reading_key,${facts.map(fact => `${fact.from === from ? `(${fact.value})` : 'NULL'}::${fact.type} AS ${fact.name}`).join(',')} FROM ${from}`);
    const favoriteGroup = onlyFavorites ? ` AND ${favorite('groups.full_copy')}` : '', favoriteChange = onlyFavorites ? ` AND ${favorite('change_deliveries.source_item_id')}` : '';

    // Every row the filters take, by key and place. For the pending view whatever its reading state is, and apart from
    // that the rows given back to it: set to unread since the list began, or with a dismissal undone.
    const entries = !input.bindEntries ? '' : ` || (SELECT md5(COALESCE(string_agg(q.key || '@' || q.available_at::text,',' ORDER BY q.key),'')) FROM ${pending
      ? `(SELECT key,available_at FROM groups WHERE ${search ? 'search_match' : 'true'}${favoriteGroup} UNION ALL SELECT key,available_at FROM change_deliveries WHERE true${favoriteChange})` : 'queue'} q)${pending ? `
        || (SELECT md5(COALESCE(string_agg(key || ':' || set_unread::text || ':' || undismissed::text,',' ORDER BY key),'')) FROM groups WHERE set_unread OR undismissed)` : ''}`;
    const result = await this.db.query<{ payload: { rows: ReadingRow[]; total: number; fingerprint: string } }>(`
      WITH ${anchor ? `anchor AS (SELECT id,canonical_uri FROM source_items WHERE space_id=${space} AND id=${anchor}),
      base_items AS (
        SELECT i.* FROM source_items i WHERE i.space_id=${space} AND i.id=${anchor}
        UNION ALL
        SELECT i.* FROM anchor a JOIN source_items i ON i.space_id=${space} AND i.canonical_uri=a.canonical_uri AND i.id<>a.id
      ), ` : ''}scoped AS MATERIALIZED (
        ${scoped}
      ), ${readingIdentityCtesSql('scoped', 'members')}, states AS MATERIALIZED (
        SELECT DISTINCT ON(m.reading_key) m.reading_key,${readingStatusSql('m', 'us')} AS read_status,
          COALESCE((us.progress_json->>'reading_dismissed')::boolean,false) AS dismissed,
          us.read_status='unread' AND COALESCE((us.progress_json->>'reading_state_at')::timestamptz>${asOf},false) AS set_unread,
          COALESCE(NOT (us.progress_json->>'reading_dismissed')::boolean,false) AS undismissed
        FROM members m JOIN source_item_user_states us ON us.space_id=m.space_id AND us.source_item_id=m.id AND us.user_id=${user}
        WHERE ${readingVersionCurrentSql('m', 'us')}
        ORDER BY m.reading_key,(us.progress_json->>'reading_state_at')::timestamptz DESC NULLS LAST,
          us.read_status IN ('read','discussed') DESC,us.updated_at DESC,us.id DESC
      )${projects ? `, readable_projects AS MATERIALIZED (
        SELECT p.id,p.name FROM access_projects(${user}) mine JOIN projects p ON p.id=mine.project_id AND p.space_id=mine.space_id
        WHERE mine.space_id=${space} AND mine.project_id${projects}
      )` : ''}${project ? `, material_rows AS MATERIALIZED (${projectMaterialRowsSql(space, project, input.privateLinks ? user : undefined)})` : ''}, deliveries AS (
        SELECT di.source_item_id,di.id AS delivery_id,
          CASE WHEN dg.digest_type='personal' THEN 'personal_digest' ELSE 'project_digest' END AS kind,
          dg.project_id,dg.id AS digest_id,dg.digest_date,dg.timezone,dg.generated_at AS available_at,
          di.position,di.section,di.rationale,di.provenance_json->>'summary' AS frozen_summary
        FROM information_digests dg JOIN information_digest_items di ON di.space_id=dg.space_id AND di.digest_id=dg.id
        WHERE dg.space_id=${space} AND dg.status IN ('ready','empty') AND dg.generated_at <= ${asOf}
          AND (${[...(project ? [] : [`(dg.digest_type='personal' AND dg.owner_user_id=${user})`]), ...(projects ? [`(dg.digest_type='project' AND dg.project_id${projects})`] : [])].join(' OR ')})
        ${projects ? `UNION ALL
        SELECT recommendation->>'id', op.id || ':' || (recommendation->>'id'),'project_initial',op.project_id,
          NULL::varchar,NULL::varchar,NULL::varchar,(op.progress_json->>'as_of')::timestamptz,
          ordinal::integer,NULL::varchar,recommendation->>'reason',recommendation->>'summary'
        FROM project_operations op
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(op.progress_json->'recommendations','[]')) WITH ORDINALITY AS saved(recommendation,ordinal)
        WHERE op.space_id=${space} AND op.status='completed' AND op.progress_json->>'purpose'='information_monitoring'
          AND COALESCE(op.progress_json->>'run_kind','initial')='initial'
          AND op.progress_json ? 'as_of' AND (op.progress_json->>'as_of')::timestamptz <= ${asOf}
          AND op.project_id${projects}
          AND op.progress_json->'recommendation_ids' ? (recommendation->>'id')` : ''}
      ), authorized AS MATERIALIZED (
        -- One row for each copy and reason; a row without a kind is the copy itself, as Library or Project material.
        SELECT ${copy},delivery.delivery_id,delivery.kind,delivery.project_id AS delivery_project_id,${projects ? 'p.name' : 'NULL::varchar'} AS project_name,
          delivery.digest_id,delivery.digest_date,delivery.timezone,delivery.available_at,delivery.position,delivery.section,
          delivery.rationale,delivery.frozen_summary,NULL::text AS supplied_by${searched('COALESCE(delivery.frozen_summary,a.summary)')}
        FROM deliveries delivery JOIN members i ON i.id=delivery.source_item_id ${annotation}
        ${projects ? `LEFT JOIN readable_projects p ON p.id=delivery.project_id
        WHERE delivery.project_id IS NULL OR (p.id IS NOT NULL AND i.effective_level='full' AND ${sourceItemConnectionGateClause('i', user, false)}
          AND ${projectReadingAudienceClause('i', 'delivery.project_id')})` : ''}
        UNION ALL
        SELECT ${copy},NULL::text,NULL::text,NULL::varchar,NULL::varchar,
          NULL::varchar,NULL::varchar,NULL::varchar,i.first_seen_at,0,NULL::varchar,NULL::text,NULL::text,NULL::text${searched('a.summary')}
        FROM members i ${annotation}
        WHERE i.first_seen_at <= ${asOf} AND i.created_at <= ${asOf} ${followed}
          AND ${project ? 'i.id IN (SELECT source_item_id FROM material_rows) AND EXISTS (SELECT 1 FROM readable_projects)' : personalMaterialOfReadableClause('i', user)}
        ${supplied ? `UNION ALL
        -- Same-Space supply into this Project: pointers re-checked live (grant, owner rights, shareable Source, every
        -- Project reader reads the item). It carries no reason or summary, so it never unlocks more than title,
        -- address and time; the viewer's own gates still decide the item's access level.
        SELECT ${copy},'supply:'||supply.grant_id,'project_supply',p.id,p.name,NULL::varchar,NULL::varchar,NULL::varchar,
          supply.collected_at,0,NULL::varchar,NULL::text,NULL::text,supply.supplied_by${searched('')}
        FROM (${supplied}) supply JOIN members i ON i.id=supply.source_item_id CROSS JOIN readable_projects p
        WHERE supply.collected_at <= ${asOf}` : ''}
      ), visible_topic_goals AS MATERIALIZED (
        -- Same visibility/scope as the topic links. Reuse it for main Reading
        -- arrival projection rather than scanning other people's collections.
        SELECT tg.* FROM source_goals tg WHERE tg.space_id=${space} AND tg.status<>'deleted'
          AND ${goalScope('tg', projects && ' IN (SELECT id FROM readable_projects)')}
      ), topic_collections AS MATERIALIZED (
        -- What brought an item in: each binding's latest finished collection (membership, never publication/observation
        -- time or model labels), and each delivered change. Both are behind their collecting Source's gate.
        SELECT c.* FROM (
          (SELECT DISTINCT ON (r.binding_id) r.id AS goal_run_id,NULL::varchar AS change_id,r.space_id,r.goal_id,r.binding_id,r.status,r.started_at AS detected_at
          FROM source_goal_runs r JOIN visible_topic_goals vg ON vg.id=r.goal_id AND vg.space_id=r.space_id
          WHERE ${topic ? `r.goal_id=${topic} AND ` : ''}r.binding_id IS NOT NULL
            AND r.ended_at IS NOT NULL AND r.ended_at<=${asOf}
            AND r.status NOT IN ('queued','running','accepted','materializing')
          ORDER BY r.binding_id,r.started_at DESC,r.id DESC)
          UNION ALL
          SELECT NULL,d.id,d.space_id,d.goal_id,d.binding_id,NULL,d.detected_at
          FROM source_goal_item_changes d JOIN visible_topic_goals vg ON vg.id=d.goal_id
          WHERE d.space_id=${space} AND d.delivered_at IS NOT NULL AND d.delivered_at<=${asOf}${topic ? ` AND d.goal_id=${topic}` : ''}
        ) c WHERE ${goalCollectionReadableSql('c', user)}
      ), topic_links AS MATERIALIZED (
        -- Only goals the viewer may see in this Reading scope; one row per
        -- reading key and goal, keeping the strongest selection of its members.
        SELECT DISTINCT ON (a.reading_key,membership.goal_id) a.reading_key,membership.goal_id,
          membership.selection_status,CASE WHEN a.effective_level='full' THEN membership.selection_reason END AS selection_reason,membership.judged_by,membership.delivery_kind,
          COALESCE(a.effective_level='full' AND latest.goal_run_id=membership.first_goal_run_id AND latest.status IN ('succeeded','insufficient'),false) AS new_in_latest_collection,CASE WHEN a.effective_level='full' THEN membership.change_evidence_url END AS change_evidence_url,
          ${title('tg')} AS title,tg.project_id
        FROM authorized a
        JOIN ${GOAL_MEMBERSHIP_SQL} membership ON membership.space_id=${space} AND membership.source_item_id=a.id
        JOIN visible_topic_goals tg ON tg.id=membership.goal_id AND tg.space_id=membership.space_id
        LEFT JOIN topic_collections latest ON latest.change_id IS NULL AND latest.binding_id=membership.binding_id AND latest.goal_id=membership.goal_id AND latest.space_id=membership.space_id
        ORDER BY a.reading_key,membership.goal_id,
          CASE membership.selection_status WHEN 'important' THEN 0 WHEN 'unjudged' THEN 1 WHEN 'judgment_failed' THEN 2 ELSE 3 END
      ), change_deliveries AS MATERIALIZED (
        SELECT c.id,i.id AS source_item_id,c.delivered_at AS available_at,'topic-change:'||c.id AS key,
         COALESCE(cs.read_status,'unread') AS read_status,COALESCE(cs.dismissed,0)=1 AS dismissed,
         jsonb_build_object('key','topic-change:'||c.id,'source_item_id',i.id,'source_item_ids',jsonb_build_array(i.id),'material_project_id',i.project_id,
          'title',i.title,'source_uri',i.source_uri,'occurred_at',i.occurred_at,'summary',NULL,'access_level','full',
          'result_provenance',i.metadata_json->>'result_provenance','available_at',c.delivered_at,'contributions','[]'::jsonb,'material_links','[]'::jsonb,
          'topic_change',jsonb_build_object('id',c.id,'goal_id',g.id,'kind',c.change_kind,'evidence_url',c.evidence_url),
          'topics',jsonb_build_array(jsonb_build_object('goal_id',g.id,'project_id',g.project_id,'title',${title('g')},
           'selection_status',CASE WHEN gi.selection_source='owner_feedback' THEN gi.selection_status ELSE c.selection_status END,
           'selection_reason',CASE WHEN gi.selection_source='owner_feedback' THEN gi.selection_reason ELSE c.selection_reason END,
           'judged_by',CASE WHEN gi.selection_source='owner_feedback' THEN gi.judged_by ELSE c.judged_by END,'delivery_kind','evidenced_change','change_evidence_url',c.evidence_url))) AS payload
        FROM topic_collections collected JOIN source_goal_item_changes c ON c.id=collected.change_id JOIN visible_topic_goals g ON g.id=c.goal_id
        JOIN members m ON m.id=c.source_item_id AND m.effective_level='full'
        JOIN source_items i ON i.id=m.id
        JOIN source_goal_items gi ON gi.goal_id=c.goal_id AND gi.source_item_id=c.source_item_id
        LEFT JOIN source_goal_change_user_states cs ON cs.change_id=c.id AND cs.space_id=c.space_id AND cs.user_id=${user}
        WHERE collected.change_id IS NOT NULL ${anchor ? `AND i.id=${anchor}` : ''} ${search ? `AND (${matches('i.title', 'i.source_uri')})` : ''}
         ${importantOnly ? "AND (CASE WHEN gi.selection_source='owner_feedback' THEN gi.selection_status ELSE c.selection_status END)='important'" : ''}
         ${input.origin && input.origin !== 'following' ? 'AND false' : ''}
      )${opened ? `, openings AS (
        SELECT a.reading_key,os.last_opened_at AS opened_at FROM authorized a JOIN source_item_user_states os ON os.space_id=${space} AND os.user_id=${user} AND os.source_item_id=a.id
      )` : ''}, groups AS (
        SELECT reading_key AS key,${facts.map(fact => `${fact.keep} AS ${fact.name}`).join(',')}
        FROM (${parts.join('\n          UNION ALL ')}) facts GROUP BY reading_key HAVING min(available_at) IS NOT NULL
      ), queue AS (
        SELECT key,available_at,read_status,dismissed${opened ? ',opened_at' : ''} FROM groups
         WHERE ${[inView, ...wanted].join(' AND ')}${favoriteGroup}
        UNION ALL
        SELECT key,available_at,read_status,dismissed${opened ? ',NULL::timestamptz' : ''} FROM change_deliveries WHERE ${inView}${favoriteChange}
      ), placed AS MATERIALIZED (
        SELECT key,${opened ? 'opened_at' : 'available_at'} AS place,read_status,dismissed FROM queue${opened ? ' WHERE opened_at IS NOT NULL' : ''}
      ), paged AS MATERIALIZED (
        SELECT * FROM placed ${input.before ? `WHERE (place,${byKey})${oldest ? '>' : '<'}(${bind(input.before.at)}::timestamptz,${bind(input.before.key)}::text)` : ''}
        ORDER BY place ${direction},${byKey} ${direction} LIMIT ${bind(input.limit)}
      ), page_copies AS MATERIALIZED (
        SELECT a.*,i.title,i.source_uri,i.canonical_uri,i.occurred_at,i.metadata_json,
          CASE WHEN a.kind IS DISTINCT FROM 'project_supply' THEN COALESCE(a.frozen_summary,note.summary) END AS reading_summary
        FROM authorized a JOIN source_items i ON i.id=a.id LEFT JOIN source_item_annotations note ON note.space_id=i.space_id AND note.source_item_id=i.id
        WHERE a.reading_key IN (SELECT key FROM paged)
      ), grouped AS MATERIALIZED (
        SELECT reading_key AS key,min(available_at) AS available_at,
          (array_agg(id ORDER BY ${copyOrder}))[1] AS source_item_id,
          array_agg(DISTINCT id ORDER BY id) AS source_item_ids,
          (array_agg(CASE WHEN effective_level='full' THEN project_id END ORDER BY ${copyOrder}))[1] AS material_project_id,
          CASE WHEN bool_or(metadata_json->>'result_provenance'='agent_provided_unverified') THEN 'agent_provided_unverified' ELSE NULL END AS result_provenance,
          (array_agg(title ORDER BY ${copyOrder}))[1] AS title,
          (array_agg(CASE WHEN effective_level='full' THEN COALESCE(source_uri,CASE WHEN metadata_json ? 'page_change' THEN metadata_json->>'page_uri' END) END ORDER BY ${copyOrder}))[1] AS full_source_uri,
          -- A supply's address is one of its permitted fields, also for a copy the viewer reads only in summary.
          (array_agg(COALESCE(canonical_uri,source_uri) ORDER BY available_at DESC,id) FILTER (WHERE kind='project_supply'))[1] AS supplied_uri,
          (array_agg(occurred_at ORDER BY ${copyOrder}))[1] AS occurred_at,
          (array_agg(effective_level ORDER BY ${copyOrder}))[1] AS access_level,
          (array_agg(reading_summary ORDER BY available_at DESC,id,delivery_id) FILTER (WHERE kind IS DISTINCT FROM 'project_supply'))[1] AS summary,
          COALESCE(jsonb_agg(jsonb_build_object('delivery_id',delivery_id,'source_item_id',id,'kind',kind,
            'project_id',delivery_project_id,'project_name',project_name,'digest_id',digest_id,'digest_date',digest_date,
            'timezone',timezone,'available_at',available_at,'position',position,'section',section,'summary',reading_summary,'rationale',rationale)
            || CASE WHEN kind='project_supply' THEN jsonb_build_object('supplied_by',supplied_by) ELSE '{}'::jsonb END
            ORDER BY available_at DESC,delivery_id) FILTER(WHERE delivery_id IS NOT NULL),'[]') AS contributions
        FROM page_copies GROUP BY reading_key
      )${project ? `, page_links AS MATERIALIZED (
        SELECT c.reading_key,jsonb_agg(DISTINCT jsonb_build_object('source_item_id',r.source_item_id,'kind',r.kind,'reference_id',r.reference_id,'project_id',r.project_id)) AS material_links
        FROM page_copies c JOIN material_rows r ON r.source_item_id=c.id WHERE c.kind IS NULL GROUP BY c.reading_key
      )` : ''}, page_topics AS MATERIALIZED (
        SELECT reading_key,jsonb_agg(jsonb_build_object('goal_id',goal_id,'project_id',project_id,'title',title,'selection_status',selection_status,'selection_reason',selection_reason,'judged_by',judged_by,'delivery_kind',delivery_kind,'change_evidence_url',change_evidence_url) || CASE WHEN new_in_latest_collection THEN '{"new_in_latest_collection":true}'::jsonb ELSE '{}'::jsonb END ORDER BY goal_id) AS topics
        FROM topic_links WHERE reading_key IN (SELECT key FROM paged) GROUP BY reading_key
      ), shown AS (
        SELECT p.key,p.place,(to_jsonb(g)-'full_source_uri'-'supplied_uri')
          || jsonb_build_object('source_uri',COALESCE(g.full_source_uri,g.supplied_uri),'read_status',p.read_status,'dismissed',p.dismissed,
            'material_links',${project ? `COALESCE(l.material_links,'[]'::jsonb)` : "'[]'::jsonb"},'topics',COALESCE(t.topics,'[]'::jsonb),
            'favorite',g.access_level='full' AND ${favorite('g.source_item_id')}${opened ? ",'opened_at',p.place" : ''}) AS item
        FROM paged p JOIN grouped g ON g.key=p.key
        ${project ? 'LEFT JOIN page_links l ON l.reading_key=p.key' : ''} LEFT JOIN page_topics t ON t.reading_key=p.key
        UNION ALL
        SELECT p.key,p.place,c.payload || jsonb_build_object('read_status',c.read_status,'dismissed',c.dismissed,'favorite',${favorite('c.source_item_id')})
        FROM paged p JOIN change_deliveries c ON c.key=p.key
      ) SELECT jsonb_build_object('fingerprint',(SELECT md5(COALESCE(string_agg(reading_key || ':' || id || ':' || COALESCE(delivery_id,'') || ':' || effective_level,',' ORDER BY reading_key,id,delivery_id),'')) FROM authorized) || (SELECT md5(COALESCE(string_agg(reading_key || ':' || goal_id,',' ORDER BY reading_key,goal_id),'')) FROM topic_links) || (SELECT md5(COALESCE(string_agg(id || ':' || read_status || ':' || dismissed::text,',' ORDER BY id),'')) FROM change_deliveries)${entries},'total',(SELECT count(*) FROM placed),'rows',COALESCE((SELECT jsonb_agg(item ORDER BY place ${direction},${byKey} ${direction}) FROM shown),'[]')) AS payload
    `, values);
    return result.rows[0]!.payload;
  }
}
