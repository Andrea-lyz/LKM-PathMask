#!/system/bin/sh

MODDIR=${0%/*}
MODULE_ID=pathmask
LEGACY_MODULE_ID=nohello-demo
LOG_TAG=pathmask
KO_NAME=pathmask.ko
KO_PATH="$MODDIR/$KO_NAME"
PROC_GUARD_KO_NAME=procguard.ko
PROC_GUARD_KO_PATH="$MODDIR/$PROC_GUARD_KO_NAME"
CLOCK_GUARD_KO_NAME=clockguard.ko
CLOCK_GUARD_KO_PATH="$MODDIR/$CLOCK_GUARD_KO_NAME"
SCENE_WATCH_SCRIPT="$MODDIR/scene-debugfs-watch.sh"
SCENE_PACKAGE="com.omarea.vtools"
PERSIST_DIR="/data/adb/pathmask"
LEGACY_PERSIST_DIR="/data/adb/nohello"
LOAD_FAIL_COUNT_PATH="$PERSIST_DIR/load_fail_count"
LOAD_FAIL_REASON_PATH="$PERSIST_DIR/load_fail_reason"
LOAD_FAIL_LIMIT=3

MOD_CONFIG_PATH="$MODDIR/target_path.conf"
MOD_HIDE_DIRENTS_CONFIG="$MODDIR/hide_dirents.conf"
MOD_SCOPE_MODE_CONFIG="$MODDIR/scope_mode.conf"
MOD_DENY_UIDS_CONFIG="$MODDIR/deny_uids.conf"
MOD_DENY_PACKAGES_CONFIG="$MODDIR/deny_packages.conf"
MOD_ALLOW_UIDS_CONFIG="$MODDIR/allow_uids.conf"
MOD_ALLOW_PACKAGES_CONFIG="$MODDIR/allow_packages.conf"
MOD_ALLOW_SYSTEM_UIDS_CONFIG="$MODDIR/allow_system_uids.conf"
MOD_WAIT_SECONDS_CONFIG="$MODDIR/wait_seconds.conf"
MOD_ENABLE_SYSCALL_HOOKS_CONFIG="$MODDIR/enable_syscall_hooks.conf"
MOD_SYSCALL_HOOKS_CONFIG="$MODDIR/syscall_hooks.conf"
MOD_WRITE_OP_POLICY_CONFIG="$MODDIR/write_op_policy.conf"
MOD_SYMRES_CONFIG="$MODDIR/symres.conf"
MOD_AUTO_SCENE_DEBUGFS_CONFIG="$MODDIR/auto_scene_debugfs.conf"
MOD_PROC_GUARD_CONFIG="$MODDIR/procguard.conf"
MOD_CLOCK_GUARD_CONFIG="$MODDIR/clockguard.conf"
MOD_CLOCK_GUARD_ACTION_MODE_CONFIG="$MODDIR/clockguard_action_mode.conf"
MOD_CLOCK_GUARD_DENY_MODE_CONFIG="$MODDIR/clockguard_deny_mode.conf"
MOD_CLOCK_GUARD_TARGET_COMMS_CONFIG="$MODDIR/clockguard_target_comms.conf"
MOD_CLOCK_GUARD_HIDE_SYSFS_CONFIG="$MODDIR/clockguard_hide_sysfs.conf"
MOD_APP_PROFILES_CONFIG="$MODDIR/app_profiles.conf"

CONFIG_PATH="$PERSIST_DIR/target_path.conf"
HIDE_DIRENTS_CONFIG="$PERSIST_DIR/hide_dirents.conf"
GLOBAL_CONFIG_PATH="$PERSIST_DIR/global_target_path.conf"
GLOBAL_HIDE_DIRENTS_CONFIG="$PERSIST_DIR/global_hide_dirents.conf"
ALLOW_CONFIG_PATH="$PERSIST_DIR/allow_target_path.conf"
ALLOW_HIDE_DIRENTS_CONFIG="$PERSIST_DIR/allow_hide_dirents.conf"
SCOPE_MODE_CONFIG="$PERSIST_DIR/scope_mode.conf"
DENY_UIDS_CONFIG="$PERSIST_DIR/deny_uids.conf"
DENY_PACKAGES_CONFIG="$PERSIST_DIR/deny_packages.conf"
ALLOW_UIDS_CONFIG="$PERSIST_DIR/allow_uids.conf"
ALLOW_PACKAGES_CONFIG="$PERSIST_DIR/allow_packages.conf"
ALLOW_SYSTEM_UIDS_CONFIG="$PERSIST_DIR/allow_system_uids.conf"
WAIT_SECONDS_CONFIG="$PERSIST_DIR/wait_seconds.conf"
ENABLE_SYSCALL_HOOKS_CONFIG="$PERSIST_DIR/enable_syscall_hooks.conf"
SYSCALL_HOOKS_CONFIG="$PERSIST_DIR/syscall_hooks.conf"
WRITE_OP_POLICY_CONFIG="$PERSIST_DIR/write_op_policy.conf"
SYMRES_CONFIG="$PERSIST_DIR/symres.conf"
AUTO_SCENE_DEBUGFS_CONFIG="$PERSIST_DIR/auto_scene_debugfs.conf"
PROC_GUARD_CONFIG="$PERSIST_DIR/procguard.conf"
CLOCK_GUARD_CONFIG="$PERSIST_DIR/clockguard.conf"
CLOCK_GUARD_ACTION_MODE_CONFIG="$PERSIST_DIR/clockguard_action_mode.conf"
CLOCK_GUARD_DENY_MODE_CONFIG="$PERSIST_DIR/clockguard_deny_mode.conf"
CLOCK_GUARD_TARGET_COMMS_CONFIG="$PERSIST_DIR/clockguard_target_comms.conf"
CLOCK_GUARD_HIDE_SYSFS_CONFIG="$PERSIST_DIR/clockguard_hide_sysfs.conf"
CLOCK_GUARD_HIDE_PATH="/sys/module/clockguard"
CLOCKGUARD_HIDE_ACTIVE=0
CLOCKGUARD_HIDE_DEGRADED=0
APP_PROFILES_CONFIG="$PERSIST_DIR/app_profiles.conf"
RULE_MODE_CONFIG="$PERSIST_DIR/rule_mode.conf"
MIGRATION_REPORT_PATH="$PERSIST_DIR/v2_migration_report"
RELOAD_LOCK_DIR="$PERSIST_DIR/.profile-apply-lock"
SCENE_DEBUGFS_PATHS_PATH="$PERSIST_DIR/scene_debugfs_paths"
SCENE_DEBUGFS_STATE_PATH="$PERSIST_DIR/scene_debugfs_state"
SCENE_WATCH_STOP_PATH="$PERSIST_DIR/scene_debugfs_watch.stop"
LEGACY_TARGET_WAIT_SECONDS_CONFIG="$PERSIST_DIR/target_wait_seconds.conf"
LEGACY_PACKAGE_WAIT_SECONDS_CONFIG="$PERSIST_DIR/package_wait_seconds.conf"
BOOT_STATE_PATH="$PERSIST_DIR/boot_state"

TARGET_PATHS=""
HIDE_DIRENTS=1
SCOPE_MODE=deny
DENY_UIDS=""
WAIT_SECONDS=60
ENABLE_SYSCALL_HOOKS=0
SYSCALL_HOOKS=""
WRITE_OP_POLICY=passthrough
SYMRES=auto
AUTO_SCENE_DEBUGFS=0
SCENE_DEBUGFS_PATHS=""
SCENE_DEBUGFS_COUNT=0
SCENE_DEBUGFS_STATUS=disabled
SCENE_PACKAGE_STATUS=unknown
UNRESOLVED_PACKAGES=0
RULE_MODE=""
SCENE_WATCH_STARTED=0
# A background reload may outlive the UI request that started its watcher.
if [ "${PATHMASK_SCENE_WATCH_RELOAD:-0}" = "1" ]; then
	unset PATHMASK_RULE_MODE_REQUEST PATHMASK_PROFILE_REQUEST PATHMASK_APP_PROFILES_STAGE PATHMASK_TARGET_PATHS_STAGE
	unset PATHMASK_REQUIRE_RELOAD_RECEIPT PATHMASK_RESET_FAIL_GUARD PATHMASK_IGNORE_FAIL_GUARD PATHMASK_CLOCKGUARD_SYNC
fi
RULE_MODE_REQUEST=${PATHMASK_RULE_MODE_REQUEST:-}
REQUIRE_RELOAD_RECEIPT=${PATHMASK_REQUIRE_RELOAD_RECEIPT:-0}

read_load_failure_count() {
	COUNT=0
	if [ -f "$LOAD_FAIL_COUNT_PATH" ]; then
		COUNT="$(head -n 1 "$LOAD_FAIL_COUNT_PATH" 2>/dev/null | tr -d '\r ' || true)"
	fi

	case "$COUNT" in
		''|*[!0-9]*)
			COUNT=0
			;;
	esac

	printf '%s\n' "$COUNT"
}

reset_load_failure_guard() {
	rm -f "$LOAD_FAIL_COUNT_PATH" "$LOAD_FAIL_REASON_PATH" 2>/dev/null || true
}

record_load_failure() {
	REASON="$1"
	COUNT="$(read_load_failure_count)"
	COUNT=$((COUNT + 1))
	mkdir -p "$PERSIST_DIR" 2>/dev/null || true
	printf '%s\n' "$COUNT" > "$LOAD_FAIL_COUNT_PATH" 2>/dev/null || true
	printf '%s\n' "$REASON" > "$LOAD_FAIL_REASON_PATH" 2>/dev/null || true
	log_e "load failure $COUNT/$LOAD_FAIL_LIMIT: $REASON"
}

should_skip_after_load_failures() {
	[ "${PATHMASK_IGNORE_FAIL_GUARD:-0}" = "1" ] && return 1

	COUNT="$(read_load_failure_count)"
	if [ "$COUNT" -ge "$LOAD_FAIL_LIMIT" ]; then
		if [ -f "$LOAD_FAIL_REASON_PATH" ]; then
			REASON="$(head -n 1 "$LOAD_FAIL_REASON_PATH" 2>/dev/null || true)"
		else
			REASON=""
		fi
		log_e "skip loading after $COUNT consecutive failures; reason=$REASON"
		log_e "use WebUI save-and-hot-reload or delete $LOAD_FAIL_COUNT_PATH to retry"
		return 0
	fi

	return 1
}

log_i() {
	log -p i -t "$LOG_TAG" "$*"
}

log_e() {
	log -p e -t "$LOG_TAG" "$*"
}

log_w() {
	log -p w -t "$LOG_TAG" "$*"
}

# Extra "key=value" lines (already formatted, one per line) appended to the
# next boot_state write; used for per-app rule warnings of a loaded module.
BOOT_STATE_EXTRA=""

write_boot_state() {
	STATE="$1"
	DETAIL="$2"
	DEADLINE="$3"

	[ -d "$PERSIST_DIR" ] || mkdir -p "$PERSIST_DIR" 2>/dev/null || return 0

	{
		printf 'state=%s\n' "$STATE"
		printf 'updated=%s\n' "$(date +%s 2>/dev/null || echo 0)"
		[ -n "$DEADLINE" ] && printf 'deadline=%s\n' "$DEADLINE"
		[ -n "$DETAIL" ] && printf 'detail=%s\n' "$DETAIL"
		[ -n "$RULE_MODE" ] && printf 'rule_mode=%s\n' "$RULE_MODE"
		[ -n "$BOOT_STATE_EXTRA" ] && printf '%s' "$BOOT_STATE_EXTRA"
	} > "$BOOT_STATE_PATH" 2>/dev/null || true
}

write_scene_debugfs_state() {
	STATUS="$1"
	APPLIED_ENABLED="$2"
	DETAIL="$3"

	[ -d "$PERSIST_DIR" ] || mkdir -p "$PERSIST_DIR" 2>/dev/null || return 0
	if [ -n "$SCENE_DEBUGFS_PATHS" ]; then
		printf '%s\n' "$SCENE_DEBUGFS_PATHS" > "$SCENE_DEBUGFS_PATHS_PATH" 2>/dev/null || true
	else
		: > "$SCENE_DEBUGFS_PATHS_PATH" 2>/dev/null || true
	fi
	{
		printf 'enabled=%s\n' "$AUTO_SCENE_DEBUGFS"
		printf 'applied_enabled=%s\n' "$APPLIED_ENABLED"
		printf 'status=%s\n' "$STATUS"
		printf 'package_status=%s\n' "$SCENE_PACKAGE_STATUS"
		printf 'count=%s\n' "$SCENE_DEBUGFS_COUNT"
		printf 'updated=%s\n' "$(date +%s 2>/dev/null || echo 0)"
		[ -n "$DETAIL" ] && printf 'detail=%s\n' "$DETAIL"
	} > "$SCENE_DEBUGFS_STATE_PATH" 2>/dev/null || true
}

detect_scene_package_status() {
	SCENE_PACKAGE_STATUS=unknown
	if [ -r /data/system/packages.list ]; then
		if grep -q "^$SCENE_PACKAGE " /data/system/packages.list 2>/dev/null; then
			SCENE_PACKAGE_STATUS=installed
		else
			SCENE_PACKAGE_STATUS=absent
		fi
		return
	fi

	# packages.list should normally be available by the time KernelSU runs
	# service scripts. If it is not, only accept a positive Package Manager
	# result; a failure remains "unknown" so early-boot PM readiness cannot
	# make us incorrectly skip an installed Scene.
	if command -v pm >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then
		SCENE_PACKAGE_PATH="$(timeout 3 pm path "$SCENE_PACKAGE" 2>/dev/null | head -n 1 || true)"
		case "$SCENE_PACKAGE_PATH" in
			package:*) SCENE_PACKAGE_STATUS=installed ;;
		esac
	fi
}

clear_boot_state() {
	rm -f "$BOOT_STATE_PATH" 2>/dev/null || true
}

migrate_legacy_wait_seconds() {
	# Combine the old per-phase wait files into a single wait_seconds.conf
	# (taking the larger value), then drop the legacy files. Idempotent.
	[ -f "$WAIT_SECONDS_CONFIG" ] && {
		rm -f "$LEGACY_TARGET_WAIT_SECONDS_CONFIG" \
			"$LEGACY_PACKAGE_WAIT_SECONDS_CONFIG" 2>/dev/null || true
		return
	}

	OLD_TARGET=""
	OLD_PACKAGE=""
	[ -f "$LEGACY_TARGET_WAIT_SECONDS_CONFIG" ] && \
		OLD_TARGET="$(head -n 1 "$LEGACY_TARGET_WAIT_SECONDS_CONFIG" 2>/dev/null | tr -d '\r ')"
	[ -f "$LEGACY_PACKAGE_WAIT_SECONDS_CONFIG" ] && \
		OLD_PACKAGE="$(head -n 1 "$LEGACY_PACKAGE_WAIT_SECONDS_CONFIG" 2>/dev/null | tr -d '\r ')"

	case "$OLD_TARGET" in ''|*[!0-9]*) OLD_TARGET=0 ;; esac
	case "$OLD_PACKAGE" in ''|*[!0-9]*) OLD_PACKAGE=0 ;; esac

	if [ "$OLD_TARGET" -gt 0 ] || [ "$OLD_PACKAGE" -gt 0 ]; then
		MAX_WAIT="$OLD_TARGET"
		[ "$OLD_PACKAGE" -gt "$MAX_WAIT" ] && MAX_WAIT="$OLD_PACKAGE"
		printf '%s\n' "$MAX_WAIT" > "$WAIT_SECONDS_CONFIG" 2>/dev/null || true
		log_i "merged legacy wait files (target=$OLD_TARGET package=$OLD_PACKAGE) -> wait_seconds=$MAX_WAIT"
	fi

	rm -f "$LEGACY_TARGET_WAIT_SECONDS_CONFIG" \
		"$LEGACY_PACKAGE_WAIT_SECONDS_CONFIG" 2>/dev/null || true
}

seed_config_file() {
	DEST="$1"
	SRC="$2"
	DEFAULT_VALUE="$3"

	if [ -f "$DEST" ]; then
		return
	fi

	if [ -f "$SRC" ]; then
		cp "$SRC" "$DEST" 2>/dev/null && return
	fi

	printf '%s\n' "$DEFAULT_VALUE" > "$DEST"
}

# Migrate a persisted conf from a *known previous default* to the
# current template. Only does anything if the existing file is byte-
# identical to one of the prior known defaults; users who customised
# their conf are never touched. Useful when a release ships an
# updated default (new path, new package, etc.) and we want existing
# unmodified installs to inherit it without dropping user edits.
#
# Args:
#   $1  destination path (the persisted conf in /data/adb/pathmask)
#   $2  template path     (the current shipped conf in $MODDIR)
#   $3  newline-separated list of "previous default" SHA1 hashes
#       expressed as a single comma-separated string. The file
#       is migrated if and only if its current content sha1 is
#       in this list.
migrate_known_default() {
	DEST="$1"
	SRC="$2"
	KNOWN_HASHES="$3"

	[ -f "$DEST" ] || return 0
	[ -f "$SRC" ] || return 0
	[ -n "$KNOWN_HASHES" ] || return 0

	# Use sha1sum for the hash comparison (Android toybox ships
	# sha1sum in /system/bin since at least platform 28). Fall back
	# silently if it's missing -- users on older devices keep their
	# conf as-is, which is the conservative behaviour.
	command -v sha1sum >/dev/null 2>&1 || return 0

	CUR_HASH="$(sha1sum "$DEST" 2>/dev/null | awk '{print $1}')"
	[ -n "$CUR_HASH" ] || return 0

	case ",$KNOWN_HASHES," in
		*",$CUR_HASH,"*)
			cp "$SRC" "$DEST" 2>/dev/null && \
				log_i "migrated $DEST from a known prior default to the current template"
			;;
	esac
}

migrate_legacy_config() {
	[ -d "$PERSIST_DIR" ] && return
	[ -d "$LEGACY_PERSIST_DIR" ] || return

	if mkdir -p "$PERSIST_DIR" 2>/dev/null; then
		for NAME in target_path.conf hide_dirents.conf scope_mode.conf deny_uids.conf deny_packages.conf allow_uids.conf allow_packages.conf allow_system_uids.conf wait_seconds.conf target_wait_seconds.conf package_wait_seconds.conf auto_scene_debugfs.conf; do
			if [ -f "$LEGACY_PERSIST_DIR/$NAME" ]; then
				cp "$LEGACY_PERSIST_DIR/$NAME" "$PERSIST_DIR/$NAME" 2>/dev/null || true
			fi
		done
		log_i "migrated legacy config from $LEGACY_PERSIST_DIR"
	fi
}

migrate_allow_scope_split() {
	[ -f "$SCOPE_MODE_CONFIG" ] || return
	CURRENT_SCOPE_MODE="$(head -n 1 "$SCOPE_MODE_CONFIG" 2>/dev/null | tr -d '\r ' || true)"
	[ "$CURRENT_SCOPE_MODE" = "allow" ] || return

	if [ ! -f "$ALLOW_PACKAGES_CONFIG" ] && [ -f "$DENY_PACKAGES_CONFIG" ]; then
		cp "$DENY_PACKAGES_CONFIG" "$ALLOW_PACKAGES_CONFIG" 2>/dev/null && \
			log_i "migrated allow_packages.conf from shared deny_packages.conf"
	fi
	if [ ! -f "$ALLOW_UIDS_CONFIG" ] && [ -f "$DENY_UIDS_CONFIG" ]; then
		cp "$DENY_UIDS_CONFIG" "$ALLOW_UIDS_CONFIG" 2>/dev/null && \
			log_i "migrated allow_uids.conf from shared deny_uids.conf"
	fi
}

init_persistent_config() {
	migrate_legacy_config

	if ! mkdir -p "$PERSIST_DIR" 2>/dev/null; then
		log_i "could not create $PERSIST_DIR, using module config"
		CONFIG_PATH="$MOD_CONFIG_PATH"
		HIDE_DIRENTS_CONFIG="$MOD_HIDE_DIRENTS_CONFIG"
		GLOBAL_CONFIG_PATH="$MOD_CONFIG_PATH"
		GLOBAL_HIDE_DIRENTS_CONFIG="$MOD_HIDE_DIRENTS_CONFIG"
		ALLOW_CONFIG_PATH="$MOD_CONFIG_PATH"
		ALLOW_HIDE_DIRENTS_CONFIG="$MOD_HIDE_DIRENTS_CONFIG"
		SCOPE_MODE_CONFIG="$MOD_SCOPE_MODE_CONFIG"
		DENY_UIDS_CONFIG="$MOD_DENY_UIDS_CONFIG"
		DENY_PACKAGES_CONFIG="$MOD_DENY_PACKAGES_CONFIG"
		ALLOW_UIDS_CONFIG="$MOD_ALLOW_UIDS_CONFIG"
		ALLOW_PACKAGES_CONFIG="$MOD_ALLOW_PACKAGES_CONFIG"
		ALLOW_SYSTEM_UIDS_CONFIG="$MOD_ALLOW_SYSTEM_UIDS_CONFIG"
		WAIT_SECONDS_CONFIG="$MOD_WAIT_SECONDS_CONFIG"
		ENABLE_SYSCALL_HOOKS_CONFIG="$MOD_ENABLE_SYSCALL_HOOKS_CONFIG"
		SYSCALL_HOOKS_CONFIG="$MOD_SYSCALL_HOOKS_CONFIG"
		WRITE_OP_POLICY_CONFIG="$MOD_WRITE_OP_POLICY_CONFIG"
		SYMRES_CONFIG="$MOD_SYMRES_CONFIG"
		AUTO_SCENE_DEBUGFS_CONFIG="$MOD_AUTO_SCENE_DEBUGFS_CONFIG"
		PROC_GUARD_CONFIG="$MOD_PROC_GUARD_CONFIG"
		CLOCK_GUARD_CONFIG="$MOD_CLOCK_GUARD_CONFIG"
		CLOCK_GUARD_ACTION_MODE_CONFIG="$MOD_CLOCK_GUARD_ACTION_MODE_CONFIG"
		CLOCK_GUARD_DENY_MODE_CONFIG="$MOD_CLOCK_GUARD_DENY_MODE_CONFIG"
		CLOCK_GUARD_TARGET_COMMS_CONFIG="$MOD_CLOCK_GUARD_TARGET_COMMS_CONFIG"
		CLOCK_GUARD_HIDE_SYSFS_CONFIG="$MOD_CLOCK_GUARD_HIDE_SYSFS_CONFIG"
		APP_PROFILES_CONFIG="$MOD_APP_PROFILES_CONFIG"
		return
	fi

	chmod 0700 "$PERSIST_DIR" 2>/dev/null || true
	IS_FRESH_INSTALL=0
	if [ ! -e "$RULE_MODE_CONFIG" ] && [ ! -e "$SCOPE_MODE_CONFIG" ] && [ ! -e "$CONFIG_PATH" ] &&
	   [ ! -e "$GLOBAL_CONFIG_PATH" ] && [ ! -e "$ALLOW_CONFIG_PATH" ] &&
	   [ ! -e "$DENY_PACKAGES_CONFIG" ] && [ ! -e "$DENY_UIDS_CONFIG" ] &&
	   [ ! -e "$ALLOW_PACKAGES_CONFIG" ] && [ ! -e "$ALLOW_UIDS_CONFIG" ] &&
	   [ ! -e "$APP_PROFILES_CONFIG" ]; then
		IS_FRESH_INSTALL=1
	fi
	migrate_legacy_wait_seconds
	migrate_allow_scope_split

	HAD_SYSCALL_HOOKS_CONFIG=0
	[ -f "$SYSCALL_HOOKS_CONFIG" ] && HAD_SYSCALL_HOOKS_CONFIG=1

	# Upgrade-path migration for earlier V2 dev builds that already had
	# rule_mode.conf (global/allow) before global_* and allow_* path files were
	# split apart. Copy legacy target_path/hide_dirents into that active mode's
	# own files once and remove obsolete cross-mode migration marks.
	if [ -f "$RULE_MODE_CONFIG" ] && [ ! -L "$RULE_MODE_CONFIG" ]; then
		EXISTING_MODE="$(head -n 1 "$RULE_MODE_CONFIG" 2>/dev/null | tr -d '\r ' || true)"
		case "$EXISTING_MODE" in
			global)
				[ -e "$GLOBAL_CONFIG_PATH" ] || [ ! -f "$CONFIG_PATH" ] || {
					cp "$CONFIG_PATH" "$GLOBAL_CONFIG_PATH.tmp" && chmod 0600 "$GLOBAL_CONFIG_PATH.tmp" &&
						mv -f "$GLOBAL_CONFIG_PATH.tmp" "$GLOBAL_CONFIG_PATH"
				}
				[ -e "$GLOBAL_HIDE_DIRENTS_CONFIG" ] || [ ! -f "$HIDE_DIRENTS_CONFIG" ] || {
					cp "$HIDE_DIRENTS_CONFIG" "$GLOBAL_HIDE_DIRENTS_CONFIG.tmp" && chmod 0600 "$GLOBAL_HIDE_DIRENTS_CONFIG.tmp" &&
						mv -f "$GLOBAL_HIDE_DIRENTS_CONFIG.tmp" "$GLOBAL_HIDE_DIRENTS_CONFIG"
				}
				;;
			allow)
				[ -e "$ALLOW_CONFIG_PATH" ] || [ ! -f "$CONFIG_PATH" ] || {
					cp "$CONFIG_PATH" "$ALLOW_CONFIG_PATH.tmp" && chmod 0600 "$ALLOW_CONFIG_PATH.tmp" &&
						mv -f "$ALLOW_CONFIG_PATH.tmp" "$ALLOW_CONFIG_PATH"
				}
				[ -e "$ALLOW_HIDE_DIRENTS_CONFIG" ] || [ ! -f "$HIDE_DIRENTS_CONFIG" ] || {
					cp "$HIDE_DIRENTS_CONFIG" "$ALLOW_HIDE_DIRENTS_CONFIG.tmp" && chmod 0600 "$ALLOW_HIDE_DIRENTS_CONFIG.tmp" &&
						mv -f "$ALLOW_HIDE_DIRENTS_CONFIG.tmp" "$ALLOW_HIDE_DIRENTS_CONFIG"
				}
				;;
		esac
		rm -f "$PERSIST_DIR"/.migrated-* 2>/dev/null || true
	fi

	seed_config_file "$ALLOW_UIDS_CONFIG" "$MOD_ALLOW_UIDS_CONFIG" ""
	seed_config_file "$ALLOW_PACKAGES_CONFIG" "$MOD_ALLOW_PACKAGES_CONFIG" ""
	seed_config_file "$ALLOW_SYSTEM_UIDS_CONFIG" "$MOD_ALLOW_SYSTEM_UIDS_CONFIG" "0
1000
2000"
	seed_config_file "$WAIT_SECONDS_CONFIG" "$MOD_WAIT_SECONDS_CONFIG" "60"
	seed_config_file "$ENABLE_SYSCALL_HOOKS_CONFIG" "$MOD_ENABLE_SYSCALL_HOOKS_CONFIG" "1"
	seed_config_file "$SYSCALL_HOOKS_CONFIG" "$MOD_SYSCALL_HOOKS_CONFIG" "newfstatat,statx,faccessat2,readlinkat,openat,openat2"
	seed_config_file "$WRITE_OP_POLICY_CONFIG" "$MOD_WRITE_OP_POLICY_CONFIG" "passthrough"
	seed_config_file "$SYMRES_CONFIG" "$MOD_SYMRES_CONFIG" "auto"
	seed_config_file "$AUTO_SCENE_DEBUGFS_CONFIG" "$MOD_AUTO_SCENE_DEBUGFS_CONFIG" "0"
	seed_config_file "$PROC_GUARD_CONFIG" "$MOD_PROC_GUARD_CONFIG" "0"
	seed_config_file "$CLOCK_GUARD_CONFIG" "$MOD_CLOCK_GUARD_CONFIG" "0"
	seed_config_file "$CLOCK_GUARD_ACTION_MODE_CONFIG" "$MOD_CLOCK_GUARD_ACTION_MODE_CONFIG" "freeze"
	seed_config_file "$CLOCK_GUARD_DENY_MODE_CONFIG" "$MOD_CLOCK_GUARD_DENY_MODE_CONFIG" "einval"
	seed_config_file "$CLOCK_GUARD_TARGET_COMMS_CONFIG" "$MOD_CLOCK_GUARD_TARGET_COMMS_CONFIG" "keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox"
	seed_config_file "$CLOCK_GUARD_HIDE_SYSFS_CONFIG" "$MOD_CLOCK_GUARD_HIDE_SYSFS_CONFIG" "1"
	# Don't change the config's existence while an explicit apply is staging
	# its first ruleset. The WebUI owns the final atomic rename in that case.
	if [ -z "${PATHMASK_PROFILE_REQUEST:-}" ]; then
		seed_config_file "$APP_PROFILES_CONFIG" "$MOD_APP_PROFILES_CONFIG" ""
	fi
	# Fresh installs start directly in V2 per-app blacklist mode with an empty
	# app list and empty independent global/allow configs.
	if [ "$IS_FRESH_INSTALL" = "1" ] && [ -z "$RULE_MODE_REQUEST" ]; then
		for EMPTY_CONF in "$GLOBAL_CONFIG_PATH" "$ALLOW_CONFIG_PATH"; do
			: > "$EMPTY_CONF.tmp" && chmod 0600 "$EMPTY_CONF.tmp" && mv -f "$EMPTY_CONF.tmp" "$EMPTY_CONF"
		done
		for HIDE_CONF in "$GLOBAL_HIDE_DIRENTS_CONFIG" "$ALLOW_HIDE_DIRENTS_CONFIG"; do
			printf '1\n' > "$HIDE_CONF.tmp" && chmod 0600 "$HIDE_CONF.tmp" && mv -f "$HIDE_CONF.tmp" "$HIDE_CONF"
		done
		printf 'deny\n' > "$RULE_MODE_CONFIG.tmp" && chmod 0600 "$RULE_MODE_CONFIG.tmp" &&
			mv -f "$RULE_MODE_CONFIG.tmp" "$RULE_MODE_CONFIG"
		log_i "fresh install initialized to rule_mode=deny (empty per-app list)"
	fi

	# Existing installs from v2.2.8 - v2.3.1 shipped enable_syscall_hooks=0
	# as a defensive default (Holmes 04 mitigation pre-bisect). Now that the
	# bisect localised the problem to a single syscall (faccessat) and the
	# new syscall_hooks.conf already excludes it, the safer behaviour is
	# to enable the fallback by default. Migrate only the unmodified
	# defaults when upgrading from configs that predate syscall_hooks.conf.
	# Once syscall_hooks.conf exists, "0" is a deliberate WebUI master-toggle
	# choice and must not be auto-migrated back to 1 during hot reload.
	#   "0" / "0\n" hashes from the v2.2.8 - v2.3.1 default file.
	if [ "$HAD_SYSCALL_HOOKS_CONFIG" = "0" ]; then
		migrate_known_default \
			"$ENABLE_SYSCALL_HOOKS_CONFIG" \
			"$MOD_ENABLE_SYSCALL_HOOKS_CONFIG" \
			"b6589fc6ab0dc82cf12099d1c2d40ab994e8410c,09d2af8dd22201dd8d48e5dcfcaed281ff9422c7"
	fi
}

add_target_path() {
	CANDIDATE_PATH="$1"

	if [ -z "$CANDIDATE_PATH" ]; then
		return
	fi

	# Dedup: skip if this exact literal path is already in the list. Two
	# different glob patterns can resolve to the same parent dir (e.g.
	# `dir:/dev/???/marker-a` and `dir:/dev/???/marker-b` both yielding
	# `/dev/<hash>`), and the kernel's MAX_HIDE_TARGETS is finite, so we
	# don't want to burn slots on duplicates.
	case ",$TARGET_PATHS," in
		*,"$CANDIDATE_PATH",*)
			return
			;;
	esac

	if [ -z "$TARGET_PATHS" ]; then
		TARGET_PATHS="$CANDIDATE_PATH"
	else
		TARGET_PATHS="$TARGET_PATHS,$CANDIDATE_PATH"
	fi
}

# Discover the complete debugfs mount path used by recent Scene versions.
# Names below /dev are random on every boot, so identify the mount by both
# filesystem type and SELinux context. Only paths visible in our own mount
# namespace are usable: module init resolves targets in the insmod caller's
# namespace through kern_path().
discover_scene_debugfs() {
	SCENE_DEBUGFS_PATHS=""
	SCENE_DEBUGFS_COUNT=0
	SCENE_DEBUGFS_STATUS=not-found
	SCENE_DEBUGFS_SEEN=","

	[ "$AUTO_SCENE_DEBUGFS" = "1" ] || {
		SCENE_DEBUGFS_STATUS=disabled
		return 1
	}
	[ "$SCENE_PACKAGE_STATUS" != "absent" ] || {
		SCENE_DEBUGFS_STATUS=no-package
		return 1
	}
	[ -r /proc/self/mountinfo ] || {
		SCENE_DEBUGFS_STATUS=error
		return 1
	}

	while IFS= read -r MOUNT_LINE || [ -n "$MOUNT_LINE" ]; do
		case "$MOUNT_LINE" in
			*' - '*) ;;
			*) continue ;;
		esac

		MOUNT_LEFT="${MOUNT_LINE%% - *}"
		MOUNT_RIGHT="${MOUNT_LINE#* - }"
		set -- $MOUNT_LEFT
		[ "$#" -ge 5 ] || continue
		MOUNT_POINT="$5"
		set -- $MOUNT_RIGHT
		[ "$#" -ge 1 ] || continue
		[ "$1" = "debugfs" ] || continue

		case "$MOUNT_POINT" in
			/dev/*) ;;
			*) continue ;;
		esac
		case "$MOUNT_POINT" in
			*'..'*|*','*|*' '*|*\\*) continue ;;
		esac
		[ "${#MOUNT_POINT}" -lt 256 ] || continue
		[ -e "$MOUNT_POINT" ] || continue

		MOUNT_CONTEXT="$(stat -c '%C' "$MOUNT_POINT" 2>/dev/null | head -n 1 | tr -d '\r')"
		[ "$MOUNT_CONTEXT" = "u:object_r:debugfs:s0" ] || continue
		case "$SCENE_DEBUGFS_SEEN" in
			*,"$MOUNT_POINT",*) continue ;;
		esac
		SCENE_DEBUGFS_SEEN="$SCENE_DEBUGFS_SEEN$MOUNT_POINT,"

		add_target_path "$MOUNT_POINT"
		log_i "auto-discovered Scene debugfs mount: $MOUNT_POINT"
		if [ -z "$SCENE_DEBUGFS_PATHS" ]; then
			SCENE_DEBUGFS_PATHS="$MOUNT_POINT"
		else
			SCENE_DEBUGFS_PATHS="$SCENE_DEBUGFS_PATHS
$MOUNT_POINT"
		fi
		SCENE_DEBUGFS_COUNT=$((SCENE_DEBUGFS_COUNT + 1))
		if [ "$SCENE_DEBUGFS_COUNT" -ge 8 ]; then
			log_i "Scene debugfs discovery reached safety limit (8 mounts)"
			break
		fi
	done < /proc/self/mountinfo

	if [ "$SCENE_DEBUGFS_COUNT" -gt 0 ]; then
		SCENE_DEBUGFS_STATUS=found
		return 0
	fi
	return 1
}

start_scene_debugfs_watcher() {
	APPLIED_ENABLED="$1"

	[ "$AUTO_SCENE_DEBUGFS" = "1" ] || return
	[ "$SCENE_PACKAGE_STATUS" != "absent" ] || return
	[ "$SCENE_DEBUGFS_COUNT" -eq 0 ] || return
	[ -f "$SCENE_WATCH_SCRIPT" ] || {
		log_i "Scene debugfs late watcher is missing: $SCENE_WATCH_SCRIPT"
		return
	}
	[ "${PATHMASK_SCENE_WATCH_RELOAD:-0}" != "1" ] || return

	write_scene_debugfs_state "late-watching" "$APPLIED_ENABLED" "initial scan found no mount; detached background watcher starting"
	(
		unset PATHMASK_RULE_MODE_REQUEST PATHMASK_PROFILE_REQUEST PATHMASK_APP_PROFILES_STAGE PATHMASK_TARGET_PATHS_STAGE
		unset PATHMASK_REQUIRE_RELOAD_RECEIPT PATHMASK_RESET_FAIL_GUARD PATHMASK_IGNORE_FAIL_GUARD
		export PATHMASK_SCENE_APPLIED="$APPLIED_ENABLED"
		if command -v setsid >/dev/null 2>&1; then
			exec setsid sh "$SCENE_WATCH_SCRIPT"
		fi
		exec sh "$SCENE_WATCH_SCRIPT"
	) </dev/null >/dev/null 2>&1 &
	SCENE_WATCH_STARTED=1
	log_i "started Scene debugfs late watcher pid=$!"
}

# Configured raw lines (one per line of target_path.conf, unexpanded).
# Wait/insmod logic re-expands these on every loop so newly-appeared
# Scene-style /dev/<hash>/... paths get picked up between boot phases.
TARGET_RAW_LINES=""

add_target_raw_line() {
	RAW_LINE="$1"

	[ -z "$RAW_LINE" ] && return

	if [ -z "$TARGET_RAW_LINES" ]; then
		TARGET_RAW_LINES="$RAW_LINE"
	else
		TARGET_RAW_LINES="$TARGET_RAW_LINES
$RAW_LINE"
	fi
}

# Strip an optional `any:<group>:` prefix from a raw config line.
# Sets the global GROUP_ID to the group name (or empty for ungrouped
# lines) and prints the remainder. Used by is_glob_line(),
# expand_target_line(), and the wait/probe helpers so the rest of
# the code never has to think about the prefix.
#
# Group semantics: every ungrouped line must resolve on its own; a
# group is satisfied if *any* line bearing the same `any:<group>:`
# prefix resolves. The boot wait completes the moment all ungrouped
# lines exist AND every group has at least one member resolving.
# This lets the bundled defaults ship with two Scene targets
# (8.x literal /dev/scene + 9.3+ glob dir:/dev/???/scene_mode_category)
# joined into one OR group, so a device running either Scene version
# (or neither) doesn't burn the wait timeout on the missing one.
strip_group_prefix() {
	IN="$1"
	GROUP_ID=""
	case "$IN" in
		any:*:*)
			REST="${IN#any:}"
			GROUP_ID="${REST%%:*}"
			REST="${REST#*:}"
			printf '%s' "$REST"
			return
			;;
	esac
	printf '%s' "$IN"
}

# Returns 0 if the raw config line is a glob (contains the `???` marker
# or any of the standard shell glob metachars `?` `*` `[`), 1 otherwise.
# We accept `???` as a user-friendly synonym for `*` (matches any single
# path segment) because shell `*` in path context still doesn't cross
# `/`, and a literal `*` in a config file looks alarming. See
# expand_target_line() for the substitution.
is_glob_line() {
	LINE="$1"
	# Strip optional `any:<group>:` first, then `dir:`, before
	# detecting glob metachars.
	LINE="$(strip_group_prefix "$LINE")"
	case "$LINE" in
		dir:*) LINE="${LINE#dir:}" ;;
	esac
	case "$LINE" in
		*'???'*|*'*'*|*'?'*|*'['*) return 0 ;;
	esac
	return 1
}

# Expand a single raw config line into one or more literal paths and
# add each to TARGET_PATHS. Recognises:
#   - `dir:` prefix → emit the parent directory of each match
#   - `???`         → replaced with `*` (any non-`/` characters)
#   - shell `?`/`*`/`[abc]` → forwarded to shell glob unchanged
# A line without any glob markers is treated as a literal path. Glob
# lines that match nothing are silently skipped (this is normal: the
# bundled Scene 9.3.0 default doesn't match on devices without Scene).
expand_target_line() {
	RAW="$1"
	USE_PARENT=0

	# Strip optional `any:<group>:` first; the group prefix exists
	# only for the boot-time wait grouping and is invisible to the
	# kernel (the kernel hides paths regardless of which OR group
	# they belonged to in the conf).
	RAW="$(strip_group_prefix "$RAW")"

	case "$RAW" in
		dir:*)
			USE_PARENT=1
			RAW="${RAW#dir:}"
			;;
	esac

	[ -z "$RAW" ] && return

	# Translate the friendly `???` marker into the shell-glob `*`. We do
	# this via parameter substitution rather than `sed` so it works in
	# the early boot environment where /system/bin/sed is not yet
	# guaranteed to be on PATH (depends on init order / SELinux phase).
	PATTERN="$RAW"
	while :; do
		case "$PATTERN" in
			*'???'*) PATTERN="${PATTERN%%'???'*}*${PATTERN#*'???'}" ;;
			*) break ;;
		esac
	done

	if is_glob_line "$RAW"; then
		# Use shell pathname expansion. set -- relies on the script not
		# having `set -f` enabled (we don't), and the splitting respects
		# the default IFS for whitespace-free path components.
		# `printf '%s\n'` collapses multiple matches into one-per-line so
		# we can iterate even when paths contain glob chars themselves.
		# shellcheck disable=SC2086
		set -- $PATTERN
		for MATCH in "$@"; do
			# Glob with no matches yields the literal pattern back. Skip
			# anything that still looks like a pattern.
			case "$MATCH" in
				*'*'*|*'?'*|*'['*) continue ;;
			esac
			# Existence guard: glob match doesn't imply readable file
			# (e.g. dangling).
			[ -e "$MATCH" ] || continue
			if [ "$USE_PARENT" = "1" ]; then
				PARENT="${MATCH%/*}"
				[ -z "$PARENT" ] && PARENT="/"
				add_target_path "$PARENT"
			else
				add_target_path "$MATCH"
			fi
		done
	else
		# Literal path. The `dir:` prefix is unusual on a literal path
		# (the user is asking us to hide its parent rather than itself),
		# but we honour it for orthogonality.
		if [ "$USE_PARENT" = "1" ]; then
			PARENT="${PATTERN%/*}"
			[ -z "$PARENT" ] && PARENT="/"
			add_target_path "$PARENT"
		else
			add_target_path "$PATTERN"
		fi
	fi
}

# Re-expand every raw line into TARGET_PATHS from scratch. Called once
# at startup and again on every wait loop so newly-mounted dynamic
# paths (Scene 9.3.0 mounts a randomised /dev/<hash>/debug late in
# boot) get picked up without restarting the boot script.
rebuild_target_paths() {
	TARGET_PATHS=""
	OLD_IFS="$IFS"
	IFS="
"
	for RAW in $TARGET_RAW_LINES; do
		IFS="$OLD_IFS"
		expand_target_line "$RAW"
		IFS="
"
	done
	IFS="$OLD_IFS"
	discover_scene_debugfs || true
}

add_deny_uid() {
	CANDIDATE_UID="$1"

	case "$CANDIDATE_UID" in
		''|*[!0-9]*)
			return
			;;
	esac

	case ",$DENY_UIDS," in
		*,"$CANDIDATE_UID",*)
			return
			;;
	esac

	if [ -z "$DENY_UIDS" ]; then
		DENY_UIDS="$CANDIDATE_UID"
	else
		DENY_UIDS="$DENY_UIDS,$CANDIDATE_UID"
	fi
}

package_to_uid_from_packages_list() {
	PACKAGE_NAME="$1"
	PACKAGES_LIST="/data/system/packages.list"

	[ -f "$PACKAGES_LIST" ] || return

	while IFS= read -r PACKAGE_LINE || [ -n "$PACKAGE_LINE" ]; do
		set -- $PACKAGE_LINE
		[ "$1" = "$PACKAGE_NAME" ] || continue

		case "$2" in
			''|*[!0-9]*)
				return
				;;
			*)
				printf '%s\n' "$2"
				return
				;;
		esac
	done < "$PACKAGES_LIST"
}

package_to_uid_from_data_dir() {
	PACKAGE_NAME="$1"

	for DATA_DIR in "/data/user/0/$PACKAGE_NAME" "/data/data/$PACKAGE_NAME"; do
		[ -d "$DATA_DIR" ] || continue

		DATA_UID="$(stat -c '%u' "$DATA_DIR" 2>/dev/null || true)"
		case "$DATA_UID" in
			''|*[!0-9]*)
				;;
			*)
				printf '%s\n' "$DATA_UID"
				return
				;;
		esac

		DATA_LINE="$(ls -ldn "$DATA_DIR" 2>/dev/null || true)"
		set -- $DATA_LINE
		case "$3" in
			''|*[!0-9]*)
				;;
			*)
				printf '%s\n' "$3"
				return
				;;
		esac
	done
}

package_to_uid_from_pm() {
	PACKAGE_NAME="$1"
	# stdin is /dev/null so a caller's config-file descriptor cannot reach
	# the package service; with one inherited these calls fail outright.
	PACKAGE_LINES="$(
		cmd package list packages --user 0 -U "$PACKAGE_NAME" 2>/dev/null < /dev/null || true
		pm list packages --user 0 -U "$PACKAGE_NAME" 2>/dev/null < /dev/null || true
		cmd package list packages -U "$PACKAGE_NAME" 2>/dev/null < /dev/null || true
		pm list packages -U "$PACKAGE_NAME" 2>/dev/null < /dev/null || true
	)"

	printf '%s\n' "$PACKAGE_LINES" |
	while IFS= read -r PACKAGE_LINE; do
		case "$PACKAGE_LINE" in
			package:*" uid:"*)
				;;
			*)
				continue
				;;
		esac

		LINE_PKG="${PACKAGE_LINE#package:}"
		LINE_PKG="${LINE_PKG%% uid:*}"
		LINE_UID="${PACKAGE_LINE##* uid:}"
		LINE_UID="${LINE_UID%% *}"

		if [ "$LINE_PKG" = "$PACKAGE_NAME" ] &&
		   [ "$LINE_UID" != "$PACKAGE_LINE" ]; then
			printf '%s\n' "$LINE_UID"
			break
		fi
	done
}

package_to_uid() {
	RESOLVED_PACKAGE_UID="$(package_to_uid_from_packages_list "$1" | head -n 1)"
	if [ -n "$RESOLVED_PACKAGE_UID" ]; then
		printf '%s\n' "$RESOLVED_PACKAGE_UID"
		return
	fi

	RESOLVED_PACKAGE_UID="$(package_to_uid_from_pm "$1" | head -n 1)"
	if [ -n "$RESOLVED_PACKAGE_UID" ]; then
		printf '%s\n' "$RESOLVED_PACKAGE_UID"
		return
	fi

	package_to_uid_from_data_dir "$1" | head -n 1
}

# The compiler works in a private directory; it never modifies the source.
. "$MODDIR/app-profiles.sh" || exit 1

PROFILE_WORK=""
PROFILE_REQUEST=${PATHMASK_PROFILE_REQUEST:-}
PROFILE_MODE=0
PROFILE_FAILURE=""
APP_PROFILE_COUNT=0

profile_cleanup() {
	[ -n "$PROFILE_WORK" ] || return 0
	rm -f "$PROFILE_WORK/input" "$PROFILE_WORK/requests" "$PROFILE_WORK/raw-rules" \
		"$PROFILE_WORK/rules" "$PROFILE_WORK/groups-seen" "$PROFILE_WORK/groups-ok" \
		"$PROFILE_WORK/missing" "$PROFILE_WORK/missing.dedup" "$PROFILE_WORK/missing-groups" \
		"$PROFILE_WORK/glob-hit" "$PROFILE_WORK/glob-miss" \
		"$PROFILE_WORK/parse-diag" "$PROFILE_WORK/warnings" \
		"$PROFILE_WORK"/user-* 2>/dev/null || true
	rmdir "$PROFILE_WORK" 2>/dev/null || true
	PROFILE_WORK=""
}

profile_compile() {
	profile_cleanup
	APP_PROFILE_ERROR="cannot create a private profile workspace"
	mkdir -p "$PERSIST_DIR" || return 1
	PROFILE_WORK=$(umask 077; mktemp -d "$PERSIST_DIR/.profile-build.XXXXXX") || return 1
	trap profile_cleanup EXIT
	trap 'profile_cleanup; exit 129' HUP
	trap 'profile_cleanup; exit 130' INT
	trap 'profile_cleanup; exit 143' TERM
	pm_compile_app_profiles "$1" "$PROFILE_WORK" "$2"
}

# Log the configuration lines the compiler ignored and remember them for
# boot_state (profile_ignored=<count> plus the first one).
profile_report_ignored() {
	PROFILE_IGNORED_COUNT=0
	PROFILE_IGNORED_FIRST=""
	[ -s "${APP_PROFILE_WARNINGS:-}" ] || return 0
	while IFS= read -r PROFILE_IGNORED_LINE; do
		PROFILE_IGNORED_COUNT=$((PROFILE_IGNORED_COUNT + 1))
		[ -n "$PROFILE_IGNORED_FIRST" ] || PROFILE_IGNORED_FIRST="$PROFILE_IGNORED_LINE"
		log_w "app profiles: ignored $PROFILE_IGNORED_LINE"
	done < "$APP_PROFILE_WARNINGS"
}

# Log literal paths and any:<group>: groups that still did not exist when
# compiling runtime per-app rules (e.g. wait timeout before storage mount).
profile_report_missing() {
	if [ -s "${APP_PROFILE_MISSING:-}" ]; then
		while IFS= read -r PROFILE_MISSING_LINE; do
			[ -n "$PROFILE_MISSING_LINE" ] || continue
			log_w "app profiles: target still missing for uid ${PROFILE_MISSING_LINE%% *}, skipped: ${PROFILE_MISSING_LINE#* }"
		done < "$APP_PROFILE_MISSING"
	fi
	if [ -s "${APP_PROFILE_MISSING_GROUPS:-}" ]; then
		while IFS= read -r PROFILE_MISSING_GRP; do
			[ -n "$PROFILE_MISSING_GRP" ] || continue
			log_w "app profiles: group '${PROFILE_MISSING_GRP#* }' for ${PROFILE_MISSING_GRP%% *} has no resolving member, skipped"
		done < "$APP_PROFILE_MISSING_GROUPS"
	fi
}

# boot_state lines describing ignored lines, missing paths and kernel-skipped paths.
profile_boot_extra() {
	BOOT_STATE_EXTRA=""
	if [ "${PROFILE_IGNORED_COUNT:-0}" -gt 0 ]; then
		BOOT_STATE_EXTRA="profile_ignored=$PROFILE_IGNORED_COUNT
profile_ignored_first=$PROFILE_IGNORED_FIRST
"
	fi
	if [ -s "${APP_PROFILE_MISSING:-}" ]; then
		while IFS= read -r PROFILE_MISSING_LINE; do
			[ -n "$PROFILE_MISSING_LINE" ] || continue
			log_w "app profiles: target still missing for uid ${PROFILE_MISSING_LINE%% *}, skipped: ${PROFILE_MISSING_LINE#* }"
			BOOT_STATE_EXTRA="${BOOT_STATE_EXTRA}profile_missing=$PROFILE_MISSING_LINE
"
		done < "$APP_PROFILE_MISSING"
	fi
	if [ -s "${APP_PROFILE_MISSING_GROUPS:-}" ]; then
		while IFS= read -r PROFILE_MISSING_GRP; do
			[ -n "$PROFILE_MISSING_GRP" ] || continue
			log_w "app profiles: group '${PROFILE_MISSING_GRP#* }' for ${PROFILE_MISSING_GRP%% *} has no resolving member, skipped"
		done < "$APP_PROFILE_MISSING_GROUPS"
	fi
	[ -n "${APP_PROFILE_SKIPPED:-}" ] || return 0
	PROFILE_SKIPPED_REST="$APP_PROFILE_SKIPPED"
	while [ -n "$PROFILE_SKIPPED_REST" ]; do
		PROFILE_SKIPPED_LINE="${PROFILE_SKIPPED_REST%%
*}"
		case "$PROFILE_SKIPPED_REST" in
			*'
'*) PROFILE_SKIPPED_REST="${PROFILE_SKIPPED_REST#*
}" ;;
			*) PROFILE_SKIPPED_REST="" ;;
		esac
		[ -n "$PROFILE_SKIPPED_LINE" ] || continue
		log_w "app profiles: kernel cannot resolve path for uid ${PROFILE_SKIPPED_LINE%% *}, skipped: ${PROFILE_SKIPPED_LINE#* }"
		BOOT_STATE_EXTRA="${BOOT_STATE_EXTRA}profile_skipped=$PROFILE_SKIPPED_LINE
"
	done
}

profile_fail() {
	log_e "app profiles: $PROFILE_FAILURE"
	write_boot_state "failed-app-profiles" "$PROFILE_FAILURE" ""
	if [ -n "$PROFILE_REQUEST$RULE_MODE_REQUEST" ]; then
		printf 'app profiles: %s\n' "$PROFILE_FAILURE" >&2
	fi
}

profile_ack() {
	if [ -n "$PROFILE_REQUEST" ]; then
		# One line per path the kernel could not resolve and left out.
		if [ -n "${APP_PROFILE_SKIPPED:-}" ]; then
			printf '%s' "$APP_PROFILE_SKIPPED" | sed 's/^/PATHMASK_APP_PROFILES_SKIPPED /'
		fi
		printf 'PATHMASK_APP_PROFILES_OK %s %s\n' "$PROFILE_REQUEST" "$APP_PROFILE_COUNT"
	fi
}

rule_mode_ack() {
	if [ -n "$RULE_MODE_REQUEST" ]; then
		printf 'PATHMASK_RULE_MODE_OK %s\n' "$RULE_MODE"
	fi
}

reload_ack() {
	if [ "$REQUIRE_RELOAD_RECEIPT" = "1" ]; then
		printf 'PATHMASK_RELOAD_OK %s\n' "$1"
	fi
}

skip_without_targets() {
	if [ -n "$PROFILE_FAILURE" ]; then
		profile_fail
		exit 1
	fi
	write_boot_state "$1" "$2" ""
	if [ -n "$PROFILE_REQUEST" ]; then
		# A reload may intentionally clear the last app profile. It is only
		# confirmed as empty if there is no previous table still running.
		if [ "$APP_PROFILE_COUNT" -ne 0 ] || grep -q '^pathmask ' /proc/modules; then
			log_e "could not confirm an empty applied app profile table"
			exit 1
		fi
		profile_ack
	fi
	if [ -n "$RULE_MODE_REQUEST" ] || [ "$REQUIRE_RELOAD_RECEIPT" = 1 ]; then
		# Shared-path modes may wait on Scene's late mount: the detached
		# watcher loads PathMask once it appears, so this is not a failure.
		if [ "$1" = skipped-targets-missing ] && [ "$SCENE_WATCH_STARTED" = 1 ] &&
		   [ "$RULE_MODE" != deny ] && ! grep -q '^pathmask ' /proc/modules; then
			rule_mode_ack
			reload_ack scene-pending
			exit 0
		fi
		# Otherwise only a verified empty managed blacklist may acknowledge no load.
		if [ "$RULE_MODE" != deny ] || [ "$1" != skipped-empty-targets ] ||
		   grep -q '^pathmask ' /proc/modules; then
			printf '%s\n' "$2" >&2
			exit 1
		fi
		rule_mode_ack
		reload_ack empty-blacklist
	fi
	exit 0
}

read_scope_uid_config() {
	UID_CONFIG="$1"
	[ -f "$UID_CONFIG" ] || return

	while IFS= read -r CONFIG_LINE || [ -n "$CONFIG_LINE" ]; do
		CONFIG_LINE="$(printf '%s' "$CONFIG_LINE" | tr -d '\r')"
		case "$CONFIG_LINE" in
			''|\#*)
				continue
				;;
		esac
		OLD_IFS="$IFS"
		IFS=","
		for UID_ITEM in $CONFIG_LINE; do
			IFS="$OLD_IFS"
			UID_ITEM="$(printf '%s' "$UID_ITEM" | tr -d ' ')"
			add_deny_uid "$UID_ITEM"
			IFS=","
		done
		IFS="$OLD_IFS"
	done < "$UID_CONFIG"
}

read_scope_package_config() {
	PACKAGE_CONFIG="$1"
	QUIET="$2"
	UNRESOLVED_PACKAGES=0
	[ -f "$PACKAGE_CONFIG" ] || return

	while IFS= read -r CONFIG_LINE || [ -n "$CONFIG_LINE" ]; do
		CONFIG_LINE="$(printf '%s' "$CONFIG_LINE" | tr -d '\r ')"
		case "$CONFIG_LINE" in
			''|\#*)
				continue
				;;
		esac
		PACKAGE_UID="$(package_to_uid "$CONFIG_LINE" | head -n 1)"
		if [ -n "$PACKAGE_UID" ]; then
			add_deny_uid "$PACKAGE_UID"
			[ "$QUIET" = "1" ] || log_i "resolved $CONFIG_LINE uid=$PACKAGE_UID"
		else
			UNRESOLVED_PACKAGES=$((UNRESOLVED_PACKAGES + 1))
			[ "$QUIET" = "1" ] || log_i "could not resolve package UID: $CONFIG_LINE"
		fi
	done < "$PACKAGE_CONFIG"
}

read_deny_uid_config() {
	read_scope_uid_config "$DENY_UIDS_CONFIG"
}

read_deny_package_config() {
	read_scope_package_config "$DENY_PACKAGES_CONFIG" "$1"
}

read_active_uid_config() {
	if [ "$SCOPE_MODE" = "allow" ]; then
		read_scope_uid_config "$ALLOW_SYSTEM_UIDS_CONFIG"
		read_scope_uid_config "$ALLOW_UIDS_CONFIG"
	else
		read_scope_uid_config "$DENY_UIDS_CONFIG"
	fi
}

read_active_package_config() {
	if [ "$SCOPE_MODE" = "allow" ]; then
		read_scope_package_config "$ALLOW_PACKAGES_CONFIG" "$1"
	else
		read_scope_package_config "$DENY_PACKAGES_CONFIG" "$1"
	fi
}

any_target_exists() {
	OLD_IFS="$IFS"
	IFS=","
	for TARGET_ITEM in $TARGET_PATHS; do
		IFS="$OLD_IFS"
		if [ -e "$TARGET_ITEM" ]; then
			return 0
		fi
		IFS=","
	done
	IFS="$OLD_IFS"
	return 1
}

# Probe a single raw config line: returns 0 if it currently resolves
# to at least one existing path, 1 otherwise. Handles all three
# layers in order: any:<group>: prefix stripping, dir: prefix
# stripping, and ??? -> * + shell glob expansion. For glob lines
# we count "at least one match exists" as resolved; for literal
# lines a plain `[ -e ]` is enough.
raw_line_resolves() {
	IN="$1"
	IN="$(strip_group_prefix "$IN")"
	case "$IN" in
		dir:*) IN="${IN#dir:}" ;;
	esac

	# Translate ??? -> * via parameter substitution (no sed
	# dependency at boot, same as expand_target_line).
	PROBE="$IN"
	while :; do
		case "$PROBE" in
			*'???'*) PROBE="${PROBE%%'???'*}*${PROBE#*'???'}" ;;
			*) break ;;
		esac
	done

	case "$PROBE" in
		*'*'*|*'?'*|*'['*)
			# Glob form: probe resolves iff the first iteration
			# of the for-loop sees an existing path. Without
			# nullglob we have to short-circuit manually because
			# an empty match returns the literal pattern.
			# shellcheck disable=SC2086
			set -- $PROBE
			for M in "$@"; do
				case "$M" in
					*'*'*|*'?'*|*'['*) continue ;;
				esac
				[ -e "$M" ] && return 0
			done
			return 1
			;;
		*)
			[ -e "$PROBE" ] && return 0
			return 1
			;;
	esac
}

# all_literal_targets_exist: every ungrouped raw line must resolve,
# AND every distinct any:<group>: must have at least one member that
# resolves. Glob lines that match nothing are skipped only if they
# are *grouped* (a glob line outside a group still must match -- the
# user explicitly asked for it, no fallback).
#
# Loop runs entirely against TARGET_RAW_LINES so we re-check every
# wait iteration; this catches Scene mounting its randomised
# /dev/<hash>/debug late in boot without us having to keep state.
all_literal_targets_exist() {
	# A group is "satisfied" when at least one member resolves.
	# We track this in a comma-separated allowlist: SATISFIED_GROUPS.
	# Two passes: first collect the set of unsatisfied groups (any
	# group with zero resolving members), then verify every
	# ungrouped line. This avoids backtracking and keeps the cost
	# linear in the conf size.
	SATISFIED_GROUPS=","
	SEEN_GROUPS=","
	OLD_IFS="$IFS"
	IFS="
"

	# Pass 1: scan grouped lines, mark groups satisfied as soon as
	# any member resolves.
	for RAW in $TARGET_RAW_LINES; do
		IFS="$OLD_IFS"
		case "$RAW" in
			any:*:*)
				REST="${RAW#any:}"
				GID="${REST%%:*}"
				case ",$SEEN_GROUPS" in
					*",$GID,"*) ;;
					*) SEEN_GROUPS="$SEEN_GROUPS$GID," ;;
				esac
				case ",$SATISFIED_GROUPS" in
					*",$GID,"*)
						# This group already has a member that
						# resolved; skip the rest of its members.
						;;
					*)
						if raw_line_resolves "$RAW"; then
							SATISFIED_GROUPS="$SATISFIED_GROUPS$GID,"
						fi
						;;
				esac
				;;
		esac
		IFS="
"
	done

	# Any group seen but never satisfied means the wait must
	# continue.
	IFS=","
	for GID in ${SEEN_GROUPS#,}; do
		IFS="$OLD_IFS"
		[ -z "$GID" ] && continue
		case ",$SATISFIED_GROUPS" in
			*",$GID,"*) ;;
			*)
				IFS="$OLD_IFS"
				return 1
				;;
		esac
		IFS=","
	done
	IFS="
"

	# Pass 2: every ungrouped raw line must resolve.
	for RAW in $TARGET_RAW_LINES; do
		IFS="$OLD_IFS"
		case "$RAW" in
			any:*:*)
				IFS="
"
				continue
				;;
		esac
		# Glob lines outside a group: still must match (user-asked,
		# no fallback). This preserves the v2.2.8 behaviour for
		# top-level glob lines like a manually added
		# /dev/proc-???/something line.
		if is_glob_line "$RAW"; then
			IFS="
"
			continue
		fi
		if ! raw_line_resolves "$RAW"; then
			IFS="$OLD_IFS"
			return 1
		fi
		IFS="
"
	done
	IFS="$OLD_IFS"
	return 0
}

log_missing_targets() {
	# Walk every raw line. For grouped lines we report once per
	# group ("group <gid> currently has no satisfying member") only
	# if the group has zero resolving members. Ungrouped glob lines
	# log "glob line currently has no matches"; ungrouped literal
	# lines log "literal target still missing".
	GROUP_DONE=","
	OLD_IFS="$IFS"
	IFS="
"
	for RAW in $TARGET_RAW_LINES; do
		IFS="$OLD_IFS"
		case "$RAW" in
			any:*:*)
				REST="${RAW#any:}"
				GID="${REST%%:*}"
				case ",$GROUP_DONE" in
					*",$GID,"*)
						# Already reported for this group, skip.
						IFS="
"
						continue
						;;
				esac
				# Re-scan all members of this group; if at least one
				# resolves, the group is satisfied (no log). Else log
				# once with a brief description of the group's lines.
				ANY_OK=0
				IFS="
"
				for INNER in $TARGET_RAW_LINES; do
					IFS="$OLD_IFS"
					case "$INNER" in
						any:"$GID":*)
							if raw_line_resolves "$INNER"; then
								ANY_OK=1
								break
							fi
							;;
					esac
					IFS="
"
				done
				IFS="$OLD_IFS"
				if [ "$ANY_OK" = "0" ]; then
					log_i "group '$GID' currently has no resolving member, kernel will not see this group's targets until one appears"
				fi
				GROUP_DONE="$GROUP_DONE$GID,"
				;;
			*)
				if is_glob_line "$RAW"; then
					if ! raw_line_resolves "$RAW"; then
						log_i "glob line currently has no matches: $RAW"
					fi
				else
					PROBE="$RAW"
					case "$PROBE" in
						dir:*) PROBE="${PROBE#dir:}" ;;
					esac
					if [ ! -e "$PROBE" ]; then
						log_i "literal target still missing, kernel will skip: $PROBE"
					fi
				fi
				;;
		esac
		IFS="
"
	done
	IFS="$OLD_IFS"
}

wait_for_targets() {
	END="$1"

	write_boot_state "waiting-targets" "$TARGET_RAW_LINES" "$END"
	if [ "$AUTO_SCENE_DEBUGFS" = "1" ]; then
		write_scene_debugfs_state "waiting" "0" "waiting for /dev debugfs mount"
	fi

	while :; do
		# Re-expand every iteration so a Scene boot that mounts the
		# randomised /dev/<hash>/debug late in boot is picked up as
		# soon as it appears, without having to wait for the literal
		# /dev/scene fallback to also resolve.
		rebuild_target_paths
		STATIC_TARGETS_READY=0
		ANY_TARGET_READY=0
		all_literal_targets_exist && STATIC_TARGETS_READY=1
		any_target_exists && ANY_TARGET_READY=1
		# Scene auto-discovery is additive. When another required target is
		# already usable, do not hold the foreground service open waiting for
		# Scene's late boot mount; load now and let the detached watcher add it.
		# If Scene is the only possible target, ANY_TARGET_READY stays zero and
		# the existing shared deadline still protects the auto-only setup.
		if [ "$STATIC_TARGETS_READY" = "1" ] && [ "$ANY_TARGET_READY" = "1" ]; then
			if [ "$AUTO_SCENE_DEBUGFS" = "1" ]; then
				if [ "$SCENE_DEBUGFS_COUNT" -gt 0 ]; then
					write_scene_debugfs_state "found" "0" "discovered $SCENE_DEBUGFS_COUNT matching mount(s)"
				elif [ "$SCENE_PACKAGE_STATUS" = "absent" ]; then
					write_scene_debugfs_state "no-package" "0" "$SCENE_PACKAGE is not installed; discovery skipped"
				else
					write_scene_debugfs_state "not-found" "0" "initial scan found no mount; loading other targets without waiting"
				fi
			fi
			return 0
		fi
		NOW="$(date +%s 2>/dev/null || echo 0)"
		[ "$NOW" -ge "$END" ] && break
		sleep 1
	done

	# Final expansion before deciding what to load.
	rebuild_target_paths
	log_missing_targets
	if [ "$AUTO_SCENE_DEBUGFS" = "1" ]; then
		if [ "$SCENE_DEBUGFS_COUNT" -gt 0 ]; then
			write_scene_debugfs_state "found" "0" "discovered $SCENE_DEBUGFS_COUNT matching mount(s)"
		else
			write_scene_debugfs_state "$SCENE_DEBUGFS_STATUS" "0" "no matching /dev debugfs mount before timeout"
			log_i "Scene debugfs auto-discovery found no matching mount before timeout"
		fi
	fi
	# The kernel is happy to load with a partial target set; only bail
	# if literally nothing exists at all.
	any_target_exists
}

wait_for_scope_packages() {
	END="$1"

	write_boot_state "waiting-packages" "" "$END"

	while :; do
		DENY_UIDS=""
		read_active_uid_config
		read_active_package_config 1
		if [ "$UNRESOLVED_PACKAGES" -eq 0 ]; then
			read_active_package_config 0
			return 0
		fi
		NOW="$(date +%s 2>/dev/null || echo 0)"
		[ "$NOW" -ge "$END" ] && break
		sleep 1
	done

	DENY_UIDS=""
	read_active_uid_config
	read_active_package_config 0
}

procguard_enabled() {
	[ "$(head -n 1 "$PROC_GUARD_CONFIG" 2>/dev/null | tr -d '\r ')" = "1" ]
}

load_procguard() {
	grep -q '^procguard ' /proc/modules 2>/dev/null && return 0
	[ -f "$PROC_GUARD_KO_PATH" ] || return 1
	insmod "$PROC_GUARD_KO_PATH" || return 1
	grep -q '^procguard ' /proc/modules 2>/dev/null || return 1
	log_i "loaded $PROC_GUARD_KO_PATH"
	return 0
}

apply_procguard() {
	if procguard_enabled; then
		if ! load_procguard; then
			printf 'procguard did not load\n' >&2
			return 1
		fi
		if clockguard_enabled && clockguard_hide_sysfs_enabled &&
		   grep -q '^clockguard ' /proc/modules 2>/dev/null &&
		   grep -q '^pathmask ' /proc/modules 2>/dev/null; then
			pathmask_app_hide_write "$(clockguard_hide_paths)" 2>/dev/null || true
		fi
		printf 'PATHMASK_PROCGUARD_OK enabled\n'
	else
		if clockguard_enabled && clockguard_hide_sysfs_enabled &&
		   grep -q '^clockguard ' /proc/modules 2>/dev/null &&
		   grep -q '^pathmask ' /proc/modules 2>/dev/null; then
			pathmask_app_hide_write "/sys/module/clockguard,/sys/module/pathmask" 2>/dev/null || true
		fi
		if grep -q '^procguard ' /proc/modules 2>/dev/null; then
			rmmod procguard || return 1
		fi
		if grep -q '^procguard ' /proc/modules 2>/dev/null; then
			printf 'procguard is still loaded\n' >&2
			return 1
		fi
		printf 'PATHMASK_PROCGUARD_OK disabled\n'
	fi
}

clockguard_enabled() {
	[ "$(head -n 1 "$CLOCK_GUARD_CONFIG" 2>/dev/null | tr -d '\r ')" = "1" ]
}

# Default-on companion hardening.  Missing files mean the new default (1), so
# upgrades get the protection without rewriting any existing path rules.
clockguard_hide_sysfs_enabled() {
	_cg_hide="$(head -n 1 "$CLOCK_GUARD_HIDE_SYSFS_CONFIG" 2>/dev/null | tr -d '\r ')"
	case "$_cg_hide" in
		0|false|False|no|No) return 1 ;;
		*) return 0 ;;
	esac
}

clockguard_hide_paths() {
	_cg_paths="/sys/module/clockguard,/sys/module/pathmask"
	if grep -q '^procguard ' /proc/modules 2>/dev/null; then
		_cg_paths="$_cg_paths,/sys/module/procguard"
	fi
	printf '%s\n' "$_cg_paths"
}

# Write and verify the independent app-class path in pathmask.  Clearing is
# allowed on older pathmask builds (they cannot have the rule); setting is not.
pathmask_app_hide_write() {
	_pm_hide_value="$1"
	CLOCKGUARD_HIDE_DEGRADED=0
	if ! grep -q '^pathmask ' /proc/modules 2>/dev/null; then
		[ -z "$_pm_hide_value" ] && return 0
		return 1
	fi
	if [ ! -w /sys/module/pathmask/parameters/app_hide_path ]; then
		[ -z "$_pm_hide_value" ] && return 0
		return 1
	fi
	printf '%s\n' "$_pm_hide_value" > /sys/module/pathmask/parameters/app_hide_path 2>/dev/null || return 1
	if [ -n "$_pm_hide_value" ]; then
		[ -r /sys/module/pathmask/parameters/app_hide_resolved ] || return 1
		[ "$(cat /sys/module/pathmask/parameters/app_hide_resolved 2>/dev/null)" = "1" ] || return 1
		# Hiding still works without the notifier, but a root-directed rmmod
		# then cannot clear the inode rule automatically.  Never present that
		# degraded state as the fully confirmed configuration.
		if [ ! -r /sys/module/pathmask/parameters/app_hide_notifier ] ||
		   [ "$(cat /sys/module/pathmask/parameters/app_hide_notifier 2>/dev/null)" != "1" ]; then
			CLOCKGUARD_HIDE_DEGRADED=1
			log_w "ClockGuard sysfs hide is active, but direct-rmmod auto-cleanup is unavailable"
		fi
	fi
	return 0
}

clockguard_action_mode() {
	_cg_action="$(head -n 1 "$CLOCK_GUARD_ACTION_MODE_CONFIG" 2>/dev/null | tr -d '\r ')"
	case "$_cg_action" in
		block) printf 'block\n' ;;
		*) printf 'freeze\n' ;;
	esac
}

clockguard_deny_mode() {
	_cg_mode="$(head -n 1 "$CLOCK_GUARD_DENY_MODE_CONFIG" 2>/dev/null | tr -d '\r ')"
	case "$_cg_mode" in
		eperm) printf 'eperm\n' ;;
		*) printf 'einval\n' ;;
	esac
}

clockguard_target_comms() {
	if [ ! -f "$CLOCK_GUARD_TARGET_COMMS_CONFIG" ]; then
		printf 'keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox\n'
		return 0
	fi
	awk '
		{ sub(/\r$/, ""); gsub(/^[ \t]+|[ \t]+$/, "") }
		$0 == "" || /^#/ { next }
		{ out = (out == "" ? $0 : out "," $0) }
		END { print out }
	' "$CLOCK_GUARD_TARGET_COMMS_CONFIG" 2>/dev/null
}

read_symres_mode() {
	SYMRES=auto
	if [ -f "$SYMRES_CONFIG" ]; then
		SYMRES="$(head -n 1 "$SYMRES_CONFIG" | tr -d '\r ')"
	fi
	case "$SYMRES" in
		auto|kallrecon|probe) ;;
		*)
			log_i "unsupported symres=$SYMRES, fallback to auto"
			SYMRES=auto
			;;
	esac
}

load_clockguard() {
	_cg_action="$(clockguard_action_mode)"
	_cg_mode="$(clockguard_deny_mode)"
	_cg_comms="$(clockguard_target_comms)"
	read_symres_mode
	_cg_symres="$SYMRES"
	if grep -q '^clockguard ' /proc/modules 2>/dev/null; then
		if [ -w /sys/module/clockguard/parameters/action_mode ]; then
			printf '%s\n' "$_cg_action" > /sys/module/clockguard/parameters/action_mode 2>/dev/null || return 1
		fi
		if [ -w /sys/module/clockguard/parameters/deny_mode ]; then
			printf '%s\n' "$_cg_mode" > /sys/module/clockguard/parameters/deny_mode 2>/dev/null || return 1
		fi
		if [ -w /sys/module/clockguard/parameters/target_comms ]; then
			printf '%s\n' "$_cg_comms" > /sys/module/clockguard/parameters/target_comms 2>/dev/null || return 1
		fi
		if [ -w /sys/module/clockguard/parameters/block_cross_proc ]; then
			printf '1\n' > /sys/module/clockguard/parameters/block_cross_proc 2>/dev/null || true
		fi
		return 0
	fi
	[ -f "$CLOCK_GUARD_KO_PATH" ] || return 1
	insmod "$CLOCK_GUARD_KO_PATH" action_mode="$_cg_action" deny_mode="$_cg_mode" target_comms="$_cg_comms" symres="$_cg_symres" || return 1
	grep -q '^clockguard ' /proc/modules 2>/dev/null || return 1
	log_i "loaded $CLOCK_GUARD_KO_PATH action_mode=$_cg_action deny_mode=$_cg_mode symres=$_cg_symres"
	return 0
}

# Load pathmask through the normal boot/reload route when ClockGuard is
# enabled while no pathmask instance exists.  This is only for the empty/no-
# pathmask case; ordinary hot toggles use the runtime parameter below and do
# not tear down probes or reset their statistics.
reload_pathmask_for_clockguard() {
	(
		unset PATHMASK_RULE_MODE_REQUEST PATHMASK_PROFILE_REQUEST
		unset PATHMASK_APP_PROFILES_STAGE PATHMASK_TARGET_PATHS_STAGE
		unset PATHMASK_SCENE_WATCH_RELOAD
		PATHMASK_REQUIRE_RELOAD_RECEIPT=1 PATHMASK_RESET_FAIL_GUARD=1 \
		PATHMASK_IGNORE_FAIL_GUARD=1 PATHMASK_CLOCKGUARD_SYNC=1 \
		PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=5 \
		sh "$MODDIR/service.sh"
	)
}

apply_clockguard() {
	if clockguard_enabled; then
		if ! load_clockguard; then
			printf 'clockguard did not load\n' >&2
			return 1
		fi
		if clockguard_hide_sysfs_enabled; then
			if ! grep -q '^pathmask ' /proc/modules 2>/dev/null; then
				if [ -f "$BOOT_STATE_PATH" ] &&
				   grep -q '^state=paused$' "$BOOT_STATE_PATH" 2>/dev/null; then
					log_w "PathMask is paused; deferring ClockGuard sysfs hide until resume"
					printf 'PATHMASK_CLOCKGUARD_OK enabled %s %s\n' "$(clockguard_action_mode)" "$(clockguard_deny_mode)"
					printf 'PATHMASK_CLOCKGUARD_HIDE_PAUSED pathmask-paused\n'
					return 0
				fi
				_cg_reload_output="$(reload_pathmask_for_clockguard 2>&1)"
				_cg_reload_rc=$?
				[ -z "$_cg_reload_output" ] || printf '%s\n' "$_cg_reload_output"
				[ "$_cg_reload_rc" -eq 0 ] || return 1
			fi
			if ! pathmask_app_hide_write "$(clockguard_hide_paths)"; then
				printf 'clockguard loaded but app sysfs hide was not confirmed\n' >&2
				return 1
			fi
		else
			pathmask_app_hide_write "" || return 1
		fi
		printf 'PATHMASK_CLOCKGUARD_OK enabled %s %s\n' "$(clockguard_action_mode)" "$(clockguard_deny_mode)"
		if [ "$CLOCKGUARD_HIDE_DEGRADED" = "1" ]; then
			printf 'PATHMASK_CLOCKGUARD_HIDE_DEGRADED direct-rmmod-auto-cleanup-unavailable\n'
		fi
	else
		# Clear the inode/path rule before the sysfs object disappears.  If
		# clearing fails, keep ClockGuard loaded rather than leaving a stale
		# rule that could match a future inode reuse.
		if ! pathmask_app_hide_write ""; then
			printf 'could not clear clockguard app sysfs hide; keeping it loaded\n' >&2
			return 1
		fi
		if grep -q '^clockguard ' /proc/modules 2>/dev/null; then
			if ! rmmod clockguard; then
				if clockguard_hide_sysfs_enabled; then
					pathmask_app_hide_write "$(clockguard_hide_paths)" 2>/dev/null || true
				fi
				return 1
			fi
		fi
		if grep -q '^clockguard ' /proc/modules 2>/dev/null; then
			printf 'clockguard is still loaded\n' >&2
			return 1
		fi
		printf 'PATHMASK_CLOCKGUARD_OK disabled\n'
	fi
}

if [ "${1:-}" = "--check-app-profiles" ]; then
	if { [ "$#" -eq 2 ] && profile_compile "$2" 1; } ||
	   { [ "$#" -eq 3 ] && [ "$2" = "--no-path-check" ] && profile_compile "$3" 0; }; then
		# Recoverable lines are ignored at boot too; let the caller show them.
		if [ -s "${APP_PROFILE_WARNINGS:-}" ]; then
			sed 's/^/app profiles: ignored /' "$APP_PROFILE_WARNINGS"
		fi
		exit 0
	fi
	printf 'app profiles: %s\n' "${APP_PROFILE_ERROR:-invalid arguments}" >&2
	exit 1
fi

# Wait until at least one literal path in the legacy target_path.conf exists
# (or the shared deadline expires) before running the one-time v2.8.x upgrade
# migration. Returns immediately if no literal path is configured or at least
# one already exists, avoiding burning the full wait budget on missing defaults.
wait_for_any_legacy_literal_target() {
	END="$1"
	[ -f "$CONFIG_PATH" ] || return 0
	LEGACY_LITERALS=$(LC_ALL=C awk '
		{ sub(/\r$/, "") }
		/^[ \t]*$/ || /^#/ { next }
		{
			line = $0
			sub(/^any:[^:]*:/, "", line)
			parent = 0
			if (line ~ /^dir:/) { parent = 1; line = substr(line, 5) }
			if (line ~ /[*?[]/) next
			if (parent) { sub(/\/[^\/]*$/, "", line); if (line == "") line = "/" }
			if (line !~ /^\// || line ~ /^\/+$/ || line ~ /[,;[:cntrl:]]/ || line ~ / $/ || length(line) > 255) next
			if (!seen[line]++) print line
		}
	' "$CONFIG_PATH")
	[ -n "$LEGACY_LITERALS" ] || return 0

	while :; do
		OLD_IFS="$IFS"
		IFS="
"
		for LEG_PATH in $LEGACY_LITERALS; do
			IFS="$OLD_IFS"
			if [ -e "$LEG_PATH" ]; then
				return 0
			fi
			IFS="
"
		done
		IFS="$OLD_IFS"
		NOW="$(date +%s 2>/dev/null || echo 0)"
		[ "$NOW" -ge "$END" ] && break
		sleep 1
	done
	return 0
}

# Copy a legacy config file into its mode-specific destination if missing,
# otherwise initialize an empty / default file with mode 0600.
copy_legacy_or_init() {
	DEST="$1"
	SRC="$2"
	DEFAULT_BODY="$3"
	[ -e "$DEST" ] && return 0
	if [ -n "$SRC" ] && [ -f "$SRC" ] && [ ! -L "$SRC" ]; then
		cp "$SRC" "$DEST.tmp" && chmod 0600 "$DEST.tmp" && mv -f "$DEST.tmp" "$DEST"
		return
	fi
	if [ -n "$DEFAULT_BODY" ]; then
		printf '%s\n' "$DEFAULT_BODY" > "$DEST.tmp" && chmod 0600 "$DEST.tmp" && mv -f "$DEST.tmp" "$DEST"
	else
		: > "$DEST.tmp" && chmod 0600 "$DEST.tmp" && mv -f "$DEST.tmp" "$DEST"
	fi
}

# One-time upgrade migration from v2.8.x (no rule_mode.conf) to decoupled V2 modes:
# - global: copy legacy target_path/hide_dirents into global_*, leave allow_* and app_profiles untouched.
# - allow: copy legacy target_path/hide_dirents into allow_*, keep allow_*.conf, leave global_* and app_profiles untouched.
# - deny: expand literal target_path.conf entries into per-app app_profiles.conf for every
#   resolvable app in deny_packages.conf / deny_uids.conf, write a report for WebUI, and
#   record rule_mode.conf=deny. Legacy files are kept on disk as read-only backup.
auto_migrate_v2_on_boot() {
	END="$1"
	NO_WRITE_MODE="${2:-0}"
	LEGACY_SCOPE="deny"
	if [ -f "$SCOPE_MODE_CONFIG" ]; then
		LEGACY_SCOPE="$(head -n 1 "$SCOPE_MODE_CONFIG" | tr -d '\r ')"
	fi
	case "$LEGACY_SCOPE" in
		global)
			copy_legacy_or_init "$GLOBAL_CONFIG_PATH" "$CONFIG_PATH" "" || return 1
			copy_legacy_or_init "$GLOBAL_HIDE_DIRENTS_CONFIG" "$HIDE_DIRENTS_CONFIG" "1" || return 1
			copy_legacy_or_init "$ALLOW_CONFIG_PATH" "" "" || return 1
			copy_legacy_or_init "$ALLOW_HIDE_DIRENTS_CONFIG" "" "1" || return 1
			if [ "$NO_WRITE_MODE" != "1" ]; then
				printf 'global\n' > "$RULE_MODE_CONFIG.tmp" &&
					chmod 0600 "$RULE_MODE_CONFIG.tmp" &&
					mv -f "$RULE_MODE_CONFIG.tmp" "$RULE_MODE_CONFIG" || return 1
				RULE_MODE="global"
			fi
			log_i "upgraded legacy scope_mode=global to decoupled global_* configs"
			return 0
			;;
		allow)
			copy_legacy_or_init "$ALLOW_CONFIG_PATH" "$CONFIG_PATH" "" || return 1
			copy_legacy_or_init "$ALLOW_HIDE_DIRENTS_CONFIG" "$HIDE_DIRENTS_CONFIG" "1" || return 1
			copy_legacy_or_init "$GLOBAL_CONFIG_PATH" "" "" || return 1
			copy_legacy_or_init "$GLOBAL_HIDE_DIRENTS_CONFIG" "" "1" || return 1
			if [ "$NO_WRITE_MODE" != "1" ]; then
				printf 'allow\n' > "$RULE_MODE_CONFIG.tmp" &&
					chmod 0600 "$RULE_MODE_CONFIG.tmp" &&
					mv -f "$RULE_MODE_CONFIG.tmp" "$RULE_MODE_CONFIG" || return 1
				RULE_MODE="allow"
			fi
			log_i "upgraded legacy scope_mode=allow to decoupled allow_* configs"
			return 0
			;;
		deny|'')
			LEGACY_SCOPE="deny"
			;;
		*)
			# Mirror v2.8.x fallback for unsupported scope_mode values.
			copy_legacy_or_init "$GLOBAL_CONFIG_PATH" "$CONFIG_PATH" "" || return 1
			copy_legacy_or_init "$GLOBAL_HIDE_DIRENTS_CONFIG" "$HIDE_DIRENTS_CONFIG" "1" || return 1
			copy_legacy_or_init "$ALLOW_CONFIG_PATH" "" "" || return 1
			copy_legacy_or_init "$ALLOW_HIDE_DIRENTS_CONFIG" "" "1" || return 1
			if [ "$NO_WRITE_MODE" != "1" ]; then
				printf 'global\n' > "$RULE_MODE_CONFIG.tmp" &&
					chmod 0600 "$RULE_MODE_CONFIG.tmp" &&
					mv -f "$RULE_MODE_CONFIG.tmp" "$RULE_MODE_CONFIG" || return 1
				RULE_MODE="global"
			fi
			log_i "upgraded unsupported legacy scope_mode=$LEGACY_SCOPE to rule_mode=global"
			return 0
			;;
	esac

	write_boot_state "waiting-packages" "v2 upgrade migration" "$END"
	PM_READY=0
	while :; do
		if pm_inventory_for_user 0 | grep -q 'package:'; then
			PM_READY=1
			break
		fi
		NOW="$(date +%s 2>/dev/null || echo 0)"
		[ "$NOW" -ge "$END" ] && break
		sleep 1
	done
	if [ "$PM_READY" != "1" ]; then
		log_e "v2 upgrade migration deferred: package manager unavailable before deadline"
		write_boot_state "failed-upgrade-migration" "package manager unavailable" ""
		return 1
	fi

	wait_for_any_legacy_literal_target "$END"

	MIG_WORK=$(mktemp -d "$PERSIST_DIR/.v2-migrate.XXXXXX") || {
		log_e "v2 upgrade migration failed: cannot create workspace"
		write_boot_state "failed-upgrade-migration" "cannot create migration workspace" ""
		return 1
	}
	MIG_OK=0
	if pm_migrate_legacy_deny "$APP_PROFILES_CONFIG" "$CONFIG_PATH" "$DENY_PACKAGES_CONFIG" \
		"$DENY_UIDS_CONFIG" "$HIDE_DIRENTS_CONFIG" "$MIG_WORK" > "$MIG_WORK/report" &&
		pm_parse_app_profiles "$MIG_WORK/candidate" > /dev/null &&
		chmod 0600 "$MIG_WORK/candidate" &&
		mv -f "$MIG_WORK/candidate" "$APP_PROFILES_CONFIG"; then
		if grep -Eq '^PATHMASK_MIGRATION (app-|skip-|uid-app|shared-uid|path )' "$MIG_WORK/report"; then
			chmod 0600 "$MIG_WORK/report" 2>/dev/null || true
			mv -f "$MIG_WORK/report" "$MIGRATION_REPORT_PATH" || true
		fi
		copy_legacy_or_init "$GLOBAL_CONFIG_PATH" "" "" || true
		copy_legacy_or_init "$GLOBAL_HIDE_DIRENTS_CONFIG" "" "1" || true
		copy_legacy_or_init "$ALLOW_CONFIG_PATH" "" "" || true
		copy_legacy_or_init "$ALLOW_HIDE_DIRENTS_CONFIG" "" "1" || true
		if [ "$NO_WRITE_MODE" = "1" ]; then
			MIG_OK=1
		elif printf 'deny\n' > "$RULE_MODE_CONFIG.tmp" && chmod 0600 "$RULE_MODE_CONFIG.tmp" &&
			mv -f "$RULE_MODE_CONFIG.tmp" "$RULE_MODE_CONFIG"; then
			MIG_OK=1
		fi
	fi
	rm -rf "$MIG_WORK" 2>/dev/null || true
	if [ "$MIG_OK" != "1" ]; then
		log_e "v2 upgrade migration failed: ${APP_PROFILE_ERROR:-unexpected error}"
		write_boot_state "failed-upgrade-migration" "${APP_PROFILE_ERROR:-migration failed}" ""
		return 1
	fi
	if [ "$NO_WRITE_MODE" != "1" ]; then
		RULE_MODE="deny"
	fi
	log_i "auto-migrated legacy v2.8.x blacklist to app_profiles.conf (rule_mode=deny)"
	return 0
}

init_persistent_config

if [ "${1:-}" = "--apply-procguard" ]; then
	[ "$#" -eq 1 ] || exit 2
	apply_procguard
	exit "$?"
fi

if [ "${1:-}" = "--apply-clockguard" ]; then
	[ "$#" -eq 1 ] || exit 2
	apply_clockguard
	exit "$?"
fi

# Pause writes a stop sentinel before unloading so the background watcher
# cannot race it and restore the module. A normal boot or explicit WebUI hot
# reload starts a fresh service run and clears the sentinel. An internal late-
# watcher reload must respect it and abort.
if [ "${PATHMASK_SCENE_WATCH_RELOAD:-0}" = "1" ] && [ -e "$SCENE_WATCH_STOP_PATH" ]; then
	log_i "Scene debugfs watcher reload cancelled by pause sentinel"
	exit 0
fi
if [ "${PATHMASK_SCENE_WATCH_RELOAD:-0}" != "1" ]; then
	rm -f "$SCENE_WATCH_STOP_PATH" 2>/dev/null || true
fi
# A boot run (no WebUI request, not the watcher) cannot overlap a reload
# transaction, so any reload lock or staging dir here survived a reboot or
# crashed run. Its recorded pid may now belong to an unrelated process, so drop
# them unconditionally.
if [ "${PATHMASK_SCENE_WATCH_RELOAD:-0}" != "1" ] && [ "$REQUIRE_RELOAD_RECEIPT" != 1 ] &&
   [ -z "$RULE_MODE_REQUEST$PROFILE_REQUEST" ]; then
	if [ -d "$RELOAD_LOCK_DIR" ] && [ ! -L "$RELOAD_LOCK_DIR" ]; then
		rm -f "$RELOAD_LOCK_DIR/pid" 2>/dev/null || true
		rmdir "$RELOAD_LOCK_DIR" 2>/dev/null || true
	fi
	for STALE_WORK in "$PERSIST_DIR"/.profile-build.* "$PERSIST_DIR"/.profile-write.*; do
		[ -d "$STALE_WORK" ] && [ ! -L "$STALE_WORK" ] || continue
		rm -rf "$STALE_WORK" 2>/dev/null || true
	done
fi
write_boot_state "init" "" ""

if [ -n "${PATHMASK_LOAD_FAIL_LIMIT:-}" ]; then
	LOAD_FAIL_LIMIT="$PATHMASK_LOAD_FAIL_LIMIT"
fi

case "$LOAD_FAIL_LIMIT" in
	''|*[!0-9]*|0)
		LOAD_FAIL_LIMIT=3
		;;
esac

if [ "${PATHMASK_RESET_FAIL_GUARD:-0}" = "1" ]; then
	reset_load_failure_guard
	log_i "reset load failure guard"
fi

# The fail guard must be evaluated before any companion insmod: companions
# share the boot-critical path, so a tripped guard has to keep clockguard and
# procguard out as well, not just pathmask.
if should_skip_after_load_failures; then
	write_boot_state "skipped-fail-guard" "consecutive insmod failures" ""
	exit 0
fi

# Companion settings are independent of whether PathMask has any paths.
# Their insmod failures feed the same fail guard so a companion that fails
# on every boot eventually stops being loaded instead of being retried
# forever.
if procguard_enabled && ! load_procguard; then
	log_e "failed to load $PROC_GUARD_KO_PATH (continuing anyway)"
	record_load_failure "load failed: $PROC_GUARD_KO_PATH"
fi

CLOCKGUARD_HIDE_ACTIVE=0
if clockguard_enabled; then
	if ! load_clockguard; then
		log_e "failed to load $CLOCK_GUARD_KO_PATH (continuing anyway)"
		record_load_failure "load failed: $CLOCK_GUARD_KO_PATH"
	elif clockguard_hide_sysfs_enabled && grep -q '^clockguard ' /proc/modules 2>/dev/null; then
		CLOCKGUARD_HIDE_ACTIVE=1
	fi
fi
APP_HIDE_PATH=""
if [ "$CLOCKGUARD_HIDE_ACTIVE" = "1" ]; then
	APP_HIDE_PATH="$(clockguard_hide_paths)"
fi

# Read wait_seconds and perform the boot settle delay before any one-time
# upgrade migration so package services and boot-created paths have time to come up.
if [ -f "$WAIT_SECONDS_CONFIG" ]; then
	WAIT_SECONDS="$(head -n 1 "$WAIT_SECONDS_CONFIG" | tr -d '\r ')"
fi
if [ -n "${PATHMASK_WAIT_SECONDS:-}" ]; then
	WAIT_SECONDS="$PATHMASK_WAIT_SECONDS"
fi
case "$WAIT_SECONDS" in
	''|*[!0-9]*)
		WAIT_SECONDS=60
		;;
esac

if [ ! -f "$KO_PATH" ]; then
	log_e "missing module: $KO_PATH"
	record_load_failure "missing module: $KO_PATH"
	write_boot_state "failed-missing-ko" "$KO_PATH" ""
	exit 1
fi

# A normal boot keeps the conservative 10-second settle delay. WebUI and the
# detached Scene late watcher run after Android is already up, so they override
# this to zero instead of paying the same boot-only delay on every reload.
INITIAL_DELAY_SECONDS="${PATHMASK_INITIAL_DELAY_SECONDS:-10}"
case "$INITIAL_DELAY_SECONDS" in
	''|*[!0-9]*) INITIAL_DELAY_SECONDS=10 ;;
esac
if [ "$INITIAL_DELAY_SECONDS" -gt 0 ]; then
	sleep "$INITIAL_DELAY_SECONDS"
fi

WAIT_DEADLINE=$(( $(date +%s 2>/dev/null || echo 0) + WAIT_SECONDS ))

if [ -n "$RULE_MODE_REQUEST" ]; then
	if [ ! -e "$RULE_MODE_CONFIG" ] && [ ! -L "$RULE_MODE_CONFIG" ] && [ "$IS_FRESH_INSTALL" != "1" ]; then
		auto_migrate_v2_on_boot "$WAIT_DEADLINE" 1 || exit 1
	fi
	RULE_MODE="$RULE_MODE_REQUEST"
elif [ -e "$RULE_MODE_CONFIG" ] || [ -L "$RULE_MODE_CONFIG" ]; then
	if [ ! -f "$RULE_MODE_CONFIG" ] || [ -L "$RULE_MODE_CONFIG" ] ||
	   ! RULE_MODE=$(cat "$RULE_MODE_CONFIG") || [ -z "$RULE_MODE" ]; then
		write_boot_state "failed-rule-mode" "cannot read selected rule mode" ""
		exit 1
	fi
else
	# Upgrade from v2.8.x without rule_mode.conf: automatically migrate once.
	auto_migrate_v2_on_boot "$WAIT_DEADLINE" || exit 1
fi
case "$RULE_MODE" in
	global|deny|allow) ;;
	*) RULE_MODE=""; write_boot_state "failed-rule-mode" "invalid rule mode" ""; exit 1 ;;
esac
if [ -n "$PROFILE_REQUEST" ] && { [ "$RULE_MODE" = global ] || [ "$RULE_MODE" = allow ]; }; then
	printf 'per-app rules are inactive in %s mode\n' "$RULE_MODE" >&2
	exit 1
fi

if [ "$RULE_MODE" != deny ] && [ -f "$AUTO_SCENE_DEBUGFS_CONFIG" ]; then
	AUTO_SCENE_DEBUGFS="$(head -n 1 "$AUTO_SCENE_DEBUGFS_CONFIG" | tr -d '\r ')"
fi
case "$AUTO_SCENE_DEBUGFS" in
	1|true|True|yes|Yes|on|On) AUTO_SCENE_DEBUGFS=1 ;;
	*) AUTO_SCENE_DEBUGFS=0 ;;
esac
if [ "$AUTO_SCENE_DEBUGFS" = "1" ]; then
	detect_scene_package_status
	if [ "$SCENE_PACKAGE_STATUS" = "absent" ]; then
		SCENE_DEBUGFS_STATUS=no-package
		write_scene_debugfs_state "no-package" "0" "$SCENE_PACKAGE is not installed; discovery skipped"
		log_i "Scene debugfs auto-discovery skipped: $SCENE_PACKAGE is not installed"
	fi
else
	SCENE_DEBUGFS_STATUS=disabled
	write_scene_debugfs_state "disabled" "0" ""
fi

# Each rule mode owns its own independent path and hide_dirents files.
TARGET_SOURCE=""
HIDE_SOURCE=""
case "$RULE_MODE" in
	global)
		TARGET_SOURCE="$GLOBAL_CONFIG_PATH"
		HIDE_SOURCE="$GLOBAL_HIDE_DIRENTS_CONFIG"
		;;
	allow)
		TARGET_SOURCE="$ALLOW_CONFIG_PATH"
		HIDE_SOURCE="$ALLOW_HIDE_DIRENTS_CONFIG"
		;;
esac
if [ -n "$TARGET_SOURCE" ] && [ -f "$TARGET_SOURCE" ]; then
	while IFS= read -r CONFIG_LINE || [ -n "$CONFIG_LINE" ]; do
		CONFIG_LINE="$(printf '%s' "$CONFIG_LINE" | tr -d '\r')"
		case "$CONFIG_LINE" in
			''|\#*)
				continue
				;;
		esac
		add_target_raw_line "$CONFIG_LINE"
	done < "$TARGET_SOURCE"
	# Initial expansion. wait_for_targets() will rebuild on every loop
	# iteration so glob lines stay current.
	rebuild_target_paths
fi

if [ -n "$HIDE_SOURCE" ] && [ -f "$HIDE_SOURCE" ]; then
	HIDE_DIRENTS="$(head -n 1 "$HIDE_SOURCE" | tr -d '\r')"
fi

SCOPE_MODE="$RULE_MODE"

if [ -f "$ENABLE_SYSCALL_HOOKS_CONFIG" ]; then
	ENABLE_SYSCALL_HOOKS="$(head -n 1 "$ENABLE_SYSCALL_HOOKS_CONFIG" | tr -d '\r ')"
fi

# write_op_policy.conf: pathmask write-class syscall policy
# (passthrough / eacces / enoent). Passed to insmod verbatim after
# validation; unknown values fall back to passthrough.
if [ -f "$WRITE_OP_POLICY_CONFIG" ]; then
	WRITE_OP_POLICY="$(head -n 1 "$WRITE_OP_POLICY_CONFIG" | tr -d '\r ')"
fi
case "$WRITE_OP_POLICY" in
	passthrough|eacces|enoent) ;;
	*)
		log_i "unsupported write_op_policy=$WRITE_OP_POLICY, fallback to passthrough"
		WRITE_OP_POLICY=passthrough
		;;
esac

# syscall_hooks.conf: comma-separated allowlist of __arm64_sys_*
# probes to register. Tolerates either a single line of tokens
# (comma-separated) or one token per line. Empty / missing means
# "fall back to legacy behaviour (= ENABLE_SYSCALL_HOOKS as bool)".
if [ -f "$SYSCALL_HOOKS_CONFIG" ]; then
	SYSCALL_HOOKS=""
	while IFS= read -r SYSCALL_HOOKS_LINE || [ -n "$SYSCALL_HOOKS_LINE" ]; do
		SYSCALL_HOOKS_LINE="$(printf '%s' "$SYSCALL_HOOKS_LINE" | tr -d '\r ')"
		case "$SYSCALL_HOOKS_LINE" in
			''|\#*)
				continue
				;;
		esac
		if [ -z "$SYSCALL_HOOKS" ]; then
			SYSCALL_HOOKS="$SYSCALL_HOOKS_LINE"
		else
			SYSCALL_HOOKS="$SYSCALL_HOOKS,$SYSCALL_HOOKS_LINE"
		fi
	done < "$SYSCALL_HOOKS_CONFIG"
fi

case "$HIDE_DIRENTS" in
	0|false|False|no|No)
		HIDE_DIRENTS=0
		;;
	*)
		HIDE_DIRENTS=1
		;;
esac

case "$ENABLE_SYSCALL_HOOKS" in
	1|true|True|yes|Yes|on|On)
		ENABLE_SYSCALL_HOOKS=1
		;;
	*)
		ENABLE_SYSCALL_HOOKS=0
		;;
esac

# Compose the final syscall_hooks string passed to insmod from the
# two-layer model the WebUI exposes:
#   - ENABLE_SYSCALL_HOOKS = master toggle (panel checkbox)
#   - SYSCALL_HOOKS        = which 7 sub-probes the user picked
# When the master toggle is off we explicitly send "none" so the
# kernel doesn't fall through to the legacy enable_syscall_hooks
# boolean (which would behave as "all 7" when set to 1 prior to
# v2.4). When the master toggle is on but the per-probe list is
# empty we keep "all" semantics for backward-compat with old configs
# that only had the bool.
if [ "$ENABLE_SYSCALL_HOOKS" = "0" ]; then
	SYSCALL_HOOKS="none"
elif [ -z "$SYSCALL_HOOKS" ]; then
	SYSCALL_HOOKS="all"
fi

PROFILE_SOURCE="$APP_PROFILES_CONFIG"
if [ -n "$PROFILE_REQUEST" ]; then
	case "$PROFILE_REQUEST" in
		0*|*[!0-9]*) exit 2 ;;
	esac
	[ "${#PROFILE_REQUEST}" -le 19 ] || exit 2
	case "${PATHMASK_APP_PROFILES_STAGE:-}" in
		"$PERSIST_DIR"/.profile-write.*/candidate) PROFILE_SOURCE="$PATHMASK_APP_PROFILES_STAGE" ;;
		*) exit 2 ;;
	esac
