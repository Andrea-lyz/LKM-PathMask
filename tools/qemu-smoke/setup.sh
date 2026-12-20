#!/usr/bin/env bash
# Prepare work/ tree: copy GKI Images from a source dir, fetch busybox,
# fetch per-KMI pathmask.ko if not already present.
#
# Usage:
#   ./setup.sh [SOURCE_DIR]
#
# SOURCE_DIR defaults to ../.. (project root). Expects either:
#   - subdirectories named like KMI strings, each containing Image
#       SOURCE_DIR/android13-5.15/Image
#       SOURCE_DIR/android15-6.6/Image
#   - or one Image per file with KMI in the name
#       SOURCE_DIR/android13-5.15-Image
#       SOURCE_DIR/Image-android15-6.6
#
# We auto-detect both layouts so you can dump the ci.android.com downloads
# in whatever shape is convenient.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK_DIR="$SCRIPT_DIR/work"
SOURCE_DIR="${1:-}"

# Repo root: walk up two levels from tools/qemu-smoke.
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

# Known KMI list, mirrors .github/workflows/build-lkm.yml.
KMI_LIST=(
	android12-5.10
	android13-5.10
	android13-5.15
	android14-5.15
	android14-6.1
	android15-6.6
	android16-6.12
)

# busybox-static .deb is hosted on deb.debian.org's CDN. Reliable from
# anywhere including China. Strategy:
#   1) GET the pool directory index (small, ~32 KB HTML)
#   2) parse out all busybox-static_*_arm64.deb filenames
#   3) try them newest-first until one downloads cleanly
# This avoids hardcoding version numbers, which break every 6 months when
# Debian rolls a new revision.
DEB_INDEX_URLS=(
	"https://deb.debian.org/debian/pool/main/b/busybox/"
	"https://mirrors.kernel.org/debian/pool/main/b/busybox/"
)

RELEASE_BASE="https://github.com/Andrea-lyz/LKM-PathMask/releases/download/pathmask-latest"

mkdir -p "$WORK_DIR/kernels" "$WORK_DIR/modules"

# ---- busybox -------------------------------------------------------------
fetch_busybox_from_deb() {
	local out="$WORK_DIR/busybox"
	local tmpdir
	tmpdir="$(mktemp -d)"
	# shellcheck disable=SC2064
	trap "rm -rf '$tmpdir'" RETURN

	for index in "${DEB_INDEX_URLS[@]}"; do
		echo "[setup] fetching index $index"
		if ! curl -fL --connect-timeout 10 --max-time 60 \
			-o "$tmpdir/idx.html" "$index"; then
			echo "[setup] index unreachable, next mirror"
			continue
		fi
		# Extract every arm64 deb. sort -V gives version-aware order so
		# `tail -1` is the newest.
		local debs
		debs=$(grep -oE 'busybox-static_[^"]+_arm64\.deb' "$tmpdir/idx.html" \
			| sort -uV)
		if [[ -z "$debs" ]]; then
			echo "[setup] no arm64 debs found in index"
			continue
		fi

		# Try newest first; fall back to older entries if download fails.
		local fname
		while read -r fname; do
			[[ -z "$fname" ]] && continue
			local url="${index%/}/$fname"
			echo "[setup] try $url"
			if ! curl -fL --connect-timeout 10 --max-time 120 \
				-o "$tmpdir/bb.deb" "$url"; then
				echo "[setup] download failed, trying older"
				continue
			fi
			# Unpack the .deb. dpkg-deb is in stock Ubuntu; use ar+tar
			# fallback otherwise.
			rm -rf "$tmpdir/extracted"
			mkdir "$tmpdir/extracted"
			if command -v dpkg-deb >/dev/null; then
				dpkg-deb -x "$tmpdir/bb.deb" "$tmpdir/extracted" \
					|| { echo "[setup] dpkg-deb extract failed"; continue; }
			else
				( cd "$tmpdir" && ar x bb.deb && \
					tar -xf data.tar.* -C extracted ) \
					|| { echo "[setup] ar/tar extract failed"; continue; }
			fi
			if [[ -x "$tmpdir/extracted/bin/busybox" ]] && \
				file "$tmpdir/extracted/bin/busybox" 2>/dev/null \
					| grep -q 'ELF.*aarch64'; then
				cp "$tmpdir/extracted/bin/busybox" "$out"
				chmod +x "$out"
				return 0
			fi
			echo "[setup] extracted file is not aarch64 ELF"
		done <<<"$(echo "$debs" | tac)"
	done
	return 1
}

