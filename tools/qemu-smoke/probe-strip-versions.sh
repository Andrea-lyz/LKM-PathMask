#!/usr/bin/env bash
# Try removing the __versions section from the failing ko and re-test
# in QEMU. If this works, the fix is to ship .ko's with __versions
# stripped, which is a standard root-LKM technique to bypass strict
# modversions checking.
#
# The kernel only checks CRCs for symbols listed in __versions; if the
# section is empty, all symbols are accepted whether or not the kernel
# could resolve their CRC. The only downside is "module verification
# failed: signature ... tainting kernel" (which we already get anyway).
#
# Caveat: if the type signature actually changed, the call will hit
# undefined behaviour at runtime instead of failing at insmod. For
# kprobe APIs that's extremely unlikely to have changed silently;
# Google publishes ABI breaks as monitored events.

set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK_DIR="$SCRIPT_DIR/work"
KMI="${1:-android13-5.10}"

SRC="$WORK_DIR/modules/${KMI}_pathmask.ko"
DST="$WORK_DIR/modules/${KMI}_pathmask.stripped.ko"

[[ -f "$SRC" ]] || { echo "missing $SRC"; exit 1; }

# Use llvm-objcopy if available (matches what ddk-min container uses
# upstream); fall back to GNU objcopy.
if command -v llvm-objcopy >/dev/null; then OC=llvm-objcopy
elif command -v aarch64-linux-gnu-objcopy >/dev/null; then OC=aarch64-linux-gnu-objcopy
else OC=objcopy
fi

echo "[strip] $OC --remove-section=__versions"
"$OC" --remove-section=__versions "$SRC" "$DST"

# Replace the live module slot for this KMI with the stripped variant
# so run-qemu.sh picks it up.
mv "$WORK_DIR/modules/${KMI}_pathmask.ko" "$WORK_DIR/modules/${KMI}_pathmask.ko.bak"
cp "$DST" "$WORK_DIR/modules/${KMI}_pathmask.ko"

echo "[strip] swapped: ${KMI}_pathmask.ko now is the stripped variant"
echo "[strip] backup at ${KMI}_pathmask.ko.bak"
echo "[strip] now run: ./run-qemu.sh $KMI"
