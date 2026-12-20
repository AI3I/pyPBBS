#!/usr/bin/env bash
# deploy/lib.sh — shared functions for pyPBBS deploy scripts
# Source this file; do not execute directly.

PYPBBS_USER="${PYPBBS_USER:-pypbbs}"
PYPBBS_GROUP="${PYPBBS_GROUP:-$PYPBBS_USER}"
PYPBBS_HOME="${PYPBBS_HOME:-/home/$PYPBBS_USER}"
PYPBBS_APP_DIR="${PYPBBS_APP_DIR:-$PYPBBS_HOME/pyPBBS}"
PYPBBS_SERVICE_NAME="${PYPBBS_SERVICE_NAME:-pypbbs.service}"
PYPBBS_WEB_SERVICE_NAME="${PYPBBS_WEB_SERVICE_NAME:-pypbbsweb.service}"
PYPBBS_FORWARD_SERVICE_NAME="${PYPBBS_FORWARD_SERVICE_NAME:-pypbbs-forward.service}"
PYPBBS_FORWARD_TIMER_NAME="${PYPBBS_FORWARD_TIMER_NAME:-pypbbs-forward.timer}"
PYPBBS_RETENTION_SERVICE_NAME="${PYPBBS_RETENTION_SERVICE_NAME:-pypbbs-retention.service}"
PYPBBS_RETENTION_TIMER_NAME="${PYPBBS_RETENTION_TIMER_NAME:-pypbbs-retention.timer}"
PYPBBS_SYSTEMD_DIR="${PYPBBS_SYSTEMD_DIR:-/etc/systemd/system}"
PYPBBS_CONFIG_SRC="${PYPBBS_CONFIG_SRC:-config/pypbbs.toml}"
PYPBBS_CONFIG_DEST="${PYPBBS_CONFIG_DEST:-$PYPBBS_APP_DIR/config/pypbbs.toml}"
PYPBBS_PKG_AUTO_INSTALL="${PYPBBS_PKG_AUTO_INSTALL:-1}"
PYPBBS_PYTHON_LINK="${PYPBBS_PYTHON_LINK:-/usr/local/bin/pypbbs-python}"
PYPBBS_FAIL2BAN_DIR="${PYPBBS_FAIL2BAN_DIR:-/etc/fail2ban}"
PYPBBS_LOGROTATE_DIR="${PYPBBS_LOGROTATE_DIR:-/etc/logrotate.d}"
PYPBBS_UDEV_RULES_DIR="${PYPBBS_UDEV_RULES_DIR:-/etc/udev/rules.d}"
PYPBBS_FAIL2BAN_BADIP_LIST="${PYPBBS_FAIL2BAN_BADIP_LIST:-$PYPBBS_APP_DIR/config/fail2ban-badip.local}"
PYPBBS_FAIL2BAN_BADIP_STATE="${PYPBBS_FAIL2BAN_BADIP_STATE:-$PYPBBS_APP_DIR/data/fail2ban-badip-applied.txt}"
PYPBBS_SYSOP_BOOTSTRAP_NOTE="${PYPBBS_SYSOP_BOOTSTRAP_NOTE:-/root/pypbbs-initial-sysop.txt}"
PYPBBS_TMP_SWAPFILE="${PYPBBS_TMP_SWAPFILE:-/swapfile-pypbbs}"
PYPBBS_TMP_SWAP_MB="${PYPBBS_TMP_SWAP_MB:-1024}"
PYPBBS_CONFIG_BACKUP_DIR="${PYPBBS_CONFIG_BACKUP_DIR:-$PYPBBS_APP_DIR/config/backups}"

repo_root() {
  local src
  src="${BASH_SOURCE[0]}"
  while [ -h "$src" ]; do
    src="$(readlink "$src")"
  done
  cd "$(dirname "$src")/.." && pwd
}

log() {
  printf '[pypbbs] %s\n' "$*"
}

die() {
  printf '[pypbbs] ERROR: %s\n' "$*" >&2
  exit 1
}

os_release_value() {
  local key="$1"
  [ -r /etc/os-release ] || return 1
  awk -F= -v key="$key" '$1 == key {gsub(/^"/, "", $2); gsub(/"$/, "", $2); print $2}' /etc/os-release
}

os_id()   { os_release_value ID; }
os_like() { os_release_value ID_LIKE; }

pkg_manager() {
  if command -v apt-get >/dev/null 2>&1; then printf 'apt'; return; fi
  if command -v dnf     >/dev/null 2>&1; then printf 'dnf'; return; fi
  if command -v yum     >/dev/null 2>&1; then printf 'yum'; return; fi
  return 1
}

mem_total_mb() {
  awk '/MemTotal:/ {printf "%d\n", $2 / 1024}' /proc/meminfo 2>/dev/null || printf '0\n'
}

swap_total_mb() {
  awk '/SwapTotal:/ {printf "%d\n", $2 / 1024}' /proc/meminfo 2>/dev/null || printf '0\n'
}

