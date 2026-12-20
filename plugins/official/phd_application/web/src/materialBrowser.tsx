import { useEffect, useState } from 'react';
import { Field, k, Notice, touch, type Ctx } from './viewKit';
import { OriginalDocuments } from './originalDocuments';
import { ProjectNoteBrowser } from './projectNoteBrowser';
import { LibraryTab } from './libraryTab';
import { ReadingTab } from './readingTab';
import type { Open } from './records';

export function MaterialBrowser({ ctx, onOpen }: { ctx: Ctx; onOpen: Open }) {
  const { Tabs, TabsList, TabsTrigger, TabsContent, t } = ctx.ui;
  const params = new URLSearchParams(ctx.ui.entrySearch);
  const view = params.get('view');
  const tab = view === 'files' || view === 'originals' || view === 'library' || view === 'reading' ? view : 'notes';
  return <Tabs value={tab} onValueChange={value => ctx.ui.setEntrySearch(value === 'notes' ? '' : `?view=${value}`)} className="space-y-3">
    <TabsList aria-label={t(k('materials'))} className="h-auto max-w-full flex-wrap justify-start">
      <TabsTrigger value="notes" className={touch}>{t(k('browse_notes'))}</TabsTrigger>
      <TabsTrigger value="files" className={touch}>{t(k('browse_files'))}</TabsTrigger>
      <TabsTrigger value="originals" className={touch}>{t(k('browse_originals'))}</TabsTrigger>
      <TabsTrigger value="library" className={touch}>{t(k('tab.library'))}</TabsTrigger>
      <TabsTrigger value="reading" className={touch}>{t(k('reading.tab'))}</TabsTrigger>
    </TabsList>
    <TabsContent value="notes"><ProjectNoteBrowser ctx={ctx} /></TabsContent>
    <TabsContent value="files"><ProjectFileBrowser ctx={ctx} /></TabsContent>
    <TabsContent value="originals"><OriginalDocuments ctx={ctx} /></TabsContent>
    <TabsContent value="library"><LibraryTab ctx={ctx} onOpen={onOpen} /></TabsContent>
    <TabsContent value="reading"><ReadingTab ctx={ctx} /></TabsContent>
  </Tabs>;
}

