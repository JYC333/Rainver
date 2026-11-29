import { useEffect, useState } from 'react';
import { k, Notice, useOperations, type Ctx } from './viewKit';
import type { ContactEvent } from './records';

export function ContactHistory({ ctx, contactId, revision = 0 }: { ctx: Ctx; contactId: string; revision?: number }) {
  const { t, formatDay } = ctx.ui;
  const { query } = useOperations(ctx);
  const [history, setHistory] = useState<ContactEvent[] | null>();
  useEffect(() => {
    let active = true;
    void query<{ items: ContactEvent[] }>('contact.list_events', { contact_id: contactId }).then(
      result => { if (active) setHistory(result.items); },
      () => { if (active) setHistory(null); },
    );
    return () => { active = false; };
  }, [query, contactId, ctx.projectRevision, revision]);
  if (history === undefined) return <Notice text={t(k('loading'))} />;
  if (history === null) return <Notice text={t(k('contacts_unavailable'))} tone="alert" />;
  if (history.length === 0) return <Notice text={t(k('no_events'))} />;
  return <ol className="space-y-2">{history.map(event => <li key={event.id} className="rounded-md bg-muted p-2 text-xs">
    <span className="font-medium">{formatDay(event.occurred_on)} · {t(k(`channel.${event.channel}`))} · {t(k(`direction.${event.direction}`))} · {t(k(`response.${event.response}`))}</span>
    <span className="mt-1 block whitespace-pre-wrap break-words text-sm">{event.summary}</span>
    {event.next_step && <span className="mt-1 block break-words text-muted-foreground">{t(k('next_step'))} · {event.next_step}</span>}
  </li>)}</ol>;
}
