#!/usr/bin/env bash
# Compare per-KMI dmesg pathmask: lines after insmod, focusing on the
# CRC/symbol-version path. Any KMI showing "no symbol version" is what
# we want to investigate.
set -u
cd "$(dirname "$0")"
LOGDIR="work/logs"
for f in "$LOGDIR"/*.log; do
	kmi=$(basename "$f" .log)
	echo "=== $kmi ==="
	# Show the pathmask: lines + the no-symbol-version + Unknown symbol
	# diagnostics. Skip the bulk kernel boot noise.
	grep -E 'pathmask:|no symbol version|Unknown symbol' "$f" | sed 's/^/  /'
	echo
done
