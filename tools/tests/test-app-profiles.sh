#!/bin/sh
# Run the production validator against test-only package and kernel fixtures.
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
. "$ROOT/ksu-module/app-profiles.sh"

pm_inventory_for_user() {
	case "$1" in
		0) printf '%s\n' \
			'package:com.example.notes uid:10123' \
			'package:com.example.reader uid:10146' \
			'package:com.example.shared uid:10147' \
			'package:com.example.also_shared uid:10147' \
			'package:com.example.unowned uid:99123' \
			'package:com.example.admin uid:1000' \
			'package:com.example.wronguser uid:1010123' ;;
		10) printf '%s\n' 'package:com.example.work uid:1010123' ;;
		*) return 1 ;;
	esac
}

compile() {
	CASE=$(mktemp -d "$WORK/case.XXXXXX")
	cat > "$CASE/conf"
	pm_compile_app_profiles "$CASE/conf" "$CASE" 0
}

reject() {
	if compile; then
		printf 'FAIL: accepted %s\n' "$1" >&2
		exit 1
	fi
	printf '  ok rejected %s\n' "$1"
}

printf 'per-app rule validation\n'
compile <<'CONF'
# profile fixture
app 0 com.example.notes 1 1
path /data/local/tmp/example with spaces
app 0 com.example.reader 1 0
path /data/local/tmp/reader
app 10 com.example.work 1 0
path /data/local/tmp/work
app 0 com.example.disabled 0 1
path /data/local/tmp/disabled
CONF
[ "$APP_PROFILE_COUNT" = 3 ]
grep -Fxq '10123 1 /data/local/tmp/example with spaces' "$APP_PROFILE_RULES"
grep -Fxq '10146 0 /data/local/tmp/reader' "$APP_PROFILE_RULES"
grep -Fxq '1010123 0 /data/local/tmp/work' "$APP_PROFILE_RULES"
printf '  ok exact user/flag/path and inactive profile coverage\n'

compile <<'CONF'
app 0 com.example.notes 1 1
app 0 com.example.off 0 0
path /data/local/tmp/off
CONF
[ "$APP_PROFILE_COUNT" = 0 ]
[ ! -s "$APP_PROFILE_RULES" ]
printf '  ok enabled empty and disabled nonempty profiles cannot combine\n'

for pname in shared unowned admin wronguser note; do
	reject "invalid ownership for $pname" <<CONF
app 0 com.example.$pname 1 0
path /data/local/tmp/fixture
CONF
done
# Each ownership failure names its cause so the WebUI can explain it.
expect_error() {
	EXPECTED="$1"
	if compile; then
		printf 'FAIL: accepted config expecting: %s\n' "$EXPECTED" >&2
		exit 1
	fi
	if [ "$APP_PROFILE_ERROR" != "$EXPECTED" ]; then
		printf 'FAIL: expected "%s", got "%s"\n' "$EXPECTED" "$APP_PROFILE_ERROR" >&2
		exit 1
	fi
	printf '  ok error: %s\n' "$EXPECTED"
}
expect_error 'package com.example.note is not installed for user 0' <<'CONF'
app 0 com.example.note 1 0
path /data/local/tmp/fixture
CONF
expect_error 'com.example.shared shares UID 10147 with com.example.also_shared; use a UID rule (uid 10147) instead' <<'CONF'
app 0 com.example.shared 1 0
path /data/local/tmp/fixture
CONF
expect_error 'UID 99123 of com.example.unowned is not an ordinary app UID for user 0' <<'CONF'
app 0 com.example.unowned 1 0
path /data/local/tmp/fixture
CONF
expect_error 'UID 1010123 of com.example.wronguser is not an ordinary app UID for user 0' <<'CONF'
app 0 com.example.wronguser 1 0
path /data/local/tmp/fixture
CONF
expect_error 'cannot query package manager for user 7' <<'CONF'
app 7 com.example.notes 1 0
path /data/local/tmp/fixture
CONF
# A disabled shared-UID app line is never resolved, so it stays accepted.
compile <<'CONF'
app 0 com.example.shared 0 0
path /data/local/tmp/fixture
CONF

# pm_resolve_profile_uid exit statuses against fixed inventories.
RESOLVE_INV="$WORK/resolve-inventory"
printf '%s\n' 'package:com.google.android.gms uid:10123' \
	'package:com.google.android.gsf uid:10123' \
	'package:com.example.unique uid:10200' \
	'package:com.example.system uid:1000' \
	'package:com.example.dup uid:10300' \
	'package:com.example.dup uid:10301' > "$RESOLVE_INV"
resolve_case() {
	RC=0
	OUT=$(pm_resolve_profile_uid "$1" "$2" "$3") || RC=$?
	if [ "$RC" != "$4" ] || [ "$OUT" != "$5" ]; then
		printf 'FAIL: resolve %s %s: rc=%s out="%s" (want %s "%s")\n' "$1" "$2" "$RC" "$OUT" "$4" "$5" >&2
		exit 1
	fi
}
resolve_case 0 com.example.unique "$RESOLVE_INV" 0 10200
resolve_case 0 com.example.absent "$RESOLVE_INV" 3 ''
resolve_case 0 com.google.android.gms "$RESOLVE_INV" 4 '10123 com.google.android.gsf'
resolve_case 0 com.google.android.gsf "$RESOLVE_INV" 4 '10123 com.google.android.gms'
resolve_case 0 com.example.system "$RESOLVE_INV" 5 1000
resolve_case 10 com.example.unique "$RESOLVE_INV" 5 10200
resolve_case 0 com.example.dup "$RESOLVE_INV" 6 ''
: > "$WORK/empty-inventory"
resolve_case 0 com.example.unique "$WORK/empty-inventory" 3 ''
printf '  ok resolver distinguishes unique, missing, shared, out-of-range, duplicate and empty inventories\n'

# Orphan and repeated paths are well formed but belong to no new rule: they
# are ignored with a numbered warning instead of discarding every rule (#24).
compile <<'CONF'
# a failed hand-written append left these behind
path /data/local/tmp/orphan-a
path /data/local/tmp/orphan-b
app 0 com.example.notes 1 0
path /data/local/tmp/sample
path /data/local/tmp/sample
app 0 com.example.reader 1 1
CONF
[ "$APP_PROFILE_COUNT" = 1 ]
grep -Fxq '10123 0 /data/local/tmp/sample' "$APP_PROFILE_RULES"
[ "$(wc -l < "$APP_PROFILE_WARNINGS" | tr -d ' ')" = 3 ]
grep -Fxq 'line 2: path without a preceding app/uid line: path /data/local/tmp/orphan-a' "$APP_PROFILE_WARNINGS"
grep -Fxq 'line 3: path without a preceding app/uid line: path /data/local/tmp/orphan-b' "$APP_PROFILE_WARNINGS"
grep -Fxq 'line 6: duplicate path: path /data/local/tmp/sample' "$APP_PROFILE_WARNINGS"
printf '  ok orphan and repeated paths are ignored with line-numbered warnings\n'
compile <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/sample
CONF
[ ! -s "$APP_PROFILE_WARNINGS" ]
printf '  ok a clean configuration has no warnings\n'

reject 'malformed orphan path' <<'CONF'
path relative/orphan
app 0 com.example.notes 1 0
CONF
reject 'comma in a path' <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/sample,name
CONF
reject 'semicolon in a path' <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/sample;name
CONF
reject 'duplicate profile' <<'CONF'
app 0 com.example.notes 1 0
app 0 com.example.notes 0 1
CONF

# A rejected file names the line, the reason and the (sanitized) content.
expect_error 'invalid app profile configuration: line 3: invalid path: path /data/local/tmp/sample,name' <<'CONF'
app 0 com.example.notes 1 0
# comment
path /data/local/tmp/sample,name
CONF
expect_error 'invalid app profile configuration: line 2: duplicate app entry: app 0 com.example.notes 0 1' <<'CONF'
app 0 com.example.notes 1 0
app 0 com.example.notes 0 1
CONF
expect_error 'invalid app profile configuration: line 1: invalid uid line: uid 1000 1 1' <<'CONF'
uid 1000 1 1
path /data/local/tmp/sample
CONF
expect_error 'invalid app profile configuration: line 2: unrecognized line: paths /data/local/tmp/typo' <<'CONF'
app 0 com.example.notes 1 0
paths /data/local/tmp/typo
CONF
printf 'app 0 com.example.notes 1 0\npath /data/local/tmp/tab\there\n' |
	expect_error 'invalid app profile configuration: line 2: invalid path: path /data/local/tmp/tab?here'
{
	printf 'app 0 com.example.notes 1 0\npath /'
	awk 'BEGIN { for (i=0; i<120; i++) printf "b"; printf "\n" }'
} > "$WORK/long-ok.conf"
# 121-byte paths are valid; only the report is shortened.
compile < "$WORK/long-ok.conf"
[ "$APP_PROFILE_COUNT" = 1 ]
{
	printf 'app 0 com.example.notes 1 0\nbogus '
	awk 'BEGIN { for (i=0; i<200; i++) printf "c"; printf "\n" }'
} > "$WORK/long-bad.conf"
if compile < "$WORK/long-bad.conf"; then exit 1; fi
case "$APP_PROFILE_ERROR" in
	'invalid app profile configuration: line 2: unrecognized line: bogus cccc'*'...') ;;
	*) printf 'FAIL: long line not shortened: %s\n' "$APP_PROFILE_ERROR" >&2; exit 1 ;;