fi
# Shared-path modes never read the dormant app profile file.
if [ "$RULE_MODE" = deny ]; then
	WAIT_FOR_PROFILE_TARGETS=0
	if [ -z "$PROFILE_REQUEST$RULE_MODE_REQUEST" ] && [ "$REQUIRE_RELOAD_RECEIPT" != 1 ] && [ -f "$PROFILE_SOURCE" ]; then
		if grep -q '^app ' "$PROFILE_SOURCE" 2>/dev/null; then
			PM_WAITED=0
			while :; do
				pm_inventory_for_user 0 | grep -q 'package:' && break
				NOW="$(date +%s 2>/dev/null || echo 0)"
				[ "$NOW" -ge "$WAIT_DEADLINE" ] && break
				if [ "$PM_WAITED" = 0 ]; then
					write_boot_state "waiting-packages" "" "$WAIT_DEADLINE"
					PM_WAITED=1
				fi
				sleep 1
			done
		fi
		if [ -n "$(pm_parse_app_profiles "$PROFILE_SOURCE" 2>/dev/null || true)" ]; then
			WAIT_FOR_PROFILE_TARGETS=1
		fi
	fi
	PROFILE_WAITED=0
	while :; do
		if ! profile_compile "$PROFILE_SOURCE" 2; then
			PROFILE_FAILURE="$APP_PROFILE_ERROR"
			profile_fail
			if [ -n "$PROFILE_REQUEST" ] || [ -n "$RULE_MODE_REQUEST" ]; then
				exit 1
			fi
			break
		fi
		if [ "$APP_PROFILE_COUNT" -gt 0 ] && [ "${APP_PROFILE_MISSING_COUNT:-0}" -eq 0 ]; then
			PROFILE_MODE=1
			break
		fi
		if [ "$WAIT_FOR_PROFILE_TARGETS" != 1 ]; then
			[ "$APP_PROFILE_COUNT" -gt 0 ] && PROFILE_MODE=1
			break
		fi
		NOW="$(date +%s 2>/dev/null || echo 0)"
		if [ "$NOW" -ge "$WAIT_DEADLINE" ]; then
			# Storage mounts (e.g. FBE unlock -> /storage/emulated/0 FUSE) can
			# finish mid-pass so earlier entries missed while later ones hit.
			# Recompile once more before accepting a partial rule set at timeout.
			if [ "$APP_PROFILE_COUNT" -gt 0 ] && [ "${APP_PROFILE_MISSING_COUNT:-0}" -gt 0 ]; then
				if ! profile_compile "$PROFILE_SOURCE" 2; then
					PROFILE_FAILURE="$APP_PROFILE_ERROR"
					profile_fail
					break
				fi
			fi
			[ "$APP_PROFILE_COUNT" -gt 0 ] && PROFILE_MODE=1
			break
		fi
		if [ "$PROFILE_WAITED" = 0 ]; then
			write_boot_state "waiting-targets" "" "$WAIT_DEADLINE"
			PROFILE_WAITED=1
		fi
		sleep 1
	done
	[ -n "$PROFILE_FAILURE" ] || profile_report_ignored