function ProjectFileBrowser({ ctx }: { ctx: Ctx }) {
  const { projectMaterialFiles: documents, Button, Input, Select, ProjectFilesLink, t } = ctx.ui;
  const [folders, setFolders] = useState<{ id: string; name: string }[] | null>(null);
  const [moreFolders, setMoreFolders] = useState(false);
  const [folderOffset, setFolderOffset] = useState(0);
  const [folder, setFolder] = useState('');
  const [directory, setDirectory] = useState('.');
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets.at(-1)!;
  const [directoryPage, setDirectoryPage] = useState<Awaited<ReturnType<NonNullable<typeof documents>['listFiles']>> | null>(null);
  const [folderFailed, setFolderFailed] = useState(false);
  const [treeFailed, setTreeFailed] = useState(false);
  const [revision, refresh] = useState(0);
  const [upload, setUpload] = useState<File | null>(null);
  const [saved, setSaved] = useState<{ folder: string; path: string } | null>(null);
  const [writeError, setWriteError] = useState('');
  const [busy, setBusy] = useState(false);
  const goTo = (path: string) => { setDirectory(path); setOffsets([0]); setDirectoryPage(null); setTreeFailed(false); setUpload(null); };
  useEffect(() => {
    if (!documents) return;
    let active = true;
    void documents.listFolders(folderOffset).then(page => {
      if (!active) return;
      setFolders(page.items); setMoreFolders(page.more); setFolderFailed(false);
    }, () => { if (active) { setFolders(null); setFolderFailed(true); } });
    return () => { active = false; };
  }, [documents, folderOffset, ctx.projectRevision, revision]);
  useEffect(() => {
    if (folders && !folders.some(item => item.id === folder) && (folder || folders.length)) {
      setFolder(folders[0]?.id ?? ''); goTo('.');
    }
  }, [folders, folder]);
  useEffect(() => {
    if (!documents || !folder || !folders?.some(item => item.id === folder)) return;
    let active = true;
    void documents.listFiles(folder, directory, offset).then(page => {
      if (active) { setDirectoryPage(page); setTreeFailed(false); }
    }, () => {
      if (active) { setDirectoryPage(null); setTreeFailed(true); }
    });
    return () => { active = false; };
  }, [documents, folder, folders, directory, offset, ctx.projectRevision, revision]);
  if (!documents) return null;
  const navigateFolders = (next: number) => { setFolders(null); setFolder(''); goTo('.'); setFolderOffset(next); };
  const uploadFile = async () => {
    if (!upload) return;
    setBusy(true); setWriteError(''); setSaved(null);
    try {
      const path = await documents.uploadText(folder, directory, upload);
      setSaved({ folder, path }); setUpload(null); refresh(value => value + 1);
    } catch (error) {
      if ((error as {status?: number})?.status === 409) setWriteError('upload_conflict');
      else if (error instanceof Error && error.message === 'upload_in_progress') setWriteError('upload_in_progress');
      else setWriteError(error instanceof Error && error.message === 'unsupported_file' ? 'unsupported_upload' : 'upload_failed');
    } finally { setBusy(false); }
  };
  return <div className="space-y-3">
    <ProjectFilesLink>{t(k('manage_workspaces'))}</ProjectFilesLink>
    {folderFailed ? <div className="space-y-2"><Notice text={t(k('load_failed'))} tone="alert" /><Button size="sm" variant="outline" className={touch} onClick={() => refresh(v => v + 1)}>{t(k('retry'))}</Button></div>
      : folders === null ? <Notice text={t(k('loading'))} />
      : folders.length === 0 ? <Notice text={t(k('no_project_folders'))} />
      : <div className="space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t(k('workspace_folder'))}><Select ariaLabel={t(k('workspace_folder'))} className="max-w-full max-md:[&>button]:min-h-[44px]" disabled={busy} value={folder} onChange={id => { setFolder(id); goTo('.'); }} options={folders.map(item => ({ value: item.id, label: item.name }))} /></Field>
          {folderOffset > 0 && <Button size="sm" variant="outline" className={touch} disabled={busy} onClick={() => navigateFolders(Math.max(0, folderOffset - 50))}>{t(k('previous_page'))}</Button>}
          {moreFolders && <Button size="sm" variant="outline" className={touch} disabled={busy} onClick={() => navigateFolders(folderOffset + folders.length)}>{t(k('next_page'))}</Button>}
        </div>
        {directory !== '.' && <div className="flex flex-wrap items-center gap-2">
          <Button size="icon" variant="ghost" className="max-md:size-11" disabled={busy}
            aria-label={t(k('parent_folder'))} title={t(k('parent_folder'))}
            onClick={() => goTo(directory.split('/').slice(0, -1).join('/') || '.')}><span aria-hidden="true">↑</span></Button>
          <span className="min-w-0 break-all text-sm text-muted-foreground">{directory}</span>
        </div>}
        {treeFailed ? <div className="space-y-2"><Notice text={t(k('load_failed'))} tone="alert" /><Button size="sm" variant="outline" className={touch} onClick={() => refresh(v => v + 1)}>{t(k('retry'))}</Button></div>
          : directoryPage === null ? <Notice text={t(k('loading'))} />
          : directoryPage.items.length === 0 ? <Notice text={t(k('no_project_files'))} />
          : <ul className="divide-y divide-border rounded-md border border-border">{directoryPage.items.map(entry => <li key={entry.path} className="flex flex-wrap items-center justify-between gap-2 p-3">
            <span className="min-w-0 break-all text-sm">{entry.name}</span>
            {entry.type === 'dir' ? <Button size="sm" variant="outline" className={touch} disabled={busy} onClick={() => goTo(entry.path)}>{t(k('open_folder'))}</Button>
              : <ProjectFilesLink folderId={folder} path={entry.path}>{t(k('open_file'))}</ProjectFilesLink>}
          </li>)}</ul>}
        {directoryPage && <div className="flex flex-wrap gap-2">
          {offsets.length > 1 && <Button size="sm" variant="outline" className={touch} disabled={busy} onClick={() => { setDirectoryPage(null); setOffsets(value => value.slice(0, -1)); }}>{t(k('previous_page'))}</Button>}
          {typeof directoryPage.next === 'number' && <Button size="sm" variant="outline" className={touch} disabled={busy} onClick={() => { setDirectoryPage(null); setOffsets(value => [...value, directoryPage.next!]); }}>{t(k('next_page'))}</Button>}
        </div>}
        {ctx.projectCanWrite === true && directoryPage && <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (!busy) void uploadFile(); }}>
          <div className="flex flex-wrap items-end gap-2">
            <Field label={t(k('choose_local_file'))}><Input key={`${folder}:${directory}:${saved?.path ?? ''}`} type="file" className={touch} disabled={busy} onChange={event => setUpload(event.target.files?.[0] ?? null)} /></Field>
            <Button size="sm" className={touch} disabled={!upload || busy}>{t(k('upload_file'))}</Button>
          </div>
          <p className="text-xs text-muted-foreground">{t(k('text_upload_hint'))}</p>
        </form>}
        {writeError && <Notice text={t(k(writeError))} tone="alert" />}
        {saved && <p role="status" className="text-sm">{t(k('file_uploaded'))} <ProjectFilesLink folderId={saved.folder} path={saved.path}>{saved.path}</ProjectFilesLink></p>}
      </div>}
  </div>;
}
