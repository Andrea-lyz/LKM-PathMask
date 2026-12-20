#!/usr/bin/env bash
# Pack an initramfs image for a given KMI: busybox + pathmask.ko + init.
#
# Usage:
#   ./build-initramfs.sh <kmi>
#
# Output: work/initramfs/<kmi>.cpio.gz

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK_DIR="$SCRIPT_DIR/work"
KMI="${1:?usage: $0 <kmi>}"

BUSYBOX="$WORK_DIR/busybox"
KO="$WORK_DIR/modules/${KMI}_pathmask.ko"
PG_KO="$WORK_DIR/modules/${KMI}_procguard.ko"
if [[ ! -f "$PG_KO" && -f "$SCRIPT_DIR/../../kernel/out/${KMI}/procguard.ko" ]]; then
	PG_KO="$SCRIPT_DIR/../../kernel/out/${KMI}/procguard.ko"
fi
CG_KO="$WORK_DIR/modules/${KMI}_clockguard.ko"
if [[ ! -f "$CG_KO" && -f "$SCRIPT_DIR/../../kernel/out/${KMI}/clockguard.ko" ]]; then
	CG_KO="$SCRIPT_DIR/../../kernel/out/${KMI}/clockguard.ko"
fi
PG_SRC="$SCRIPT_DIR/procguard-smoke.c"
PG_BIN="$WORK_DIR/procguard-smoke"
CG_SRC="$SCRIPT_DIR/clockguard-smoke.c"
CG_BIN="$WORK_DIR/clockguard-smoke"
PM_SRC="$SCRIPT_DIR/pathmask-smoke.c"
PM_BIN="$WORK_DIR/pathmask-smoke"
AH_SRC="$SCRIPT_DIR/app-hide-smoke.c"
AH_BIN="$WORK_DIR/app-hide-smoke"
INIT="$SCRIPT_DIR/init"
OUT_DIR="$WORK_DIR/initramfs"
OUT="$OUT_DIR/${KMI}.cpio.gz"

mkdir -p "$OUT_DIR"

[[ -x "$BUSYBOX" ]] || { echo "missing $BUSYBOX, run setup.sh first" >&2; exit 1; }
[[ -f "$KO"      ]] || { echo "missing $KO (drop in a .ko or run setup.sh)" >&2; exit 1; }
[[ -f "$INIT"    ]] || { echo "missing $INIT" >&2; exit 1; }

# Stage a minimal rootfs in a temp dir, then archive it.
STAGE="$(mktemp -d)"
chmod 0755 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT

# Standard FHS-ish skeleton. busybox handles the rest via symlinks.
mkdir -p "$STAGE"/{bin,sbin,etc,proc,sys,dev,tmp,usr/bin,usr/sbin}

cp "$BUSYBOX" "$STAGE/bin/busybox"
chmod +x "$STAGE/bin/busybox"

# Strip CRLF on the way in. Windows editors / fs_write commonly produce
# CRLF, which the kernel sees as `#!/bin/sh\r` -> ENOENT on the shebang.
# Doing this at copy time means the source file in the repo can be
# whatever shape, the staged copy is always LF.
strip_crlf() {
	# tr -d '\r' is universal; sed 's/\r$//' would also work. We need
	# both in/out paths to be regular files; mktemp dance avoids inplace
	# pitfalls.
	local src="$1" dst="$2"
	tr -d '\r' < "$src" > "$dst"
	chmod --reference="$src" "$dst" 2>/dev/null || chmod +x "$dst"
}

# busybox applet symlinks. We can't run `./busybox --list` here because
# the host is x86_64 and busybox is aarch64 (no binfmt_misc on stock WSL).
# Hardcode the set we actually need from init -- this is a stable list,
# busybox upstream hasn't dropped any of these in a decade.
APPLETS=(
	# core shell + utilities used by the test
	sh ash echo printf cat ls mkdir rm rmdir cp mv ln chmod chown stat
	mount umount sync sleep grep awk sed tail head wc tee tr cut sort uniq
	find xargs date dmesg env file head pwd which dirname basename
	# kernel module ops
	insmod rmmod modprobe lsmod
	# poweroff routes
	poweroff reboot halt
)
for app in "${APPLETS[@]}"; do
	ln -sf busybox "$STAGE/bin/$app"
done

