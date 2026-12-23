# SPDX-License-Identifier: GPL-2.0
# Sourced by service.sh. No configuration is interpreted as shell code.

APP_PROFILE_MAX_BYTES=131072
APP_PROFILE_MAX_PATHS=256
APP_PROFILE_PARAM=/sys/module/pathmask/parameters/app_profiles

pm_legacy_scope_resolved() {
	case "$1" in
		allow|deny) [ -n "$2" ] ;;
		*) return 0 ;;
	esac
}

# The package commands must not inherit a /data/adb file descriptor:
# with stdin or stdout pointing at one, they fail with
# "Failure calling service package: Failed transaction" on at least one
# Android 17 build. stdin is therefore /dev/null and stdout is captured by
# the caller through a pipe.
pm_inventory_for_user() {
	cmd package list packages --user "$1" -U 2>/dev/null < /dev/null ||
		pm list packages --user "$1" -U 2>/dev/null < /dev/null
}

# Refuse non-unique package ownership, unknown users and non-ordinary app IDs.
# Prints the UID on success. Failures use distinct exit statuses so callers
# can explain them (awk itself uses 2 for its own errors):
#   3  the package is not listed for this user
#   4  the UID is shared (sharedUserId); prints "<uid> <other package>..."
#   5  the UID is not an ordinary app UID of this user; prints "<uid>"
#   6  the package is listed more than once
pm_resolve_profile_uid() {
	LC_ALL=C awk -v user="$1" -v package_name="$2" '
		$1 ~ /^package:[A-Za-z0-9_.]+$/ && NF == 2 && $2 ~ /^uid:[0-9]+$/ {
			uid = substr($2, 5) + 0
			name = substr($1, 9)
			seen[uid]++
			owners[uid] = owners[uid] " " name
			if (name == package_name) { found++; chosen = uid }
		}
		END {
			if (found == 0) exit 3
			if (found != 1) exit 6
			if (chosen > 2147483647 || int(chosen / 100000) != user ||
			    chosen % 100000 < 10000 || chosen % 100000 > 19999) {
				printf "%.0f\n", chosen
				exit 5
			}
			if (seen[chosen] != 1) {
				printf "%.0f", chosen
				n = split(owners[chosen], list, " ")
				for (i = 1; i <= n; i++) if (list[i] != package_name) printf " %s", list[i]
				printf "\n"
				exit 4
			}
			printf "%.0f\n", chosen
		}
	' "$3"
}

# Turn a pm_resolve_profile_uid failure into APP_PROFILE_ERROR.
#   $1 exit status  $2 its output  $3 user  $4 package
# The English wording is parsed by the WebUI (localizeAppProfileError).
pm_explain_resolve_failure() {
	case "$1" in
		3) APP_PROFILE_ERROR="package $4 is not installed for user $3" ;;
		4)
			PM_EXPLAIN_UID=${2%% *}
			PM_EXPLAIN_OTHERS=$(printf '%s\n' "${2#* }" | sed 's/ /, /g')
			APP_PROFILE_ERROR="$4 shares UID $PM_EXPLAIN_UID with $PM_EXPLAIN_OTHERS; use a UID rule (uid $PM_EXPLAIN_UID) instead"
			;;
		5) APP_PROFILE_ERROR="UID $2 of $4 is not an ordinary app UID for user $3" ;;
		*) APP_PROFILE_ERROR="cannot verify UID ownership for $3:$4" ;;
	esac
}