fi

if [ -z "$TARGET_RAW_LINES" ] && [ "$AUTO_SCENE_DEBUGFS" = "0" ] && [ "$PROFILE_MODE" = "0" ] && [ "$CLOCKGUARD_HIDE_ACTIVE" != "1" ]; then
	if [ "$RULE_MODE" = deny ] && [ "${WAIT_FOR_PROFILE_TARGETS:-0}" = 1 ] && [ "${APP_PROFILE_MISSING_COUNT:-0}" -gt 0 ]; then
		profile_report_missing
		skip_without_targets "skipped-targets-missing" "configured per-app paths did not appear before timeout"
	fi
	skip_without_targets "skipped-empty-targets" "no path configured"
fi

if [ "$RULE_MODE" != deny ] && ! wait_for_targets "$WAIT_DEADLINE"; then
	if [ "$CLOCKGUARD_HIDE_ACTIVE" != "1" ]; then
		log_i "no configured targets exist, skip loading"
		start_scene_debugfs_watcher "0"
		skip_without_targets "skipped-targets-missing" "$TARGET_PATHS"
	else
		log_i "no user targets exist; loading only the ClockGuard app-hide target"
	fi
fi

if [ "$RULE_MODE" = deny ]; then
	# Only per-app profiles participate in blacklist mode.
	DENY_UIDS=""
