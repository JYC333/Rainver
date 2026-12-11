import { useCallback, useEffect, useState } from 'react';
import { blank, DateField, Field, k, Notice, today, touch, useOperations, type Ctx } from './viewKit';
import { ContactHistory, ContactStatus } from './contactHistory';
import { LinkPicker } from './linkPicker';
import { recordName, tabOf, type Application, type Contact, type Open } from './records';
import { CONTACT_CHANNELS, CONTACT_DIRECTIONS, CONTACT_RESPONSES, CONTACT_ROLES } from '../../domain';

/**
 * Supervisors, referees and other contacts in the Project, each linked
 * to any number of applications (program or funding) or none (Project level), with the
 * recorded contact history. Contact details are personal data (ADR 0030). A contact whose
 * every linked application is archived is read-only until it is linked to an active one,
 * made Project-level, or an application is restored.
 */
export function ContactsTab({ ctx, focus, onOpen }: { ctx: Ctx; focus: string | null; onOpen: Open }) {
  const canEdit = ctx.projectCanWrite !== false;
  const { ui } = ctx, { Button, Input, Textarea, Select, Tabs, TabsList, TabsTrigger, TabsContent, t } = ui;
  const { query, command, reason } = useOperations(ctx);
  const [contacts, setContacts] = useState<Contact[] | null>(null), [failed, setFailed] = useState(false);
  const [applications, setApplications] = useState<Application[]>([]);
  const empty = { name: '', role: 'supervisor', email: '', affiliation: '', note: '', application_ids: [] as string[] };
  const [adding, setAdding] = useState(false), [form, setForm] = useState(empty);
  const [editing, setEditing] = useState<(typeof empty & { id: string }) | null>(null);
  const [maintenance, setMaintenance] = useState<{contactId: string; mode: 'merge' | 'delete'; targetId: string} | null>(null);
  const [open, setOpen] = useState<string | null>(focus), [historyRevision, refreshHistory] = useState(0);
  const [category, setCategory] = useState('supervisor');
  const [entry, setEntry] = useState({ occurred_on: today(), channel: 'email', direction: 'outbound', response: 'awaiting', summary: '', next_step: '' });
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const load = useCallback(async () => {
    try {
      const [list, apps] = await Promise.all([
        query<{ items: Contact[] }>('contact.list', {}),
        query<{ items: Application[] }>('application.list', { include_archived: true }),
      ]);
      setContacts(list.items); setApplications(apps.items); setFailed(false);
    } catch { setFailed(true); }
  }, [query]);
  useEffect(() => { void load(); }, [load, ctx.projectRevision]);
  // Opened from an application: show that contact's history and bring it into view.
  const loaded = contacts !== null;
  useEffect(() => {
    if (!focus || !loaded) return;
    setOpen(focus);
    if (contacts?.some(contact => contact.id === focus && contact.role !== 'supervisor')) setCategory('other');
    document.getElementById(`plugin-phd-application-contact-${focus}`)?.scrollIntoView({ block: 'nearest' });
  }, [focus, loaded]);
  const run = async (name: string, input: Record<string, unknown>) => {
    setBusy(true); setError(''); setNotice('');
    try { await command(name, input); setNotice(t(k('saved'))); await load(); return true; } catch (e) { setError(reason(e)); await load(); return false; } finally { setBusy(false); }
  };
  const byId = new Map(applications.map(x => [x.id, x]));
  const isArchived = (id: string) => byId.get(id)?.archived === true;
  // Read-only while every linked application is archived; a Project-level contact never is.
  const frozen = (ids: string[]) => ids.length > 0 && ids.every(isArchived);
  const details = (value: typeof empty, set: (patch: Partial<typeof empty>) => void) => <>
    <div className="grid gap-3 md:grid-cols-2">
      <Field label={t(k('name'))}><Input className={touch} value={value.name} onChange={e => set({ name: e.target.value })} /></Field>
      <Field label={t(k('role_label'))}><Select ariaLabel={t(k('role_label'))} value={value.role} onChange={v => set({ role: v })} options={CONTACT_ROLES.map(v => ({ value: v, label: t(k(`role.${v}`)) }))} /></Field>
      <Field label={t(k('email'))}><Input className={touch} type="email" value={value.email} onChange={e => set({ email: e.target.value })} /></Field>
      <Field label={t(k('affiliation'))}><Input className={touch} value={value.affiliation} onChange={e => set({ affiliation: e.target.value })} /></Field>
    </div>
    <LinkPicker ctx={ctx} label={t(k('contact_applications'))} hint={t(k('contact_applications_hint'))} options={applications} value={value.application_ids} onChange={ids => set({ application_ids: ids })} emptyText={t(k('no_programs'))} />
    <Field label={t(k('contact_note'))}><Textarea value={value.note} onChange={e => set({ note: e.target.value })} /></Field>
  </>;
  const fields = (value: typeof empty) => ({ name: value.name.trim(), role: value.role, email: blank(value.email), affiliation: blank(value.affiliation), note: blank(value.note), application_ids: value.application_ids });
  const visible = contacts?.filter(contact => (contact.role === 'supervisor') === (category === 'supervisor'));
  const changeCategory = (target: string) => { setCategory(target); setOpen(null); setAdding(false); setEditing(null); setMaintenance(null); };
  return <section className="space-y-3"  aria-label={t(k('project_contacts'))}>
    <Tabs value={category} onValueChange={changeCategory} className="space-y-3">
      <TabsList aria-label={t(k('project_contacts'))} className="h-auto max-w-full flex-wrap justify-start">
        <TabsTrigger value="supervisor" className={touch}>{t(k('supervisors'))}</TabsTrigger>
        <TabsTrigger value="other" className={touch}>{t(k('other_contacts'))}</TabsTrigger>
      </TabsList>
    <TabsContent value={category} className="space-y-3">
    <p className="text-sm text-muted-foreground">{t(k('project_contacts_hint'))}</p>
    <Notice text={notice} /><Notice text={error} tone="alert" />
    {failed ? <Notice text={t(k('load_failed'))} tone="alert" /> : visible === undefined ? <p role="status" className="text-sm text-muted-foreground">{t(k('loading'))}</p>
      : visible.length === 0 ? <p className="text-sm text-muted-foreground">{t(k('no_contacts'))}</p>
      : <ul className="space-y-2">{visible.map(c => {
        const locked = frozen(c.application_ids);
        const action = maintenance?.contactId === c.id ? maintenance : null;
        const canDelete = !c.events && !c.application_ids.length;
        const candidates = action?.mode === 'merge' ? (contacts ?? []).filter(other => other.id !== c.id) : [];
        const survivor = candidates.find(other => other.id === action?.targetId);
        return <li key={c.id} id={`plugin-phd-application-contact-${c.id}`} className="space-y-2 rounded-md border border-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words"><span className="font-medium">{c.name}</span> <span className="text-xs text-muted-foreground">{t(k(`role.${c.role}`))}{c.affiliation ? ` · ${c.affiliation}` : ''}</span>{c.email && <span className="block text-xs text-muted-foreground">{c.email}</span>}</span>
            <div className="flex flex-wrap items-center gap-2">
              <ContactStatus ctx={ctx} contact={c} />
              {canEdit && <Button className={touch} size="sm" variant="ghost" aria-expanded={editing?.id === c.id} aria-label={t(k('edit_contact'), { name: c.name })} disabled={busy} onClick={() => { setMaintenance(null); setEditing(e => e?.id === c.id ? null : { id: c.id, name: c.name, role: c.role, email: c.email ?? '', affiliation: c.affiliation ?? '', note: c.note ?? '', application_ids: c.application_ids }); }}>{t(k('edit'))}</Button>}
              <Button className={touch} size="sm" variant="ghost" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? t(k('hide_history')) : t(k('history'), { count: c.events })}</Button>
              {canEdit && (contacts?.length ?? 0) > 1 && <Button className={touch} size="sm" variant="ghost" aria-expanded={action?.mode === 'merge'} aria-label={t(k('merge_contact_name'), {name: c.name})} disabled={busy} onClick={() => {
                setEditing(null); setMaintenance({contactId: c.id, mode: 'merge', targetId: ''});
              }}>{t(k('merge_contact'))}</Button>}
              {canEdit && canDelete && <Button className={touch} size="sm" variant="ghost" aria-expanded={action?.mode === 'delete'} aria-label={t(k('delete_contact_name'), {name: c.name})} disabled={busy} onClick={() => {
                setEditing(null); setMaintenance({contactId: c.id, mode: 'delete', targetId: ''});
              }}>{t(k('delete_contact'))}</Button>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{c.application_ids.length === 0 ? <span>{t(k('project_level'))}</span>
            : c.application_ids.map(id => { const app = byId.get(id); return app ? <Button key={id} className={touch} size="sm" variant="ghost" onClick={() => onOpen(tabOf(app.track), { id })}>{app.archived ? t(k('archived_suffix'), { name: recordName(app) }) : recordName(app)}</Button> : null; })}</div>
          {c.note && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{c.note}</p>}
          {c.last_event?.next_step && <p className="text-xs text-muted-foreground">{t(k('next_step'))}: {c.last_event.next_step}</p>}
          {locked && <p className="text-xs text-muted-foreground">{t(k('contact_archived'))}</p>}
          {canEdit && action && <div className="space-y-3 border-t border-border pt-3">
            {action.mode === 'merge' ? <>
              <p className="text-sm text-muted-foreground">{t(k('merge_contact_hint'), {name: c.name})}</p>
              <Field label={t(k('keep_contact'))}>
                <Select ariaLabel={t(k('keep_contact'))} value={action.targetId} disabled={busy}
                  options={[{value: '', label: t(k('choose_contact'))}, ...candidates.map(other => ({
                    value: other.id, label: [other.name, other.email, other.affiliation, t(k(`role.${other.role}`)), t(k('history'), {count: other.events}), ...other.application_ids.map(id => { const app = byId.get(id); return app ? recordName(app) : ''; })].filter(Boolean).join(' · '),
                  }))]}
                  onChange={targetId => setMaintenance({...action, targetId})} />
              </Field>
            </> : <p className="text-sm">{t(k('delete_contact_confirm'), {name: c.name})}</p>}
            <div className="flex flex-wrap gap-2">
              <Button className={touch} size="sm" variant="destructive" disabled={busy || (action.mode === 'merge' ? !survivor : !canDelete)} onClick={async () => {
                if (action.mode === 'merge' && survivor) {
                  if (await run('contact.merge', {contact_id: c.id, target_contact_id: survivor.id})) {
                    setMaintenance(null); setCategory(survivor.role === 'supervisor' ? 'supervisor' : 'other');
                    setOpen(survivor.id); refreshHistory(value => value + 1);
                  }
                } else if (action.mode === 'delete' && await run('contact.delete', {contact_id: c.id})) {
                  setMaintenance(null); if (open === c.id) setOpen(null);
                }
              }}>{t(k(action.mode === 'merge' ? 'confirm_contact_merge' : 'delete_contact'))}</Button>
              <Button className={touch} size="sm" variant="ghost" disabled={busy} onClick={() => setMaintenance(null)}>{t(k('cancel'))}</Button>
            </div>
          </div>}
          {canEdit && editing?.id === c.id && <div className="space-y-3 border-t border-border pt-3">
            {details(editing, patch => setEditing(x => x && { ...x, ...patch }))}
            <div className="flex flex-wrap gap-2">
              <Button className={touch} size="sm" disabled={busy || !editing.name.trim() || frozen(editing.application_ids)} onClick={async () => { if (await run('contact.update', { contact_id: c.id, ...fields(editing) })) {
                setEditing(null); setCategory(editing.role === 'supervisor' ? 'supervisor' : 'other');
              } }}>{t(k('save'))}</Button>
              <Button className={touch} size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>{t(k('cancel'))}</Button>
            </div>
          </div>}
          {open === c.id && <div className="space-y-3 border-t border-border pt-3">
            <ContactHistory key={c.id} ctx={ctx} contactId={c.id} revision={historyRevision} />
            {canEdit && !locked && <>
              <p className="text-xs text-muted-foreground">{t(k('log_hint'))}</p>
              <div className="grid gap-3 md:grid-cols-4">
                <DateField ctx={ctx} label={t(k('occurred_on'))} value={entry.occurred_on} onChange={value => setEntry(v => ({ ...v, occurred_on: value }))} />
                <Field label={t(k('channel_label'))}><Select ariaLabel={t(k('channel_label'))} value={entry.channel} onChange={v => setEntry(x => ({ ...x, channel: v }))} options={CONTACT_CHANNELS.map(v => ({ value: v, label: t(k(`channel.${v}`)) }))} /></Field>
                <Field label={t(k('direction_label'))}><Select ariaLabel={t(k('direction_label'))} value={entry.direction} onChange={v => setEntry(x => ({ ...x, direction: v }))} options={CONTACT_DIRECTIONS.map(v => ({ value: v, label: t(k(`direction.${v}`)) }))} /></Field>
                <Field label={t(k('response_label'))}><Select ariaLabel={t(k('response_label'))} value={entry.response} onChange={v => setEntry(x => ({ ...x, response: v }))} options={CONTACT_RESPONSES.map(v => ({ value: v, label: t(k(`response.${v}`)) }))} /></Field>
              </div>
              <Field label={t(k('summary_label'))}><Textarea value={entry.summary} onChange={e => setEntry(v => ({ ...v, summary: e.target.value }))} /></Field>
              <Field label={t(k('next_step'))}><Input className={touch} value={entry.next_step} onChange={e => setEntry(v => ({ ...v, next_step: e.target.value }))} /></Field>
              <Button className={touch} size="sm" variant="outline" disabled={busy || !entry.summary.trim() || !entry.occurred_on} onClick={async () => {
                if (await run('contact.log_event', { contact_id: c.id, occurred_on: entry.occurred_on, channel: entry.channel, direction: entry.direction, response: entry.response, summary: entry.summary.trim(), next_step: blank(entry.next_step) })) {
                  setEntry(v => ({ ...v, summary: '', next_step: '' })); refreshHistory(value => value + 1);
                }
              }}>{t(k('log_event'))}</Button>
            </>}
          </div>}
        </li>;
      })}</ul>}
    {canEdit && (adding ? <div className="space-y-3 rounded-md border border-border p-3">
      {details(form, patch => setForm(f => ({ ...f, ...patch })))}
      <div className="flex flex-wrap gap-2">
        <Button className={touch} size="sm" disabled={busy || !form.name.trim()} onClick={async () => { if (await run('contact.create', fields(form))) { setAdding(false); setForm(empty); setCategory(form.role === 'supervisor' ? 'supervisor' : 'other'); } }}>{t(k('save'))}</Button>
        <Button className={touch} size="sm" variant="ghost" onClick={() => setAdding(false)}>{t(k('cancel'))}</Button>
      </div>
    </div> : <Button className={touch} size="sm" variant="outline" onClick={() => { setForm({ ...empty, role: category === 'supervisor' ? 'supervisor' : 'referee' }); setAdding(true); }}>{t(k('add_contact'))}</Button>)}
    </TabsContent>
    </Tabs>
  </section>;
}
