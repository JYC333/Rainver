import { useCallback, useEffect, useState } from 'react';
import { k, Notice, touch, useOperations, type Ctx } from './viewKit';

type Quote = { url: string; excerpt: string; evidence_ref?: string };
type Opportunity = {
  id: string; institution: string; title: string; source: string;
  verification?: { checked_at: string; status?: { evidence: Quote }; eligibility?: Quote; funding?: Quote;
    deadline?: { evidence: Quote }; conflicts: Quote[] };
};

/** Public pages this package checked for one opportunity: each quote's own address, once. */
const checkedPages = (item: Opportunity) => {
  const v = item.verification;
  if (!v) return [];
  const quotes = [v.status?.evidence, v.eligibility, v.funding, v.deadline?.evidence, ...v.conflicts];
  return [...new Set(quotes.flatMap(quote => quote?.evidence_ref ? [quote.url] : []))];
};

/**
 * Reading in this Project: the Project's one material list from the host (the same list and gates as Project
 * Reading), and the public pages this package verified for its opportunities, read through its own
 * `opportunity.list` and linked back to each opportunity record. Only addresses already recorded from public
 * original reads are shown; nothing is fetched or copied again, and no application, contact or mail data is used.
 */
export function ReadingTab({ ctx }: { ctx: Ctx }) {
  const { ui } = ctx, { Button, t, EntryLink, formatInstant } = ui;
  const ProjectReading = ui.ProjectReading;
  const { query } = useOperations(ctx);
  const [items, setItems] = useState<Opportunity[] | null>(null), [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try { setItems((await query<{ items: Opportunity[] }>('opportunity.list', {})).items); setFailed(false); }
    catch { setItems(null); setFailed(true); }
  }, [query]);
  useEffect(() => { void load(); }, [load, ctx.projectRevision]);
  const verified = (items ?? []).flatMap(item => { const pages = checkedPages(item); return pages.length ? [{ item, pages }] : []; });
  return <div className="space-y-6">
    <section className="space-y-2" aria-labelledby="phd-reading-evidence">
      <h3 id="phd-reading-evidence" className="text-base font-semibold">{t(k('reading.evidence_title'))}</h3>
      <p className="max-w-2xl text-sm text-muted-foreground">{t(k('reading.evidence_hint'))}</p>
      {failed ? <div className="space-y-2"><Notice text={t(k('load_failed'))} tone="alert" /><Button className={touch} variant="outline" size="sm" onClick={() => void load()}>{t(k('retry'))}</Button></div>
        : items === null ? <p role="status" className="text-sm text-muted-foreground">{t(k('loading'))}</p>
        : verified.length === 0 ? <p className="text-sm text-muted-foreground">{t(k('reading.evidence_empty'))}</p>
        : <ul className="space-y-2" data-phd-verified-evidence>{verified.map(({ item, pages }) => <li key={item.id} className="rounded-md border border-border p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0"><p className="font-medium break-words">{item.title}</p><p className="text-sm text-muted-foreground break-words">{item.institution}</p></div>
            <EntryLink entry="opportunities" search={`?opportunity=${encodeURIComponent(item.id)}`} action>{t(k('reading.open_record'))}</EntryLink>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t(k('reading.checked_at'), { time: formatInstant(item.verification!.checked_at) })}</p>
          <ul className="mt-2 space-y-1">{pages.map(url => <li key={url} className="min-w-0"><a className={`${touch} inline-flex max-w-full items-center break-all text-sm underline-offset-4 hover:underline`} href={url} target="_blank" rel="noreferrer noopener">{url}</a></li>)}</ul>
        </li>)}</ul>}
    </section>
    {ProjectReading && ctx.projectId && <section className="space-y-2" aria-labelledby="phd-reading-materials">
      <h3 id="phd-reading-materials" className="text-base font-semibold">{t(k('reading.materials_title'))}</h3>
      <ProjectReading spaceId={ctx.spaceId} projectId={ctx.projectId} />
    </section>}
  </div>;
}
