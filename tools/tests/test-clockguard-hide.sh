#!/bin/sh
# Service-level tests for ClockGuard's default app-scoped sysfs hide.
# All module and parameter operations are mocked; no device or host /sys is used.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
WORK=$(mktemp -d /tmp/clockguard-hide-test.XXXXXX)
trap 'rm -rf "$WORK"' EXIT HUP INT TERM
BOOT="$WORK/boot"
mkdir -p "$BOOT/bin" "$BOOT/module" "$BOOT/config"
: > "$BOOT/modules"
: > "$BOOT/app-hide-writes"
: > "$BOOT/rmmod-log"
: > "$BOOT/module/pathmask.ko"
: > "$BOOT/module/clockguard.ko"

# Replace only the parameter writer with a recording mock.  The rest of the
# real service, including its boot gates and recursive hot-enable route, runs.
sed -e "s|^PERSIST_DIR=.*|PERSIST_DIR=\"$BOOT/config\"|" \
	-e "s|^LEGACY_PERSIST_DIR=.*|LEGACY_PERSIST_DIR=\"$BOOT/unused\"|" \
	-e "s|/proc/modules|$BOOT/modules|g" \
	"$ROOT/ksu-module/service.sh" | awk '
/^pathmask_app_hide_write\(\) \{$/ {
	print "pathmask_app_hide_write() {"
	print "\techo \"$1\" >> \"$TEST_BOOT/app-hide-writes\""
	print "\tCLOCKGUARD_HIDE_DEGRADED=0"
	print "\tif [ \"${MOCK_HIDE_DEGRADED:-0}\" = \"1\" ] && [ -n \"$1\" ]; then CLOCKGUARD_HIDE_DEGRADED=1; fi"
	print "\t[ \"${MOCK_HIDE_FAIL:-0}\" != \"1\" ]"
	print "}"
	skip = 1
	next
}
skip && /^\}$/ { skip = 0; next }
!skip { print }
' > "$BOOT/module/service.sh"
cp "$ROOT/ksu-module/app-profiles.sh" "$BOOT/module/app-profiles.sh"

cat > "$BOOT/bin/insmod" <<'SH'
#!/bin/sh
case "$1" in
	*/clockguard.ko)
		printf '%s\n' 'clockguard 4096 0 - Live' >> "$TEST_BOOT/modules"
		printf '%s\n' "$@" > "$TEST_BOOT/clockguard-insmod-args" ;;
	*/procguard.ko)
		printf '%s\n' 'procguard 4096 0 - Live' >> "$TEST_BOOT/modules" ;;
	*/pathmask.ko)
		printf '%s\n' 'pathmask 4096 0 - Live' >> "$TEST_BOOT/modules"
		printf '%s\n' "$@" > "$TEST_BOOT/insmod-args" ;;
esac
SH
cat > "$BOOT/bin/rmmod" <<'SH'
#!/bin/sh
printf '%s\n' "$1" >> "$TEST_BOOT/rmmod-log"
if [ "$1" = clockguard ] && [ -f "$TEST_BOOT/app-hide-writes" ]; then
	tail -n 1 "$TEST_BOOT/app-hide-writes" > "$TEST_BOOT/rmmod-hide-value"
fi
grep -v "^$1 " "$TEST_BOOT/modules" > "$TEST_BOOT/modules.tmp" || true
mv "$TEST_BOOT/modules.tmp" "$TEST_BOOT/modules"
SH
cat > "$BOOT/bin/log" <<'SH'
#!/bin/sh
exit 0
SH
cat > "$BOOT/bin/cmd" <<'SH'
#!/bin/sh
[ "$1 $2 $3" = 'package list packages' ] || exit 1
printf '%s\n' 'package:com.example.notes uid:10123'
SH
chmod +x "$BOOT/bin/insmod" "$BOOT/bin/rmmod" "$BOOT/bin/log" "$BOOT/bin/cmd"
export TEST_BOOT="$BOOT"
export PATH="$BOOT/bin:$PATH"
export PATHMASK_IGNORE_FAIL_GUARD=1

