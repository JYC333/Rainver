import {SearchSchedule} from './searchSchedule';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { preparationBlock, verificationStatus, type Opportunity, type SearchBatch } from '../../discovery';
import { k, Notice, queryFailureReason, touch, useOperations, type Ctx } from './viewKit';

type BatchListItem = Omit<SearchBatch, 'results'> & { result_count: number };

function Source({ url, children }: { url: string; children: string }) {
  return <a className="break-all underline underline-offset-4" href={url} target="_blank" rel="noreferrer">{children}</a>;
}

export function OpportunityEvidence({ ctx, item, expanded, historical }: { ctx: Ctx; item: Opportunity; expanded?: boolean; historical?: boolean }) {
  const { t, formatInstant } = ctx.ui;
  const v = item.verification;
  const evidence = [
    ['open_status', v?.status?.evidence, item.evidence_times?.status],
    ['eligibility', v?.eligibility, item.evidence_times?.eligibility],
    ['funding', v?.funding, item.evidence_times?.funding],
    ['deadline', v?.deadline?.evidence, item.evidence_times?.deadline],
    ...(v?.conflicts.map(quote => ['conflict', quote, undefined] as const) ?? []),
  ] as const;
  return <details open={expanded} className="space-y-2 text-sm">
    <summary className="cursor-pointer rounded-sm max-md:min-h-[44px] max-md:py-3 focus-visible:outline-2 focus-visible:outline-ring">
      {t(k(historical ? 'historical_official_evidence' : 'official_evidence'))}{v && !item.evidence_times && <> · <time dateTime={v.checked_at}>{formatInstant(v.checked_at)}</time></>}
    </summary>
    {v?.status && <p>{t(k(`status_${v.status.state}`))}</p>}
    {v?.deadline?.kind === 'fixed' && <p>{t(k('evidence.deadline'))} · <time dateTime={v.deadline.at}>{formatInstant(v.deadline.at)}</time></p>}
    {v?.deadline?.kind === 'rolling' && <p>{t(k('rolling_deadline'))}</p>}
    {item.unconfirmed_conflict && <Notice tone="alert" text={t(k('unconfirmed_conflict'))} />}
    <ul className="space-y-2">{evidence.map(([field, quote, checkedAt], index) => <li key={`${field}:${index}`} className="break-words">
      {quote ? <><Source url={quote.url}>{t(k(`evidence.${field}`))}</Source> · {quote.excerpt}{!quote.evidence_ref && <> · {t(k('verification.historical'))}</>}{item.evidence_times && v && <> · <time dateTime={checkedAt ?? v.checked_at}>{formatInstant(checkedAt ?? v.checked_at)}</time></>}</>
        : <span className="text-muted-foreground">{t(k(`evidence.${field}`))} · {t(k('evidence_missing'))}</span>}
    </li>)}</ul>
  </details>;
}

function PrepareOutreach({ ctx, item, batchId, index }: { ctx: Ctx; item: Opportunity; batchId?: string; index: number }) {
  const { Button, EntryLink, navigateEntry, t } = ctx.ui;
  const { command, reason } = useOperations(ctx);
  const live = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const record = (id: string) => `?record=${encodeURIComponent(id)}`;
  const block = item.current_preparation_block === undefined
    ? preparationBlock(item, Date.now())
    : item.current_preparation_block;
  if (item.application_id) return <EntryLink entry="board" search={record(item.application_id)} action>{t(k('open_outreach_application'))}</EntryLink>;
  if (block || !ctx.projectCanWrite) return null;
  const prepare = async () => {
    setPending(true);
    setError('');
    try {
      const result = await command<{application_id: string}>('opportunity.prepare_outreach', {
        opportunity_id: item.id, task_language: ctx.ui.locale === 'zh-CN' ? 'zh-CN' : 'en', ...(batchId ? {batch_id: batchId, batch_result_index: index} : {}),
      });
      if (live.current) {
        if ('status' in result && result.status === 'succeeded') navigateEntry('board', record(result.data.application_id));
        else setError(t(k('errors.generic')));
      }
    } catch (err) {
      if (live.current) setError(reason(err));
    } finally {
      if (live.current) setPending(false);
    }
  };
  return <div className="space-y-2">
    <Button className={touch} size="sm" variant="secondary" disabled={pending} onClick={() => void prepare()}>
      {t(k(pending ? 'saving' : 'prepare_outreach'))}
    </Button>
    <Notice tone="alert" text={error} />
  </div>;
}

