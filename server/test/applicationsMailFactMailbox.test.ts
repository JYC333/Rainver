import {randomUUID} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import type {PluginOperationContext, PluginOperationExecutor, RainverPlugin} from '@rainver/protocol';
import {BUILT_IN_PLUGINS} from '../src/modules/plugins/builtInPlugins.js';

/**
 * ADR 0040 §2: a mail fact is keyed by the mailbox it comes from, which only the host names (`gmailMailboxId`, from the
 * Project rule's delivery). Without it `mail_fact.apply` records nothing and touches no application: it is refused before
 * any write, whoever calls it.
 */
describe('PhD Application mail_fact.apply without a host-named mailbox', () => {
  it('refuses mailbox_unknown and writes nothing', async () => {
    const executors = new Map<string, PluginOperationExecutor>();
    const plugin = BUILT_IN_PLUGINS.find(p => p.id === 'phd_application') as RainverPlugin;
    plugin.activate!({
      actions: {register: (id: string, run: PluginOperationExecutor) => executors.set(id, run)},
      lifecycle: {proposals: {register: () => {}}},
    } as never);
    const apply = executors.get('plugin.phd_application.mail_fact.apply')!;
    expect(apply).toBeTypeOf('function');
    const writes: string[] = [];
    const db = {query: async (sql: string) => {
      if (/\b(INSERT|UPDATE|DELETE)\b/i.test(sql)) writes.push(sql);
      return {rows: [], rowCount: 0};
    }};
    const input = {
      project_id: randomUUID(), application_id: randomUUID(), expected_revision: 1,
      source: {kind: 'gmail', message_id: '18f0a1b2c3d4e5f6', received_at: new Date().toISOString()},
      effect: {kind: 'status', status: 'interview'},
    };
    const ctx = {db, actor: {space_id: randomUUID(), on_behalf_of_user_id: randomUUID()}} as unknown as PluginOperationContext;
    await expect(apply(input, ctx)).rejects.toMatchObject({name: 'PluginOperationRefusal', kind: 'invalid', reason: 'mailbox_unknown'});
    // The same call naming an empty mailbox is no mailbox either.
    await expect(apply(input, {...ctx, gmailMailboxId: ''} as unknown as PluginOperationContext)).rejects.toMatchObject({reason: 'mailbox_unknown'});
    expect(writes).toEqual([]);
  });
});