maybe_enable_temp_swap() {
  local mem_mb swap_mb
  mem_mb="$(mem_total_mb)"
  swap_mb="$(swap_total_mb)"
  [ "${mem_mb:-0}" -ge 1400 ] || [ "${swap_mb:-0}" -gt 0 ] && return 0
  [ -e "$PYPBBS_TMP_SWAPFILE" ] && return 0
  command -v swapon >/dev/null 2>&1 && command -v mkswap >/dev/null 2>&1 || return 0
  log "enabling temporary swap (${PYPBBS_TMP_SWAP_MB}MB) for package installation"
  if command -v fallocate >/dev/null 2>&1; then
    fallocate -l "${PYPBBS_TMP_SWAP_MB}M" "$PYPBBS_TMP_SWAPFILE"
  else
    dd if=/dev/zero of="$PYPBBS_TMP_SWAPFILE" bs=1M count="$PYPBBS_TMP_SWAP_MB" status=none
  fi
  chmod 600 "$PYPBBS_TMP_SWAPFILE"
  mkswap "$PYPBBS_TMP_SWAPFILE" >/dev/null
  swapon "$PYPBBS_TMP_SWAPFILE"
}

disable_temp_swap() {
  if [ -e "$PYPBBS_TMP_SWAPFILE" ]; then
    swapoff "$PYPBBS_TMP_SWAPFILE" >/dev/null 2>&1 || true
    rm -f "$PYPBBS_TMP_SWAPFILE"
  fi
}



python_version_ok() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  "$bin" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1
}

selected_python_bin() {
  for bin in \
    /usr/bin/python3.13 /usr/bin/python3.12 /usr/bin/python3.11 /usr/bin/python3.10 \
    /usr/local/bin/python3.13 /usr/local/bin/python3.12 \
    /usr/local/bin/python3.11 /usr/local/bin/python3.10 \
    /usr/bin/python3
  do
    python_version_ok "$bin" && printf '%s' "$bin" && return 0
  done
  return 1
}

ensure_supported_python() {
  local mgr current
  if current="$(selected_python_bin)"; then
    ln -sf "$current" "$PYPBBS_PYTHON_LINK"
    return 0
  fi
  mgr="$(pkg_manager)" || die "no supported package manager found"
  case "$mgr" in
    apt) die "Python 3.10+ is required; install a newer Python runtime" ;;
    dnf|yum) install_packages python3.12 || install_packages python3.11 || install_packages python3.10 ;;
  esac
  current="$(selected_python_bin)" || die "unable to locate Python 3.10+ after package install"
  ln -sf "$current" "$PYPBBS_PYTHON_LINK"
}

require_root() {
  [ "$(id -u)" -eq 0 ] || die "run as root"
}

ensure_group() {
  getent group "$PYPBBS_GROUP" >/dev/null || groupadd --system "$PYPBBS_GROUP"
}

ensure_user() {
  if ! id -u "$PYPBBS_USER" >/dev/null 2>&1; then
    useradd \
      --system \
      --create-home \
      --home-dir "$PYPBBS_HOME" \
      --gid "$PYPBBS_GROUP" \
      --shell /bin/bash \
      "$PYPBBS_USER"
  fi
}

ensure_dialout_membership() {
  # Grant serial TNC access — group name varies by distro
  local mgr serial_group
  mgr="$(pkg_manager)" || return 0
  case "$mgr" in
    apt)     serial_group="dialout" ;;
    dnf|yum) serial_group="dialout" ;;
    *)       serial_group="dialout" ;;
  esac
  if getent group "$serial_group" >/dev/null 2>&1; then
    usermod -aG "$serial_group" "$PYPBBS_USER" || true
    log "added $PYPBBS_USER to group $serial_group for serial TNC access"
  fi
  # Also add to 'lock' group (Fedora/RHEL) if present
  if getent group lock >/dev/null 2>&1; then
    usermod -aG lock "$PYPBBS_USER" || true
  fi
}

ensure_audio_membership() {
  if getent group audio >/dev/null 2>&1; then
    usermod -aG audio "$PYPBBS_USER" || true
    log "added $PYPBBS_USER to group audio for USB soundcard and hidraw access"
  fi
}


ensure_rf_runtime_packages() {
  local mgr
  mgr="$(pkg_manager)" || return 0
  case "$mgr" in
    apt)
      install_optional_packages \
        libportaudio2 \
        python3-pyaudio \
        python3-serial \
        python3-libgpiod \
        alsa-utils
      ;;
    dnf|yum)
      install_optional_packages \
        portaudio \
        python3-pyaudio \
        python3-pyserial \
        python3-libgpiod \
        alsa-utils
      ;;
  esac
}

ensure_layout() {
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP"       "$PYPBBS_APP_DIR"
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP"       "$PYPBBS_APP_DIR/data"
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP"       "$PYPBBS_APP_DIR/data/files"
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP"       "$PYPBBS_APP_DIR/logs"
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP"       "$PYPBBS_APP_DIR/config"
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" -m 0750 /var/log/pypbbs
  touch /var/log/pypbbs/authfail.log
  chown "$PYPBBS_USER:$PYPBBS_GROUP" /var/log/pypbbs/authfail.log
  chmod 0640 /var/log/pypbbs/authfail.log
}

ensure_runtime_ownership() {
  [ -d "$PYPBBS_APP_DIR" ] && chown -R "$PYPBBS_USER:$PYPBBS_GROUP" "$PYPBBS_APP_DIR"
}

