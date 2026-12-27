# Rainver Host (Linux)

Linux startup and local ignored-file recovery require util-linux `flock` on PATH.
Service and foreground daemons hold the same kernel lock as owner mutations;
stop either before `rainver-host ignored restore/discard/rebuildable/declare-root`.
No systemd status or `--offline` flag substitutes for the lock. See
[owner recovery commands](../../.agent/COMMANDS.md#ignored-workspace-recovery-host-owner-local-installation)
for exact per-Location reconstructible-root declarations, blocked workspace lists
and the existing 30-day retired sweep. Unknown content never expires implicitly.


`rainver-host` connects a machine you own to a Rainver control plane and runs
as a systemd user service. The target machine does not need this repository or
pnpm. The installer uses an existing Node.js 26 installation when available
(another major, such as 25, does not qualify); otherwise it downloads one
shared fallback runtime, which every later update reuses rather than
downloading again.

Installation also installs missing bubblewrap with your system package manager
and checks that read-only parallel review really works. It may ask for sudo
permission. If the system blocks namespaces/seccomp, installation stops with a
diagnostic; it does not change system security settings. `rainver-host update`
repeats this check, including when no new version is available.

Vendor runtimes are not bundled: install the official `codex`, `claude`, or
other CLI you intend to use on the host. Rainver checks the host's captured
`PATH` every heartbeat. When Codex or Claude appears later, its small ACP
adapter pack is downloaded, checksum-verified, and enabled automatically
before that runtime is reported as available.

This same daemon is also the instance's own built-in execution host, running
inside Rainver's `sandbox-runner` container in **strict** mode: it registers
itself from a credential the control plane publishes rather than a pairing
code, and wraps every Run in its own bubblewrap namespace. Nothing below
applies to it — it is deployed with the instance, not installed on a machine.
See the [Hosts guide](../../.agent/modules/hosts.md).

The `rainver` command talks to the daemon through a private launch-local
bridge. The daemon forwards the Run's allowed tool requests over the existing
authenticated Host WebSocket. Update the server and paired Host together.
A Host that can connect already has the network route its tool requests need.

## Install and pair

Install the CLI on the Linux host:

```bash
curl -fsSL https://github.com/JYC333/Rainver/releases/download/host-installer/install-host.sh | bash
```

Then generate a pairing code in Rainver's Hosts panel and register with the
installed CLI:

```bash
rainver-host register --server https://rainver.example.com --code <pairing-code>
```

`--server` must be `https://`, or `http://` to localhost / `127.0.0.1` only.
Plain HTTP to a LAN or public address is refused: pairing returns a long-lived
host token.

Successful registration enables and restarts the systemd user service so an
already-running daemon immediately reloads the new server URL, Host id, and
token. There is no need to restart it manually or keep the terminal open; the
daemon entrypoint is private to the installed systemd unit rather than a
public `rainver-host` command. After the WebSocket `hello` succeeds, the
server returns its runtime-probe catalog and the daemon reports every matching
CLI on the service's captured `PATH`.

To disconnect this machine permanently, revoke the server-side credential,
stop the service, and remove the local registration in one command:

```bash
rainver-host unregister
```

Revoking the Host from Rainver's Hosts panel also stops the daemon from
reconnecting and removes its local registration the next time it receives the
revocation or attempts to connect. If the control plane is permanently
unreachable, `rainver-host unregister --local-only` removes only the local
registration; revoke the old Host in the Web UI separately.
Revoked rows remain visible as audit history. Under the current Host-name
uniqueness rule, use a different machine display name if you pair it again.

Automatic updates are opt-in. They check the selected release channel every
six hours. The updater first verifies the channel's small `BUILD_ID` asset and
verifies local read-only protection when that build is already active, without downloading the
Node runtime, daemon release archive, or adapter pack. For a new build it
verifies the daemon archive and any required adapter pack before switching its
installed version. It records incomplete activation so the next update can
finish installing the launchers and requesting the restart. The daemon
restarts only after all launching,
running, and uploading Runs have finished.
The active and previous builds are retained; older rolling builds are removed.

Without automatic updates, update manually at any time:

```bash
rainver-host update
```

The control plane enforces its
[`MIN_HOST_DAEMON_VERSION`](../../server/src/modules/hosts/daemonCompatibility.ts)
at `hello` and refuses older daemons with
`daemon_outdated`: the Host shows as offline, executes no Runs, and stays that
way until this machine is updated with the command above (or by turning
automatic updates on). The daemon keeps retrying on a long interval and logs
the reason once, so `journalctl --user -u rainver-host` names it.

An outdated daemon waits fifteen minutes between connection attempts, but
continues checking for an installed update every thirty seconds. Once its Runs
have finished it restarts into the installed build, even while offline. The
server's Docker rebuild updates the built-in Host; a paired machine's systemd
service needs its own Host installation update.

Version 0.4.7 provides ordinary tools to Runs: a managed `lark-cli` is bound
read-only into a strict namespace and the instructing person's own account
directories read-write; nothing else of `ordinary-tool-state/` is visible
(see `.agent/modules/hosts.md`, "Ordinary tools in Runs").

Version 0.4.6 adds personal `lark-cli` accounts on Linux Hosts: each Rainver
user's configuration and credentials live under
`<config dir>/ordinary-tool-state/`, and the daemon runs only the official
setup, login, status and logout commands (see `.agent/modules/hosts.md`).

Version 0.4.5 reports ordinary CLI tools (`git`, `curl`, `jq`, `rg`, `lark-cli`)
and accepts their catalog-pinned install/register/remove requests under
`<config dir>/ordinary-tools/`. Ordinary-tool management uses the daemon's
reported capabilities (see `.agent/modules/hosts.md`).

Version 0.4.4 confirms when an exact stopped Run attempt is already absent,
allowing a restarted control plane to recover interrupted work without leaving
an old process or directory lease behind. Recovery waits for exit confirmation;
the existing Run Supervisor decides whether to retry within its original bounds.

Automatic checks can be toggled later without pairing again:

```bash
rainver-host update --auto-update
rainver-host update --no-auto-update
```

## Memory limit

The service, with every Agent and what they run, may use 70% of the machine's
memory. At the limit Linux ends a process inside the service, an Agent or its
children before the daemon, and the rest of the machine keeps running.

```bash
rainver-host memory-limit          # the limit and what is in use
rainver-host memory-limit 50%      # or a size such as 24G
rainver-host memory-limit default  # back to 70%
rainver-host memory-limit off
```

A change takes effect at once and survives updates.

The default channel is `stable`. Switch channel explicitly when needed:

```bash
rainver-host update --channel stable
rainver-host update --channel edge
rainver-host update --channel nightly
```

For a fresh development-channel install:

```bash
curl -fsSL https://github.com/JYC333/Rainver/releases/download/host-installer/install-host.sh | bash -s -- --channel edge
```

Useful commands:

Host owners can update their own Claude Code and Codex CLI from the Host card.
The daemon waits for that runtime's active work to
finish and uses a fixed native updater or the original npm global prefix. It
reports the CLI version before and after; an already-current CLI is not
recorded as an upgrade.
For npm installations, the new package is installed and checked in a temporary
prefix first, so the working CLI stays available during download. Failed
installation or validation retains the old copy; failed promotion restores it.
Claude's Live login disables background self-updates for that subprocess and
checks that the program still runs before reporting a successful login.
Claude subscription Runs keep sessions and memory in each Agent's profile,
while `CLAUDE_SECURESTORAGE_CONFIG_DIR` points at the installation's shared
login directory so native credential writes and refresh locks stay together.
Legacy profile credential files are preserved but no longer synchronized back
by modification time. This requires the updated control plane and Host daemon,
and a Claude version supporting that selector (verified with 2.1.312).
On a native paired Host the running Claude CLI owns renewal. Quota refreshes
only read usage, and a renewable stale token shows that usage updates when Claude
next runs. Background catalog probes defer during the ten-minute renewal margin.
For a network-enabled Linux sandbox the Host prepares Claude access before
launch and renews it while the sandbox runs. The Host invokes Claude's native
auth status command and verifies the saved expiry. The sandbox sees an
access-only directory mounted read-only from tmpfs (`/dev/shm`). Atomic file
replacement delivers updates to running clients. The last client releases
the directory. Offline sandboxes receive no Claude login mount.
Run guidance differentiates a rejected login from a temporary renewal failure.
The installation login and refresh token stay outside the Run namespace.
Unsupported installation methods return an explanation rather than creating a
managed copy or using sudo. The ACP adapter pack remains separately versioned.

```bash
rainver-host --version
systemctl --user status rainver-host
journalctl --user -u rainver-host -f
systemctl --user list-timers rainver-host-update.timer
```

The service runs as the installing user, never as root. On first installation
it captures that user's `PATH` and ensures the directory containing the
`rainver-host` command (normally `~/.local/bin`) is included. The generated
daemon launcher loads `~/.config/rainver-host/service.env` before Node starts,
so discovery does not depend on systemd's default PATH or its `EnvironmentFile`
path parsing. An update also adds the command directory to the daemon's
effective PATH when the configuration does not already list it, without
rewriting the file. Edit that
file and restart the service if other paths later change.

On a headless machine where the user logs in only over SSH, enable systemd
lingering once if the service must remain alive after the final logout:

```bash
sudo loginctl enable-linger "$USER"
```

MiniMax Code Agent runs require an updated Linux Host with bubblewrap, even
for trusted writes. Sign in at the installation with one active region.
Rainver presents its two private login files read-only at their original
paths, with separate session storage per Agent and container. Renew the login
at the installation if it expires. After building, run
`node test/pathBoundLogin.acceptance.mjs` for an offline isolation check.

## Rolling release model

Managed CLI programs use versioned directories under the host config's `tools/`.
Their login, native history, Skills and user configuration use the stable
`managed-state/<runtime_key>/home/`; upgrading, reinstalling, rolling back or
removing binaries does not delete it. Agent-run native sessions remain under
`agents/<agent_id>/profiles/`. Include both directories in host-state backups.
Binary rollback does not roll back the vendor data format.

The Host keeps retired profiles recoverable for 30 days after archival.
It may drop re-downloadable Codex plugin and tool downloads and Codex or
Claude catalogs on archive or after 24 hours idle in an isolated workspace.
The next launch might need network access to refresh them. The cache sweep
preserves session files, credentials, installed plugin registrations, local
plugins and Skills. See [profile retention](../../.agent/modules/hosts.md#archiving-what-an-agent-leaves-behind)
for the exact paths and launch protection.

There are three fixed rolling build tags: `host-stable` from `master`,
`host-edge` from every relevant `dev` push, and `host-nightly` from the nightly
scheduled `dev` build. The channel-neutral `host-installer` bootstrap is
published from `master`; `--channel` selects which build release it downloads.
Publishing moves the selected tag and replaces its assets. Only stable is
marked as GitHub's Latest Release; edge and nightly are prereleases. `BUILD_ID`
contains the source commit, and the daemon reports
`<package-version>+<short-build-id>` to the control plane, so installed builds
remain diagnosable without numbered release tags.

## Development guidance

A logical Run has one physical launch at a time. Replayed launch frames do not
start another process; a different launch of the same Run is refused while the
original is preparing, queued, running or finishing its output capture. The
server must confirm the old launch's exit before replacing its persisted nonce
and resuming. Independent conversation worktrees keep their existing concurrency.

Before changing this package, follow [repository instructions](../../AGENTS.md)
and read the [Hosts guide](../../.agent/modules/hosts.md), especially its Host
daemon and WebSocket sections. Use the `host-daemon` bundle in
[context-bundles.yaml](../../.agent/context-bundles.yaml), adding the import or
folder-access bundles when relevant; [COMMANDS](../../.agent/COMMANDS.md)
is the command reference. This README describes installation and operation;
command examples do not authorize deploying or changing an existing host.

### Local release loop

When developing the separately installed Host daemon, do not publish every
build to GitHub just to test it. The repository includes a local release builder
that produces the same verified archives as CI and points the existing
installer at them through `file://`:

```bash
./ops/scripts/host/build-local-release.sh --install
```

The command builds the protocol/workspace dependencies, Host daemon, ACP
adapter pack, and a Node 26 fallback for the current Linux architecture. It
uses a unique `local-...` build id, disables automatic updates for the local
install, and preserves the existing Host config and login state. No GitHub
release or push is involved.
The local package embeds its build ID inside `app/`, matching the CI layout.
The daemon heartbeat reports a compact fingerprint of the complete local build
ID, so rebuilding one commit produces a distinguishable running version.

To only create the local release, or to inspect/reuse its assets:

```bash
./ops/scripts/host/build-local-release.sh --output /tmp/rainver-host-release
RAINVER_HOST_RELEASE_BASE_URL=file:///tmp/rainver-host-release \
  bash ops/scripts/host/install-host.sh --channel edge --no-auto-update
```

The helper refuses to overwrite an existing output directory. It is intended
for a Linux Host running Node 26, matching the supported Host runtime.

Claude ACP still requires awaited SDK cleanup in the release the repository pins.
`src/acpAdapterCompatibility.ts` supplies one idempotent, source-layout-guarded
preparation step, shared by workspace postinstall, release packs and Host npm
materialization. Unknown upstream layouts fail candidate installation and keep
the previous wrapper. `test/acpCleanup.test.ts` covers EOF and SIGTERM with a
fake native process and delayed persistence. Remove the shared preparation
only after equivalent upstream cleanup passes those tests.

Claude/Codex bridges are verified against the repository release catalog and
ship with the Host. When a native CLI appears on PATH, a missing bridge pack
is installed from that Host build's immutable release. The active Host and
adapter build identities must match.

Managed Codex and Claude native CLIs have separate update and rollback actions.
Updates install a fixed official npm release, verify its version and ACP health,
and atomically select it without replacing the bridge. One previous native CLI
is retained. Login homes and runtime installation identities stay stable.
OpenCode and Registry Agents retain their package installation lifecycle.

## Optional read-only parallel review (personal Linux)

After upgrading both server and Host, explicitly delegate with
`workspace_access: read`. Different Agents can review one Conversation workspace
concurrently; omission remains ordinary writable/FIFO work. CLI/persona choice
does not determine the protection. Capability probing never reads personal CLI
login material; execution uses the runtime's existing declared login file.

This mode requires Linux x64/arm64 mount/PID namespaces, seccomp and bubblewrap at
`/usr/bin/bwrap` (or the owner-configured daemon startup `RAINVER_HOST_BWRAP`).
The daemon probes locally and reports capability; the server cannot substitute
its own Linux capabilities for your machine. Unsupported/old Hosts refuse before
child creation; execution also refuses if the mechanism disappears. During
installation or `rainver-host update`, system prerequisites are handled automatically:
the installer uses the system package manager to install missing bubblewrap,
then runs `rainver-host check-read-only` using the daemon's startup configuration.
This applies even when the release is already current. Interactive installation
can request sudo permission; unattended updates only use non-interactive sudo
and fail with instructions when permission is unavailable. Unsupported package
managers, broken binaries or blocked namespaces fail before activating a new
Host release. The installer never relaxes kernel/Compose security. Reconnect an
updated daemon after upgrading both sides.
macOS/Windows are not currently supported by this read-only mechanism.

Namespaces expose `/sys/devices/system/cpu/possible` read-only when present so
TCMalloc-based CLIs can initialize their CPU topology. The rest of `/sys` is
not mounted. This applies to strict Runs and personal read-only reviews;
ordinary trusted native launches are unchanged. A platform without this file
does not gain a fallback writable launch; individual CLIs may refuse startup.

Read reviews mount the workspace, attachments and linked git metadata read-only;
report/tmp and disjoint runtime state remain writable. Runtime/profile/output
paths overlapping the workspace or hard-linked writable state are rejected.
Only declared login credential files are bound from the login HOME, not the whole
personal HOME. A kernel filter blocks named Unix clients (including abstract or
later-created sockets) and io_uring; Node stream socketpairs still work. A runtime
needing named Unix clients or lacking a declared login/state boundary fails
closed. Login-file refresh may require an owner login outside this read mode.
Native proxy/CA settings remain available; environment values are never bwrap
command-line arguments. Ordinary writes remain
native. This is not full-machine isolation or an assertion that network access
is always disabled. TCP/UDP/loopback or authorized external tools can still
cause service-side effects; this mode does not authorize them or guarantee them
read-only. Shared review leases assume those services and external owner editors
are not writing the same workspace. Such edits can change the observed basis.
Do not restart a Host during active work: drain it and upgrade via the existing
Host update flow after review/approval. Building this checkout does not update an
installed service automatically.

Isolated workspace preparation permits a tracked root project `.npmrc` only
when it is at most 4 KiB and contains `engine-strict=true/false`, blank lines
and comments. It validates the selected Git blob and rechecks changed snapshot
bytes before copying them. Authentication/registry settings and interpolation
are refused; untracked `.npmrc` files are excluded. Nested `.npmrc` files and
symbolic links remain unsupported. Ordinary Folder reads continue to deny
credential-store paths. Preparation failures report fixed actionable reasons
without exposing configuration contents or local filesystem paths.

The server treats missing launch receipts as bounded operational recovery, not
as a permission breach. A new conversation turn can use a fresh workspace when
the previous generation cannot safely continue; the old identity and changes
remain preserved separately. The current Run detail/card includes retained
unresolved conversation changes, so recovery actions do not depend on locating
the old failure message. Current authorization and verification gates still
apply to execution and publication.

Private dirty-baseline snapshots allow up to 1,000 changed paths, 16 MiB per
changed file and 64 MiB of changed bytes, with a 512 MiB tracked checkout cap.
The 1 MiB Folder preview limit does not apply to snapshot import. Generated
migration metadata is copied in full within these bounds; an overflow refuses
the snapshot with a file/total limit reason instead of silently omitting bytes.

### Antigravity CLI

The Antigravity Registry Agent installs Google’s official CLI and launches it
with `acp`; an owner-installed copy is discovered as `agy acp`. Managed updates
use Google’s platform manifests and SHA-512 integrity checks. Use the Host’s
login dialog to authenticate the selected copy through its advertised methods.

Each Agent/container gets its own `--gemini-dir` state root. The installation’s
login files in `.gemini/antigravity-cli/` (`antigravity-oauth-token`, and the
`-unified` and `-unified-session` files that `agy login` writes) are linked into
that profile. Several accounts are available under WSL and on Linux without a
session bus; with one, the CLI may keep every login in the same keyring entry.
Sessions, settings and built-in skills remain isolated. Delivered skills are
listed in the profile’s official `config/skills.json` manifest. The Host does
not import credentials from other Antigravity applications. Quota inspection
uses the official CLI status-line JSON with temporary session settings. It sends
no prompt, reads no token itself, and leaves refresh to the CLI. The existing
`script(1)` terminal utility is required; no native settings are overwritten.


### Isolated Project workspaces

Execution-workspace capability v2 is available on Linux and macOS Hosts. Native
Windows currently withholds this capability because the owned-resource filename
encoding is not Windows compatible; isolated Project launches refuse explicitly.
The server requires v2 and never falls back to writing the shared source checkout.
Ordinary managed workspaces keep their existing capabilities.

`native_workspace_integration:true` additionally supports active-session prepare, checkpoint,
publish and adoption inspection. The same Agent/worktree retains dependencies
between turns; source cleanup runs only after the idle period. Git publication
uses the shared short lease/CAS helper and preserves unrelated original-checkout
changes. No repair CLI/profile or separate test environment is spawned. Checked
versions are Agent-attested and Host tree-fenced. Terminal native receipt files
are reclaimed with source cleanup; incomplete journals and preimages remain
recoverable. Update the server, web and Host together to enable this path; an
older Host receives an explicit capability error rather than an unknown frame.

Workspace/attempt profile archival uses its logical identity and can run after
the source Location was unregistered or removed. Physical worktree cleanup still
requires the authorized source repository and validates its expected branch tip.
A blocked cleanup preserves the recorded outcome and retained recovery evidence.

### Subscription account observations

Subscription probes can report opaque account/product/organization identities.
Claude reads its authenticated profile; Codex reads its own account RPC before
and after quota, keeping the person and selected workspace distinct. Older
app servers missing either identifier remain unmerged. Local login-file
fingerprints only detect a concurrent replacement and never leave the Host.
Antigravity captures the signed-in email from the same native status-line JSON
as its quota and hashes it locally, explicitly marking email-based identity.
Full login email and optional workspace name are whitelisted display metadata
under the existing quota visibility gate; tokens and real paths never appear
in the quota response. Display metadata is separate from pool identity. Older
daemons or missing identity still report quota, but remain unmerged in Usage.

For repository development, run `pnpm run verify` from this package to prepare
workspace dependencies once and run types plus tests. Independent `typecheck`
and `test` commands still prepare their dependencies; warm library builds use
TypeScript incremental content checks. See [Commands](../../.agent/COMMANDS.md).

### Protected workspace folders

The Changes card offers the oldest protected source folder for review under
the workspace lease. The Host reports an opaque token, date and verification
summary. A confirmed separate recovery moves the directory intact under
`workspace-recovered/<location>/<token>` inside the Host configuration directory.
Inspect recovered files as data. A recovered Git pointer may refer to another
checkout. Never run Git in this directory or use it as the active checkout.

Only a proven duplicate can be removed. Normal inspection is read-only.
Unlaunched checkpoint recovery can resolve a duplicate after confirmed exit
and a clean, unchanged source proof. Unknown files remain protected.
New snapshots of owner-declared `dist` directories enter expiry after 24 hours.
Other declarations and existing captures keep their 30-day term.

### Ignored recovery pagination and receipt expiry

Owner CLI `rainver-host ignored list --location <location> --limit 256` returns
`{items, errors, next}`. Continue with `--after <next>` until null; maximum page
size is 512 names, including malformed/unrelated entries. `--key <listed-key>`
reads an exact snapshot. Mutations require stopping the Host and its kernel
lease; listing alone grants no deletion authority.

The connection/hourly sweeps share a 2,048-item / two-second budget, continue
unfinished pages after one second, and never overlap. Each directory receives
up to four 256-name pages; ignored snapshots have at most eight independent
visitors. Directory-name enumeration remains streaming O(directory size).
Completed scheduling cursors are removed. Durable phase/Location rotation yields
past slow Git work. Global reply directories have one shared scan; released owners
request immediate continuation without each rescanning those global directories.

Capture quota is proved under the existing FIFO Location lease through manifest
commit/rollback. Its census reads at most 512 active/legacy manifests per slice, with an
exact active count saturated at 128. Fully retired snapshots use a separate
`-retired-ignored` suffix; legacy snapshots migrate in bounded, durable slices.
Malformed manifests consume one active slot and remain visible for governance,
with source bytes preserved; quota waits spend no failure attempts and retry at
most once per minute after capacity can change. Listing/expiry remain paginated.
No directory stamp is quota authority. Terminal attributable cleanup receipts
can expire strictly below the permanent owner epoch/digest. Candidate cleanup
raises only its own fence to E+1 and keeps exact replay plus immutable admission,
so late prepares cannot rebuild it and its journals expire independently of
source release; unknown-owner legacy evidence
is logged for review, never erased on age alone. An exact legacy replay can bind
its owner for subsequent expiry. Incomplete journals/preimages and unknown assets
remain recoverable. See the [Host lifecycle guide](../../.agent/modules/hosts.md#idle-reclamation-preservation-and-checkpoint-pin-lifecycle).

## Browser acceptance on Linux

Install dependencies and build the Host package. Use Chrome for Testing and
the official Playwright Extension 0.7.0 unpacked in a temporary directory
with its original manifest key. This check uses a fresh profile and a
synthetic page. The test selects a non-root page for one private task and
verifies the original tab stays open. It uses no personal extension token.

```sh
CHROMIUM_EXECUTABLE=/path/to/chrome PLAYWRIGHT_EXTENSION_DIR=/path/to/extension \
  xvfb-run -a node test/browserExtension.acceptance.mjs
```

Set `BROWSER_CONFIRMATION_SHOT` to save the synthetic selection screen.
The additional test binary and profile flags are confined to this check.

The test requires OpenSSL and an available ephemeral loopback HTTPS port.
Repeat with `BROWSER_LOSS_CHECK=1` to close the disposable browser, verify
the production MCP child exits and ensure a monitor cannot reconnect.
The child uses the official MCP context callback with the pinned core's
extension endpoint. A rejected or disconnected connection is never replaced
inside that process. WSL stages the same entry and pinned core for Windows
Node. The packaging test uses a temporary directory and synthetic configuration.
It cannot establish Windows interop, UNC access or desktop focus behavior.
