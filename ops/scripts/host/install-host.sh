#!/usr/bin/env bash
set -euo pipefail

REPOSITORY_DOWNLOAD_ROOT="https://github.com/JYC333/Rainver/releases/download"
INSTALL_ROOT="${RAINVER_HOST_INSTALL_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/rainver-host}"
BIN_DIR="${RAINVER_HOST_BIN_DIR:-$HOME/.local/bin}"
SYSTEMD_DIR="${RAINVER_HOST_SYSTEMD_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
CONFIG_DIR="${RAINVER_HOST_CONFIG_DIR:-$HOME/.rainver-host}"
original_args=("$@")

download_file() {
  local url="$1"
  local output="$2"
  local show_progress="${3:-false}"
  if [[ "$show_progress" == true && -t 2 ]]; then
    curl --fail --location --progress-bar "$url" --output "$output"
  else
    curl --fail --location --silent --show-error "$url" --output "$output"
  fi
}

case "$INSTALL_ROOT" in
  ""|/|"$HOME") echo "Refusing unsafe installation root: $INSTALL_ROOT" >&2; exit 1 ;;
esac

auto_update="preserve"
ensure_adapters=false
resolved_installer=false
update_mode=false
release_channel="${RAINVER_HOST_UPDATE_CHANNEL:-}"
if [[ -z "$release_channel" && -f "$INSTALL_ROOT/channel" ]]; then
  release_channel="$(tr -d '\r\n' < "$INSTALL_ROOT/channel")"
fi
release_channel="${release_channel:-stable}"

usage() {
  cat <<'EOF'
Usage: install-host.sh [--channel stable|edge|nightly] [--auto-update|--no-auto-update]
       install-host.sh --update [--channel stable|edge|nightly]

Installs the latest Linux rainver-host release and its systemd user service.
Automatic update checks are disabled unless --auto-update is supplied.
EOF
}

while (($# > 0)); do
  case "$1" in
    --update) update_mode=true; shift ;;
    --ensure-adapters) ensure_adapters=true; shift ;;
    --resolved-installer) resolved_installer=true; shift ;;
    --channel) release_channel="${2:-}"; shift 2 ;;
    --auto-update) auto_update="enable"; shift ;;
    --no-auto-update) auto_update="disable"; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$release_channel" in
  stable|edge|nightly) ;;
  *) echo "--channel must be stable, edge, or nightly" >&2; exit 2 ;;
esac
RELEASE_BASE_URL="${RAINVER_HOST_RELEASE_BASE_URL:-$REPOSITORY_DOWNLOAD_ROOT/host-$release_channel}"
# An adapter request is pinned to one build for its whole run, so a concurrent
# update switching `current` cannot change which pack it fetches or installs:
# the requesting daemon's build (its adapter root is releases/<build>), else
# the active build, read once.
adapter_build_pin=""
if [[ "$ensure_adapters" == true ]]; then
  if [[ -n "${RAINVER_HOST_ADAPTER_ROOT:-}" ]]; then
    adapter_build_pin="$(basename "$RAINVER_HOST_ADAPTER_ROOT")"
  elif [[ -f "$INSTALL_ROOT/current/BUILD_ID" ]]; then
    adapter_build_pin="$(tr -d '\r\n' < "$INSTALL_ROOT/current/BUILD_ID")"
  fi
  [[ "$adapter_build_pin" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "The requesting Host build id is invalid." >&2; exit 1; }
  if [[ -z "${RAINVER_HOST_RELEASE_BASE_URL:-}" ]]; then
    RELEASE_BASE_URL="$REPOSITORY_DOWNLOAD_ROOT/host-build-$adapter_build_pin"
  fi
fi

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "This installer currently supports Linux only." >&2
  exit 1
fi
for command_name in cmp curl find grep install sha256sum tar timeout; do
  command -v "$command_name" >/dev/null 2>&1 || { echo "Required command not found: $command_name" >&2; exit 1; }
done
if [[ "$ensure_adapters" == false ]] && ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "The systemd user manager is unavailable. Log in as the target user and ensure systemd user services are enabled." >&2
  exit 1
fi

case "$(uname -m)" in
  x86_64|amd64) release_arch="x64" ;;
  aarch64|arm64) release_arch="arm64" ;;
  *) echo "Unsupported Linux architecture: $(uname -m)" >&2; exit 1 ;;
esac