ensure_selinux_contexts() {
  if command -v restorecon >/dev/null 2>&1; then
    restorecon -RF "$PYPBBS_HOME" >/dev/null 2>&1 || true
    # Serial devices — restore context so the service user can open them
    for dev in /dev/ttyS* /dev/ttyUSB* /dev/ttyACM*; do
      [ -e "$dev" ] && restorecon "$dev" >/dev/null 2>&1 || true
    done
    log "SELinux contexts restored"
  fi
}

sync_tree() {
  local root
  root="$(repo_root)"
  # Sync everything except node-specific config, data, and logs.
  # strings.toml is part of the software and IS updated on every upgrade.
  # pypbbs.toml (node config) is protected by install_config_if_missing.
  rsync -a \
    --delete \
    --exclude '.git/' \
    --exclude '.pytest_cache/' \
    --exclude '__pycache__/' \
    --exclude '*.pyc' \
    --exclude 'config/pypbbs.toml' \
    --exclude 'config/pypbbs.local.toml' \
    --exclude 'data/' \
    --exclude 'logs/' \
    "$root"/ "$PYPBBS_APP_DIR"/
  chown -R "$PYPBBS_USER:$PYPBBS_GROUP" "$PYPBBS_APP_DIR"
}

install_config_if_missing() {
  local root
  root="$(repo_root)"
  if [ ! -f "$PYPBBS_CONFIG_DEST" ]; then
    install -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" -m 0640 \
      "$root/$PYPBBS_CONFIG_SRC" "$PYPBBS_CONFIG_DEST"
  fi
}

backup_config_if_present() {
  local stamp dest_dir config_dir file base
  config_dir="$(dirname "$PYPBBS_CONFIG_DEST")"
  [ -d "$config_dir" ] || return 0
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dest_dir="$PYPBBS_CONFIG_BACKUP_DIR/$stamp"
  for file in "$PYPBBS_CONFIG_DEST" "$config_dir/pypbbs.local.toml"; do
    [ -f "$file" ] || continue
    install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" -m 0750 "$dest_dir"
    base="$(basename "$file")"
    install -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" -m 0640 "$file" "$dest_dir/$base"
  done
  if [ -d "$dest_dir" ]; then
    log "config backup created at $dest_dir"
  fi
}

install_optional_config_if_missing() {
  local relative_src="$1" dest_name="$2" root dest
  root="$(repo_root)"
  dest="$(dirname "$PYPBBS_CONFIG_DEST")/$dest_name"
  if [ ! -f "$dest" ] && [ -f "$root/$relative_src" ]; then
    install -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" -m 0640 \
      "$root/$relative_src" "$dest"
  fi
}

install_or_refresh_service() {
  local root
  root="$(repo_root)"
  for unit in \
    pypbbs.service \
    pypbbsweb.service \
    pypbbs-forward.service \
    pypbbs-forward.timer \
    pypbbs-retention.service \
    pypbbs-retention.timer
  do
    install -o root -g root -m 0644 \
      "$root/deploy/systemd/$unit" \
      "$PYPBBS_SYSTEMD_DIR/$unit"
  done
  # Remove legacy hyphenated split web unit if present.
  systemctl disable --now pypbbs-web.service >/dev/null 2>&1 || true
  rm -f "$PYPBBS_SYSTEMD_DIR/pypbbs-web.service"
  systemctl daemon-reload
  systemctl reset-failed pypbbs-web.service >/dev/null 2>&1 || true
}

install_sysop_control_sudoers() {
  local systemctl_bin sudoers_file tmp
  systemctl_bin="$(command -v systemctl)" || die "systemctl is required for SYSOP service control"
  sudoers_file="/etc/sudoers.d/pypbbs-sysop"
  tmp="$(mktemp)"
  {
    printf '%s ALL=(root) NOPASSWD: %s enable --now pypbbsweb.service\n' "$PYPBBS_USER" "$systemctl_bin"
    printf '%s ALL=(root) NOPASSWD: %s disable --now pypbbsweb.service\n' "$PYPBBS_USER" "$systemctl_bin"
    printf '%s ALL=(root) NOPASSWD: %s restart pypbbsweb.service\n' "$PYPBBS_USER" "$systemctl_bin"
    printf '%s ALL=(root) NOPASSWD: %s restart pypbbs.service\n' "$PYPBBS_USER" "$systemctl_bin"
  } > "$tmp"
  visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; die "invalid SYSOP sudoers policy"; }
  install -o root -g root -m 0440 "$tmp" "$sudoers_file"
  rm -f "$tmp"
}

service_is_active()     { systemctl is-active --quiet "$PYPBBS_SERVICE_NAME"; }
web_service_is_active() { systemctl is-active --quiet "$PYPBBS_WEB_SERVICE_NAME"; }

wait_for_systemd_active() {
  local unit="$1" timeout="${2:-30}" start now state
  start="$(date +%s)"
  while true; do
    state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    case "$state" in
      active) return 0 ;;
      failed|inactive|deactivating) return 1 ;;
    esac
    now="$(date +%s)"
    [ $((now - start)) -ge "$timeout" ] && return 1
    sleep 1
  done
}

