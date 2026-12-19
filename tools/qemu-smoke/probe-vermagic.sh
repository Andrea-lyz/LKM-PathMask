#!/usr/bin/env bash
# Inspect each released pathmask.ko: pull vermagic / srcversion and
# show what kernel version it claims to be built for. Mismatched
# vermagic is the most common reason a .ko looks like it loaded but
# fails symbol resolution at insmod time.
set -u
cd "$(dirname "$0")"

for ko in work/modules/*_pathmask.ko; do
	[[ -f "$ko" ]] || continue
	kmi=$(basename "$ko" _pathmask.ko)
	# vermagic appears as a NUL-terminated string inside the .ko's
	# .modinfo section. strings(1) is enough to find it; we filter to
	# the lines we care about.
	vermagic=$(strings "$ko" | grep -m1 '^vermagic=' || true)
	srcver=$(strings "$ko"  | grep -m1 '^srcversion=' || true)
	depends=$(strings "$ko" | grep -m1 '^depends=' || true)
	printf '%-18s\n' "$kmi"
	printf '  %s\n' "${vermagic:-(no vermagic)}"
	printf '  %s\n' "${srcver:-(no srcversion)}"
	printf '  %s\n' "${depends:-(no depends)}"
	echo
done
