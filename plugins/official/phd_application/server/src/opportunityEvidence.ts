import type {PluginOperationContext} from '@rainver/protocol';
import type {Candidate, SavedCandidate, SearchBatch} from '../../discovery.js';

type Verification = NonNullable<Candidate['verification']>;
type Quote = NonNullable<Verification['eligibility']>;
const canonicalText = (value: string) => value.replace(/\s+/gu, ' ').trim();
const quotes = (verification: Verification) => [
  verification.status?.evidence, verification.eligibility, verification.funding,
  verification.deadline?.evidence, ...verification.conflicts,
];

export async function checkSearchEvidence(ctx: PluginOperationContext, results: Candidate[],
  search: Pick<SearchBatch, 'sources' | 'coverage_gaps'>, sourceRefs: string[]) {
  const refs = new Set(sourceRefs);
  for (const {verification} of results) {
    if (verification) for (const quote of quotes(verification)) if (quote?.evidence_ref) refs.add(quote.evidence_ref);
  }
  const originals = await ctx.originalEvidence?.([...refs]);
  const checkedUrls = new Map<string, {url: string; evidence_ref: string; captured_at: string; requested_urls?: string[]}>();
  const covered = new Set<string>();
  for (const [ref, original] of originals ?? []) {
    const page = checkedUrls.get(original.url) ?? {url: original.url, evidence_ref: ref, captured_at: original.captured_at};
    if (original.requested_url && original.requested_url !== original.url) {
      covered.add(original.requested_url);
      if (!page.requested_urls?.includes(original.requested_url)) (page.requested_urls ??= []).push(original.requested_url);
    }
    covered.add(original.url);
    checkedUrls.set(original.url, page);
  }
  let rejectedEvidence = false;
  for (const ref of sourceRefs) {
    if (!originals?.has(ref)) rejectedEvidence = true;
  }
  function check(quote?: Quote) {
    if (!quote) return;
    const ref = quote.evidence_ref;
    const original = ref && originals?.get(ref);
    const excerpt = canonicalText(quote.excerpt);
    if (!ref || !original || original.url !== new URL(quote.url).href || excerpt.length < 8 || !canonicalText(original.text).includes(excerpt)) {
      rejectedEvidence = true;
      return;
    }
    return {quote: {...quote, url: original.url, excerpt}, at: original.captured_at};
  }
  const candidates = results.map((candidate): SavedCandidate => {
    const {verification, ...lead} = candidate;
    const status = check(verification?.status?.evidence);
    const eligibility = check(verification?.eligibility);
    const funding = check(verification?.funding);
    const deadline = check(verification?.deadline?.evidence);
    const conflicts = (verification?.conflicts ?? []).flatMap(quote => check(quote) ?? []);
    const checkedAt = [status, eligibility, funding, deadline, ...conflicts].flatMap(result => result ? [result.at] : []).sort().at(-1);
    const unconfirmedConflict = conflicts.length !== (verification?.conflicts.length ?? 0);
    const dispute = unconfirmedConflict ? {unconfirmed_conflict: true as const} : {};
    const fit = eligibility && !unconfirmedConflict ? candidate.fit : 'possible';
    if (!checkedAt) return {...lead, fit, ...dispute};
    const evidenceTimes = {
      ...(status && status.at !== checkedAt ? {status: status.at} : {}),
      ...(eligibility && eligibility.at !== checkedAt ? {eligibility: eligibility.at} : {}),
      ...(funding && funding.at !== checkedAt ? {funding: funding.at} : {}),
      ...(deadline && deadline.at !== checkedAt ? {deadline: deadline.at} : {}),
    };
    // The model still interprets meaning and official authority. An unsupported
    // conflict must preserve uncertainty without storing its unsupported text.
    const evidenceSources = [status, eligibility, deadline, funding, ...conflicts].flatMap(result => result ? [result.quote.url] : []);
    const requested = new URL(lead.source).href;
    return {...lead, source: evidenceSources.includes(requested) ? requested : evidenceSources[0]!, fit, ...dispute,
      verification: {
        checked_at: checkedAt,
        ...(status && verification?.status ? {status: {...verification.status, evidence: status.quote}} : {}),
        ...(eligibility ? {eligibility: eligibility.quote} : {}),
        ...(funding ? {funding: funding.quote} : {}),
        ...(deadline && verification?.deadline && conflicts.length === verification.conflicts.length
          ? {deadline: {...verification.deadline, evidence: deadline.quote}} : {}),
        conflicts: conflicts.map(result => result.quote),
      },
      ...(Object.keys(evidenceTimes).length ? {evidence_times: evidenceTimes} : {}),
    };
  });
  const checkedSources = [...checkedUrls.values()];
  const checked = checkedSources.length;
  const missingWatch = ctx.phdWatchUrls?.some(value => {
    const url = new URL(value);
    url.hash = '';
    return !covered.has(url.href);
  });
  const incomplete = missingWatch || search.sources.some(value => {
    const url = new URL(value);
    url.hash = '';
    return !covered.has(url.href);
  }) || rejectedEvidence || candidates.some(item => !item.verification
    || (item.verification.status?.state !== 'closed' && (!item.verification.status || !item.verification.eligibility
      || !item.verification.funding || !item.verification.deadline || item.verification.conflicts.length)));
  const outcome = !checked ? 'search_limited' : incomplete || search.coverage_gaps.length ? 'coverage_incomplete' : 'completed';
  return {candidates, outcome, unconfirmedCoverage: incomplete || !checked, checkedSources} as const;
}