esac
printf '  ok long offending lines are shortened in the report\n'
# An enabled entry without paths installs nothing and is not an error.
compile <<'CONF'
app 0 com.example.reader 1 1
app 0 com.example.notes 1 0
path /data/local/tmp/sample
CONF
[ "$APP_PROFILE_COUNT" = 1 ]
[ ! -s "$APP_PROFILE_WARNINGS" ]
printf '  ok an enabled entry without paths is accepted and installs nothing\n'
{
	printf 'app 0 com.example.notes 1 0\npath /'
	awk 'BEGIN { for (i=0; i<255; i++) printf "a"; printf "\n" }'
} | reject 'path beyond the kernel byte limit'
{
	printf 'app 0 com.example.notes 1 0\npath /sample\000name\n'
} | reject 'NUL in configuration'

if pm_legacy_scope_resolved allow '' || pm_legacy_scope_resolved deny ''; then
	printf 'FAIL: legacy scope without UIDs would load\n' >&2; exit 1
fi
pm_legacy_scope_resolved allow 10123
pm_legacy_scope_resolved global ''
printf '  ok empty scoped UID sets block legacy paths\n'

compile <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/fixture
CONF
APP_PROFILE_PARAM="$WORK/kernel-receipt"
: > "$APP_PROFILE_PARAM"
TRACE="$WORK/commands"
# Model of pm_app_profiles_set(): an unresolvable path (-ENOENT/-ENOTDIR)
# fails its add without poisoning the generation; any other rejected add
# poisons it so the commit fails. KERNEL=legacy models a .ko that poisons on
# every failure, KERNEL=stale one that acknowledges a different count.
KERNEL=current
MISSING_PATHS=' /system/bin/su /data/local/tmp/gone '
INVALID_PATHS=' /data/local/tmp/einval '
K_GEN=''
K_COUNT=0
K_REJECTED=0
pm_write_app_profile() {
	printf '%s\n' "${1}" >> "$TRACE"
	set -- ${1}
	case "$1" in
		begin) K_GEN=$2; K_COUNT=0; K_REJECTED=0; return 0 ;;
		abort) K_GEN=''; return 0 ;;
	esac
	[ "$2" = "$K_GEN" ] || return 1
	case "$1" in
		add)
			[ "$K_REJECTED" = 0 ] || return 1
			K_PATH=$5
			case "$MISSING_PATHS" in
				*" $K_PATH "*) [ "$KERNEL" != legacy ] || K_REJECTED=1; return 1 ;;
			esac
			case "$INVALID_PATHS" in
				*" $K_PATH "*) K_REJECTED=1; return 1 ;;
			esac
			K_COUNT=$((K_COUNT + 1))
			;;
		commit)
			[ "$K_REJECTED" = 0 ] || return 1
			[ "$KERNEL" != stale ] || K_COUNT=$((K_COUNT + 7))
			printf '%s %s\n' "$K_GEN" "$K_COUNT" > "$APP_PROFILE_PARAM"
			K_GEN=''
			;;
	esac
}
pm_apply_app_profiles 123
[ "$(cat "$APP_PROFILE_PARAM")" = '123 1' ] && [ "$APP_PROFILE_COUNT" = 1 ] && [ -z "$APP_PROFILE_SKIPPED" ]
printf '  ok clean transaction commits and is acknowledged\n'

compile <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/keep-a
path /system/bin/su
path /data/local/tmp/keep-b
uid 10571 1 1
path /data/local/tmp/gone
path /data/local/tmp/keep-c
CONF
: > "$TRACE"
pm_apply_app_profiles 124
[ "$(cat "$APP_PROFILE_PARAM")" = '124 3' ] && [ "$APP_PROFILE_COUNT" = 3 ]
[ "$APP_PROFILE_SKIPPED" = '10123 /system/bin/su
10571 /data/local/tmp/gone
' ]
grep -Fxq 'commit 124' "$TRACE"
if grep -Fxq 'abort 124' "$TRACE"; then exit 1; fi
printf '  ok unresolvable paths are skipped and reported while the rest commit\n'

KERNEL=legacy
: > "$TRACE"
printf '9 9\n' > "$APP_PROFILE_PARAM"
if pm_apply_app_profiles 125; then exit 1; fi
[ "$APP_PROFILE_ERROR" = 'kernel did not accept path 2 for uid 10123 (/system/bin/su)' ]
grep -Fxq 'abort 125' "$TRACE"
[ "$(cat "$APP_PROFILE_PARAM")" = '9 9' ] && [ -z "$APP_PROFILE_SKIPPED" ]
printf '  ok a kernel that poisons on missing paths still rolls back with a precise error\n'

KERNEL=current
compile <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/keep-a
path /data/local/tmp/einval
path /system/bin/su
CONF
: > "$TRACE"
if pm_apply_app_profiles 126; then exit 1; fi
[ "$APP_PROFILE_ERROR" = 'kernel did not accept path 2 for uid 10123 (/data/local/tmp/einval)' ]
grep -Fxq 'abort 126' "$TRACE"
[ "$(cat "$APP_PROFILE_PARAM")" = '9 9' ]
printf '  ok any other rejected path still aborts the whole transaction\n'

KERNEL=stale
compile <<'CONF'
app 0 com.example.notes 1 0
path /data/local/tmp/keep-a
path /system/bin/su
CONF
if pm_apply_app_profiles 127; then exit 1; fi
[ "$APP_PROFILE_ERROR" = 'kernel did not acknowledge the requested app rules' ]
KERNEL=current
printf '122 1\n' > "$APP_PROFILE_PARAM"
pm_write_app_profile() { printf '%s\n' "${1}" >> "$TRACE"; }
if pm_apply_app_profiles 123; then exit 1; fi
printf '  ok acknowledgment must match generation and accepted path count\n'

# Exercise the actual service routes with no device access and a fake insmod.
# Keep fixed kernel paths out of the test copy and verify the emitted arguments.
BOOT="$WORK/boot"
mkdir "$BOOT" "$BOOT/bin" "$BOOT/module"
: > "$BOOT/modules"
: > "$BOOT/module/pathmask.ko"
sed -e "s|^PERSIST_DIR=.*|PERSIST_DIR=\"$BOOT/config\"|" \
	-e "s|^LEGACY_PERSIST_DIR=.*|LEGACY_PERSIST_DIR=\"$BOOT/unused\"|" \
	-e "s|/proc/modules|$BOOT/modules|g" \
	"$ROOT/ksu-module/service.sh" > "$BOOT/module/service.sh"
cp "$ROOT/ksu-module/app-profiles.sh" "$BOOT/module/app-profiles.sh"
# The compiler above is covered end-to-end; don't touch real kernel parameters.
cat >> "$BOOT/module/app-profiles.sh" <<'SH'

pm_apply_app_profiles() { cp "$APP_PROFILE_RULES" "$TEST_BOOT/committed"; }
SH
cat > "$BOOT/bin/insmod" <<'SH'
#!/bin/sh
case "$1" in
	*/procguard.ko)
		printf '%s\n' 'procguard 4096 0 - Live' >> "$TEST_BOOT/modules"
		: > "$TEST_BOOT/companion-loaded" ;;
	*/clockguard.ko)
		printf '%s\n' 'clockguard 4096 0 - Live' >> "$TEST_BOOT/modules"
		printf '%s\n' "$@" > "$TEST_BOOT/clockguard-insmod-args" ;;
	*) printf '%s\n' "$@" > "$TEST_BOOT/insmod-args" ;;
esac
SH
cat > "$BOOT/bin/cmd" <<'SH'
#!/bin/sh
[ "$1 $2 $3" = 'package list packages' ] || exit 1
printf '%s\n' 'package:com.example.notes uid:10123'
SH
printf '%s\n' '#!/bin/sh' 'exit 0' > "$BOOT/bin/log"
chmod +x "$BOOT/bin/insmod" "$BOOT/bin/log" "$BOOT/bin/cmd"
export TEST_BOOT="$BOOT"
export PATH="$BOOT/bin:$PATH"
mkdir "$BOOT/config"
SHARED="$BOOT/shared"
APP_PATH="$BOOT/own"
: > "$SHARED"
: > "$APP_PATH"
printf '%s\n' "$SHARED" > "$BOOT/config/target_path.conf"
printf '%s\n' deny > "$BOOT/config/scope_mode.conf"
printf '%s\n' 10199 > "$BOOT/config/deny_uids.conf"
printf '%s\n' 10211 > "$BOOT/config/allow_uids.conf"
printf '%s\n' 'app 0 com.example.notes 1 0' "path $APP_PATH" > "$BOOT/config/app_profiles.conf"

boot_rules() {
	rm -f "$BOOT/insmod-args" "$BOOT/committed"
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=0 PATHMASK_RULE_MODE_REQUEST="$1" \
		sh "$BOOT/module/service.sh"
}

# Fresh install: initializes directly to rule_mode=deny with an empty app list.
rm -rf "$BOOT/config"
mkdir "$BOOT/config"
boot_rules ''
[ "$(cat "$BOOT/config/rule_mode.conf")" = deny ]
[ ! -e "$BOOT/insmod-args" ]
[ ! -e "$BOOT/config/deny_packages.conf" ]
[ ! -e "$BOOT/config/v2_migration_report" ]
grep -Fxq 'state=skipped-empty-targets' "$BOOT/config/boot_state"
printf '  ok fresh install initializes rule_mode=deny with an empty app list\n'

