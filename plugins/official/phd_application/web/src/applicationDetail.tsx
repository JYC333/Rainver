import { ApplicationHistory } from './applicationHistory';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ContactHistory, ContactStatus } from './contactHistory';
import { blank, DateField, deadlineLabel, Disclosure, Field, k, Notice, TaskStatusBadge, touch, useOperations, type Ctx } from './viewKit';
import { MaterialNotes } from './materialNotes';
import { preparationBlock, type Opportunity } from '../../discovery';
import { OpportunityEvidence } from './opportunityResultCards';
import { LinkPicker } from './linkPicker';
import { recordName, statusVariant, tabOf, type Application, type Contact, type Detail, type Open } from './records';
import { DEADLINE_FORM_KINDS, DECISION_STATUSES, FUNDING_SUBMISSIONS, MATERIAL_KINDS, MATERIAL_STATUSES, PERSON_DECIDED_STATUSES, PROGRESS_STATUSES } from '../../domain';

/**
 * One program application or funding record, created and read the same way from
 * either tab: a funding record linked to a program application is the very record
 * the funding tab lists. Every read and write is a declared operation through the
 * Operation Core, exactly what an authorized Agent calls.
 */
/** A new program application, or (track `funding`) a scholarship or grant, optionally applying to program applications from the start. */
export function NewApplication({ ctx, track, programs = [], appliesTo = [], onCreated, onCancel }: { ctx: Ctx; track: 'phd' | 'funding'; programs?: Application[]; appliesTo?: string[]; onCreated: (id: string) => void; onCancel: () => void }) {
  const { ui } = ctx, { Button, Input, Select, Card, CardContent, t } = ui;
  const { command, reason } = useOperations(ctx);
  const funding = track === 'funding';
  const [form, setForm] = useState({ institution: '', program: '', department: '', intake: '', source_label: '', source_url: '', kind: funding ? 'funding' : 'application', due_on: '', create_tasks: false, submission: 'separate' });
  const [links, setLinks] = useState<string[]>(appliesTo);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const set = (key: keyof typeof form) => (value: string | boolean) => setForm(f => ({ ...f, [key]: value }));
  const submit = async () => {
    if (!form.institution.trim() || !form.program.trim()) { setError(t(k(funding ? 'errors.required_funding' : 'errors.required'))); return; }
    setBusy(true); setError('');
    try {
      const source = blank(form.source_label) || blank(form.source_url) ? { label: blank(form.source_label), url: blank(form.source_url) } : null;
      const result = await command<{ application_id: string }>('application.create', {
        track, institution: form.institution.trim(), program: form.program.trim(), department: funding ? null : blank(form.department), intake: blank(form.intake), source,
        items: form.due_on ? [{ kind: form.kind, due_on: form.due_on }] : [], create_tasks: form.create_tasks,
        ...(funding ? { submission: form.submission, applies_to: links } : {}),
      });
      if ('status' in result && result.status === 'succeeded') onCreated(result.data.application_id);
    } catch (e) { setError(reason(e)); } finally { setBusy(false); }
  };
  return <Card className="mb-0"><CardContent className="space-y-4">
    <div className="space-y-1"><h3 className="text-sm font-semibold">{t(k(funding ? 'new_funding_title' : 'new_title'))}</h3><p className="text-xs text-muted-foreground">{t(k(funding ? 'submission_hint' : 'track_phd_hint'))}</p></div>
    <div className="grid gap-3 md:grid-cols-2">
      <Field label={t(k(funding ? 'funding_name' : 'institution'))}><Input className={touch} value={funding ? form.program : form.institution} onChange={e => set(funding ? 'program' : 'institution')(e.target.value)} /></Field>
      <Field label={t(k(funding ? 'funder' : 'program'))}><Input className={touch} value={funding ? form.institution : form.program} onChange={e => set(funding ? 'institution' : 'program')(e.target.value)} /></Field>
      {funding ? <Field label={t(k('submission_label'))}><Select ariaLabel={t(k('submission_label'))} value={form.submission} onChange={set('submission')} options={FUNDING_SUBMISSIONS.map(v => ({ value: v, label: t(k(`submission.${v}`)) }))} /></Field>
        : <Field label={t(k('department'))}><Input className={touch} value={form.department} onChange={e => set('department')(e.target.value)} /></Field>}
      <Field label={t(k('intake'))}><Input className={touch} value={form.intake} placeholder={t(k('intake_placeholder'))} onChange={e => set('intake')(e.target.value)} /></Field>
      <Field label={t(k('source_label'))}><Input className={touch} value={form.source_label} onChange={e => set('source_label')(e.target.value)} /></Field>
      <Field label={t(k('source_url'))}><Input className={touch} type="url" inputMode="url" value={form.source_url} placeholder="https://" onChange={e => set('source_url')(e.target.value)} /></Field>
      <Field label={t(k('first_deadline'))}><Select ariaLabel={t(k('deadline_kind_label'))} value={form.kind} onChange={set('kind')} options={DEADLINE_FORM_KINDS.map(v => ({ value: v, label: t(k(`deadline_kind.${v}`)) }))} /></Field>
      <DateField ctx={ctx} label={t(k('due_on'))} value={form.due_on} onChange={value => set('due_on')(value)} />
    </div>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-primary" checked={form.create_tasks} onChange={e => set('create_tasks')(e.target.checked)} />{t(k('create_task'))}</label>
    {funding && <LinkPicker ctx={ctx} label={t(k('applies_to'))} hint={t(k('applies_to_hint'))} options={programs.filter(a => !a.archived)} value={links} onChange={setLinks} emptyText={t(k('no_programs'))} />}
    <Notice text={error} tone="alert" />
    <div className="flex flex-wrap gap-2"><Button className={touch} disabled={busy} onClick={() => void submit()}>{busy ? t(k('saving')) : t(k('create'))}</Button><Button className={touch} variant="ghost" disabled={busy} onClick={onCancel}>{t(k('cancel'))}</Button></div>
  </CardContent></Card>;
}

