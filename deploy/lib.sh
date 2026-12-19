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

install_packages() {
  [ "$PYPBBS_PKG_AUTO_INSTALL" = "1" ] || return 0
  [ "$#" -gt 0 ] || return 0
  local mgr
  mgr="$(pkg_manager)" || die "no supported package manager found"
  case "$mgr" in
    apt)
      # Skip apt-get entirely if every requested package is already installed.
      local missing=()
      for pkg in "$@"; do
        dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q "install ok installed" || missing+=("$pkg")
      done
      [ "${#missing[@]}" -eq 0 ] && return 0
      export DEBIAN_FRONTEND=noninteractive
      apt-get update
      apt-get install -y "${missing[@]}"
      ;;
    dnf)
      maybe_enable_temp_swap
      dnf install -y --setopt=install_weak_deps=False "$@" || { disable_temp_swap; return 1; }
      disable_temp_swap
      ;;
    yum)
      maybe_enable_temp_swap
      yum install -y "$@" || { disable_temp_swap; return 1; }
      disable_temp_swap
      ;;
  esac
}

ensure_base_packages() {
  local mgr
  mgr="$(pkg_manager)" || die "no supported package manager found"
  case "$mgr" in
    apt)  install_packages rsync python3 ca-certificates curl git sudo ;;
    dnf|yum) install_packages rsync python3 ca-certificates curl git sudo policycoreutils ;;
  esac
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

install_optional_packages() {
  [ "$PYPBBS_PKG_AUTO_INSTALL" = "1" ] || return 0
  [ "$#" -gt 0 ] || return 0
  local pkg
  for pkg in "$@"; do
    install_packages "$pkg" || log "optional package not installed: $pkg"
  done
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