# Upgrade from v2.8.3 global / allow: copy into independent global_* or allow_* files without touching other modes.
rm -rf "$BOOT/config"
mkdir "$BOOT/config"
printf '%s\n' "$SHARED" > "$BOOT/config/target_path.conf"
printf '%s\n' 0 > "$BOOT/config/hide_dirents.conf"
printf '%s\n' global > "$BOOT/config/scope_mode.conf"
printf '%s\n' com.example.notes > "$BOOT/config/deny_packages.conf"
boot_rules ''
[ "$(cat "$BOOT/config/rule_mode.conf")" = global ]
grep -Fxq "$SHARED" "$BOOT/config/global_target_path.conf"
[ "$(cat "$BOOT/config/global_hide_dirents.conf")" = 0 ]
[ ! -s "$BOOT/config/allow_target_path.conf" ]
grep -Fxq "target_paths=$SHARED" "$BOOT/insmod-args"
grep -Fxq 'hide_dirents=0' "$BOOT/insmod-args"
grep -Fxq 'scope_mode=global' "$BOOT/insmod-args"
[ ! -e "$BOOT/committed" ]
[ ! -e "$BOOT/config/v2_migration_report" ]

rm -rf "$BOOT/config"
mkdir "$BOOT/config"
printf '%s\n' "$SHARED" > "$BOOT/config/target_path.conf"
printf '%s\n' 0 > "$BOOT/config/hide_dirents.conf"
printf '%s\n' allow > "$BOOT/config/scope_mode.conf"
printf '%s\n' 10211 > "$BOOT/config/allow_uids.conf"
boot_rules ''
[ "$(cat "$BOOT/config/rule_mode.conf")" = allow ]
grep -Fxq "$SHARED" "$BOOT/config/allow_target_path.conf"
[ "$(cat "$BOOT/config/allow_hide_dirents.conf")" = 0 ]
[ ! -s "$BOOT/config/global_target_path.conf" ]
grep -Fxq "target_paths=$SHARED" "$BOOT/insmod-args"
grep -Fxq 'hide_dirents=0' "$BOOT/insmod-args"
grep -Fxq 'scope_mode=allow' "$BOOT/insmod-args"
grep -Fxq 'deny_uids=0,1000,2000,10211' "$BOOT/insmod-args"
[ ! -e "$BOOT/committed" ]
[ ! -e "$BOOT/config/v2_migration_report" ]
printf '  ok upgrade from global or allow populates only that mode and skips profile migration\n'

# Upgrade from earlier V2 test build (has rule_mode.conf=global + legacy target_path.conf, no global_target_path.conf).
rm -rf "$BOOT/config"
mkdir "$BOOT/config"
printf '%s\n' global > "$BOOT/config/rule_mode.conf"
printf '%s\n' "$SHARED" > "$BOOT/config/target_path.conf"
printf '%s\n' 1 > "$BOOT/config/hide_dirents.conf"
: > "$BOOT/config/.migrated-profile-paths"
boot_rules ''
grep -Fxq "$SHARED" "$BOOT/config/global_target_path.conf"
grep -Fxq "target_paths=$SHARED" "$BOOT/insmod-args"
[ ! -e "$BOOT/config/.migrated-profile-paths" ]
printf '  ok upgrade from pre-decoupled V2 build moves active mode paths to global_* and drops marks\n'

# Upgrade from v2.8.3 deny: auto-migrates legacy shared paths to per-app profiles on first boot.
rm -rf "$BOOT/config"
mkdir "$BOOT/config"
printf '%s\n' "$SHARED" 'dir:/dev/???/scene_mode_category' "$BOOT/missing-on-upgrade" > "$BOOT/config/target_path.conf"
printf '%s\n' deny > "$BOOT/config/scope_mode.conf"
printf '%s\n' com.example.notes > "$BOOT/config/deny_packages.conf"
printf '%s\n' 1 > "$BOOT/config/hide_dirents.conf"
boot_rules ''
[ "$(cat "$BOOT/config/rule_mode.conf")" = deny ]
grep -Fxq 'app 0 com.example.notes 1 1' "$BOOT/config/app_profiles.conf"
grep -Fxq "path $SHARED" "$BOOT/config/app_profiles.conf"
grep -Fxq 'target_paths=' "$BOOT/insmod-args"
grep -Fxq 'profile_mode=1' "$BOOT/insmod-args"
grep -Fxq "10123 1 $SHARED" "$BOOT/committed"
grep -Fxq 'PATHMASK_MIGRATION path dir:/dev/???/scene_mode_category' "$BOOT/config/v2_migration_report"
[ -s "$BOOT/config/deny_packages.conf" ]
printf '  ok upgrade from legacy blacklist auto-migrates on first boot and records report\n'

# PM unavailable during v2.8.3 deny upgrade defers migration without writing rule_mode.conf.
rm -f "$BOOT/config/rule_mode.conf" "$BOOT/config/app_profiles.conf" "$BOOT/config/v2_migration_report"
cat > "$BOOT/bin/cmd" <<'SH'
#!/bin/sh
exit 1
SH
chmod +x "$BOOT/bin/cmd"
if boot_rules '' > "$BOOT/output" 2>&1; then exit 1; fi
[ ! -e "$BOOT/config/rule_mode.conf" ]
grep -Fxq 'state=failed-upgrade-migration' "$BOOT/config/boot_state"
cat > "$BOOT/bin/cmd" <<'SH'
#!/bin/sh
[ "$1 $2 $3" = 'package list packages' ] || exit 1
printf '%s\n' 'package:com.example.notes uid:10123'
SH
chmod +x "$BOOT/bin/cmd"
printf '  ok upgrade defers cleanly without losing state when package manager is unavailable\n'

# Restore fixture state for remaining rule-mode boot tests with decoupled per-mode files.
GLOBAL_ONLY="$BOOT/global-only"
ALLOW_ONLY="$BOOT/allow-only"
: > "$GLOBAL_ONLY"
: > "$ALLOW_ONLY"
rm -rf "$BOOT/config"
mkdir "$BOOT/config"
printf '%s\n' "$GLOBAL_ONLY" > "$BOOT/config/global_target_path.conf"
printf '%s\n' 1 > "$BOOT/config/global_hide_dirents.conf"
printf '%s\n' "$ALLOW_ONLY" > "$BOOT/config/allow_target_path.conf"
printf '%s\n' 0 > "$BOOT/config/allow_hide_dirents.conf"
printf '%s\n' 10211 > "$BOOT/config/allow_uids.conf"
printf '%s\n' 'app 0 com.example.notes 1 0' "path $APP_PATH" > "$BOOT/config/app_profiles.conf"
printf '%s\n' deny > "$BOOT/config/rule_mode.conf"

# --check-app-profiles --no-path-check validates syntax/UIDs even when a path is hidden from root (e.g., active Global mode).
printf '%s\n' 'app 0 com.example.notes 1 0' "path $BOOT/currently-hidden-by-global" > "$BOOT/hidden-profile"
if sh "$BOOT/module/service.sh" --check-app-profiles "$BOOT/hidden-profile" > /dev/null 2>&1; then exit 1; fi
sh "$BOOT/module/service.sh" --check-app-profiles --no-path-check "$BOOT/hidden-profile"
printf '  ok --check-app-profiles --no-path-check avoids self-hide deadlock before rmmod\n'

boot_rules deny > "$BOOT/output"
grep -Fxq 'target_paths=' "$BOOT/insmod-args"
grep -Fxq 'deny_uids=' "$BOOT/insmod-args"
grep -Fxq 'profile_mode=1' "$BOOT/insmod-args"
grep -Fxq "10123 0 $APP_PATH" "$BOOT/committed"
grep -Fxq 'PATHMASK_RULE_MODE_OK deny' "$BOOT/output"
printf '  ok selected blacklist uses only per-app rules\n'

# Dormant, malformed profiles cannot prevent global or allow from starting; global and allow stay decoupled.
printf '%s\n' 'invalid profile' > "$BOOT/config/app_profiles.conf"
boot_rules global > "$BOOT/output"
grep -Fxq "target_paths=$GLOBAL_ONLY" "$BOOT/insmod-args"
grep -Fxq 'hide_dirents=1' "$BOOT/insmod-args"
grep -Fxq 'scope_mode=global' "$BOOT/insmod-args"
grep -Fxq 'profile_mode=0' "$BOOT/insmod-args"
[ ! -e "$BOOT/committed" ]
grep -Fxq 'PATHMASK_RULE_MODE_OK global' "$BOOT/output"
printf '%s\n' allow > "$BOOT/config/rule_mode.conf"
boot_rules ''
grep -Fxq "target_paths=$ALLOW_ONLY" "$BOOT/insmod-args"
grep -Fxq 'hide_dirents=0' "$BOOT/insmod-args"
grep -Fxq 'scope_mode=allow' "$BOOT/insmod-args"
grep -Fxq 'deny_uids=0,1000,2000,10211' "$BOOT/insmod-args"
[ ! -e "$BOOT/committed" ]
printf '  ok global and whitelist read only their own decoupled path and hide_dirents files\n'

: > "$BOOT/config/allow_uids.conf"
: > "$BOOT/config/allow_system_uids.conf"
if boot_rules allow > "$BOOT/output" 2>&1; then exit 1; fi
[ ! -e "$BOOT/insmod-args" ]
if grep -q PATHMASK_RULE_MODE_OK "$BOOT/output"; then exit 1; fi
printf '  ok unresolved whitelist is not falsely acknowledged\n'

: > "$BOOT/config/app_profiles.conf"
boot_rules deny > "$BOOT/output"
[ ! -e "$BOOT/insmod-args" ]
grep -Fxq 'PATHMASK_RULE_MODE_OK deny' "$BOOT/output"
printf '  ok empty blacklist starts no module, without enabling shared paths\n'

