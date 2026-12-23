#!/usr/bin/env bash
# Compare each KMI ko's __versions section (the symbols it expects to
# resolve at insmod time) against the actual __ksymtab in the Image.
# We bisect to find which symbols' CRCs would mismatch -- this is
# exactly what the kernel does at insmod, and "Unknown symbol foo"
# means "foo's CRC in your ko != foo's CRC in this Image".
#
# This script doesn't reproduce the CRC computation (that would need
# crc32 + the same hash inputs). Instead it just lists which symbols
# the ko declares as required. The kernel's failure messages tell us
# which mismatched.
set -u
cd "$(dirname "$0")"

for ko in work/modules/*_pathmask.ko; do
	[[ -f "$ko" ]] || continue
	kmi=$(basename "$ko" _pathmask.ko)
	echo "=== $kmi ==="
	# Symbols the ko depends on are the strings inside the ko itself
	# referenced by __versions. They appear as uppercase entries in
	# `modinfo`-style metadata. The simplest way to enumerate them
	# without the kernel headers is `nm -u` for undefined symbols.
	if command -v aarch64-linux-gnu-nm >/dev/null; then
		NM=aarch64-linux-gnu-nm
	elif command -v llvm-nm >/dev/null; then
		NM=llvm-nm
	else
		NM=nm
	fi
	"$NM" -u "$ko" 2>/dev/null \
		| awk '$1=="U" {print $2}' \
		| sort \
		| sed 's/^/  /'
	echo
done
