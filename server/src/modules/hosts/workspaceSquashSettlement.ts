import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { assertProjectWriterForMutation } from "../projects/access.js";
import { hostLocationGit } from "../projectFolders/workspaceCommitSubmission.js";
import type { ExecutionWorkspaceRow } from "../projectFolders/executionWorkspaces.js";
import type { HostConnectionRegistry } from "./connectionRegistry.js";
import { adoptionPaths, sameTree, validCommit } from "./workspaceAdoptionProof.js";

const candidatesSql = `
 SELECT old.id, old.revision, failed.id AS integration_id, failed.revision AS integration_revision,
        proof.kind, old.base_commit AS original_base, published.base_commit AS published_base,
        failed.source_commit AS attempted_source, old.source_commit AS saved_source,
        published.source_commit AS published_source, next.source_commit AS successor_source,
        published.merged_commit, published.target_ref, published.id AS published_integration_id,
        next.id AS published_change_id,
        next.originating_run_id
 FROM workspace_change_sets old
 JOIN workspace_change_sets next ON next.workspace_id=old.workspace_id AND next.space_id=old.space_id
   AND next.generation=old.generation AND next.sequence=old.sequence+1 AND next.base_commit=old.source_commit
 JOIN task_merges failed ON failed.change_set_id=old.id AND failed.space_id=old.space_id
 JOIN task_merges published ON published.change_set_id=next.id AND published.space_id=next.space_id
 CROSS JOIN LATERAL (SELECT CASE
   WHEN failed.source_commit=old.source_commit AND failed.base_commit=published.base_commit THEN 'same_input'
   WHEN published.detail_json#>>'{verification,status}'='passed'
     AND published.detail_json#>>'{verification,checked_commit}'=next.source_commit
     AND published.detail_json#>>'{verification,candidate_commit}'=published.merged_commit THEN
     CASE WHEN published.source_commit=old.source_commit THEN 'verified_successor'
          WHEN failed.source_commit=old.source_commit AND published.base_commit=published.onto_commit
            AND published.detail_json->>'native_integration'='true' THEN 'resolved_input' END
 END AS kind) proof
 WHERE old.workspace_id=$1 AND old.space_id=$2 AND old.generation=$3 AND old.state='blocked'
   AND next.state='integrated' AND failed.status IN ('failed','conflict','verification_failed')
   AND failed.base_commit=old.base_commit AND proof.kind IS NOT NULL
   AND published.status='merged' AND published.detail_json->'publication_plan'->>'strategy'='squash'
   AND published.target_ref=failed.target_ref
   AND published.target_ref=$4
   AND (old.verification_json->>'slot_use_id') IS NOT DISTINCT FROM (next.verification_json->>'slot_use_id')
   AND COALESCE(old.verification_json->'native_progress'->>'status','')<>'pending'`;

interface Candidate {
  id: string; revision: number; integration_id: string; integration_revision: number;
  kind: 'same_input' | 'verified_successor' | 'resolved_input';
  original_base: string; published_base: string;
  attempted_source: string; saved_source: string; published_source: string; successor_source: string | null;
  merged_commit: string; target_ref: string;
  published_integration_id: string; published_change_id: string; originating_run_id: string;
}

type LocationGit = Awaited<ReturnType<typeof hostLocationGit>>;

// Native prepare also parents an independent submission's checked snapshot to
// the old tip. Require the actual resolved input and its target-based landing,
// and corroborate that lineage against the original edits.
async function coversResolvedInput(git: LocationGit, c: Candidate, checked: string) {
  const { original_base: base, published_base: onto, saved_source: saved,
    published_source: input, merged_commit: landed } = c;
  if (!validCommit(base) || !validCommit(onto) || !await sameTree(git, input, landed)) return false;
  const parents = await git(['rev-parse', `${input}^`, `${landed}^`, `${checked}^`]);
  if (parents?.trim() !== [onto, onto, saved].join('\n')) return false;

  const original = await adoptionPaths(git, base, saved);
  const submitted = await adoptionPaths(git, onto, input);
  if (!original || !submitted || original.join('\0') !== submitted.join('\0')) return false;
  // Resolution may differ only on paths edited by both sides. Require exact
  // content and modes on at least one uncontested path, and on every such path.
  const upstream = await adoptionPaths(git, base, onto);
  if (!upstream) return false;
  const changed = new Set(upstream);
  const uncontested = original.filter(path => !changed.has(path));
  const diff = ['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', '--no-textconv', '--no-renames'];
  if (!uncontested.length || await git([...diff, saved, input, '--', ...uncontested]) === null) return false;
  // An omitted edit, a revert to the original base or a deletion in place of
  // a resolution must not pass just because the same path is in the patch.
  const shared = original.filter(path => changed.has(path));
  if (!shared.length) return true;
  const resolved = await adoptionPaths(git, base, checked);
  return !!resolved && shared.every(path => resolved.includes(path))
    && await git([...diff, '--diff-filter=ADT', saved, input, '--', ...shared]) !== null;
}