restart_service_hard() {
  service_is_active && { systemctl kill -s SIGKILL "$PYPBBS_SERVICE_NAME" || true; sleep 1; }
  systemctl start "$PYPBBS_SERVICE_NAME"
}

restart_web_service_hard() {
  web_service_is_active && { systemctl kill -s SIGKILL "$PYPBBS_WEB_SERVICE_NAME" || true; sleep 1; }
  systemctl start "$PYPBBS_WEB_SERVICE_NAME"
}

enable_service() {
  systemctl enable "$PYPBBS_SERVICE_NAME" >/dev/null
  [ "${PYPBBS_ENABLE_WEB:-1}" = "0" ] || systemctl enable "$PYPBBS_WEB_SERVICE_NAME" >/dev/null
  # Core service owns the minute-level scheduler and its AX.25 router.
  # The legacy one-shot timer would start concurrent TCP-only sessions.
  systemctl disable --now "$PYPBBS_FORWARD_TIMER_NAME" >/dev/null 2>&1 || true
  systemctl enable --now "$PYPBBS_RETENTION_TIMER_NAME" >/dev/null
}

disable_service() {
  systemctl disable "$PYPBBS_SERVICE_NAME"     >/dev/null 2>&1 || true
  systemctl disable "$PYPBBS_WEB_SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl disable --now "$PYPBBS_FORWARD_TIMER_NAME"   >/dev/null 2>&1 || true
  systemctl disable --now "$PYPBBS_RETENTION_TIMER_NAME" >/dev/null 2>&1 || true
}

stop_service() {
  systemctl stop "$PYPBBS_SERVICE_NAME"        >/dev/null 2>&1 || true
  systemctl stop "$PYPBBS_WEB_SERVICE_NAME"    >/dev/null 2>&1 || true
  systemctl stop "$PYPBBS_FORWARD_TIMER_NAME"  >/dev/null 2>&1 || true
  systemctl stop "$PYPBBS_RETENTION_TIMER_NAME" >/dev/null 2>&1 || true
}

ensure_fail2ban_packages() {
  local mgr
  mgr="$(pkg_manager)" || die "no supported package manager found"
  case "$mgr" in
    apt) install_packages fail2ban ;;
    dnf|yum)
      [ "$(os_id)" != "fedora" ] && { install_packages epel-release || true; }
      install_packages fail2ban
      ;;
  esac
}

install_or_refresh_fail2ban() {
  local root
  root="$(repo_root)"
  install -d -m 0755 "$PYPBBS_FAIL2BAN_DIR/filter.d" "$PYPBBS_FAIL2BAN_DIR/jail.d"
  for f in \
    filter.d/pypbbs-auth-core.conf \
    filter.d/pypbbs-auth-web.conf \
    jail.d/pypbbs-core.local \
    jail.d/pypbbsweb.local
  do
    install -o root -g root -m 0644 \
      "$root/deploy/fail2ban/$f" \
      "$PYPBBS_FAIL2BAN_DIR/$f"
  done
  rm -f "$PYPBBS_FAIL2BAN_DIR/jail.d/pypbbs-web.local"
  cat >"$PYPBBS_FAIL2BAN_DIR/jail.d/pypbbs-disable-defaults.local" <<'EOF'
[sshd]
enabled = false
EOF
}

install_or_refresh_logrotate() {
  local root
  root="$(repo_root)"
  install -d -m 0755 "$PYPBBS_LOGROTATE_DIR"
  install -o root -g root -m 0644 \
    "$root/deploy/logrotate/pypbbs" \
    "$PYPBBS_LOGROTATE_DIR/pypbbs"
}

install_or_refresh_udev_rules() {
  local root
  root="$(repo_root)"
  install -d -m 0755 "$PYPBBS_UDEV_RULES_DIR"
  install -o root -g root -m 0644 \
    "$root/deploy/udev/99-pypbbs-cmedia.rules" \
    "$PYPBBS_UDEV_RULES_DIR/99-pypbbs-cmedia.rules"
  if command -v udevadm >/dev/null 2>&1; then
    udevadm control --reload-rules >/dev/null 2>&1 || true
    udevadm trigger --subsystem-match=hidraw >/dev/null 2>&1 || true
  fi
}

enable_fail2ban_service() {
  systemctl list-unit-files fail2ban.service >/dev/null 2>&1 || return 0
  systemctl enable fail2ban >/dev/null 2>&1 || true
  systemctl restart fail2ban
}

