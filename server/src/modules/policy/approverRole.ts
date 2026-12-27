import { hasRoleAtLeast } from "./decisionCore.js";

/** The Space role a Proposal asks its approver to hold, at least. */
export type ApproverRole = "owner" | "admin" | "reviewer";

/** A role this build does not know asks for the highest one. */
export function normalizeRequiredApproverRole(role: string | null | undefined): ApproverRole | null {
  if (!role) return null;
  if (role === "owner" || role === "admin" || role === "reviewer") return role;
  return "owner";
}

export function roleSatisfiesRequiredApprover(actorRole: string, requiredRole: ApproverRole): boolean {
  return hasRoleAtLeast(actorRole, requiredRole);
}
