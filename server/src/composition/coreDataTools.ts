import type { CoreDataTool } from "../modules/plugins/coreDataTools.js";
import {gmailAgentReadAvailable} from '../modules/sources/gmail/gmailAgentReadAvailability.js';
import {GMAIL_AGENT_READ_PURPOSE, gmailAgentReadConsentTarget, liveGmailAgentReadConsents, lockGmailConsentConnection} from '../modules/sources/gmail/gmailAgentReadGrants.js';
import {allowProjectResults, endOrphanedProjectResults, GMAIL_PROJECT_RESULTS_PURPOSE} from '../modules/sources/gmail/gmailProjectResults.js';
import { gmailDigestReadAvailable } from '../modules/sources/gmail/gmailDigestAvailability.js';
import { liveGmailDigestConsents } from '../modules/sources/gmail/gmailDigestRunAdmission.js';
import {gmailReadDescriptor, gmailDigestDescriptor} from '../modules/plugins/coreDataToolDescriptors.js';
import {HttpError} from '../modules/routeUtils/common.js';

const TOOLS: readonly CoreDataTool[] = Object.freeze([{
  ...gmailReadDescriptor,
  available: gmailAgentReadAvailable,
  consentTarget: async (db, input) => {
    const target = await gmailAgentReadConsentTarget(db, {spaceId: input.spaceId, ownerUserId: input.ownerUserId, runId: input.runId, connectionId: input.bindingId, lock: input.lock});
    return {projectId: target.projectId, bindingId: target.connectionId, generation: target.generation, purpose: target.purpose};
  },
  // One authorization, two rows: the owner's reads for the Project, and the Project keeping what is organised from them.
  readPurpose: GMAIL_AGENT_READ_PURPOSE,
  afterConsent: async (db, input, create) => {
    if (input.purpose === GMAIL_PROJECT_RESULTS_PURPOSE) await allowProjectResults(db, {spaceId: input.spaceId, projectId: input.projectId, ownerUserId: input.ownerUserId, connectionId: input.bindingId}, create);
  },
  endOrphans: endOrphanedProjectResults,
  lockBinding: (db, input) => lockGmailConsentConnection(db, {spaceId: input.spaceId, ownerUserId: input.ownerUserId, connectionId: input.bindingId}),
  consents: (db, input) => liveGmailAgentReadConsents(db, {spaceId: input.spaceId, ownerUserId: input.ownerUserId, runId: input.runId, connectionId: input.bindingId, lock: input.lock}),
}, {
  ...gmailDigestDescriptor,
  available: gmailDigestReadAvailable,
  // Given only on the owner's digest confirmation card (`gmail_digest_create`); never requested from a Run.
  consentTarget: async () => { throw new HttpError(409, 'A digest is confirmed on its own card in the conversation it delivers to'); },
  lockBinding: (db, input) => lockGmailConsentConnection(db, {spaceId: input.spaceId, ownerUserId: input.ownerUserId, connectionId: input.bindingId}),
  consents: (db, input) => liveGmailDigestConsents(db, {spaceId: input.spaceId, ownerUserId: input.ownerUserId, runId: input.runId, lock: input.lock}),
}]);

/** Every core data tool, for a caller asking whether any is offered in a conversation. */
export function coreDataTools(): readonly CoreDataTool[] {
  return TOOLS;
}