apply_imported_fail2ban_badips() {
  local client="/usr/bin/fail2ban-client"
  [ -x "$client" ] || return 0
  systemctl list-unit-files fail2ban.service >/dev/null 2>&1 || return 0
  install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" "$PYPBBS_APP_DIR/data"
  local tmp prev
  tmp="$(mktemp)"
  if [ -f "$PYPBBS_FAIL2BAN_BADIP_LIST" ]; then
    grep -v '^[[:space:]]*#' "$PYPBBS_FAIL2BAN_BADIP_LIST" | sed '/^[[:space:]]*$/d' | sort -u >"$tmp" || true
  else
    : >"$tmp"
  fi
  if [ -f "$PYPBBS_FAIL2BAN_BADIP_STATE" ]; then
    prev="$(mktemp)"
    sort -u "$PYPBBS_FAIL2BAN_BADIP_STATE" >"$prev"
  else
    prev="$(mktemp)"
    : >"$prev"
  fi
  for entry in $(comm -23 "$prev" "$tmp"); do
    for jail in pypbbs-core-auth pypbbsweb-auth; do
      "$client" set "$jail" unbanip "$entry" >/dev/null 2>&1 || true
    done
  done
  for entry in $(comm -13 "$prev" "$tmp"); do
    for jail in pypbbs-core-auth pypbbsweb-auth; do
      "$client" set "$jail" banip "$entry" >/dev/null 2>&1 || true
    done
  done
  install -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" -m 0640 "$tmp" "$PYPBBS_FAIL2BAN_BADIP_STATE"
  rm -f "$tmp" "$prev"
}

bootstrap_sysop_account() {
  if (
    cd "$PYPBBS_APP_DIR" &&
    PYTHONPATH=src "$PYPBBS_PYTHON_LINK" scripts/bootstrap_sysop.py \
      --config "$PYPBBS_CONFIG_DEST" \
      --output "$PYPBBS_SYSOP_BOOTSTRAP_NOTE"
  ); then
    ensure_runtime_ownership
    chmod 0600 "$PYPBBS_SYSOP_BOOTSTRAP_NOTE" >/dev/null 2>&1 || true
    log "SYSOP bootstrap note at $PYPBBS_SYSOP_BOOTSTRAP_NOTE"
  else
    die "failed to seed SYSOP bootstrap account"
  fi
}

show_sysop_bootstrap_note() {
  [ -f "$PYPBBS_SYSOP_BOOTSTRAP_NOTE" ] || { log "SYSOP bootstrap note not found"; return; }
  printf '\n'
  printf '################################################################################\n'
  printf '#  READ THIS NOW: INITIAL SYSOP CREDENTIALS ARE PRINTED BELOW                 #\n'
  printf '#  SAVE THESE CREDENTIALS BEFORE YOU LEAVE THIS INSTALLER                     #\n'
  printf '################################################################################\n\n'
  printf '========================================================================\n'
  printf ' pyPBBS Initial System Operator Credentials\n'
  printf '========================================================================\n'
  cat "$PYPBBS_SYSOP_BOOTSTRAP_NOTE"
  printf '\nBackup file: %s\n' "$PYPBBS_SYSOP_BOOTSTRAP_NOTE"
  printf '========================================================================\n\n'
  if [ -t 0 ]; then
    local ack=""
    while [ "$ack" != "READ" ]; do
      printf 'Type READ after you have saved the bootstrap credentials: '
      IFS= read -r ack
    done
    printf '\n'
  fi
}

# ---------------------------------------------------------------------------
# Upgrades (same design as pyCluster): a root-owned git checkout in
# PYPBBS_SOURCE_ROOT, a console request picked up by pypbbs-upgrade.path, a
# backup before every upgrade, automatic restart of what was running if
# the upgrade fails, and a listener health check afterwards.
# ---------------------------------------------------------------------------
PYPBBS_SOURCE_ROOT="${PYPBBS_SOURCE_ROOT:-/usr/src/pyPBBS}"
PYPBBS_UPGRADE_SERVICE_NAME="${PYPBBS_UPGRADE_SERVICE_NAME:-pypbbs-upgrade.service}"
PYPBBS_UPGRADE_PATH_NAME="${PYPBBS_UPGRADE_PATH_NAME:-pypbbs-upgrade.path}"
PYPBBS_UPGRADE_SOURCE_CHECK="${PYPBBS_UPGRADE_SOURCE_CHECK:-/usr/local/libexec/pypbbs-check-upgrade-source}"
PYPBBS_BACKUP_DIR="${PYPBBS_BACKUP_DIR:-/root/pypbbs-backups}"
PYPBBS_BACKUP_KEEP="${PYPBBS_BACKUP_KEEP:-5}"
PYPBBS_DEPLOYMENT_STATE="${PYPBBS_DEPLOYMENT_STATE:-$PYPBBS_APP_DIR/data/deployment-state.toml}"

warn() { printf '[pypbbs] WARNING: %s\n' "$*" >&2; }

timestamp_utc() {
  date -u +%Y%m%d_%H%M%S
}

toml_string() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  printf '%s' "$value"
}

# The git checkout console upgrades run from. A plain copy (no .git) used for
# a manual upgrade must not repoint the upgrade worker away from the checkout.
upgrade_source_root() {
  local root
  root="$(repo_root)"
  if [ -d "$root/.git" ]; then
    printf '%s' "$root"
  else
    printf '%s' "$PYPBBS_SOURCE_ROOT"
  fi
}

refresh_source_tags_best_effort() {
  local root
  root="$(repo_root)"
  [ -d "$root/.git" ] || return 0
  if git -c "safe.directory=$root" -C "$root" fetch --tags --prune --force origin >/dev/null 2>&1; then
    log "release tags refreshed from origin"
  else
    warn "release tags could not be refreshed; continuing with the existing checkout"
  fi
}

