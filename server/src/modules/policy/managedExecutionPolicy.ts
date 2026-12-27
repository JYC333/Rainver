import { isRecord } from "../routeUtils/values.js";

/**
 * Setup authorizations: the standing authorization a person gives when they
 * set something up, which lets later work with nobody present spend a
 * ModelProvider key without a second approval.
 *
 * Two shapes carry one. A Run its owning product creates stamps a
 * `ManagedExecutionKind` in its immutable contract. A helper call made by an
 * unattended job names a `CredentialSetupKind`, and `authorizeCredentialSpend`
 * re-reads the record behind it at spend time. Either way the credential rule
 * allows the spend only from the one trigger origin the kind is registered
 * with, so a kind claimed from any other origin authorizes nothing. This module
 * is also the single place that defines the failure disposition for managed
 * Runs.
 */

type ManagedExecutionKind = "source_deep_reading" | "reading_method_generation" | "reading_method_trial" | "source_goal" | "source_post_processing" | "source_annotation" | "project_research" | "information_briefing" | "gmail_digest" | "phd_search" | "project_work_docs" | "reader_question";
export type CredentialSetupKind =
  | "source_post_processing"
  | "daily_report"
  | "imported_session_extraction"
  | "voice_transcript_cleanup"
  | "conversation_title"
  | "retrieval_embedding"
  | "research_pipeline";
type ManagedExecutionFailurePolicy = "fail_fast";

/** The one trigger origin each kind's authorization covers. */
const PRE_AUTHORIZED_ORIGIN: Readonly<Partial<Record<ManagedExecutionKind | CredentialSetupKind, "job" | "system" | "automation">>> = {
  source_goal: "system",
  source_post_processing: "job",
  source_annotation: "job",
  project_research: "system",
  // A scheduled briefing a Project writer enabled for their own Agent.
  information_briefing: "job",
  // A Gmail digest the mailbox owner confirmed (ADR 0033 phase B): its scheduled Run is
  // `automation`-origin in the delivery conversation (owner-only in a private one, a Room turn for its
  // audience); the confirmation card is the standing authorization.
  gmail_digest: "automation",
  daily_report: "job",
  imported_session_extraction: "job",
  conversation_title: "job",
  voice_transcript_cleanup: "job",
  retrieval_embedding: "job",
  research_pipeline: "job",
};

interface ManagedExecutionPolicyContext {
  managed_execution: ManagedExecutionKind;
  credential_pre_authorized: boolean;
  failure_policy: ManagedExecutionFailurePolicy;
}

interface ManagedRunPolicyInput {
  trigger_origin: string;
  contract_snapshot_json?: unknown;
}

export function createManagedExecutionPolicy(
  managedExecution: ManagedExecutionKind,
  credentialPreAuthorized: boolean,
): ManagedExecutionPolicyContext {
  return {
    managed_execution: managedExecution,
    credential_pre_authorized: credentialPreAuthorized,
    failure_policy: "fail_fast",
  };
}

function readManagedExecutionPolicy(value: unknown): ManagedExecutionPolicyContext | null {
  if (!isRecord(value)) return null;
  const managedExecution = value.managed_execution;
  const failurePolicy = value.failure_policy;
  if (!isManagedExecutionKind(managedExecution) || failurePolicy !== "fail_fast") return null;
  return {
    managed_execution: managedExecution,
    credential_pre_authorized: value.credential_pre_authorized === true,
    failure_policy: "fail_fast",
  };
}

export function managedExecutionPolicyFromContract(
  contractSnapshot: unknown,
): ManagedExecutionPolicyContext | null {
  if (!isRecord(contractSnapshot)) return null;
  return readManagedExecutionPolicy(contractSnapshot.policy_context_json);
}

/**
 * Whether a setup authorization covers this spend. The context is the flat
 * decision context: a Run's contract metadata or a helper's setup context.
 */
export function allowsManagedCredentialUse(
  triggerOrigin: string,
  context: unknown,
): boolean {
  if (!isRecord(context) || context.credential_pre_authorized !== true) return false;
  const kind = context.managed_execution;
  return isPreAuthorizableKind(kind) && PRE_AUTHORIZED_ORIGIN[kind] === triggerOrigin;
}

/** The decision context for a helper spend, from its setup re-read just now. */
export function credentialSetupContext(
  kind: CredentialSetupKind,
  stillAuthorized: boolean,
): Record<string, unknown> {
  return { managed_execution: kind, credential_pre_authorized: stillAuthorized };
}

export function isManagedFailFastRun(input: ManagedRunPolicyInput): boolean {
  const policy = managedExecutionPolicyFromContract(input.contract_snapshot_json);
  if (!policy) return false;
  return (
    (input.trigger_origin === "manual" && (policy.managed_execution === "reading_method_trial" || policy.managed_execution === "reading_method_generation" || policy.managed_execution === "source_deep_reading"))
    || (input.trigger_origin === "job" && policy.managed_execution === "source_post_processing")
    // A briefing owns its failure: requested now or scheduled, its version settles failed, never a review hold.
    || ((input.trigger_origin === "job" || input.trigger_origin === "manual") && policy.managed_execution === "information_briefing")
    || (input.trigger_origin === "system" && (policy.managed_execution === "project_research" || policy.managed_execution === "source_goal"))
    // An organisation of work documents by a chosen Agent: its job settles the failure and keeps the entries; asked for
    // by a person, or a child of the turn that caused it. It spends as that turn (no standing authorization).
    || ((input.trigger_origin === "manual" || input.trigger_origin === "system") && policy.managed_execution === "project_work_docs")
    // A question about a PDF: the person waits for it, sees that it failed and asks again. It spends as they do.
    || (input.trigger_origin === "manual" && policy.managed_execution === "reader_question")
    // A digest delivery owns its failure: its ledger records it and retries the same window.
    || (input.trigger_origin === "automation" && (policy.managed_execution === "gmail_digest" || policy.managed_execution === "phd_search"))
  );
}

export function credentialPolicyMetadata(
  context: ManagedExecutionPolicyContext | null,
): Record<string, unknown> {
  if (!context) return {};
  return {
    managed_execution: context.managed_execution,
    credential_pre_authorized: context.credential_pre_authorized,
    failure_policy: context.failure_policy,
  };
}

function isManagedExecutionKind(value: unknown): value is ManagedExecutionKind {
  return value === "source_deep_reading" || value === "reading_method_generation" || value === "reading_method_trial" || value === "source_goal" || value === "source_post_processing" || value === "source_annotation" || value === "project_research"
    || value === "information_briefing" || value === "gmail_digest" || value === "phd_search" || value === "project_work_docs" || value === "reader_question";
}

function isPreAuthorizableKind(value: unknown): value is ManagedExecutionKind | CredentialSetupKind {
  return typeof value === "string" && Object.hasOwn(PRE_AUTHORIZED_ORIGIN, value);
}
