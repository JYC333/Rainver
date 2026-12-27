import { afterEach, describe, it, expect, vi } from 'vitest';
import { Writable } from 'node:stream';
import type { ServerResponse } from 'node:http';
import { writeAttentionFrame, attentionFrame, pumpAttention, ATTENTION_POLL_MS } from '../src/modules/streaming/agentAttentionStream.js';
import { framePage, type AttentionSnapshot } from '../src/modules/agentAttention/snapshot.js';
import { AgentAttentionRunSchema } from '@rainver/protocol';
const snapshot = (version = 'v1', keys: string[] = []): AttentionSnapshot => ({ version, unread_count: keys.length,
  page: { items: [], next_cursor: null, counts: { needs_you: 0, recently_finished: 0, working: 1, waiting: 0, idle: 0 }, as_of: '2026-10-21T00:00:00Z' },
  signals: new Map(keys.map(key => [key, { notice: { key, work_key: 'work', kind: 'finished' }, mine: true }])) });
afterEach(() => { vi.useRealTimers(); });

describe('Agent Attention stream', () => {
  it('uses a two second nonoverlapping connection-owned read budget', () => expect(ATTENTION_POLL_MS).toBe(2000));
  it('silently reconciles initial snapshots and emits exact new revision identities', () => {
    expect(attentionFrame(snapshot('v1', ['old']), 1).notices).toEqual([]);
    expect(attentionFrame(snapshot('v2', ['old', 'new']), 2, snapshot('v1', ['old'])).notices.map(n => n.key)).toEqual(['new']);
  });
  it('announces only new revisions of the viewer\'s own work and bounds overflow with resync', () => {
    // A manual unread or a work becoming the viewer's keeps its revision keys.
    const previous = snapshot('v1', ['same']); previous.signals.get('same')!.mine = false;
    expect(attentionFrame(snapshot('v2', ['same']), 2, previous).notices).toEqual([]);
    const others = snapshot('v2', ['same', 'not-mine']); others.signals.get('not-mine')!.mine = false;
    expect(attentionFrame(others, 2, previous).notices).toEqual([]);
    const overflow = attentionFrame(snapshot('v3', Array.from({ length: 101 }, (_, i) => `key-${i}`)), 3, previous);
    expect(overflow.type).toBe('attention.resync'); expect(overflow.notices).toEqual([]);
  });
  it('announces a new revision even if the open conversation reported it read before the stream poll', () => {
    const before = snapshot('before');
    const after = snapshot('after', ['just-displayed']);
    after.unread_count = 0;
    expect(attentionFrame(after, 2, before).notices.map(notice => notice.key)).toEqual(['just-displayed']);
    expect(attentionFrame(after, 3, after).notices).toEqual([]);
    expect(attentionFrame(after, 1).notices).toEqual([]);
  });
  it('replaces removals, heartbeats unchanged data, and terminates on authorization loss', async () => {
    const controller = new AbortController(); const frames: string[] = []; let count = 0;
    await pumpAttention(async () => ++count < 3 ? snapshot() : null, frame => { frames.push(frame.type); }, controller.signal, async () => {});
    expect(frames).toEqual(['attention.snapshot', 'attention.heartbeat', 'attention.denied']);
    expect(attentionFrame(snapshot('empty'), 2, snapshot('v1', ['removed'])).page).toBeNull();
  });
  it('does not publish late reads or continue work after a disconnected client', async () => {
    const controller = new AbortController(); let sent = false;
    await pumpAttention(async () => { controller.abort(); return snapshot() }, () => { sent = true; }, controller.signal);
    expect(sent).toBe(false);

  });
  it('waits for a pressured frame to drain before another read and removes listeners on disconnect', async () => {
    const controller = new AbortController(); let reads = 0; let drain!: () => void;
    const raw = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) { drain = done; } });
    const pause = vi.fn(async () => {});
    const pumping = pumpAttention(async () => { if (++reads === 2) controller.abort(); return snapshot(); },
      frame => writeAttentionFrame(raw as unknown as ServerResponse, frame, controller.signal), controller.signal, pause);
    await Promise.resolve(); await Promise.resolve();
    expect(reads).toBe(1); expect(pause).not.toHaveBeenCalled(); expect(raw.writableNeedDrain).toBe(true);
    drain(); await pumping;
    expect(reads).toBe(2); expect(raw.listenerCount('drain')).toBe(0); raw.destroy();
    const abort = new AbortController();
    const blocked = new Writable({ highWaterMark: 1, write() {} });
    const writing = writeAttentionFrame(blocked as unknown as ServerResponse, attentionFrame(snapshot(),1), abort.signal);
    abort.abort(); await expect(writing).rejects.toHaveProperty('name','AbortError');
    expect(blocked.listenerCount('drain')).toBe(0); blocked.destroy();
  });
  it('omits an unchanged personal window while sending complete counts, ignoring as_of churn', () => {
    const before = snapshot('before'), after = snapshot('after');
    after.page.as_of = '2026-10-21T00:01:00Z'; after.page.counts.working = 99;
    const frame = attentionFrame(after,2,before);
    expect(frame.type).toBe('attention.invalidation'); expect(frame.page).toBeNull(); expect(frame.counts?.working).toBe(99);
    after.page.next_cursor = 'changed-window';
    expect(attentionFrame(after,2,before).page).toEqual(after.page);
    // One version is one state: whatever moved, nothing is sent again for it.
    expect(attentionFrame({ ...after, version: 'before' },2,before)).toMatchObject({ type: 'attention.heartbeat', page: null });
  });
  it('sends the window again when only one of its conversations changed, and its statuses only to a client that asked', () => {
    const status = { space_id: 'space', session_id: 'session', activity: null, needs_you: false, unread: false } as const;
    const before = snapshot('before'), after = snapshot('after');
    before.page.conversations = [status]; after.page.conversations = [{ ...status, needs_you: true }];
    expect(attentionFrame(after, 2, before, { conversations: true }).page?.conversations).toEqual(after.page.conversations);
    expect(attentionFrame(after, 1).page).not.toHaveProperty('conversations');
    expect(framePage(after.page)).not.toHaveProperty('conversations');
  });
  it('sends a client that asked for changes only the works that differ, and the order only when it moved', () => {
    const window = (version: string, works: Record<string, string>): AttentionSnapshot => {
      const next = snapshot(version);
      next.page.items = Object.entries(works).map(([work_key, title]) => ({ work_key, title, runs: [], read_states: [] }) as never);
      return next;
    };
    const before = window('v1', { a: 'one', b: 'two', c: 'three' });
    const sent = (after: AttentionSnapshot, changesOnly = true) => {
      const { page, order } = attentionFrame(after, 2, before, { changesOnly });
      return { items: page?.items.map(item => [item.work_key, (item as unknown as { title: string }).title]), order };
    };
    expect(sent(window('v2', { a: 'one', b: 'moved on', c: 'three' }))).toEqual({ items: [['b', 'moved on']], order: null });
    expect(sent(window('v2', { d: 'new', a: 'one', c: 'three' }))).toEqual({ items: [['d', 'new']], order: ['d', 'a', 'c'] });
    expect(sent(window('v2', { c: 'three', b: 'two', a: 'one' }))).toEqual({ items: [], order: ['c', 'b', 'a'] });
    expect(sent(window('v2', { a: 'one', b: 'two', c: 'three' }))).toEqual({ items: undefined, order: undefined });
    // Without the request, and at every new start, the window is whole.
    expect(sent(window('v2', { a: 'one', b: 'moved on', c: 'three' }), false)).toEqual({ items: [['a', 'one'], ['b', 'moved on'], ['c', 'three']], order: undefined });
    expect(attentionFrame(before, 1, undefined, { changesOnly: true })).toEqual(attentionFrame(before, 1));
    const flood = window('v2', { a: 'one' });
    for (let n = 0; n < 101; n++) flood.signals.set(`key-${n}`, { notice: { key: `key-${n}`, work_key: 'a', kind: 'finished' }, mine: true });
    expect(attentionFrame(flood, 2, before, { changesOnly: true })).toMatchObject({ type: 'attention.resync', page: { items: [{ work_key: 'a' }] } });
  });
  it('sends a status that moved by itself, in full, to a client that asked for changes, and leaves unmoved ones out', () => {
    const window = (version: string, title: string, activity: string): AttentionSnapshot => ({ ...snapshot(version), page: { ...snapshot().page,
      items: [{ work_key: 'a', title, runs: [], read_states: [] }] as never,
      conversations: [{ space_id: 'space', session_id: 'one', activity }, { space_id: 'space', session_id: 'two', activity: null }] as never } });
    const before = window('v1', 'one', 'executing'), fields = { changesOnly: true, conversations: true };
    const moved = window('v2', 'one', 'waiting');
    // No work changed and nothing is announced, but the statuses are what this frame is for.
    expect(attentionFrame(moved, 2, before, fields)).toMatchObject({ type: 'attention.invalidation', order: null, notices: [], page: { items: [], conversations: moved.page.conversations } });
    expect(attentionFrame(moved, 2, before, { conversations: true }).page).toMatchObject({ items: [{ work_key: 'a' }], conversations: moved.page.conversations });
    const renamed = attentionFrame(window('v2', 'renamed', 'executing'), 2, before, fields);
    expect(renamed.page?.items).toHaveLength(1);
    expect(renamed.page?.conversations).toBeUndefined();
    // A client released before the statuses is never sent any.
    for (const changesOnly of [true, false]) expect(attentionFrame(moved, 2, before, { changesOnly }).page).not.toHaveProperty('conversations');
  });
  it('judges every poll but tells a client that asked for changes of an unchanged one only once per beat', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    for (const changesOnly of [false, true]) {
      const frames: [string, number][] = []; let polls = 0;
      await pumpAttention(async () => ++polls <= 11 ? snapshot(polls < 8 ? 'v1' : 'v2') : null, frame => { frames.push([frame.type, frame.seq]); },
        new AbortController().signal, async () => { vi.advanceTimersByTime(ATTENTION_POLL_MS); }, { changesOnly });
      expect(polls).toBe(12);
      if (changesOnly) expect(frames).toEqual([['attention.snapshot', 1], ['attention.heartbeat', 2], ['attention.invalidation', 3], ['attention.denied', 4]]);
      else expect(frames.map(([, seq]) => seq)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    }
  });
  it('omits Run status versions from frames, which clients released before them validate strictly', () => {
    const run = { run_id: 'run-a', agent_id: 'agent', agent_name: null, runtime_key: null, started_at: null, status: 'running', status_version: 3,
      turn_state: 'working', blocked_on: null, trigger_origin: 'manual', parent_run_id: null, root_run_id: null, cause_run_id: null, run_group_id: null,
      delegation_id: null, session_id: null, room_id: null, task_role: null, task_run_role: null, run_role: 'execution', plan_id: null, plan_node_id: null,
      workflow_execution_id: null, contract_source: null, automation_id: null, autonomy_tick_id: null, autonomy_candidate_id: null, owner_user_id: null,
      instructed_by_user_id: null, ended_at: null, retry_of_run_id: null, retry_superseded: false } as const;
    const current = snapshot('v1');
    current.page.items = [{ work_key: 'work', runs: [run], read_states: [{ conversation_session_id: 'session' }] } as never];
    const framed = attentionFrame(current, 1).page!.items[0]!.runs[0]!;
    const released = AgentAttentionRunSchema.omit({ status_version: true }).strict();
    expect(() => released.parse(run)).toThrow();
    expect(released.parse(framed)).not.toHaveProperty('status_version');
    // The snapshot itself (and so plain HTTP reads) keeps it.
    expect(current.page.items[0]!.runs[0]!.status_version).toBe(3);
    expect(framePage(current.page)).toEqual(attentionFrame(current, 1).page);
    expect(framePage(current.page).items[0]!.read_states[0]).not.toHaveProperty('conversation_session_id');
    expect(attentionFrame(current, 1, undefined, { readingReceipts: true }).page!.items[0]!.read_states[0])
      .toHaveProperty('conversation_session_id', 'session');
  });
  it('sends work activity only to a client that asked for it', () => {
    const current = snapshot('v1');
    current.page.items = [{ work_key: 'work', activity: 'waiting', runs: [], read_states: [] } as never];
    expect(attentionFrame(current, 1).page!.items[0]).not.toHaveProperty('activity');
    expect(attentionFrame(current, 1, undefined, { activity: true }).page!.items[0]).toHaveProperty('activity', 'waiting');
  });

});
