#!/usr/bin/env bash
# Pull "Linux version ..." string out of each GKI Image to identify the
# exact sublevel + build_id + scm_version it was compiled from. This is
# what we need to cross-reference against pathmask.ko's vermagic.
set -u
BASE="${1:-$(cd "$(dirname "$0")" && pwd)/work/kernels}"

for kmi in android12-5.10 android13-5.10 android13-5.15 \
           android14-5.15 android14-6.1 android15-6.6 android16-6.12; do
	img="$BASE/$kmi/Image"
	[[ -f "$img" ]] || { echo "$kmi: missing"; continue; }
	v=$(strings "$img" | grep -m1 '^Linux version')
	echo "$kmi:"
	echo "  ${v:-(no Linux version string found)}"
done