# Validate the syntax and limits of a private copy of the configuration and
# print one "user package filter path" (or "uid <uid> filter path") request
# per path of an enabled profile. Supports literal paths as well as the same
# `any:<group>:`, `dir:`, and `???`/glob syntax used by shared-path modes.
#
# $2 (optional) receives one diagnostic per line:
#   warning line <N>: <reason>: <line>   a recoverable line that was ignored
#   error line <N>: <reason>: <line>     the line that rejected the file
#   error <reason>                       a whole-file failure
# Only two well-formed but meaningless lines are recoverable: a `path` line
# before any `app`/`uid` line (it belongs to no rule) and a repeated path of
# the same rule. Anything malformed or unsafe still rejects the whole file.
# The English reasons are parsed by the WebUI (localizeAppProfileError).
pm_parse_app_profiles() {
	PM_PARSE_DIAG="${2:-}"
	[ -z "$PM_PARSE_DIAG" ] || : > "$PM_PARSE_DIAG" || return 1
	PM_PARSE_SIZE=$(wc -c < "$1") || return 1
	if [ "$PM_PARSE_SIZE" -gt "$APP_PROFILE_MAX_BYTES" ]; then
		[ -z "$PM_PARSE_DIAG" ] || printf 'error configuration exceeds %s bytes\n' "$APP_PROFILE_MAX_BYTES" > "$PM_PARSE_DIAG"
		return 1
	fi
	# Some awk implementations do not preserve embedded NUL bytes in records.
	if [ "$(LC_ALL=C tr -d '\000' < "$1" | wc -c)" -ne "$PM_PARSE_SIZE" ]; then
		[ -z "$PM_PARSE_DIAG" ] || printf 'error configuration contains NUL bytes\n' > "$PM_PARSE_DIAG"
		return 1
	fi
	LC_ALL=C awk -v max_paths="$APP_PROFILE_MAX_PATHS" -v diag="$PM_PARSE_DIAG" '
		# Printable, bounded copy of the offending line for the report.
		function shown(text) {
			gsub(/[[:cntrl:]]/, "?", text)
			if (length(text) > 96) text = substr(text, 1, 96) "..."
			return text
		}
		function fail(reason) {
			if (diag != "") print "error line " NR ": " reason ": " shown($0) > diag
			exit 1
		}
		function warn(reason) {
			if (diag != "") print "warning line " NR ": " reason ": " shown($0) > diag
		}
		{ sub(/\r$/, "") }
		/^ *$/ || /^#/ { next }
		/^app / {
			if ($0 ~ /[[:cntrl:]]/ || NF != 5 || $2 !~ /^(0|[1-9][0-9]*)$/ ||
			    $2 > 21474 || length($3) > 255 ||
			    $3 !~ /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/ ||
			    $4 !~ /^[01]$/ || $5 !~ /^[01]$/) fail("invalid app line")
			if (++profile_count > 1024) fail("more than 1024 app/uid entries")
			kind = "app"; user = $2; name = $3; enabled = $4; filter = $5
			key = user ":" name
			if (profiles[key]++) fail("duplicate app entry")
			next
		}
		/^uid / {
			if ($0 ~ /[[:cntrl:]]/ || NF != 4 || $2 !~ /^[1-9][0-9]*$/ ||
			    $3 !~ /^[01]$/ || $4 !~ /^[01]$/) fail("invalid uid line")
			uid_num = $2 + 0
			app_id = uid_num % 100000
			if (uid_num > 2147483647 || app_id < 10000 || app_id > 19999) fail("invalid uid line")
			if (++profile_count > 1024) fail("more than 1024 app/uid entries")
			kind = "uid"; user = "uid"; name = $2; enabled = $3; filter = $4
			key = "uid:" name
			if (profiles[key]++) fail("duplicate uid entry")
			next
		}
		/^path / {
			path = substr($0, 6)
			if (path ~ /[,;[:cntrl:]]/ || path ~ / $/ || length(path) > 255) fail("invalid path")
			inner = path
			if (inner ~ /^any:[A-Za-z0-9_-]+:/) sub(/^any:[A-Za-z0-9_-]+:/, "", inner)
			parent = 0
			if (inner ~ /^dir:/) { parent = 1; inner = substr(inner, 5) }
			if (inner !~ /^\// || inner ~ /^\/+$/) fail("invalid path")
			if (parent) {
				tmp = inner
				sub(/\/+$/, "", tmp)
				if (tmp !~ /^\/[^\/]+\/.+/) fail("invalid path")
			}
			if (!key) { warn("path without a preceding app/uid line"); next }
			if (unique[key SUBSEP path]++) { warn("duplicate path"); next }
			if (++paths[key] > max_paths) fail("more than " max_paths " paths in one entry")
			if (enabled == "1") {
				if (++active_count > max_paths) fail("more than " max_paths " enabled paths")
				print user " " name " " filter " " path
			}
			next
		}
		{ fail("unrecognized line") }
	' "$1"
}

# First "error ..." diagnostic of pm_parse_app_profiles, without the tag.
pm_parse_error_detail() {
	[ -f "$1" ] || return 0
	sed -n 's/^error //p' "$1" | head -n 1
}

pm_emit_profile_rule() {
	PM_EMIT_UID="$1"
	PM_EMIT_FILTER="$2"
	PM_EMIT_PATH="$3"
	while :; do
		case "$PM_EMIT_PATH" in
			''|'/') break ;;
			*/) PM_EMIT_PATH="${PM_EMIT_PATH%/}" ;;
			*) break ;;
		esac
	done
	case "$PM_EMIT_PATH" in
		''|'/'|*[',;']*) return 0 ;;
		/*) ;;
		*) return 0 ;;
	esac
	[ "${#PM_EMIT_PATH}" -le 255 ] || return 0
	printf '%s %s %s\n' "$PM_EMIT_UID" "$PM_EMIT_FILTER" "$PM_EMIT_PATH" >> "$APP_PROFILE_RAW_RULES"
}

pm_stage_profile_path() {
	PM_STAGE_UID="$1"
	PM_STAGE_FILTER="$2"
	PM_STAGE_RAW="$3"
	PM_STAGE_CHECK="${4:-0}"
	PM_STAGE_KEY="$5"
	PM_STAGE_WORK="$6"
	PM_STAGE_INNER="$PM_STAGE_RAW"
	PM_STAGE_GROUP=""
	PM_STAGE_USE_PARENT=0

	case "$PM_STAGE_INNER" in
		any:*:*)
			PM_STAGE_GROUP="${PM_STAGE_INNER#any:}"
			PM_STAGE_GROUP="${PM_STAGE_GROUP%%:*}"
			PM_STAGE_INNER="${PM_STAGE_INNER#any:}"
			PM_STAGE_INNER="${PM_STAGE_INNER#*:}"
			printf '%s %s\n' "$PM_STAGE_KEY" "$PM_STAGE_GROUP" >> "$PM_STAGE_WORK/groups-seen" || return 1
			;;
	esac
	case "$PM_STAGE_INNER" in
		dir:*)
			PM_STAGE_USE_PARENT=1
			PM_STAGE_INNER="${PM_STAGE_INNER#dir:}"
			;;
	esac

	PM_STAGE_PAT="$PM_STAGE_INNER"
	while :; do
		case "$PM_STAGE_PAT" in
			*'???'*) PM_STAGE_PAT="${PM_STAGE_PAT%%'???'*}*${PM_STAGE_PAT#*'???'}" ;;
			*) break ;;
		esac
	done

	case "$PM_STAGE_PAT" in
		*'*'*|*'?'*|*'['*)
			# Wildcard rule: expand only when path checks/runtime compile are active
			# (check_mode 1 or 2). Check mode 0 (--no-path-check) skips filesystem I/O.
			[ "$PM_STAGE_CHECK" != 0 ] || return 0
			PM_STAGE_HIT=0
			PM_STAGE_NOGLOB=0
			case "$-" in *f*) PM_STAGE_NOGLOB=1 ;; esac
			PM_STAGE_OLD_IFS="$IFS"
			IFS='
'
			set +f
			for PM_STAGE_MATCH in $PM_STAGE_PAT; do
				IFS="$PM_STAGE_OLD_IFS"
				[ -e "$PM_STAGE_MATCH" ] || continue
				PM_STAGE_TARGET="$PM_STAGE_MATCH"
				if [ "$PM_STAGE_USE_PARENT" = 1 ]; then
					while :; do
						case "$PM_STAGE_TARGET" in
							''|'/') break ;;
							*/) PM_STAGE_TARGET="${PM_STAGE_TARGET%/}" ;;
							*) break ;;
						esac
					done
					PM_STAGE_TARGET="${PM_STAGE_TARGET%/*}"
				fi
				if pm_emit_profile_rule "$PM_STAGE_UID" "$PM_STAGE_FILTER" "$PM_STAGE_TARGET"; then
					PM_STAGE_HIT=1
				else
					[ "$PM_STAGE_NOGLOB" = 1 ] && set -f || set +f
					return 1
				fi
			done
			[ "$PM_STAGE_NOGLOB" = 1 ] && set -f || set +f
			IFS="$PM_STAGE_OLD_IFS"
			if [ "$PM_STAGE_HIT" = 1 ]; then
				if [ -n "$PM_STAGE_GROUP" ]; then
					printf '%s %s\n' "$PM_STAGE_KEY" "$PM_STAGE_GROUP" >> "$PM_STAGE_WORK/groups-ok" || return 1
				fi
				if [ "$PM_STAGE_CHECK" = 2 ]; then
					printf '%s\n' "$PM_STAGE_PAT" >> "$PM_STAGE_WORK/glob-hit" || return 1
				fi
			elif [ "$PM_STAGE_CHECK" = 2 ]; then
				printf '%s\n' "$PM_STAGE_PAT" >> "$PM_STAGE_WORK/glob-miss" || return 1
			fi
			return 0
			;;
	esac

	PM_STAGE_TARGET="$PM_STAGE_INNER"
	if [ "$PM_STAGE_USE_PARENT" = 1 ]; then
		while :; do
			case "$PM_STAGE_TARGET" in
				''|'/') break ;;
				*/) PM_STAGE_TARGET="${PM_STAGE_TARGET%/}" ;;
				*) break ;;
			esac
		done
		PM_STAGE_TARGET="${PM_STAGE_TARGET%/*}"
		if [ -z "$PM_STAGE_TARGET" ] || [ "$PM_STAGE_TARGET" = "/" ]; then
			APP_PROFILE_ERROR="invalid parent directory for $PM_STAGE_KEY"
			return 1
		fi
	fi
	if [ "$PM_STAGE_CHECK" != 0 ] && [ ! -e "$PM_STAGE_INNER" ]; then
		if [ "$PM_STAGE_CHECK" = 1 ] && [ -z "$PM_STAGE_GROUP" ]; then
			APP_PROFILE_ERROR="configured path is not available for $PM_STAGE_KEY: $PM_STAGE_INNER"
			return 1
		fi
		if [ "$PM_STAGE_CHECK" = 2 ] && [ -z "$PM_STAGE_GROUP" ]; then
			PM_STAGE_MISS_PATH="$PM_STAGE_INNER"
			while :; do
				case "$PM_STAGE_MISS_PATH" in
					''|'/') break ;;
					*/) PM_STAGE_MISS_PATH="${PM_STAGE_MISS_PATH%/}" ;;
					*) break ;;
				esac
			done
			printf '%s %s\n' "$PM_STAGE_UID" "$PM_STAGE_MISS_PATH" >> "$APP_PROFILE_MISSING" || return 1
		fi
		return 0
	fi
	if [ -n "$PM_STAGE_GROUP" ]; then
		printf '%s %s\n' "$PM_STAGE_KEY" "$PM_STAGE_GROUP" >> "$PM_STAGE_WORK/groups-ok" || return 1
	fi
	pm_emit_profile_rule "$PM_STAGE_UID" "$PM_STAGE_FILTER" "$PM_STAGE_TARGET"
}

