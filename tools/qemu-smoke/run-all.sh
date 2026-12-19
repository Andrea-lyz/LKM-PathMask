#!/usr/bin/env bash
# Run the smoke test for every KMI we have an Image + module for.
# Prints a summary table at the end and returns nonzero if any KMI failed.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK_DIR="$SCRIPT_DIR/work"

KMI_LIST=(
	android12-5.10
	android13-5.10
	android13-5.15
	android14-5.15
	android14-6.1
	android15-6.6
	android16-6.12
)

declare -A RESULT
ANY_FAIL=0
ANY_RUN=0

for kmi in "${KMI_LIST[@]}"; do
	image="$WORK_DIR/kernels/$kmi/Image"
	ko="$WORK_DIR/modules/${kmi}_pathmask.ko"
	if [[ ! -f "$image" || ! -f "$ko" ]]; then
		RESULT[$kmi]="SKIP (no image or module)"
		continue
	fi
	ANY_RUN=1
	echo
	echo "============================================================"
	echo "  $kmi"
	echo "============================================================"
	if "$SCRIPT_DIR/run-qemu.sh" "$kmi"; then
		RESULT[$kmi]="OK"
	else
		rc=$?
		RESULT[$kmi]="FAIL (rc=$rc)"
		ANY_FAIL=1
	fi
done

echo
echo "============================================================"
echo "  Summary"
echo "============================================================"
for kmi in "${KMI_LIST[@]}"; do
	printf "  %-18s %s\n" "$kmi" "${RESULT[$kmi]:-NOT TESTED}"
done

if [[ "$ANY_RUN" = 0 ]]; then
	echo
	echo "Nothing was tested. Check that work/kernels/<kmi>/Image and"
	echo "work/modules/<kmi>_pathmask.ko exist (re-run setup.sh)."
	exit 2
fi

exit "$ANY_FAIL"