write_deployment_state() {
  local action="$1"
  local root version commit dirty tmp state_dir
  root="$(repo_root)"
  version="$(sed -nE 's/^__version__[[:space:]]*=[[:space:]]*"([^"]+)"/\1/p' "$root/src/pypbbs/__init__.py" | head -n 1)"
  commit="unknown"
  dirty="false"
  if [ -d "$root/.git" ]; then
    commit="$(git -c "safe.directory=$root" -C "$root" rev-parse HEAD 2>/dev/null || printf unknown)"
    [ -z "$(git -c "safe.directory=$root" -C "$root" status --porcelain 2>/dev/null)" ] || dirty="true"
  fi
  state_dir="$(dirname "$PYPBBS_DEPLOYMENT_STATE")"
  [ -d "$state_dir" ] || install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" "$state_dir"
  tmp="$(mktemp "${PYPBBS_DEPLOYMENT_STATE}.tmp.XXXXXX")"
  {
    printf 'schema = 1\n'
    printf 'action = "%s"\n' "$(toml_string "$action")"
    printf 'completed_utc = "%s"\n' "$(date -u --iso-8601=seconds)"
    printf 'version = "%s"\n' "$(toml_string "${version:-unknown}")"
    printf 'source_root = "%s"\n' "$(toml_string "$(upgrade_source_root)")"
    printf 'deployed_from = "%s"\n' "$(toml_string "$root")"
    printf 'source_commit = "%s"\n' "$(toml_string "$commit")"
    printf 'source_dirty = %s\n' "$dirty"
  } >"$tmp"
  chown "$PYPBBS_USER:$PYPBBS_GROUP" "$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" "$PYPBBS_DEPLOYMENT_STATE"
  if [ "$action" = "upgrade" ]; then
    # A successful manual upgrade supersedes any failed/running console attempt.
    rm -f "$PYPBBS_APP_DIR/data/upgrade-status.json"
  fi
}

# config/, data/ and logs/ as they were before the upgrade; the newest
# PYPBBS_BACKUP_KEEP snapshots of each kind are kept.
backup_runtime_snapshot() {
  local label="$1"
  local archive parent base rel old
  local -a paths=()
  [ -d "$PYPBBS_APP_DIR" ] || return 0
  parent="$(dirname "$PYPBBS_APP_DIR")"
  base="$(basename "$PYPBBS_APP_DIR")"
  for rel in config data logs; do
    [ -e "$PYPBBS_APP_DIR/$rel" ] && paths+=("$base/$rel")
  done
  [ "${#paths[@]}" -gt 0 ] || return 0
  install -d -m 0700 "$PYPBBS_BACKUP_DIR"
  archive="$PYPBBS_BACKUP_DIR/${label}_$(timestamp_utc).tar.gz"
  tar -C "$parent" --exclude='*.tmp' -czf "$archive" "${paths[@]}"
  chmod 0600 "$archive" >/dev/null 2>&1 || true
  log "backup snapshot written to $archive"
  if [ "${PYPBBS_BACKUP_KEEP:-0}" -gt 0 ]; then
    ls -1t "$PYPBBS_BACKUP_DIR/${label}_"*.tar.gz 2>/dev/null | tail -n +$((PYPBBS_BACKUP_KEEP + 1)) | while read -r old; do
      rm -f -- "$old" && log "removed old backup $old"
    done
  fi
}

wait_for_runtime_ready() {
  local timeout="${1:-45}" root
  local -a extra=()
  root="$(repo_root)"
  [ "${PYPBBS_ENABLE_WEB:-1}" = "0" ] && extra+=(--no-web)
  (
    cd "$PYPBBS_APP_DIR" &&
    PYTHONPATH="$root/src" "$PYPBBS_PYTHON_LINK" "$root/deploy/runtime_health.py" \
      --config "$PYPBBS_CONFIG_DEST" --timeout "$timeout" "${extra[@]}"
  )
}

report_runtime_failure() {
  warn "runtime health verification failed; recent service state follows"
  systemctl --no-pager --full status "$PYPBBS_SERVICE_NAME" "$PYPBBS_WEB_SERVICE_NAME" "$PYPBBS_RETENTION_TIMER_NAME" >&2 || true
  journalctl --no-pager -n 80 -u "$PYPBBS_SERVICE_NAME" -u "$PYPBBS_WEB_SERVICE_NAME" >&2 || true
}

PYPBBS_MAINT_UNITS=("$PYPBBS_SERVICE_NAME" "$PYPBBS_WEB_SERVICE_NAME" "$PYPBBS_RETENTION_TIMER_NAME")
PYPBBS_MAINT_WAS_ACTIVE=()

capture_maintenance_service_state() {
  local unit
  PYPBBS_MAINT_WAS_ACTIVE=()
  for unit in "${PYPBBS_MAINT_UNITS[@]}"; do
    systemctl is-active --quiet "$unit" && PYPBBS_MAINT_WAS_ACTIVE+=("$unit") || true
  done
}

restore_maintenance_service_state() {
  local rc=$? unit
  trap - EXIT INT TERM
  if [ "$rc" -ne 0 ]; then
    warn "maintenance failed; restoring services that were active before shutdown"
    for unit in "${PYPBBS_MAINT_WAS_ACTIVE[@]}"; do
      systemctl start "$unit" >/dev/null 2>&1 || true
    done
  fi
  exit "$rc"
}

arm_maintenance_failure_recovery() {
  capture_maintenance_service_state
  trap restore_maintenance_service_state EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

disarm_maintenance_failure_recovery() {
  trap - EXIT INT TERM
}

# Root-only console upgrade worker: the web service may only drop a request
# file; the path unit starts the worker, which runs this upgrade as root.
install_or_refresh_upgrade_units() {
  local root src escaped_src escaped_app escaped_python unit target
  root="$(repo_root)"
  src="$(upgrade_source_root)"
  escaped_src="$(printf '%s' "$src" | sed 's/[\\&|]/\\&/g')"
  escaped_app="$(printf '%s' "$PYPBBS_APP_DIR" | sed 's/[\\&|]/\\&/g')"
  escaped_python="$(printf '%s' "$PYPBBS_PYTHON_LINK" | sed 's/[\\&|]/\\&/g')"
  install -d -o root -g root -m 0755 "$(dirname "$PYPBBS_UPGRADE_SOURCE_CHECK")"
  install -o root -g root -m 0755 "$root/deploy/check-upgrade-source.sh" "$PYPBBS_UPGRADE_SOURCE_CHECK"
  for unit in pypbbs-upgrade.service pypbbs-upgrade.path; do
    case "$unit" in
      pypbbs-upgrade.service) target="$PYPBBS_UPGRADE_SERVICE_NAME" ;;
      pypbbs-upgrade.path) target="$PYPBBS_UPGRADE_PATH_NAME" ;;
    esac
    install -o root -g root -m 0644 "$root/deploy/systemd/$unit" "$PYPBBS_SYSTEMD_DIR/$target"
    sed -i \
      -e "s|/usr/src/pyPBBS|$escaped_src|g" \
      -e "s|/home/pypbbs/pyPBBS|$escaped_app|g" \
      -e "s|/usr/local/bin/pypbbs-python|$escaped_python|g" \
      -e "s|/usr/local/libexec/pypbbs-check-upgrade-source|$PYPBBS_UPGRADE_SOURCE_CHECK|g" \
      -e "s|pypbbs-upgrade.service|$PYPBBS_UPGRADE_SERVICE_NAME|g" \
      -e "s|--owner pypbbs:pypbbs|--owner $PYPBBS_USER:$PYPBBS_GROUP|g" \
      "$PYPBBS_SYSTEMD_DIR/$target"
  done
  systemctl daemon-reload
  systemctl enable --now "$PYPBBS_UPGRADE_PATH_NAME" >/dev/null
}

is_interactive_tty() {
  [ -t 0 ] && [ -t 1 ]
}

prompt_yes_no() {
  local prompt="$1" default="${2:-}" answer="" hint=""
  case "$default" in
    y|Y|yes|YES) hint=" [Y/n]" ;;
    n|N|no|NO) hint=" [y/N]" ;;
    *) hint=" [y/n]" ;;
  esac
  while true; do
    printf '%s%s ' "$prompt" "$hint"
    IFS= read -r answer || return 1
    answer="${answer:-$default}"
    case "${answer,,}" in
      y|yes) return 0 ;;
      n|no) return 1 ;;
    esac
  done
}

