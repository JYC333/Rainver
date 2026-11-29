import { z } from 'zod';
import { searchSchema, searchScopeKind } from './discovery.js';

export const phdSearchDirection = z.object({
  criteria: searchSchema.shape.criteria.describe('Ordered public search criteria. For exploration, name the topics, regions or source priorities to explore and the bounds to stay within.'),
  scope_kind: searchScopeKind,
}).strict();

/** Public discovery entry points. Results still require institutional evidence. */
export const phdSearchPreset = {
  id: 'uk_then_europe',
  sources: [
    'https://www.ukri.org/',
    'https://www.findaphd.com/',
    'https://www.jobs.ac.uk/',
    'https://euraxess.ec.europa.eu/jobs/search',
    'https://marie-sklodowska-curie-actions.ec.europa.eu/',
    'https://www.academictransfer.com/',
  ],
} as const;
