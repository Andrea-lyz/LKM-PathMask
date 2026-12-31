# PathMask 2.9.6

## 简体中文

- **修复 ClockGuard 跨进程按线程时钟指纹（#43）**：在 `6.6.118-android15` 等已修补 GKI 内核上，原生 Linux 对跨进程 `MAKE_THREAD_CPUCLOCK` 的 4 个系统调用（`clock_gettime`、`clock_getres`、`timer_create`、`clock_nanosleep`）统一返回 `-EINVAL`；v2.9.5 中将其重定向到 `cg_sleeper` 且硬编码 `ti->native_ok` 为真，导致 `clock_gettime`/`timer_create`/`clock_nanosleep` 反常返回 `0`（与 `clock_getres` 矛盾）并向不同线程返回相同 `cg_sleeper` 时间戳。现改为在模块初始化阶段通过 `cg_probe_native_cross_proc_thread_ok()` 运行时探测原生支持并记录 `native_thread_clock=%d`，移除 `cg_posix_get_entry()` 中的 `cg_sleeper_clock()` 重定向，且在 `CG_DATA_NONE` 退出路径按 `regs_return_value(regs) == 0` 门控 `cg_freeze_dummy_probe()`——已修补内核上 4 个系统调用一致透传原生 `-EINVAL`，未修补内核上正常采样真实线程时钟并按 `(tid, perthread=1, start_time)` 独立冻结。
- **消除 PathMask 在 `__NR_truncate` 路径上的冗余 kretprobe 耗时指纹（#44）**：在未开启 `CONFIG_FUNCTION_TRACER` 的 GKI 内核上，同时挂载 VFS 查找钩子与 `inode_permission` kretprobe 会显著抬升 `truncate(<128B>)` 相对 `truncate("")` 的耗时比（实测由原生 `1.28–1.66x` 升至 `3.15–3.87x`，触发部分环境检测器告警）。现改为优先注册 `path_lookupat`、`do_filp_open` 与 `vfs_getattr`，当两者均已生效且 `write_op_policy != enoent` 时跳过冗余的 `inode_permission` 注册（降级模式与 `enoent` 策略仍保留注册），并在 `path_lookupat_entry()` 中对 `__NR_truncate` 提前返回 `1` 不再挂载退出 trampoline；同时使用 `inode_perm_registered` 保护统计与卸载路径，并在初始化回滚时释放 `pm_put_wq`。
- **QEMU 冒烟回归用例扩展（#43 / #44）**：`clockguard-smoke.c` 新增原生跨进程按线程时钟探测，同时校验已修补内核（4 个系统调用 `-EINVAL` 一致）与未修补内核（真实 `VIRT > 0` 与不同线程时间戳差异）；`tools/qemu-smoke/init` 新增默认模式跳过 `inode_permission` 断言、`vfs_lookup_hooks=0` 回退回归块，以及直接 `stat` 校验要求 `ENOENT`。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.6 / versionCode 66。

### 验证与升级

- 本版已通过全部 8 个 KMI（`android12-5.10` 至 `android17-6.18`）的 CI 与本地 DDK 编译（0 warning / 0 error）、全量仓库测试（Shell 打包与依赖检查、逐应用规则、`test-clockguard-hide.sh`、PowerShell 打包 15/15、WebUI 无头冒烟测试），以及 7 个 GKI KMI 的 QEMU 冒烟测试（`android12-5.10` 412/0，`android13-5.10` 至 `android16-6.12` 均 419/0）。
- 已在 OnePlus 13（`PJZ110`，`6.6.118-android15-8`，KernelSU）真机验证：`clockguard` 4 个跨进程线程时钟系统调用与原生内核完全一致，环境检测通过；`pathmask` 实测 `truncate` 耗时比从 `3.15–3.87x` 降至 `1.95–2.39x`（`vfs_hooks_active=2`、`missed=0`），检测通过且路径隐藏与 `/sys/module` 隐藏正常。
- 内核模块（`pathmask.ko` 与 `clockguard.ko`）均有改动，请完整更新模块并重启。与 2.9.5 配置完全兼容，无需迁移。

## English

