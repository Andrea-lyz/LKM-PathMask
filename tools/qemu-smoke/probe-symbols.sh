#!/usr/bin/env bash
# Inspect each KMI Image and report whether it exports the symbols
# pathmask depends on. Looks for these strings in the kernel's
# __ksymtab_strings section (raw grep -- crude but accurate for
# presence/absence checks; we don't care about address/version here).
set -u
BASE="${1:-$(cd "$(dirname "$0")" && pwd)/work/kernels}"

SYMS=(
	register_kprobe
	unregister_kprobe
	register_kretprobe
	unregister_kretprobe
	kern_path
	path_put
	close_fd
	kallsyms_lookup_name
	kallsyms_on_each_symbol
)

KMIS=(
	android12-5.10
	android13-5.10
	android13-5.15
	android14-5.15
	android14-6.1
	android15-6.6
	android16-6.12
)

# Print header
printf '%-20s' SYMBOL
for kmi in "${KMIS[@]}"; do printf ' %-15s' "$kmi"; done
echo

for sym in "${SYMS[@]}"; do
	printf '%-20s' "$sym"
	for kmi in "${KMIS[@]}"; do
		img="$BASE/$kmi/Image"
		if [[ ! -f "$img" ]]; then
			printf ' %-15s' "?missing"
			continue
		fi
		# Match the symbol name as a NUL-terminated entry. ksymtab_strings
		# packs symbol names with \0 separators, so we grep for the
		# pattern \0<name>\0 to avoid false positives on substrings.
		# strings(1) output already gives us NUL-delimited, just compare
		# whole lines.
		if strings "$img" | grep -qFx "$sym"; then
			printf ' %-15s' yes
		else
			printf ' %-15s' NO
		fi
	done
	echo
done
