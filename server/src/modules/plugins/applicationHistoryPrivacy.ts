import type {OperationActor} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {hasSensitivePluginRead, readRunContextTaint} from '../runs/contextTaint.js';

/**
 * Whether an Applications write keeps its field history out of the shared change log. It never decides whether the
 * write is allowed: the current facts are saved, only the replaced values are not published to other Project readers.
 */
export async function suppressApplicationHistory(
  db: Queryable, pluginId: string, actor: Pick<OperationActor, 'space_id' | 'run_id' | 'principal'>,
): Promise<true | undefined> {
  if (pluginId !== 'phd_application' || actor.principal.kind !== 'agent' || !actor.run_id) return;
  const taint = await readRunContextTaint(db, actor.space_id, actor.run_id);
  return hasSensitivePluginRead(taint) ? true : undefined;
}
