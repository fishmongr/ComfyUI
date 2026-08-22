#!/bin/bash
# ==============================================================================
# Sogni Worker for macOS — shared install/bind library
# ==============================================================================
# Sourced (as root) by the pkg postinstall script and by `sogni-worker repair`.
# Everything here is idempotent: re-running on an already-bound install is a
# no-op apart from refreshing ownership and the LaunchAgent registration.
#
# Layout it manages:
#   /Library/Application Support/Sogni/Worker/            SOGNI_ROOT (root:wheel)
#     releases/<version>/                                  one immutable release
#       VERSION release.env bin/ lib/ etc/ node/ python/ venv/ comfy/
#       comfy/{models,input,output,temp,user,.tmp-downloads,worker/temp}
#         -> root-owned symlinks into the bound user's state dir
#     current -> releases/<version>
#   ~<user>/Library/Application Support/Sogni/Worker/      WORKER_HOME (user)
#     models/ data/ logs/
#   ~<user>/Library/LaunchAgents/com.sogni.worker.plist
#   /usr/local/bin/sogni-worker -> SOGNI_ROOT/current/bin/sogni-worker
#
# Targets bash 3.2 (/bin/bash on macOS): no associative arrays, no mapfile.
# ==============================================================================

SOGNI_ROOT="${SOGNI_ROOT:-/Library/Application Support/Sogni/Worker}"
SOGNI_AGENT_LABEL="com.sogni.worker"
SOGNI_INSTALL_LOG="${SOGNI_INSTALL_LOG:-/var/log/sogni-worker-install.log}"

sogni_log() {
  local line
  line="[sogni-worker-install][$(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"
  echo "${line}"
  if [ -n "${SOGNI_INSTALL_LOG}" ]; then
    echo "${line}" >> "${SOGNI_INSTALL_LOG}" 2>/dev/null || true
  fi
}

sogni_warn() { sogni_log "WARN: $*"; }
sogni_fail() { sogni_log "ERROR: $*"; return 1; }

sogni_require_root() {
  if [ "$(id -u)" != "0" ]; then
    sogni_fail "this step must run as root"
    return 1
  fi
}

# ------------------------------------------------------------------------------
# Console user resolution. Installer.app and `sudo installer` both run scripts
# as root; the human whose GUI session should own the LaunchAgent is whoever is
# on /dev/console. SUDO_USER / USER are fallbacks for headless installs.
# ------------------------------------------------------------------------------
sogni_console_user() {
  local user
  user="$(stat -f %Su /dev/console 2>/dev/null || true)"
  case "${user}" in
    ""|root|_mbsetupuser|loginwindow) user="" ;;
  esac
  if [ -z "${user}" ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    user="${SUDO_USER}"
  fi
  if [ -z "${user}" ] && [ -n "${USER:-}" ] && [ "${USER}" != "root" ]; then
    user="${USER}"
  fi
  if [ -z "${user}" ]; then
    return 1
  fi
  id -u "${user}" >/dev/null 2>&1 || return 1
  echo "${user}"
}

sogni_user_home() {
  local user="$1" home
  home="$(dscl . -read "/Users/${user}" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
  if [ -z "${home}" ]; then
    home="$(eval echo "~${user}")"
  fi
  [ -d "${home}" ] || return 1
  echo "${home}"
}