elif [ "$SCOPE_MODE" = "allow" ]; then
	wait_for_scope_packages "$WAIT_DEADLINE"
	if ! pm_legacy_scope_resolved "$SCOPE_MODE" "$DENY_UIDS" && [ "$CLOCKGUARD_HIDE_ACTIVE" != "1" ]; then
		log_i "$SCOPE_MODE has no resolved UIDs; skip loading"
		skip_without_targets "skipped-no-uids" "$SCOPE_MODE mode without resolved UIDs"
	fi
fi

if grep -q '^pathmask ' /proc/modules 2>/dev/null; then
	reset_load_failure_guard
	log_i "pathmask is already loaded"
	if ! pathmask_app_hide_write "$APP_HIDE_PATH"; then
		log_e "could not synchronize ClockGuard app sysfs hide"
		write_boot_state "failed-clockguard-hide" "$APP_HIDE_PATH" ""
		exit 1
	fi
	write_boot_state "already-loaded" "" ""
	# Only the dedicated recursive ClockGuard sync may treat an already
	# loaded instance as success.  Ordinary reloads retain the old failure
	# semantics: a concurrent instance must not make changed path/profile
	# configuration look as though this request applied it.
	if [ -z "$PROFILE_REQUEST$RULE_MODE_REQUEST" ] &&
	   [ "${PATHMASK_CLOCKGUARD_SYNC:-0}" = "1" ]; then
		reload_ack active
		exit 0
	fi
	[ -z "$PROFILE_REQUEST$RULE_MODE_REQUEST" ] && [ "$REQUIRE_RELOAD_RECEIPT" != 1 ] && exit 0
	exit 1