export function ApplicationDetail({ ctx, applicationId, onOpen }: { ctx: Ctx; applicationId: string; onOpen: Open }) {
  const { ui } = ctx, { Button, Input, Textarea, Select, Badge, t, formatDay, ProposalLink } = ui;
  const { query, command, reason } = useOperations(ctx);
  const [detail, setDetail] = useState<Detail | null>(null), [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [notice, setNotice] = useState(''), [error, setError] = useState(''), [proposal, setProposal] = useState(''), [busy, setBusy] = useState(false);
  const [facts, setFacts] = useState({ institution: '', program: '', department: '', intake: '', notes: '', source_label: '', source_url: '' });
  const [progress, setProgress] = useState('preparing'), [decision, setDecision] = useState('submitted'), [resultNote, setResultNote] = useState('');
  const [snoozes,setSnoozes] = useState<Record<string,string>>();
  const snooze = async (item_id:string,snooze_hours:number) => {
    setBusy(true);
    setError('');
    try {
      const result = await command<{item_snoozes:Record<string,string>}>('reminder.update',{item_id,snooze_hours});
      if ('status' in result && result.status==='succeeded') setSnoozes(result.data.item_snoozes);
      else setError(t(k('load_failed')));
    } catch { setError(t(k('load_failed'))); } finally { setBusy(false); }
  };
  const newItem = {kind: '', label: '', due_on: '', create_task: false, evidence: ''};
  const [deadline, setDeadline] = useState(newItem);
  const [material, setMaterial] = useState({ kind: 'other', label: '' });
  const [linking, setLinking] = useState<{ id: string; type: string; ref: string } | null>(null);
  const [notesOpen, setNotesOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; label: string; due_on: string; evidence: string } | null>(null);
  const [submission, setSubmission] = useState('separate'), [linkTarget, setLinkTarget] = useState('');
  const [candidates, setCandidates] = useState<Application[]>([]);
  const lastRead = useRef(0);
  const baseline = useRef<{ facts: typeof facts; progress: string; submission: string } | null>(null);
  const load = useCallback(async (resetDrafts = false) => {
    const read = ++lastRead.current;
    try {
      const data = await query<Detail>('application.get', { application_id: applicationId });
      if (read !== lastRead.current) return;
      setDetail(data); setState('ready');
      void query<{item_snoozes:Record<string,string>}>('reminder.get',{}).then(value=>{
        if (read===lastRead.current) setSnoozes(value.item_snoozes);
      },()=>{if (read===lastRead.current) setError(t(k('load_failed')));});
      const a = data.application;
      const next = {
        facts: { institution: a.institution, program: a.program, department: a.department ?? '', intake: a.intake ?? '', notes: a.notes ?? '', source_label: a.source?.label ?? '', source_url: a.source?.url ?? '' },
        progress: (PROGRESS_STATUSES as readonly string[]).includes(a.status) ? a.status : 'preparing',
        submission: a.submission ?? 'separate',
      };
      const previous = baseline.current;
      baseline.current = next;
      setFacts(draft => !resetDrafts && previous && JSON.stringify(draft) !== JSON.stringify(previous.facts) ? draft : next.facts);
      setProgress(draft => !resetDrafts && previous && draft !== previous.progress ? draft : next.progress);
      setSubmission(draft => !resetDrafts && previous && draft !== previous.submission ? draft : next.submission);
      // The records on the other side of a funding link that this one could still be linked to.
      const other = await query<{ items: Application[] }>('application.list', { track: a.track === 'funding' ? 'phd' : 'funding' });
      const linked = new Set(a.track === 'funding' ? a.applies_to : a.funding_ids);
      if (read !== lastRead.current) return;
      setCandidates(other.items.filter(x => !linked.has(x.id)));
      if (resetDrafts) setLinkTarget('');
      // An archived application is read-only: an editor opened before archiving closes.
      if (a.archived) { setEditing(null); setLinking(null); }
    } catch { if (read === lastRead.current) setState('error'); }
  }, [query, applicationId]);
  useEffect(() => { void load(); }, [load, ctx.projectRevision]);
  const run = async (name: string, input: Record<string, unknown>, done: string) => {
    setBusy(true); setNotice(''); setError('');
    try {
      const result = await command(name, input);
      if ('status' in result && result.status === 'pending_approval') { setProposal(result.proposal_id); setNotice(t(k('pending'))); }
      else setNotice(t(k(done)));
      await load(true);
      return true;
    } catch (e) { setError(reason(e)); await load(); return false; } finally { setBusy(false); }
  };
  if (state === 'loading' && !detail) return <p role="status" className="text-sm text-muted-foreground">{t(k('loading'))}</p>;
  if (state === 'error' || !detail) return <div className="space-y-2"><Notice text={t(k('load_failed'))} tone="alert" /><Button className={touch} variant="outline" size="sm" onClick={() => void load()}>{t(k('retry'))}</Button></div>;
  const a = detail.application;
  const canEdit = ctx.projectCanWrite !== false;
  const editable = canEdit && !a.archived;
  const funding = a.track === 'funding', automatic = a.submission === 'automatic';
  const deadlineKind = deadline.kind || (funding ? 'funding' : 'application');
  const decisions = DECISION_STATUSES.filter(v => v !== 'submitted' || (!automatic && a.status !== 'offer'));
  const sourceUrl = a.source?.url && /^https?:\/\//i.test(a.source.url) ? a.source.url : null;
  const offerDeadline = a.status === 'offer' ? detail.items
    .filter((item): item is typeof item & {due_on: string} => item.kind === 'offer_reply' && !item.duplicate_of && !!item.due_on)
    .sort((first, second) => first.due_on.localeCompare(second.due_on))[0] : undefined;
  const result = PERSON_DECIDED_STATUSES.some(status => status === a.status);
  return <div className="space-y-4">
    <header><h3 className="break-words text-xl font-semibold">{a.program}</h3><p className="text-sm text-muted-foreground">{a.institution}</p></header>
    <ui.Card className="mb-0"><ui.CardContent className="space-y-3">
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div><dt className="text-xs text-muted-foreground">{t(k('current_status'))}</dt><dd><Badge variant={statusVariant(a.status)}>{t(k(`status.${a.status}`))}</Badge></dd></div>
        <div><dt className="text-xs text-muted-foreground">{t(k('next_deadline'))}</dt><dd>{a.next_deadline ? deadlineLabel(ui, a.next_deadline) : t(k('no_deadline'))}</dd></div>
        <div><dt className="text-xs text-muted-foreground">{t(k('materials'))}</dt><dd>{automatic ? t(k('no_checklist')) : t(k('materials_progress'), a.materials)}</dd></div>
      </dl>
      {a.status === 'offer' && detail.items.some(item => item.kind === 'offer_reply' && item.state === 'action') && <div className="space-y-1 text-sm">
        <Badge variant="warning">{t(k('offer_awaiting_response'))}</Badge>
        {offerDeadline && <p>{deadlineLabel(ui, offerDeadline)} {offerDeadline.task_id && <ui.TaskLink id={offerDeadline.task_id}>{t(k('open_task'))}</ui.TaskLink>}</p>}
      </div>}
      {result && <p className="text-sm font-medium">{t(k('confirmed_result'), { result: t(k(`status.${a.status}`)) })}</p>}
      {a.result_note && <p className="break-words text-sm text-muted-foreground">{a.result_note}</p>}
    </ui.CardContent></ui.Card>
    <Notice text={notice} />{proposal && <ProposalLink id={proposal} />}<Notice text={error} tone="alert" />
    {detail.outreach && <ui.Card><ui.CardContent className="space-y-3">
      <ui.CardTitle>{t(k('outreach_title'))}</ui.CardTitle>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {detail.outreach.task ? <>
          <ui.TaskLink id={detail.outreach.task.id}>{detail.outreach.task.title || t(k('outreach_task'))}</ui.TaskLink>
          <TaskStatusBadge ctx={ctx} status={detail.outreach.task.status} />
        </> : <Notice text={t(k('outreach_task_unavailable'))} />}
      </div>
      <div className="space-y-2 text-sm">
        <a className="break-words underline underline-offset-4" href={detail.outreach.opportunity.source} target="_blank" rel="noreferrer">{detail.outreach.opportunity.title}</a>
        {detail.outreach.current_opportunity && <CurrentOpportunityEvidence ctx={ctx} item={detail.outreach.current_opportunity} original={detail.outreach.opportunity} />}
        {!detail.outreach.current_opportunity && <OpportunityEvidence ctx={ctx} item={detail.outreach.opportunity} />}
      </div>
      {editable && <>
        {ui.renderAgentSetup({ label: k('research_outreach'), setupLabel: k('set_up_outreach_assistant'), setupEntry: 'board' })}
        <Notice text={t(k('outreach_draft_hint'))} />
      </>}
    </ui.CardContent></ui.Card>}
    <Disclosure title={t(k('status_section'))}><section className="space-y-3" aria-label={t(k('status_section'))}>
      <Field label={t(k('result_note'))}><Input className={touch} disabled={!editable} value={resultNote} onChange={e => setResultNote(e.target.value)} /></Field>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2"><Field label={t(k('progress_label'))}><Select ariaLabel={t(k('progress_label'))} disabled={!editable} value={progress} onChange={setProgress} options={PROGRESS_STATUSES.map(v => ({ value: v, label: t(k(`status.${v}`)) }))} /></Field>
          <Button className={touch} size="sm" variant="outline" disabled={busy || !editable} onClick={() => void run('application.update_status', { application_id: a.id, status: progress, ...(resultNote.trim() ? { result_note: resultNote.trim() } : {}) }, 'saved')}>{t(k('record_progress'))}</Button></div>
        <div className="space-y-2"><Field label={t(k('decision_label'))} hint={t(k('decision_hint'))}><Select ariaLabel={t(k('decision_label'))} disabled={!editable} value={decisions.includes(decision as never) ? decision : decisions[0]!} onChange={setDecision} options={decisions.map(v => ({ value: v, label: t(k(`status.${v}`)) }))} /></Field>
          <Button className={touch} size="sm" variant="outline" disabled={busy || !editable} onClick={() => void run('application.propose_status', { application_id: a.id, status: decisions.includes(decision as never) ? decision : decisions[0]!, ...(resultNote.trim() ? { result_note: resultNote.trim() } : {}) }, 'saved')}>{t(k('propose_decision'))}</Button></div>
      </div>
    </section></Disclosure>
    <section className="space-y-3 border-t border-border pt-4" aria-label={t(k('deadlines'))}>
      <h4 className="text-sm font-semibold">{t(k('deadlines'))}</h4>
      {detail.items.some(item => !item.duplicate_of) ? <ul className="space-y-2">{detail.items.filter(item => !item.duplicate_of).map(d => {
        const until = snoozes?.[d.id];
        const paused = until && Date.parse(until)>Date.now();
        const name = d.label || t(k(`deadline_kind.${d.kind}`));
        const patch = (input: Record<string, unknown>) => run('item.update', {
          application_id: a.id, item_id: d.id, expected_revision: d.revision, ...input,
        }, 'saved');
        return <li key={d.id} className="space-y-3 rounded-md border border-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words"><span className="font-medium">{d.due_on ? d.official_at ? ui.formatInstant(d.official_at) : formatDay(d.due_on) : t(k('home_reason_no_date'))}</span> · {name}{d.task_id && d.id !== offerDeadline?.id && <span className="ml-2"><ui.TaskLink id={d.task_id}>{t(k('open_task'))}</ui.TaskLink></span>}
              <Badge className="ml-2" variant={d.state === 'review' ? 'warning' : 'muted'}>{t(k(`item_state.${d.state}`))}</Badge>{d.attended && <Badge className="ml-2" variant="success">{t(k('interview_attended'))}</Badge>}</span>
            <div className="flex flex-wrap items-center gap-2">
              {snoozes && !['done','cancelled'].includes(d.state) && <>
                {paused && <span>{t(k('remind_until'))} {ui.formatInstant(until)}</span>}
                <Button className={touch} size="sm" variant="outline" disabled={busy} onClick={()=>void snooze(d.id,paused?0:24)}>
                  {t(k(paused?'remind_item_resume':'remind_item_pause'))}
                </Button>
              </>}
              <Button className={touch} size="sm" variant="ghost" disabled={busy || !editable} aria-expanded={editing?.id === d.id} aria-label={t(k('edit_deadline'), { label: name })} onClick={() => setEditing(e => e?.id === d.id ? null : { id: d.id, label: d.label ?? '', due_on: d.due_on ?? '', evidence: d.evidence ?? '' })}>{t(k('edit'))}</Button>
              <Button className={touch} size="sm" variant="ghost" disabled={busy || !editable} aria-label={t(k('remove_deadline'), { label: name })} onClick={() => void patch({transition: 'cancel'})}>{t(k('remove'))}</Button>
            </div>
          </div>
          {(d.state === 'review' || d.task_unavailable || d.settlement_pending || d.official_task_changed) && <div className="flex flex-wrap items-center gap-2">
            {d.state === 'review' && <span>{t(k('item_review_dates'))}</span>}
            {d.task_unavailable && <span>{t(k('item_unavailable_task'))}</span>}
            {d.settlement_pending && <span>{t(k('item_settlement_pending'))}</span>}
            {d.official_task_changed && <span>{t(k('item_official_date_changed'))}</span>}
            {editable && d.settlement_pending && <Button size="sm" variant="outline" disabled={busy}
              onClick={() => void patch({transition: 'settle_task'})}>{t(k('item_transition.settle_task'))}</Button>}
            {editable && d.official_task_changed && <Button size="sm" variant="outline" disabled={busy}
              onClick={() => void patch({transition: 'sync_official_date'})}>{t(k('item_transition.sync_official_date'))}</Button>}
          </div>}
          {editable && editing?.id === d.id && <div className="space-y-3 border-t border-border pt-3">
            <div className="grid gap-3 md:grid-cols-3">
              <Field label={t(k('deadline_label'))}><Input className={touch} value={editing.label} onChange={e => setEditing(x => x && { ...x, label: e.target.value })} /></Field>
              <DateField ctx={ctx} label={t(k('due_on'))} value={editing.due_on} onChange={value => setEditing(x => x && { ...x, due_on: value })} />
            </div>
            <Field label={t(k('item_evidence'))}><Textarea maxLength={1000} value={editing.evidence}
              onChange={e => setEditing(x => x && {...x, evidence: e.target.value})} /></Field>
            <div className="flex flex-wrap gap-2">
              <Button className={touch} size="sm" disabled={busy} onClick={async () => {
                if (await patch({evidence: blank(editing.evidence) ?? undefined, label: blank(editing.label),
                  ...(editing.due_on !== (d.due_on ?? '') && {due_on: blank(editing.due_on)})})) setEditing(null);
              }}>{t(k('save'))}</Button>
              {d.state === 'action' && !d.task_id && <Button className={touch} size="sm" variant="outline" disabled={busy}
                onClick={async () => {
                  if (await patch({link_task: true})) setEditing(null);
                }}>{t(k(d.task_unavailable ? 'item_rebuild_task' : 'item_link_task'))}</Button>}
              {d.available_official_at && <Button className={touch} size="sm" variant="outline" disabled={busy}
                onClick={async () => {
                  if (await patch({transition: 'follow_official_date'})) setEditing(null);
                }}>{t(k('item_transition.follow_official_date'), {date: ui.formatInstant(d.available_official_at)})}</Button>}
              {(d.state === 'review' ? ['reopen','cancel']
                : d.state === 'waiting' && d.kind === 'supplement' ? ['confirmed','reopen','cancel']
                : d.state === 'action' && d.kind === 'supplement' ? ['sent','cancel']
                : d.state === 'action' && !['offer_reply','application','funding'].includes(d.kind) ? ['complete','cancel']
                : d.state === 'done' || d.state === 'cancelled' ? ['reopen'] : [])
                .filter(transition => transition !== 'reopen' || d.can_reopen)
                .map(transition => <Button key={transition} className={touch} size="sm" variant="outline"
                  disabled={busy || (['sent','confirmed'].includes(transition) && !editing.evidence.trim())}
                  onClick={async () => {
                    if (await patch({transition, evidence: blank(editing.evidence) ?? undefined,
                      ...(transition === 'reopen' && editing.due_on !== (d.due_on ?? '') && {due_on: blank(editing.due_on)})})) setEditing(null);
                  }}>{t(k(`item_transition.${transition}`))}</Button>)}
              <Button className={touch} size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>{t(k('cancel'))}</Button>
            </div>
          </div>}
        </li>;
      })}</ul>
        : <p className="text-sm text-muted-foreground">{t(k('no_deadlines'))}</p>}
      {editable && <Disclosure title={t(k('add_deadline'))}>
        <div className="grid gap-3 md:grid-cols-3">
          <Field label={t(k('deadline_kind_label'))}><Select ariaLabel={t(k('deadline_kind_label'))} disabled={!editable} value={deadlineKind} onChange={v => setDeadline(d => ({ ...d, kind: v }))} options={DEADLINE_FORM_KINDS.map(v => ({ value: v, label: t(k(`deadline_kind.${v}`)) }))} /></Field>
          <Field label={t(k('deadline_label'))}><Input className={touch} disabled={!editable} value={deadline.label} onChange={e => setDeadline(d => ({ ...d, label: e.target.value }))} /></Field>
          <DateField ctx={ctx} label={t(k('due_on'))} disabled={!editable} value={deadline.due_on} onChange={value => setDeadline(d => ({ ...d, due_on: value }))} />
        </div>
        {(deadlineKind === 'supplement' || deadlineKind === 'offer_reply') &&
          <Field label={t(k('item_evidence'))}><Textarea maxLength={1000} value={deadline.evidence}
            onChange={e => setDeadline(d => ({...d, evidence: e.target.value}))} /></Field>}
        <div className="flex flex-wrap items-center gap-3">
          {deadlineKind !== 'supplement' && deadlineKind !== 'offer_reply' && deadlineKind !== 'meeting' &&
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-primary" disabled={!editable} checked={deadline.create_task} onChange={e => setDeadline(d => ({ ...d, create_task: e.target.checked }))} />{t(k('create_task'))}</label>}
          <Button className={touch} size="sm" variant="outline"
            disabled={busy || !editable || (['supplement','offer_reply'].includes(deadlineKind) ? !deadline.evidence.trim() : !deadline.due_on)}
            onClick={async () => {
              const needsEvidence = ['supplement', 'offer_reply'].includes(deadlineKind);
              const saved = await run('item.create', {
                application_id: a.id, expected_revision: a.revision, kind: deadlineKind,
                label: blank(deadline.label), due_on: blank(deadline.due_on),
                ...(needsEvidence ? {evidence: deadline.evidence.trim()} : {create_task: deadline.create_task}),
              }, 'saved');
              if (saved) setDeadline(newItem);
            }}>{t(k('add_deadline'))}</Button>
        </div>
      </Disclosure>}
    </section>
    {automatic ? <section className="space-y-2 border-t border-border pt-4" aria-label={t(k('materials'))}>
      <h4 className="text-sm font-semibold">{t(k('materials'))}</h4>
      <p className="text-sm text-muted-foreground">{t(k('automatic_no_checklist'))}</p>
    </section> : <section className="space-y-3 border-t border-border pt-4" aria-label={t(k('materials'))}>
      <h4 className="text-sm font-semibold">{t(k('materials'))} <span className="font-normal text-muted-foreground">{t(k('materials_progress'), a.materials)}</span></h4>
      <ul className="space-y-2">{detail.materials.map(m => {
        const name = m.label || t(k(`material_kind.${m.kind}`));
        return <li key={m.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words font-medium">{name}{!m.required && <span className="ml-2 text-xs font-normal text-muted-foreground">{t(k('optional'))}</span>}</span>
            <div className="flex flex-wrap items-center gap-2">
              <Select size="sm" ariaLabel={t(k('material_status_label'), { name })} value={m.status} disabled={busy || !editable} onChange={v => void run('material.update', { material_id: m.id, status: v }, 'saved')} options={MATERIAL_STATUSES.map(v => ({ value: v, label: t(k(`material_status.${v}`)) }))} />
              <Button className={touch} size="sm" variant="outline" aria-expanded={notesOpen === m.id} aria-label={t(k('notes_and_drafts_for'), { name })} onClick={() => setNotesOpen(o => o === m.id ? null : m.id)}>{t(k('notes_and_drafts'))}</Button>
              <Button className={touch} size="sm" variant="ghost" disabled={busy || !editable} onClick={() => setLinking({ id: m.id, type: m.reference?.type ?? 'artifact', ref: m.reference?.id ?? '' })}>{m.reference ? t(k('change_reference')) : t(k('link_reference'))}</Button>
              <Button className={touch} size="sm" variant="ghost" disabled={busy || !editable} aria-label={t(k('remove_material'), { name })} onClick={() => void run('material.remove', { material_id: m.id }, 'saved')}>{t(k('remove'))}</Button>
            </div>
          </div>
          {m.reference && <p className="text-xs text-muted-foreground">{t(k(`reference_${m.reference.type}`))}: {m.reference.available ? m.reference.title || t(k('untitled')) : t(k('reference_unavailable'))}</p>}
          {m.note && notesOpen !== m.id && <p className="text-xs text-muted-foreground">{t(k('note_summary'), { title: m.note.available ? m.note.title || t(k('untitled')) : t(k('note_unavailable')) })}{m.sources.some(x => x.updated) ? ` · ${t(k('sources_updated'))}` : ''}</p>}
          {notesOpen === m.id && <MaterialNotes ctx={ctx} material={m} archived={!editable} onChanged={async () => { await load(); }} />}
          {editable && linking?.id === m.id && <div className="grid gap-2 md:grid-cols-[10rem_1fr_auto_auto] md:items-end">
            <Field label={t(k('reference_type'))}><Select ariaLabel={t(k('reference_type'))} value={linking.type} onChange={v => setLinking(l => l && { ...l, type: v })} options={[{ value: 'artifact', label: t(k('reference_artifact')) }, { value: 'task', label: t(k('reference_task')) }]} /></Field>
            <Field label={t(k('reference_id'))}><Input className={touch} value={linking.ref} onChange={e => setLinking(l => l && { ...l, ref: e.target.value })} /></Field>
            <Button className={touch} size="sm" disabled={busy || !linking.ref.trim()} onClick={async () => { if (await run('material.update', { material_id: m.id, reference: { type: linking.type, id: linking.ref.trim() } }, 'saved')) setLinking(null); }}>{t(k('save'))}</Button>
            {m.reference ? <Button className={touch} size="sm" variant="ghost" disabled={busy} onClick={async () => { if (await run('material.update', { material_id: m.id, reference: null }, 'saved')) setLinking(null); }}>{t(k('unlink'))}</Button>
              : <Button className={touch} size="sm" variant="ghost" onClick={() => setLinking(null)}>{t(k('cancel'))}</Button>}
          </div>}
        </li>;
      })}</ul>
      {editable && <Disclosure title={t(k('add_material'))}>
        <div className="grid gap-3 md:grid-cols-[12rem_1fr_auto] md:items-end">
          <Field label={t(k('material_kind_label'))}><Select ariaLabel={t(k('material_kind_label'))} disabled={!editable} value={material.kind} onChange={v => setMaterial(m => ({ ...m, kind: v }))} options={MATERIAL_KINDS.map(v => ({ value: v, label: t(k(`material_kind.${v}`)) }))} /></Field>
          <Field label={t(k('material_label'))}><Input className={touch} disabled={!editable} value={material.label} onChange={e => setMaterial(m => ({ ...m, label: e.target.value }))} /></Field>
          <Button className={touch} size="sm" variant="outline" disabled={busy || !editable} onClick={async () => { if (await run('material.add', { application_id: a.id, kind: material.kind, label: blank(material.label) }, 'saved')) setMaterial({ kind: 'other', label: '' }); }}>{t(k('add_material'))}</Button>
        </div>
      </Disclosure>}
    </section>}
    <LinkedRecords ctx={ctx} detail={detail} candidates={candidates} target={linkTarget} setTarget={setLinkTarget} busy={busy} onOpen={onOpen}
      onLink={id => run('funding.link', funding ? { funding_id: a.id, application_id: id } : { funding_id: id, application_id: a.id }, 'saved')}
      onUnlink={id => run('funding.unlink', funding ? { funding_id: a.id, application_id: id } : { funding_id: id, application_id: a.id }, 'saved')} />
    <RelatedContacts ctx={ctx} applicationId={a.id} onOpen={onOpen} />
    <ApplicationHistory ctx={ctx} events={detail.history} />
    <Disclosure title={t(k('facts'))}><section className="space-y-3" aria-label={t(k('facts'))}>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label={t(k(funding ? 'funder' : 'institution'))}><Input className={touch} disabled={!editable} value={facts.institution} onChange={e => setFacts(f => ({ ...f, institution: e.target.value }))} /></Field>
        <Field label={t(k(funding ? 'funding_name' : 'program'))}><Input className={touch} disabled={!editable} value={facts.program} onChange={e => setFacts(f => ({ ...f, program: e.target.value }))} /></Field>
        {funding ? <Field label={t(k('submission_label'))} hint={t(k('submission_hint'))}><Select ariaLabel={t(k('submission_label'))} disabled={!editable} value={submission} onChange={setSubmission} options={FUNDING_SUBMISSIONS.map(v => ({ value: v, label: t(k(`submission.${v}`)) }))} /></Field>
          : <Field label={t(k('department'))}><Input className={touch} disabled={!editable} value={facts.department} onChange={e => setFacts(f => ({ ...f, department: e.target.value }))} /></Field>}
        <Field label={t(k('intake'))}><Input className={touch} disabled={!editable} value={facts.intake} onChange={e => setFacts(f => ({ ...f, intake: e.target.value }))} /></Field>
        <Field label={t(k('source_label'))}><Input className={touch} disabled={!editable} value={facts.source_label} onChange={e => setFacts(f => ({ ...f, source_label: e.target.value }))} /></Field>
        <Field label={t(k('source_url'))}><Input className={touch} type="url" disabled={!editable} value={facts.source_url} onChange={e => setFacts(f => ({ ...f, source_url: e.target.value }))} /></Field>
      </div>
      <Field label={t(k('notes'))}><Textarea disabled={!editable} value={facts.notes} onChange={e => setFacts(f => ({ ...f, notes: e.target.value }))} /></Field>
      {sourceUrl && <p className="text-xs text-muted-foreground">{t(k('source'))}: <a className="underline underline-offset-2" href={sourceUrl} target="_blank" rel="noopener noreferrer">{a.source?.label || sourceUrl}</a></p>}
      {a.archived && <p className="text-xs text-muted-foreground">{t(k('application_archived_hint'))}</p>}
      <div className="flex flex-wrap gap-2">
        {editable && <Button className={touch} size="sm" disabled={busy || !facts.institution.trim() || !facts.program.trim()} onClick={() => void run('application.update', {
          application_id: a.id, revision: a.revision, institution: facts.institution.trim(), program: facts.program.trim(), intake: blank(facts.intake), notes: blank(facts.notes),
          ...(funding ? (submission !== a.submission ? { submission } : {}) : { department: blank(facts.department) }),
          source: blank(facts.source_label) || blank(facts.source_url) ? { label: blank(facts.source_label), url: blank(facts.source_url) } : null,
        }, 'saved')}>{t(k('save'))}</Button>}
        <Button className={touch} size="sm" variant="outline" disabled={busy || !canEdit} onClick={() => void run('application.update', { application_id: a.id, revision: a.revision, archived: !a.archived }, a.archived ? 'restored' : 'archived_done')}>{a.archived ? t(k('restore')) : t(k('archive'))}</Button>
      </div>
    </section></Disclosure>
  </div>;
}

/**
 * The other side of the funding links: a program application's funding records or a
 * funding record's program applications, each opened in its own tab (the same record),
 * plus linking another active one and unlinking.
 */
function LinkedRecords({ ctx, detail, candidates, target, setTarget, busy, onOpen, onLink, onUnlink }: {
  ctx: Ctx; detail: Detail; candidates: Application[]; target: string; setTarget: (id: string) => void; busy: boolean; onOpen: Open;
  onLink: (id: string) => Promise<boolean>; onUnlink: (id: string) => Promise<boolean>;
}) {
  const { Button, Badge, Select, t } = ctx.ui;
  const a = detail.application, funding = a.track === 'funding';
  const rows = funding ? detail.applies_to : detail.funding;
  const canEdit = ctx.projectCanWrite !== false;
  const options = candidates.filter(c => !c.archived);
  return <section className="space-y-3 border-t border-border pt-4" aria-label={t(k(funding ? 'linked_applications' : 'linked_funding'))}>
    <div className="space-y-1"><h4 className="text-sm font-semibold">{t(k(funding ? 'linked_applications' : 'linked_funding'))}</h4><p className="text-xs text-muted-foreground">{t(k(funding ? 'linked_applications_hint' : 'linked_funding_hint'))}</p></div>
    {rows.length ? <ul className="space-y-2">{rows.map(r => <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm">
      <span className="min-w-0 space-y-1 break-words">
        <span className="block font-medium">{recordName(r)}</span>
        <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant={statusVariant(r.status)}>{t(k(`status.${r.status}`))}</Badge>
          {r.submission && <span>{t(k(`submission.${r.submission}`))}</span>}
          {r.archived && <Badge variant="outline">{t(k('archived'))}</Badge>}
          <span>{r.next_deadline ? deadlineLabel(ctx.ui, r.next_deadline) : t(k('no_deadline'))}</span>
          {r.submission !== 'automatic' && <span>{t(k('materials_progress'), r.materials)}</span>}
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Button className={touch} size="sm" variant="outline" onClick={() => onOpen(tabOf(r.track), { id: r.id })}>{t(k('open_record'))}</Button>
        <Button className={touch} size="sm" variant="ghost" disabled={busy || !canEdit || (funding ? a.archived : r.archived)} aria-label={t(k('unlink_record'), { name: recordName(r) })} onClick={() => void onUnlink(r.id)}>{t(k('unlink'))}</Button>
      </span>
    </li>)}</ul> : <p className="text-sm text-muted-foreground">{t(k(funding ? 'no_linked_applications' : 'no_linked_funding'))}</p>}
    {canEdit && !a.archived && <div className="flex flex-wrap items-end gap-2">
      {options.length > 0 && <>
        <Field label={t(k(funding ? 'link_application_label' : 'link_funding_label'))}><Select ariaLabel={t(k(funding ? 'link_application_label' : 'link_funding_label'))} value={target || options[0]!.id} onChange={setTarget} options={options.map(o => ({ value: o.id, label: recordName(o) }))} /></Field>
        <Button className={touch} size="sm" variant="outline" disabled={busy} onClick={() => void onLink(target || options[0]!.id)}>{t(k('link'))}</Button>
      </>}
      {!funding && <Button className={touch} size="sm" variant="ghost" onClick={() => onOpen('funding', { createFor: a.id })}>{t(k('create_linked_funding'))}</Button>}
    </div>}
  </section>;
}

/** Contacts involved in this record, kept in the contacts tab (one supervisor may be linked to several applications). */
function RelatedContacts({ ctx, applicationId, onOpen }: { ctx: Ctx; applicationId: string; onOpen: Open }) {
  const { Button, t } = ctx.ui;
  const { query } = useOperations(ctx);
  const [items, setItems] = useState<Contact[] | null>(null), [failed, setFailed] = useState(false);
  const [history, setHistory] = useState<string | null>(null);
  useEffect(() => { void query<{ items: Contact[] }>('contact.list', { application_id: applicationId }).then(r => { setItems(r.items); setFailed(false); }, () => setFailed(true)); }, [query, applicationId, ctx.projectRevision]);
  return <section className="space-y-3 border-t border-border pt-4" aria-label={t(k('related_contacts'))}>
    <div className="space-y-1"><h4 className="text-sm font-semibold">{t(k('related_contacts'))}</h4><p className="text-xs text-muted-foreground">{t(k('related_contacts_hint'))}</p></div>
    {failed ? <Notice text={t(k('contacts_unavailable'))} /> : items === null ? <p role="status" className="text-sm text-muted-foreground">{t(k('loading'))}</p>
      : items.length === 0 ? <p className="text-sm text-muted-foreground">{t(k('no_related_contacts'))}</p>
      : <ul className="space-y-2">{items.map(c => <li key={c.id} className="rounded-md border border-border p-3 text-sm"><div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words"><span className="font-medium">{c.name}</span> <span className="text-xs text-muted-foreground">{t(k(`role.${c.role}`))}{c.affiliation ? ` · ${c.affiliation}` : ''}</span></span>
        <span className="flex flex-wrap items-center gap-2">
          <ContactStatus ctx={ctx} contact={c} />
          <Button className={touch} size="sm" variant="ghost" aria-expanded={history === c.id} onClick={() => setHistory(current => current === c.id ? null : c.id)}>{history === c.id ? t(k('hide_history')) : t(k('history'), { count: c.events })}</Button>
          <Button className={touch} size="sm" variant="outline" onClick={() => onOpen('contacts', { id: c.id })}>{t(k('open_contact'))}</Button>
        </span>
        </div>
        {history === c.id && <div className="mt-3"><ContactHistory key={c.id} ctx={ctx} contactId={c.id} /></div>}
      </li>)}</ul>}
    <Button className={touch} size="sm" variant="ghost" onClick={() => onOpen('contacts', {})}>{t(k('manage_contacts'))}</Button>
  </section>;
}

function CurrentOpportunityEvidence({ctx, item, original}: {ctx: Ctx; item: Opportunity; original: Opportunity}) {
  const {t, formatInstant} = ctx.ui;
  const block = preparationBlock(item, Date.now());
  const before = original.verification?.deadline;
  const after = item.verification?.deadline;
  const rescheduled = before?.kind === 'fixed' && after?.kind === 'fixed'
    && Date.parse(before.at) !== Date.parse(after.at);
  return <>
    {block && <Notice text={t(k(`errors.opportunity_${block}`))} />}
    {rescheduled && <dl className="space-y-1 text-sm">
      <div className="flex flex-wrap gap-x-2">
        <dt>{t(k('original_official_deadline'))}</dt>
        <dd><time dateTime={before.at}>{formatInstant(before.at)}</time></dd>
      </div>
      <div className="flex flex-wrap gap-x-2">
        <dt>{t(k('current_official_deadline'))}</dt>
        <dd><time dateTime={after.at}>{formatInstant(after.at)}</time></dd>
      </div>
      <div>
        <dt className="sr-only">{t(k('official_deadline_source'))}</dt>
        <dd><a className="break-words underline underline-offset-4" href={after.evidence.url} target="_blank" rel="noreferrer">
          {t(k('official_deadline_source'))}
        </a></dd>
      </div>
    </dl>}
    <OpportunityEvidence ctx={ctx} item={item} />
  </>;
}
