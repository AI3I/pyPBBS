#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

require_root

KEEP_DATA="${KEEP_DATA:-1}"
KEEP_CONFIG="${KEEP_CONFIG:-1}"

log "uninstalling pyPBBS from $PYPBBS_APP_DIR"
disable_service
stop_service
systemctl disable --now "$PYPBBS_UPGRADE_PATH_NAME" >/dev/null 2>&1 || true
rm -f "$PYPBBS_UPGRADE_SOURCE_CHECK"

for unit in \
  "$PYPBBS_SERVICE_NAME" \
  "$PYPBBS_WEB_SERVICE_NAME" \
  "$PYPBBS_FORWARD_SERVICE_NAME" \
  "$PYPBBS_FORWARD_TIMER_NAME" \
  "$PYPBBS_RETENTION_SERVICE_NAME" \
  "$PYPBBS_RETENTION_TIMER_NAME" \
  "$PYPBBS_UPGRADE_SERVICE_NAME" \
  "$PYPBBS_UPGRADE_PATH_NAME"
do
  rm -f "$PYPBBS_SYSTEMD_DIR/$unit"
done

rm -f "$PYPBBS_FAIL2BAN_DIR/filter.d/pypbbs-auth-core.conf"
rm -f "$PYPBBS_FAIL2BAN_DIR/filter.d/pypbbs-auth-web.conf"
rm -f "$PYPBBS_FAIL2BAN_DIR/jail.d/pypbbs-core.local"
rm -f "$PYPBBS_FAIL2BAN_DIR/jail.d/pypbbsweb.local"
rm -f "$PYPBBS_FAIL2BAN_DIR/jail.d/pypbbs-web.local"
rm -f "$PYPBBS_FAIL2BAN_DIR/jail.d/pypbbs-disable-defaults.local"
rm -f "$PYPBBS_LOGROTATE_DIR/pypbbs"
rm -f /etc/sudoers.d/pypbbs-sysop
rm -f "$PYPBBS_SYSOP_BOOTSTRAP_NOTE"
rm -f "$PYPBBS_FAIL2BAN_BADIP_STATE"

systemctl daemon-reload
systemctl restart fail2ban >/dev/null 2>&1 || true

if [ -d "$PYPBBS_APP_DIR" ]; then
  if [ "$KEEP_DATA" = "1" ] || [ "$KEEP_CONFIG" = "1" ]; then
    tmp_keep="$(mktemp -d)"
    [ "$KEEP_DATA"   = "1" ] && [ -d "$PYPBBS_APP_DIR/data"   ] && mv "$PYPBBS_APP_DIR/data"   "$tmp_keep/data"
    [ "$KEEP_CONFIG" = "1" ] && [ -d "$PYPBBS_APP_DIR/config" ] && mv "$PYPBBS_APP_DIR/config" "$tmp_keep/config"
    rm -rf "$PYPBBS_APP_DIR"
    install -d -o "$PYPBBS_USER" -g "$PYPBBS_GROUP" "$PYPBBS_APP_DIR"
    [ -d "$tmp_keep/data"   ] && mv "$tmp_keep/data"   "$PYPBBS_APP_DIR/data"
    [ -d "$tmp_keep/config" ] && mv "$tmp_keep/config" "$PYPBBS_APP_DIR/config"
    chown -R "$PYPBBS_USER:$PYPBBS_GROUP" "$PYPBBS_APP_DIR"
    rmdir "$tmp_keep" 2>/dev/null || true
  else
    rm -rf "$PYPBBS_APP_DIR"
  fi
fi

log "uninstall complete (KEEP_DATA=$KEEP_DATA KEEP_CONFIG=$KEEP_CONFIG)"
