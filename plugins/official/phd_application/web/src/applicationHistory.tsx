import {useEffect, useRef} from 'react';
import type {HistoryEntry} from '../../operationManifest';
import {k, Notice, type Ctx} from './viewKit';

export function HistoryChange({ctx, event, compact = false}: {ctx: Ctx; event: HistoryEntry; compact?: boolean}) {
  const {t, formatInstant, formatDay} = ctx.ui;
  const value = (area: string, field: string, item: NonNullable<HistoryEntry['changes'][number]['before']>) => {
    if (typeof item === 'boolean') return t(k(item ? 'application_history.yes' : 'application_history.no'));
    if (/^\d{4}-\d{2}-\d{2}$/.test(item)) return formatDay(item);
    if (field === 'due_on' && item.includes('T')) return formatInstant(item);
    if (field === 'status' || area === 'application' && field === 'added') {
      return t(k(area === 'material' ? `material_status.${item}` : `status.${item}`), {defaultValue: item});
    }
    if (area === 'material' && (field === 'kind' || field === 'added' || field === 'removed')) {
      return t(k(`material_kind.${item}`), {defaultValue: item});
    }
    if (area === 'deadline' && field === 'kind') return t(k(`deadline_kind.${item}`), {defaultValue: item});
    if (area === 'deadline' && field === 'state') return t(k(`item_state.${item}`), {defaultValue: item});
    if (area === 'deadline' && field === 'source') return t(k(`application_history.date_source.${item}`), {defaultValue: item});
    if (area === 'contact') return t(k(`role.${item}`), {defaultValue: item});
    return item;
  };
  return <div className="min-w-0 space-y-1 break-words">
    <p className="text-xs text-muted-foreground">
      <time dateTime={event.occurred_at}>{formatInstant(event.occurred_at)}</time>
      {' · '}{t(k(`application_history.source.${event.source}`))}
      {!compact && <> · {t(k(`application_history.actor.${event.actor_kind}`), {defaultValue: event.actor_kind})}</>}
    </p>
    <ul className="space-y-1 text-sm">
      {(compact ? event.changes.slice(0, 1) : event.changes).map(({area, field, before, after}, index) =>
        <li key={index}>
          {t(k(`application_history.area.${area}`))} · {t(k(`application_history.field.${field}`))}
          {before !== null && <> · {value(area, field, before)}</>}
          {after !== null && <>{before === null ? ' · ' : ' → '}{value(area, field, after)}</>}
        </li>)}
    </ul>
  </div>;
}

export function ApplicationHistory({ctx, events}: {ctx: Ctx; events: HistoryEntry[]}) {
  const {t} = ctx.ui;
  const selected = new URLSearchParams(ctx.ui.entrySearch).get('history');
  const selectedEntry = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) selectedEntry.current?.scrollIntoView({block: 'center'});
  }, [selected, events]);
  return <section aria-labelledby="application-history" className="space-y-2 border-t border-border pt-4">
    <h3 id="application-history" className="text-sm font-semibold">{t(k('application_history.title'))}</h3>
    {events.length ? <ol className="divide-y divide-border">
      {events.map(event => <li key={event.id} ref={event.id === selected ? selectedEntry : undefined} aria-current={event.id === selected ? true : undefined} className="py-2"><HistoryChange ctx={ctx} event={event} /></li>)}
    </ol> : <Notice text={t(k('application_history.empty'))} />}
  </section>;
}
