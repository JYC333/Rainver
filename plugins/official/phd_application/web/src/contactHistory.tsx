import { contactResponse } from './records';
import { useEffect, useState } from 'react';
import { k, Notice, useOperations, type Ctx } from './viewKit';
import type { Contact, ContactEvent } from './records';

export function ContactStatus({ ctx, contact }: { ctx: Ctx; contact: Contact }) {
  const { Badge, t, formatDay } = ctx.ui;
  const event = contact.last_event;
  // The contact query excludes automatic replies from last_event but counts them in events.
  if (!event) return <Badge variant="muted">{t(k(contact.events > 0 ? 'automatic_reply' : 'not_contacted'))}</Badge>;
  const response = contactResponse(event);
  const variant = response === 'positive' ? 'success' : response === 'negative' ? 'destructive'
    : response === 'awaiting' ? 'warning' : 'muted';
  return <Badge variant={variant}>{t(k(`response.${response}`))} · {formatDay(event.occurred_on)}</Badge>;
}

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
    <span className="font-medium">{formatDay(event.occurred_on)} · {t(k(`channel.${event.channel}`))} · {event.automatic_reply
      ? t(k('automatic_reply'))
      : <>{t(k(`direction.${event.direction}`))} · {t(k(`response.${contactResponse(event)}`))}</>}</span>
    {!event.automatic_reply && <span className="mt-1 block whitespace-pre-wrap break-words text-sm">{event.summary}</span>}
    {event.next_step && <span className="mt-1 block break-words text-muted-foreground">{t(k('next_step'))} · {event.next_step}</span>}
  </li>)}</ol>;
}
