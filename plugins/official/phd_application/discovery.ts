import {z} from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);
const url = z.string().trim().url().max(2000).refine(value => {
  try {
    const parsed = new URL(value);
    return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
});
const evidenceRef = z.string().uuid();
const quote = z.object({url, excerpt: text(700), evidence_ref: evidenceRef.optional()}).strict();
const verification = z.object({
  checked_at: z.string().datetime({offset: true}),
  status: z.object({state: z.enum(['open', 'closed']), evidence: quote}).strict().optional(),
  eligibility: quote.optional(),
  funding: quote.optional(),
  deadline: z.discriminatedUnion('kind', [
    z.object({kind: z.literal('fixed'), at: z.string().datetime({offset: true}), evidence: quote}).strict(),
    z.object({kind: z.literal('rolling'), evidence: quote}).strict(),
  ]).optional(),
  conflicts: z.array(quote).max(8),
}).strict();

export const candidateSchema = z.object({
  institution: text(240),
  title: text(300),
  reference: text(300).describe('Stable official position or programme reference, or canonical official title if no identifier exists'),
  round: text(120).describe('Canonical intake or recruitment round, including year. Do not guess from the search date'),
  source: url,
  verification: verification.optional(),
  fit: z.enum(['strong', 'possible', 'ineligible']),
  fit_reason: text(600),
}).strict();

export const searchScopeKind = z.enum(['specific', 'exploratory']);

export const searchOutcome = z.enum(['search_limited', 'coverage_incomplete', 'completed']);

export const searchSchema = z.object({
  scope_kind: searchScopeKind.optional().describe('The public scope actually used. For exploratory searches, include the bounds in criteria.'),
  criteria: z.array(text(400)).min(1).max(20).describe('Actual search criteria safe to share with Project readers'),
  sources: z.array(url).max(40).describe('Public entry points and pages actually searched or attempted'),
  source_evidence_refs: z.array(evidenceRef).max(40).optional().describe('Original evidence references returned this Run for the pages actually read'),
  coverage_gaps: z.array(text(400)).max(20),
  results: z.array(candidateSchema).max(30),
}).strict();

export const evidenceTimesSchema = z.object({
  status: z.string().datetime({offset: true}).optional(),
  eligibility: z.string().datetime({offset: true}).optional(),
  funding: z.string().datetime({offset: true}).optional(),
  deadline: z.string().datetime({offset: true}).optional(),
}).strict();

const savedCandidateSchema = candidateSchema.extend({
  evidence_times: evidenceTimesSchema.optional(),
  review_by: z.string().datetime({offset:true}).optional(),
  unconfirmed_conflict: z.literal(true).optional(),
});

export const opportunitySchema = savedCandidateSchema.extend({
  id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const linkedOpportunitySchema = opportunitySchema.extend({
  application_id: z.string().optional(),
  current_preparation_block: z.enum(['closed', 'ineligible', 'expired']).nullable().optional(),
});

export const batchSchema = searchSchema.omit({results: true, source_evidence_refs: true}).extend({
  outcome: searchOutcome.optional(),
  unconfirmed_coverage: z.literal(true).optional(),
  checked_sources: z.array(z.object({url, requested_urls: z.array(url).optional(), evidence_ref: evidenceRef, captured_at: z.string().datetime({offset: true})}).strict()).optional(),
  id: z.string(),
  created_at: z.string(),
  results: z.array(linkedOpportunitySchema),
});

export type Candidate = z.infer<typeof candidateSchema>;
export type SavedCandidate = z.infer<typeof savedCandidateSchema>;
export type Opportunity = z.infer<typeof linkedOpportunitySchema>;
export type SearchBatch = z.infer<typeof batchSchema>;

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

export function opportunityKey(candidate: Candidate): string {
  return JSON.stringify([candidate.institution, candidate.reference, candidate.round].map(normalize));
}

export function preparationBlock(candidate: Candidate, now: number) {
  if (candidate.verification?.status?.state === 'closed') return 'closed';
  if (candidate.fit === 'ineligible') return 'ineligible';
  const deadline = candidate.verification?.deadline;
  if (deadline?.kind === 'fixed' && Date.parse(deadline.at) <= now) return 'expired';
}

export function verificationStatus(candidate: SavedCandidate, now: number) {
  const v = candidate.verification;
  if (preparationBlock(candidate, now)) return 'closed';
  if (!v) return 'lead';
  if (v.conflicts.length || candidate.unconfirmed_conflict) return 'partial';
  const checks = [v.status?.evidence, v.eligibility, v.funding, v.deadline?.evidence];
  if (checks.every(quote => quote && !quote.evidence_ref)) return 'historical';
  if (v.status?.state === 'open' && checks.every(quote => quote?.evidence_ref)) return 'verified';
  return 'partial';
}

export function rankOpportunities(items: Opportunity[], now: number): Opportunity[] {
  const evidenceRank = {verified: 0, historical: 1, partial: 2, lead: 3, closed: 4};
  const fitRank = {strong: 0, possible: 1, ineligible: 2};
  return [...items].sort((a, b) => evidenceRank[verificationStatus(a, now)] - evidenceRank[verificationStatus(b, now)]
    || fitRank[a.fit] - fitRank[b.fit] || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
}