# Some applets are conventionally found in /sbin or /usr/sbin (poweroff,
# insmod). busybox doesn't care which dir we put the symlink in but PATH
# does, so cover the common ones.
for app in init poweroff reboot insmod rmmod modprobe lsmod mount umount; do
	ln -sf /bin/busybox "$STAGE/sbin/$app"
done

cp "$KO" "$STAGE/pathmask.ko"

find_cc_bin() {
	local cc_candidates=()
	if [[ -n "${NDK_CC:-}" ]]; then
		cc_candidates+=("$NDK_CC")
	fi
	if [[ -n "${ANDROID_NDK_HOME:-}" ]]; then
		cc_candidates+=(
			"$ANDROID_NDK_HOME"/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android*-clang
		)
	fi
	cc_candidates+=(
		"$HOME"/android-ndk-*/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android*-clang
		"aarch64-linux-gnu-gcc"
	)
	local c
	for c in "${cc_candidates[@]}"; do
		if [[ -n "$c" ]] && command -v "$c" >/dev/null 2>&1; then
			printf '%s\n' "$c"
			return 0
		fi
	done
	return 1
}

if [[ ! -x "$PM_BIN" || "$PM_SRC" -nt "$PM_BIN" ]]; then
	CC_BIN="$(find_cc_bin || true)"
	[[ -n "$CC_BIN" ]] || { echo "missing arm64 C compiler for pathmask-smoke.c" >&2; exit 1; }
	"$CC_BIN" -static -O2 -Wall -Wextra -Werror "$PM_SRC" -o "$PM_BIN"
fi
cp "$PM_BIN" "$STAGE/bin/pathmask-smoke"
chmod +x "$STAGE/bin/pathmask-smoke"

if [[ -f "$CG_KO" ]]; then
	if [[ ! -x "$CG_BIN" || "$CG_SRC" -nt "$CG_BIN" ]]; then
		CC_BIN="$(find_cc_bin || true)"
		[[ -n "$CC_BIN" ]] || { echo "missing arm64 C compiler for clockguard-smoke.c" >&2; exit 1; }
		"$CC_BIN" -static -O2 -Wall -Wextra -Werror "$CG_SRC" -o "$CG_BIN"
	fi
	cp "$CG_KO" "$STAGE/clockguard.ko"
	cp "$CG_BIN" "$STAGE/bin/clockguard-smoke"
	chmod +x "$STAGE/bin/clockguard-smoke"
	if [[ ! -x "$AH_BIN" || "$AH_SRC" -nt "$AH_BIN" ]]; then
		CC_BIN="$(find_cc_bin || true)"
		[[ -n "$CC_BIN" ]] || { echo "missing arm64 C compiler for app-hide-smoke.c" >&2; exit 1; }
		"$CC_BIN" -static -O2 -Wall -Wextra -Werror "$AH_SRC" -o "$AH_BIN"
	fi
	cp "$AH_BIN" "$STAGE/bin/app-hide-smoke"
	chmod +x "$STAGE/bin/app-hide-smoke"
fi
if [[ -f "$PG_KO" ]]; then
	if [[ ! -x "$PG_BIN" || "$PG_SRC" -nt "$PG_BIN" ]]; then
		CC_BIN="$(find_cc_bin || true)"
		[[ -n "$CC_BIN" ]] || { echo "missing arm64 C compiler for procguard-smoke.c" >&2; exit 1; }
		"$CC_BIN" -static -O2 -Wall -Wextra -Werror "$PG_SRC" -o "$PG_BIN"
	fi
	cp "$PG_KO" "$STAGE/procguard.ko"
	cp "$PG_BIN" "$STAGE/bin/procguard-smoke"
	chmod +x "$STAGE/bin/procguard-smoke"
fi
strip_crlf "$INIT" "$STAGE/init"
chmod +x "$STAGE/init"

# /dev/console must exist before devtmpfs is mounted, otherwise the
# kernel can't open it for stdio. mknod c 5 1 is the standard pair.
# Requires fakeroot or running this script as root; we use cpio's
# --owner so the archive entry is root:root regardless.
mkdir -p "$STAGE/dev"

# Build the cpio. We use the newc format (the one Linux supports for
# initramfs) and pipe through gzip. find -print0 + cpio -0 keeps any
# weird filenames intact even though we don't expect any.
( cd "$STAGE" && find . -print0 | \
	cpio --null --create --format=newc --owner=root:root --quiet ) | \
	gzip -9 > "$OUT"

echo "[initramfs] $KMI -> $OUT ($(du -h "$OUT" | cut -f1))"
