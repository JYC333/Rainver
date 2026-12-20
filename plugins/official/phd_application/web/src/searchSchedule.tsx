import type {PhdSearchReadiness, PhdSearchScheduleView as Schedule} from '@rainver/protocol';
import {useEffect, useState} from 'react';
import type {SearchBatch} from '../../discovery';
import {phdSearchDirection, phdSearchPreset} from '../../searchPreset';
import {Field, Notice, k, touch, useOperations, type Ctx} from './viewKit';

type Frequency = 'daily' | 'weekly';
type Scope = 'specific' | 'exploratory';
function conversationDraft(search: string) {
  const draft = new URLSearchParams(search).get('search_plan');
  if (!draft || draft.length > 25_000) return undefined;
  try {
    const parsed = phdSearchDirection.safeParse(JSON.parse(draft));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type Direction = ReturnType<typeof conversationDraft>;

/**
 * The person's recurring searches in this Project. Each is its own card under its own id (ADR 0039 §3): edited,
 * paused, resumed and run apart. Another one — also identical — is added on purpose from the last card.
 */
export function SearchSchedule({ctx, batch, compact = false}: {ctx: Ctx; compact?: boolean; batch?: Pick<SearchBatch, 'criteria' | 'scope_kind'>}) {
  const {Button, EntryLink, t, formatSchedule} = ctx.ui;
  const {query} = useOperations(ctx);
  const [searches, setSearches] = useState<Schedule[]>();
  const [readiness, setReadiness] = useState<PhdSearchReadiness>();
  const [readFailed, setReadFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let mounted = true;
    void query<{items: Schedule[]}>('opportunity_schedule.list', {}).then(value => {
      if (mounted) {
        setSearches(value.items);
        setReadFailed(false);
      }
    }).catch(() => { if (mounted) setReadFailed(true); });
    if (!compact) void query<PhdSearchReadiness>('opportunity_schedule.readiness', {}).then(value => {
      if (mounted) setReadiness(value);
    }).catch(() => { if (mounted) setReadiness(undefined); });
    return () => { mounted = false; };
  }, [compact, ctx.projectRevision, query, refresh]);
  const pending = !!searches?.some(s => s.status === 'active' && (s.immediate_pending || s.outcome === 'queued'));
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => setRefresh(value => value + 1), 5000);
    return () => window.clearInterval(timer);
  }, [pending]);
  // A plan drafted in a conversation edits the person's only search, or starts a new one beside several.
  const draft = conversationDraft(ctx.ui.entrySearch);
  const saved = (view: Schedule) => setSearches(list => list?.some(s => s.search_id === view.search_id)
    ? list.map(s => s.search_id === view.search_id ? view : s) : [...(list ?? []), view]);
  const reload = () => setRefresh(value => value + 1);

  if (compact) return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground" aria-live="polite">
    {searches?.map(schedule => {
      const rule = schedule.schedule ? formatSchedule(schedule.schedule) : null;
      const queued = schedule.status === 'active' && (schedule.immediate_pending || schedule.outcome === 'queued');
      return <span key={schedule.search_id} className="min-w-0 break-words">
        {t(k('search_schedule_' + schedule.status))} · {rule ?? t(k('search_schedule_' + schedule.frequency))}
        {searches.length > 1 && <> · {schedule.criteria[0]}</>}
        {queued && <> · {t(k('search_schedule_queued'))}</>}
      </span>;
    })}
    {searches?.length === 0 && <span>{t(k('search_not_scheduled'))}</span>}
    {(searches?.some(s => s.failure_reason) || readFailed) && <EntryLink entry="opportunities" search="?view=search">{t(k('search_attention'))}</EntryLink>}
  </div>;

  const several = (searches?.length ?? 0) > 1;
  return <div className="space-y-3">
    <div className="space-y-2">
      <Notice text={t(k(readiness ? 'search_readiness_' + readiness : 'search_readiness_unknown'))} />
      {(readiness !== 'ready' || readFailed) && <Button size="sm" className={touch} variant="outline" onClick={reload}>{t(k('search_refresh_readiness'))}</Button>}
    </div>
    {searches?.map((schedule, index) => <SearchPlan key={schedule.search_id} ctx={ctx} batch={batch} schedule={schedule}
      title={several ? `${t(k('search_schedule'))} ${index + 1}` : t(k('search_schedule'))} readiness={readiness}
      draft={searches.length === 1 ? draft : undefined} onSaved={saved} onStale={reload} />)}
    {searches && <SearchPlan ctx={ctx} batch={batch} schedule={null} adding={searches.length > 0}
      title={searches.length ? t(k('search_schedule_another')) : t(k('search_schedule'))} readiness={readiness}
      draft={searches.length === 1 ? undefined : draft} onSaved={saved} onStale={reload} />}
    {readFailed && <Notice tone="alert" text={t(k('overview_load_failed'))} />}
  </div>;
}