# Compile a complete configuration into a private transaction file. A malformed
# record or unresolved active profile rejects the whole file, not just its row.
pm_compile_app_profiles() {
	APP_PROFILE_COUNT=0
	APP_PROFILE_MISSING_COUNT=0
	APP_PROFILE_ERROR=""
	APP_PROFILE_RULES="$2/rules"
	APP_PROFILE_RAW_RULES="$2/raw-rules"
	APP_PROFILE_WARNINGS="$2/warnings"
	APP_PROFILE_MISSING="$2/missing"
	APP_PROFILE_MISSING_GROUPS="$2/missing-groups"
	APP_PROFILE_CONFIG_SOURCE="$1"
	APP_PROFILE_WORK="$2"
	APP_PROFILE_CHECK_MODE="${3:-0}"
	APP_PROFILE_ERROR="cannot prepare rule transaction"
	{ : > "$APP_PROFILE_RULES" && : > "$APP_PROFILE_RAW_RULES" && : > "$APP_PROFILE_WARNINGS" &&
		: > "$APP_PROFILE_MISSING" && : > "$APP_PROFILE_MISSING_GROUPS" &&
		: > "$APP_PROFILE_WORK/glob-hit" && : > "$APP_PROFILE_WORK/glob-miss" &&
		: > "$APP_PROFILE_WORK/groups-seen" && : > "$APP_PROFILE_WORK/groups-ok"; } || return 1
	if [ ! -e "$APP_PROFILE_CONFIG_SOURCE" ] && [ ! -L "$APP_PROFILE_CONFIG_SOURCE" ]; then
		APP_PROFILE_ERROR=""
		return 0
	fi
	APP_PROFILE_ERROR="unreadable app profile configuration"
	[ -f "$APP_PROFILE_CONFIG_SOURCE" ] && [ ! -L "$APP_PROFILE_CONFIG_SOURCE" ] || return 1
	if ! cat "$APP_PROFILE_CONFIG_SOURCE" > "$APP_PROFILE_WORK/input"; then
		return 1
	fi
	APP_PROFILE_ERROR="invalid app profile configuration"
	if ! pm_parse_app_profiles "$APP_PROFILE_WORK/input" "$APP_PROFILE_WORK/parse-diag" > "$APP_PROFILE_WORK/requests"; then
		APP_PROFILE_PARSE_DETAIL=$(pm_parse_error_detail "$APP_PROFILE_WORK/parse-diag")
		[ -z "$APP_PROFILE_PARSE_DETAIL" ] ||
			APP_PROFILE_ERROR="invalid app profile configuration: $APP_PROFILE_PARSE_DETAIL"
		return 1
	fi
	# Ignored lines are reported, one "line <N>: <reason>: <line>" per row.
	sed -n 's/^warning //p' "$APP_PROFILE_WORK/parse-diag" > "$APP_PROFILE_WARNINGS" || return 1

	APP_PROFILE_LAST=""
	while IFS=' ' read -r APP_PROFILE_USER APP_PROFILE_PKG APP_PROFILE_FILTER APP_PROFILE_PATH; do
		APP_PROFILE_KEY="$APP_PROFILE_USER:$APP_PROFILE_PKG"
		if [ "$APP_PROFILE_USER" = "uid" ]; then
			APP_PROFILE_UID="$APP_PROFILE_PKG"
			APP_PROFILE_LAST="$APP_PROFILE_KEY"
		elif [ "$APP_PROFILE_KEY" != "$APP_PROFILE_LAST" ]; then
			APP_PROFILE_INVENTORY="$APP_PROFILE_WORK/user-$APP_PROFILE_USER"
			APP_PROFILE_ERROR="cannot query package manager for user $APP_PROFILE_USER"
			if [ ! -f "$APP_PROFILE_INVENTORY" ]; then
				# Capture through a pipe and let this shell write the file.
				# Redirecting the package command's stdout straight into a
				# file under /data/adb makes it fail with
				# "Failure calling service package: Failed transaction".
				APP_PROFILE_INVENTORY_TEXT=$(pm_inventory_for_user "$APP_PROFILE_USER") || return 1
				# Every Android user has packages: an empty listing is a
				# package manager failure, not "nothing installed".
				case "$APP_PROFILE_INVENTORY_TEXT" in
					*package:*) ;;
					*) return 1 ;;
				esac
				printf '%s\n' "$APP_PROFILE_INVENTORY_TEXT" > "$APP_PROFILE_INVENTORY" || return 1
				unset APP_PROFILE_INVENTORY_TEXT
			fi
			APP_PROFILE_RESOLVE_STATUS=0
			APP_PROFILE_UID=$(pm_resolve_profile_uid "$APP_PROFILE_USER" "$APP_PROFILE_PKG" "$APP_PROFILE_INVENTORY") ||
				APP_PROFILE_RESOLVE_STATUS=$?
			if [ "$APP_PROFILE_RESOLVE_STATUS" != 0 ]; then
				pm_explain_resolve_failure "$APP_PROFILE_RESOLVE_STATUS" "$APP_PROFILE_UID" \
					"$APP_PROFILE_USER" "$APP_PROFILE_PKG"
				return 1
			fi
			APP_PROFILE_LAST="$APP_PROFILE_KEY"
		fi
		APP_PROFILE_ERROR="cannot stage path for $APP_PROFILE_KEY"
		pm_stage_profile_path "$APP_PROFILE_UID" "$APP_PROFILE_FILTER" "$APP_PROFILE_PATH" "$APP_PROFILE_CHECK_MODE" "$APP_PROFILE_KEY" "$APP_PROFILE_WORK" || return 1
	done < "$APP_PROFILE_WORK/requests"

	if [ "$APP_PROFILE_CHECK_MODE" = 1 ] && [ -s "$APP_PROFILE_WORK/groups-seen" ]; then
		APP_PROFILE_MISSING_GROUP=$(LC_ALL=C awk -v ok_file="$APP_PROFILE_WORK/groups-ok" '
			BEGIN { while ((getline line < ok_file) > 0) ok[line] = 1 }
			!($0 in ok) { print $1; exit }
		' "$APP_PROFILE_WORK/groups-seen")
		if [ -n "$APP_PROFILE_MISSING_GROUP" ]; then
			APP_PROFILE_ERROR="configured path is not available for $APP_PROFILE_MISSING_GROUP"
			return 1
		fi
	elif [ "$APP_PROFILE_CHECK_MODE" = 2 ]; then
		if [ -s "$APP_PROFILE_MISSING" ]; then
			LC_ALL=C awk '!seen[$0]++' "$APP_PROFILE_MISSING" > "$APP_PROFILE_MISSING.dedup" &&
				mv -f "$APP_PROFILE_MISSING.dedup" "$APP_PROFILE_MISSING" || return 1
		fi
		if [ -s "$APP_PROFILE_WORK/groups-seen" ]; then
			LC_ALL=C awk -v ok_file="$APP_PROFILE_WORK/groups-ok" '
				BEGIN { while ((getline line < ok_file) > 0) ok[line] = 1 }
				!($0 in ok) && !seen[$0]++ { print }
			' "$APP_PROFILE_WORK/groups-seen" > "$APP_PROFILE_MISSING_GROUPS" || return 1
		fi
		APP_PROFILE_MISSING_LITERALS=$(wc -l < "$APP_PROFILE_MISSING" | tr -d ' ') || return 1
		APP_PROFILE_MISSING_GROUP_COUNT=$(wc -l < "$APP_PROFILE_MISSING_GROUPS" | tr -d ' ') || return 1
		APP_PROFILE_RACED_GLOBS=0
		if [ -s "$APP_PROFILE_WORK/glob-hit" ] && [ -s "$APP_PROFILE_WORK/glob-miss" ]; then
			APP_PROFILE_RACED_GLOBS=$(LC_ALL=C awk -v hit_file="$APP_PROFILE_WORK/glob-hit" '
				BEGIN { while ((getline line < hit_file) > 0) hit[line] = 1 }
				($0 in hit) && !seen[$0]++ { n++ }
				END { print n + 0 }
			' "$APP_PROFILE_WORK/glob-miss") || return 1
		fi
		APP_PROFILE_MISSING_COUNT=$((APP_PROFILE_MISSING_LITERALS + APP_PROFILE_MISSING_GROUP_COUNT + APP_PROFILE_RACED_GLOBS))
	fi

	# Deduplicate (uid, path) pairs across overlapping app, manual uid, and
	# expanded wildcard rules so the kernel never rejects a commit with -EEXIST.
	APP_PROFILE_ERROR="cannot finalize rule transaction"
	LC_ALL=C awk '
		{
			u = $1; f = $2
			p = substr($0, length(u) + length(f) + 3)
			k = u SUBSEP p
			if (!(k in seen)) {
				seen[k] = 1
				order[++n] = k
				uid[k] = u
				path[k] = p
				flt[k] = f
			} else if (f == "1") {
				flt[k] = "1"
			}
		}
		END {
			for (i = 1; i <= n; i++) {
				k = order[i]
				print uid[k] " " flt[k] " " path[k]
			}
		}
	' "$APP_PROFILE_RAW_RULES" > "$APP_PROFILE_RULES" || return 1
	APP_PROFILE_COUNT=$(wc -l < "$APP_PROFILE_RULES" | tr -d ' ') || return 1
	if [ "$APP_PROFILE_COUNT" -gt "$APP_PROFILE_MAX_PATHS" ]; then
		APP_PROFILE_ERROR="expanded app rules exceed $APP_PROFILE_MAX_PATHS kernel path limit"
		return 1
	fi
	APP_PROFILE_ERROR=""
}

pm_write_app_profile() {
	printf '%s' "$1" > "$APP_PROFILE_PARAM"
}

# Commit $APP_PROFILE_RULES as one kernel transaction.
#
# The kernel reports a path it cannot resolve (-ENOENT / -ENOTDIR, e.g.
# KernelSU's /system/bin/su, which only exists for root through syscall
# hooks) for that `add` without poisoning the generation. Such a path is
# invisible to the app anyway, so it is skipped and listed in
# APP_PROFILE_SKIPPED ("<uid> <path>" per line) instead of discarding every
# other rule. Any other rejected `add` still poisons the generation, so the
# commit fails and nothing changes; a kernel without this contract does the
# same. A successful commit must then report exactly the rules it accepted.
pm_apply_app_profiles() {
	APP_PROFILE_GENERATION="$1"
	APP_PROFILE_SKIPPED=""
	APP_PROFILE_SKIPPED_COUNT=0
	APP_PROFILE_ERROR="kernel app profile interface unavailable"
	[ -r "$APP_PROFILE_PARAM" ] && [ -w "$APP_PROFILE_PARAM" ] || return 1
	APP_PROFILE_ERROR="kernel rejected app profile transaction"
	pm_write_app_profile "begin $APP_PROFILE_GENERATION" || return 1
	APP_PROFILE_NEXT=0
	APP_PROFILE_FIRST_REJECT=""
	while IFS= read -r APP_PROFILE_RULE; do
		APP_PROFILE_NEXT=$((APP_PROFILE_NEXT + 1))
		# The shell's own "write error" line would only repeat the report below.
		if ! pm_write_app_profile "add $APP_PROFILE_GENERATION $APP_PROFILE_RULE" 2>/dev/null; then
			APP_PROFILE_RULE_UID="${APP_PROFILE_RULE%% *}"
			APP_PROFILE_RULE_PATH="${APP_PROFILE_RULE#* }"
			APP_PROFILE_RULE_PATH="${APP_PROFILE_RULE_PATH#* }"
			[ -n "$APP_PROFILE_FIRST_REJECT" ] ||
				APP_PROFILE_FIRST_REJECT="kernel did not accept path $APP_PROFILE_NEXT for uid $APP_PROFILE_RULE_UID ($APP_PROFILE_RULE_PATH)"
			APP_PROFILE_SKIPPED="$APP_PROFILE_SKIPPED$APP_PROFILE_RULE_UID $APP_PROFILE_RULE_PATH
"
			APP_PROFILE_SKIPPED_COUNT=$((APP_PROFILE_SKIPPED_COUNT + 1))
		fi
	done < "$APP_PROFILE_RULES"
	APP_PROFILE_ERROR="${APP_PROFILE_FIRST_REJECT:-kernel did not commit app profile transaction}"
	if ! pm_write_app_profile "commit $APP_PROFILE_GENERATION"; then
		pm_write_app_profile "abort $APP_PROFILE_GENERATION" || true
		APP_PROFILE_SKIPPED=""
		APP_PROFILE_SKIPPED_COUNT=0
		return 1
	fi
	APP_PROFILE_ACCEPTED=$((APP_PROFILE_COUNT - APP_PROFILE_SKIPPED_COUNT))
	APP_PROFILE_ERROR="kernel did not acknowledge the requested app rules"
	APP_PROFILE_CONFIRMED=$(cat "$APP_PROFILE_PARAM") || return 1
	[ "$APP_PROFILE_CONFIRMED" = "$APP_PROFILE_GENERATION $APP_PROFILE_ACCEPTED" ] || return 1
	APP_PROFILE_COUNT=$APP_PROFILE_ACCEPTED
	APP_PROFILE_ERROR=""
}

# One-time v2.8.x legacy blacklist upgrade migration. Writes candidates into a
# private workspace; report lines are machine readable.
pm_migration_report() {
	printf 'PATHMASK_MIGRATION %s\n' "$*"
}

pm_valid_package_name() {
	[ "${#1}" -le 255 ] || return 1
	printf '%s\n' "$1" | LC_ALL=C grep -Eqx '[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*'
}

# Cache one user's package inventory in the workspace. An empty listing is
# treated as unreadable: every Android user has at least one package.
pm_migration_inventory() {
	PM_MIG_INVENTORY="$2/user-$1"
	[ -f "$PM_MIG_INVENTORY" ] && return 0
	PM_MIG_INVENTORY_TEXT=$(pm_inventory_for_user "$1") || return 1
	case "$PM_MIG_INVENTORY_TEXT" in
		*package:*) ;;
		*) return 1 ;;
	esac
	printf '%s\n' "$PM_MIG_INVENTORY_TEXT" > "$PM_MIG_INVENTORY"
}