function OpportunityList({ ctx, items, preview = false, nested = false, batchId, outcome }: { ctx: Ctx; items: Opportunity[]; preview?: boolean; nested?: boolean; batchId?: string; outcome?: SearchBatch['outcome'] }) {
  const { Badge, Card, CardContent, t } = ctx.ui;
  if (!items.length && outcome && outcome !== 'completed') return null;
  if (!items.length) return <Notice text={t(k(preview ? 'search_no_batch_results' : 'opportunity_empty'))} />;
  return <ul className="space-y-3">{items.map((item, index) => {
    const Title = nested ? 'h4' : 'h3';
    const now = Date.now();
    const block = item.current_preparation_block === undefined ? preparationBlock(item, now) : item.current_preparation_block;
    const availableAgain = item.current_preparation_block === null;
    return <li key={`${item.id}:${index}`}>
      <Card className="mb-0">
        <CardContent className="space-y-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <Title className="break-words text-sm font-semibold"><Source url={item.source}>{item.title}</Source></Title>
            <Badge variant={block ? 'warning' : 'outline'}>
              {t(k(availableAgain ? 'opportunity_current_available' : `verification.${block ? 'closed' : verificationStatus(item, now)}`))}
            </Badge>
          </div>
          <p className="break-words text-sm">{item.institution} · {item.round}</p>
          <p className="break-words text-sm text-muted-foreground">{t(k(`fit.${item.fit}`))} · {item.fit_reason}</p>
          {block && <p className="text-sm font-medium">{t(k(`errors.opportunity_${block}`))}</p>}
          <OpportunityEvidence ctx={ctx} item={item} expanded={preview} historical={preview} />
          <PrepareOutreach ctx={ctx} item={item} batchId={batchId} index={index} />
        </CardContent>
      </Card>
    </li>;
  })}</ul>;
}

export function OpportunitiesPreview({ ctx, items }: { ctx: Ctx; items: Opportunity[] }) {
  return <OpportunityList ctx={ctx} items={items} nested />;
}