if [[ ! -x "$WORK_DIR/busybox" ]] || ! file "$WORK_DIR/busybox" 2>/dev/null | grep -q 'ELF.*aarch64'; then
	if ! fetch_busybox_from_deb; then
		echo "[setup] could not fetch busybox-aarch64." >&2
		echo "[setup] manual fallback options:" >&2
		echo "  A) docker (one-shot, auto-arch via QEMU/binfmt):" >&2
		echo "     docker run --rm --platform=linux/arm64 -v $WORK_DIR:/out \\" >&2
		echo "         arm64v8/busybox cp /bin/busybox /out/busybox" >&2
		echo "  B) any aarch64 Android device:" >&2
		echo "     adb pull /data/adb/ksu/bin/busybox $WORK_DIR/busybox" >&2
		echo "     adb pull /data/adb/magisk/busybox  $WORK_DIR/busybox" >&2
		exit 2
	fi
fi
echo "[setup] busybox ready: $(file -b "$WORK_DIR/busybox" 2>/dev/null || echo present)"

# ---- kernels: discover & copy --------------------------------------------
copy_image() {
	local kmi="$1" src="$2"
	local dst="$WORK_DIR/kernels/$kmi/Image"
	mkdir -p "$(dirname "$dst")"
	if [[ -f "$dst" && "$src" -ot "$dst" ]]; then
		echo "[setup] $kmi: Image up to date"
		return
	fi
	echo "[setup] $kmi: copying Image ($(du -h "$src" | cut -f1))"
	cp "$src" "$dst"
}

if [[ -n "$SOURCE_DIR" && -d "$SOURCE_DIR" ]]; then
	echo "[setup] scanning $SOURCE_DIR for kernel Images..."
	for kmi in "${KMI_LIST[@]}"; do
		# Layout A: SOURCE_DIR/<kmi>/Image
		if [[ -f "$SOURCE_DIR/$kmi/Image" ]]; then
			copy_image "$kmi" "$SOURCE_DIR/$kmi/Image"
			continue
		fi
		# Layout B: SOURCE_DIR/<kmi>_Image, <kmi>-Image, Image-<kmi>, ...
		match=""
		while IFS= read -r -d '' f; do
			match="$f"; break
		done < <(find "$SOURCE_DIR" -maxdepth 2 -type f \
			\( -iname "*${kmi}*Image" -o -iname "Image*${kmi}*" \) -print0 2>/dev/null)
		if [[ -n "$match" ]]; then
			copy_image "$kmi" "$match"
			continue
		fi
		echo "[setup] $kmi: no Image found in $SOURCE_DIR (skipping)"
	done
else
	echo "[setup] no SOURCE_DIR given, skipping Image copy"
	echo "[setup]   pass it like: ./setup.sh /mnt/e/我开发的模块/Test"
fi

# ---- modules: prefer local build, fall back to release -------------------
fetch_ko() {
	local kmi="$1"
	local dst="$WORK_DIR/modules/${kmi}_pathmask.ko"

	# Prefer local kernel/ build output if its KMI matches.
	# We can't reliably auto-detect KMI of kernel/pathmask.ko (the user might
	# have built any KMI last). Conservative rule: only auto-copy when the
	# user explicitly drops a file under work/modules/ already, or when the
	# release fallback fails.
	if [[ -f "$dst" ]]; then
		echo "[setup] $kmi: module already at $dst"
		return
	fi

	local url="$RELEASE_BASE/${kmi}_pathmask.ko"
	echo "[setup] $kmi: fetching from release..."
	if curl -fsSL -o "$dst.tmp" "$url"; then
		mv "$dst.tmp" "$dst"
		echo "[setup] $kmi: module ready ($(du -h "$dst" | cut -f1))"
	else
		rm -f "$dst.tmp"
		echo "[setup] $kmi: release download failed (drop a .ko at $dst manually)"
	fi
}

for kmi in "${KMI_LIST[@]}"; do
	fetch_ko "$kmi" || true
done

echo
echo "[setup] done. work/ contents:"
( cd "$WORK_DIR" && find . -maxdepth 3 -type f -printf '  %p  %s bytes\n' | sort )
echo
echo "[setup] next:"
echo "  ./run-qemu.sh android13-5.15"
echo "  ./run-all.sh"
