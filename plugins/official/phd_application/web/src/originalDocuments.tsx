import { useEffect, useState } from 'react';
import { Field, k, Notice, touch, type Ctx } from './viewKit';

export function OriginalDocuments({ ctx }: { ctx: Ctx }) {
  const { projectMaterialFiles: documents, Button, FileCover, Input, t } = ctx.ui;
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Awaited<ReturnType<NonNullable<typeof documents>['listOriginals']>>>();
  const [revision, refresh] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [selection, setSelection] = useState<{ file: File; key: string }>();
  const [uploaded, setUploaded] = useState(false);
  const [inputVersion, resetInput] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState<Parameters<Parameters<NonNullable<typeof documents>['watchUploads']>[0]>[0]>([]);

  useEffect(() => {
    if (!documents) return;
    let active = true;
    void documents.listOriginals(offset).then(result => {
      if (active) { setPage(result); setLoadError(false); }
    }, () => {
      if (active) { setPage(undefined); setLoadError(true); }
    });
    return () => { active = false; };
  }, [documents, offset, revision, ctx.projectRevision]);

  // One that is no longer on its way is in the list now, also when it was started before this page was opened.
  useEffect(() => {
    if (!documents) return;
    let known = 0;
    return documents.watchUploads(next => {
      setSending(next);
      if (next.length < known) refresh(value => value + 1);
      known = next.length;
    });
  }, [documents]);

  if (!documents) return null;

  async function upload() {
    if (!documents || !selection || busy) return;
    setUploaded(false);
    setError('');
    if (!/\.(pdf|docx)$/i.test(selection.file.name) || !selection.file.size) {
      setError('invalid_original');
      return;
    }
    setBusy(true);
    try {
      await documents.uploadOriginal(selection.file, selection.key);
      setSelection(undefined);
      resetInput(value => value + 1);
      setUploaded(true);
      setOffset(0);
      refresh(value => value + 1);
    } catch (failure) {
      const status = (failure as { status?: number }).status;
      setError(status === 413 || status === 422 ? 'invalid_original' : 'original_upload_failed');
    } finally {
      setBusy(false);
    }
  }

  async function download(id: string) {
    if (!documents || busy) return;
    setBusy(true);
    setError('');
    try {
      await documents.downloadOriginal(id);
    } catch {
      setError('original_download_failed');
      refresh(value => value + 1);
    } finally {
      setBusy(false);
    }
  }

  const changePage = (next: number) => { setPage(undefined); setOffset(next); };
  return <div className="space-y-3">
    {ctx.projectCanWrite === true && <form className="space-y-2" onSubmit={event => { event.preventDefault(); void upload(); }}>
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t(k('choose_local_file'))}>
          <Input key={inputVersion} type="file" accept=".pdf,.docx" className={touch} disabled={busy} onChange={event => {
            const file = event.target.files?.[0];
            setSelection(file ? { file, key: crypto.randomUUID() } : undefined);
            setError('');
            setUploaded(false);
          }} />
        </Field>
        <Button size="sm" className={touch} disabled={busy || !selection}>{t(k('upload_original'))}</Button>
      </div>
      <p className="text-xs text-muted-foreground">{t(k('original_upload_hint'))}</p>
    </form>}
    {sending.map(item => {
      const percent = Math.floor(item.received / item.total * 100), title = t(k('uploading_original'), { title: item.name });
      return <div key={item.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border p-3 text-sm">
        <div className="min-w-0 flex-1 basis-48 space-y-1.5">
          <p className="break-all">{title}</p>
          <div role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
          </div>
        </div>
        {item.id && /\.pdf$/i.test(item.name) && <Button type="button" size="sm" variant="outline" className={touch} onClick={() => documents.readUpload(item.id!)}>{t(k('read_uploading_original'))}</Button>}
      </div>;
    })}
    {uploaded && <Notice text={t(k('original_uploaded'))} />}
    {error && <Notice text={t(k(error))} tone="alert" />}
    {loadError ? <div className="space-y-2">
      <Notice text={t(k('load_failed'))} tone="alert" />
      <Button size="sm" variant="outline" className={touch} onClick={() => refresh(value => value + 1)}>{t(k('retry'))}</Button>
    </div> : !page ? <Notice text={t(k('loading'))} />
      : !page.items.length ? <Notice text={t(k('no_originals'))} />
      : <ul className="divide-y divide-border rounded-md border border-border">
        {page.items.map(item => <li key={item.id} className="flex items-center gap-3 p-3">
          <FileCover address={item.cover} />
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
          {item.canRead
            ? <button type="button" className={`${touch} min-w-0 break-all text-left text-sm text-accent-foreground hover:underline`}
              aria-label={t(k('read_named_original'), { title: item.title })} onClick={() => documents.readOriginal(item.id)}>{item.title}</button>
            : <span className="min-w-0 break-all text-sm">{item.title}</span>}
          {item.canOpen && <Button size="sm" variant="outline" className={touch} disabled={busy}
            aria-label={t(k('download_named_original'), { title: item.title })}
            onClick={() => void download(item.id)}>{t(k('download_original'))}</Button>}
          </div>
        </li>)}
      </ul>}
    {page && <div className="flex flex-wrap gap-2">
      {offset > 0 && <Button size="sm" variant="outline" className={touch} disabled={busy}
        onClick={() => changePage(Math.max(0, offset - 50))}>{t(k('previous_page'))}</Button>}
      {page.more && <Button size="sm" variant="outline" className={touch} disabled={busy}
        onClick={() => changePage(offset + page.items.length)}>{t(k('next_page'))}</Button>}
    </div>}
  </div>;
}
