import type { Queryable } from '../routeUtils/common.js';
import type { BrowserRequest } from '@rainver/protocol';

// Index dispatches before the first response. The local MCP session can
// outlive a control-plane socket, including lost release requests.
type Binding = Pick<Extract<BrowserRequest, { kind: 'execute' }>, 'task' | 'host' | 'grant'>;
export class BrowserLifecycle {
  private pages = new Map<string, Binding>();
  private checking = new Set<string>();
  track({ host, task, grant }: Binding) {
    const key = JSON.stringify([host, task, grant]);
    if (!this.pages.has(key)) this.pages.set(key, { host, task, grant });
  }
  forget(host: string, grant?: string) {
    for (const [key, b] of this.pages)
      if (b.host === host && (!grant || grant === b.grant)) this.pages.delete(key);
  }
  async reconcile(db: Queryable, host: string, release: (b: Binding, success: boolean) => Promise<boolean>) {
    const bindings = [...this.pages.entries()].filter(([, b]) => b.host === host);
    if (!bindings.length || this.checking.has(host)) return;
    this.checking.add(host);
    try {
      const { rows } = await db.query(
        `SELECT id,status FROM runs WHERE id=ANY($1::varchar[])
        UNION ALL SELECT id,status FROM tasks WHERE id=ANY($1::varchar[])`,
        [bindings.map(([, b]) => b.task)],
      );
      const grants = (await db.query<{ id: string; paused: boolean }>(
        "SELECT id,paused FROM browser_grants WHERE id=ANY($1::varchar[]) AND host_id=$2 AND settings ? 'origin'",
        [bindings.map(([, b]) => b.grant), host],
      )).rows;
      // A Project grant's selected tab is bound to the grant itself. It is held while one
      // of its turns is live and then handed back, open, for the person and the next turn.
      const turns = (await db.query<{ id: string }>(
        `SELECT g.id FROM browser_grants g WHERE g.id=ANY($1::varchar[]) AND EXISTS (
          SELECT FROM runs r WHERE r.project_id=g.task_key AND r.agent_id=g.agent_id
            AND r.instructed_by_user_id=g.user_id AND r.trigger_origin='manual' AND r.status='running')`,
        [bindings.filter(([, b]) => b.task === b.grant).map(([, b]) => b.grant)],
      )).rows;
      for (const [key, b] of bindings) {
        if (b.task === b.grant && grants.some((g) => g.id === b.grant)) {
          if (!turns.some((g) => g.id === b.grant) && this.pages.get(key) === b && (await release(b, true)))
            this.pages.delete(key);
          continue;
        }
        const state = rows.find((r) => r.id === b.task)?.status;
        const grant = grants.find(g => g.id === b.grant);
        if (grant && state && !['done', 'succeeded', 'cancelled', 'failed', 'orphaned', 'degraded'].includes(String(state)))
          continue;
        if (this.pages.get(key) === b && (await release(b, !!grant && !grant.paused && (state === 'done' || state === 'succeeded'))))
          this.pages.delete(key);
      }
    } finally {
      this.checking.delete(host);
    }
  }
}
