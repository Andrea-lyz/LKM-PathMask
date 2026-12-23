#!/usr/bin/env bash
# Boot QEMU with the GKI Image for one KMI, run the init test, scrape
# pass/fail markers from the serial console.
#
# Usage:
#   ./run-qemu.sh <kmi>
#   ./run-qemu.sh <kmi> --interactive    # drop into a shell instead of running tests
#
# Exit codes:
#   0   all asserts passed
#   1   some assert failed
#   2   environment problem (qemu missing, files missing)
#   124 watchdog timeout (kernel didn't boot or test hung)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK_DIR="$SCRIPT_DIR/work"
KMI="${1:?usage: $0 <kmi> [--interactive]}"
MODE="${2:-test}"

IMAGE="$WORK_DIR/kernels/$KMI/Image"
INITRAMFS="$WORK_DIR/initramfs/${KMI}.cpio.gz"
LOG="$WORK_DIR/logs/${KMI}.log"
mkdir -p "$WORK_DIR/logs"

if ! command -v qemu-system-aarch64 >/dev/null 2>&1; then
	echo "[run] qemu-system-aarch64 not installed (apt install qemu-system-arm)" >&2
	exit 2
fi
[[ -f "$IMAGE"     ]] || { echo "[run] missing $IMAGE (run setup.sh)" >&2; exit 2; }
PG_KO="$WORK_DIR/modules/${KMI}_procguard.ko"
if [[ ! -f "$PG_KO" && -f "$SCRIPT_DIR/../../kernel/out/${KMI}/procguard.ko" ]]; then
	PG_KO="$SCRIPT_DIR/../../kernel/out/${KMI}/procguard.ko"
fi
CG_KO="$WORK_DIR/modules/${KMI}_clockguard.ko"
if [[ ! -f "$CG_KO" && -f "$SCRIPT_DIR/../../kernel/out/${KMI}/clockguard.ko" ]]; then
	CG_KO="$SCRIPT_DIR/../../kernel/out/${KMI}/clockguard.ko"
fi
NEED_REBUILD=0
if [[ ! -f "$INITRAMFS" ]]; then
	NEED_REBUILD=1
else
	for dep in "$SCRIPT_DIR/init" "$SCRIPT_DIR/build-initramfs.sh" "$SCRIPT_DIR/pathmask-smoke.c" "$SCRIPT_DIR/app-hide-smoke.c" "$SCRIPT_DIR/clockguard-smoke.c" "$SCRIPT_DIR/procguard-smoke.c" "$WORK_DIR/modules/${KMI}_pathmask.ko" "$PG_KO" "$CG_KO"; do
		if [[ -f "$dep" && "$dep" -nt "$INITRAMFS" ]]; then
			NEED_REBUILD=1
			break
		fi
	done
fi
if [[ "$NEED_REBUILD" = "1" ]]; then
	"$SCRIPT_DIR/build-initramfs.sh" "$KMI" || exit 2
fi

# Boot args:
#   console=ttyAMA0     virt machine's pl011 UART, mapped to QEMU stdio
#   nokaslr             cleaner kallsyms output for debugging
#   panic=-1            reboot immediately on panic so QEMU exits
#   loglevel=7          KERN_DEBUG so pr_info/pr_debug from pathmask shows
#   rdinit=/init        run our init script directly, no /sbin/init dance
APPEND="console=ttyAMA0 nokaslr panic=-1 loglevel=7 rdinit=/init"
if [[ "$MODE" = "--interactive" ]]; then
	# Skip the auto-poweroff in our init by spawning a shell after.
	# Easiest way: have the kernel run /bin/sh as init. The test will
	# not run in this mode.
	APPEND="console=ttyAMA0 nokaslr loglevel=7 rdinit=/bin/sh"
fi

# QEMU args explained:
#   -M virt,gic-version=3   ARMv8 GICv3, matches what GKI defconfig expects
#   -cpu max                expose all features (including pmu) to the guest;
#                           Cortex-A76 also works but max is most permissive
#   -smp 4                  GKI defconfig is SMP=y, kretprobes work on UP too
#                           but real bugs (race conditions in our hooks) only
#                           reproduce with multiple CPUs
#   -m 2G                   plenty for a busybox initramfs
#   -no-reboot              ON panic=-1 the guest will try to reboot; this
#                           flag makes QEMU exit instead, letting us read the
#                           exit code and final log
#   -nographic              all I/O via stdio; no VNC/SDL window
#   -serial mon:stdio       muxes monitor + serial onto stdio so we can press
#                           Ctrl+A x to escape if --interactive
QEMU_ARGS=(
	-M "virt,gic-version=3"
	-cpu max
	-smp 4
	-m 2G
	-kernel "$IMAGE"
	-initrd "$INITRAMFS"
	-append "$APPEND"
	-no-reboot
	-nographic
	-serial mon:stdio
)

if [[ "$MODE" = "--interactive" ]]; then
	echo "[run] interactive mode: Ctrl+A then x to quit QEMU"
	exec qemu-system-aarch64 "${QEMU_ARGS[@]}"
fi

echo "[run] $KMI: booting (log: $LOG)"

# Watchdog: 60s should be more than enough for a busybox initramfs to boot
# and run our 8-step test on TCG. Increase if you've added expensive steps.
TIMEOUT_SEC=120

set +e
timeout --foreground -k 5 "$TIMEOUT_SEC" \
	qemu-system-aarch64 "${QEMU_ARGS[@]}" </dev/null 2>&1 | tee "$LOG"
QEMU_RC=${PIPESTATUS[0]}
set -e

# 124 = timeout fired; 137 = killed after -k. Treat both as watchdog.
if [[ "$QEMU_RC" = 124 || "$QEMU_RC" = 137 ]]; then
	echo "[run] $KMI: WATCHDOG TIMEOUT (${TIMEOUT_SEC}s)" >&2
	exit 124
fi

# Strip \r from the log: the pl011 UART defaults to onlcr (LF -> CRLF),
# so every line we print from init ends in \r. Without stripping, awk's
# $NF picks up "0\r" and the equality test below silently fails.
sed -i 's/\r$//' "$LOG"

# Look for our marker. The init script prints exactly one "TEST EXIT N"
# line where N is the count of failed asserts.
EXIT_LINE=$(grep -E '^TEST EXIT [0-9]+' "$LOG" | tail -1 || true)
if [[ -z "$EXIT_LINE" ]]; then
	echo "[run] $KMI: FAILED (no TEST EXIT marker in log; kernel probably didn't reach init)" >&2
	exit 1
fi

FAILED=$(echo "$EXIT_LINE" | awk '{print $3}')
PASSES=$(grep -c '^TEST PASS' "$LOG" || true)
FAILS=$(grep  -c '^TEST FAIL' "$LOG" || true)

echo "[run] $KMI: $PASSES passed, $FAILS failed"
if [[ "$FAILED" = "0" ]]; then
	echo "[run] $KMI: OK"
	exit 0
else
	echo "[run] $KMI: FAILED" >&2
	grep '^TEST FAIL' "$LOG" >&2 || true
	exit 1
fi