fi

if grep -q '^nohello ' /proc/modules 2>/dev/null; then
	log_i "legacy nohello module is loaded; unload it before loading pathmask"
	write_boot_state "skipped-legacy-loaded" "legacy nohello in /proc/modules" ""
	[ -z "$PROFILE_REQUEST$RULE_MODE_REQUEST" ] && [ "$REQUIRE_RELOAD_RECEIPT" != 1 ] || exit 1
	exit 0
fi

# UID resolution can consume the remainder of the shared wait deadline. Scan
# one final time immediately before insmod to close the window where Scene
# creates (or replaces) its randomized debugfs mount between target waiting
# and module loading.
rebuild_target_paths
# Keep this gate after the final rebuild so automatic paths cannot restore
# an unresolved legacy scope when a per-app-only installation can load.
if ! pm_legacy_scope_resolved "$SCOPE_MODE" "$DENY_UIDS" || ! any_target_exists; then
	TARGET_PATHS=""
	if [ "$PROFILE_MODE" = "0" ] && [ "$CLOCKGUARD_HIDE_ACTIVE" != "1" ]; then
		start_scene_debugfs_watcher "0"
		skip_without_targets "skipped-targets-missing" "no usable legacy paths"
	fi
fi
if [ "$AUTO_SCENE_DEBUGFS" = "1" ] && [ "$SCENE_DEBUGFS_COUNT" -gt 0 ]; then
	write_scene_debugfs_state "found" "0" "discovered $SCENE_DEBUGFS_COUNT matching mount(s) before insmod"
