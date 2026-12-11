import { OpportunityDetail, OpportunityList, Source, type Filter } from './opportunityResultCards';
import { useViewedSearchAlerts } from './viewedSearchAlerts';
import { SearchSchedule } from './searchSchedule';
import { useEffect, useMemo, useState } from 'react';
import { rankOpportunities, verificationStatus, type Opportunity, type SearchBatch } from '../../discovery';
import { k, Notice, queryFailureReason, touch, useOperations, type Ctx } from './viewKit';

type BatchListItem = Omit<SearchBatch, 'results'> & { result_count: number; observations?: Array<Pick<Opportunity, 'id' | 'title'>> };

const batchSearch = (id: string) => `?batch=${encodeURIComponent(id)}`;
const historySearch = '?view=history';
const filters: Filter[] = ['all', 'verified', 'unverified', 'closed'];

function BatchStatus({ ctx, batch, count }: {
  ctx: Ctx; batch: Pick<SearchBatch, 'outcome'>; count: number;
}) {
  const { Badge, t } = ctx.ui;
  return <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
    <span>{t(k(batch.outcome === 'search_limited' ? 'search_lead_count' : 'search_result_count'), {count})}</span>
    {batch.outcome && <Badge variant={batch.outcome === 'completed' ? 'success' : 'warning'}>
      {t(k(`search_outcome_${batch.outcome}`))}
    </Badge>}
  </div>;
}

function BatchDetails({ ctx, batch }: { ctx: Ctx; batch: SearchBatch }) {
  const { t } = ctx.ui;
  const sourceUrls = [...new Set([...batch.sources, ...(batch.checked_sources?.map(source => source.url) ?? [])])];
  return <details className="space-y-3 rounded-lg border border-border p-4 text-sm">
    <summary className="cursor-pointer rounded-sm font-medium max-md:min-h-[44px] max-md:py-3 focus-visible:outline-2 focus-visible:outline-ring">
      {t(k('search_batch_details'))}
    </summary>
    <h3 className="font-medium">{t(k('search_criteria'))}</h3>
    <ul className="list-inside list-disc space-y-1 break-words">{batch.criteria.map((value, index) => <li key={index}>{value}</li>)}</ul>
    {sourceUrls.length > 0 && <>
      <h3 className="font-medium">{t(k('search_sources'))}</h3>
      <ul className="space-y-1">{sourceUrls.map(url => <li key={url}><Source url={url}>{url}</Source>
        {batch.checked_sources && !batch.checked_sources.some(source => {
          const attempted = new URL(url);
          attempted.hash = '';
          return source.url === attempted.href || source.requested_urls?.includes(attempted.href);
        }) && <span className="text-muted-foreground"> · {t(k('search_source_unconfirmed'))}</span>}
      </li>)}</ul>
    </>}
    {(batch.coverage_gaps.length > 0 || batch.unconfirmed_coverage) && <>
      <h3 className="font-medium">{t(k('search_gaps'))}</h3>
      <ul className="list-inside list-disc space-y-1 break-words">
        {batch.coverage_gaps.map((value, index) => <li key={index}>{value}</li>)}
        {batch.unconfirmed_coverage && <li>{t(k('search_coverage_unconfirmed'))}</li>}
      </ul>
    </>}
  </details>;
}

export function Opportunities({ ctx }: { ctx: Ctx }) {
  const { EntryLink, entrySearch, t } = ctx.ui;
  const params = new URLSearchParams(entrySearch);
  const batchId = params.get('batch');
  const itemId = params.get('opportunity');
  const resultIndex = params.get('index');
  const view = params.get('view');
  if (!batchId && (view === 'search' || params.has('search_plan'))) return <section className="space-y-4">
    <EntryLink entry="opportunities" action="back">{t(k('search_back_to_opportunities'))}</EntryLink>
    <h2 className="text-xl font-semibold">{t(k('search_directions'))}</h2>
    {ctx.projectCanWrite ? <SearchSchedule ctx={ctx} /> : <Notice text={t(k('search_manage_readonly'))} />}
  </section>;
  const history = !batchId && !itemId && view === 'history';
  const filter = filters.find(value => value === params.get('filter')) ?? 'all';
  return <OpportunityResults key={JSON.stringify([batchId, itemId, resultIndex, history])} {...{ctx, batchId, itemId, resultIndex, history, filter}} />;
}