printf '%s\n' deny > "$BOOT/config/rule_mode.conf"
printf '%s\n' deny > "$BOOT/config/scope_mode.conf"
: > "$BOOT/config/app_profiles.conf"
: > "$BOOT/config/target_path.conf"
: > "$BOOT/config/global_target_path.conf"
: > "$BOOT/config/allow_target_path.conf"
printf '%s\n' 0 > "$BOOT/config/procguard.conf"
printf '%s\n' 0 > "$BOOT/config/auto_scene_debugfs.conf"
printf '%s\n' 0 > "$BOOT/config/wait_seconds.conf"
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' freeze > "$BOOT/config/clockguard_action_mode.conf"
printf '%s\n' einval > "$BOOT/config/clockguard_deny_mode.conf"
printf '%s\n' 'keymint,zn-*' > "$BOOT/config/clockguard_target_comms.conf"

reset_runtime() {
	: > "$BOOT/modules"
	: > "$BOOT/app-hide-writes"
	: > "$BOOT/rmmod-log"
	rm -f "$BOOT/insmod-args" "$BOOT/clockguard-insmod-args" \
		"$BOOT/rmmod-hide-value"
}

boot_service() {
	rm -f "$BOOT/insmod-args" "$BOOT/clockguard-insmod-args"
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=0 \
	PATHMASK_REQUIRE_RELOAD_RECEIPT=1 \
	PATHMASK_CLOCKGUARD_SYNC="${PATHMASK_CLOCKGUARD_SYNC:-0}" \
	sh "$BOOT/module/service.sh"
}

# Default-on hide makes an otherwise empty blacklist load pathmask.
reset_runtime
boot_service > "$BOOT/output"
grep -Fq 'app_hide_path=/sys/module/clockguard,/sys/module/pathmask' "$BOOT/insmod-args"
grep -Fxq 'PATHMASK_RELOAD_OK active' "$BOOT/output"
grep -Fxq '/sys/module/clockguard,/sys/module/pathmask' "$BOOT/app-hide-writes"
grep -q '^pathmask ' "$BOOT/modules"
printf '  ok empty deny loads pathmask with the default ClockGuard hide\n'

# With ClockGuard disabled, the original empty-blacklist behavior is unchanged.
reset_runtime
printf '%s\n' 0 > "$BOOT/config/clockguard.conf"
boot_service > "$BOOT/output"
[ ! -e "$BOOT/insmod-args" ]
grep -Fxq 'PATHMASK_RELOAD_OK empty-blacklist' "$BOOT/output"
[ ! -s "$BOOT/app-hide-writes" ]
printf '  ok disabled ClockGuard preserves the empty-blacklist skip\n'

# Hot toggles use the runtime writer and never rmmod pathmask.  The fake rmmod
# records the last hide value to prove clear-before-unload ordering.
reset_runtime
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' 1 > "$BOOT/config/clockguard_hide_sysfs.conf"
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled freeze einval' "$BOOT/output"
grep -Fxq '/sys/module/clockguard,/sys/module/pathmask' "$BOOT/app-hide-writes"
[ ! -s "$BOOT/rmmod-log" ]
printf '%s\n' 0 > "$BOOT/config/clockguard.conf"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK disabled' "$BOOT/output"
[ -z "$(cat "$BOOT/rmmod-hide-value")" ]
grep -Fxq 'clockguard' "$BOOT/rmmod-log"
! grep -Fq 'pathmask' "$BOOT/rmmod-log"
printf '  ok hot toggles preserve pathmask and clear hide before clockguard rmmod\n'

# The degraded receipt is emitted by the real apply path when the writer
# reports that direct-rmmod cleanup is unavailable.
reset_runtime
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' 1 > "$BOOT/config/clockguard_hide_sysfs.conf"
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
MOCK_HIDE_DEGRADED=1 sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled freeze einval' "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_HIDE_DEGRADED direct-rmmod-auto-cleanup-unavailable' "$BOOT/output"
printf '  ok degraded notifier state has an explicit service receipt\n'

