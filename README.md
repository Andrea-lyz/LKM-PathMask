# PathMask

PathMask is a small Android arm64 / GKI external kernel module demo for
selectively masking configured filesystem paths. It is intended for controlled
testing on devices you own or administer.

[中文教程](README.zh-CN.md)

Current release: **v2.9.5** (versionCode **65**). This hotfix release fixes
the v2.9.4 infinite-reboot root cause (#40): ClockGuard's `cg_sleeper` kthread
slept in `TASK_UNINTERRUPTIBLE` (D state), which `khungtaskd` / `llkd` / OEM
D-state watchdogs can panic on when `hung_task_panic=1`, reboot-looping the
device 1–2 minutes after boot. It now sleeps in `TASK_IDLE`; matched
cross-process per-thread clock reads are virtualized instead of leaking
`-EINVAL`; PathMask registers its module notifier only when both register and
unregister symbols resolve and uses atomic-safe raw user copies in
`getdents_exit` / `sys_openat2_entry`; and `service.sh` evaluates the boot
fail guard before loading companion modules.
See [the changelog](update/changelog.md).

## ⚠️ Disclaimer

PathMask is **not** designed to evade root or environment detection in games.
It is a generic VFS-path masking demo. Pointing it at game anti-cheat
processes is off-label use and carries real risk:

- Anti-cheat may flag the kretprobe-driven syscall divergence (paths visible
  to the system but invisible to the target UID) as a kernel-level cheat
  signal.
- Detected accounts can be temporarily or permanently banned, and on some
  titles the ban can extend to the device or hardware fingerprint.
- We do not test against any game's anti-cheat and will not patch around
  detection updates.

If you choose to use PathMask in that scenario anyway, you accept full
responsibility for any account or hardware consequences.

## What It Builds

- `kernel/src/pathmask.c`: kernel module source.
- `kernel/Makefile`: external module targets and per-KMI output directories.
- `kernel/deps.lst` and `kernel/.sdk-version`: pinned KallRecon and KMSDK commits.
- `ksu-module/`: KernelSU module wrapper and WebUI.
- `tools/package_ksu.ps1` and `tools/package_ksu.sh`: packaging helpers.
- `.github/workflows/`: CI builds for Android KMI targets and release uploads.

Fresh installs ship with **no default hidden paths and no default target apps**
across all modes (Blacklist, Whitelist, and Global). Configure paths and target
apps in the KernelSU WebUI after flashing. Devices upgrading from v2.8.x keep
their existing rules, and legacy `deny` mode rules are automatically migrated
into per-app rules (`app_profiles.conf`) on first boot.

## Current Status

Implemented:

- Hides direct access through `security_inode_permission`.
- Hides stat/getattr-style checks through `security_inode_getattr`.
- Filters `getdents64` results so target entries disappear from directory
  listings.
- Supports up to 16 target paths per module load.
- Supports `scope_mode=global`, `scope_mode=deny`, and `scope_mode=allow`.
- Resolves package names to UIDs in the KernelSU boot service.
- Stores runtime config under `/data/adb/pathmask`.
- Migrates old `/data/adb/nohello` config on first PathMask boot.
- Provides a KernelSU WebUI with config validation, health checks, paged logs,
  one-click diagnostic report copying, hot reload, and temporary pause. The UI
  ships in Simplified Chinese and English; the 中 / EN switch sits at the end of
  the tab row, and the choice is remembered.
- Skips future automatic load attempts after repeated `insmod` failures until
  the user retries from WebUI or clears the failure guard.
- Ships an optional companion module `procguard.ko` (WebUI "Protection" tab,
  default off) that neutralizes the leaked gid 3009 (AID_READPROC) for Android
  isolated UIDs, closing the LSPosed Privisolated /proc-enumeration vector.
- Avoids importing `kern_path()` / `path_put()` directly. Target resolution
  resolves those helper addresses through KallRecon, avoiding direct imports
  of OEM-pruned VFS helpers and of `register_kprobe()` on GKI 5.10.

Known limitations:

- At least one target path must exist before `insmod`; missing paths are
  skipped.
- Directory listing filtering compares `d_ino`; direct access checks still use
  both inode and device.
- Existing open file descriptors are not hidden retroactively.
- The module must match the device KMI/kernel version and arm64 ABI.
- Proc mount text files such as `/proc/*/mountinfo` and `/proc/*/mounts` are
  not filtered.
- Hot reload is convenient, but reboot loading is safer on unstable kernels.

## GitHub Actions And Releases

Pushing to `main`, pushing a `v*` tag, or running the workflow manually builds:

```text
android12-5.10_pathmask.ko
android12-5.10_pathmask-ksu.zip
...
android16-6.12_pathmask.ko
android16-6.12_pathmask-ksu.zip
android17-6.18_pathmask.ko
android17-6.18_pathmask-ksu.zip
```

Non-tag builds are uploaded to the `pathmask-latest` release. Tag builds are
uploaded to the matching version release.

`webui.yml` verifies `ksu-module/webroot` and is called by `build-lkm.yml` as a
release gate, so a WebUI regression blocks the module zips as well. It parses
`app.js`, checks that every string reaching `t()` has an `EN_TEXT` entry and
that no entry is dead, and boots the real `index.html` and `app.js` in jsdom
against a stubbed `window.ksu` to drive the UI headlessly:

```sh
cd tools/tests/webui
npm ci
npm test
```

The smoke test needs no device and no kernel build. Both suites are worth
running against unchanged sources when touching them, to confirm a new check
fails for the right reason.

Install the `*_pathmask-ksu.zip` file that matches your device KMI. The raw
`.ko` is also uploaded for manual testing.

Release zips include a KMI-specific `updateJson` entry. For example, the
`android15-6.6` package points KernelSU Manager to:

```text
https://raw.githubusercontent.com/Andrea-lyz/LKM-PathMask/main/update/android15-6.6.json
```

That JSON then points back to the matching `android15-6.6_pathmask-ksu.zip`
asset on the current version release, so Manager updates do not cross-install
the wrong KMI package. Version releases are also mirrored to `pathmask-latest`.

## Local Build

With Docker, build a specific KMI using the same DDK release as CI:

```sh
sh kernel/scripts/build-ddkk.sh android15-6.6
```

The script fetches and verifies pinned dependencies before cleaning and building.
Set `DDK_RELEASE` to override the default `20260828` image release.

If your DDK container already exports `KDIR`:

```sh
cd kernel
sh scripts/fetch-deps.sh
CONFIG_KSU=m CC=clang make VER=android15-6.6
```

With an explicit kernel build directory:

```sh
cd kernel
sh scripts/fetch-deps.sh
make KDIR=/path/to/kernel/build VER=android15-6.6
```

The output is:

```text
kernel/out/android15-6.6/pathmask.ko
kernel/out/android15-6.6/procguard.ko
```

Replace the example KMI with your target. Omitting `VER` uses `kernel/out/local/`
and does not automatically select an update channel. Dependency checkouts must
be clean and match the full SHAs in `deps.lst`; a mismatch is reported without
overwriting local changes. `make format` only formats project sources in `src/`.

## Manual Test

```sh
adb shell
su
echo "demo secret" > /data/local/tmp/pathmask
insmod /data/local/tmp/pathmask.ko target_path=/data/local/tmp/pathmask
grep '^pathmask ' /proc/modules
ls -l /data/local/tmp/pathmask
```

Multiple paths:

```sh
insmod /data/local/tmp/pathmask.ko target_paths=/data/local/tmp/a,/data/local/tmp/b
```

Deny scope:

```sh
insmod /data/local/tmp/pathmask.ko target_paths=/data/local/tmp/a scope_mode=deny deny_uids=10123,10124
```

Allow scope (hide from everyone except listed UIDs):

```sh
insmod /data/local/tmp/pathmask.ko target_paths=/data/local/tmp/a scope_mode=allow deny_uids=10123
```

Disable directory-list filtering:

```sh
insmod /data/local/tmp/pathmask.ko target_paths=/data/local/tmp/a hide_dirents=0
```

Unload:

```sh
rmmod pathmask
```

## KernelSU Package

Windows PowerShell:

```powershell
.\tools\package_ksu.ps1 -KoPath .\kernel\out\android15-6.6\pathmask.ko -ProcguardKoPath .\kernel\out\android15-6.6\procguard.ko -Output .\out\pathmask-ksu.zip
```

Linux/macOS shell:

```sh
sh tools/package_ksu.sh kernel/out/android15-6.6/pathmask.ko out/pathmask-ksu.zip
```

Both scripts derive the update channel from the selected file's KMI-prefixed
name or parent KMI directory. Without a module path they select the newest
build, falling back to the legacy `kernel/pathmask.ko`; specify a path when
multiple KMIs exist. The shell script includes a sibling `procguard.ko`
automatically; PowerShell includes it when `-ProcguardKoPath` is supplied.

Override target paths:

```powershell
.\tools\package_ksu.ps1 -KoPath .\kernel\out\android15-6.6\pathmask.ko -Output .\out\pathmask-ksu.zip -TargetPath "/data/local/tmp/a,/data/local/tmp/b"
```

Direct-access-only package:

```powershell
.\tools\package_ksu.ps1 -KoPath .\kernel\out\android15-6.6\pathmask.ko -Output .\out\pathmask-direct.zip -TargetPath "/data/local/tmp/pathmask" -HideDirents 0
```

Blacklist package:

```powershell
.\tools\package_ksu.ps1 -KoPath .\kernel\out\android15-6.6\pathmask.ko -Output .\out\pathmask-ksu.zip -ScopeMode deny -DenyPackage "com.example.detector"
```

## Runtime Config Files

PathMask stores persistent runtime config in `/data/adb/pathmask`. The WebUI
edits these files for you, but they can also be inspected manually:

- `/data/adb/pathmask/target_path.conf`: hidden target paths, one absolute path
  per line. Blank lines and `#` comments are ignored. At least one configured
  path must exist before the module is loaded unless Scene debugfs
  auto-discovery is enabled and finds a runtime target.
- `/data/adb/pathmask/auto_scene_debugfs.conf`: optional Scene debugfs
  auto-discovery switch. Default `0`. When enabled, the boot service finds
  `debugfs` mounts below `/dev` whose SELinux context is
  `u:object_r:debugfs:s0` and adds their complete randomized mount paths to
  the targets for that load. Results are rediscovered on every boot or hot
  reload and are not written to `target_path.conf`. Discovery is gated on the
  official Scene package (`com.omarea.vtools`): when it is definitely absent,
  the service skips immediately without consuming the wait budget or matching
  another tool's `/dev` debugfs. When another valid target already exists,
  Scene discovery is non-blocking: the module loads those targets immediately
  and a bounded background watcher continues for 10 minutes, performing one
  controlled reload when Scene's mount appears. The shared foreground deadline
  is retained only when Scene discovery is the sole possible target.
- `/data/adb/pathmask/scope_mode.conf`: hide scope. Use `deny` to hide only
  from configured app UIDs, `allow` to hide from everyone except configured
  app UIDs, or `global` to hide from every process.
- `/data/adb/pathmask/hide_dirents.conf`: directory-list filtering switch. `1`
  hides target entries from parent directory listings; `0` keeps direct access
  checks only.
- `/data/adb/pathmask/deny_packages.conf`: blacklist package list, one package
  name per line. Used only in `deny` mode.
- `/data/adb/pathmask/deny_uids.conf`: direct blacklist UID list, one UID per
  line. Used only in `deny` mode.
- `/data/adb/pathmask/allow_packages.conf`: allowlist package list, one package
  name per line. Used only in `allow` mode; listed apps are exempt from hiding.
- `/data/adb/pathmask/allow_uids.conf`: direct allowlist UID list, one UID per
  line. Used only in `allow` mode. Use direct UIDs when package-name resolution
  is unreliable or when testing shell/app UIDs directly.
- `/data/adb/pathmask/allow_system_uids.conf`: allow-mode system UID presets,
  one UID per line. Defaults to `0`, `1000`, and `2000`; remove a UID to hide
  from root helpers, Android system services, or ADB/shell respectively.
- `/data/adb/pathmask/wait_seconds.conf`: total budget the boot service spends
  waiting for configured target paths to appear and (in `deny` / `allow` mode)
  for package names to resolve to UIDs. Default 60 seconds. Both phases share the
   same deadline, so the worst-case boot delay is bounded by this value, not by
  twice it. The boot service writes its current phase to
  `/data/adb/pathmask/boot_state` so the WebUI can show whether the module is
  still waiting or has decided to skip loading.
- `/data/adb/pathmask/write_op_policy.conf`: write-op errno policy for hidden
  targets. `passthrough` (default) leaves write syscalls untouched so the
  native filesystem returns stock errnos; `eacces` makes write probes see the
  exact profile of a genuinely absent path (mkdir/Create etc. EACCES,
  unlink/rename source ENOENT) to block existence inference; `enoent` keeps
  the legacy blanket ENOENT. Switched from the WebUI Protection tab, which
  persists the value and hot-reloads.
- `/data/adb/pathmask/procguard.conf`: isolation-protection switch. Default
  `0`. `1` loads the companion `procguard.ko` at boot; the WebUI Protection
  tab writes this file and applies the change immediately.
- `/data/adb/pathmask/rule_mode.conf`: active V2 rule mode (`global`, `deny`,
  or `allow`). The three modes are completely decoupled:
  - `global` uses `global_target_path.conf` and `global_hide_dirents.conf`.
  - `allow` uses `allow_target_path.conf`, `allow_hide_dirents.conf`,
    `allow_packages.conf`, `allow_uids.conf`, and `allow_system_uids.conf`.
  - `deny` uses `app_profiles.conf` only (per-app paths and `filterDirectory`).
  Fresh installs initialize directly to `deny` with empty per-mode configs.
  Upgrades from v2.8.x (no `rule_mode.conf`) automatically migrate once on
  first boot:
  - Previous `global` or `allow`: copies legacy `target_path.conf` and
    `hide_dirents.conf` into `global_*` or `allow_*` respectively and writes
    `rule_mode.conf`, leaving the other modes empty.
  - Previous `deny`: expands every existing literal path in `target_path.conf`
    into enabled per-app entries in `app_profiles.conf` for each resolvable app
    in `deny_packages.conf` / `deny_uids.conf` (inheriting `hide_dirents.conf`),
    skips dynamic globs (such as Scene's randomized `/dev/<hash>`), missing
    paths, uninstalled packages, and unresolved UIDs, preserves overflow apps
    beyond the 256-path kernel cap as disabled (`enabled=0`), and saves a
    one-time summary in `/data/adb/pathmask/v2_migration_report` shown on the
    WebUI Home page. Legacy `deny_packages.conf` / `deny_uids.conf` remain on
    disk as read-only backup and are no longer read.
  Switching modes after upgrade never copies or modifies another mode's files.
- `/data/adb/pathmask/app_profiles.conf`: per-app rules. In Blacklist mode, the
  Configuration page merges confirmed changes without overwriting other apps. It saves the
  merged configuration only after a kernel acknowledgment. Each app block contains:

  ```text
  app <userId> <packageName> <enabled 0|1> <filterDirectory 0|1>
  path <absolute path>
  ```

  Each `path` line belongs to the `app` line above it. Only enabled apps with
  at least one path become a rule. These rules are independent of
  `target_path.conf` and `scope_mode.conf`: at runtime they never inherit the
  legacy shared paths and never change them (only the mode migration above
  copies paths between the two). A scoped legacy configuration without
  resolved UIDs is not loaded alongside the per-app rules. Paths must be
  resolvable, at most 255 UTF-8 bytes long, and must not contain commas or
  semicolons. Rules are validated and committed as a whole, not partially.
  The exact Android user and package must resolve to a uniquely owned, ordinary
  app UID. Shared, privileged/system, isolated and app-zygote identities are
  not accepted for per-app activation. A rejected update is reported explicitly.

The latest Scene auto-discovery result is recorded in
`/data/adb/pathmask/scene_debugfs_state`, with resolved paths written one per
line to `/data/adb/pathmask/scene_debugfs_paths`. These are diagnostic runtime
files, not persistent configuration inputs.

Normal boot loading keeps a 10-second settle delay before using the shared
wait budget. WebUI hot reloads and Scene late-watcher reloads skip that
boot-only delay because Android is already running; their existing five-second
target/UID fallback budget remains unchanged.

## WebUI Diagnosis

Open KernelSU Manager, enter PathMask WebUI, then use:

- **Home**: choose Global, Blacklist, or Whitelist. Selection changes the editor only;
  **Apply selected mode** changes the runtime policy after saving its configuration.
- **Configuration**: Global shows only the shared path editor. Blacklist shows a
  searchable list and opens individual path profiles. Whitelist shows shared
  paths followed by searchable switches that edit the manual whitelist. Actual
  shared-path exemptions are shown separately. Apply Blacklist mode before
  using **Apply to module** for drafts.
- **Settings**: language, legacy configuration, and the tools below.

Upgrades do not convert existing rules or switch their behavior automatically.
After an explicit mode change, only the selected rule source is applied. Other
modes retain their configuration. Global and Whitelist share the path list.
- `诊断`: view health checks and generate a report.
- `日志`: page through script, kernel, status, and config logs.
- `报告`: copy a single report for issue reports.

When a user says "module not loaded", ask them to open `诊断 -> 生成诊断 ->
复制诊断报告` and send the full text.

## Quick Device Checks

```sh
su
grep '^pathmask ' /proc/modules
cat /sys/module/pathmask/parameters/target_paths
cat /sys/module/pathmask/parameters/scope_mode
cat /sys/module/pathmask/parameters/deny_uids
logcat -d -s pathmask
dmesg | grep -Ei 'pathmask|unknown symbol|invalid module|module_layout'
```

Common failure classes:

- No `pathmask` in `/proc/modules`: boot service skipped or `insmod` failed.
- `Unknown symbol`: kernel export/KMI mismatch.
- `disagrees about version of symbol module_layout`: kernel modversions CRC
  mismatch; if rebuild is feasible, see "Building from OEM Kernel Source".
- Empty scope UID list in `deny` / `allow` mode: package names did not resolve to UIDs.
- All targets missing at boot: service skips loading.
- Old `nohello` module loaded: uninstall the old module and reboot.

## Building from OEM Kernel Source

If the released `.ko` fails with `disagrees about version of symbol`,
you can build a device-specific ko from the OEM's open-source kernel:

```sh
# 1. Clone the OEM kernel source (example: Xiaomi 13 Ultra)
git clone --depth=1 -b ishtar-t-oss \
    https://github.com/MiCode/Xiaomi_Kernel_OpenSource.git kernel-source

# 2. Configure (disable LTO to avoid OOM on 16 GB machines)
cd kernel-source
make ARCH=arm64 LLVM=1 gki_defconfig
./scripts/config --file .config \
    -d LTO_CLANG -d LTO_CLANG_THIN -e LTO_NONE -d CFI_CLANG
make ARCH=arm64 LLVM=1 olddefconfig

# 3. Build until vmlinux.symvers appears (full vmlinux not needed)
make ARCH=arm64 LLVM=1 LLVM_IAS=1 -j4 vmlinux
# BTF/pahole errors can be ignored as long as vmlinux.symvers exists

# 4. Link Module.symvers
ln -sf vmlinux.symvers Module.symvers

# 5. Build pathmask.ko
cd /path/to/lkm-build-OP13/kernel
sh scripts/fetch-deps.sh
KDIR=/path/to/kernel-source make VER=local ARCH=arm64 CC=clang LLVM=1 LLVM_IAS=1

# 6. Verify
modinfo out/local/pathmask.ko | grep vermagic
llvm-readelf -SW out/local/pathmask.ko | grep __versions  # size must be non-zero
```

Package `kernel/out/local/pathmask.ko` with `tools/package_ksu.ps1` or
`tools/package_ksu.sh`. A `local` build has no inferred update channel; use the
device's actual KMI as `VER` if you want the matching standard update channel.

## Use Your Own Module

Replace `kernel/src/pathmask.c` and update `kernel/Makefile`.

Single source file:

```makefile
obj-m += mymod.o
```

Multiple source files:

```makefile
obj-m += mymod.o
mymod-y := mymod_main.o mymod_hook.o mymod_util.o
```

Then update the KernelSU template and packaging scripts if your output module is
not named `pathmask.ko`.