# Legacy blacklist -> per-app profiles. Every resolvable app of the legacy
# blacklist gets an enabled profile holding every literal shared path. An
# existing profile keeps its flags and paths and only gains missing paths.
#   $1 app_profiles.conf  $2 target_path.conf  $3 deny_packages.conf
#   $4 deny_uids.conf     $5 hide_dirents.conf $6 private workspace
#   $7 optional list of shared paths that were carried over from profiles;
#      they are skipped so one app's path never spreads to every app.
# Writes $6/candidate and $6/paths (the shared paths offered) and prints the
# report.
pm_migrate_legacy_deny() {
	PM_MIG_WORK="$6"
	APP_PROFILE_ERROR="cannot prepare the migration workspace"
	{ : > "$PM_MIG_WORK/candidate" && : > "$PM_MIG_WORK/apps" &&
		: > "$PM_MIG_WORK/paths" && : > "$PM_MIG_WORK/existing"; } || return 1
	if [ -e "$1" ] || [ -L "$1" ]; then
		APP_PROFILE_ERROR="unreadable app profile configuration"
		{ [ -f "$1" ] && [ ! -L "$1" ] && cat "$1" > "$PM_MIG_WORK/existing"; } || return 1
		APP_PROFILE_ERROR="invalid app profile configuration"
		if ! pm_parse_app_profiles "$PM_MIG_WORK/existing" "$PM_MIG_WORK/parse-diag" > /dev/null; then
			PM_MIG_PARSE_DETAIL=$(pm_parse_error_detail "$PM_MIG_WORK/parse-diag")
			[ -z "$PM_MIG_PARSE_DETAIL" ] ||
				APP_PROFILE_ERROR="invalid app profile configuration: $PM_MIG_PARSE_DETAIL"
			return 1
		fi
	fi

	# Same reading as the legacy loader's hide_dirents.conf.
	PM_MIG_FILTER=1
	if [ -f "$5" ]; then
		case "$(head -n 1 "$5" | tr -d '\r')" in
			0|false|False|no|No) PM_MIG_FILTER=0 ;;
		esac
	fi

	APP_PROFILE_ERROR="cannot read the installed package list"
	if [ -f "$3" ]; then
		while IFS= read -r PM_MIG_LINE || [ -n "$PM_MIG_LINE" ]; do
			PM_MIG_LINE=$(printf '%s' "$PM_MIG_LINE" | tr -d '\r ')
			case "$PM_MIG_LINE" in ''|\#*) continue ;; esac
			pm_migration_inventory 0 "$PM_MIG_WORK" || return 1
			PM_MIG_RESOLVE_STATUS=1
			PM_MIG_RESOLVED=""
			if pm_valid_package_name "$PM_MIG_LINE"; then
				PM_MIG_RESOLVE_STATUS=0
				PM_MIG_RESOLVED=$(pm_resolve_profile_uid 0 "$PM_MIG_LINE" "$PM_MIG_INVENTORY") ||
					PM_MIG_RESOLVE_STATUS=$?
			fi
			case "$PM_MIG_RESOLVE_STATUS" in
				0) printf '0 %s\n' "$PM_MIG_LINE" >> "$PM_MIG_WORK/apps" ;;
				4)
					# A sharedUserId package cannot own an app profile; the
					# shared ordinary app UID becomes one UID rule instead
					# (deduplicated with apps.sorted below).
					PM_MIG_SHARED_UID=${PM_MIG_RESOLVED%% *}
					printf 'uid %s\n' "$PM_MIG_SHARED_UID" >> "$PM_MIG_WORK/apps"
					pm_migration_report shared-uid "$PM_MIG_LINE" "$PM_MIG_SHARED_UID"
					;;
				*) pm_migration_report skip-package "$PM_MIG_LINE" ;;
			esac
		done < "$3"
	fi

	# deny_uids.conf holds raw UIDs. Only a UID owned by exactly one ordinary
	# app of an existing user maps onto a profile.
	if [ -f "$4" ]; then
		while IFS= read -r PM_MIG_LINE || [ -n "$PM_MIG_LINE" ]; do
			PM_MIG_LINE=$(printf '%s' "$PM_MIG_LINE" | tr -d '\r')
			case "$PM_MIG_LINE" in ''|\#*) continue ;; esac
			printf '%s\n' "$PM_MIG_LINE" | tr ',' '\n' | tr -d ' \t'
		done < "$4" > "$PM_MIG_WORK/uids" || return 1
		PM_MIG_SEEN=" "
		while IFS= read -r PM_MIG_UID; do
			case "$PM_MIG_UID" in ''|*[!0-9]*) continue ;; esac
			case "$PM_MIG_SEEN" in *" $PM_MIG_UID "*) continue ;; esac
			PM_MIG_SEEN="$PM_MIG_SEEN$PM_MIG_UID "
			PM_MIG_PKG=""
			PM_MIG_USER=0
			# A leading zero is not a canonical UID (and would read as octal).
			case "$PM_MIG_UID" in
				0?*) ;;
				*)
					if [ "${#PM_MIG_UID}" -le 10 ]; then
						PM_MIG_USER=$((PM_MIG_UID / 100000))
						if pm_migration_inventory "$PM_MIG_USER" "$PM_MIG_WORK"; then
							PM_MIG_PKG=$(LC_ALL=C awk -v uid="uid:$PM_MIG_UID" '
								$1 ~ /^package:[A-Za-z0-9_.]+$/ && NF == 2 && $2 == uid { n++; name = substr($1, 9) }
								END { if (n == 1) print name }
							' "$PM_MIG_INVENTORY")
						elif [ "$PM_MIG_USER" = 0 ]; then
							return 1
						fi
					fi
					;;
			esac
			if [ -n "$PM_MIG_PKG" ] && pm_valid_package_name "$PM_MIG_PKG" &&
			   pm_resolve_profile_uid "$PM_MIG_USER" "$PM_MIG_PKG" "$PM_MIG_INVENTORY" > /dev/null; then
				printf '%s %s\n' "$PM_MIG_USER" "$PM_MIG_PKG" >> "$PM_MIG_WORK/apps"
				pm_migration_report uid-app "$PM_MIG_UID" "$PM_MIG_PKG"
			else
				case "$PM_MIG_UID" in
					0?*|'') pm_migration_report skip-uid "$PM_MIG_UID" ;;
					*)
						if [ "${#PM_MIG_UID}" -le 10 ] && [ "$PM_MIG_UID" -le 2147483647 ] &&
						   [ "$((PM_MIG_UID % 100000))" -ge 10000 ] && [ "$((PM_MIG_UID % 100000))" -le 19999 ]; then
							printf 'uid %s\n' "$PM_MIG_UID" >> "$PM_MIG_WORK/apps"
							pm_migration_report uid-rule "$PM_MIG_UID"
						else
							pm_migration_report skip-uid "$PM_MIG_UID"
						fi
						;;
				esac
			fi
		done < "$PM_MIG_WORK/uids"
	fi
	APP_PROFILE_ERROR="cannot prepare the migration workspace"
	# Preserve configured package/UID order so capping at APP_PROFILE_MAX_PATHS
	# keeps earlier entries enabled and preserves overflow apps as disabled.
	LC_ALL=C awk '!seen[$0]++' "$PM_MIG_WORK/apps" > "$PM_MIG_WORK/apps.sorted" || return 1

	# Carry over both literal shared paths and wildcard/prefix rules (??? / dir: / any:)
	# since per-app rules now expand wildcards and prefixes at compile time.
	if [ -s "$PM_MIG_WORK/apps.sorted" ] && [ -f "$2" ]; then
		APP_PROFILE_ERROR="unreadable shared path configuration"
		LC_ALL=C awk -v exclude_file="${7:-}" '
			BEGIN {
				if (exclude_file != "")
					while ((getline line < exclude_file) > 0) excluded[line] = 1
			}
			{ sub(/\r$/, "") }
			/^[ \t]*$/ || /^#/ { next }
			{
				raw = $0
				if (raw ~ /[,;[:cntrl:]]/ || raw ~ / $/ || length(raw) > 255) { print "invalid " raw; next }
				line = raw
				if (line ~ /^any:[A-Za-z0-9_-]+:/) sub(/^any:[A-Za-z0-9_-]+:/, "", line)
				parent = 0
				if (line ~ /^dir:/) { parent = 1; line = substr(line, 5) }
				if (line !~ /^\// || line ~ /^\/+$/) { print "invalid " raw; next }
				if (parent) {
					tmp = line
					sub(/\/+$/, "", tmp)
					if (tmp !~ /^\/[^\/]+\/.+/) { print "invalid " raw; next }
				}
				if (line ~ /[*?[]/) {
					if (!(raw in excluded) && !seen[raw]++) print "glob " raw
					next
				}
				if (parent) { sub(/\/[^\/]*$/, "", line); if (line == "") line = "/" }
				if (line !~ /^\// || line ~ /^\/+$/) { print "invalid " raw; next }
				if (!(raw in excluded) && !(line in excluded) && !seen[line]++) print "ok " line
			}
		' "$2" > "$PM_MIG_WORK/path-scan" || return 1
		while IFS= read -r PM_MIG_LINE; do
			case "$PM_MIG_LINE" in
				'ok '*)
					PM_MIG_PATH=${PM_MIG_LINE#ok }
					# The WebUI only stores per-app literal paths that exist.
					if [ -e "$PM_MIG_PATH" ]; then
						printf '%s\n' "$PM_MIG_PATH" >> "$PM_MIG_WORK/paths"
						pm_migration_report path "$PM_MIG_PATH"
					else
						pm_migration_report skip-missing "$PM_MIG_PATH"
					fi
					;;
				'glob '*)
					PM_MIG_PATH=${PM_MIG_LINE#glob }
					printf '%s\n' "$PM_MIG_PATH" >> "$PM_MIG_WORK/paths"
					pm_migration_report path "$PM_MIG_PATH"
					;;
				*) pm_migration_report "skip-$PM_MIG_LINE" ;;
			esac
		done < "$PM_MIG_WORK/path-scan"
	fi

	APP_PROFILE_ERROR="cannot merge the legacy blacklist"
	PM_MIG_STATUS=0
	LC_ALL=C awk -v filter="$PM_MIG_FILTER" -v max_paths="$APP_PROFILE_MAX_PATHS" \
		-v apps_file="$PM_MIG_WORK/apps.sorted" -v paths_file="$PM_MIG_WORK/paths" \
		-v report="$PM_MIG_WORK/merge-report" '
		function flush(k,    i, p) {
			if (k == "" || !(k in target)) return
			for (i = 1; i <= np; i++) {
				p = path[i]
				if ((k, p) in have) continue
				if (count[k] >= max_paths) break
				if (enabled[k] == "1" && active >= max_paths) break
				have[k, p] = 1
				print "path " p
				added[k]++
				count[k]++
				if (enabled[k] == "1") active++
			}
		}
		BEGIN {
			printf "" > report
			while ((getline line < apps_file) > 0) {
				split(line, f, " ")
				k = f[1] ":" f[2]
				target[k] = 1; order[++na] = k; user[k] = f[1]; pkg[k] = f[2]
			}
			while ((getline line < paths_file) > 0) path[++np] = line
			if (np > max_paths) np = max_paths
		}
		# Pass 1: count existing enabled paths so Pass 2 never exceeds max_paths.
		NR == FNR {
			sub(/\r$/, "")
			if (/^app /) {
				p1_key = $2 ":" $3
				p1_en = $4
				p1_profiles++
			} else if (/^uid /) {
				p1_key = "uid:" $2
				p1_en = $3
				p1_profiles++
			} else if (/^path / && p1_en == "1") {
				active++
			}
			next
		}
		{ sub(/\r$/, "") }
		/^app / {
			flush(key)
			key = $2 ":" $3
			exists[key] = 1
			enabled[key] = $4
			print
			next
		}
		/^uid / {
			flush(key)
			key = "uid:" $2
			exists[key] = 1
			enabled[key] = $3
			print
			next
		}
		/^path / { have[key, substr($0, 6)] = 1; count[key]++ }
		{ print }
		END {
			flush(key)
			profile_count = p1_profiles + 0
			for (i = 1; i <= na; i++) {
				k = order[i]
				if (k in exists) {
					print (enabled[k] == "1" ? "app-merged " : "app-disabled ") user[k] " " pkg[k] " " added[k] + 0 > report
				} else if (np) {
					if (profile_count >= 1024) {
						print "app-capped " user[k] " " pkg[k] " " np > report
						continue
					}
					profile_count++
					if (active + np <= max_paths) {
						print (user[k] == "uid" ? "uid " pkg[k] : "app " user[k] " " pkg[k]) " 1 " filter
						for (j = 1; j <= np; j++) print "path " path[j]
						exists[k] = 1; enabled[k] = "1"; count[k] = np; active += np
						print "app-new " user[k] " " pkg[k] " " np > report
					} else {
						# Preserve overflow apps as disabled so boot stays within the
						# kernel active-path limit without losing any migrated rules.
						print (user[k] == "uid" ? "uid " pkg[k] : "app " user[k] " " pkg[k]) " 0 " filter
						for (j = 1; j <= np; j++) print "path " path[j]
						exists[k] = 1; enabled[k] = "0"; count[k] = np
						print "app-capped " user[k] " " pkg[k] " " np > report
					}
				} else {
					print "app-nopath " user[k] " " pkg[k] > report
				}
			}
			print "active " active + 0 > report
			close(report)
		}
	' "$PM_MIG_WORK/existing" "$PM_MIG_WORK/existing" > "$PM_MIG_WORK/candidate" || PM_MIG_STATUS=$?
	[ "$PM_MIG_STATUS" = 0 ] || return 1
	if [ "$(wc -c < "$PM_MIG_WORK/candidate")" -gt "$APP_PROFILE_MAX_BYTES" ]; then
		APP_PROFILE_ERROR="migrated blacklist exceeds the configuration size limit"
		return 1
	fi
	while IFS= read -r PM_MIG_LINE; do
		pm_migration_report "$PM_MIG_LINE"
	done < "$PM_MIG_WORK/merge-report"
	APP_PROFILE_ERROR=""
}