printf '%s\n' deny > "$BOOT/config/rule_mode.conf"
printf '%s\n' 'app 0 com.example.notes 1 0' "path $APP_PATH" > "$BOOT/config/app_profiles.conf"
PATHMASK_SCENE_WATCH_RELOAD=1 PATHMASK_PROFILE_REQUEST=stale boot_rules global > "$BOOT/output"
grep -Fxq 'target_paths=' "$BOOT/insmod-args"
grep -Fxq 'scope_mode=deny' "$BOOT/insmod-args"
grep -Fxq "10123 0 $APP_PATH" "$BOOT/committed"
if grep -q 'PATHMASK_RULE_MODE_OK' "$BOOT/output"; then exit 1; fi
printf '  ok background service strips inherited trial and profile requests\n'

: > "$BOOT/module/procguard.ko"
printf '%s\n' 1 > "$BOOT/config/procguard.conf"
: > "$BOOT/config/app_profiles.conf"
PATHMASK_REQUIRE_RELOAD_RECEIPT=1 boot_rules '' > "$BOOT/output"
[ ! -f "$BOOT/insmod-args" ] && [ -f "$BOOT/companion-loaded" ]
grep -Fxq 'PATHMASK_RELOAD_OK empty-blacklist' "$BOOT/output"
printf '  ok empty blacklist preserves companion activation and returns the empty receipt\n'

printf '%s\n' global > "$BOOT/config/rule_mode.conf"
printf '%s\n' "$BOOT/missing" > "$BOOT/config/global_target_path.conf"
if PATHMASK_REQUIRE_RELOAD_RECEIPT=1 boot_rules '' > "$BOOT/output" 2>&1; then exit 1; fi
[ ! -e "$BOOT/insmod-args" ]
if grep -q 'PATHMASK_RELOAD_OK' "$BOOT/output"; then exit 1; fi
printf '  ok shared-mode skip returns no successful reload receipt\n'

# Scene's late mount is pending and the detached watcher owns the load.
printf '%s\n' '#!/bin/sh' ': > "$TEST_BOOT/watcher-started"' > "$BOOT/module/scene-debugfs-watch.sh"
printf '%s\n' 1 > "$BOOT/config/auto_scene_debugfs.conf"
: > "$BOOT/config/global_target_path.conf"
PATHMASK_REQUIRE_RELOAD_RECEIPT=1 boot_rules global > "$BOOT/output"
[ ! -e "$BOOT/insmod-args" ]
grep -Fxq 'PATHMASK_RELOAD_OK scene-pending' "$BOOT/output"
grep -Fxq 'PATHMASK_RULE_MODE_OK global' "$BOOT/output"
for _ in 1 2 3 4 5; do [ -e "$BOOT/watcher-started" ] && break; sleep 1; done
[ -e "$BOOT/watcher-started" ]
printf '%s\n' 0 > "$BOOT/config/auto_scene_debugfs.conf"
printf '%s\n' "$BOOT/missing" > "$BOOT/config/global_target_path.conf"
printf '  ok pending Scene mount is acknowledged once the watcher owns it\n'

# Keep every operation on synthetic local inputs; no real watchers or modules.
cat > "$BOOT/bin/rmmod" <<'SH'
#!/bin/sh
: > "$TEST_BOOT/unload-attempted"
exit 1
SH
chmod +x "$BOOT/bin/rmmod"
sed -e "s|^PERSIST_DIR=.*|PERSIST_DIR=\"$BOOT/config\"|" -e "s|/proc/modules|$BOOT/modules|g" \
	"$ROOT/ksu-module/scene-debugfs-watch.sh" | awk '
	/^case "\$WATCH_SECONDS" in/ {
		print "scene_package_status() { printf installed; }"
		print "find_scene_debugfs() { return 0; }"
		print "running_targets_include_found() { return 1; }"
	}
	{ print }
' > "$BOOT/module/scene-debugfs-watch.sh"
printf '%s\n' 'pathmask 4096 0 - Live' >> "$BOOT/modules"
printf '%s\n' allow > "$BOOT/config/rule_mode.conf"
printf '%s\n' 1 > "$BOOT/config/auto_scene_debugfs.conf"
LOCK="$BOOT/config/.profile-apply-lock"
mkdir "$LOCK"
printf '%s\n' "$$" > "$LOCK/pid"
PATHMASK_RULE_MODE_REQUEST=allow PATHMASK_SCENE_WATCH_SECONDS=6 sh "$BOOT/module/scene-debugfs-watch.sh" &
watcher=$!
sleep 3
[ ! -e "$BOOT/unload-attempted" ]
printf '%s\n' deny > "$BOOT/config/rule_mode.conf"
rm -f "$LOCK/pid"
rmdir "$LOCK"
wait "$watcher"
[ ! -e "$BOOT/unload-attempted" ]
printf '  ok watcher waits for the transaction and stops after blacklist commit\n'

# A lock whose owner died must not block the watcher for its whole window.
cat > "$BOOT/bin/rmmod" <<'SH'
#!/bin/sh
: > "$TEST_BOOT/unload-attempted"
exit 0
SH
printf '%s\n' "$GLOBAL_ONLY" > "$BOOT/config/global_target_path.conf"
printf '%s\n' global > "$BOOT/config/rule_mode.conf"
sh -c 'exit 0' &
dead=$!
wait "$dead"
mkdir "$LOCK"
printf '%s\n' "$dead" > "$LOCK/pid"
PATHMASK_SCENE_WATCH_SECONDS=20 sh "$BOOT/module/scene-debugfs-watch.sh"
[ -e "$BOOT/unload-attempted" ]
[ ! -e "$LOCK" ]
printf '  ok watcher reclaims a reload lock left by a dead owner\n'

# A boot run cannot overlap a WebUI transaction; a surviving lock is stale.
mkdir "$LOCK"
printf '%s\n' "$$" > "$LOCK/pid"
boot_rules '' > /dev/null 2>&1 || true
[ ! -e "$LOCK" ]
mkdir "$LOCK"
printf '%s\n' "$$" > "$LOCK/pid"
PATHMASK_REQUIRE_RELOAD_RECEIPT=1 boot_rules '' > /dev/null 2>&1 || true
[ -e "$LOCK/pid" ]
rm -f "$LOCK/pid"
rmdir "$LOCK"
printf '  ok boot clears a stale reload lock but WebUI reloads keep it\n'

# One-time v2.8.x legacy blacklist upgrade + decoupled mode switching.
printf 'v2.8.x upgrade migration & decoupled mode switching\n'
: > "$BOOT/modules"
rm -rf "$BOOT/config"
mkdir "$BOOT/config"
rm -f "$BOOT/module/procguard.ko"
printf '%s\n' 0 > "$BOOT/config/procguard.conf"
printf '%s\n' 0 > "$BOOT/config/auto_scene_debugfs.conf"
cat > "$BOOT/bin/insmod" <<'SH'
#!/bin/sh
[ -z "${TEST_INSMOD_FAIL:-}" ] || exit 1
printf '%s\n' "$@" > "$TEST_BOOT/insmod-args"
SH
cat > "$BOOT/bin/cmd" <<'SH'
#!/bin/sh
[ "$1 $2 $3 $4" = 'package list packages --user' ] || exit 1
case "$5" in
	0) printf '%s\n' 'package:com.example.notes uid:10123' \
		'package:com.example.reader uid:10146' \
		'package:com.example.shared uid:10147' \
		'package:com.example.also_shared uid:10147' ;;
	10) printf '%s\n' 'package:com.example.work uid:1010123' ;;
	*) exit 1 ;;
esac
SH
chmod +x "$BOOT/bin/insmod" "$BOOT/bin/cmd"
CONF="$BOOT/config"
LEG_A="$BOOT/legacy-a"
LEG_B="$BOOT/legacy b"
: > "$LEG_A"
: > "$LEG_B"
printf '%s\n' deny > "$CONF/scope_mode.conf"
printf '%s\n' "$LEG_A" "any:grp:$LEG_B" 'dir:/dev/???/scene_mode_category' 'dir:/???' \
	"$BOOT/legacy-missing" '/bad,comma' '# note' "$LEG_A" > "$CONF/target_path.conf"
printf '%s\n' com.example.notes com.example.absent com.example.shared > "$CONF/deny_packages.conf"
printf '%s\n' '10146, 1010123' 10147 99999 > "$CONF/deny_uids.conf"
printf '%s\n' 0 > "$CONF/hide_dirents.conf"
printf '%s\n' 10211 > "$CONF/allow_uids.conf"
printf '%s\n' 'app 0 com.example.notes 1 1' "path $APP_PATH" > "$CONF/app_profiles.conf"

# Count how often a path occurs in one profile block.
profile_path_count() {
	awk -v key="app $1 $2 " -v want="path $3" '
		/^(app|uid) / { inside = index($0, key) == 1; next }
		inside && $0 == want { n++ }
		END { print n + 0 }
	' "$CONF/app_profiles.conf"
}

boot_rules '' > "$BOOT/output"
[ "$(cat "$CONF/rule_mode.conf")" = deny ]
grep -Fxq 'app 0 com.example.notes 1 1' "$CONF/app_profiles.conf"
grep -Fxq 'app 0 com.example.reader 1 0' "$CONF/app_profiles.conf"
grep -Fxq 'app 10 com.example.work 1 0' "$CONF/app_profiles.conf"
grep -Fxq 'uid 10147 1 0' "$CONF/app_profiles.conf"
if grep -q 'com.example.shared\|com.example.absent\|dir:/???' "$CONF/app_profiles.conf"; then exit 1; fi
for key in '0 com.example.notes' '0 com.example.reader' '10 com.example.work'; do
	# shellcheck disable=SC2086
	[ "$(profile_path_count $key "$LEG_A")" = 1 ]
	# shellcheck disable=SC2086
	[ "$(profile_path_count $key "$LEG_B")" = 1 ]
	# shellcheck disable=SC2086
	[ "$(profile_path_count $key 'dir:/dev/???/scene_mode_category')" = 1 ]
