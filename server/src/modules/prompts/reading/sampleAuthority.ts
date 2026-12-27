import { contentDecisionFromDb } from "../../access/contentAccessQuery.js";
import { assertSampleAuthorityWith } from "./sampleReadAccess.js";

export { artifactHash, sampleContentChanged, unavailable, type Context, type Pages, type Proof } from "./sampleReadAccess.js";
export const assertSampleAuthority = assertSampleAuthorityWith.bind(null, contentDecisionFromDb);
