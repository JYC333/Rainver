import { endProjectPluginDataConsents } from "../modules/plugins/dataGrantRepository.js";
import type { EndProjectDataConsents } from "../modules/auth/projectConsentPort.js";

/**
 * Ends a person's standing Project consents (ADR 0033) when they lose what the consent rests on: in a
 * Project membership writer, after its `lockProjectAudienceForChange`, for that Project; at account
 * disable for every Project. Status `revoked`, kept as history; pending requests for one end (`expired`). A
 * later re-admission restores neither, so regaining access needs a new confirmation. A read in flight
 * holds the Project `FOR SHARE` at release and rechecks the consent there, so it either commits first or
 * sees this.
 */
export const endProjectDataConsents: EndProjectDataConsents = async (db, input) => {
  await endProjectPluginDataConsents(db, input);
  // The Project resource grants they gave there end, and so do the tasks they were responsible for under others' (ADR 0039 §2).
  const {endProjectResourceGrantsOf} = await import('../modules/projectResources/grants.js');
  await endProjectResourceGrantsOf(db, input);
  // Gmail read delegations this person gave or received there end too (ADR 0035 §4).
  const {endPersonGmailDelegations} = await import('../modules/sources/gmail/gmailDelegations.js');
  await endPersonGmailDelegations(db, input);
};