function SearchPlan({ctx, batch, schedule, adding = false, title, readiness, draft, onSaved, onStale}: {
  ctx: Ctx; batch?: Pick<SearchBatch, 'criteria' | 'scope_kind'>; schedule: Schedule | null; adding?: boolean; title: string;
  readiness?: PhdSearchReadiness; draft: Direction; onSaved(view: Schedule): void; onStale(): void;
}) {
  const {Button, Card, CardTitle, CardContent, EntryLink, Input, Select, Textarea, t, formatInstant, formatSchedule, navigateEntry} = ctx.ui;
  const {command, reason} = useOperations(ctx);
  const [frequency, setFrequency] = useState<Frequency>('weekly');
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [scope, setScope] = useState<Scope>('specific');
  const [pages,setPages] = useState('');
  const [criteria, setCriteria] = useState('');
  const [editing, setEditing] = useState<'current' | 'history' | 'conversation' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [expectedRevision, setExpectedRevision] = useState<string | null>(null);

  function begin(current: Schedule | null, origin: NonNullable<typeof editing>, direction?: Direction) {
    const source = direction ?? (origin === 'history' ? batch : current);
    setCriteria((source?.criteria ?? []).join('\n'));
    setScope(source?.scope_kind ?? 'specific');
    setPages(current?.watch_urls?.join('\n') ?? '');
    setFrequency(current?.frequency ?? 'weekly');
    setTimezone(current?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'));
    setExpectedRevision(current?.revision ?? null);
    setEditing(origin);
  }

  const entrySearch = ctx.ui.entrySearch;
  const [openedDraft, setOpenedDraft] = useState('');
  useEffect(() => {
    if (!draft) {
      if (openedDraft) setOpenedDraft('');
      return;
    }
    if (openedDraft === entrySearch) return;
    begin(schedule, 'conversation', draft);
    setOpenedDraft(entrySearch);
  // The route draft is applied once per visit.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entrySearch, openedDraft, draft]);
  const pending = schedule?.status === 'active' && (schedule.immediate_pending || schedule.outcome === 'queued');

  const direction = phdSearchDirection.safeParse({scope_kind: scope, criteria: criteria.split('\n').map(line => line.trim()).filter(Boolean)});
  const target = schedule ? {search_id: schedule.search_id} : adding ? {create_new: true} : {};
  const apply = async (name: 'confirm' | 'control', input: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const result = await command<Schedule>('opportunity_schedule.' + name, {...target, ...input});
      if ('status' in result && result.status === 'succeeded') {
        onSaved(result.data);
        setEditing(null);
        if (draft) navigateEntry('opportunities', '?view=search');
      } else setError(t(k('errors.generic')));
    } catch (err) {
      setError(reason(err));
      onStale();
    } finally {
      setBusy(false);
    }
  };
  const urls = pages.split('\n').map(line=>line.trim()).filter(Boolean);
  const pagesChanged = JSON.stringify(urls)!==JSON.stringify(schedule?.watch_urls ?? []);
  const confirm = () => {
    if (!direction.success || readiness !== 'ready') return;
    try {
      new Intl.DateTimeFormat('en', {timeZone: timezone.trim()});
    } catch {
      setError(t(k('errors.invalid_timezone')));
      return;
    }
    void apply('confirm', {...direction.data, ...(urls.length ? {watch_urls:urls} : {}), source_preset: phdSearchPreset.id, frequency, timezone: timezone.trim(), expected_revision: expectedRevision});
  };
  const control = (action: 'pause' | 'resume' | 'run_now') =>
    schedule && void apply('control', {action, expected_revision: schedule.revision});
  const criteriaChanged = direction.success && JSON.stringify(direction.data.criteria) !== JSON.stringify(schedule?.criteria);
  const instant = (value: string) => <time dateTime={value}>{formatInstant(value, {timeZone: schedule?.timezone})}</time>;
  // A time rule set in a conversation, in the reader's language; it has ended when nothing is due any more.
  const rule = schedule?.schedule ? formatSchedule(schedule.schedule) : null;
  const ruleEnded = !!rule && schedule?.status === 'active' && !schedule.next_run_at && !pending;

  return <Card><CardContent className="space-y-3">
    <CardTitle>{title}</CardTitle>
    {schedule && <>
      <p className="break-words text-sm">{t(k('search_schedule_' + schedule.status))} · {rule ? <>{t(k('search_schedule_custom'))}: {rule}</> : <>{t(k('search_schedule_' + schedule.frequency))} · {schedule.timezone}</>}</p>
      {rule && <p className="text-sm text-muted-foreground">{t(k(ruleEnded ? 'search_schedule_custom_ended' : 'search_schedule_custom_note'))}</p>}
      {schedule.scope_kind && <p className="text-sm">{t(k('search_scope_' + schedule.scope_kind))} · {t(k('search_source_preset'))}</p>}
      <ul className="list-inside list-disc break-words text-sm">{schedule.criteria.map((value, index) => <li key={index}>{value}</li>)}</ul>
      {schedule.watch_urls?.map(url=><p key={url} className="break-all text-sm">{url}</p>)}
      {schedule.next_run_at && <p className="text-sm">{t(k('search_schedule_next'))} · {instant(schedule.next_run_at)}</p>}
      {schedule.last_success && <div className="space-y-1 text-sm">
        <p>{t(k('search_last_success'))} {schedule.last_success.at && <>· {instant(schedule.last_success.at)}</>} · <EntryLink entry="opportunities"
          search={`?batch=${encodeURIComponent(schedule.last_success.batch_id)}`}>{t(k('search_batch'))}</EntryLink></p>
        {schedule.last_success.new_count !== null && <p>{t(k('search_new_count'), {count: schedule.last_success.new_count})}</p>}
        {(schedule.last_success.coverage_gaps ?? 0) > 0 && <Notice text={t(k('search_coverage_count'), {count: schedule.last_success.coverage_gaps})} />}
      </div>}
      {schedule.batch_id && !batch && <EntryLink entry="opportunities" search={`?batch=${encodeURIComponent(schedule.batch_id)}`}>{t(k('search_schedule_batch'))}</EntryLink>}
      {schedule.immediate_pending && <Notice text={t(k('search_pending'))} />}
      {schedule.outcome === 'queued' && <Notice text={t(k('search_schedule_queued'))} />}
      {schedule.failure_reason && <Notice tone="alert" text={t(k('search_failure_' + schedule.failure_reason))} />}
      {schedule.auto_paused && <Notice tone="alert" text={t(k('search_auto_paused'))} />}
      {schedule.consecutive_failures > 0 && <p className="text-sm">{t(k('search_failure_count'), {count: schedule.consecutive_failures})}</p>}
    </>}
    {editing ? <form className="space-y-3 border-t border-border pt-3" onSubmit={event => { event.preventDefault(); confirm(); }}>
      <h4 className="text-sm font-semibold">{t(k('search_review_plan'))}</h4>
      {editing === 'history' && <Notice text={t(k(schedule ? 'search_history_replace_hint' : 'search_history_start_hint'))} />}
      {adding && <Notice text={t(k('search_schedule_another_hint'))} />}
      <Field label={t(k('search_scope'))}>
        <Select ariaLabel={t(k('search_scope'))} value={scope} disabled={busy}
          options={(['specific', 'exploratory'] as const).map(value => ({value, label: t(k('search_scope_' + value))}))}
          onChange={value => setScope(value as Scope)} />
      </Field>
      <Field label={t(k('search_criteria'))} hint={t(k(scope === 'exploratory' ? 'search_exploration_hint' : 'search_scope_hint'))}>
        <Textarea className="min-h-24"
          value={criteria} onChange={event => setCriteria(event.target.value)} required disabled={busy} maxLength={8019} />
      </Field>
      <Field label={t(k('watch_pages'))} hint={t(k('watch_hint'))}>
        <Textarea value={pages} disabled={busy} onChange={event=>setPages(event.target.value)} />
      </Field>
      <Field label={t(k('search_schedule_frequency'))}>
        <Select ariaLabel={t(k('search_schedule_frequency'))} value={frequency} disabled={busy}
          options={(['daily', 'weekly'] as const).map(value => ({value, label: t(k('search_schedule_' + value))}))}
          onChange={value => setFrequency(value as Frequency)} />
      </Field>
      <Field label={t(k('search_schedule_timezone'))}>
        <Input value={timezone} onChange={event => setTimezone(event.target.value)} required disabled={busy} maxLength={100} />
      </Field>
      {schedule && <div className="space-y-1 break-words text-sm">
        <h5 className="font-medium">{t(k('search_plan_changes'))}</h5>
        {criteriaChanged && direction.success && <div className="grid gap-2 sm:grid-cols-2">
          {([['search_criteria_before', schedule.criteria], ['search_criteria_after', direction.data.criteria]] as const)
            .map(([label, conditions]) => <div key={label}>
              <p className="font-medium">{t(k(label))}</p>
              <ol className="list-inside list-decimal">{conditions.map((value, index) => <li key={index}>{value}</li>)}</ol>
            </div>)}
        </div>}
        {pagesChanged && <p>{t(k('watch_pages'))} · {schedule.watch_urls?.join(', ') || '—'} → {urls.join(', ') || '—'}</p>}
        {schedule.frequency !== frequency && <p>{t(k('search_schedule_' + schedule.frequency))} → {t(k('search_schedule_' + frequency))}</p>}
        {schedule.timezone !== timezone.trim() && <p>{schedule.timezone} → {timezone.trim()}</p>}
        {schedule.scope_kind !== scope && <p>{t(k('search_scope'))} · {t(k('search_scope_' + (schedule.scope_kind ?? 'legacy')))} → {t(k('search_scope_' + scope))}</p>}
        {!schedule.source_preset && <p>+ {t(k('search_source_preset'))}</p>}
        {direction.success && !criteriaChanged && !pagesChanged && schedule.frequency === frequency && schedule.timezone === timezone.trim()
          && schedule.scope_kind === scope && schedule.source_preset && <p>{t(k('search_no_changes'))}</p>}
        {schedule.revision !== expectedRevision && <Notice tone="alert" text={t(k('search_schedule_changed'))} />}
      </div>}
      <details className="break-all text-sm">
        <summary className="cursor-pointer">{t(k('search_source_preset'))}</summary>
        <ul className="space-y-1">{phdSearchPreset.sources.map(url => <li key={url}><a className="underline" href={url} target="_blank" rel="noreferrer">{url}</a></li>)}</ul>
      </details>
      <p className="text-sm text-muted-foreground">{t(k('search_schedule_confirm_hint'))}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" className={touch} type="submit" disabled={busy || !direction.success || readiness !== 'ready'
          || (schedule?.revision ?? null) !== expectedRevision}>{t(k('search_schedule_confirm'))}</Button>
        <Button size="sm" className={touch} variant="outline" type="button" disabled={busy} onClick={() => {
          setEditing(null);
          setError('');
          if (draft) navigateEntry('opportunities', '?view=search');
        }}>{t(k('cancel'))}</Button>
      </div>
    </form> : <div className="flex flex-wrap gap-2">
      {batch && <Button size="sm" className={touch} variant="secondary" disabled={busy} onClick={() => begin(schedule, 'history')}>
        {t(k(adding ? 'search_schedule_from_history_new' : 'search_schedule_from_history'))}</Button>}
      {(schedule || !batch) && <Button size="sm" className={touch} variant="secondary" disabled={busy} onClick={() => begin(schedule, 'current')}>
        {t(k(schedule ? 'search_schedule_edit' : adding ? 'search_schedule_add' : 'search_schedule_enable'))}</Button>}
      {schedule?.status === 'active' && <>
        <Button size="sm" className={touch} variant="outline" disabled={busy || !!pending || readiness !== 'ready'} onClick={() => control('run_now')}>{t(k('search_run_now'))}</Button>
        <Button size="sm" className={touch} variant="outline" disabled={busy} onClick={() => control('pause')}>{t(k('search_schedule_pause'))}</Button>
      </>}
      {schedule?.status === 'paused' && <Button size="sm" className={touch} variant="outline" disabled={busy || readiness !== 'ready'} onClick={() => control('resume')}>{t(k('search_resume'))}</Button>}
    </div>}
    <Notice tone="alert" text={error} />
  </CardContent></Card>;
}
