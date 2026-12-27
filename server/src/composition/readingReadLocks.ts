import { lockProjectAudience, projectReaderIds } from "../modules/projects/access.js";
import { lockAnnotationRunAuthority } from "../modules/sourceAnnotation/dispatch.js";
import { lockReadingRunAuthorityWith } from "../modules/runtimeContext/readingReadLocks.js";

export const lockReadingRunAuthority = lockReadingRunAuthorityWith.bind(null, {
  lockAnnotationRunAuthority, lockProjectAudience, projectReaderIds,
});