# ------------------------------------------------------------------------------
# Release bootstrap: managed CPython, venv, hash-enforced wheel sync. Runs as
# root into the release directory so the resulting tree is root-owned. Network
# is required (PyPI + python-build-standalone via uv's verified manifest).
# ------------------------------------------------------------------------------
sogni_release_bootstrap() {
  local release="$1"
  local uv="${release}/bin/uv"
  local lock="${release}/etc/requirements-macos.lock"
  local python_version

  [ -x "${uv}" ] || { sogni_fail "uv missing at ${uv}"; return 1; }
  [ -f "${lock}" ] || { sogni_fail "lock file missing at ${lock}"; return 1; }
  # shellcheck disable=SC1090
  . "${release}/release.env"
  python_version="${PYTHON_VERSION:?PYTHON_VERSION missing from release.env}"

  export UV_NO_CONFIG=1
  export UV_NO_PROGRESS=1
  export UV_CACHE_DIR="${release}/.uv-cache"
  export UV_PYTHON_INSTALL_DIR="${release}/python"
  export UV_PYTHON_PREFERENCE=only-managed
  export UV_PYTHON_DOWNLOADS=automatic
  export UV_LINK_MODE=copy
  export UV_TOOL_DIR="${release}/.uv-tools"
  export UV_PYTHON_BIN_DIR="${release}/.uv-bin"
  export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"

  if [ -x "${release}/venv/bin/python" ] && [ -f "${release}/.bootstrap-complete" ]; then
    sogni_log "Release ${release} already bootstrapped"
    return 0
  fi

  sogni_log "Installing managed CPython ${python_version} into ${release}/python"
  "${uv}" python install "${python_version}" || { sogni_fail "uv python install ${python_version} failed"; return 1; }

  sogni_log "Creating venv ${release}/venv"
  rm -rf "${release}/venv"
  "${uv}" venv --python "${python_version}" --no-python-downloads "${release}/venv" \
    || { sogni_fail "uv venv failed"; return 1; }

  sogni_log "Syncing hash-pinned wheels from $(basename "${lock}")"
  "${uv}" pip sync --python "${release}/venv/bin/python" --require-hashes --compile-bytecode "${lock}" \
    || { sogni_fail "uv pip sync failed (hash mismatch or download error)"; return 1; }

  sogni_log "Compiling ComfyUI bytecode"
  "${release}/venv/bin/python" -m compileall -q -j 0 "${release}/comfy" >/dev/null 2>&1 || sogni_warn "compileall reported errors (non-fatal)"

  local torch_info
  if torch_info="$("${release}/venv/bin/python" -c 'import torch; print("torch", torch.__version__, "mps", torch.backends.mps.is_available())' 2>&1)"; then
    sogni_log "${torch_info}"
  else
    sogni_fail "venv cannot import torch: ${torch_info}"
    return 1
  fi

  rm -rf "${release}/.uv-cache" "${release}/.uv-tools" "${release}/.uv-bin"
  date -u '+%Y-%m-%dT%H:%M:%SZ' > "${release}/.bootstrap-complete"
  sogni_log "Bootstrap complete"
}

# Root-owned, world-readable, nobody else writable. Symlinks are left alone.
sogni_release_lockdown() {
  local release="$1"
  chown -Rh root:wheel "${release}"
  chmod -R u+rwX,go+rX,go-w "${release}"
  find "${release}" -type f \( -perm -u+s -o -perm -g+s \) -exec chmod u-s,g-s {} + 2>/dev/null || true
  chmod 755 "${release}/bin/"* 2>/dev/null || true
  chmod 755 "${release}/venv/bin/"* 2>/dev/null || true
  sogni_log "Locked down ${release} (root:wheel, go-w)"
}

sogni_swap_current() {
  local release="$1" tmp
  tmp="${SOGNI_ROOT}/.current.$$"
  ln -sfn "${release}" "${tmp}"
  mv -f "${tmp}" "${SOGNI_ROOT}/current"
  chown -h root:wheel "${SOGNI_ROOT}/current"
  sogni_log "current -> ${release}"
}

sogni_install_cli_symlink() {
  mkdir -p /usr/local/bin
  ln -sfn "${SOGNI_ROOT}/current/bin/sogni-worker" /usr/local/bin/sogni-worker
  sogni_log "/usr/local/bin/sogni-worker -> current/bin/sogni-worker"
}

# Keep the current release plus one previous for forward-fix rollbacks.
sogni_prune_releases() {
  local keep="${1:-2}" current dir count=0
  current="$(readlink "${SOGNI_ROOT}/current" 2>/dev/null || true)"
  for dir in $(ls -1t "${SOGNI_ROOT}/releases" 2>/dev/null); do
    count=$((count + 1))
    if [ "${count}" -le "${keep}" ]; then
      continue
    fi
    if [ "${SOGNI_ROOT}/releases/${dir}" = "${current}" ]; then
      continue
    fi
    sogni_log "Pruning old release ${dir}"
    rm -rf "${SOGNI_ROOT}/releases/${dir}"
  done
}