prompt_value() {
  local prompt="$1" default="${2:-}" answer=""
  if [ -n "$default" ]; then
    printf '%s [%s] ' "$prompt" "$default" >&2
  else
    printf '%s ' "$prompt" >&2
  fi
  IFS= read -r answer || return 1
  printf '%s' "${answer:-$default}"
}

# Offered at the end of an interactive install; never runs unattended.
maybe_run_setup_nginx() {
  local setup
  setup="$(repo_root)/deploy/setup-nginx.sh"
  [ -x "$setup" ] || return 0
  if ! is_interactive_tty; then
    log "web stays on its own port until you run deploy/setup-nginx.sh (optional: nginx on 80/443, /sysop/, TLS)"
    return 0
  fi
  if ! prompt_yes_no "Put pyPBBS behind nginx on ports 80/443 now (optional; TLS is offered next)?" "n"; then
    log "skipping nginx; run deploy/setup-nginx.sh --interactive any time later"
    return 0
  fi
  "$setup" --interactive
}

# ---------------------------------------------------------------------------
# Packages (shared by pyCluster, pyPBBS and pyAPRS: keep these in step).
# Installs only what is missing, so install.sh and upgrade.sh both use it.
# Set PYPBBS_PKG_AUTO_INSTALL=0 to manage packages yourself.
# ---------------------------------------------------------------------------
PYPBBS_WITH_RF="${PYPBBS_WITH_RF:-auto}"

package_installed() {
  case "$(pkg_manager)" in
    apt) dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed" ;;
    dnf|yum) rpm -q "$1" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

