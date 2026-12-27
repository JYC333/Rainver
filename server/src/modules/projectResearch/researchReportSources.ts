import { directContentRootGrants } from "../agents/directContentRoots.js";
import { researchReportSourcesHeldWith } from "./researchReportSourceRead.js";

export { researchReportSources, type ResearchReportSources } from "./researchReportCitations.js";
export const researchReportSourcesHeld = researchReportSourcesHeldWith.bind(null, directContentRootGrants);