# A daemon asks for the adapter pack of the build it runs (its adapter root is
# releases/<build>). Only the active build's pack can be downloaded, so while
# that daemon still waits to restart into a newer current build, refuse before
# downloading anything: the restarted daemon installs its own pack.
if [[ "$ensure_adapters" == true && -n "${RAINVER_HOST_ADAPTER_ROOT:-}" && -f "$INSTALL_ROOT/current/BUILD_ID" ]]; then
  if [[ "$adapter_build_pin" != "$(tr -d '\r\n' < "$INSTALL_ROOT/current/BUILD_ID")" ]]; then
    echo "This Host build ($adapter_build_pin) is not the installed current build; adapters are installed after it restarts into that build." >&2
    exit 1
  fi
fi

temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/rainver-host-install.XXXXXX")"
stage_files=()
cleanup() {
  rm -rf "$temp_dir"
  if (( ${#stage_files[@]} )); then rm -f -- "${stage_files[@]}"; fi
}
trap cleanup EXIT

configure_auto_update() {
  local installed_script="$1"
  if [[ "$auto_update" == "enable" ]]; then
    local updater_exec
    updater_exec="${installed_script//\\/\\\\}"; updater_exec="${updater_exec//\"/\\\"}"
    cat > "$SYSTEMD_DIR/rainver-host-update.service" <<EOF
[Unit]
Description=Update Rainver execution host to the latest release

[Service]
Type=oneshot
ExecStart="$updater_exec" --update
EOF
    cat > "$SYSTEMD_DIR/rainver-host-update.timer" <<'EOF'
[Unit]
Description=Check for a Rainver Host update

[Timer]
OnBootSec=10m
OnUnitActiveSec=6h
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  elif [[ "$auto_update" == "disable" ]]; then
    systemctl --user disable --now rainver-host-update.timer >/dev/null 2>&1 || true
    rm -f "$SYSTEMD_DIR/rainver-host-update.service" "$SYSTEMD_DIR/rainver-host-update.timer"
  fi

  systemctl --user daemon-reload
  if [[ "$auto_update" == "enable" ]]; then
    systemctl --user enable --now rainver-host-update.timer
  fi
}

# Reuse the daemon's executable namespace/seccomp probe, not a binary-presence
# proxy. Keep this in the checksummed installer, including its no-op update path.
install_read_only_dependency() {
  local -a elevate=() package_command=() refresh_command=()
  if command -v apt-get >/dev/null 2>&1; then
    refresh_command=(apt-get update)
    package_command=(apt-get install -y bubblewrap)
  elif command -v dnf >/dev/null 2>&1; then
    package_command=(dnf install -y bubblewrap)
  elif command -v yum >/dev/null 2>&1; then
    package_command=(yum install -y bubblewrap)
  elif command -v zypper >/dev/null 2>&1; then
    package_command=(zypper --non-interactive install bubblewrap)
  elif command -v pacman >/dev/null 2>&1; then
    package_command=(pacman -S --needed --noconfirm bubblewrap)
  elif command -v apk >/dev/null 2>&1; then
    package_command=(apk add bubblewrap)
  else
    echo "Cannot install bubblewrap: no supported system package manager found." >&2
    return 1
  fi
  if (( EUID != 0 )); then
    if ! command -v sudo >/dev/null 2>&1; then
      echo "Installing bubblewrap requires administrator permission, but sudo is unavailable." >&2
      return 1
    fi
    elevate=(sudo -n)
    # A timer must never wait for a password. An interactive install may ask
    # through /dev/tty even when the installer itself was piped into bash.
    if [[ -t 2 && -r /dev/tty ]]; then elevate=(sudo); fi
  fi
  echo "Installing the bubblewrap system dependency (administrator permission may be required)."
  if ! (
    if (( ${#refresh_command[@]} )); then
      "${elevate[@]}" "${refresh_command[@]}" || exit 1
    fi
    "${elevate[@]}" "${package_command[@]}"
  ); then
    echo "Bubblewrap installation failed. Retry rainver-host update from a terminal with administrator permission; the current Host is unchanged." >&2
    return 1
  fi
}

ensure_read_only_support() (
  # Probe under the same owner startup configuration as the daemon. Do not
  # print this file or its environment (it can include proxy credentials).
  local startup_env="${XDG_CONFIG_HOME:-$HOME/.config}/rainver-host/service.env"
  if [[ -f "$startup_env" ]]; then
    set -a
    source "$startup_env"
    set +a
  fi
  local binary="${RAINVER_HOST_BWRAP:-/usr/bin/bwrap}" result
  if [[ ! -x "$binary" ]]; then
    if [[ "$binary" != /usr/bin/bwrap ]]; then
      echo "Configured RAINVER_HOST_BWRAP is not executable; correct the Host startup configuration." >&2
      return 1
    fi
    install_read_only_dependency || return 1
  fi
  echo "Checking read-only workspace protection (mount/PID namespaces and seccomp)..."
  if ! result="$(timeout 15 "$@" check-read-only)" || [[ "$result" != 'Read-only parallel review: ready.' ]]; then
    echo "Read-only protection check failed. Bubblewrap must support seccomp and this user's mount/PID namespaces. Check OS policy or Host configuration; no kernel settings were changed and no new Host build was activated." >&2
    return 1
  fi
  echo "$result"
)

# The installer refreshes itself first: when the published script differs
# from this copy, the published one takes over below with
# --resolved-installer and repeats these downloads for its own verification.
# Announce the check once, from the copy the person actually invoked.
if [[ "$resolved_installer" == false ]]; then
  echo "Checking Rainver Host ${release_channel} release metadata..."
fi
download_file "$RELEASE_BASE_URL/install-host.sh" "$temp_dir/install-host.sh"
download_file "$RELEASE_BASE_URL/SHA256SUMS" "$temp_dir/SHA256SUMS"
installer_hash="$(awk '$2 == "install-host.sh" { print $1; exit }' "$temp_dir/SHA256SUMS")"
if [[ ! "$installer_hash" =~ ^[0-9a-fA-F]{64}$ ]]; then
  echo "SHA256SUMS has no valid entry for install-host.sh." >&2
  exit 1
fi
printf '%s  %s\n' "$installer_hash" "$temp_dir/install-host.sh" | sha256sum --check --status
if [[ "$resolved_installer" == false && -f "$0" ]] \
  && grep -q -- '--resolved-installer)' "$temp_dir/install-host.sh" \
  && ! cmp -s "$0" "$temp_dir/install-host.sh"; then
  echo "Continuing with the published installer."
  /bin/bash "$temp_dir/install-host.sh" --resolved-installer "${original_args[@]}"
  exit $?
fi

download_and_verify() {
  local asset="$1"
  local description="${2:-}"
  local expected_hash
  if [[ -n "$description" ]]; then
    echo "Downloading ${description}..."
    download_file "$RELEASE_BASE_URL/$asset" "$temp_dir/$asset" true
  else
    download_file "$RELEASE_BASE_URL/$asset" "$temp_dir/$asset"
  fi
  expected_hash="$(awk -v asset="$asset" '$2 == asset { print $1; exit }' "$temp_dir/SHA256SUMS")"
  if [[ ! "$expected_hash" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "SHA256SUMS has no valid entry for $asset." >&2
    exit 1
  fi
  printf '%s  %s\n' "$expected_hash" "$temp_dir/$asset" | sha256sum --check --status
}

# Installs into one root from different processes — a timer update, a manual
# update, a daemon's adapter request — serialize on one kernel lock, the same
# way the daemon lease does (daemonLease.ts): a stable lock inode that is never
# unlinked, released by the kernel when the holder exits, and no fallback when
# flock is missing. Every placement re-checks completeness under the lock, so
# a second install of the same build keeps the directory the first one placed
# (contents and permissions unchanged) instead of replacing it, and retained-
# release cleanup never runs beside another process's placement: a staging
# directory it finds while holding the lock is a leftover of an install that
# died, never one in progress. Downloads stay outside the lock.
install_lock_fd=""
install_lock() {
  if ! command -v flock >/dev/null 2>&1; then
    echo "Installing Rainver Host needs flock (util-linux) to coordinate concurrent installs." >&2
    exit 1
  fi
  if [[ -z "$install_lock_fd" ]]; then
    local lock_path="$INSTALL_ROOT/.install.lock"
    mkdir -p "$INSTALL_ROOT"
    if [[ -L "$lock_path" ]]; then
      echo "Refusing a symbolic link as the install lock: $lock_path" >&2
      exit 1
    fi
    (umask 077; : >> "$lock_path")
    exec {install_lock_fd}>>"$lock_path"
  fi
  flock --exclusive "$install_lock_fd"
}
install_unlock() {
  if [[ -n "$install_lock_fd" ]]; then flock --unlock "$install_lock_fd"; fi
}

activation_pending="$INSTALL_ROOT/.activation-pending"

# A rolling release publishes its build id as a tiny checksummed asset. Check
# that before downloading Node, the daemon archive, or the optional adapter
# pack. The full archive still carries BUILD_ID and is checked against this
# value after extraction.
if [[ "$ensure_adapters" == false ]]; then
  download_and_verify "BUILD_ID"
  latest_build_id="$(tr -d '\r\n' < "$temp_dir/BUILD_ID")"
  if [[ ! "$latest_build_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Release has an invalid build id." >&2
    exit 1
  fi

  if [[ "$update_mode" == true ]]; then install_lock; fi
  installed_build_id=""
  installed_channel=""
  if [[ -f "$INSTALL_ROOT/current/BUILD_ID" ]]; then
    installed_build_id="$(tr -d '\r\n' < "$INSTALL_ROOT/current/BUILD_ID")"
  fi
  if [[ -f "$INSTALL_ROOT/channel" ]]; then
    installed_channel="$(tr -d '\r\n' < "$INSTALL_ROOT/channel")"
  fi

  if [[ "$update_mode" == true \
    && "$installed_build_id" == "$latest_build_id" \
    && "$installed_channel" == "$release_channel" \
    && ! -e "$activation_pending" \
    && -f "$INSTALL_ROOT/current/app/dist/cli.js" \
    && -f "$INSTALL_ROOT/current/app/dist/daemon.js" \
    && -x "$BIN_DIR/rainver-host" \
    && -x "$INSTALL_ROOT/rainver-host-daemon" \
    && -f "$SYSTEMD_DIR/rainver-host.service" ]] \
    && grep -Fq "/releases/$latest_build_id/app/dist/cli.js" "$BIN_DIR/rainver-host" \
    && grep -Fq "/releases/$latest_build_id/app/dist/daemon.js" "$INSTALL_ROOT/rainver-host-daemon"; then
    ensure_read_only_support "$BIN_DIR/rainver-host"
    install -m 755 "$temp_dir/install-host.sh" "$INSTALL_ROOT/install-host.sh"
    if [[ "$auto_update" != "preserve" ]]; then
      configure_auto_update "$INSTALL_ROOT/install-host.sh"
    fi
    echo "Rainver Host ${release_channel} ($latest_build_id) is already up to date."
    echo "No runtime or release archives were downloaded."
    echo "Update channel: $release_channel"
    if [[ "$auto_update" == "enable" ]]; then
      echo "Automatic latest updates: enabled"
    elif [[ "$auto_update" == "disable" ]]; then
      echo "Automatic latest updates: disabled"
    fi
    exit 0
  fi
  install_unlock
fi

# Puts an unpacked payload at its final directory without the final name ever
# holding a partial tree. The temporary directory is often another filesystem
# (tmpfs), where `mv` is a copy that an interruption leaves half done; so the
# payload first goes to a staging directory beside its destination, and the
# last step is a same-filesystem rename. A leftover staging directory is swept
# with the other retained-release housekeeping; a leftover under the final
# name cannot happen from here, and one from an older installer is replaced
# by the completeness checks at each call site. Callers hold install_lock.
place_payload_dir() {
  local payload="$1" destination="$2" parent stage
  parent="$(dirname "$destination")"
  mkdir -p "$parent"
  stage="$(mktemp -d "$parent/.stage.XXXXXX")"
  mv "$payload" "$stage/payload"
  rm -rf -- "$destination"
  mv -T "$stage/payload" "$destination"
  rmdir "$stage"
}

prepare_adapter_pack() {
  local asset="rainver-host-adapters-linux-${release_arch}.tar.gz"
  local unpacked="$temp_dir/unpacked-adapters"
  download_and_verify "$asset" "Rainver Host adapters for linux-${release_arch}"
  mkdir -p "$unpacked"
  tar -xzf "$temp_dir/$asset" -C "$unpacked"
  adapter_payload="$unpacked/rainver-host-adapters"
  if [[ ! -f "$adapter_payload/package.json" || ! -f "$adapter_payload/BUILD_ID" ]]; then
    echo "Downloaded adapter pack has an invalid layout." >&2
    exit 1
  fi
  adapter_build_id="$(tr -d '\r\n' < "$adapter_payload/BUILD_ID")"
  if [[ ! "$adapter_build_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Downloaded adapter pack has an invalid build id." >&2
    exit 1
  fi
  if [[ "$adapter_build_id" != "$1" ]]; then
    echo "The adapter pack does not match the active Host build. Update this Host." >&2
    exit 1
  fi
}

install_adapter_pack() {
  # An on-demand request can wait behind a different activation. Check the
  # running build again under the lock before placing its downloaded pack.
  install_lock
  if [[ ! -f "$INSTALL_ROOT/current/BUILD_ID" || "$adapter_build_id" != "$(tr -d '\r\n' < "$INSTALL_ROOT/current/BUILD_ID")" ]]; then
    echo "The adapter pack does not match the active Host build. Update this Host." >&2
    exit 1
  fi
  mkdir -p "$INSTALL_ROOT/adapters/releases"
  # Pruning keeps the new pack, the one adapters/current named, and the pack
  # of the build this update replaced: a daemon still on that build reads its
  # own version directory, which an adapter request may have added without
  # ever naming it in adapters/current.
  local previous_adapter_build_id=""
  if [[ -f "$INSTALL_ROOT/adapters/current/BUILD_ID" ]]; then
    previous_adapter_build_id="$(tr -d '\r\n' < "$INSTALL_ROOT/adapters/current/BUILD_ID")"
  fi
  local adapter_dir="$INSTALL_ROOT/adapters/releases/$adapter_build_id"
  if [[ ! -f "$adapter_dir/package.json" || "$(tr -d '\r\n' < "$adapter_dir/BUILD_ID" 2>/dev/null)" != "$adapter_build_id" ]]; then
    place_payload_dir "$adapter_payload" "$adapter_dir"
  fi
  # An adapter request only adds its own build's version directory, which is
  # all its daemon reads (launchers name adapters/releases/<build>). It never
  # writes adapters/current or prunes: those belong to updates alone, so an
  # update switching `current` concurrently cannot be overwritten from here.
  if [[ -n "$adapter_build_pin" ]]; then
    echo "Installed Rainver Host adapters $adapter_build_id."
    return
  fi
  ln -s "releases/$adapter_build_id" "$INSTALL_ROOT/adapters/.current-$$"
  mv -Tf "$INSTALL_ROOT/adapters/.current-$$" "$INSTALL_ROOT/adapters/current"
  if [[ ! -f "$CONFIG_DIR/update-restart-requested" ]]; then
    while IFS= read -r -d '' candidate; do
      candidate_id="$(basename "$candidate")"
      if [[ "$candidate_id" != "$adapter_build_id" && "$candidate_id" != "$previous_adapter_build_id" \
        && "$candidate_id" != "${previous_build_id:-}" ]]; then
        rm -rf -- "$candidate"
      fi
    done < <(find "$INSTALL_ROOT/adapters/releases" -mindepth 1 -maxdepth 1 -type d -print0)
  fi
  echo "Installed Rainver Host adapters $adapter_build_id."
}

if [[ "$ensure_adapters" == true ]]; then
  prepare_adapter_pack "$adapter_build_pin"
  install_adapter_pack
  exit 0
fi

mkdir -p "$INSTALL_ROOT/releases" "$INSTALL_ROOT/runtime" "$BIN_DIR" "$SYSTEMD_DIR" "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR"

# Rainver Host runs on Node.js 26 (the server package pins `>=26 <27`). A
# system Node of that major is used as is; anything else — none, or another
# major — falls back to the shared runtime under $INSTALL_ROOT/runtime, which
# is downloaded once and reused by every later update while it is still a 26.
node_major_of() {
  "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}
node_command="$(command -v node || true)"
node_major=""
node_version=""
if [[ -n "$node_command" ]]; then
  node_major="$(node_major_of "$node_command")"
  node_version="$("$node_command" --version 2>/dev/null | tr -d '\r\n' || true)"
fi
shared_node="$INSTALL_ROOT/runtime/node-current/bin/node"
if [[ "$node_major" == "26" ]]; then
  # Version managers such as fnm expose Node through a per-shell path under
  # the runtime directory. That shim disappears when the shell ends, so never
  # persist it in the CLI or systemd launchers. The resolved binary lives in
  # the version manager's stable installation directory.
  node_command="$(readlink -f -- "$node_command")"
  echo "Using system Node.js ${node_version}: $node_command"
elif [[ -x "$shared_node" && "$(node_major_of "$shared_node")" == "26" ]]; then
  if [[ -n "$node_version" ]]; then
    echo "System Node.js ${node_version} is not usable (Rainver Host needs 26.x); reusing the shared runtime $("$shared_node" --version | tr -d '\r\n')."
  else
    echo "No system Node.js found (Rainver Host needs 26.x); reusing the shared runtime $("$shared_node" --version | tr -d '\r\n')."
  fi
  node_command="$shared_node"
else
  node_asset="rainver-host-node-linux-${release_arch}.tar.gz"
  if [[ -n "$node_version" ]]; then
    echo "System Node.js ${node_version} is not usable (Rainver Host needs 26.x); downloading the shared runtime once."
  else
    echo "No system Node.js found (Rainver Host needs 26.x); downloading the shared runtime once."
  fi
  download_and_verify "$node_asset" "shared Node.js runtime for linux-${release_arch}"
  mkdir -p "$temp_dir/unpacked-node"
  tar -xzf "$temp_dir/$node_asset" -C "$temp_dir/unpacked-node"
  node_payload="$temp_dir/unpacked-node/rainver-host-node"
  if [[ ! -x "$node_payload/bin/node" ]]; then
    echo "Downloaded Node.js runtime has an invalid layout." >&2
    exit 1
  fi
  node_version="$("$node_payload/bin/node" --version | tr -d '\r\n')"
  node_dir="$INSTALL_ROOT/runtime/node-${node_version}-${release_arch}"
  install_lock
  if [[ ! -x "$node_dir/bin/node" ]]; then place_payload_dir "$node_payload" "$node_dir"; fi
  ln -s "$(basename "$node_dir")" "$INSTALL_ROOT/runtime/.node-current-$$"
  mv -Tf "$INSTALL_ROOT/runtime/.node-current-$$" "$INSTALL_ROOT/runtime/node-current"
  install_unlock
  node_command="$INSTALL_ROOT/runtime/node-current/bin/node"
fi

asset="rainver-host-linux-${release_arch}.tar.gz"
download_and_verify "$asset" "Rainver Host ${release_channel} for linux-${release_arch}"

mkdir -p "$temp_dir/unpacked"
tar -xzf "$temp_dir/$asset" -C "$temp_dir/unpacked"
payload="$temp_dir/unpacked/rainver-host"
if [[ ! -f "$payload/app/dist/cli.js" || ! -f "$payload/app/dist/daemon.js" || ! -f "$payload/BUILD_ID" ]]; then
  echo "Downloaded release has an invalid layout." >&2
  exit 1
fi
build_id="$(tr -d '\r\n' < "$payload/BUILD_ID")"
if [[ ! "$build_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Downloaded release has an invalid build id." >&2
  exit 1
fi
if [[ "$build_id" != "$latest_build_id" ]]; then
  echo "Downloaded release build id does not match the published release metadata." >&2
  exit 1
fi
payload_version="$("$node_command" "$payload/app/dist/cli.js" --version)"
if [[ -z "$payload_version" ]]; then
  echo "Downloaded release did not report a version." >&2
  exit 1
fi

# Fail before switching current, pruning rollback builds or restarting services.
ensure_read_only_support "$node_command" "$payload/app/dist/cli.js"

# Stage and verify every required payload before changing the active build.
# Timer updates also check the CLI PATH captured by the daemon's launcher.
service_env="${XDG_CONFIG_HOME:-$HOME/.config}/rainver-host/service.env"
detection_path="$PATH"
if [[ -f "$service_env" ]]; then
  captured_path="$(set +eu; set -a; source "$service_env" >/dev/null 2>&1; printf '%s' "${PATH:-}")"
  detection_path="${captured_path:+$captured_path:}$PATH"
fi
adapter_payload=""
if PATH="$detection_path" command -v codex >/dev/null 2>&1 || PATH="$detection_path" command -v claude >/dev/null 2>&1; then
  prepare_adapter_pack "$build_id"
fi

# Held to exit: switching current, pruning, the adapter pack and launchers.
install_lock
changed=true
previous_build_id=""
if [[ -f "$activation_pending" ]]; then
  previous_build_id="$(cat "$activation_pending")"
else
  if [[ -f "$INSTALL_ROOT/current/BUILD_ID" ]]; then
    previous_build_id="$(tr -d '\r\n' < "$INSTALL_ROOT/current/BUILD_ID")"
  fi
  if [[ "$previous_build_id" == "$build_id" ]] \
    && grep -Fq "/releases/$build_id/app/dist/daemon.js" "$INSTALL_ROOT/rainver-host-daemon" 2>/dev/null; then
    changed=false
  fi
  pending_stage="$(mktemp "$INSTALL_ROOT/.activation-pending.XXXXXX")"
  stage_files+=("$pending_stage")
  printf '%s\n' "$previous_build_id" > "$pending_stage"
  mv -Tf "$pending_stage" "$activation_pending"
fi
channel_stage="$(mktemp "$INSTALL_ROOT/.channel.XXXXXX")"
stage_files+=("$channel_stage")
printf '%s\n' "$release_channel" > "$channel_stage"
mv -Tf "$channel_stage" "$INSTALL_ROOT/channel"
if [[ -f "$INSTALL_ROOT/current/BUILD_ID" ]]; then
  current_build_id="$(tr -d '\r\n' < "$INSTALL_ROOT/current/BUILD_ID")"
else
  current_build_id=""
fi
if [[ "$current_build_id" == "$build_id" ]]; then
  echo "Rainver Host ${release_channel} ($build_id) is already installed."
else
  release_dir="$INSTALL_ROOT/releases/$build_id"
  if [[ ! -f "$release_dir/app/dist/cli.js" || ! -f "$release_dir/app/dist/daemon.js" \
    || "$(tr -d '\r\n' < "$release_dir/BUILD_ID" 2>/dev/null)" != "$build_id" ]]; then
    place_payload_dir "$payload" "$release_dir"
  fi
  ln -s "releases/$build_id" "$INSTALL_ROOT/.current-$$"
  mv -Tf "$INSTALL_ROOT/.current-$$" "$INSTALL_ROOT/current"
  echo "Installed Rainver Host build $build_id."
fi

# Retain the active daemon build and one rollback build rather than
# accumulating every rolling build. Node and adapters are stored separately.
# The previous directory may still serve this daemon until its idle restart.
# A restart request still pending from an earlier update means the running
# daemon may be on a build older than "previous" (it stays up while Runs are
# active), and nothing here can tell which: keep every release until it has
# restarted, and the first install after that prunes them.
restart_pending=false
if [[ -f "$CONFIG_DIR/update-restart-requested" ]] && systemctl --user is-active --quiet rainver-host.service; then
  restart_pending=true
fi
if [[ "$restart_pending" == false ]]; then
  while IFS= read -r -d '' candidate; do
    candidate_id="$(basename "$candidate")"
    if [[ "$candidate_id" != "$build_id" && "$candidate_id" != "$previous_build_id" ]]; then
      rm -rf -- "$candidate"
    fi
  done < <(find "$INSTALL_ROOT/releases" -mindepth 1 -maxdepth 1 -type d -print0)
fi

if [[ -n "$adapter_payload" ]]; then
  install_adapter_pack
fi

cli_stage="$(mktemp "$BIN_DIR/.rainver-host.XXXXXX")"
stage_files+=("$cli_stage")
printf '#!/usr/bin/env bash\nexport RAINVER_HOST_INSTALL_ROOT=%q\nexport RAINVER_HOST_UPDATE_CHANNEL=%q\nexport RAINVER_HOST_ADAPTER_ROOT=%q\nexec %q %q "$@"\n' \
  "$INSTALL_ROOT" \
  "$release_channel" \
  "$INSTALL_ROOT/adapters/releases/$build_id" \
  "$node_command" \
  "$INSTALL_ROOT/releases/$build_id/app/dist/cli.js" > "$cli_stage"
chmod 755 "$cli_stage"
mv -Tf "$cli_stage" "$BIN_DIR/rainver-host"

# An existing service PATH keeps the nvm directory of the Node it was written
# with, so commands of the Agents stay on it after the user moves to another
# version. Put the one in use before it. The old directory stays while it
# exists: CLIs installed with that Node (`npm install -g`) live in it.
put_nvm_node_first_for_service() {
  local node_dir versions line entry updated="" placed=false stage
  node_dir="$(dirname "$node_command")"
  versions="$(dirname "$(dirname "$node_dir")")"
  [[ "$versions" == */versions/node ]] || return 0
  line="$(grep -m1 '^PATH="' "$service_env" || true)"
  [[ -n "$line" ]] || return 0
  line="${line#PATH=\"}"; line="${line%\"}"
  case ":$line:" in *":$node_dir:"*) return 0 ;; esac
  local -a entries=()
  IFS=: read -r -a entries <<< "$line"
  for entry in "${entries[@]}"; do
    if [[ "$entry" == "$versions"/*/bin ]]; then
      if [[ "$placed" == false ]]; then updated+="${updated:+:}$node_dir"; placed=true; fi
      [[ -d "$entry" ]] || continue
    fi
    updated+="${updated:+:}$entry"
  done
  [[ "$placed" == true ]] || return 0
  stage="$(mktemp "$(dirname "$service_env")/.service-env.XXXXXX")"
  stage_files+=("$stage")
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == 'PATH="'* ]]; then printf 'PATH="%s"\n' "$updated"; else printf '%s\n' "$line"; fi
  done < "$service_env" > "$stage"
  chmod 600 "$stage"
  mv -Tf "$stage" "$service_env"
  echo "Rainver Host commands now find Node.js in $node_dir first."
}

mkdir -p "$(dirname "$service_env")"
if [[ ! -f "$service_env" ]]; then
  # The service needs the interactive user's CLI PATH, but the install may be
  # the first thing that creates BIN_DIR (normally ~/.local/bin). Shell startup
  # files often add that directory only when it already exists, so make the
  # directory we just installed into discoverable even when the caller's PATH
  # did not contain it yet.
  service_path="$PATH"
  case ":$service_path:" in
    *":$BIN_DIR:"*) ;;
    *) service_path="$BIN_DIR${service_path:+:$service_path}" ;;
  esac
  escaped_path="${service_path//\\/\\\\}"; escaped_path="${escaped_path//\"/\\\"}"
  escaped_config="${CONFIG_DIR//\\/\\\\}"; escaped_config="${escaped_config//\"/\\\"}"
  printf 'PATH="%s"\nRAINVER_HOST_CONFIG_DIR="%s"\n' "$escaped_path" "$escaped_config" > "$service_env"
  chmod 600 "$service_env"
else
  put_nvm_node_first_for_service
fi

daemon_launcher="$INSTALL_ROOT/rainver-host-daemon"
daemon_stage="$(mktemp "$INSTALL_ROOT/.rainver-host-daemon.XXXXXX")"
stage_files+=("$daemon_stage")
printf '#!/usr/bin/env bash\nset -a\nsource %q\nset +a\nrainver_host_bin_dir=%q\ncase ":${PATH:-}:" in\n  *":$rainver_host_bin_dir:"*) ;;\n  *) export PATH="$rainver_host_bin_dir${PATH:+:$PATH}" ;;\nesac\nunset rainver_host_bin_dir\nexport RAINVER_HOST_INSTALL_ROOT=%q\nexport RAINVER_HOST_UPDATE_CHANNEL=%q\nexport RAINVER_HOST_ADAPTER_ROOT=%q\nexec %q %q\n' \
  "$service_env" \
  "$BIN_DIR" \
  "$INSTALL_ROOT" \
  "$release_channel" \
  "$INSTALL_ROOT/adapters/releases/$build_id" \
  "$node_command" \
  "$INSTALL_ROOT/releases/$build_id/app/dist/daemon.js" > "$daemon_stage"
chmod 755 "$daemon_stage"
mv -Tf "$daemon_stage" "$daemon_launcher"

installed_script="$INSTALL_ROOT/install-host.sh"
install -m 755 "$temp_dir/install-host.sh" "$installed_script"

unit_exec="${daemon_launcher//\\/\\\\}"; unit_exec="${unit_exec//\"/\\\"}"
# Agents and what they run share this service. The limit keeps them from taking the
# whole machine down; `rainver-host memory-limit` overrides it in a drop-in.
cat > "$SYSTEMD_DIR/rainver-host.service" <<EOF
[Unit]
Description=Rainver execution host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="$unit_exec"
Restart=on-failure
RestartSec=5
KillMode=control-group
MemoryMax=70%
MemorySwapMax=4G
OOMPolicy=continue

[Install]
WantedBy=default.target
EOF

configure_auto_update "$installed_script"

if systemctl --user is-active --quiet rainver-host.service; then
  if [[ "$changed" == true ]]; then
    touch "$CONFIG_DIR/update-restart-requested"
    echo "The service will restart into the new build as soon as its active Runs finish."
  fi
elif [[ -f "$CONFIG_DIR/config.json" ]]; then
  rm -f "$CONFIG_DIR/update-restart-requested"
  systemctl --user enable --now rainver-host.service
fi
rm -f "$activation_pending"

echo "Rainver Host: $payload_version"
echo "Update channel: $release_channel"
if [[ ! -f "$CONFIG_DIR/config.json" ]]; then
  echo "Next: rainver-host register --server <Rainver URL> --code <pairing-code>"
else
  echo "Service status: systemctl --user status rainver-host"
  echo "Service logs:   journalctl --user -u rainver-host -f"
fi
if [[ "$auto_update" == "enable" ]]; then
  echo "Automatic latest updates: enabled"
elif [[ "$auto_update" == "disable" ]]; then
  echo "Automatic latest updates: disabled"
fi