install_packages() {
  [ "$PYPBBS_PKG_AUTO_INSTALL" = "1" ] || return 0
  [ "$#" -gt 0 ] || return 0
  local mgr pkg rc=0
  local -a missing=()
  mgr="$(pkg_manager)" || die "no supported package manager found"
  for pkg in "$@"; do
    package_installed "$pkg" || missing+=("$pkg")
  done
  [ "${#missing[@]}" -gt 0 ] || return 0
  log "installing packages: ${missing[*]}"
  case "$mgr" in
    apt)
      export DEBIAN_FRONTEND=noninteractive
      if [ -z "${PYPBBS_APT_UPDATED:-}" ]; then
        apt-get update -qq || warn "apt-get update failed; trying the existing package lists"
        PYPBBS_APT_UPDATED=1
      fi
      apt-get install -y -qq "${missing[@]}" || rc=$?
      ;;
    dnf)
      maybe_enable_temp_swap
      dnf install -y --setopt=install_weak_deps=False "${missing[@]}" || rc=$?
      disable_temp_swap
      ;;
    yum)
      maybe_enable_temp_swap
      yum install -y "${missing[@]}" || rc=$?
      disable_temp_swap
      ;;
  esac
  return "$rc"
}

install_optional_packages() {
  local pkg
  for pkg in "$@"; do
    install_packages "$pkg" || log "optional package not installed: $pkg"
  done
}

# The same baseline on every host of the suite.
ensure_base_packages() {
  case "$(pkg_manager)" in
    apt) install_packages rsync python3 ca-certificates curl git sudo tar gzip openssl iproute2 procps sqlite3 ;;
    dnf|yum) install_packages rsync python3 ca-certificates curl git sudo tar gzip openssl iproute procps-ng sqlite policycoreutils ;;
    *) die "no supported package manager found" ;;
  esac
}

# Radio hosts (a sound card present, or PYPBBS_WITH_RF=1): Dire Wolf, ALSA
# tools for levels, Hamlib's rigctl (SHARI PTT) and pyserial (SA818).
# Servers without audio (the ai3i.net VMs) skip this; PYPBBS_WITH_RF=0 forces it off.
radio_host() {
  case "$PYPBBS_WITH_RF" in
    1|yes|true) return 0 ;;
    0|no|false) return 1 ;;
  esac
  ls /proc/asound/card[0-9]* >/dev/null 2>&1
}

ensure_radio_packages() {
  radio_host || return 0
  case "$(pkg_manager)" in
    apt) install_optional_packages direwolf alsa-utils libhamlib-utils python3-serial ;;
    dnf|yum) install_optional_packages direwolf alsa-utils hamlib python3-pyserial ;;
  esac
}

# SA818 radio modules (SHARI boards): installs this release's sa818 tool as
# /usr/local/bin/sa818 and sa818.service (re-sends /etc/sa818.conf at boot),
# and lets pyPBBS's group edit /etc/sa818.conf so the SysOp console's SA818
# page can save settings without root. Radio hosts only; hosts without an
# /etc/sa818.conf get the tool but the boot unit stays off.
install_sa818_support() {
  radio_host || return 0
  local root src unit
  root="$(repo_root)"
  src="$root/src/pypbbs/sa818.py"
  unit="$root/deploy/systemd/sa818.service"
  [ -f "$src" ] || return 0
  if [ -f /usr/local/bin/sa818 ] && ! cmp -s "$src" /usr/local/bin/sa818 \
     && [ ! -e /usr/local/bin/sa818.bkp ] && ! grep -q "Shared by pyCluster, pyPBBS and pyAPRS" /usr/local/bin/sa818; then
    cp -p /usr/local/bin/sa818 /usr/local/bin/sa818.bkp
    log "kept the previous sa818 tool as /usr/local/bin/sa818.bkp"
  fi
  install -m 0755 -o root -g root "$src" /usr/local/bin/sa818
  if [ -f "$unit" ] && ! cmp -s "$unit" /etc/systemd/system/sa818.service; then
    install -m 0644 -o root -g root "$unit" /etc/systemd/system/sa818.service
    systemctl daemon-reload
  fi
  if [ -f /etc/sa818.conf ]; then
    chgrp "$PYPBBS_GROUP" /etc/sa818.conf 2>/dev/null || true
    chmod 0664 /etc/sa818.conf
    systemctl enable sa818.service >/dev/null 2>&1 || true
  fi
}

time_sync_provider() {
  local unit
  for unit in chronyd.service chrony.service systemd-timesyncd.service ntpd.service ntpsec.service openntpd.service; do
    if systemctl is-active "$unit" >/dev/null 2>&1; then
      printf '%s' "$unit"
      return 0
    fi
  done
  return 1
}

# Only installs chrony when nothing synchronizes the clock yet (on Debian
# chrony and systemd-timesyncd conflict; a working one is left alone).
ensure_time_sync_packages() {
  time_sync_provider >/dev/null 2>&1 && return 0
  install_packages chrony || warn "could not install chrony; configure a time source manually"
}

enable_time_sync_service() {
  local unit
  for unit in chronyd.service chrony.service systemd-timesyncd.service; do
    if systemctl list-unit-files "$unit" >/dev/null 2>&1; then
      systemctl enable --now "$unit" >/dev/null 2>&1 || true
      break
    fi
  done
  command -v timedatectl >/dev/null 2>&1 && timedatectl set-ntp true >/dev/null 2>&1 || true
  if unit="$(time_sync_provider)"; then
    log "time synchronization: $unit"
  else
    warn "no time synchronization service is running; packet timestamps, APRS-IS and linked nodes need an accurate clock"
  fi
}