export function Opportunities({ ctx }: { ctx: Ctx }) {
  const { Badge, Button, Card, CardContent, CardTitle, EntryLink, renderAgentSetup, t } = ctx.ui;
  const { query } = useOperations(ctx);
  const batchId = new URLSearchParams(ctx.ui.entrySearch).get('batch');
  const [data, setData] = useState<{ items: Opportunity[]; batches: BatchListItem[] }>();
  const [detail, setDetail] = useState<SearchBatch>();
  const [failure, setFailure] = useState<'missing' | 'failed' | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    setFailure(null);
    const read = batchId
      ? query<SearchBatch>('opportunity_search.get', { batch_id: batchId }).then(value => { if (current) setDetail(value); })
      : Promise.all([
        query<{ items: Opportunity[] }>('opportunity.list', {}),
        query<{ items: BatchListItem[] }>('opportunity_search.list', {}),
      ]).then(([opportunities, batches]) => { if (current) setData({ items: opportunities.items, batches: batches.items }); });
    void read.catch(error => { if (current) { setData(undefined); setDetail(undefined); setFailure(queryFailureReason(error) === 'search_not_found' ? 'missing' : 'failed'); } });
    return () => { current = false; };
  }, [batchId, ctx.projectRevision, query, retry]);

  const batch = detail?.id === batchId ? detail : undefined;
  const sourceUrls = [...new Set([...(batch?.sources ?? []), ...(batch?.checked_sources?.map(source => source.url) ?? [])])];
  if (failure) return <div className="space-y-2">
    {batchId && <EntryLink entry="opportunities">{t(k('back_to_list'))}</EntryLink>}
    <Notice tone="alert" text={t(k(failure === 'missing' ? 'search_not_found' : 'overview_load_failed'))} />
    {failure === 'failed' && <Button className={touch} size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>{t(k('retry'))}</Button>}
  </div>;
  if (batchId) return <div className="space-y-4">
    <EntryLink entry="opportunities">{t(k('back_to_list'))}</EntryLink>
    {!batch ? <Notice text={t(k('overview_loading'))} /> : <>
      <Card><CardContent className="space-y-3">
        <CardTitle>{t(k('search_batch'))} · {ctx.ui.formatInstant(batch.created_at)}</CardTitle>
        {batch.outcome && batch.outcome !== 'completed' &&
          <Badge variant="warning">{t(k(`search_outcome_${batch.outcome}`))}</Badge>}
        <h4 className="text-sm font-medium">{t(k('search_criteria'))}</h4>
        <ul className="list-inside list-disc space-y-1 text-sm">{batch.criteria.map((value, index) => <li key={index}>{value}</li>)}</ul>
        {batch.outcome === 'search_limited' && <Notice tone="alert" text={t(k('search_limited_recovery'))} />}
        {sourceUrls.length > 0 && <>
          <h4 className="text-sm font-medium">{t(k('search_sources'))}</h4>
          <ul className="space-y-1 text-sm">{sourceUrls.map(url => <li key={url}><Source url={url}>{url}</Source>
            {batch.checked_sources && !batch.checked_sources.some(source => {
              const attempted = new URL(url);
              attempted.hash = '';
              return source.url === attempted.href || source.requested_urls?.includes(attempted.href);
            }) &&
              <span className="text-muted-foreground"> · {t(k('search_source_unconfirmed'))}</span>}
          </li>)}</ul>
        </>}
        {(batch.coverage_gaps.length > 0 || batch.unconfirmed_coverage) && <>
          <h4 className="text-sm font-medium">{t(k('search_gaps'))}</h4>
          <ul className="list-inside list-disc space-y-1 text-sm">
            {batch.coverage_gaps.map((value, index) => <li key={index}>{value}</li>)}
            {batch.unconfirmed_coverage && <li>{t(k('search_coverage_unconfirmed'))}</li>}
          </ul>
        </>}
      </CardContent></Card>
      {ctx.projectCanWrite && <SearchSchedule key={batch.id} ctx={ctx} batch={batch} />}
      <OpportunityList ctx={ctx} items={batch.results} batchId={batch.id} outcome={batch.outcome} preview />
    </>}
  </div>;
  return <div className="space-y-4">
    {ctx.projectCanWrite && renderAgentSetup({ label: k('find_opportunities'), setupEntry: 'board' })}
    {ctx.projectCanWrite && <SearchSchedule ctx={ctx} />}
    {!data ? <Notice text={t(k('overview_loading'))} /> : <>
      {!data.items.length && data.batches[0]?.outcome === 'search_limited'
        ? <Notice tone="alert" text={t(k('search_limited_recovery'))} />
        : <OpportunityList ctx={ctx} items={data.items} />}
      <Card><CardContent className="space-y-2">
        <CardTitle>{t(k('recent_searches'))}</CardTitle>
        {data.batches.length === 0 ? <Notice text={t(k('search_empty'))} /> : <ul className="space-y-1 text-sm">{data.batches.map(item => <li key={item.id} className="break-words">
          <EntryLink entry="opportunities" search={`?batch=${encodeURIComponent(item.id)}`}>
            {ctx.ui.formatInstant(item.created_at)} · {item.criteria.join(' · ')} · {item.outcome === 'search_limited' ? t(k('search_lead_count'), {count: item.result_count}) : t(k('search_result_count'), {count: item.result_count})}
            {item.outcome && item.outcome !== 'completed' && <> · {t(k(`search_outcome_${item.outcome}`))}</>}
          </EntryLink>
        </li>)}</ul>}
      </CardContent></Card>
    </>}
  </div>;
}
