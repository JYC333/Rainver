import type { LockReadingRunAuthority } from "../../runtimeContext/readingReadLocks.js";
import { EvolutionAssetRefusal } from "../../evolution/assetRefusal.js";
import {withRunTerminalOwner} from '../../systemActions/operations/proposalTransitions.js';
import { PROMPT_REVISION_FIXTURE, ReadingMethodGeneratedOutputSchema } from "@rainver/protocol";
import { HttpError } from "../../routeUtils/common.js";
import { readingStrategy } from "./runtime.js";
import { type RevisionProvider } from "./revisionProvider.js";
import { PgRunRepository } from '../../runs/repository.js';
import { providerTaskRunPreparers } from "../../runs/providerTaskRunHandler.js";
import { assertReadingTrialRun, registerReadingTrialSettlement, authorizedPair, trialContext } from "./trials.js";
import { runFinalizationReconcilerRegistry } from '../../runs/finalizationReconcilerRegistry.js';
import { canonicalRunOutput } from '../../runs/orchestrationResults.js';
import { CAPABILITY } from "./trials.js";
export function registerRevisionProviderTrials(lockReadingRunAuthority: LockReadingRunAuthority) {
  providerTaskRunPreparers.register(CAPABILITY, async ({
    db,
    run
  }) => {
    const trial = trialContext(run);
    if (!trial) throw new EvolutionAssetRefusal(409, 'Comparison contract missing');
    const pair = await authorizedPair(db, {
      spaceId: run.space_id,
      userId: run.instructed_by_user_id!
    }, trial.evaluation_id);
    const provider = pair.ref.provider as RevisionProvider;
    if (!provider) throw new EvolutionAssetRefusal(409, 'Comparison provider missing');
    await assertReadingTrialRun(db, run);
    const revision=pair.ref.target_key==='prompt.revision.method';
    const strategyVersion=revision?(await db.query(`SELECT content_json FROM evolvable_asset_versions WHERE id=$1`,[trial.side==='baseline'?pair.row.baseline_version_id:pair.row.candidate_version_id])).rows[0]:null;
    return {
      completion: 'text',
      spaceId: run.space_id,
      userId: run.instructed_by_user_id!,
      task: CAPABILITY,
      providerId: provider.id,
      model: provider.model,
      system: revision?readingStrategy(strategyVersion?.content_json)+'\nReturn only reading_method_revision.v1 JSON: schema, method, summary, changes. No tools or retrieval; this is not quality certification.':'Use only supplied data; no tools or retrieval. Output is not a quality certification.',
      messages: [{
        role: 'user',
        content: revision?JSON.stringify({baseline_method:PROMPT_REVISION_FIXTURE.pages[0].text,description:PROMPT_REVISION_FIXTURE.pages[1].text}):run.prompt!
      }],
      prompt: run.prompt!,
      runType: 'agent',
      triggerOrigin: 'manual',
      spend: {
        kind: 'person',
        user_id: run.instructed_by_user_id!
      },
      allowProviderFallback: false,
      deadlineSeconds: 180,
      authorizeAttempt: async (tx, actual) => {
        if (actual.provider_id !== provider.id || actual.model !== provider.model) throw new HttpError(403, 'Comparison destination changed');
        await lockReadingRunAuthority(tx, run);
        await assertReadingTrialRun(tx, run);
      },
      finalize: async completion => {
        let text = completion.text;
        if (pair.ref.target_key === 'prompt.revision.method') {
          const result = ReadingMethodGeneratedOutputSchema.parse(JSON.parse(text));
          text = `# Revised prompt\n${result.method}\n\n## Changes\n${result.summary}\n${result.changes.map(c => '- ' + c).join('\n')}`;
        }
        if (!text.trim()) throw new EvolutionAssetRefusal(422, 'Empty comparison output');
        await withRunTerminalOwner(db,async()=>[{id:run.id,space_id:run.space_id}],async tx => {
          await lockReadingRunAuthority(tx, run);
          await assertReadingTrialRun(tx, run);
          await tx.query(`SELECT id FROM runs WHERE id=$1 FOR UPDATE`, [run.id]);
          const current = await new PgRunRepository(tx).getRun(run.space_id, run.id);
          if (current?.status !== 'running') throw new EvolutionAssetRefusal(409, 'Comparison no longer running');
          await new PgRunRepository(tx).markRunTerminal({
            run_id: run.id,
            space_id: run.space_id,
            status: 'succeeded',
            completed_at: new Date().toISOString(),
            output_json: canonicalRunOutput({
              success: true,
              outputText: text,
              outputJson: {}
            })
          });
          registerReadingTrialSettlement();
          await runFinalizationReconcilerRegistry.entries().find(r => r.key === 'reading_method_pair')!.reconcile(tx, (await new PgRunRepository(tx).getRun(run.space_id, run.id))!);
        });
        return null;
      }
    };
  });
}