async function coversPredecessor(git: LocationGit, c: Candidate) {
  if (![c.attempted_source, c.saved_source, c.published_source, c.merged_commit].every(id => typeof id === 'string' && validCommit(id))) return false;
  if (await git(["merge-base", "--is-ancestor", c.merged_commit, c.target_ref]) === null) return false;
  if (c.kind === 'same_input') return sameTree(git, c.attempted_source, c.published_source);

  // The successor started from the saved tip. Its verified, published snapshot must
  // descend from that tip, including any commits saved after the original failure.
  const checked = c.successor_source;
  return !!checked && validCommit(checked)
    && await git(["merge-base", "--is-ancestor", c.attempted_source, c.saved_source]) !== null
    && await git(["merge-base", "--is-ancestor", c.saved_source, checked]) !== null
    && await sameTree(git, checked, c.merged_commit)
    && (c.kind !== 'resolved_input' || await coversResolvedInput(git, c, checked));
}

/** Reconcile from the recorded squash input or the verified successor that landed.
 * This settles the decision only: retention still checks its own release proof. */
export async function settlePublishedSquashPredecessors(
  db: Queryable, w: ExecutionWorkspaceRow, userId: string, hosts: HostConnectionRegistry, workspaceRoot?: string,
) {
  if (w.parent_workspace_id || !w.target_ref?.startsWith("refs/heads/")) return 0;
  const params = [w.id, w.space_id, w.generation, w.target_ref];
  const candidates = (await db.query<Candidate>(`${candidatesSql} ORDER BY old.sequence DESC LIMIT 8`, params)).rows;
  let settled = 0;
  for (const c of candidates) {
    const git = await hostLocationGit(db, w, c.originating_run_id, hosts, workspaceRoot, userId);
    if (!await coversPredecessor(git, c)) continue;
    settled += await withQueryableTransaction(db, async tx => {
      await assertProjectWriterForMutation(tx, w.space_id, w.project_id, userId);
      const owner = await tx.query("SELECT id FROM execution_workspaces WHERE id=$1 AND space_id=$2 AND generation=$3 AND target_ref=$4 FOR UPDATE", params);
      if (!owner.rowCount) return 0;
      const current = (await tx.query<Candidate>(`${candidatesSql} AND old.id=$5 FOR UPDATE OF old, failed FOR SHARE OF next, published`, [...params, c.id])).rows[0];
      if (!current || Object.keys(c).some(key => c[key as keyof Candidate] !== current[key as keyof Candidate])) return 0;
      await tx.query(`UPDATE task_merges old SET status='no_changes',revision=old.revision+1,completed_at=published.completed_at,updated_at=now(),
        detail_json=(old.detail_json-'native_progress'-'error'-'conflicted_files'-'lifecycle')
          ||jsonb_build_object('already_present_at',$2::text,'adopted_by_integration_id',$3::text)
        FROM task_merges published WHERE old.id=$1 AND published.id=$3`, [c.integration_id,c.merged_commit,c.published_integration_id]);
      await tx.query(`UPDATE workspace_change_sets SET state='no_changes',revision=revision+1,updated_at=now(),
       verification_json=(verification_json-'native_progress')||jsonb_build_object('adopted_by_change_id',$2::text)
       WHERE id=$1`, [c.id,c.published_change_id]);
      return 1;
    });
  }
  return settled;
}
