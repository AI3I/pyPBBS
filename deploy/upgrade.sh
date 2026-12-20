#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=deploy/lib.sh
. "$SCRIPT_DIR/lib.sh"

require_root
PYPBBS_ENABLE_WEB=1
if [ -e "$PYPBBS_SYSTEMD_DIR/$PYPBBS_WEB_SERVICE_NAME" ]; then
  systemctl is-enabled --quiet "$PYPBBS_WEB_SERVICE_NAME" || PYPBBS_ENABLE_WEB=0
fi
ensure_base_packages
ensure_time_sync_packages
ensure_radio_packages
ensure_supported_python
refresh_source_tags_best_effort
log "upgrading pyPBBS in $PYPBBS_APP_DIR"
arm_maintenance_failure_recovery
stop_service
backup_runtime_snapshot upgrade-preflight
ensure_group
ensure_user
ensure_dialout_membership
ensure_audio_membership
ensure_rf_runtime_packages
ensure_layout
backup_config_if_present
sync_tree
ensure_selinux_contexts
install_config_if_missing
install_optional_config_if_missing "config/strings.toml" "strings.toml"
install_optional_config_if_missing "config/pypbbs.local.toml.example" "pypbbs.local.toml.example"
install_or_refresh_service
install_or_refresh_upgrade_units
install_sa818_support
install_sysop_control_sudoers
ensure_fail2ban_packages
install_or_refresh_fail2ban
install_or_refresh_logrotate
enable_service
restart_service_hard
[ "$PYPBBS_ENABLE_WEB" = "0" ] || restart_web_service_hard
enable_fail2ban_service
enable_time_sync_service
apply_imported_fail2ban_badips
wait_for_systemd_active "$PYPBBS_SERVICE_NAME" 45 || die "service failed to restart"
[ "$PYPBBS_ENABLE_WEB" = "0" ] || wait_for_systemd_active "$PYPBBS_WEB_SERVICE_NAME" 45 || die "web service failed to restart"
wait_for_runtime_ready 45 || { report_runtime_failure; die "configured listeners failed their health check"; }
write_deployment_state upgrade
disarm_maintenance_failure_recovery
log "upgrade complete"