- **Fix ClockGuard cross-process per-thread clock fingerprint (#43)**: on patched GKI kernels such as `6.6.118-android15`, native Linux rejects all four cross-process `MAKE_THREAD_CPUCLOCK` syscalls (`clock_gettime`, `clock_getres`, `timer_create`, `clock_nanosleep`) with `-EINVAL`. Redirecting matched per-thread reads to `cg_sleeper` and hardcoding `ti->native_ok` to `true` in v2.9.5 caused `clock_gettime`/`timer_create`/`clock_nanosleep` to return `0` (contradicting `clock_getres`) and leak identical `cg_sleeper` timestamps across distinct threads. ClockGuard now probes native support at init via `cg_probe_native_cross_proc_thread_ok()` (logged as `native_thread_clock=%d`), removes the `cg_sleeper_clock()` redirection from `cg_posix_get_entry()`, and gates `cg_freeze_dummy_probe()` on `regs_return_value(regs) == 0` in the `CG_DATA_NONE` exit path — preserving `-EINVAL` parity on patched kernels while sampling and freezing real per-thread clocks on unpatched kernels.
- **Skip redundant `inode_permission` hook and `__NR_truncate` exit trampoline in PathMask (#44)**: on GKI kernels without `CONFIG_FUNCTION_TRACER`, stacking `inode_permission` on top of the VFS lookup kretprobes pushed the `truncate(<128B>)` vs `truncate("")` timing ratio from `1.28–1.66x` (stock) up to `3.15–3.87x`, tripping timing-based environment probes. `pathmask_init()` now registers `path_lookupat`, `do_filp_open`, and `vfs_getattr` first, skips `inode_permission` whenever both VFS lookup hooks are active and `write_op_policy != enoent` (keeping it for fallback and `enoent` modes), and returns `1` early in `path_lookupat_entry()` for `__NR_truncate` so no return trampoline is armed. `pm_missed_total()` and `pathmask_exit()` are guarded by `inode_perm_registered`, and `pm_put_wq` is destroyed on init rollback paths.
- **Expanded QEMU smoke regression coverage (#43 / #44)**: `clockguard-smoke.c` probes native cross-process per-thread clock support and asserts both patched (`-EINVAL` parity across all four syscalls) and unpatched (real `VIRT > 0` and distinct per-thread timestamps) behavior; `tools/qemu-smoke/init` asserts `inode_permission` is skipped under `vfs_hooks_active=2`, adds a `vfs_lookup_hooks=0` fallback regression block, and requires `ENOENT` on direct `stat` checks.
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.6 / versionCode 66.

### Validation and upgrading

- Passed CI and local DDK builds for all 8 KMIs (`android12-5.10` through `android17-6.18`, 0 warnings / 0 errors), full repository test suites (shell build/packaging, per-app profiles, `test-clockguard-hide.sh`, PowerShell packaging 15/15, WebUI headless tests), and 7-KMI QEMU smoke tests (`android12-5.10`: 412/0; `android13-5.10` through `android16-6.12`: 419/0 each).
- Verified on a OnePlus 13 (`PJZ110`, `6.6.118-android15-8`, KernelSU): ClockGuard matches native kernel behavior across all four cross-process thread clock syscalls and passes environment checks; PathMask reduces the `truncate` timing ratio from `3.15–3.87x` to `1.95–2.39x` (`vfs_hooks_active=2`, `missed=0`) while preserving path hiding and `/sys/module` hiding.
- Both `pathmask.ko` and `clockguard.ko` changed, so flash the full module zip and reboot. Configurations from 2.9.5 require no migration.

# PathMask 2.9.5

## 简体中文

- **修复 `cg_sleeper` 永久 D 态引发的开机后无限重启（#40）**：`clockguard` 的 `cg_sleeper` 内核线程此前通过 `wait_event()` 永久处于 `TASK_UNINTERRUPTIBLE`（D 态）。全系列 GKI 内核（5.10–6.18）均开启 `CONFIG_DETECT_HUNG_TASK`，在启用 `hung_task_panic=1`、`llkd` 或 OEM D 态看门狗的设备上，开机加载模块约 1–2 分钟后必触发 `hung_task` 内核 panic 并反复重启；且因崩溃发生在 `boot_completed` 之后，KernelSU 的防卡米安全模式不会介入。现改为 `wait_event_idle()`（`TASK_IDLE`）：`khungtaskd` 与 `llkd` 均显式跳过该状态，不计入 load average，`kthread_stop()` 唤醒退出不受影响。
- **跨进程按线程时钟读取改为虚拟化返回**：freeze 模式下，命中目标的跨进程**按线程** CPU 时钟读取会在入口重定向到 `cg_sleeper` 的永不前进的进程时钟（与 `timer_create()` / `clock_nanosleep()` 已有的 `cg_sleeper_clock()` 虚拟化一致）；原生 `pid_for_clock()` 因 `same_thread_group` 限制对跨进程按线程读取返回 `-EINVAL`，此前该错误会直接穿透给调用方。按进程时钟读取保持原生路径（组长正常采样，非组长保留结构性的 `-EINVAL`）。
- **PathMask module notifier 注册与卸载加固**：仅在 `register_module_notifier` 与 `unregister_module_notifier` 两个符号同时解析成功时才注册 notifier，避免半解析导致卸载或初始化回滚时在 `module_notify_list` 留下悬空指针（UAF）；卸载路径的 `WARN_ON` 改为记录日志并清理状态的辅助函数，失败不再能在 `panic_on_warn` 内核上直接 panic。
- **原子上下文用户拷贝加固**：`getdents_exit()` 与 `sys_openat2_entry()` 在 kretprobe 原子上下文中改用 `access_ok` + `pagefault_disable()` + `raw_copy_from_user/to_user()`（与 `clockguard.c` 一致）；`clockguard_hide_sysfs=1` 默认开启后所有 App 的 `/sys/module` 列表都会经过 `getdents_exit()`，开启 `CONFIG_DEBUG_ATOMIC_SLEEP` 的内核不再报告 `sleeping function called from invalid context`。
- **`service.sh` 失败保护前置**：开机 fail guard 现在在加载伴随模块（`clockguard.ko` / `procguard.ko`）**之前**评估，且伴随模块的加载失败同样计入连续失败计数——某个伴随模块每个开机都失败时会最终停止加载，而不是每次开机无限重试；WebUI 热重载（`PATHMASK_RESET_FAIL_GUARD=1`）仍是恢复途径。
- **QEMU 冒烟回归断言**：`tools/qemu-smoke/init` 新增断言，通过 `/proc/*/comm` 找到 `cg_sleeper` 并确认 `/proc/<pid>/status` 显示 `I (idle)` 而非 `D`，未来回归到普通 `wait_event()` 会立即导致测试失败。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.5 / versionCode 65。

### 验证与升级

- 本版已通过全部 8 个 KMI（`android12-5.10` 至 `android17-6.18`）的 DDK 编译（0 warning / 0 error）、本地 Shell 回归测试（打包工具、逐应用规则、`test-clockguard-hide.sh` 10/10、fail-guard 场景 12/12），以及 QEMU 冒烟测试：7 个 GKI KMI 与一加 13 实机 boot 镜像（`boot_a.img`，`6.6.127-android15` GKI，LZ4 解压后）均 **411 项通过 / 0 失败**（`android12-5.10` 为 404/0，含 7 项既有 skip）。
- 尚未在真机刷入确认；建议更新后重启并观察开机 2 分钟以上是否稳定（若 2.9.4 在你的设备上复现无限重启，本版已根除该原因）。内核模块（`pathmask.ko` 与 `clockguard.ko`）均有改动，请完整更新模块并重启。与 2.9.4 配置兼容，无需迁移。

## English

- **Fix infinite reboot loop caused by `cg_sleeper` staying in D state (#40)**: ClockGuard's `cg_sleeper` kthread previously slept in `TASK_UNINTERRUPTIBLE` (D state) via `wait_event()`. All GKI kernels (5.10–6.18) ship with `CONFIG_DETECT_HUNG_TASK=y`; on devices with `hung_task_panic=1`, `llkd`, or an OEM D-state watchdog enabled, loading the module panicked with `hung_task` roughly 1–2 minutes after boot and reboot-looped — and because the crash happens after `boot_completed`, KernelSU's safe mode never engages. It now parks via `wait_event_idle()` (`TASK_IDLE`): both `khungtaskd` and `llkd` explicitly skip that state, it is excluded from load average, and `kthread_stop()` still wakes it for exit.
- **Virtualize matched cross-process per-thread clock reads**: in freeze mode, cross-process *per-thread* CPU clock reads from matched targets are redirected at entry to the sleeper kthread's never-advancing process clock (the same `cg_sleeper_clock()` virtualization `timer_create()` / `clock_nanosleep()` already use). Native `pid_for_clock()` rejects cross-process per-thread reads with `-EINVAL` (same_thread_group requirement) and the error used to pass straight through to the caller. Process-clock reads keep the native path: leaders sample fine and non-leaders keep their structural `-EINVAL`.
- **Harden PathMask module notifier registration and teardown**: the notifier is registered only when both `register_module_notifier` and `unregister_module_notifier` resolve — a half-resolved pair would leave a dangling entry on `module_notify_list` after rmmod or an init rollback. The `WARN_ON()` unregister calls are replaced with a helper that logs and clears state, so a failure can no longer panic `panic_on_warn` kernels during rollback or rmmod.
- **Atomic-context user copies hardened**: `getdents_exit()` and `sys_openat2_entry()` now use `access_ok()` + `pagefault_disable()` + `raw_copy_from/to_user()` inside kretprobe atomic context, matching `clockguard.c`. With `clockguard_hide_sysfs=1` routing all app `/sys/module` listings through `getdents_exit()`, `CONFIG_DEBUG_ATOMIC_SLEEP` kernels no longer report `sleeping function called from invalid context`.
- **`service.sh` fail guard evaluated earlier**: the boot fail guard is now evaluated *before* any companion insmod (`clockguard.ko` / `procguard.ko`), and companion load failures feed the same consecutive-failure counter — a companion that fails on every boot eventually stops being loaded instead of being retried forever. WebUI hot reload (`PATHMASK_RESET_FAIL_GUARD=1`) remains the recovery path.
- **QEMU smoke regression assertion**: `tools/qemu-smoke/init` now locates `cg_sleeper` via `/proc/*/comm` and asserts `/proc/<pid>/status` reports `I (idle)` rather than `D`, so any future regression back to plain `wait_event()` fails the suite immediately.
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.5 / versionCode 65.

### Validation and upgrading

- Passed DDK builds for all 8 KMIs (`android12-5.10` through `android17-6.18`) with 0 warnings / 0 errors, local shell regression suites (packaging tools, per-app profiles, `test-clockguard-hide.sh` 10/10, fail-guard scenarios 12/12), and QEMU smoke tests: 7 GKI KMIs plus a OnePlus 13 stock boot image (`boot_a.img`, `6.6.127-android15` GKI, LZ4-decompressed) all pass **411/0** (`android12-5.10`: 404/0 with 7 pre-existing skips).
- Not yet confirmed on a physical device; after updating, reboot and watch for stability beyond the first 2 minutes (if 2.9.4 reboot-looped on your device, this release removes the root cause). Both `pathmask.ko` and `clockguard.ko` changed, so flash the full module zip and reboot. Configurations from 2.9.4 require no migration.

# PathMask 2.9.4

## 简体中文

- **修复逐应用黑名单开机只加载部分规则的竞态（#38）**：此前 `service.sh` 在 `rule_mode=deny` 开机等待期间只要 `APP_PROFILE_COUNT > 0` 就会立即跳出循环并提交规则；当 `/storage/emulated/0`（FUSE）在 `pm_compile_app_profiles` 扫描中途才完成挂载，或配置中同时存在早/晚就绪路径时，前半段或晚挂载规则会被静默丢弃。现在 `app-profiles.sh` 在 `check_mode=2` 中统计缺失字面量路径、未满足的 `any:<group>:` 分组以及单次扫描内的通配符命中/未命中分裂（`APP_PROFILE_MISSING_COUNT`），`service.sh` 会等到全部目标就绪或 `WAIT_DEADLINE` 超时后再加载（超时临界点发生中途挂载时追加一次重编译兜底），同时在 `boot_state` 中记录 `waiting-packages` / `waiting-targets`、`skipped-targets-missing` 与 `profile_missing=`，WebUI 主页同步展示中英文告警。
- **ClockGuard 防检测加固与 sysfs 默认隐藏（#37）**：针对普通 App 检测视角加固跨进程 CPU 时钟路径，排除 App / isolated / 同 UID 自造目标，新增跨进程线程 `timer` 与 `clock_nanosleep` 虚拟化，保护活目标槽位不被 LRU 淘汰，收敛 block/syscall 错误码并移除跨时钟数值钳位；默认通过独立的 PathMask `app_hide_path` 规则向应用隐藏 `/sys/module/clockguard` 与 `/sys/module/pathmask`（含 module notifier 自动清理与降级显式报告）。
- **ClockGuard 命中诊断日志与新装默认值更新（#37）**：新增默认关闭的 `hit_log` / `hit_log_seq`（匹配/未匹配独立限频）；新安装默认 `deny_mode` 调整为 `einval`，默认 `target_comms` 扩展增加 `sui,daemon,busybox`（既有设备的持久化配置不会被自动覆盖）。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.4 / versionCode 64。

### 验证与升级

- 本版已通过本地与 CI 全量测试：Shell 打包与依赖检查、`test-clockguard-hide.sh`、逐应用规则回归测试（含 6 项开机等待与中途挂载竞态用例）、PowerShell 打包测试（15/15）、WebUI 无头冒烟测试（69/69）与 i18n 翻译覆盖（834 条）；CI 覆盖全部 8 个 KMI（`android12-5.10` 至 `android17-6.18`）的编译与 ZIP 打包。
- 已在 OnePlus 13（`android15-6.6`，KernelSU）真机刷入并重启验证：开机解锁后 4/4 条 `/storage/emulated/0/...` 逐应用规则全部提交生效（4 个目标 UID 均返回 `ENOENT`，对照 UID 正常可见），`clockguard`（`posix_cpu` 7 hooks）与 `app_hide_path`（`/sys/module/clockguard,/sys/module/pathmask`）均正常生效且 `missed=0`。
- 内核模块（`pathmask.ko` 与 `clockguard.ko`）均有改动，请完整更新模块并重启。与 2.9.3 配置兼容，无需迁移。

## English

- **Fix boot-time race dropping part of per-app blacklist rules (#38)**: previously `service.sh` broke out of the boot wait loop in `rule_mode=deny` as soon as `APP_PROFILE_COUNT > 0`. When `/storage/emulated/0` (FUSE) finished mounting mid-pass during `pm_compile_app_profiles`, or when early and late paths were mixed in `app_profiles.conf`, earlier or late-mounted rules were silently omitted. `app-profiles.sh` now tracks missing literal paths, unsatisfied `any:<group>:` groups, and mid-pass wildcard hit/miss splits in `APP_PROFILE_MISSING_COUNT`; `service.sh` keeps waiting until all targets resolve or `WAIT_DEADLINE` expires (with a final recompile pass on deadline-edge partial compiles), writes `waiting-packages` / `waiting-targets` / `skipped-targets-missing` / `profile_missing=` to `boot_state`, and the WebUI surfaces missing-at-load warnings on the home page.
- **ClockGuard anti-detection hardening and default sysfs hiding (#37)**: hardens cross-process CPU clock hooks against unprivileged probes by excluding app / isolated / same-UID targets, adding cross-process thread timer and `clock_nanosleep` virtualization, preventing live target slots from LRU eviction, converging block/syscall error behavior, and removing cross-clock clamping; hides `/sys/module/clockguard` and `/sys/module/pathmask` from apps by default through independent PathMask `app_hide_path` rules with module-notifier cleanup and explicit degraded reporting.
- **ClockGuard hit diagnostics and updated defaults for fresh installs (#37)**: adds opt-in `hit_log` / `hit_log_seq` diagnostics with separate matched/unmatched rate limits; fresh installs now default `deny_mode` to `einval` and extend `target_comms` with `sui,daemon,busybox` (existing persisted configs are preserved untouched).
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.4 / versionCode 64.

### Validation and upgrading

- Passed full local and CI verification: shell build/packaging tests, `test-clockguard-hide.sh`, per-app profile tests (including 6 new boot-wait and mid-pass mount race cases), PowerShell packaging tests (15/15), WebUI headless smoke tests (69/69), and i18n coverage (834 entries); CI builds and packages all 8 KMIs (`android12-5.10` through `android17-6.18`).
- Verified after flashing and rebooting on a OnePlus 13 (`android15-6.6`, KernelSU): all 4/4 `/storage/emulated/0/...` per-app rules committed and enforced on unlock (all 4 target UIDs receive `ENOENT`, control UID still sees the directory), `clockguard` (`posix_cpu`, 7 hooks) and `app_hide_path` (`/sys/module/clockguard,/sys/module/pathmask`) active with `missed=0`.
- Both `pathmask.ko` and `clockguard.ko` changed, so flash the full module zip and reboot. Configurations from 2.9.3 require no migration.

# PathMask 2.9.3

## 简体中文

- **无法解析的路径不再导致整批回滚（#24 / #35）**：内核解析逐应用路径返回 `-ENOENT` / `-ENOTDIR` 时（例如 KernelSU 仅向 root 提供的 `/system/bin/su`），该路径会被跳过，其余路径照常提交；其他错误仍会作废整批。`app-profiles.sh` 在日志、`boot_state`（`profile_skipped=`）中记录被跳过的路径与 UID，WebUI 在应用结果、主页状态和详情页"内核已跳过"标记中列出。脚本搭配旧版内核模块时仍整批中止，但会指明是哪条路径、哪个 UID。
- **配置文件容错与精确报错（#35）**：不属于任何 `app` / `uid` 条目的 `path` 行和同一条目内的重复路径改为忽略并给出带行号的警告，其余规则照常加载，下次"应用到模块"时写回干净的文件。真正格式错误的行仍会拒绝整个文件，但报错为 `invalid app profile configuration: line N: <原因>: <内容>`，并在主页、日志与诊断中显示。
- **按路径批量设置（#35）**：WebUI 解析配置的规则与 `service.sh` 对齐（含行尾 `\r`、孤立行、重复路径），不再因读取失败让"批量写入草稿"与"应用到模块"一直禁用；按钮无法执行时会说明缺少什么。
- **删除已应用的路径（#35）**：批量页中仅从本次批量列表移除路径的"删"改名为"移出"，并新增"选中包含这些路径的目标"；同一 UID 同时存在应用规则和 UID 规则时，详情页提示该路径"也在其他规则中生效"。
- **行为变化**：没有任何路径的应用 / UID 规则（例如删光路径后留下的 `app <user> <pkg> 1 1`）在应用时会从 `app_profiles.conf` 中删除；路径若在稍后才出现（如延迟挂载的存储），需要重新应用一次。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.3 / versionCode 63。

### 验证与升级

- 本版已通过本地 WebUI 无头冒烟测试（68/68）、i18n 翻译覆盖（810 条）与逐应用规则 Shell 回归测试（67 项，含模拟内核跳过 / 旧内核 / 其他错误 / 回执不符等用例）；CI 覆盖全部 8 个 KMI（`android12-5.10` 至 `android17-6.18`）的编译与 ZIP 打包。
- 已在 OnePlus 13（`android15-6.6`，KernelSU）真机验证：含 `/system/bin/su` 的规则被内核跳过且其余路径生效、旧内核模块下的精确报错、孤立 / 重复 / 错误行的处理、对普通应用按路径批量写入并应用、删除已应用路径，以及无路径条目的清理。
- 内核模块有改动（逐应用路径事务的跳过逻辑），请完整更新模块。与 2.9.2 配置兼容，无需迁移。

## English

- **An unresolvable path no longer rolls back the whole batch (#24 / #35)**: when the kernel cannot resolve a per-app path (`-ENOENT` / `-ENOTDIR`, e.g. `/system/bin/su`, which KernelSU only provides to root), that path is skipped and the rest are committed; any other error still voids the batch. `app-profiles.sh` records skipped paths and UIDs in the log and `boot_state` (`profile_skipped=`), and the WebUI lists them in the apply result, the home status and a "Skipped by kernel" badge in the detail editor. With an older kernel module the scripts still abort the whole batch, but name the rejected path and UID.
- **Tolerant config loading with precise errors (#35)**: `path` lines that belong to no `app` / `uid` entry and repeated paths within one entry are ignored with a line-numbered warning, the remaining rules load, and the next "Apply to module" writes a clean file. Genuinely malformed lines still reject the file, now reported as `invalid app profile configuration: line N: <reason>: <line>` on the home page, in logs and in diagnostics.
- **Batch-by-path (#35)**: the WebUI parses the config with the same rules as `service.sh` (trailing `\r`, orphan lines, repeated paths), so a read failure no longer leaves "Write batch draft" and "Apply to module" disabled; the button explains what is missing when it cannot run.
- **Removing applied paths (#35)**: on the batch page, "删", which only dropped a path from the batch list, is now "Drop", with a new "select targets containing these paths" action; when one UID has both an app rule and a UID rule, the detail editor flags paths that are also active in the other rule.
- **Behaviour change**: app / UID rules without any path (such as an `app <user> <pkg> 1 1` left after deleting every path) are removed from `app_profiles.conf` on apply; a path that only appears later (e.g. late-mounted storage) needs another apply.
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.3 / versionCode 63.

### Validation and upgrading

- Local verification passed for WebUI headless smoke tests (68/68), i18n coverage (810 entries), and per-app profile shell tests (67 cases, including mocked kernel skip / old kernel / other error / receipt mismatch); CI builds and packages all 8 KMIs (`android12-5.10` through `android17-6.18`).
- Verified on a OnePlus 13 (`android15-6.6`, KernelSU): a rule containing `/system/bin/su` is skipped by the kernel while the other paths take effect, precise errors with the older kernel module, handling of orphan / repeated / malformed lines, batch-by-path write and apply for an ordinary app, deleting applied paths, and pruning pathless entries.
- The kernel module changed (skip handling in the per-app path transaction), so update the whole module. Configurations from 2.9.2 require no migration.

# PathMask 2.9.2

## 简体中文

- **共享 UID 应用的逐应用规则（#24 / #32）**：通过 `sharedUserId` 与其他应用共用 UID 的应用无法按应用单独隐藏，此前应用规则时只报 `cannot verify UID ownership` 并整批回滚。现在 `app-profiles.sh` 分别报告"未安装""与哪些应用共用 UID""不是普通应用 UID""包管理器查询失败"等原因，并提示改用手动黑名单 UID 规则；`app` 行遇到共享 UID 仍会拒绝，不会被静默放行。
- **WebUI 一键转换为 UID 规则（#32）**：应用到模块前检测已启用的共享 UID 应用规则，弹窗列出共用该 UID 的应用，可一键将路径与开关合并进 `uid:<UID>` 规则后继续应用；后端拒绝原因也会以中英文可读提示展示。
- **旧版黑名单迁移（#32）**：从 v2.8.x 自动迁移时，共享 UID 的应用改为生成去重后的 `uid <UID>` 规则并在迁移报告中标注 `shared-uid`，不再静默跳过。
- **诊断新增包管理器查询（#32）**：诊断"关键事实"显示 `cmd package list packages -U` 是否成功、返回记录数及失败原因（含 `pm` 回退），并列出仍以应用规则配置的共享 UID 应用。
- **保存草稿与删除 UID 的操作反馈（#33）**：保存草稿后弹出提示并可直接跳转"应用到模块"，按钮变为"已保存"；状态行区分"有未保存的更改 / 已保存草稿（未应用）/ 已应用到模块"；"撤销更改"仅在有改动时可用。"删除此 UID"先确认，删除后自动展开并定位到手动 UID 列表中的该行（删除线 + "待删除"标记），提示条提供"撤销"。
- **行为变化**：未启用且没有路径的空应用草稿在应用时会从 `app_profiles.conf` 中删除，不再写入 `app <user> <pkg> 0 0` 占位行。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.2 / versionCode 62。

### 验证与升级

- 本版已通过本地 WebUI 无头冒烟测试（62/62）、i18n 翻译覆盖（774 条）与逐应用规则 Shell 回归测试（52 项，含共享 UID / 未安装 / 越界 / 包列表为空等用例）；CI 覆盖全部 8 个 KMI（`android12-5.10` 至 `android17-6.18`）的编译与 ZIP 打包。
- 已在 OnePlus 13（`android15-6.6`，KernelSU）真机验证：设备自带 awk 下的 UID 解析、共享 UID 应用转换为 UID 规则并由内核确认生效、保存草稿 / 撤销 / 删除 UID 的反馈，以及诊断中的包管理器查询。
- 本版仅改动 WebUI 与 Shell 脚本，内核模块代码与 2.9.1 相同；与 2.9.1 配置完全兼容，无需额外迁移。

## English

- **Per-app rules for shared-UID packages (#24 / #32)**: packages that share a UID via `sharedUserId` cannot be hidden individually; applying such a rule used to fail with an opaque `cannot verify UID ownership` and roll back the whole batch. `app-profiles.sh` now reports the actual reason (not installed, which packages share the UID, not an ordinary app UID, package-manager query failed) and suggests a manual blacklist UID rule; `app` lines with a shared UID are still refused rather than silently applied.
- **One-tap conversion to UID rules in the WebUI (#32)**: before applying, enabled per-app rules whose UID is shared trigger a dialog listing the co-owning packages, with an option to merge the paths and switches into a `uid:<UID>` rule and continue; backend rejections are shown as readable zh/en messages.
- **Legacy blacklist migration (#32)**: during automatic v2.8.x migration, shared-UID packages now become one deduplicated `uid <UID>` rule, reported as `shared-uid`, instead of being silently skipped.
- **Package-manager check in diagnostics (#32)**: the diagnostics "Key facts" show whether `cmd package list packages -U` succeeds, how many records it returned and why it failed (with the `pm` fallback), and list shared-UID packages still configured as app rules.
- **Feedback for saving drafts and removing UIDs (#33)**: saving a draft shows a toast with a shortcut to "Apply to module" and turns the button into "Saved"; the status line distinguishes unsaved changes / saved draft (not applied) / applied to module; "Revert changes" is only enabled when there is something to revert. "Remove this UID" now asks for confirmation, then expands and focuses the row in the manual UID list (struck through with a "pending removal" badge), with an Undo action in the toast.
- **Behaviour change**: a disabled app draft with no paths is now removed from `app_profiles.conf` on apply instead of being written as an `app <user> <pkg> 0 0` placeholder.
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.2 / versionCode 62.

### Validation and upgrading

- Local verification passed for WebUI headless smoke tests (62/62), i18n coverage (774 entries), and per-app profile shell tests (52 cases, including shared-UID, not-installed, out-of-range, and empty-inventory cases); CI builds and packages all 8 KMIs (`android12-5.10` through `android17-6.18`).
- Verified on a OnePlus 13 (`android15-6.6`, KernelSU): UID resolution with the device's own awk, converting a shared-UID app rule into a UID rule confirmed by the kernel, draft save / revert / UID removal feedback, and the diagnostics package-manager check.
- This release only changes the WebUI and shell scripts; the kernel module code is identical to 2.9.1. Configurations from 2.9.1 require no migration.

# PathMask 2.9.1

## 简体中文

- **VFS 内部路径拦截与热路径加固（#28）**：读/打开路径拦截迁移到内核内部 VFS 边界（`path_lookupat` + `do_filp_open`），生效时自动替代 7 个传统 `__arm64_sys_*` 读/打开探针（`vfs_hooks_active=2`），符号不可解析时自动回退；结合 128 位 RCU 安全 Bloom 过滤器、排序 UID 二分查找、父目录 `getdents64` 过滤、entry 未命中跳过 return trampoline，以及 `0600`/`0400` sysfs 权限与 `vfs_hooks_active`/`missed` 诊断指标。
- **ClockGuard 内部 `posix_cpu_*` 拦截后端（#28）**：新增直接挂钩 `posix_cpu_clock_get`、`posix_cpu_clock_getres` 与 `posix_cpu_timer_create`（不可用时回退 syscall 探针），在内核态直接读写 `timespec64` 并消除 `CLOCK_MONOTONIC` / `CLOCK_REALTIME` 热路径开销；新增只读 sysfs 参数 `hook_backend`（`posix_cpu` / `syscall` / `none`）并在 WebUI 主页与诊断报告展示。
- **修复 Android 16 FUSE / `Android/data` 逐应用规则提交返回 `EOPNOTSUPP`（#29 / #30）**：允许尚未物化 inode（`i_ino == 0`、`inode_ok = false`）的逐应用目标降级走路径匹配钩子（与旧版共享路径一致），同步维护 `pm_has_path_only_targets` 的 RCU 宽进严出标记使其同时覆盖 VFS 后端与 syscall 回退路径；统一规范化非根目录尾部 `/`，在内核拒收报错中附带具体路径，并在 WebUI 提交失败时自动回滚恢复磁盘配置。
- **修复临时目录残留与 WebUI 诊断误判（#29 / #30）**：修复 `service.sh` 编译重试时残留 `.profile-build.*` 目录并补充 `HUP`/`INT`/`TERM` 清理 trap 与开机清扫残留目录；收紧 `summarizeDmesg()` 以排除无关 F2FS / `ext4` / `/system_dlkm/` / 其他模块日志误判，并将 `abogki` 内核提示修正为通用的 `OEM GKI (OGKI)`。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.1 / versionCode 61。

### 验证与升级

- 本版已通过本地 WebUI 无头冒烟测试（58/58）、i18n 翻译覆盖（739 条）、Shell/PowerShell 打包与逐应用规则回归测试；合并前各 KMI 内核代码已在 PR #28 的 7 路 DDK + QEMU 冒烟测试（`android13-5.10` 至 `android16-6.12` 72/72、`android12-5.10` 65/65）及 OnePlus 13 真机上验证，并由 CI 覆盖全部 8 个 KMI（`android12-5.10` 至 `android17-6.18`）的编译与 ZIP 打包。
- 安装与设备 KMI 匹配的 KernelSU ZIP；与 2.9.0 配置完全兼容，无需额外迁移。

## English

- **Internal VFS path interception and hot-path hardening (#28)**: moved read/open path interception onto internal VFS boundaries (`path_lookupat` + `do_filp_open`), automatically superseding the 7 legacy `__arm64_sys_*` read/open probes when active (`vfs_hooks_active=2`) with automatic fallback; added RCU-safe 128-bit Bloom filters, binary search over sorted UIDs, parent-directory `getdents64` filtering, return-trampoline skips on entry misses, `0600`/`0400` sysfs permissions, and `vfs_hooks_active`/`missed` diagnostics.
- **ClockGuard internal `posix_cpu_*` backend (#28)**: hooks `posix_cpu_clock_get`, `posix_cpu_clock_getres`, and `posix_cpu_timer_create` directly (with syscall fallback) to eliminate overhead on `CLOCK_MONOTONIC`/`CLOCK_REALTIME` hot paths, and exposes read-only `hook_backend` (`posix_cpu`/`syscall`/`none`) in WebUI stats and diagnostics.
- **Fixed `-EOPNOTSUPP` on Android 16 FUSE / `Android/data` per-app rules (#29 / #30)**: `pm_add_app_target()` now allows unmaterialised FUSE inodes (`i_ino == 0`) to fall back to path-matching hooks just like legacy `target_paths`, updating `pm_has_path_only_targets` across RCU publications so both VFS and syscall backends cover them; normalized trailing slashes across kernel, `app-profiles.sh`, and WebUI, added the rejected path to failure messages, and rolled back runtime rules on failed staged applies.
- **Fixed `.profile-build.*` temp directory leaks and dmesg diagnostic false positives (#29 / #30)**: cleaned up prior `.profile-build.*` workspaces across compile retries, added `HUP`/`INT`/`TERM` traps and boot-time stale staging sweeps, filtered unrelated F2FS/`ext4`/`/system_dlkm/`/other-module lines out of CRC/loader error counts, and changed the `abogki` hint label to generic `OEM GKI (OGKI)`.
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.1 / versionCode 61.

### Validation and upgrading

- Local verification passed for WebUI headless smoke tests (58/58), i18n coverage (739 entries), packaging scripts, and per-app profile tests; pre-merge kernel builds and QEMU smoke suites (`android13-5.10`–`android16-6.12` 72/72, `android12-5.10` 65/65) plus live OnePlus 13 verification passed for the VFS/ClockGuard backend changes, and CI builds and packages all 8 KMIs (`android12-5.10` through `android17-6.18`).
- Install the KernelSU ZIP matching your device KMI; configurations from 2.9.0 require no migration.

# PathMask 2.9.0

## 简体中文

- **两级符号解析与 `kretprobe` 兼容回退（#24）**：升级 KallRecon 至上游提交 [60df897e](https://github.com/Dere3046/KallRecon/commit/60df897e8d09a9b616637f6d101126f71e199f33)，并将符号解析抽象为共享的 `auto` / `kallrecon` / `probe` 三模式（`ksu-module/symres.conf` 默认 `auto`）。KallRecon 失败时不再直接拒绝加载，而是自动回退到 `register_kretprobe(..., KPROBE_FLAG_DISABLED)`，不新增 `register_kprobe` 导入，同时用 `sprint_symbol()` 校验函数入口；只读 sysfs 参数 `symres`、`symres_method`、`kallrecon_status` 暴露解析方式与状态。
- **修复 WebUI 诊断误判与 `service.sh` 错误记录**：`service.sh` 捕获 `insmod` stderr 写入 `load_fail_reason`；WebUI 诊断页根据 `dmesg` 与 `failReason` 区分 KMI/CRC 拒绝与 `kallsyms` 初始化失败，不再误报“KMI / OEM 内核 CRC 不兼容”，并在关键事实段展示当前符号解析方式。
- **ClockGuard 跨进程 CPU 时钟防护（`clockguard.ko`）**：新增可选伴生模块与 WebUI 主页概览/控制，支持 `freeze`（默认，仅冻结目标进程快照 `dt=0`）与 `block` 双模式、`eperm`/`einval` 拒绝语义、`apps`/`deny` 作用域及 `block_cross_proc` 热开关；同步修复 `clockguard.c` 在 KallRecon 失败时调用空指针 `kallrecon_klp` 导致的内核 panic，使其同样享受 `symres` 自动回退。
- **逐应用隐藏规则与 V2 Liquid Glass WebUI**：黑名单模式改由 `app_profiles.conf` 按应用（含普通应用直接 UID、多用户 UID 与路径通配/前缀 `???`/`dir:`/`any:`）独立管理路径并经 RCU 快照原子提交内核；WebUI 升级为半透明液态玻璃风格，支持按路径批量编辑、过时配置一键清理（含自动备份/撤销）、独立状态与诊断历史，以及无头冒烟与翻译全覆盖测试门禁。
- **独立规则模式与 v2.8.x 自动迁移**：`deny`（黑名单）、`global`（全局）与 `allow`（白名单）各自保存独立的路径与 `hide_dirents` 配置并支持热重载确认；首次从 v2.8.x 升级启动时自动迁移旧黑名单/全局/白名单配置并生成一次性迁移提示。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.9.0 / versionCode 60。

### 验证与升级

- 本地 DDK 容器编译覆盖 `android12-5.10` 至 `android16-6.12` 共 7 个 KMI（确认 `pathmask.ko` 与 `clockguard.ko` 均无 `register_kprobe` 导入），并在 QEMU 上完成全部 7 个 GKI 内核的 `symres=auto` 与 `5.10` / `6.1` / `6.12` 的 `symres=probe` / 非法参数拒绝冒烟测试。
- 已在 OnePlus 13（`6.6.118-android15-8-abogki`）真机实测 `symres=auto`（KallRecon `60df897e`，恢复 110,538 个符号）、`symres.conf=probe` 强制回退、`symres=bogus` 参数拒绝以及逐应用规则提交与 ClockGuard `freeze` 模式。
- 项目 CI 覆盖 Android 12 / 5.10 至 Android 17 / 6.18 共 8 个 KMI、WebUI 无头测试/翻译覆盖与打包/升级迁移回归测试。
- 安装与设备 KMI 匹配的 KernelSU ZIP。从 v2.8.x 升级的设备会在首次开机时自动迁移现有配置并保留旧文件备份；本版新增 `symres.conf`（默认 `auto`），无需手动迁移。

## English

- **Two-tier symbol resolution with `kretprobe` fallback (#24)**: bumped KallRecon to upstream [60df897e](https://github.com/Dere3046/KallRecon/commit/60df897e8d09a9b616637f6d101126f71e199f33) and introduced shared `symres=auto|kallrecon|probe` resolution (`ksu-module/symres.conf`, default `auto`). When KallRecon recovery fails in `auto` mode, modules warn and fall back to `register_kretprobe(..., KPROBE_FLAG_DISABLED)` without importing `register_kprobe`, verifying resolved entry points via `sprint_symbol()` and exposing `symres`, `symres_method`, and `kallrecon_status` over sysfs.
- **Fixed WebUI diagnostic misdiagnosis and `service.sh` error capture**: `service.sh` now captures `insmod` stderr into `load_fail_reason`, and the WebUI diagnostic verdict distinguishes `kallsyms` init failures from actual KMI/CRC rejections while surfacing active symbol-resolution details under Key facts.
- **ClockGuard cross-process POSIX CPU clock guard (`clockguard.ko`)**: added an optional companion module with WebUI home overview and controls supporting `freeze` (default, targeted snapshot `dt=0`) and `block` modes, `eperm`/`einval` responses, `apps`/`deny` scopes, and live `block_cross_proc` toggling; also fixed a NULL-pointer dereference in `clockguard.c` when KallRecon failed so it shares the two-tier `symres` fallback.
- **Per-app hide rules and V2 Liquid Glass WebUI**: denylist mode now manages per-app and direct ordinary-UID rules in `app_profiles.conf` (including `???`/`dir:`/`any:` expansion) published via RCU snapshots; refreshed the WebUI with batch-by-path editing, one-click stale config pruning with backup/undo, and a headless smoke + i18n test suite.
- **Decoupled rule modes and automatic v2.8.x upgrade migration**: `deny`, `global`, and `allow` modes store independent path lists and `hide_dirents` settings with reload receipts, and first boot after upgrading from v2.8.x automatically migrates existing configs into the new layout.
- **Version synchronization**: module metadata, WebUI, and all eight update manifests use 2.9.0 / versionCode 60.

### Validation and upgrading

- Local DDK builds passed across seven KMIs (`android12-5.10` through `android16-6.12`) with zero `register_kprobe` imports in `pathmask.ko` or `clockguard.ko`, and QEMU smoke tests passed across all seven GKI kernels for `symres=auto` plus `symres=probe` and invalid-parameter rejection on `5.10`, `6.1`, and `6.12`.
- Live device verification on OnePlus 13 (`6.6.118-android15-8-abogki`) confirmed `symres=auto` (`110,538` symbols via KallRecon `60df897e`), `symres.conf=probe` fallback, `symres=bogus` rejection, per-app profile commits, and ClockGuard `freeze` mode.
- CI covers eight KMIs from Android 12 / 5.10 through Android 17 / 6.18, headless WebUI/i18n checks, and packaging/migration regression tests.
- Install the KernelSU ZIP matching your device KMI. Existing v2.8.x setups auto-migrate on first boot while preserving legacy config backups; `symres.conf` defaults to `auto` with no manual migration required.

# PathMask 2.8.3

## 简体中文

- **修复部分自编译 5.15 内核上的模块加载失败**：KallRecon 默认仅向 `kallsyms_token_table` 前方扫描 4 MiB；issue #14 的 Xiaomi 13 Pro 内核中，真实的 `kallsyms_offsets` 位于前方约 5.81 MiB。PathMask 现在仅在首次扫描报告未找到 offsets 时，使用上游新接口扩大到 32 MiB 重试。常规内核继续使用原来的默认窗口。
- **更新 KallRecon**：固定到上游提交 [138799cc](https://github.com/Dere3046/KallRecon/commit/138799cc0be387db12941d2296f49636ec192ee5)。它提供可配置的扫描窗口、失败原因和重试支持；PathMask 不再需要临时测试补丁。
- **版本同步**：模块、WebUI 和八份更新清单统一到 2.8.3 / versionCode 59。

### 验证与升级

- 报告者在 Xiaomi 13 Pro（5.15.220-ChirunoNeko-261001）上验证了扩大扫描窗口的测试构建：恢复了 208,644 个符号，VFS helper 和钩子成功注册，模块已加载。正式版改用上游接口按失败原因重试；这一路径仍需安装 2.8.3 后验证。
- CI 构建覆盖 Android 12 / 5.10 至 Android 17 / 6.18 共八个 KMI，并检查依赖固定、打包和发布说明。
- 安装与设备 KMI 匹配的 KernelSU ZIP。配置格式和默认值不变，无需迁移。
- 感谢 [@Dere3046](https://github.com/Dere3046) 的上游修复，以及 issue #14 报告者提供内核镜像和设备验证。

## English

- **Fixed loading on some custom 5.15 kernels**: KallRecon normally scans only 4 MiB behind `kallsyms_token_table`. On the Xiaomi 13 Pro kernel from issue #14, the real `kallsyms_offsets` table is about 5.81 MiB behind it. PathMask now retries with a 32 MiB window only when the first attempt reports that offsets were not found. Other kernels retain the default scan.
- **Updated KallRecon**: pinned to upstream commit [138799cc](https://github.com/Dere3046/KallRecon/commit/138799cc0be387db12941d2296f49636ec192ee5), which adds configurable scan windows, failure reasons, and retry support. The temporary test patch is no longer needed.
- **Version synchronization**: module metadata, WebUI and all eight update manifests use 2.8.3 / versionCode 59.

### Validation and upgrading

- The reporter validated a test build with an enlarged scan window on a Xiaomi 13 Pro (5.15.220-ChirunoNeko-261001): all 208,644 symbols were recovered, VFS helpers and hooks registered, and the module loaded. The release uses the new upstream API to retry on that failure; installation of 2.8.3 is still needed to validate that exact build on the device.
- CI builds eight KMIs from Android 12 / 5.10 through Android 17 / 6.18 and checks dependency pinning, packaging, and release notes.
- Install the KernelSU ZIP matching your KMI. Config formats and defaults are unchanged; no migration is required.
- Thanks to [@Dere3046](https://github.com/Dere3046) for the upstream fix and to the issue #14 reporter for the kernel image and device validation.

# PathMask 2.8.2

## 简体中文

- **修复 GKI 6.1 加载回归**：2.8.1 在部分 6.1 内核（例如 Pixel 8 的 6.1.162-android14-11）上，符号表搜索窗口遇到不可读页时会提前停止，报 `kallsyms recovery failed` 并拒绝加载。本版更新 KallRecon：滑窗读取失败时按页回退并保留可读部分，允许越过不可读区域继续搜索，offsets 序列也不再跨洞拼接。
- **更新依赖固定版本**：KallRecon 固定到上游合并提交 ff73eae8ffec61e160f3d6edf22d0b97c53424d4（修复见 [KallRecon #7](https://github.com/Dere3046/KallRecon/issues/7)）。构建、打包与发布流程与 2.8.1 一致。
- **版本同步**：module.prop、WebUI 标题和八份更新清单统一到 2.8.2 / versionCode 58。

### 验证与升级

- 报告者在 Pixel 8（6.1.162-android14-11-g2ec90535fa34-ab15810641）上确认：修复构建可正常加载，原有隐藏目标继续生效。
- 项目 CI 覆盖 Android 12 / 5.10 至 Android 17 / 6.18 共八个 KMI，并包含依赖固定、打包和发布说明回归检查。
- 安装与设备 KMI 匹配的 KernelSU ZIP。配置格式、默认配置和 service.sh 加载时序不变，无需迁移。
- 感谢 [@Dere3046](https://github.com/Dere3046) 的上游修复，以及 [@Tom-and-Tony](https://github.com/Tom-and-Tony) 提供的设备日志与验证。

## English

- **Fixed a GKI 6.1 load regression**: on some 6.1 kernels (for example the Pixel 8 build 6.1.162-android14-11), 2.8.1 stopped the kallsyms search when a sliding-window read hit an unreadable page, then failed with `kallsyms recovery failed`. This release updates KallRecon so a failed window read falls back to page-sized reads, keeps the readable part, continues past unreadable regions, and never joins an offsets run across a hole.
- **Updated pinned dependency**: KallRecon is pinned to upstream merge commit ff73eae8ffec61e160f3d6edf22d0b97c53424d4 (fix tracked in [KallRecon #7](https://github.com/Dere3046/KallRecon/issues/7)). Build, packaging and release flows are unchanged from 2.8.1.
- **Version synchronization**: module.prop, the WebUI title and all eight update manifests use 2.8.2 / versionCode 58.

### Validation and upgrading

- The reporter confirmed on a Pixel 8 (6.1.162-android14-11-g2ec90535fa34-ab15810641) that the fixed build loads normally and the existing hiding targets keep working.
- CI covers eight KMIs from Android 12 / 5.10 through Android 17 / 6.18, including dependency pinning, packaging and release-note regression checks.
- Install the KernelSU ZIP matching your device KMI. The configuration format, bundled defaults and service.sh timing are unchanged; no migration is needed.
- Thanks to [@Dere3046](https://github.com/Dere3046) for the upstream fix and [@Tom-and-Tony](https://github.com/Tom-and-Tony) for the device logs and validation.

# PathMask 2.8.1

## 简体中文

- **改善 GKI 5.10 加载兼容性**：使用 KallRecon 解析 kern_path、path_put 和可选的 close_fd 地址，移除仅用于符号解析的 register_kprobe / unregister_kprobe 硬导入，解决部分 5.10 内核因不导出这些符号而拒绝加载的问题。路径遮罩仍使用原有 kretprobe 钩子，不改变隐藏规则、UID 作用范围或写入策略。
- **构建目录按 KMI 隔离**：自主源码移动到 kernel/src/，KallRecon / KMSDK 依赖由固定提交管理，产物保存到 kernel/out/<KMI>/。本地 DDK 脚本与 CI 统一使用 20260828 镜像版本，并先拉取依赖、再清理和构建目标 KMI。
- **固定依赖并保护本地修改**：KallRecon 使用完整提交 SHA。构建前后校验依赖目录的实际版本；版本不符或存在本地修改时明确报错，保留现场。make format 只处理 src/，不再修改第三方依赖和生成目录。
- **修复本地打包更新通道**：PowerShell 与 Shell 打包脚本均支持显式指定 kernel/out/<KMI>/pathmask.ko，并从文件名前缀或父目录识别正确的 KMI 更新清单。保留最新产物自动发现及旧目录兼容，中英文构建与打包文档同步更新。
- **增加工具回归检查**：CI 覆盖两套脚本共 30 个打包用例，以及默认配置保留、依赖异常保护、本地构建流程和格式化范围。发布任务必须在工具测试和八个 KMI 构建均成功后执行。
- **完整发布说明与版本同步**：模块、WebUI 和八份更新清单统一到 2.8.1 / versionCode 57。Release 自动使用本版本的中英文更新日志，pathmask-latest 保持滚动预发布镜像并同步到当前提交。

### 验证与升级

- PR #11 作者已确认 KallRecon 在 5.10 内核上解析 VFS helper 并正常使用；该设备验证由贡献者提供。项目 CI 编译矩阵覆盖 Android 12 / 5.10 至 Android 17 / 6.18 共八个 KMI。
- 安装与设备 KMI 匹配的 KernelSU ZIP。已有持久化配置、默认配置、service.sh 加载时序和 WebUI 功能保持不变；本版本不引入新的配置迁移。
- 感谢 [@Dere3046](https://github.com/Dere3046) 的 [PR #11](https://github.com/Andrea-lyz/LKM-PathMask/pull/11) 及 KallRecon / KMSDK。

## English

- **Improved GKI 5.10 loading compatibility**: resolve kern_path, path_put and the optional close_fd through KallRecon. This removes hard imports of register_kprobe / unregister_kprobe that were used only for symbol resolution and could prevent loading on 5.10 kernels without those exports. Path masking still uses the existing kretprobe hooks; hiding rules, UID scopes and write policies are unchanged.
- **Separate build outputs for each KMI**: project sources now live in kernel/src/, KallRecon / KMSDK use pinned commits, and outputs live in kernel/out/<KMI>/. The local DDK wrapper uses the same 20260828 image release as CI and fetches dependencies before cleaning and building the selected target.
- **Pinned dependencies with local-work protection**: KallRecon uses its full commit SHA. Dependency checkouts are verified before and after installation; mismatched revisions or local changes produce an explicit error without overwriting the checkout. make format only touches src/, excluding third-party and generated files.
- **Correct update channels for local packages**: both PowerShell and shell packaging support explicit kernel/out/<KMI>/pathmask.ko paths and infer the update manifest from the filename prefix or parent KMI directory. Latest-output discovery and the legacy layout remain supported, and both language guides were updated.
- **Tool regression checks**: CI covers 30 packaging cases across both scripts, bundled-default preservation, dependency rejection paths, the local build sequence and formatting scope. Publishing requires both the tool tests and all eight KMI builds to succeed.
- **Complete release notes and version synchronization**: module metadata, the WebUI and all eight update manifests use 2.8.1 / versionCode 57. Releases take their bilingual notes from this changelog; pathmask-latest remains a rolling prerelease mirror and points to the current commit.

### Validation and upgrading

- The PR #11 author confirmed VFS-helper resolution and normal use with KallRecon on a 5.10 kernel; this device validation was supplied by the contributor. The project CI build matrix covers eight KMIs from Android 12 / 5.10 through Android 17 / 6.18.
- Install the KernelSU ZIP matching your device KMI. Existing persistent settings, bundled defaults, service.sh timing and WebUI functionality are preserved, with no new configuration migration.
- Thanks to [@Dere3046](https://github.com/Dere3046) for [PR #11](https://github.com/Andrea-lyz/LKM-PathMask/pull/11), KallRecon and KMSDK.

# PathMask 2.8.0

- **WebUI 中英双语**。标签行右端新增「中 / EN」语言开关：界面文案、开关说明、诊断结论、健康检查项、报告骨架、日志分页标签和三个弹窗（捐赠 / 历史诊断 / 路径说明）全部提供英文版本。首次进入按浏览器语言自动选择，手动切换后记住选择；切换语言只重渲染屏幕上已有内容，不重新读盘、不重建路径行，未保存的编辑不会丢失。英文标签比中文宽，因此英文下把标签和顶栏按钮字号各压一档，保证 360px 宽度下标签行与标题都不折行、不裁剪；中文界面与旧版完全一致。
- **新增 Android 17 / 6.18 支持**。构建矩阵新增 `android17-6.18`，Release 资产同步提供该 KMI 的 `.ko` 与 `_pathmask-ksu.zip`（clang-r584948c / rust-1.91.1.p3 工具链）。Android 17 设备的 WebUI 更新清单 `update/android17-6.18.json` 随本版本指向 `v2.8.0`。
- **DDK 工具链更新到 v7（20260828）**。全部 KMI 改用新版镜像；android16-6.12 的 kdir 重新构建，`CONFIG_RUST=y` 生效。
- 内核模块代码无改动；已有 2.7.2 的设备更新后配置与行为不变。

## English

- **Bilingual WebUI (Simplified Chinese / English)**. A 中 / EN switch at the end of the tab row translates the interface copy, switch hints, diagnostic verdicts, health checks, report skeleton, log tabs and all three modals (donate / diagnostic history / path help). The first visit follows the browser language and a manual choice is remembered; switching only re-renders what is already on screen, so nothing is re-read from disk and unsaved edits survive. English labels are wider, so English lowers the tab and top-bar button font by one step to keep the tab row and the title on a single line at 360px; the Chinese UI is unchanged.
- **Android 17 / 6.18 support**. The build matrix gained `android17-6.18`, and the release ships the matching `.ko` and `_pathmask-ksu.zip` (clang-r584948c / rust-1.91.1.p3 toolchain). Its KernelSU manifest, `update/android17-6.18.json`, now points at the `v2.8.0` assets.
- **DDK toolchain updated to v7 (20260828)**; every KMI uses the new images, and the android16-6.12 kdir was rebuilt with `CONFIG_RUST=y` enabled.
- No kernel module changes: devices already on 2.7.2 keep their configuration and behaviour after updating.

# PathMask 2.7.2

- **共享存储别名路径全覆盖**。Android 共享存储存在等价拼写(`/storage/emulated/0`、`/storage/self/primary`、`/sdcard`、`/mnt/sdcard`),此前字符串钩子只匹配配置时的字面拼写,检测方改用别名路径即可绕过隐藏。现在模块在加载时解析候选根,凡与规范根命中同一 (dev, ino) 对象的全部登记,存储根下的目标对所有拼写同等隐藏(读/写类钩子均生效);inode 级钩子本就按 inode 匹配,不受路径拼写影响。
- **修复别名匹配的长路径栈越界读**(审查发现):后缀长度改从截断后的目标串推导并补分量边界检查,杜绝超长配置路径下的非确定性行为。
- 其他:规范根判定改用显式标志;无别名根解析成功时输出警告便于诊断。

# PathMask 2.7.1

- **修复 FUSE 目标 ino=0 导致的误伤**。开机时 FUSE 挂载（如 `/storage/emulated/0`）下的目标目录可能尚未被 daemon 物化，insmod 解析出 `i_ino=0`，模块把 `(ino=0, 设备)` 注册为目标特征，导致同一挂载上所有未物化的 inode（黑名单应用新建的缓存文件等）都被当作隐藏目标拦截——表现为 QQ 等应用加载图片/写共享存储失败。修复后 `ino=0` 的目标不再参与 inode 级匹配（inode_permission / vfs_getattr / getdents 过滤），仅由路径字符串钩子隐藏；黑名单应用正常读写不受影响，stat / open 的隐藏语义不变。
- 内核模块、WebUI、配置格式无其他变化；已更新到 2.7.0 的用户会收到本次修复的更新推送。

# PathMask 2.7.0

## 解决了什么

- **WebUI 防护页新增「写入行为伪装」（write_op_policy）**：跟随原厂（默认）/ 伪装不存在 / 旧版行为三选，切换自动持久化到 `write_op_policy.conf` 并立即热重载。诊断报告关键事实新增当前策略一行，配置与运行值不一致时会提示尚未热重载。
- **「伪装不存在」策略正式可用**：检测方对隐藏路径执行 mkdir / Create / rename / 删除等写操作时，错误码被改写为与"路径真实不存在"完全一致的画像（mkdirat / linkat / symlinkat / rename 目标 / open(O_CREAT) / openat2 → EACCES，unlinkat / rename 源 → ENOENT）。在 FUSE 存储上 ENOENT 恰是"存在但被隐藏"的特征，此举切断存在性反推链。钩子位于 arm64 syscall 入口层，FUSE/BPF 原生遮蔽产生的错误码同样会被覆写。
- **防护页新增「写入伪装说明」卡片**：三种策略的适用场景、验证方法（对隐藏路径 mkdir 应得 EACCES 而非 ENOENT）与已知边界（仅对作用范围内 UID 生效；App 可写目录下的目标无法完全伪装）。
- **修复 WebUI 标题版本号不随 module.prop 同步的遗留问题**（2.6.x 页面一直显示 v2.6.0），此后发布统一升全部版本落点。

## 其他变化

- README / README.zh-CN 补充 `write_op_policy.conf` 说明。
- 版本号统一：module.prop 2.7.0（versionCode 53）、update/*.json、WebUI 标题。

# PathMask 2.6.1

- **修复发布包缺失 procguard.ko**。CI 发布链路走 POSIX 版 `tools/package_ksu.sh`,上一版只拷贝了 pathmask.ko,导致 v2.6.0 的 zip 不含 procguard.ko(WebUI 防护页显示"当前模块包未包含 procguard.ko,防护不可用")。`package_ksu.sh` 现在会自动发现并打包 pathmask ko 同目录的 procguard.ko(`<base>_procguard.ko` 或 `procguard.ko`),CI 资产准备步骤同步收集 `*_procguard.ko`。
- 内核模块、WebUI、配置均无变化;已更新到 v2.6.0 的设备会再次收到本次修复的更新推送。

# PathMask 2.6.0

## 解决了什么

- **新增 procguard 隔离防护，封堵 LSPosed Privisolated 披露的 /proc 遍历漏洞**。Android 隔离进程（主 zygote 直接 fork 的 `android:isolatedProcess="true"` 服务）会从 zygote 继承 gid 3009（AID_READPROC），得以绕过 `hidepid=2` 遍历全部 `/proc/<pid>`，读取任意进程的 mountinfo / cmdline / maps，借此发现 Magisk/KSU 模块挂载。该特权自隔离进程诞生起存在十年，2026-08 由 LSPosed 公开，且已观察到加固壳在野利用。新增伴生内核模块 `procguard.ko`：kretprobe 挂在 `in_group_p()`，隔离 UID（90000-99999，含 App Zygote 段）查询 gid 3009 时强制返回"不在组"，procfs hidepid 重新生效；`/proc/self` 读取不受影响，其余 gid 一概不碰。WebView / Chrome 渲染进程走 child zygote，AOSP 早已清空其 groups，不受本改动影响。
- **防护默认停用，WebUI 一键启停**。「防护」页提供开关，状态持久化到 `procguard.conf`，开机脚本按它加载；启用即时生效（同时热重载 pathmask 与 procguard），停用只卸载 procguard，pathmask 继续运行。热重载语义联动：防护启用时热重载两个模块一起重载，停用时只重载 pathmask；「暂停隐藏」只暂停 pathmask，防护层保持生效。
- **WebUI 页签改版**：原「配置」改名「遮罩」，新增「防护」页，五个页签统一两字布局（遮罩/防护/诊断/日志/报告），5 列网格在窄屏不溢出。防护页显示运行统计（blocked_hits / missed / target_gid），并附「预期与排查」卡片：明确本模块只封堵第一层泄漏（进程遍历），若启用后检测 demo 仍 WARN 出本机挂载路径，属第二层问题（隔离进程自己的 mountinfo 脏），需自行排查其他涉及挂载的模块采用的挂载方式，以及 root 方案对隔离进程挂载命名空间的隐藏是否到位。
- **诊断 / 日志 / 报告接入 procguard**。健康列表提供防护生效、已启用未加载、ko 缺失、已停用四态提示；诊断采集把 procguard 纳入 `/proc/modules` 检查并转储其 sysfs 参数；probe、热重载、暂停的 dmesg 过滤全部加入 `procguard`；报告新增 procguard 段（ko 存在性、开关状态、加载状态、拦截统计）。
- **修复报告跨重载周期重复**。dmesg 保留开机以来每个加载周期的日志，热重载会让「已实战触发」结论与 hooked / target 列表重复多份；`summarizeDmesg` 现按首次出现顺序去重。
- **修复路径解析措辞**。内核解析数大于配置数（Scene 自动识别补充了运行时路径）时不再误报「部分路径被 skip」，改为正常状态并注明「含 N 条运行时自动识别路径」。

## 其他变化

- `package_ksu.ps1` 新增 `-ProcguardKoPath` 参数；DDK CI artifact 在 pathmask.ko 之外同步产出对应 KMI 的 procguard.ko。
- 卸载脚本在模块移除时一并卸载 procguard。
- 报告「其他 LKM」一行不再把本模块自带的 procguard 算进去。
- 内核：新增 procguard.ko；pathmask.ko 本体无变化。

# PathMask 2.5.0

- **新增 Scene debugfs 自动识别**。WebUI 提供默认关闭的开关；开启后会动态识别 `/dev` 下文件系统类型为 `debugfs`、SELinux 上下文为 `u:object_r:debugfs:s0` 的 Scene 随机挂载点，并作为本次运行的隐藏路径加入，无需手动追踪每次开机变化的目录名。
- **避免未安装 Scene 的设备误伤**。自动识别受官方包名 `com.omarea.vtools` 门控；确认未安装时立即跳过，不消耗最长 60 秒的开机等待预算，也不会匹配其他工具创建的 debugfs。
- **优化 Scene 晚启动时的加载速度**。已有其他有效目标时，PathMask 会先完成加载，再由最长 10 分钟的独立后台监视器等待 Scene；命中后执行一次受控热重载。手动热重载和后台补载会跳过仅供开机使用的 10 秒稳定延迟。
- **完善运行状态与竞态保护**。WebUI 会显示等待、已发现、后台监视、未安装等识别状态；暂停隐藏、关闭开关或卸载时可阻止后台监视器意外恢复模块。
- **新增捐赠页面并优化顶栏**。刷新按钮旁增加捐赠入口和微信/支付宝二维码，标题版本号改用更紧凑的小字号显示。
- **内核模块未变化**。本次更新集中在 KernelSU 启动服务、配置、WebUI 和打包层，无需因该功能重新适配内核 `.ko`。

# PathMask 2.4.1

- **白名单模式新增系统 UID 放行预设**。WebUI 增加 `UID 0`、`UID 1000`、`UID 2000` 三个可选项，默认勾选；勾选表示 root/helper、system_server、ADB/shell 这类系统访问不会被隐藏，取消勾选则按白名单语义屏蔽。
- **白名单配置拆分更完整**。系统 UID 预设单独保存到 `allow_system_uids.conf`，不会混进手填 UID；保存、热重载、恢复默认和诊断报告都会同步处理。
- **WebUI 标题显示版本号**。页面标题更新为 `PathMask v2.4.1`，方便确认当前刷入版本。

# PathMask 2.4.0

## 解决了什么

- **新增白名单作用范围**。`scope_mode=allow` 会默认对所有 App/UID 隐藏目标路径，白名单独立保存到 `allow_packages.conf` / `allow_uids.conf`，不再复用黑名单配置；WebUI 现在可以在全局、黑名单、白名单三种作用范围之间切换，并在白名单为空或包名解析失败时给出明确提示，应用列表中已勾选包名会自动置顶。
- **修复 syscall 兜底总开关热重载后被重新勾选的问题**。已经生成 `syscall_hooks.conf` 的安装不再把用户手动保存的 `enable_syscall_hooks.conf=0` 当作旧默认值迁移回 `1`，保存并热重载后配置会保持关闭。
- **重构诊断报告**。把以前那种"四段 raw stdout 拼起来、用户复制完一脸懵、开发者收到只能再问一轮"的诊断换成结构化版本：

  - 顶部 **「结论」**一行话直说当前状态 + 1-3 条具体下一步建议；WebUI 诊断页打开自动出现绿/黄/红/蓝彩色提示框（不用再手动点「生成诊断」），开机阶段从 waiting 走到终态时也会自动重跑一次。
  - **「关键事实」**段每行带 ✓ ⚠ ✗ · 状态符号：模块加载、ko 文件 sha1、KSU 启用、开机阶段（含「多久前」）、失败计数、路径解析数 vs 配置数、hook 实战命中状态、跳过的 syscall 列表、**包名→UID 反查**（用 service.sh 同样的三段策略 packages.list / pm / stat data dir 逐个解析 deny_packages.conf 里的包名）、stale 配置告警（conf 改了没热重载）、sysfs 孤立 UID、其他 LKM 数量。
  - **「内核环境」**段：内核版本、KMI、OEM 后缀（自动识别 abogki / oneplus / oxygen / coloros / miui 等；模块工作正常时降级为 info，仅在加载失败 + dmesg 见 CRC 错误时升 ⚠）、page size、SELinux、解码后的内核污染位（不再是裸数字 4608，而是 `4608 = W (warning) + O (out-of-tree, e.g. PathMask itself)`）、dmesg 是否可读、内核拒绝信号专门一行（disagrees about version of symbol / Unknown symbol 等关键词命中即标红）。
  - **dmesg 段**从 80 行 raw 改成结构化分组：load summary / target inodes / hooked / skipped / hook fired / not found / errors，最后保留 raw 兜底。
  - **「历史诊断」**按钮：每次诊断保存到 `/data/adb/pathmask/diag-history/diag-<unix>.txt`，自动保留最近 5 份；模态框可对照之前的快照（"今天突然不工作了"对照"上次还好的"）。

- **修复 `(未生成)` 误报**。OnePlus / OxygenOS 16 默认 `dmesg_restrict=1`，旧版报告统一显示"未生成"，让用户以为是 PathMask bug。新版本会写明 `dmesg 不可读：dmesg_restrict=1（系统锁定，root WebUI shell 也无权读，部分 OnePlus / OEM ROM 默认如此）` 并明确"不是 PathMask 的问题"。
- **修复 `boot_state` 被诊断漏掉**。这个文件不在 `*.conf` glob 里，但它是 service.sh 走到哪一步的唯一信号；之前完全不打印，所以"模块没加载"类问题永远要回头让用户手动 cat。
- **修复合并 shell + 自定义分隔符在某些 OnePlus / OxygenOS WebUI bridge 上返回空 stdout** 导致 verdict 误判"模块没加载"但旁边 raw dump 明明有 `pathmask 61440 0 - Live` 的诡异问题。改为 10 个独立 `probeExec` 调用，单个失败不污染其它事实。

不影响内核模块、service.sh、conf 字段格式、sysfs 参数：诊断只是观测层。

# PathMask 2.3.2

## 解决了什么

- syscall 兜底（7 个 `__arm64_sys_*` kretprobe）从一刀切的全开 / 全关，改成可逐个勾选。WebUI 在原来的 "syscall 兜底" 总开关下方新增折叠面板「选择具体 syscall（高级）」，对 newfstatat / statx / faccessat / faccessat2 / readlinkat / openat / openat2 各一个 checkbox。
- **默认勾上 6 个，唯独不挂 `faccessat`**。这是上一版用户实测 bisect 的结论：Holmes "Abnormal Environment 04" 触发与否完全由是否 hook `__arm64_sys_faccessat` 决定，跟其他 6 个无关。最可能的解释是 Holmes 用 `access(path, F_OK)` 跑 timing fingerprint，而 bionic 在 flag=0 时刚好走 `faccessat` 而不是 `faccessat2`，access 又是这 7 个 syscall 里基线开销最低的，所以 trampoline 加的几百 ns 在百分比上最显眼。其他常规检测器（chunqiu 等）走的 stat / openat / readlink 路径全部仍被覆盖。
- 旧的 `enable_syscall_hooks=0` 默认值（v2.2.8 - v2.3.1 那一版的 Holmes 04 缓解措施）不再适用，默认改为 `1`。配合默认 6-of-7 的 syscall 子集，对绝大多数检测器既能挡住又不触 Holmes。已经在 v2.2.8 - v2.3.1 装过的用户：如果他们没改过 `enable_syscall_hooks.conf`（文件内容仍是默认的 `0` / `0\n`），开机脚本会自动迁移到新默认；改过的用户保持现状不动。

## 内核模块更新

- 新增 `syscall_hooks=` 字符串参数（逗号分隔，可用 token：`newfstatat,statx,faccessat,faccessat2,readlinkat,openat,openat2,all,none`）。`syscall_hooks` 非空时覆盖旧的 `enable_syscall_hooks` 布尔值；空时仍按旧布尔值处理（向后兼容）。
- 内核默认值（即没 insmod 参数时）是 `newfstatat,statx,faccessat2,readlinkat,openat,openat2`（6-of-7，不含 faccessat）。
- dmesg 多了一行 `pathmask: skip __arm64_sys_xxx (disabled)` 用于显示哪些 syscall 主动跳过，方便确认配置生效。

## WebUI 更新

- "增强 syscall 兜底" 文案改为中性的"syscall 兜底"，旁边加一段说明解释 6-of-7 默认值。
- 顶部"隐藏上级目录列表项"重命名为"从 ls 列表中抹掉"，并加 hint 说明它只控制 `getdents64`，跟路径行的"父级（dir:）"不是同一件事。之前用户经常误认为这两个是同一个开关。
- 新增「选择具体 syscall（高级）」折叠面板，7 个 checkbox。`faccessat` 旁标"不推荐"，鼠标悬停说明 Holmes 04 触发条件。
- 总开关关闭时，子面板里的 checkbox 自动 disabled 并整体半透明化，避免误以为它们还会生效。
- "恢复默认配置" 按钮现在写入新的 6-of-7 默认值。

# PathMask 2.3.1

## 解决了什么

- 修复重度自定义 deny_packages（200+ 包）导致的隐藏失效问题。原先内核侧 deny UID 列表上限为 128 个，超出会丢弃。如果用户的 detector 应用刚好排在第 129 个之后，`should_hide_for_current()` 对它就返回 false，所有路径在它眼中都正常存在。dmesg 里能看到 `pathmask: too many deny UIDs, skip <uid>` 警告。
- 内核侧 `MAX_DENY_UIDS` 从 128 提到 1024，`UID_LIST_LEN` insmod 参数缓冲区从 2KB 提到 8KB。1024 个 UID 可覆盖几乎所有合理场景，BSS 增量约 4KB。

## 怎么判断你是否中招了

```sh
adb shell su -c 'dmesg | grep "too many deny"' 
```
有输出说明撞到上限。升级到 v2.3.1 之后这条警告应该消失。

## 内核模块更新

本次需要重新编译 .ko，所有 7 个 KMI 都会出新版。.ko 大小可能略有增加（约 30 KB BSS）。

# PathMask 2.3.0

## 解决了什么

- 修复 v2.2.8/v2.2.9 的 update 链接问题：客户端显示 2.2.9 可更新但实际下载到的是 2.2.8 的 zip。原因是 `pathmask-latest` 滚动 release 在 tag 推送时不会被同步刷新，stale 资产留了下来。打包 workflow 现在在打 tag 时会同时更新 tag 和 `pathmask-latest`，资产永远跟最新 commit 一致。
- 简化默认配置。实测发现 `dir:/dev/???/scene_mode_category` 这一条 glob 通配既能命中 Scene 9.3+ 的随机 hash 路径，也能命中 Scene 8.x 的固定 `/dev/scene/scene_mode_category`（因为 `/dev/scene` 本身就是个目录，结构跟 9.3 同构），所以原先并列的 `any:scene:/dev/scene` 行实际上是冗余的，连带 `any:scene:` 分组也只剩一个成员失去了 OR 的意义。

## 默认配置变化

- `target_path.conf` 从 4 行精简到 3 行：
  - `/dev/cpuset/scene-daemon`
  - `dir:/dev/???/scene_mode_category`（覆盖所有 Scene 版本）
  - `/system_ext/app/SoterService`
- 升级路径：v2.2.0 - v2.2.9 各版本的「**未改动过的默认配置**」会自动迁移到新模板，对自定义过的配置不会有任何影响。要主动取回新默认，可以在 WebUI 中点「恢复默认配置」。

## 其他

- `any:<组名>:` 语法本身保留，未来仍可用于真正需要 OR 兜底的场景。
- 内核模块未变化，本次升级是配置层 + 发布管线层的精修。

# PathMask 2.2.9

## 解决了什么

- 修复 v2.2.8 全新刷入后默认配置缺失的问题。`tools/package_ksu.sh` 的硬编码默认值覆盖了模块仓库中 `ksu-module/target_path.conf` 的 4 行配置，导致 Release 包内的 `target_path.conf` 只有旧的 3 行（没有 Scene 9.3+ 的 `any:scene:dir:/dev/???/scene_mode_category`）。`deny_packages.conf` 也缺少 `me.garfieldhan.holmes`。打包脚本现在以 `ksu-module/` 中的文件为唯一真实来源，仅在调用方显式传入环境变量时才覆盖。
- 修复从旧版升级到 2.2.8 时不会获得新默认配置的问题。开机脚本会用 SHA1 识别"原封未改的旧默认值"并自动迁移到当前模板；用户自定义过的配置永远不会被改动。

## 升级行为

- 已安装 v2.2.0 - v2.2.7 且**没有改过** `target_path.conf` / `deny_packages.conf` 的用户：升到 2.2.9 后会自动获得新默认（`any:scene:` 分组路径 + `me.garfieldhan.holmes`）。
- 已经手动改过这两个文件的用户：保持原样不变。要主动获取新默认，请在 WebUI 中点「恢复默认配置」。

# PathMask 2.2.8

## 解决了什么

- 修复 Holmes「Abnormal Environment (04)」、Hunter「侧信道延迟过高」等基于系统调用时延的环境检测会误报的问题。问题由 v2.2.5 / v2.2.7 引入的多个 syscall 入口 hook 导致，hook 引入的纳秒级开销会被这些检测器统计出来。默认配置已把高频热路径上的 hook 关掉，原有的隐藏效果保留。
- 修复 Scene 9.3.0 Alpha13 升级后，原有 `/dev/scene` 检测路径变为随机父目录 `/dev/<8 字符>/scene_mode_category` 后无法继续隐藏的问题。Duck Detector 也针对此发了 PR 检测随机路径。新增动态路径语法解决这一问题。

## 新增功能

- **动态路径通配**：在 `target_path.conf` 中可以使用 `???` 通配任意一段路径（不跨 `/`）。例如 `/dev/???/scene_mode_category` 可以命中任意 `/dev/<某个目录>/scene_mode_category`。WebUI 隐藏路径列表也支持此语法。
- **隐藏父目录**：在路径前加 `dir:` 前缀，命中后隐藏的是匹配项的父目录而非匹配项本身。这能应对那些用「先确认父目录在不在再确认文件是否存在」的检测器。WebUI 路径行新增「父级」复选框对应此功能。
- **OR 分组**：路径前加 `any:<组名>:` 前缀，同名组内任一行命中即视为该组满足，配合上面两个语法可以一次写多套同效路径。开机时只要任一命中就立即加载，避免在不存在的设备上空等。WebUI 路径行新增「组」字段。
- **增强 syscall 兜底开关**：极端情况下需要更激进的隐藏覆盖时可以打开此开关；默认关闭，开启后会被多数环境检测识别为异常，不推荐开启。

## 默认配置变化

- 新增 Scene 9.3.0+ 路径默认配置，与原有 `/dev/scene` 同属 `scene` 组，老新版本 Scene 都能命中。没装 Scene 的设备也不会因此拖慢开机。
- `deny_packages.conf` 内置 `me.garfieldhan.holmes`。如果你没装 Holmes，删掉这一行即可。

## WebUI 优化

- 简化隐藏路径配置面板，新增信息按钮（ⓘ），点击后弹出说明面板介绍路径语法、`???` 通配、组、父级等用法。
- 路径行重新布局为「路径 / 组 / 父级 / 删除」四列结构，上方有列标题。
- 修复多处中文长串导致页面横向滚动、UTF-8 编码偶发解析失败、状态栏卡死无提示等问题。
- 诊断报告区分字面路径和动态路径的存在性判定，不再把 `???` 通配行误报为 MISS。

# PathMask 2.2.7

- Fix `cat /system_ext/app/SoterService/SoterService.apk` and other openat-based reads still succeeding even after v2.2.5/v2.2.6. The remaining gap was that `inode_permission`, while EXPORT_SYMBOL, also gets ThinLTO-inlined into `link_path_walk` itself, so the kretprobe attached to it covers some openers (those keep firing the "fired (first time)" log) but never gets called from the regular path walk that openat triggers. Reading a file *inside* a hidden directory therefore went straight through.
- Add `__arm64_sys_openat` and `__arm64_sys_openat2` to the kretprobe set. The same syscall-table-pointer argument as the v2.2.5 hooks applies: those entry stubs cannot be inlined. Hit detection reuses the existing `regs[1]` filename + prefix-match logic.
- Solve the openat fd-leak problem that originally kept these two syscalls off the hook list. The exit handler now invokes a kprobe-resolved `close_fd()` to release the fd that the syscall body just allocated, then overrides the return value to `-ENOENT`. If `close_fd` cannot be resolved on a particular kernel, the openat hook self-disables (entry handler returns without setting `matched`), so the open is allowed through rather than risking an fd-table leak. All other syscall hooks remain active.
- Fix WebUI health check falsely reporting "有路径当前不存在" in global scope: now that the module's own syscall hooks intercept stat() for every UID, the WebUI's `[ -e ]` probe gets `-ENOENT` for paths that the kernel actually resolved successfully -- exactly the symptom of working as designed. The WebUI now skips the user-space stat probe in `loaded + scope=global` and reads `/sys/module/pathmask/parameters/resolved_count` instead, which is set during insmod (before any hook is active) and reflects the kernel's view. The diagnostic report's "target existence" section gets the same treatment. In `deny` scope the WebUI shell (uid=0) is normally not in the deny list, so the legacy `[ -e ]` probe is still fine and stays unchanged.
- Add a read-only sysfs parameter `/sys/module/pathmask/parameters/resolved_count` exposing how many target paths the module successfully resolved at insmod time.
- Fix stat()/access()/readlink() still returning the hidden inode on Android GKI 5.15+ kernels even after v2.2.4 by adding kretprobes hooked at the arm64 syscall entry stubs (`__arm64_sys_newfstatat`, `__arm64_sys_statx`, `__arm64_sys_faccessat`, `__arm64_sys_faccessat2`, `__arm64_sys_readlinkat`). These stubs are stored as function pointers in `sys_call_table[]`, which forces the linker to keep them out-of-line at a fixed address regardless of LTO. The previous `inode_permission` / `vfs_getattr` / `__arm64_sys_getdents64` hooks are kept as belt-and-suspenders.
- Per-symbol probe registration is tolerant: kernels missing one of the syscalls (e.g. some 5.10 builds without `faccessat2`) just log a warning and continue. Look for `pathmask: hooked __arm64_sys_*` lines in `dmesg` to confirm which probes attached.
- Fix silent hook miss on Android GKI 5.15+ kernels caused by ThinLTO inlining `security_inode_permission` and `security_inode_getattr`. Switch to `inode_permission` and `vfs_getattr`. Handle the `inode_permission` argument register that shifts from `x0` to `x1` starting with 5.12 (where `user_namespace` / `mnt_idmap` was prepended) via a compile-time check.
- Add a one-shot `pr_info` line the first time each hook actually fires so users can confirm in `dmesg` that the hook is doing real work.

中文说明：

- 修复 v2.2.5 / v2.2.6 之后 `cat /system_ext/app/SoterService/SoterService.apk` 仍然能读到内容的问题。原因是 `inode_permission` 虽然是 `EXPORT_SYMBOL`，但 `link_path_walk` 里那个调用也被 ThinLTO 内联了 —— 所以 kretprobe 对某些进入路径有效（`fired (first time)` 日志会出现），但走正常 path walk 的 openat 完全绕过它。结果：被隐藏目录的元数据看不见，但**目录里面的子文件**却能直接 open 读取。
- 新增 hook `__arm64_sys_openat` 和 `__arm64_sys_openat2`。这两个跟 v2.2.5 那五个 syscall hook 同一原理：它们必须以函数指针放进 `sys_call_table[]`，链接器无法内联，所以 hook 必中。命中判断复用现有的 `regs[1]` 用户态文件名 + 前缀匹配。
- 解决 openat 加 hook 的 fd 泄漏老问题（这也是 v2.2.5 当初没敢挂它的原因）：exit 处理器现在会先调用 kprobe 解析出来的 `close_fd()` 释放 syscall 体里已经分配好的 fd，再把返回值改写成 `-ENOENT`。如果当前内核解析不到 `close_fd`，openat hook 会自动禁用（entry 不会标记 matched，让 open 正常返回），其他 syscall hook 仍然全部生效，**不会有 fd 泄漏**。
- 修复 WebUI 在 global 模式下健康检查误报"有路径当前不存在"：WebUI 跑的 `[ -e ]` 现在也被自身 hook 拦下来，刚好是模块工作的副作用。global+模块已加载时 WebUI 改读 `/sys/module/pathmask/parameters/resolved_count`（这个值在 insmod 阶段写入，hook 都还没生效，是内核真实视角），不再做用户态 stat 探测。诊断报告里的 "target existence" 段同样处理。`deny` 模式下 WebUI 是 root shell（uid=0）不在黑名单里，原有 `[ -e ]` 仍然准确，保持不变。
- 内核新增只读 sysfs 参数 `/sys/module/pathmask/parameters/resolved_count`，输出模块加载时成功解析的目标路径数量。
- v2.2.5：新增 `__arm64_sys_newfstatat` / `__arm64_sys_statx` / `__arm64_sys_faccessat` / `__arm64_sys_faccessat2` / `__arm64_sys_readlinkat` 五个 syscall 入口 hook，绕开 ThinLTO 把 VFS helper 内联进 `vfs_statx` 等调用者导致 `vfs_getattr` / `inode_permission` hook 不触发的问题。原有 `inode_permission` / `vfs_getattr` / `__arm64_sys_getdents64` hook 保留作为兜底。
- 每个 syscall 的 kretprobe 注册可容错：某些内核（比如部分 5.10 没有 `faccessat2`、或者更老的内核没有 `openat2`）某个符号注册失败时只打 warning 并继续注册剩下的 hook。
- v2.2.4：修复 GKI 5.15+ 上 `security_inode_permission` / `security_inode_getattr` 被 ThinLTO 内联导致 hook 看似已挂、实际从未触发的问题。改为 hook `inode_permission` 和 `vfs_getattr`，并按内核版本编译期切换 inode 参数寄存器（`x0` → `x1`）。
- 新增"首次触发日志"：每个 hook 第一次真正被调用时打印一行 `pr_info`，方便从 dmesg 确认 hook 真的在工作。

# PathMask 2.2.3

- Fix silent reboot on Android GKI kernels with `CONFIG_CFI_CLANG=y` (e.g. OnePlus 11 android13-5.15) caused by Clang CFI checking the indirect call to kprobe-resolved `kern_path` / `path_put`. The two indirect call sites are now wrapped in `__nocfi` helpers; the rest of the module retains full CFI coverage. Behaviour on OEM kernels that prune `EXPORT_SYMBOL(kern_path)` / `path_put` is unchanged.
- Fix install-time config seed: previously, even if you edited `target_path.conf` / `deny_packages.conf` etc. inside the zip before flashing, the boot script would unconditionally re-add the demo defaults (`/dev/cpuset/scene-daemon`, `com.chunqiunativecheck`, ...) into `/data/adb/pathmask/*.conf`. Now the zip's own `*.conf` files are the single source of truth on first install; subsequent boots leave persisted user config alone.
- Drop the unused `.defaults_v1_seeded` marker and inlined hardcoded defaults from `service.sh`. The WebUI "恢复默认" button still writes its own demo defaults explicitly.
- Unify `target_wait_seconds.conf` + `package_wait_seconds.conf` into a single `wait_seconds.conf`. Existing installs are auto-migrated by taking the larger of the two old values; the legacy files are then deleted. The packaging scripts and the `PATHMASK_*_WAIT_SECONDS` envvars collapse into `WaitSeconds` / `PATHMASK_WAIT_SECONDS`.
- Fix worst-case boot delay: the path wait and the package-resolution wait used to consume `wait_seconds` each, so the boot service could spend up to 2x the configured value before deciding to skip loading. Both phases now share a single deadline computed once, capping the total budget at exactly `wait_seconds`. Default lowered from 90 s to 60 s.
- Surface boot-load progress in the WebUI: `service.sh` now writes its phase to `/data/adb/pathmask/boot_state` (`init`, `waiting-targets`, `waiting-packages`, `loaded`, `skipped-*`, `failed-*`, `paused`, ...) and the WebUI health view shows live "还需等待最多 X 秒" status while the script is still waiting, so the default no longer looks like a hang.
- `uninstall.sh` now also removes `/data/adb/pathmask` so a clean reinstall starts from the zip-bundled defaults instead of inheriting stale UID caches, fail counters, or `boot_state`. `rmmod` keeps a best-effort try too.

中文说明：

- 修复在 `CONFIG_CFI_CLANG=y` 的 Android GKI 内核（例如一加 11 android13-5.15）上，因 Clang CFI 校验 kprobe 解析后的 `kern_path` / `path_put` 间接调用而导致的静默重启。两处间接调用改为 `__nocfi` 包装函数，模块其余部分仍保留完整的 CFI 覆盖；对裁剪了 `EXPORT_SYMBOL(kern_path)` / `path_put` 的 OEM 内核行为不变。
- 修复刷入配置被覆盖的问题：之前即便在刷机前手动改了 zip 内的 `target_path.conf` / `deny_packages.conf` 等，开机脚本仍会无条件把 `/dev/cpuset/scene-daemon`、`com.chunqiunativecheck` 等示例项追加进 `/data/adb/pathmask/*.conf`。现在以 zip 内的 `*.conf` 为唯一初始来源，之后开机不再回写默认。
- 移除 `service.sh` 中未使用的 `.defaults_v1_seeded` 标记和写死的默认项。WebUI 的"恢复默认"按钮仍能按需写入示例配置。
- 合并 `target_wait_seconds.conf` 和 `package_wait_seconds.conf` 为单一的 `wait_seconds.conf`。旧版本的两个文件会被自动迁移（取较大者），合并后旧文件会被删除。打包脚本与 `PATHMASK_*_WAIT_SECONDS` 环境变量也统一为 `WaitSeconds` / `PATHMASK_WAIT_SECONDS`。
- 修复总开机延迟问题：之前路径等待和包名解析等待各自独占 `wait_seconds` 秒，最坏情况下要花 2 倍时间才会决定跳过加载。现在两个阶段共用同一个截止时间，总等待预算就等于 `wait_seconds`。默认值从 90 秒降为 60 秒。
- WebUI 现在能显示开机加载进度：`service.sh` 会把当前阶段写入 `/data/adb/pathmask/boot_state`（`init`、`waiting-targets`、`waiting-packages`、`loaded`、`skipped-*`、`failed-*`、`paused` 等），WebUI 健康检查会实时显示"还需等待最多 X 秒"，避免默认等待被误认为没有生效。
- 卸载脚本现在会一并删除 `/data/adb/pathmask`，下次重装会从 zip 内的默认配置开始，而不是继承旧的 UID 缓存、失败计数、`boot_state` 等。`rmmod pathmask` 仍是 best-effort 尝试。

# PathMask 2.2.0

- Module author is now `Andrea-lyz`.
- WebUI adds config validation for paths, deny scope, direct UIDs, target existence, and package UID hints.
- WebUI adds a temporary pause button. It unloads `pathmask` without disabling the module; reboot or save-and-hot-reload restores hiding.
- Boot service now records consecutive module load failures and skips automatic loading after repeated `insmod` failures.
- Save-and-hot-reload clears the load-failure guard and retries immediately.
- Release packages keep KMI-specific update metadata to avoid cross-installing the wrong kernel package.

中文说明：

- 模块作者已改为 `Andrea-lyz`。
- WebUI 新增配置校验：检查隐藏路径、黑名单模式、直接 UID、路径是否存在、包名是否可能解析失败。
- WebUI 新增“暂停隐藏”：临时卸载 `pathmask`，不会禁用模块；重启或“保存并热重载”即可恢复。
- 开机脚本新增连续加载失败保护，多次 `insmod` 失败后会自动跳过后续自动加载。
- “保存并热重载”会清除失败保护并立即重试。
- Release 包继续使用按 KMI 区分的更新信息，避免刷错内核版本包。
