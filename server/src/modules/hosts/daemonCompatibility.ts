/**
 * The oldest `rainver-host` this control plane speaks to.
 *
 * 0.4.2 adds exact Skill package bytes and resource-link materialization.
 * Older daemons would silently write base64 as UTF-8 or leave Skill links unresolved.
 *
 * 0.4.3 adds owner-authorized global CLI Skill scan/read frames.
 * 0.4.4 confirms exact-attempt absence when recovering a lost server worker.
 * 0.4.5 adds the ordinary CLI tool report (`capabilities_json.ordinary_tools`).
 * For daemons admitted at hello, ordinary-tool management checks this report
 * and shows that an update is required when it is missing on an online Host.
 * 0.4.6 adds personal ordinary-tool accounts (`ordinary_tool_accounts`), negotiated
 * the same way.
 * 0.4.7 adds ordinary tools in Runs (`ordinary_tools_runs`), negotiated the same way.
 * 0.4.8 journals managed-workspace archive/restore operations with generation fencing
 * (`managed_workspace_operations`), negotiated the same way: an older daemon gets
 * legacy archives and no restore.
 * 0.4.9 serves the model-only channel of an egress-`none` strict Run (`model_channel`),
 * negotiated the same way: without it no Run is launched that way, and sensitive plugin
 * data stays unreleased to that Host's Runs (ADR 0030 §4a).
 *
 * 0.4.10 moves Run tools onto the authenticated Host socket. Earlier daemons
 * only know the retired HTTP tool transport.
 *
 * 0.4.11 is the first daemon whose delivery-recovery replay (at each
 * `hello_ack`) keeps a copy until exact per-file receipts confirm it, with
 * output sources keyed per launch (migration 0034). An earlier build would
 * replay its kept copies by older rules — and may delete one the server never
 * confirmed — so after 0034 it is not admitted, and an upload from a Host whose
 * recorded daemon is below the floor is refused as well (`hostUploadAdmitted`).
 *
 * 0.4.0 was the oldest daemon that merges a done Task's branch (ADR 0016 §11): `task_merge_prepare`,
 * `_continue`, `_abort` and `_finish`, and a conflict-resolution Run launched
 * into the Task worktree as a merge left it (`worktree.merge_id`). An older
 * daemon answers none of the merge frames and would launch a resolution Run
 * as an ordinary Task Run — committing the conflict markers as leftovers — so
 * no Task it worked on could ever land on the main branch. A paired
 * machine must update before it can execute again; refusing its `hello` says
 * that once, instead of once per Run.
 *
 * Raise this in the same change that makes the daemon's answer to a frame
 * depend on a field an older daemon does not read, and bump the daemon's own
 * `package.json` version with it.
 */
export const MIN_HOST_DAEMON_VERSION = "0.4.11";

const RELEASE_TRIPLE = /^(\d+)\.(\d+)\.(\d+)/;

function releaseTriple(reported: string | null | undefined): [number, number, number] | null {
  const match = reported?.trim().match(RELEASE_TRIPLE);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Whether a reported daemon version is at or above the floor.
 *
 * `daemonVersion()` reports `X.Y.Z` with an optional `+<build id>` suffix, and
 * the literal `"unknown"` when its own package metadata is unreadable. Only
 * the release triple is compared — the build id distinguishes two builds of
 * one release, not two releases — and anything with no triple is treated as
 * below the floor: a daemon that cannot name its version cannot be taken to
 * speak the current wire.
 */
export function hostDaemonMeetsMinimumVersion(reported: string | null | undefined): boolean {
  const version = releaseTriple(reported);
  const floor = releaseTriple(MIN_HOST_DAEMON_VERSION);
  if (!version || !floor) return false;
  for (let index = 0; index < 3; index += 1) {
    if (version[index] !== floor[index]) return version[index] > floor[index];
  }
  return true;
}

/**
 * Whether the Run-output upload routes take a request from this Host.
 *
 * The hello gate keeps a below-floor daemon from being acknowledged, which is
 * what starts its recovery replay. A replay pass already in flight across a
 * server restart never sends another hello, so the upload itself is checked
 * against the version the Host last reported. Refused with 403, which every
 * released daemon treats as transient: the copy stays unjudged and in place
 * for an updated daemon. A row that has never reported a version has never
 * been acknowledged and is left to the Run binding checks.
 */
export function hostUploadAdmitted(recorded: string | null | undefined): boolean {
  return recorded === null || recorded === undefined || hostDaemonMeetsMinimumVersion(recorded);
}
