#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
for f in work/logs/*.log; do
	kmi=$(basename "$f" .log)
	echo "=== $kmi ==="
	grep -E 'no symbol version|Unknown symbol|tainting kernel|loaded -- ' "$f" \
		| head -10 \
		| sed 's/^/  /'
done
