import { useEffect, useState } from 'react';
import { Field, k, Notice, touch, type Ctx } from './viewKit';

type ProjectNote = Awaited<ReturnType<NonNullable<Ctx['ui']['projectDocuments']>['createNote']>>;

export function ProjectNoteBrowser({ ctx, onChoose, disabled = false }: {
  ctx: Ctx;
  onChoose?: (id: string) => void | Promise<void>;
  disabled?: boolean;
}) {
  const { projectDocuments: documents, Button, Input, NoteLink, t } = ctx.ui;
  const [items, setItems] = useState<ProjectNote[] | null>(null);
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [title, setTitle] = useState('');
  const [created, setCreated] = useState<ProjectNote | null>(null);
  const [busy, setBusy] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);
  const [revision, refresh] = useState(0);
  const canWrite = ctx.projectCanWrite === true && !disabled;
  useEffect(() => {
    if (!documents) return;
    let active = true;
    void documents.listNotes(offset).then(page => {
      if (active) { setItems(page.items); setMore(page.more); setReadFailed(false); }
    }, () => {
      if (active) { setItems(null); setReadFailed(true); }
    });
    return () => { active = false; };
  }, [documents, offset, ctx.projectRevision, revision]);
  if (!documents) return null;
  const changePage = (next: number) => { setItems(null); setReadFailed(false); setOffset(next); };
  const create = async () => {
    setBusy(true); setWriteFailed(false); setCreated(null);
    try {
      const note = await documents.createNote(title.trim());
      setTitle(''); setCreated(note); setOffset(0); refresh(value => value + 1);
      await onChoose?.(note.id);
    } catch { setWriteFailed(true); }
    finally { setBusy(false); }
  };
  return <div className="space-y-3">
    {canWrite && <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); if (!busy && title.trim()) void create(); }}>
      <Field label={t(k('new_note_title'))}><Input className={touch} maxLength={200} value={title} onChange={event => setTitle(event.target.value)} /></Field>
      <Button className={touch} size="sm" disabled={busy || !title.trim()}>{t(k('create_note'))}</Button>
    </form>}
    {writeFailed && <Notice text={t(k('create_note_failed'))} tone="alert" />}
    {created && <p role="status" className="text-sm">{t(k('note_created'))} <NoteLink noteId={created.id}>{created.title}</NoteLink></p>}
    {readFailed ? <div className="space-y-2"><Notice text={t(k('load_failed'))} tone="alert" /><Button size="sm" variant="outline" className={touch} onClick={() => refresh(v => v + 1)}>{t(k('retry'))}</Button></div>
      : items === null ? <Notice text={t(k('loading'))} />
      : items.length === 0 ? <Notice text={t(k('no_project_notes'))} />
      : <ul className="divide-y divide-border rounded-md border border-border">{items.map(note => <li key={note.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
        <span className="min-w-0 break-words text-sm">{note.title || t(k('untitled'))} <span className="text-xs text-muted-foreground">{t(k('version'), { version: note.version })}</span></span>
        {onChoose ? <Button size="sm" variant="outline" className={touch} disabled={!canWrite || busy} onClick={() => void onChoose(note.id)}>{t(k('choose_note'))}</Button>
          : <NoteLink noteId={note.id}>{t(k('open_in_notes'))}</NoteLink>}
      </li>)}</ul>}
    {!readFailed && items && <div className="flex flex-wrap gap-2">
      {offset > 0 && <Button size="sm" className={touch} variant="outline" onClick={() => changePage(Math.max(0, offset - 50))}>{t(k('previous_page'))}</Button>}
      {more && <Button size="sm" className={touch} variant="outline" onClick={() => changePage(offset + items.length)}>{t(k('next_page'))}</Button>}
    </div>}
  </div>;
}
