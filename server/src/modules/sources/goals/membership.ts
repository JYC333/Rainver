import {channelTopicSql} from '../sourceConnectionScheduler.js';

/**
 * Goal ↔ SourceItem membership as every topic reader sees it, one relation with the columns of `source_goal_items`:
 *
 * - a planned topic's members are its `source_goal_items` rows, written by the goal materializer;
 * - a channel topic (`isChannelTopic`: collected by its Channel's own connector, no plan) has no such rows; its members
 *   are the items its Channel actually collected (`source_channel_item_links`, active), on that Channel's own
 *   connection, while the connection is still the topic owner's, in the topic's Project. Another Channel of the same
 *   Source never contributes, and nothing is copied: these rows are read, never stored.
 *
 * A channel member's `associated_at` is when its Channel first collected it (the link's creation), like a planned
 * topic's first association: a rescan that matches it again moves `matched_at` but is not a new collection.
 *
 * A channel member carries no judgment: `unjudged` with no reason or judge, `unknown_freshness` (publication freshness
 * is never inferred from collection time), and no binding, version or collection audit. Callers still apply their own
 * viewer gates (`goalVisibleSql`, `goalItemReadableSql`, consent and egress) to every row.
 */
export const GOAL_MEMBERSHIP_SQL = "source_goal_memberships()";

/** The relation itself: the body of that database function (`composition/accessRuleFunctions.ts`). */
export const goalMembershipRuleSql = (): string => `SELECT gi.id,gi.space_id,gi.goal_id,gi.source_item_id,gi.source_connection_id,gi.binding_id,gi.version_id,
         gi.first_goal_run_id,gi.last_goal_run_id,gi.agent_run_id,gi.selection_status,gi.selection_reason,gi.selection_source,
         gi.judged_by,gi.judged_at,gi.change_evidence_url,gi.delivery_kind,gi.associated_at,gi.updated_at
    FROM source_goal_items gi
  UNION ALL
  SELECT link.id,link.space_id,topic.id,link.source_item_id,ch.source_connection_id,NULL,NULL,
         NULL,NULL,NULL,'unjudged',NULL,'collection',
         NULL,NULL,NULL,'unknown_freshness',link.created_at,link.updated_at
    FROM source_goals topic
    JOIN source_channels ch ON ch.id=topic.legacy_channel_id AND ch.space_id=topic.space_id
    JOIN source_connections channel_source ON channel_source.id=ch.source_connection_id AND channel_source.space_id=ch.space_id
     AND channel_source.deleted_at IS NULL AND channel_source.owner_user_id=topic.owner_user_id
     AND channel_source.project_id IS NOT DISTINCT FROM topic.project_id
    JOIN source_channel_item_links link ON link.source_channel_id=ch.id AND link.space_id=ch.space_id AND link.status='active'
    JOIN source_items channel_item ON channel_item.id=link.source_item_id AND channel_item.space_id=link.space_id
     AND channel_item.connection_id=channel_source.id
   WHERE ${channelTopicSql('topic')} AND topic.status<>'deleted'`;