# Enabling with no pathmask instance takes the normal service route once and
# returns both the reload and ClockGuard receipts.
reset_runtime
rm -f "$BOOT/config/boot_state"
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq 'PATHMASK_RELOAD_OK active' "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled freeze einval' "$BOOT/output"
grep -q '^pathmask ' "$BOOT/modules"
grep -q '^clockguard ' "$BOOT/modules"
grep -Fxq '/sys/module/clockguard,/sys/module/pathmask' "$BOOT/app-hide-writes"
printf '  ok hot enable loads a missing pathmask through the normal service route\n'

# Paused PathMask must never be silently resumed by a ClockGuard apply.
reset_runtime
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' 1 > "$BOOT/config/clockguard_hide_sysfs.conf"
printf '%s\n' 'state=paused' > "$BOOT/config/boot_state"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled freeze einval' "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_HIDE_PAUSED pathmask-paused' "$BOOT/output"
grep -q '^clockguard ' "$BOOT/modules"
! grep -q '^pathmask ' "$BOOT/modules"
[ ! -s "$BOOT/app-hide-writes" ]
rm -f "$BOOT/config/boot_state"
printf '  ok paused pathmask defers sysfs hide without silently resuming\n'

# When procguard loads/unloads while ClockGuard hide is active, include and
# then pre-trim /sys/module/procguard before rmmod procguard.
reset_runtime
: > "$BOOT/module/procguard.ko"
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' 1 > "$BOOT/config/clockguard_hide_sysfs.conf"
printf '%s\n' 1 > "$BOOT/config/procguard.conf"
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
sh "$BOOT/module/service.sh" --apply-procguard > "$BOOT/output"
grep -Fxq 'PATHMASK_PROCGUARD_OK enabled' "$BOOT/output"
[ "$(tail -n 1 "$BOOT/app-hide-writes")" = "/sys/module/clockguard,/sys/module/pathmask,/sys/module/procguard" ]
printf '%s\n' 0 > "$BOOT/config/procguard.conf"
sh "$BOOT/module/service.sh" --apply-procguard > "$BOOT/output"
grep -Fxq 'PATHMASK_PROCGUARD_OK disabled' "$BOOT/output"
[ "$(tail -n 1 "$BOOT/app-hide-writes")" = "/sys/module/clockguard,/sys/module/pathmask" ]
grep -Fxq 'procguard' "$BOOT/rmmod-log"
printf '  ok procguard toggle extends and pre-trims app_hide_path\n'

# Opt-out clears the rule without unloading ClockGuard; a failed clear blocks
# disable rather than leaving a stale inode rule behind.
reset_runtime
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' 0 > "$BOOT/config/clockguard_hide_sysfs.conf"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled freeze einval' "$BOOT/output"
[ -z "$(tail -n 1 "$BOOT/app-hide-writes")" ]
grep -q '^clockguard ' "$BOOT/modules"
[ ! -s "$BOOT/rmmod-log" ]
printf '%s\n' 1 > "$BOOT/config/clockguard_hide_sysfs.conf"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output"
grep -Fxq '/sys/module/clockguard,/sys/module/pathmask' "$BOOT/app-hide-writes"
printf '%s\n' 0 > "$BOOT/config/clockguard.conf"
: > "$BOOT/rmmod-log"
if MOCK_HIDE_FAIL=1 sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/output" 2>&1; then
	exit 1
fi
grep -q '^clockguard ' "$BOOT/modules"
[ ! -s "$BOOT/rmmod-log" ]
printf '  ok opt-out works and a failed clear prevents clockguard unload\n'

# An already-loaded pathmask is a valid result for the recursive ClockGuard
# route.  It must acknowledge the active instance rather than turning a race
# into a false failure; a real synchronization error must still fail.
reset_runtime
printf '%s\n' 1 > "$BOOT/config/clockguard.conf"
printf '%s\n' 1 > "$BOOT/config/clockguard_hide_sysfs.conf"
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
PATHMASK_CLOCKGUARD_SYNC=1
export PATHMASK_CLOCKGUARD_SYNC
boot_service > "$BOOT/output"
grep -Fxq 'PATHMASK_RELOAD_OK active' "$BOOT/output"
grep -Fxq '/sys/module/clockguard,/sys/module/pathmask' "$BOOT/app-hide-writes"
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
: > "$BOOT/app-hide-writes"
MOCK_HIDE_FAIL=1
export MOCK_HIDE_FAIL
if boot_service > "$BOOT/output" 2>&1; then
	exit 1