done
[ "$(profile_path_count 0 com.example.notes "$APP_PATH")" = 1 ]
[ "$(profile_path_count 0 com.example.reader "$APP_PATH")" = 0 ]
grep -Fxq "10146 0 $LEG_B" "$BOOT/committed"
grep -Fxq "10147 0 $LEG_A" "$BOOT/committed"
grep -Fxq "1010123 0 $LEG_A" "$BOOT/committed"
grep -Fxq "10123 1 $APP_PATH" "$BOOT/committed"
grep -Fxq 'target_paths=' "$BOOT/insmod-args"
grep -Fxq 'PATHMASK_MIGRATION active 13' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION app-merged 0 com.example.notes 3' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION app-new 10 com.example.work 3' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION uid-app 10146 com.example.reader' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION uid-rule 10147' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION skip-package com.example.absent' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION shared-uid com.example.shared 10147' "$CONF/v2_migration_report"
if grep -Fq 'skip-package com.example.shared' "$CONF/v2_migration_report"; then exit 1; fi
[ "$(grep -c '^uid 10147 ' "$CONF/app_profiles.conf")" = 1 ]
grep -Fxq 'PATHMASK_MIGRATION skip-uid 99999' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION path dir:/dev/???/scene_mode_category' "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION skip-invalid dir:/???' "$CONF/v2_migration_report"
grep -Fxq "PATHMASK_MIGRATION skip-missing $BOOT/legacy-missing" "$CONF/v2_migration_report"
grep -Fxq 'PATHMASK_MIGRATION skip-invalid /bad,comma' "$CONF/v2_migration_report"
[ ! -s "$CONF/global_target_path.conf" ]
[ ! -s "$CONF/allow_target_path.conf" ]
[ -s "$CONF/deny_packages.conf" ] && [ -s "$CONF/deny_uids.conf" ]
printf '  ok boot upgrade expands legacy blacklist across users and keeps global/allow empty\n'

# Switching between decoupled modes never mutates any other mode's config file.
printf '%s\n' "$GLOBAL_ONLY" > "$CONF/global_target_path.conf"
printf '%s\n' "$ALLOW_ONLY" > "$CONF/allow_target_path.conf"
cp "$CONF/app_profiles.conf" "$BOOT/profiles-snap"
cp "$CONF/global_target_path.conf" "$BOOT/global-snap"
cp "$CONF/allow_target_path.conf" "$BOOT/allow-snap"
apply_decoupled_mode() {
	if [ "$1" = deny ]; then
		sh "$BOOT/module/service.sh" --check-app-profiles --no-path-check "$CONF/app_profiles.conf" || return 31
	fi
	rm -f "$BOOT/insmod-args" "$BOOT/committed"
	PATHMASK_RULE_MODE_REQUEST="$1" PATHMASK_REQUIRE_RELOAD_RECEIPT=1 \
		PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=0 \
		sh "$BOOT/module/service.sh" > "$BOOT/output" 2>&1 || return 32
	grep -Fxq "PATHMASK_RULE_MODE_OK $1" "$BOOT/output" || return 32
	printf '%s\n' "$1" > "$CONF/rule_mode.conf"
}
if TEST_INSMOD_FAIL=1 apply_decoupled_mode global; then exit 1; fi
[ "$(cat "$CONF/rule_mode.conf")" = deny ]
apply_decoupled_mode global
[ "$(cat "$CONF/rule_mode.conf")" = global ]
grep -Fxq "target_paths=$GLOBAL_ONLY" "$BOOT/insmod-args"
apply_decoupled_mode allow
[ "$(cat "$CONF/rule_mode.conf")" = allow ]
grep -Fxq "target_paths=$ALLOW_ONLY" "$BOOT/insmod-args"
apply_decoupled_mode deny
[ "$(cat "$CONF/rule_mode.conf")" = deny ]
grep -Fxq 'target_paths=' "$BOOT/insmod-args"
grep -Fxq "10123 1 $APP_PATH" "$BOOT/committed"
cmp -s "$CONF/app_profiles.conf" "$BOOT/profiles-snap"
cmp -s "$CONF/global_target_path.conf" "$BOOT/global-snap"
cmp -s "$CONF/allow_target_path.conf" "$BOOT/allow-snap"
if ls "$CONF"/.migrated-* > /dev/null 2>&1; then exit 1; fi
printf '  ok switching across global, allow, and deny keeps all three configs completely decoupled\n'

# 256-path cap overflow (Option A): first 85 apps (85 * 3 = 255) stay enabled;
# overflow apps are preserved as disabled (enabled=0) with their paths intact.
CAP_WORK=$(mktemp -d "$WORK/cap.XXXXXX")
CAP_P1="$CAP_WORK/p1"; CAP_P2="$CAP_WORK/p2"; CAP_P3="$CAP_WORK/p3"
: > "$CAP_P1"; : > "$CAP_P2"; : > "$CAP_P3"
printf '%s\n' "$CAP_P1" "$CAP_P2" "$CAP_P3" > "$CAP_WORK/targets"
: > "$CAP_WORK/pkgs"
: > "$CAP_WORK/empty"
printf '1\n' > "$CAP_WORK/hide"
awk 'BEGIN { for (i = 1; i <= 90; i++) printf "com.example.app%03d\n", i }' > "$CAP_WORK/pkgs"
pm_inventory_for_user() {
	[ "$1" = 0 ] || return 1
	awk 'BEGIN { for (i = 1; i <= 90; i++) printf "package:com.example.app%03d uid:%d\n", i, 10000 + i }'
}
pm_migrate_legacy_deny "$CAP_WORK/missing" "$CAP_WORK/targets" "$CAP_WORK/pkgs" \
	"$CAP_WORK/empty" "$CAP_WORK/hide" "$CAP_WORK" > "$CAP_WORK/report"
pm_parse_app_profiles "$CAP_WORK/candidate" > "$CAP_WORK/parsed"
[ "$(wc -l < "$CAP_WORK/parsed")" -eq 255 ]
grep -Fxq 'app 0 com.example.app001 1 1' "$CAP_WORK/candidate"
grep -Fxq 'app 0 com.example.app085 1 1' "$CAP_WORK/candidate"
grep -Fxq 'app 0 com.example.app086 0 1' "$CAP_WORK/candidate"
grep -Fxq 'app 0 com.example.app090 0 1' "$CAP_WORK/candidate"
[ "$(grep -c '^PATHMASK_MIGRATION app-new ' "$CAP_WORK/report")" -eq 85 ]
[ "$(grep -c '^PATHMASK_MIGRATION app-capped ' "$CAP_WORK/report")" -eq 5 ]
grep -Fxq 'PATHMASK_MIGRATION active 255' "$CAP_WORK/report"
printf '  ok legacy migration caps active paths at 256 and keeps overflow apps disabled\n'

# Legacy blacklisted sharedUserId packages become one deduplicated UID rule.
SHARE_WORK=$(mktemp -d "$WORK/share.XXXXXX")
: > "$SHARE_WORK/p1"
printf '%s\n' "$SHARE_WORK/p1" > "$SHARE_WORK/targets"
printf '%s\n' com.google.android.gms com.google.android.gsf com.example.solo > "$SHARE_WORK/pkgs"
: > "$SHARE_WORK/empty"
printf '0\n' > "$SHARE_WORK/hide"
pm_inventory_for_user() {
	[ "$1" = 0 ] || return 1
	printf '%s\n' 'package:com.google.android.gms uid:10123' \
		'package:com.google.android.gsf uid:10123' 'package:com.example.solo uid:10200'
}
pm_migrate_legacy_deny "$SHARE_WORK/missing" "$SHARE_WORK/targets" "$SHARE_WORK/pkgs" \
	"$SHARE_WORK/empty" "$SHARE_WORK/hide" "$SHARE_WORK" > "$SHARE_WORK/report"
[ "$(grep -c '^uid 10123 1 0$' "$SHARE_WORK/candidate")" = 1 ]
grep -Fxq 'app 0 com.example.solo 1 0' "$SHARE_WORK/candidate"
if grep -q 'com.google' "$SHARE_WORK/candidate"; then exit 1; fi
grep -Fxq 'PATHMASK_MIGRATION shared-uid com.google.android.gms 10123' "$SHARE_WORK/report"
grep -Fxq 'PATHMASK_MIGRATION shared-uid com.google.android.gsf 10123' "$SHARE_WORK/report"
grep -Fxq 'PATHMASK_MIGRATION app-new uid 10123 1' "$SHARE_WORK/report"
pm_parse_app_profiles "$SHARE_WORK/candidate" > /dev/null
printf '  ok legacy sharedUserId packages migrate to one UID rule\n'