function OpportunityResults({ ctx, batchId, itemId, resultIndex, history, filter }: {
  ctx: Ctx; batchId: string | null; itemId: string | null; resultIndex: string | null; history: boolean; filter: Filter;
}) {
  const { Button, Card, EntryLink, renderAgentSetup, setEntrySearch, t } = ctx.ui;
  const { query } = useOperations(ctx);
  const [items, setItems] = useState<Opportunity[]>();
  const [batches, setBatches] = useState<BatchListItem[]>();
  const [batch, setBatch] = useState<SearchBatch>();
  const [failure, setFailure] = useState<'missing' | 'failed' | null>(null);
  const [retry, setRetry] = useState(0);
  const [entryBatches, setEntryBatches] = useState<BatchListItem[]>();
  const [entryItems, setEntryItems] = useState<Opportunity[]>();
  const [entryBatch, setEntryBatch] = useState<SearchBatch>();
  const home = !batchId && !itemId && !history;
  const observations = useMemo(() => {
    if (failure) return undefined;
    if (batchId && !itemId && batch?.id === batchId) return new Map([[batchSearch(batchId), entryBatch?.results ?? []]]);
    if (!home || !entryBatches || !entryItems) return undefined;
    const ids = new Set(entryItems.map(item => item.id));
    return new Map(entryBatches.map(value => [batchSearch(value.id), (value.observations ?? [])
      .filter(item => ids.has(item.id))]));
  }, [batch, batchId, entryBatch, entryBatches, entryItems, failure, home, itemId]);
  const resultsRef = useViewedSearchAlerts(home || (batchId && !itemId) ? ctx.ui.captureViewAlerts : undefined, observations, filter, items);
  useEffect(() => {
    let current = true;
    setFailure(null);
    const listBatches = () => query<{ items: BatchListItem[] }>('opportunity_search.list', home ? { include_observations: true } : {}).then(result => result.items);
    const listItems = () => query<{ items: Opportunity[] }>('opportunity.list', {}).then(result => result.items);
    const read = async () => {
      if (batchId) {
        const value = await query<SearchBatch>('opportunity_search.get', { batch_id: batchId });
        if (!current) return;
        setBatch(value);
        if (!itemId && value.id === batchId) setEntryBatch(previous => previous ?? value);
      } else if (history) {
        const value = await listBatches();
        if (current) setBatches(value);
      } else {
        const value = await listItems();
        if (!current) return;
        setItems(value);
        if (home) setEntryItems(previous => previous ?? value);
      }
    };
    void read().catch(error => {
      if (!current) return;
      setBatch(undefined);
      setBatches(undefined);
      setItems(undefined);
      setFailure(queryFailureReason(error) === 'search_not_found' ? 'missing' : 'failed');
    });
    if (home) void listBatches().then(value => {
      if (current) {
        setBatches(value);
        setEntryBatches(previous => previous ?? value);
      }
    }).catch(() => { if (current) setBatches(undefined); });
    return () => { current = false; };
  }, [batchId, ctx.projectRevision, history, home, itemId, query, retry]);

  const backSearch = itemId && batchId ? batchSearch(batchId) : batchId ? historySearch
    : itemId && filter !== 'all' ? `?filter=${filter}` : undefined;
  const loading = <Notice text={t(k('overview_loading'))} />;
  const failed = failure && <div className="space-y-2">
    <Notice tone="alert" text={t(k(failure === 'missing' ? 'search_not_found' : 'overview_load_failed'))} />
    {failure === 'failed' && <Button className={touch} size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>{t(k('retry'))}</Button>}
  </div>;
  if (failure && !home) return <div className="space-y-2">
    <EntryLink entry="opportunities" search={backSearch} action="back">{t(k('back_to_list'))}</EntryLink>
    {failed}
  </div>;
  if (itemId) {
    const candidates = batchId ? batch?.results : items;
    const index = resultIndex === null ? candidates?.findIndex(item => item.id === itemId) ?? -1
      : batchId && /^(0|[1-9]\d?)$/.test(resultIndex) && Number(resultIndex) < 30 ? Number(resultIndex) : -1;
    const candidate = candidates?.[index];
    const item = candidate?.id === itemId && (!batchId || batch?.id === batchId) ? candidate : undefined;
    return <div className="space-y-3">
      <EntryLink entry="opportunities" search={backSearch} action="back">{t(k('back_to_list'))}</EntryLink>
      {item ? <OpportunityDetail ctx={ctx} item={item} batchId={batchId ?? undefined} index={index} />
        : candidates ? <Notice tone="alert" text={t(k('opportunity_not_found'))} /> : loading}
    </div>;
  }
  if (history) return <section className="space-y-3">
    <EntryLink entry="opportunities" action="back">{t(k('search_back_to_opportunities'))}</EntryLink>
    <h2 className="text-xl font-semibold">{t(k('recent_searches'))}</h2>
    {!batches ? loading : batches.length === 0 ? <Notice text={t(k('search_empty'))} />
      : <ul className="space-y-2">{batches.map(item =>
        <li key={item.id}>
          <Card className="mb-0 p-0 [&>a]:flex [&>a]:rounded-lg">
            <EntryLink entry="opportunities" search={batchSearch(item.id)}>
              <div className="min-w-0 space-y-1 p-3">
                <h3 className="truncate text-sm font-semibold">
                  {item.criteria.find(value => value.trim())?.trim() || t(k('search_batch'))}
                </h3>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <time className="text-xs text-muted-foreground" dateTime={item.created_at}>{ctx.ui.formatInstant(item.created_at)}</time>
                  <BatchStatus ctx={ctx} batch={item} count={item.result_count} />
                </div>
              </div>
            </EntryLink>
          </Card>
        </li>)}</ul>}
  </section>;
  if (batchId) return <section className="space-y-4">
    <EntryLink entry="opportunities" search={historySearch} action="back">{t(k('back_to_list'))}</EntryLink>
    {!batch ? loading : <>
      <div className="space-y-3">
        <div className="space-y-1">
          <h2 className="text-xl font-semibold">{t(k('search_batch'))}</h2>
          <p className="text-sm text-muted-foreground"><time dateTime={batch.created_at}>{ctx.ui.formatInstant(batch.created_at)}</time></p>
          <BatchStatus ctx={ctx} batch={batch} count={batch.results.length} />
        </div>
        {batch.outcome === 'search_limited' && <Notice tone="alert" text={t(k('search_limited_recovery'))} />}
        {batch.results.length > 0 ? <div ref={resultsRef}><OpportunityList ctx={ctx} items={batch.results} batchId={batch.id} /></div>
          : (!batch.outcome || batch.outcome === 'completed') && <Notice text={t(k('search_no_batch_results'))} />}
      </div>
      <BatchDetails ctx={ctx} batch={batch} />
      {ctx.projectCanWrite && <details className="space-y-3">
        <summary className="cursor-pointer rounded-sm text-sm font-medium max-md:min-h-[44px] max-md:py-3 focus-visible:outline-2 focus-visible:outline-ring">{t(k('search_schedule'))}</summary>
        <SearchSchedule ctx={ctx} batch={batch} />
      </details>}
    </>}
  </section>;
  const now = Date.now();
  const grouped: Record<Filter, Opportunity[]> = {
    all: rankOpportunities(items ?? [], now),
    verified: [],
    unverified: [],
    closed: [],
  };
  for (const item of grouped.all) {
    const status = verificationStatus(item, now);
    grouped[status === 'verified' || status === 'closed' ? status : 'unverified'].push(item);
  }
  const results = grouped[filter];
  return <div className="space-y-4">
    <header className="space-y-2 border-b border-border pb-3">
      <div className="flex flex-wrap items-center gap-2">
        {ctx.projectCanWrite && renderAgentSetup({ label: k('find_opportunities'), setupEntry: 'board' })}
        {ctx.projectCanWrite && <EntryLink entry="opportunities" search="?view=search" action>{t(k('search_directions'))}</EntryLink>}
        <EntryLink entry="opportunities" search={historySearch} action>{t(k('search_history'))}</EntryLink>
      </div>
      {ctx.projectCanWrite && <SearchSchedule ctx={ctx} compact />}
    </header>
    <section className="space-y-3">
      <h2 className="text-xl font-semibold">{t(k('opportunity_results'))}</h2>
      <div role="group" aria-label={t(k('opportunity_filter'))} className="flex gap-1 overflow-x-auto p-1">
        {filters.map(value => <Button key={value} type="button" size="sm" className={`${touch} max-md:px-1.5`}
          variant={filter === value ? 'secondary' : 'ghost'} aria-pressed={filter === value}
          onClick={() => setEntrySearch(value === 'all' ? '' : `?filter=${value}`)}>
          {filter === value && <span aria-hidden="true">✓</span>}
          {t(k(`opportunity_filter_${value}`))}{items && <> {grouped[value].length}</>}
        </Button>)}
      </div>
      {failed || (items ? <div ref={resultsRef}>
        {results.length ? <OpportunityList ctx={ctx} items={results} filter={filter} />
          : <Notice text={t(k(items.length ? 'opportunity_filter_empty' : 'opportunity_empty'))} />}
        {!items.length && batches?.[0]?.outcome === 'search_limited' && <div className="mt-2">
          <Notice tone="alert" text={t(k('search_limited_recovery'))} />
          <EntryLink entry="opportunities" search={batchSearch(batches[0].id)}>{t(k('search_batch'))}</EntryLink>
        </div>}
      </div> : loading)}
    </section>
  </div>;
}