fi
unset MOCK_HIDE_FAIL
grep -Fq 'state=failed-clockguard-hide' "$BOOT/config/boot_state"
unset PATHMASK_CLOCKGUARD_SYNC
# An ordinary receipted reload must not inherit the ClockGuard-only success
# exception and falsely acknowledge a concurrent, differently configured load.
printf '%s\n' 'pathmask 4096 0 - Live' 'clockguard 4096 0 - Live' > "$BOOT/modules"
if boot_service > "$BOOT/output" 2>&1; then
	exit 1
fi
! grep -Fq 'PATHMASK_RELOAD_OK active' "$BOOT/output"
printf '  ok already-loaded ClockGuard sync is scoped and preserves ordinary reload failures\n'

# Execute the real writer body against a fake sysfs tree.  The lifecycle
# tests above intentionally replace it with a recorder, so this separate
# harness covers parameter names, readback, clear tolerance, and degradation.
mkdir -p "$BOOT/sys/module/pathmask/parameters"
printf '%s\n' 'pathmask 4096 0 - Live' > "$BOOT/modules"
: > "$BOOT/sys/module/pathmask/parameters/app_hide_path"
printf '%s\n' 1 > "$BOOT/sys/module/pathmask/parameters/app_hide_resolved"
printf '%s\n' 1 > "$BOOT/sys/module/pathmask/parameters/app_hide_notifier"
: > "$BOOT/warnings"
awk '
/^pathmask_app_hide_write\(\) \{$/ { copy = 1 }
copy { print }
copy && /^\}$/ { exit }
' "$ROOT/ksu-module/service.sh" | sed \
	-e "s|/proc/modules|$BOOT/modules|g" \
	-e "s|/sys/module/pathmask|$BOOT/sys/module/pathmask|g" \
	> "$BOOT/real-writer.sh"
cat > "$BOOT/run-real-writer.sh" <<'SH'
#!/bin/sh
set -eu
CLOCKGUARD_HIDE_DEGRADED=0
log_w() { printf '%s\n' "$*" >> "$TEST_BOOT/warnings"; }
. "$TEST_BOOT/real-writer.sh"
pathmask_app_hide_write /sys/module/clockguard,/sys/module/pathmask
[ "$(cat "$TEST_BOOT/sys/module/pathmask/parameters/app_hide_path")" = /sys/module/clockguard,/sys/module/pathmask ]
[ "$CLOCKGUARD_HIDE_DEGRADED" = 0 ]
printf '%s\n' 0 > "$TEST_BOOT/sys/module/pathmask/parameters/app_hide_resolved"
if pathmask_app_hide_write /sys/module/clockguard,/sys/module/pathmask; then
	exit 1
fi
printf '%s\n' 1 > "$TEST_BOOT/sys/module/pathmask/parameters/app_hide_resolved"
printf '%s\n' 0 > "$TEST_BOOT/sys/module/pathmask/parameters/app_hide_notifier"
pathmask_app_hide_write /sys/module/clockguard,/sys/module/pathmask
[ "$CLOCKGUARD_HIDE_DEGRADED" = 1 ]
[ -s "$TEST_BOOT/warnings" ]
pathmask_app_hide_write ""
[ -z "$(cat "$TEST_BOOT/sys/module/pathmask/parameters/app_hide_path")" ]
rm -f "$TEST_BOOT/sys/module/pathmask/parameters/app_hide_path"
pathmask_app_hide_write ""
if pathmask_app_hide_write /sys/module/clockguard,/sys/module/pathmask; then
	exit 1
fi
SH
chmod +x "$BOOT/run-real-writer.sh"
"$BOOT/run-real-writer.sh"
printf '  ok real app-hide writer verifies readback, clear tolerance, and notifier degradation\n'
