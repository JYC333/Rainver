import { randomUUID } from 'node:crypto';
import { BROWSER_INTERACTION_ACTION } from '@rainver/protocol';
import type { BrowserInteraction, BrowserPageCommand, BrowserPageExchange, BrowserPageOutput } from '@rainver/protocol';
import type { BrowserBinding } from '../notifications/browserPairing.js';
import type { BrowserPageRun } from './browserPageAuthority.js';

type Input = BrowserPageCommand | BrowserInteraction;
type Output = BrowserPageOutput | NonNullable<BrowserPageExchange['result']>['outcome'];
const isInteraction = (input: Input) =>
  ['list_controls', 'prepare', 'prepare_focused', 'click', 'insert_text', 'insert_text_and_enter'].includes(input.action);
const acting = (input: Input) => ['click', 'insert_text', 'insert_text_and_enter'].includes(input.action);
// Extension 0.6.1 answers these with page_changed, which reads as a page change, so they reach only a poll
// that declares focused-field support.
const focusedFieldAction = (input: Input) => ['prepare_focused', 'insert_text_and_enter'].includes(input.action);
// Extension 0.7.0 answers capture as a failed navigation and 0.8.0/0.8.1 do not verify their masks against the captured
// frame, so a capture reaches only a poll that declares masked_capture (extension 0.8.2); the others keep polling.
const capture = (input: Input) => input.action === 'capture';

function outcomeMatchesCommand(status: NonNullable<BrowserPageExchange['result']>['outcome']['status'], input: Input) {
  switch (status) {
    case 'page': return input.action === 'inspect';
    case 'image':
    case 'capture_refused': return capture(input);
    case 'navigated': return input.action === 'back' || input.action === 'follow_link';
    case 'controls': return input.action === 'list_controls';
    case 'prepared':
    case 'no_match': return input.action === 'prepare' || input.action === 'prepare_focused';
    case 'ambiguous':
    case 'controls_changed': return input.action === 'prepare';
    case 'too_many_controls': return input.action === 'list_controls' || input.action === 'prepare';
    case 'acted':
    case 'target_expired': return acting(input);
    case 'interaction_disabled': return isInteraction(input);
    case 'page_changed':
    case 'unavailable': return true;
  }
}

const heartbeatMs = 12_000;
const commandMs = 7_000;
// A capture waits for two painted frames, the browser capture and encoding before its upload.
const captureMs = 15_000;
const maxShares = 128;

export function allowedBrowserPageOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)));
  } catch {
    return false;
  }
}

type Pending = {
  id: string;
  input: Input;
  run?: BrowserPageRun;
  delivered: boolean;
  finish: (output: Output) => void;
};

export type BrowserPageShare = BrowserBinding & {
  id: string;
  tabId: string;
  origin: string;
  interactive: boolean;
  lastPoll: number;
  close: () => void;
  pending?: Pending;
  wakePoll?: () => void;
};

class BrowserPageBridge {
  private shares = new Map<string, BrowserPageShare>();

  select(binding: BrowserBinding, tabId: string, origin: string, interactive = false) {
    const previous = this.lookup(binding.userId);
    if (previous?.tokenDigest === binding.tokenDigest && previous.tabId === tabId) {
      if (previous.origin !== origin || previous.interactive !== interactive) return undefined;
      previous.lastPoll = Date.now();
      return previous;
    }
    previous?.close();
    if (this.shares.size >= maxShares) return undefined;
    const entry: BrowserPageShare = {
      ...binding, id: randomUUID(), tabId, origin, interactive, lastPoll: Date.now(),
      close: () => {
        if (this.shares.get(binding.userId) !== entry) return;
        this.shares.delete(binding.userId);
        clearInterval(cleanup);
        entry.wakePoll?.();
        entry.pending?.finish({ status: 'disconnected' });
      },
    };
    const cleanup = setInterval(() => this.current(entry), 2000);
    cleanup.unref();
    this.shares.set(binding.userId, entry);
    return entry;
  }

  private current(entry: BrowserPageShare): boolean {
    if (this.shares.get(entry.userId) !== entry) return false;
    if (entry.lastPoll + heartbeatMs <= Date.now()) {
      entry.close();
      return false;
    }
    return true;
  }

  lookup(userId: string) {
    const entry = this.shares.get(userId);
    return entry && this.current(entry) ? entry : undefined;
  }

  async waitForCommand(entry: BrowserPageShare, signal: AbortSignal): Promise<void> {
    if (!this.current(entry) || entry.pending || entry.wakePoll || signal.aborted) return;
    entry.lastPoll = Date.now();
    await new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        delete entry.wakePoll;
        resolve();
      };
      const timer = setTimeout(wake, 7_000);
      timer.unref();
      entry.wakePoll = wake;
      signal.addEventListener('abort', wake, { once: true });
    });
  }

  exchange(entry: BrowserPageShare, input: BrowserPageExchange, checked: Pending | undefined) {
    if (!this.current(entry)) return null;
    entry.lastPoll = Date.now();
    const pending = entry.pending;
    // Run authorization checked exactly the pending command seen at poll admission.
    if (!pending || pending !== checked) return { command: null };
    if (input.result) {
      if (pending.delivered && pending.id === input.result.id) {
        const outcome = input.result.outcome;
        const matching = outcomeMatchesCommand(outcome.status, pending.input);
        pending.finish(matching ? outcome : { status: 'unavailable' });
      }
      return { command: null };
    }
    if (pending.delivered) return { command: null };
    if (focusedFieldAction(pending.input) && !input.focused_field) {
      pending.finish({ status: 'unavailable' });
      return { command: null };
    }
    if (capture(pending.input) && !input.masked_capture) {
      pending.finish({ status: 'capture_refused', reason: 'extension_update_required' });
      return { command: null };
    }
    pending.delivered = true;
    return { command: { id: pending.id, context_id: pending.run?.launchId ?? 'connector', input: pending.input } };
  }

  execute(entry: BrowserPageShare, input: Input, signal?: AbortSignal, run?: BrowserPageRun): Promise<Output> {
    if (!this.current(entry) || signal?.aborted) return Promise.resolve({ status: 'disconnected' });
    if (isInteraction(input) && (!entry.interactive || run?.actionId !== BROWSER_INTERACTION_ACTION)) return Promise.resolve({ status: 'interaction_disabled' });
    if (entry.pending) return Promise.resolve({ status: 'busy' });
    return new Promise(resolve => {
      const finish = (output: Output) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        if (entry.pending === pending) delete entry.pending;
        resolve(output);
      };
      const aborted = () => finish({ status: 'disconnected' });
      const pending: Pending = { id: randomUUID(), input, run, delivered: false, finish };
      const timer = setTimeout(() => finish({ status: 'timed_out' }), capture(input) ? captureMs : commandMs);
      timer.unref();
      entry.pending = pending;
      entry.wakePoll?.();
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }
}

export const browserPageBridge = new BrowserPageBridge();