# Manual blacklist UID rules: ordinary app UIDs (user 0 & multi-user/dual-app),
# rejection of non-ordinary UIDs, and (uid, path) deduplication across app + uid rules.
UID_WORK=$(mktemp -d "$WORK/uid.XXXXXX")
UID_P1="$UID_WORK/p1"; UID_P2="$UID_WORK/p2"
: > "$UID_P1"; : > "$UID_P2"
pm_inventory_for_user() {
	[ "$1" = 0 ] || return 1
	printf 'package:com.example.notes uid:10123\n'
}
cat > "$UID_WORK/valid.conf" <<EOF
app 0 com.example.notes 1 0
path $UID_P1
uid 10123 1 1
path $UID_P1
path $UID_P2
uid 99910234 1 0
path $UID_P2
uid 1010123 0 1
path $UID_P1
EOF
pm_compile_app_profiles "$UID_WORK/valid.conf" "$UID_WORK" 1
[ "$APP_PROFILE_COUNT" -eq 3 ]
grep -Fxq "10123 1 $UID_P1" "$UID_WORK/rules"
grep -Fxq "10123 1 $UID_P2" "$UID_WORK/rules"
grep -Fxq "99910234 0 $UID_P2" "$UID_WORK/rules"
if grep -q '^1010123 ' "$UID_WORK/rules"; then exit 1; fi
printf '  ok manual ordinary-app UID rules compile, support multi-user UIDs, and deduplicate overlaps\n'

for BAD_UID in 0 1000 2000 9999 20000 99000 010123 2147483648; do
	BAD_CASE=$(mktemp -d "$WORK/baduid.XXXXXX")
	printf 'uid %s 1 1\npath %s\n' "$BAD_UID" "$UID_P1" > "$BAD_CASE/conf"
	if pm_compile_app_profiles "$BAD_CASE/conf" "$BAD_CASE" 0; then
		printf 'expected rejection for bad uid %s\n' "$BAD_UID" >&2
		exit 1
	fi
done
DUP_CASE=$(mktemp -d "$WORK/dupuid.XXXXXX")
printf 'uid 10199 1 0\npath %s\nuid 10199 1 1\npath %s\n' "$UID_P1" "$UID_P2" > "$DUP_CASE/conf"
if pm_compile_app_profiles "$DUP_CASE/conf" "$DUP_CASE" 0; then exit 1; fi
printf '  ok invalid and duplicate manual UID rules are rejected\n'

# Blacklist wildcard (???), parent dir (dir:), and OR-group (any:<group>:) expansion.
GLOB_WORK=$(mktemp -d "$WORK/glob.XXXXXX")
mkdir -p "$GLOB_WORK/glob/abc" "$GLOB_WORK/glob/xyz"
: > "$GLOB_WORK/glob/abc/marker"
: > "$GLOB_WORK/glob/xyz/marker"
: > "$GLOB_WORK/lit_hit"
cat > "$GLOB_WORK/ok.conf" <<EOF
uid 10123 1 1
path dir:$GLOB_WORK/glob/???/marker
path any:grp1:$GLOB_WORK/lit_hit
path any:grp1:$GLOB_WORK/lit_miss
EOF
pm_compile_app_profiles "$GLOB_WORK/ok.conf" "$GLOB_WORK" 1
[ "$APP_PROFILE_COUNT" -eq 3 ]
grep -Fxq "10123 1 $GLOB_WORK/glob/abc" "$GLOB_WORK/rules"
grep -Fxq "10123 1 $GLOB_WORK/glob/xyz" "$GLOB_WORK/rules"
grep -Fxq "10123 1 $GLOB_WORK/lit_hit" "$GLOB_WORK/rules"
if grep -q 'lit_miss' "$GLOB_WORK/rules"; then exit 1; fi

pm_compile_app_profiles "$GLOB_WORK/ok.conf" "$GLOB_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 3 ]

# Unsatisfied any:grp2 fails in check_mode=1 but skips cleanly in check_mode=2.
cat > "$GLOB_WORK/grp2.conf" <<EOF
uid 10123 1 0
path any:grp2:$GLOB_WORK/nope1
path any:grp2:$GLOB_WORK/nope2
EOF
if pm_compile_app_profiles "$GLOB_WORK/grp2.conf" "$GLOB_WORK" 1; then exit 1; fi
pm_compile_app_profiles "$GLOB_WORK/grp2.conf" "$GLOB_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 0 ]

# 0-match wildcard yields empty compiled rules in check_mode=2 without error.
cat > "$GLOB_WORK/zero.conf" <<EOF
uid 10123 1 0
path $GLOB_WORK/glob/???/absent
EOF
pm_compile_app_profiles "$GLOB_WORK/zero.conf" "$GLOB_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 0 ]

# dir:/top resolves to / and must be rejected across parse & compile.
printf 'uid 10123 1 0\npath dir:/top\n' > "$GLOB_WORK/rootdir.conf"
if pm_parse_app_profiles "$GLOB_WORK/rootdir.conf" > /dev/null 2>&1; then exit 1; fi
if pm_compile_app_profiles "$GLOB_WORK/rootdir.conf" "$GLOB_WORK" 1; then exit 1; fi
printf 'uid 10123 1 0\npath dir:/???\n' > "$GLOB_WORK/rootglob.conf"
if pm_parse_app_profiles "$GLOB_WORK/rootglob.conf" > /dev/null 2>&1; then exit 1; fi
printf '  ok blacklist ???/dir:/any:<group>: expansion, runtime missing fallback, and dir:/top guard work\n'

# check_mode=2 skips missing literal paths without aborting valid siblings in the same profile.
cat > "$GLOB_WORK/partial.conf" <<EOF
uid 10123 1 0
path $GLOB_WORK/lit_hit
path $GLOB_WORK/lit_missing
EOF
if pm_compile_app_profiles "$GLOB_WORK/partial.conf" "$GLOB_WORK" 1; then exit 1; fi
pm_compile_app_profiles "$GLOB_WORK/partial.conf" "$GLOB_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 1 ]
grep -Fxq "10123 0 $GLOB_WORK/lit_hit" "$GLOB_WORK/rules"
printf '  ok runtime check_mode=2 skips missing literal paths while preserving valid targets\n'

# Pre-reboot applyRuleMode (PATHMASK_RULE_MODE_REQUEST=deny) on an unmigrated v2.8.3 install migrates deny rules once without writing rule_mode.conf.
rm -rf "$CONF"
mkdir "$CONF"
cat > "$BOOT/bin/cmd" <<'SH'
#!/bin/sh
[ "$1 $2 $3 $4" = 'package list packages --user' ] || exit 1
[ "$5" = 0 ] && printf '%s\n' 'package:com.example.notes uid:10123'
SH
chmod +x "$BOOT/bin/cmd"
printf '%s\n' "$LEG_A" > "$CONF/target_path.conf"
printf '%s\n' deny > "$CONF/scope_mode.conf"
printf '%s\n' com.example.notes > "$CONF/deny_packages.conf"
printf '%s\n' 1 > "$CONF/hide_dirents.conf"
boot_rules deny > "$BOOT/output"
[ ! -e "$CONF/rule_mode.conf" ]
grep -Fxq 'PATHMASK_RULE_MODE_OK deny' "$BOOT/output"
grep -Fxq "10123 1 $LEG_A" "$BOOT/committed"
grep -Fxq 'app 0 com.example.notes 1 1' "$CONF/app_profiles.conf"
printf '  ok explicit pre-reboot deny mode request runs v2.8.3 migration without premature rule_mode write\n'

# ClockGuard companion boot + --apply-clockguard lifecycle.
: > "$BOOT/modules"
: > "$BOOT/module/clockguard.ko"
: > "$CONF/app_profiles.conf"
printf '%s\n' deny > "$CONF/rule_mode.conf"
printf '%s\n' 1 > "$CONF/clockguard.conf"
# This legacy lifecycle case uses a fake insmod without a sysfs parameter
# interface; exercise the new app-hide integration in its dedicated cases.
printf '%s\n' 0 > "$CONF/clockguard_hide_sysfs.conf"
printf '%s\n' block > "$CONF/clockguard_action_mode.conf"
printf '%s\n' einval > "$CONF/clockguard_deny_mode.conf"
printf '%s\n' 'keymint,zn-*' > "$CONF/clockguard_target_comms.conf"
cat > "$BOOT/bin/insmod" <<'SH'
#!/bin/sh
case "$1" in
	*/clockguard.ko)
		printf '%s\n' 'clockguard 4096 0 - Live' >> "$TEST_BOOT/modules"
		printf '%s\n' "$@" > "$TEST_BOOT/clockguard-insmod-args" ;;
	*) printf '%s\n' "$@" > "$TEST_BOOT/insmod-args" ;;
esac
SH
cat > "$BOOT/bin/rmmod" <<'SH'
#!/bin/sh
grep -v "^$1 " "$TEST_BOOT/modules" > "$TEST_BOOT/modules.tmp" || true
mv "$TEST_BOOT/modules.tmp" "$TEST_BOOT/modules"
SH
chmod +x "$BOOT/bin/insmod" "$BOOT/bin/rmmod"
rm -f "$BOOT/clockguard-insmod-args" "$BOOT/insmod-args"
PATHMASK_REQUIRE_RELOAD_RECEIPT=1 boot_rules '' > "$BOOT/output"
[ ! -f "$BOOT/insmod-args" ] && grep -Fxq 'action_mode=block' "$BOOT/clockguard-insmod-args"
grep -Fxq 'deny_mode=einval' "$BOOT/clockguard-insmod-args"
grep -Fxq 'target_comms=keymint,zn-*' "$BOOT/clockguard-insmod-args"
grep -Fxq 'PATHMASK_RELOAD_OK empty-blacklist' "$BOOT/output"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/cg-apply"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled block einval' "$BOOT/cg-apply"
printf '%s\n' freeze > "$CONF/clockguard_action_mode.conf"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/cg-apply"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK enabled freeze einval' "$BOOT/cg-apply"
printf '%s\n' 0 > "$CONF/clockguard.conf"
sh "$BOOT/module/service.sh" --apply-clockguard > "$BOOT/cg-apply"
grep -Fxq 'PATHMASK_CLOCKGUARD_OK disabled' "$BOOT/cg-apply"
! grep -q '^clockguard ' "$BOOT/modules"
printf '  ok clockguard companion loads with action_mode/deny_mode/target_comms and toggles via --apply-clockguard\n'