fi

read_symres_mode
INSMOD_ERR=""
if INSMOD_ERR="$(insmod "$KO_PATH" target_paths="$TARGET_PATHS" hide_dirents="$HIDE_DIRENTS" scope_mode="$SCOPE_MODE" deny_uids="$DENY_UIDS" enable_syscall_hooks="$ENABLE_SYSCALL_HOOKS" syscall_hooks="$SYSCALL_HOOKS" write_op_policy="$WRITE_OP_POLICY" profile_mode="$PROFILE_MODE" app_hide_path="$APP_HIDE_PATH" symres="$SYMRES" 2>&1)"; then
	reset_load_failure_guard
	log_i "loaded $KO_PATH target_paths=$TARGET_PATHS hide_dirents=$HIDE_DIRENTS scope_mode=$SCOPE_MODE deny_uids=$DENY_UIDS enable_syscall_hooks=$ENABLE_SYSCALL_HOOKS syscall_hooks=$SYSCALL_HOOKS write_op_policy=$WRITE_OP_POLICY profile_mode=$PROFILE_MODE app_hide_path=$APP_HIDE_PATH symres=$SYMRES"
	if [ "$PROFILE_MODE" = "1" ] || [ -n "$PROFILE_REQUEST" ]; then
		PROFILE_GENERATION="${PROFILE_REQUEST:-$(date +%s)$$}"
		if ! pm_apply_app_profiles "$PROFILE_GENERATION"; then
			PROFILE_FAILURE="$APP_PROFILE_ERROR"
		fi
	fi
	if [ -n "$PROFILE_FAILURE" ]; then
		profile_fail
		exit 1
	fi
	if ! pathmask_app_hide_write "$APP_HIDE_PATH"; then
		log_e "could not synchronize ClockGuard app sysfs hide"
		write_boot_state "failed-clockguard-hide" "$APP_HIDE_PATH" ""
		exit 1
	fi
	profile_boot_extra
	write_boot_state "loaded" "$TARGET_PATHS" ""
	profile_ack
	rule_mode_ack
	reload_ack active
	if [ "$AUTO_SCENE_DEBUGFS" = "1" ]; then
		write_scene_debugfs_state "$SCENE_DEBUGFS_STATUS" "1" "discovered $SCENE_DEBUGFS_COUNT matching mount(s)"
		start_scene_debugfs_watcher "1"
	else
		write_scene_debugfs_state "disabled" "0" ""
	fi
else
	INSMOD_ERR="$(printf '%s' "$INSMOD_ERR" | tr '\r\n' '  ' | sed 's/^[ \t]*//;s/[ \t]*$//')"
	if [ -n "$INSMOD_ERR" ]; then
		log_e "failed to load $KO_PATH: $INSMOD_ERR"
		record_load_failure "insmod failed: $KO_PATH ($INSMOD_ERR)"
	else
		log_e "failed to load $KO_PATH"
		record_load_failure "insmod failed: $KO_PATH"
	fi
	write_boot_state "failed-insmod" "$KO_PATH" ""
	exit 1
fi