# ------------------------------------------------------------------------------
# Per-user binding: state directories, root-owned symlinks from the release into
# them, Time Machine exclusion, default config, LaunchAgent plist.
# ------------------------------------------------------------------------------
sogni_bind_user() {
  local release="$1" user="$2"
  local home worker_home uid gid comfy link
  home="$(sogni_user_home "${user}")" || { sogni_fail "cannot resolve home for ${user}"; return 1; }
  uid="$(id -u "${user}")"
  gid="$(id -g "${user}")"
  worker_home="${home}/Library/Application Support/Sogni/Worker"
  comfy="${release}/comfy"

  sogni_log "Binding release to user ${user} (uid ${uid}) at ${worker_home}"
  mkdir -p "${worker_home}/models" "${worker_home}/data" "${worker_home}/logs" \
    "${worker_home}/data/input" "${worker_home}/data/output" "${worker_home}/data/temp" \
    "${worker_home}/data/user" "${worker_home}/data/.tmp-downloads" "${worker_home}/data/worker-temp"

  # Seed the model folder skeleton (placeholder files + SD config yamls) once.
  if [ -d "${comfy}/models-skel" ]; then
    cp -Rn "${comfy}/models-skel/." "${worker_home}/models/" 2>/dev/null || true
  fi

  chown -R "${uid}:${gid}" "${worker_home}"
  chmod 700 "${worker_home}/data"

  if [ ! -f "${worker_home}/data/config.json" ]; then
    printf '{\n  "env": "production",\n  "network": "relaxed"\n}\n' > "${worker_home}/data/config.json"
    chown "${uid}:${gid}" "${worker_home}/data/config.json"
  fi

  # Root-owned symlinks: the worker and ComfyUI resolve models/input/output
  # relative to COMFY_ROOT, which stays inside the immutable release.
  for link in models:models input:data/input output:data/output temp:data/temp user:data/user .tmp-downloads:data/.tmp-downloads; do
    local name="${link%%:*}" target="${link#*:}"
    rm -rf "${comfy:?}/${name}"
    ln -s "${worker_home}/${target}" "${comfy}/${name}"
    chown -h root:wheel "${comfy}/${name}"
  done
  rm -rf "${comfy}/worker/temp"
  ln -s "${worker_home}/data/worker-temp" "${comfy}/worker/temp"
  chown -h root:wheel "${comfy}/worker/temp"

  if tmutil isexcluded "${worker_home}/models" 2>/dev/null | grep -q '\[Excluded\]'; then
    sogni_log "Time Machine already excludes ${worker_home}/models"
  elif tmutil addexclusion "${worker_home}/models" >/dev/null 2>&1; then
    sogni_log "Excluded ${worker_home}/models from Time Machine"
  else
    sogni_warn "tmutil addexclusion failed for ${worker_home}/models (continuing)"
  fi

  sogni_install_agent_plist "${release}" "${user}" "${home}" "${worker_home}"
}

sogni_install_agent_plist() {
  local release="$1" user="$2" home="$3" worker_home="$4"
  local template="${release}/etc/${SOGNI_AGENT_LABEL}.plist"
  local agents_dir="${home}/Library/LaunchAgents"
  local plist="${agents_dir}/${SOGNI_AGENT_LABEL}.plist"
  local uid gid tmp
  uid="$(id -u "${user}")"
  gid="$(id -g "${user}")"

  [ -f "${template}" ] || { sogni_fail "plist template missing at ${template}"; return 1; }
  mkdir -p "${agents_dir}"
  chown "${uid}:${gid}" "${agents_dir}"
  tmp="${plist}.tmp.$$"
  # Paths contain spaces but no '|' or '&', so sed with a '|' delimiter is safe;
  # '&' would be interpreted by sed so it is escaped defensively.
  sed -e "s|__SOGNI_ROOT__|$(printf '%s' "${SOGNI_ROOT}" | sed 's/[&]/\\&/g')|g" \
      -e "s|__WORKER_HOME__|$(printf '%s' "${worker_home}" | sed 's/[&]/\\&/g')|g" \
      "${template}" > "${tmp}"
  plutil -lint "${tmp}" >/dev/null || { rm -f "${tmp}"; sogni_fail "rendered plist is invalid"; return 1; }
  mv -f "${tmp}" "${plist}"
  chown "${uid}:${gid}" "${plist}"
  chmod 644 "${plist}"
  sogni_log "Installed LaunchAgent ${plist}"
}

# ------------------------------------------------------------------------------
# launchd (per-user GUI domain). bootout waits for the job to exit; bootstrap
# loads and, with RunAtLoad, starts it.
# ------------------------------------------------------------------------------
sogni_agent_bootout() {
  local uid="$1"
  if launchctl print "gui/${uid}/${SOGNI_AGENT_LABEL}" >/dev/null 2>&1; then
    sogni_log "Stopping agent gui/${uid}/${SOGNI_AGENT_LABEL}"
    launchctl bootout "gui/${uid}/${SOGNI_AGENT_LABEL}" 2>/dev/null || true
    local i
    for i in $(seq 1 60); do
      launchctl print "gui/${uid}/${SOGNI_AGENT_LABEL}" >/dev/null 2>&1 || break
      sleep 1
    done
  fi
}

sogni_agent_bootstrap() {
  local uid="$1" plist="$2"
  launchctl enable "gui/${uid}/${SOGNI_AGENT_LABEL}" 2>/dev/null || true
  if launchctl bootstrap "gui/${uid}" "${plist}" 2>/dev/null; then
    sogni_log "Started agent gui/${uid}/${SOGNI_AGENT_LABEL}"
    return 0
  fi
  if launchctl print "gui/${uid}/${SOGNI_AGENT_LABEL}" >/dev/null 2>&1; then
    launchctl kickstart -k "gui/${uid}/${SOGNI_AGENT_LABEL}" 2>/dev/null || true
    sogni_log "Agent already loaded; kickstarted"
    return 0
  fi
  sogni_warn "launchctl bootstrap gui/${uid} failed (no GUI session?). It will start at next login, or run: sogni-worker start"
  return 0
}