# Trailing slash normalization, deduplication, and descriptive kernel rejection errors.
SLASH_WORK=$(mktemp -d "$WORK/slash.XXXXXX")
SLASH_DIR="$SLASH_WORK/Android/data/com.byyoung.setting"
mkdir -p "$SLASH_DIR/sub"
cat > "$SLASH_WORK/slash.conf" <<EOF
uid 10123 1 1
path $SLASH_DIR/
path $SLASH_DIR
path dir:$SLASH_DIR/sub/
EOF
pm_compile_app_profiles "$SLASH_WORK/slash.conf" "$SLASH_WORK" 1
[ "$APP_PROFILE_COUNT" -eq 1 ]
grep -Fxq "10123 1 $SLASH_DIR" "$SLASH_WORK/rules"
APP_PROFILE_PARAM="$WORK/kernel-receipt-path"
: > "$APP_PROFILE_PARAM"
# The rejected add poisons the generation, so the commit fails as well.
pm_write_app_profile() {
	case "$1" in
		'add '*|'commit '*) return 1 ;;
	esac
	return 0
}
if pm_apply_app_profiles 456; then exit 1; fi
case "$APP_PROFILE_ERROR" in
	*"$SLASH_DIR"*) ;;
	*) printf 'expected rejected path in APP_PROFILE_ERROR, got: %s\n' "$APP_PROFILE_ERROR" >&2; exit 1 ;;
esac
printf '  ok trailing slashes normalize cleanly and rejected paths are named\n'

# Stale .profile-build.* / .profile-write.* sweep on boot and cleanup across retries.
printf '%s\n' deny > "$CONF/rule_mode.conf"
printf '%s\n' 0 > "$CONF/clockguard.conf"
printf '%s\n' 0 > "$CONF/procguard.conf"
: > "$BOOT/modules"
: > "$CONF/app_profiles.conf"
mkdir -p "$CONF/.profile-build.stale1" "$CONF/.profile-write.stale2"
PATHMASK_REQUIRE_RELOAD_RECEIPT=1 boot_rules '' > "$BOOT/output"
[ -d "$CONF/.profile-build.stale1" ] && [ -d "$CONF/.profile-write.stale2" ]
boot_rules '' > "$BOOT/output"
[ ! -e "$CONF/.profile-build.stale1" ] && [ ! -e "$CONF/.profile-write.stale2" ]
printf 'uid 10123 1 0\npath %s\n' "$BOOT/absent-wait-target" > "$CONF/app_profiles.conf"
PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=2 sh "$BOOT/module/service.sh" > "$BOOT/output" 2>&1
if ls -d "$CONF"/.profile-build.* > /dev/null 2>&1; then
	printf 'leaked .profile-build.* directory after wait loop\n' >&2
	exit 1
fi
printf '  ok stale staging dirs sweep on boot only and wait retries leave no .profile-build.* leaks\n'

# #24: ignored lines and kernel-skipped paths load the remaining rules and
# are reported in boot_state and to the WebUI; a broken file names its line.
cat >> "$BOOT/module/app-profiles.sh" <<'SH'

pm_apply_app_profiles() {
	cp "$APP_PROFILE_RULES" "$TEST_BOOT/committed"
	APP_PROFILE_SKIPPED="${TEST_SKIPPED:-}"
	if [ -n "$APP_PROFILE_SKIPPED" ]; then
		APP_PROFILE_COUNT=$((APP_PROFILE_COUNT - $(printf '%s' "$APP_PROFILE_SKIPPED" | wc -l)))
	fi
}
SH
: > "$BOOT/modules"
KEEP_PATH="$BOOT/keep-target"
: > "$KEEP_PATH"
printf '%s\n' "path $BOOT/orphan-a" "path $BOOT/orphan-b" 'app 0 com.example.notes 1 0' \
	"path $KEEP_PATH" "path $APP_PATH" > "$CONF/app_profiles.conf"
TEST_SKIPPED="10123 $APP_PATH
" boot_rules '' > "$BOOT/output" 2>&1
grep -Fxq 'state=loaded' "$CONF/boot_state"
grep -Fxq 'profile_ignored=2' "$CONF/boot_state"
grep -Fxq "profile_ignored_first=line 1: path without a preceding app/uid line: path $BOOT/orphan-a" "$CONF/boot_state"
grep -Fxq "profile_skipped=10123 $APP_PATH" "$CONF/boot_state"
grep -Fxq "10123 0 $KEEP_PATH" "$BOOT/committed"
printf '  ok boot loads the valid rules and records ignored lines and skipped paths\n'

sh "$BOOT/module/service.sh" --check-app-profiles --no-path-check "$CONF/app_profiles.conf" > "$BOOT/output"
grep -Fxq "app profiles: ignored line 2: path without a preceding app/uid line: path $BOOT/orphan-b" "$BOOT/output"
printf '  ok --check-app-profiles accepts and lists ignored lines\n'

STAGE_DIR="$CONF/.profile-write.t24"
mkdir -p "$STAGE_DIR"
printf '%s\n' 'app 0 com.example.notes 1 0' "path $KEEP_PATH" "path $APP_PATH" > "$STAGE_DIR/candidate"
: > "$BOOT/modules"
TEST_SKIPPED="10123 $APP_PATH
" PATHMASK_PROFILE_REQUEST=4242 PATHMASK_APP_PROFILES_STAGE="$STAGE_DIR/candidate" boot_rules '' > "$BOOT/output" 2>&1
grep -Fxq "PATHMASK_APP_PROFILES_SKIPPED 10123 $APP_PATH" "$BOOT/output"
grep -Fxq 'PATHMASK_APP_PROFILES_OK 4242 1' "$BOOT/output"
[ "$(grep -n 'PATHMASK_APP_PROFILES_SKIPPED' "$BOOT/output" | cut -d: -f1)" -lt "$(grep -n 'PATHMASK_APP_PROFILES_OK' "$BOOT/output" | cut -d: -f1)" ]
printf '  ok a WebUI apply receives skipped paths before its receipt\n'
rm -rf "$STAGE_DIR"

printf '%s\n' 'app 0 com.example.notes 1 0' "path $KEEP_PATH" 'path relative/typo' > "$CONF/app_profiles.conf"
: > "$BOOT/modules"
boot_rules '' > "$BOOT/output" 2>&1 || true
grep -Fxq 'state=failed-app-profiles' "$CONF/boot_state"
grep -Fxq 'detail=invalid app profile configuration: line 3: invalid path: path relative/typo' "$CONF/boot_state"
printf '  ok a rejected file names the offending line in boot_state\n'

# Boot wait & mid-pass storage mount race regression tests.
RACE_WORK=$(mktemp -d "$WORK/race.XXXXXX")
: > "$RACE_WORK/early"
cat > "$RACE_WORK/mixed.conf" <<EOF
uid 10519 1 0
path $RACE_WORK/early
uid 10523 1 0
path $RACE_WORK/late/
EOF
pm_compile_app_profiles "$RACE_WORK/mixed.conf" "$RACE_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 1 ]
[ "$APP_PROFILE_MISSING_COUNT" -eq 1 ]
grep -Fxq "10523 $RACE_WORK/late" "$APP_PROFILE_MISSING"

# Satisfied any: group and ungrouped 0-match wildcard do not inflate APP_PROFILE_MISSING_COUNT.
cat > "$RACE_WORK/opt.conf" <<EOF
uid 10519 1 0
path $RACE_WORK/early
path any:grp:$RACE_WORK/early
path any:grp:$RACE_WORK/never
path $RACE_WORK/glob/???/absent
EOF
pm_compile_app_profiles "$RACE_WORK/opt.conf" "$RACE_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 1 ]
[ "$APP_PROFILE_MISSING_COUNT" -eq 0 ]

# Unsatisfied any: group does increment APP_PROFILE_MISSING_COUNT so boot keeps waiting.
cat > "$RACE_WORK/unsat.conf" <<EOF
uid 10519 1 0
path $RACE_WORK/early
path any:grp:$RACE_WORK/never1
path any:grp:$RACE_WORK/never2
EOF
pm_compile_app_profiles "$RACE_WORK/unsat.conf" "$RACE_WORK" 2
[ "$APP_PROFILE_COUNT" -eq 1 ]
[ "$APP_PROFILE_MISSING_COUNT" -eq 1 ]
grep -Fxq 'uid:10519 grp' "$APP_PROFILE_MISSING_GROUPS"

# Mid-pass race: 4 apps share one storage path that appears right between app 2 and app 3.
# Use a deterministic hook inside pm_resolve_profile_uid on the 3rd app so the
# exact mid-pass mount transition happens without relying on wall-clock timing.
RACE_BOOT="$WORK/race-boot"
mkdir -p "$RACE_BOOT/module" "$RACE_BOOT/bin" "$RACE_BOOT/config"
: > "$RACE_BOOT/modules"
: > "$RACE_BOOT/module/pathmask.ko"
sed -e "s|^PERSIST_DIR=.*|PERSIST_DIR=\"$RACE_BOOT/config\"|" \
	-e "s|^LEGACY_PERSIST_DIR=.*|LEGACY_PERSIST_DIR=\"$RACE_BOOT/unused\"|" \
	-e "s|/proc/modules|$RACE_BOOT/modules|g" \
	"$ROOT/ksu-module/service.sh" > "$RACE_BOOT/module/service.sh"
