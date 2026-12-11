import { useLayoutEffect, useRef, useState } from 'react';
import { preparationBlock, verificationStatus, type Opportunity } from '../../discovery';
import { k, Notice, touch, useOperations, type Ctx } from './viewKit';

export function Source({ url, children }: { url: string; children: string }) {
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

function currentBlock(item: Opportunity, now: number) {
  return item.current_preparation_block === undefined ? preparationBlock(item, now) : item.current_preparation_block;
}

function OpportunityStatus({ ctx, item }: { ctx: Ctx; item: Opportunity }) {
  const { Badge, t } = ctx.ui;
  const now = Date.now();
  const block = currentBlock(item, now);
  const status = verificationStatus(item, now);
  return <Badge variant={block ? 'warning' : status === 'verified' ? 'success' : 'outline'}>
    {t(k(item.current_preparation_block === null ? 'opportunity_current_available' : `verification.${block ? 'closed' : status}`))}
  </Badge>;
}

function OpportunityFoundAt({ ctx, item }: { ctx: Ctx; item: Opportunity }) {
  const { t, formatInstant } = ctx.ui;
  return <p className="text-xs text-muted-foreground">
    {t(k('opportunity_found_at'))} · <time dateTime={item.created_at}>{formatInstant(item.created_at)}</time>
  </p>;
}

function OpportunityFacts({ ctx, item }: { ctx: Ctx; item: Opportunity }) {
  const { t, formatInstant } = ctx.ui;
  const deadline = item.verification?.deadline;
  return <>
    <p className="break-words text-sm">{item.institution} · {item.round}</p>
    <dl className="flex flex-col gap-x-6 gap-y-1 text-sm sm:flex-row sm:flex-wrap">
      <div className="flex flex-wrap gap-x-2">
        <dt className="text-muted-foreground">{t(k('evidence.deadline'))}</dt>
        <dd>{deadline?.kind === 'fixed' ? <time dateTime={deadline.at}>{formatInstant(deadline.at)}</time>
          : t(k(deadline?.kind === 'rolling' ? 'rolling_deadline' : 'evidence_missing'))}</dd>
      </div>
      <div className="flex min-w-0 gap-x-2">
        <dt className="shrink-0 text-muted-foreground">{t(k('evidence.funding'))}</dt>
        <dd className="line-clamp-2 break-words">{item.verification?.funding?.excerpt ?? t(k('evidence_missing'))}</dd>
      </div>
    </dl>
    <p className="line-clamp-2 break-words text-sm text-muted-foreground">{t(k(`fit.${item.fit}`))} · {item.fit_reason}</p>
  </>;
}

function opportunitySearch(id: string, index: number, batchId?: string, filter?: Filter) {
  const params = new URLSearchParams();
  if (batchId) {
    params.set('batch', batchId);
    params.set('index', String(index));
  }
  if (filter && filter !== 'all') params.set('filter', filter);
  params.set('opportunity', id);
  return `?${params}`;
}

export type Filter = 'verified' | 'unverified' | 'closed' | 'all';

export function OpportunityList({ ctx, items, nested, batchId, filter, urgentIds }: {
  ctx: Ctx; items: Opportunity[]; nested?: boolean; batchId?: string; filter?: Filter; urgentIds?: ReadonlySet<string>;
}) {
  const { EntryLink } = ctx.ui;
  const Title = nested ? 'h4' : 'h3';
  return <ul className="divide-y divide-border rounded-lg border border-border bg-card text-card-foreground">
    {items.map((item, index) => <li key={`${item.id}:${index}`} data-opportunity-id={item.id} data-opportunity-title={item.title} className="min-w-0 space-y-1.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Title className="min-w-0 break-words font-semibold">
          <EntryLink entry="opportunities" search={opportunitySearch(item.id, index, batchId, filter)}>
            <span className="underline decoration-muted-foreground/50 underline-offset-4">{item.title}</span>
          </EntryLink>
        </Title>
        <OpportunityStatus ctx={ctx} item={item} />
      </div>
      {urgentIds?.has(item.id) && <p className="text-sm font-medium">{ctx.ui.t(k('overview_urgent_opportunity'))}</p>}
      <OpportunityFacts ctx={ctx} item={item} />
      <OpportunityFoundAt ctx={ctx} item={item} />
    </li>)}
  </ul>;
}

export function OpportunitiesPreview({ ctx, items, urgentIds }: { ctx: Ctx; items: Opportunity[]; urgentIds?: ReadonlySet<string> }) {
  return items.length ? <OpportunityList ctx={ctx} items={items} urgentIds={urgentIds} nested /> : <Notice text={ctx.ui.t(k('overview_opportunities_empty'))} />;
}

export function OpportunityDetail({ ctx, item, batchId, index }: { ctx: Ctx; item: Opportunity; batchId?: string; index: number }) {
  const { Badge, Card, CardContent, formatInstant, t } = ctx.ui;
  const block = currentBlock(item, Date.now());
  return <Card><CardContent className="space-y-4">
    <div className="space-y-2">
      <h2 className="break-words text-xl font-semibold">{item.title}</h2>
      <p className="break-words text-sm text-muted-foreground">{item.institution} · {item.round}</p>
      <div className="flex flex-wrap items-center gap-2">
        <OpportunityStatus ctx={ctx} item={item} />
        <Badge variant="outline">{t(k(`fit.${item.fit}`))}</Badge>
      </div>
      <p className="break-words text-sm">{item.fit_reason}</p>
      <OpportunityFoundAt ctx={ctx} item={item} />
    </div>
    <div className="space-y-2 border-t border-border pt-3">
      {item.verification && item.evidence_times && <p className="text-sm text-muted-foreground">
        {t(k('opportunity_checked_at'))} · <time dateTime={item.verification.checked_at}>{formatInstant(item.verification.checked_at)}</time>
      </p>}
      <OpportunityEvidence ctx={ctx} item={item} expanded historical={!!batchId} />
    </div>
    <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3 text-sm">
      <Source url={item.source}>{t(k('opportunity_official_page'))}</Source>
      <PrepareOutreach ctx={ctx} item={item} batchId={batchId} index={index} />
    </div>
    {block && <Notice tone="alert" text={t(k(`errors.opportunity_${block}`))} />}
  </CardContent></Card>;
}
