#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
LOGDIR="work/logs"
[[ -d "$LOGDIR" ]] || { echo "no $LOGDIR"; exit 1; }
printf '%-18s  %-6s  %-6s  %-6s\n' KMI PASS FAIL EXIT
printf '%-18s  %-6s  %-6s  %-6s\n' ------------------ ------ ------ ------
for f in "$LOGDIR"/*.log; do
	kmi=$(basename "$f" .log)
	# strip CR for safety in case the file isn't already cleaned
	pass=$(grep -c '^TEST PASS' "$f" 2>/dev/null || echo 0)
	failc=$(grep -c '^TEST FAIL' "$f" 2>/dev/null || echo 0)
	exitc=$(grep -E '^TEST EXIT' "$f" 2>/dev/null | tail -1 | awk '{print $3}' | tr -d '\r')
	[[ -z "$exitc" ]] && exitc="?"
	printf '%-18s  %-6s  %-6s  %-6s\n' "$kmi" "$pass" "$failc" "$exitc"
done