cp "$ROOT/ksu-module/app-profiles.sh" "$RACE_BOOT/module/app-profiles.sh"
cat >> "$RACE_BOOT/module/app-profiles.sh" <<'SH'

pm_apply_app_profiles() { cp "$APP_PROFILE_RULES" "$TEST_RACE_BOOT/committed"; }
if [ -n "${TEST_MIDPASS_CREATE:-}" ]; then
	pm_resolve_profile_uid_midpass() {
		if [ "$2" = "com.example.app3" ] && [ ! -e "$TEST_MIDPASS_CREATE" ]; then
			mkdir -p "$TEST_MIDPASS_CREATE"
		fi
		LC_ALL=C awk -v user="$1" -v package_name="$2" '
			$1 ~ /^package:[A-Za-z0-9_.]+$/ && NF == 2 && $2 ~ /^uid:[0-9]+$/ {
				uid = substr($2, 5) + 0
				name = substr($1, 9)
				seen[uid]++
				if (name == package_name) { found++; chosen = uid }
			}
			END {
				if (found != 1) exit 3
				printf "%.0f\n", chosen
			}
		' "$3"
	}
	pm_resolve_profile_uid() { pm_resolve_profile_uid_midpass "$@"; }
fi
SH
cat > "$RACE_BOOT/bin/insmod" <<'SH'
#!/bin/sh
printf '%s\n' "$@" > "$TEST_RACE_BOOT/insmod-args"
SH
cat > "$RACE_BOOT/bin/cmd" <<'SH'
#!/bin/sh
[ "$1 $2 $3" = 'package list packages' ] || exit 1
printf '%s\n' \
	'package:com.example.app1 uid:10519' \
	'package:com.example.app2 uid:10523' \
	'package:com.example.app3 uid:10665' \
	'package:com.example.app4 uid:10587'
SH
printf '%s\n' '#!/bin/sh' 'exit 0' > "$RACE_BOOT/bin/log"
chmod +x "$RACE_BOOT/bin/insmod" "$RACE_BOOT/bin/cmd" "$RACE_BOOT/bin/log"
printf '%s\n' deny > "$RACE_BOOT/config/rule_mode.conf"
printf '%s\n' 0 > "$RACE_BOOT/config/auto_scene_debugfs.conf"
printf '%s\n' 0 > "$RACE_BOOT/config/procguard.conf"
printf '%s\n' 0 > "$RACE_BOOT/config/clockguard.conf"
RACE_SHARED="$RACE_BOOT/emulated-advanced"
cat > "$RACE_BOOT/config/app_profiles.conf" <<EOF
app 0 com.example.app1 1 0
path $RACE_SHARED/
app 0 com.example.app2 1 0
path $RACE_SHARED/
app 0 com.example.app3 1 0
path $RACE_SHARED/
app 0 com.example.app4 1 0
path $RACE_SHARED/
EOF

# Case 1: mid-pass mount with wait budget (>0s) retries and commits all 4 rules.
rm -rf "$RACE_SHARED" "$RACE_BOOT/committed" "$RACE_BOOT/insmod-args"
TEST_RACE_BOOT="$RACE_BOOT" TEST_MIDPASS_CREATE="$RACE_SHARED" PATH="$RACE_BOOT/bin:$PATH" \
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=5 \
	sh "$RACE_BOOT/module/service.sh" > "$RACE_BOOT/output" 2>&1
[ "$(wc -l < "$RACE_BOOT/committed" | tr -d ' ')" -eq 4 ]
grep -Fxq "10519 0 $RACE_SHARED" "$RACE_BOOT/committed"
grep -Fxq "10523 0 $RACE_SHARED" "$RACE_BOOT/committed"
grep -Fxq "10665 0 $RACE_SHARED" "$RACE_BOOT/committed"
grep -Fxq "10587 0 $RACE_SHARED" "$RACE_BOOT/committed"
if grep -q '^profile_missing=' "$RACE_BOOT/config/boot_state"; then exit 1; fi
printf '  ok boot wait retries after mid-pass mount race and commits all 4 rules\n'

# Case 2: mid-pass mount right at WAIT_DEADLINE (WAIT_SECONDS=0) still recovers all 4 rules via final recompile.
rm -rf "$RACE_SHARED" "$RACE_BOOT/committed" "$RACE_BOOT/insmod-args"
TEST_RACE_BOOT="$RACE_BOOT" TEST_MIDPASS_CREATE="$RACE_SHARED" PATH="$RACE_BOOT/bin:$PATH" \
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=0 \
	sh "$RACE_BOOT/module/service.sh" > "$RACE_BOOT/output" 2>&1
[ "$(wc -l < "$RACE_BOOT/committed" | tr -d ' ')" -eq 4 ]
if grep -q '^profile_missing=' "$RACE_BOOT/config/boot_state"; then exit 1; fi
printf '  ok deadline-edge mid-pass mount race recovers all rules via final recompile\n'

# Case 3: mid-pass wildcard mount race (same glob misses on app1-2, hits on app3-4) recovers all 4 rules.
RACE_GLOB_DIR="$RACE_BOOT/globroot/rand99"
cat > "$RACE_BOOT/config/app_profiles.conf" <<EOF
app 0 com.example.app1 1 0
path dir:$RACE_BOOT/globroot/???/marker
app 0 com.example.app2 1 0
path dir:$RACE_BOOT/globroot/???/marker
app 0 com.example.app3 1 0
path dir:$RACE_BOOT/globroot/???/marker
app 0 com.example.app4 1 0
path dir:$RACE_BOOT/globroot/???/marker
EOF
rm -rf "$RACE_BOOT/globroot" "$RACE_BOOT/committed" "$RACE_BOOT/insmod-args"
TEST_RACE_BOOT="$RACE_BOOT" TEST_MIDPASS_CREATE="$RACE_GLOB_DIR/marker" PATH="$RACE_BOOT/bin:$PATH" \
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=0 \
	sh "$RACE_BOOT/module/service.sh" > "$RACE_BOOT/output" 2>&1
[ "$(wc -l < "$RACE_BOOT/committed" | tr -d ' ')" -eq 4 ]
grep -Fxq "10519 0 $RACE_GLOB_DIR" "$RACE_BOOT/committed"
grep -Fxq "10587 0 $RACE_GLOB_DIR" "$RACE_BOOT/committed"
printf '  ok mid-pass wildcard mount race detects hit/miss split and commits all 4 rules\n'

# Case 4: mixed early + late literal paths wait for the late path instead of breaking on the first hit.
RACE_EARLY="$RACE_BOOT/early-path"
RACE_LATE="$RACE_BOOT/late-path"
: > "$RACE_EARLY"
rm -rf "$RACE_LATE" "$RACE_BOOT/committed" "$RACE_BOOT/insmod-args"
cat > "$RACE_BOOT/config/app_profiles.conf" <<EOF
uid 10519 1 0
path $RACE_EARLY
uid 10523 1 0
path $RACE_LATE
EOF
( sleep 1; : > "$RACE_LATE" ) &
TEST_RACE_BOOT="$RACE_BOOT" PATH="$RACE_BOOT/bin:$PATH" \
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=5 \
	sh "$RACE_BOOT/module/service.sh" > "$RACE_BOOT/output" 2>&1
wait
[ "$(wc -l < "$RACE_BOOT/committed" | tr -d ' ')" -eq 2 ]
grep -Fxq "10519 0 $RACE_EARLY" "$RACE_BOOT/committed"
grep -Fxq "10523 0 $RACE_LATE" "$RACE_BOOT/committed"
if grep -q '^profile_missing=' "$RACE_BOOT/config/boot_state"; then exit 1; fi
printf '  ok mixed early and late literal paths wait until all literal paths are ready\n'

# Case 5: partial timeout loads available rules and records profile_missing in boot_state.
rm -rf "$RACE_LATE" "$RACE_BOOT/committed" "$RACE_BOOT/insmod-args"
TEST_RACE_BOOT="$RACE_BOOT" PATH="$RACE_BOOT/bin:$PATH" \
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=1 \
	sh "$RACE_BOOT/module/service.sh" > "$RACE_BOOT/output" 2>&1
[ "$(wc -l < "$RACE_BOOT/committed" | tr -d ' ')" -eq 1 ]
grep -Fxq "10519 0 $RACE_EARLY" "$RACE_BOOT/committed"
grep -Fxq 'state=loaded' "$RACE_BOOT/config/boot_state"
grep -Fxq "profile_missing=10523 $RACE_LATE" "$RACE_BOOT/config/boot_state"
if ls -d "$RACE_BOOT/config"/.profile-build.* > /dev/null 2>&1; then
	printf 'leaked .profile-build.* after partial timeout\n' >&2
	exit 1
fi
printf '  ok partial timeout loads ready rules, records profile_missing, and cleans staging\n'

# Case 6: full timeout when all configured per-app paths are missing reports skipped-targets-missing.
cat > "$RACE_BOOT/config/app_profiles.conf" <<EOF
uid 10523 1 0
path $RACE_LATE
EOF
rm -rf "$RACE_LATE" "$RACE_BOOT/committed" "$RACE_BOOT/insmod-args"
TEST_RACE_BOOT="$RACE_BOOT" PATH="$RACE_BOOT/bin:$PATH" \
	PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=1 \
	sh "$RACE_BOOT/module/service.sh" > "$RACE_BOOT/output" 2>&1
[ ! -e "$RACE_BOOT/insmod-args" ]
grep -Fxq 'state=skipped-targets-missing' "$RACE_BOOT/config/boot_state"
printf '  ok full timeout with missing per-app paths records skipped-targets-missing\n'
