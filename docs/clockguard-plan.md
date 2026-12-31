# ClockGuard（跨进程 POSIX CPU 时钟隔离）落地计划

> 目标仓库：`F:\src\modules\lkm-build-OP13`（PathMask / `procguard` 多 KMI GKI LKM 工程）
> 关联背景：对抗非特权应用利用 Linux `posix-cpu-timers` 跨进程 CPU 时钟侧信道（如 Zygisk Detector 1.3.11 的 `omk.Probe`）探测 Ommega `keymint` 等后台守护进程与 Keystore2 负载之间的同步 CPU 活动。

---

## 1. 问题与目标

### 1.1 漏洞/侧信道根因
在 Android GKI 内核的 `kernel/time/posix-cpu-timers.c` 中，动态进程/线程 CPU 时钟编码为有符号 32 位负整数：

```c
// include/linux/posix-timers.h
#define CPUCLOCK_PID(clock)        ((pid_t)~((clock) >> 3))
#define CPUCLOCK_PERTHREAD(clock)  (((clock) & 4) != 0)   // bit 2
#define CPUCLOCK_WHICH(clock)      ((clock) & 3)          // 0=PROF, 1=VIRT, 2=SCHED, 3=CLOCKFD
```

当非特权应用调用 `clock_gettime(MAKE_PROCESS_CPUCLOCK(pid, which), &ts)` 或 `clock_getres(...)` 时：
- Linux 主线对 `posix_cpu_clock_get()` **不做 `hidepid=2` 或 `ptrace_may_access()` 校验**，只要目标 `pid` 存活就返回真实 CPU 纳秒数；
- 这绕过了 `/proc/<pid>` 的 SELinux 与 `hidepid` 隔离，使任意 App 可在 Keystore2 请求前后全量扫描 `1..32768`，定位与 Keystore2 同步活跃的第三方进程（例如 Ommega `keymint`、`soterta-svc` 等）。

### 1.2 设计目标
1. **收紧非特权应用的跨进程动态 CPU 时钟读取权限**：对普通应用（`app_id 10000..19999`）与隔离进程（`90000..99999`，含 App Zygote）默认仅放行自身进程与同进程线程的 CPU 时钟；跨进程动态 CPU 时钟返回统一错误码。
2. **不污染用户态输出缓冲 `*tp`**：拦截必须在内核写入 `timespec` 之前生效，防止检测器通过哨兵值发现“返回错误但 `*tp` 被改写”。
3. **零 vDSO 热路径影响**：标准 `CLOCK_MONOTONIC` / `CLOCK_REALTIME` / `CLOCK_BOOTTIME` 走用户态 vDSO，不进 syscall，避免出现类似 `faccessat` 的时序指纹。
4. **复用现有多 KMI 构建与验证体系**：兼容 `android12-5.10` 至 `android17-6.18` 全矩阵，支持 WebUI「防护」页热加载/热开关，提供 `qemu-smoke` 自动化断言。

---

## 2. 模块形态决策：独立伴生模块 `clockguard.ko`

参照 [procguard.c](../kernel/src/procguard.c) 与 [package_ksu.sh](../tools/package_ksu.sh) 的伴生模式，推荐作为**独立伴生模块 `clockguard.ko`**（而非塞进 `pathmask.ko` 或强耦合进 `procguard.ko`）：

| 考量点 | 独立 `clockguard.ko`（推荐） | 合并进 `procguard.ko` |
|---|---|---|
| 故障隔离 | 加载/卸载独立，不影响 `in_group_p` 防护 | 任一 kprobe 失败牵连另一个 |
| 符号依赖 | 若需 `KallRecon` 解析同线程组查询，只链接到 `clockguard.ko`，保持 `procguard.ko` 零外部依赖 | `procguard.ko` 体积与符号复杂度上升 |
| 开关粒度 | WebUI「防护」页独立开关，无需重启 `pathmask` 或 `procguard` | 需通过参数热切，无法独立卸载 |
| 打包方式 | 与 `procguard.ko` 走同一套自动发现与容错逻辑 | 少一个 `.ko` 文件 |

---

## 3. 内核实现方案（`kernel/src/clockguard.c`）

### 3.1 Hook 点选择
Hook arm64 系统调用入口（与 [pathmask.c](../kernel/src/pathmask.c) 相同模式，避开 ThinLTO 静态函数内联与 `.llvm.<hash>` 重命名问题）：

| 符号 | 必需性 | 作用 |
|---|---|---|
| `__arm64_sys_clock_gettime` | 必需 | 拦截 64 位 `clock_gettime(clk_id, tp)` |
| `__arm64_sys_clock_getres` | 必需 | 拦截 64 位 `clock_getres(clk_id, res)`，保持与 `clock_gettime` 一致 |
| `__arm64_sys_timer_create` | 建议（容错注册） | 堵住通过 `timer_create(MAKE_PROCESS_CPUCLOCK(pid, ...))` 探测 PID 存在性的旁路 |
| `__arm64_compat_sys_clock_gettime` / `__arm64_compat_sys_clock_gettime32` | 可选（容错注册） | 覆盖 32 位 compat 进程（老内核缺其一时跳过不报错） |

> 为什么不选 `posix_cpu_clock_get`：该函数为 `static`，在 GKI ThinLTO 下可能带有 `.llvm.*` 后缀或受跨版本签名变动影响；而 `__arm64_sys_clock_gettime` 直接位于 `sys_call_table`，全系 GKI 5.10–6.18 100% 存在且签名恒为 `(const struct pt_regs *regs)`。

### 3.2 放行边界（防止触发检测器自检 `gate` 与自身时钟校验）
读取 `user_regs = (struct pt_regs *)regs->regs[0]` 与 `clockid_t clk = (clockid_t)(s32)user_regs->regs[0]` 后，按顺序快速放行：

1. **总开关关闭**：`!block_cross_proc` → 放行。
2. **特权/系统调用者**：
   - 仅限制普通应用与隔离进程：`app_id = uid % 100000` 满足 `(app_id >= 10000 && app_id <= 19999) || (app_id >= 90000 && app_id <= 99999)`（同时检查 `current_uid()` / `current_euid()`）。
   - `root (0)`、`system (1000)`、`keystore (1017)`、`shell (2000)`、原厂 HAL 与系统服务默认一律放行，避免误伤 `perfetto` / `simpleperf` / `system_server` 诊断功能。
3. **非动态 CPU 时钟**：
   - `clk >= 0`（所有标准 POSIX 时钟，含 `CLOCK_PROCESS_CPUTIME_ID=2`、`CLOCK_THREAD_CPUTIME_ID=3`）→ 放行。
   - `(clk & 3) == 3`（`CLOCKFD`，如 PTP / 动态 fd 时钟）→ 放行。
4. **自身进程 / 自身线程别名**：
   - `pid_t target = (pid_t)~(clk >> 3)`。
   - `target <= 0`（`0` 为 POSIX 规定的“当前进程/线程”别名，负数为非法值交给内核原样返回 `-EINVAL`）→ 放行。
   - 非 `PERTHREAD`（进程时钟）：`target == task_tgid_vnr(current)` → 放行。
   - `PERTHREAD`（线程时钟）：
     - `target == task_pid_vnr(current)` → 放行；
     - 同进程其他线程：在 `rcu_read_lock()` 下调用经 `KallRecon` 解析的 `find_task_by_vpid(target)`（若不可用则回退仅放行自身线程），若找到且 `same_thread_group(task, current)` → 放行。
     - 这样既满足检测器对自身多线程的 `self_clock_row` / `self_process_clock_alias_ids` / `self_process_clock_resolution` 校验，又彻底封死跨进程 TID 窥探。

### 3.3 拦截执行机制（无缓冲污染、无休眠）

提供两种返回码模式，通过模块参数 `deny_errno` 控制（默认 `-EINVAL` 或 `-EPERM`，推荐实测验证后固化默认值）：

- **模式 1：返回 `-EINVAL`（最轻、纯 `kprobe`，无 `kretprobe` 返回跳板）**
  - 在 `kprobe.pre_handler` 中命中跨进程动态时钟时，将 `user_regs->regs[0]` 改写为固定无效时钟 ID（例如 `MAKE_PROCESS_CPUCLOCK(INT_MAX, 0)`，或 `(clockid_t)-1` 中非 CLOCKFD 且不存在的超大 PID）。
  - 随后原厂 `__arm64_sys_clock_gettime` 正常执行，立即走不存在 PID 的快速错误路径返回 `-EINVAL`，**完全不写用户态 `*tp` 缓冲**，且行为与检测器对照组 `absent_pid=2147483647` 完全同源。
- **模式 2：返回 `-EPERM`（显式权限收紧语义）**
  - 使用 `kretprobe`：`entry_handler` 先把 `user_regs->regs[0]` 改写为无效时钟 ID（防止内核提前写入 `*tp`）并标记 `d->matched = true`；`exit_handler` 中 `regs_set_return_value(regs, -EPERM)`。
  - 更符合“内核安全加固拒绝跨进程时钟权限”的语义，对应检测器上报中的 `scan_permission_denied` 与 `cross_process_clock_support_is_kernel_dependent: true`。

> 推荐：**默认同时支持两种模式**（采用 `kretprobe` 入口改写参数；当配置为 `einval` 时出口不做覆盖，配置为 `eperm` 时出口改写 `-EPERM`），便于真机实测比对检测器服务端的具体判定口径。

### 3.4 可选扩展：精准 PID 模式 vs 通用隔离模式
- **默认（`mode=all`，推荐）**：屏蔽调用者进程之外的所有跨进程动态 CPU 时钟。优点：无需感知 Ommega `keymint` 重启后的 PID 变化，一次性覆盖 `keymint`、`resetprop` helper、`soterta-svc`、`daemon` 及其他后台模块。
- **可选保留接口（`mode=pids` + `hidden_pids`）**：仅当未来有实测证据表明检测器强制要求 `family_count > 0` 时再启用。由用户态把受保护 PID 列表写入只读/root 可写参数，命中时仅对指定 PID 返回 `-EINVAL`。注意该模式存在被 `process_vm_writev` / `pidfd_open` 交叉比对出存在性矛盾的风险，不作为默认项。

### 3.5 模块参数与安全卫生
所有 `/sys/module/clockguard/parameters/*` 参数权限统一使用 **`0600` / `0400`**（仅 root 可读写，普通 App 不可读）：

| 参数 | 权限 | 默认值 | 说明 |
|---|---|---|---|
| `block_cross_proc` | `0600` | `1` | 热开关（无需 `rmmod`） |
| `deny_mode` | `0600` | `"einval"`（可选 `"eperm"`） | 拦截返回码策略（v2.9.4 起默认 einval，见 §7） |
| `scope_mode` | `0600` | `"apps"`（可选 `"deny"`） | `apps`=全部非特权 App+隔离进程；`deny`=仅针对指定 UID 列表 |
| `deny_uids` | `0600` | `""` | `scope_mode=deny` 时的目标 UID 列表 |
| `target_comms` | `0600` | `keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox` | 精准冻结目标；匹配 comm、leader comm 和 exe 基名，末尾 `*` 表示前缀匹配 |
| `blocked_hits` | `0400` | 只读计数 | 累计拦截次数 |
| `frozen_hits` | `0400` | 只读计数 | 累计冻结次数 |
| `frozen_slots` | `0400` | 只读计数 | 当前快照槽数 |
| `freeze_overflow` | `0400` | 只读计数 | 槽位被活目标占满时透传真实值的次数（Top3 告警 counters，见 §7） |
| `missed` | `0400` | 只读计数 | `kretprobe.nmissed` 监控 |
| `hit_log` | `0600` | `0` | 默认关闭的逐命中诊断日志开关；开启后限频记录受限跨进程动态时钟解析 |
| `hit_log_seq` | `0400` | 只读序号 | 日志限频前分配的最后序号；与 dmesg 中的序号比较可发现丢记录 |

`target_comms` 的默认值已在内核 macro、包装 conf、service 的配置种子／缺失文件回退和 WebUI 中同步。`seed_config_file()` 不会覆盖已经存在的持久化配置，所以现有用户的自定义名单保持不变；只有全新安装或配置文件缺失时才使用上述新默认值，本次不做自动迁移。这里保留 `keymint` 是为了覆盖已核实的 `/data/adb/modules/ommega/.../keymint` 模块进程，并不代表把所有系统 `keymint-service` 加入名单；实际仍按上述 comm、leader comm 和 exe 基名规则逐进程判定。

---

## 4. 工程集成清单（`lkm-build-OP13` 改动点）

| 序号 | 文件 | 改动说明 |
|---|---|---|
| 1 | `kernel/src/clockguard.c` | 新增内核模块源码（`__arm64_sys_clock_gettime` / `clock_getres` / 可选 `timer_create`，含 `KallRecon` 解析 `find_task_by_vpid`） |
| 2 | `kernel/Makefile` | `obj-m` 增加 `clockguard.o`，`clockguard-y := src/clockguard.o $(DEPS_OBJS_ALL)` |
| 3 | `.github/workflows/build-lkm.yml` & `ddk-lkm.yml` | 编译产物收集与上传增加 `<kmi>_clockguard.ko`，覆盖 5.10–6.18 全 KMI 矩阵 |
| 4 | `tools/package_ksu.sh` | 参照 `PROCGUARD_KO` 逻辑新增可选 `CLOCKGUARD_KO` 自动发现与打包至 `clockguard.ko` |
| 5 | `ksu-module/clockguard.conf` & `ksu-module/service.sh` | 新增持久化配置 `/data/adb/pathmask/clockguard.conf`（默认关闭，热加载/卸载逻辑与 `procguard.ko` 一致，不重启 `pathmask.ko`） |
| 6 | `ksu-module/uninstall.sh` | 卸载时 `rmmod clockguard` |
| 7 | `ksu-module/webroot/` | 在「防护」页新增「跨进程 CPU 时钟防护（ClockGuard）」开关卡片、拦截返回码模式选择、运行状态与 `blocked_hits` 展示 |
| 8 | `tools/qemu-smoke/` | 在 `init` 冒烟脚本中增加 ClockGuard 断言用例 |

---

## 5. 验证计划

### 5.1 QEMU 跨 KMI 自动化冒烟（`tools/qemu-smoke/`）
编写一个极小的静态 C 测试程序（随 busybox initramfs 打包）在每个 KMI（5.10 / 5.15 / 6.1 / 6.6 / 6.12 / 6.18）上执行 6 项断言：
1. **insmod / rmmod 健康**：正常加载、注册全部必需探针、卸载无 oops/泄漏；
2. **root 放行**：`uid=0` 读子进程 `MAKE_PROCESS_CPUCLOCK(child_pid, 2)` 成功返回 `0`；
3. **非特权自身放行**：`setuid(10123)` 后读 `CLOCK_MONOTONIC`、`CLOCK_PROCESS_CPUTIME_ID`、`MAKE_PROCESS_CPUCLOCK(0, 0/1/2)`、`MAKE_PROCESS_CPUCLOCK(getpid(), 0/1/2)`、同进程另一线程 `MAKE_THREAD_CPUCLOCK(sibling_tid, 2)` 均返回 `0` 且 `clock_getres` 正常；
4. **跨进程拦截**：`uid=10123` 读父进程/PID 1/其他进程 `MAKE_PROCESS_CPUCLOCK(other_pid, 0/1/2)` 与 `clock_getres` 均返回 `-1`（`errno == EPERM` 或 `EINVAL`，匹配 `deny_mode`）；
5. **无缓冲污染**：调用前将 `struct timespec ts = {0x55aa55aa, 0x12345678}`，跨进程调用失败后断言 `ts` 原封未动；
6. **热开关生效**：写 `0` 到 `/sys/module/clockguard/parameters/block_cross_proc` 后再次跨进程读取恢复成功，写 `1` 再次拦截。

### 5.2 A 端真机验证（不在 B 端执行）
1. 在 OnePlus 13（A 端，KMI `android15-6.6`）加载 `clockguard.ko`，确认 `dmesg` 无 `nmissed` 激增、系统日常流畅度无回归；
2. 确认正常应用、BiometricPrompt、Keystore2、Ommega 远程中继均不受影响；
3. 分别测试 `deny_mode=eperm` 与 `deny_mode=einval` 在目标检测器下的表现，确认 Ommega `keymint` PID 不再出现在跨进程时钟活跃列表中，同时自身时钟校验与 `gate` 不报异常。

---

## 6. 分阶段实施里程碑

- **M1（内核最小可用）**：实现 `kernel/src/clockguard.c` + `Makefile`，在本地/CI 编过 `android15-6.6` 与全 KMI 矩阵，通过 `qemu-smoke` 全部 6 项断言。
- **M2（模块与 WebUI 集成）**：接入 `package_ksu.sh`、`service.sh`、`uninstall.sh` 与 WebUI「防护」页，支持零重启热开关与状态诊断。
- **M3（真机回归与策略定型）**：在 A 端真机对比 `eperm` vs `einval` 表现，定型默认策略并补充发版说明。

---

## 7. 反检测加固（Top1–Top5，分支 `fix/clockguard-stealth-hardening`）

依据"普通 App 检测者视角"评估报告（F1–F10 / B1–B3）实施的加固，均已在 QEMU 全 KMI 矩阵验证：

| 加固项 | 改动位置 | 消除的检测面 |
|---|---|---|
| **Top1** 目标 uid 排除 | `cg_task_matches_target()` 开头：显式排除 `cg_sleeper`，且 App/SDK 沙箱（20000–29999）/isolated uid 或与调用者同 uid 的进程一律不算目标 | F1（改名子进程探测）、F4 槽位制造 |
| **Top2** timer/nanosleep 虚拟化 | `posix_cpu_timer_create` 入口仅对 `ti.matched && ti.native_ok` 的目标改指到永久睡眠 kthread `cg_sleeper` 的（恒定）CPU 时钟；`posix_cpu_timer_set` 入口保护 `{0,0}` 撤防语义、将非零过去时间保持在 `1 ns` 并对 `T > S` 按 `K + (T - S)` 饱和映射；`posix_cpu` 后端改挂 `posix_cpu_nsleep`（同时覆盖 64 位与 32 位 `_time32`，在内核拷贝校验 `rqtp` 且清零 `TIMER_ABSTIME` 的 `rmtp` 之后执行，不篡改用户缓冲；跨进程 `MAKE_THREAD_CPUCLOCK` 按原生支持行为同样虚拟化到 `cg_sleeper`，非 leader 进程时钟 `!native_ok` 与自身线程睡眠保持原生 `-EINVAL`） | F2（timer 读真实 CPU 时间）、F3（nanosleep 旁路、`.rodata`、`rmtp` 与非 leader TID 指纹） |
| **Top3** 快照槽只回收死槽 | `cg_get_freeze_slot_locked()`：活目标槽位永不 LRU 淘汰，只回收进程已退出/start_time 变化的死槽；全满时透传并计数 `freeze_overflow` + 限频告警 | F4（LRU 冲刷） |
| **Top4** 命中/未命中同路径 | freeze 下受限调用者的跨进程读取统一安装返回探针；未命中走 `CG_DATA_NONE`，exit 里执行与命中快路径相同的"取锁 + hint 空探测"（B2 进一步拉平耗时）；槽位查找加 16 项 direct-mapped hint 缓存 | F5（计时预言机，大幅缩小差值）；F6 部分缓解 |
| **B3** 取消跨时钟钳位 | `cg_freeze_init_clock_locked` 不再强制 VIRT≤PROF≤SCHED：每个时钟独立冻结在自己的首次采样真实值（旧钳位会强制出纳秒级完全相等的 PROF/SCHED，原生内核几乎不产生，是确定性指纹 F7） | F7（钳位数值异常） |
| **Top5** block/syscall 后端收敛 | block 默认 `einval`；仅在"原生本应成功"时才 neutralize（不存在 PID、非 leader TID、同线程组、同 uid 一律走原生路径）；同 uid 目标放行；新增 `posix_cpu_clock_set` / `__arm64_sys_clock_settime` 钩子保持 settime 与 gettime 错误码一致；freeze 模式在 posix 探针不可用时拒绝加载、运行时禁止切回 syscall 后端；`maxactive` 提到 256；写回用户缓冲失败返回 `-EFAULT` | B1/B2/B3（errno 指纹与自相矛盾）、F9（用户缓冲区投毒/静默泄漏） |

### 7.1 ClockGuard sysfs 痕迹默认遮罩（本轮追加）

- 新增 `clockguard_hide_sysfs.conf`，默认 `1`；WebUI「防护」页提供同名开关和内核确认状态。关闭 ClockGuard 时只保存偏好，下次启用时统一应用。
- **不写入也不改动用户的 `target_path.conf` / `app_profiles.conf`**。pathmask 新增 root 可写的逗号分隔 `app_hide_path`（最多 4 项）和只读的 `app_hide_resolved`，使用独立的 App 规则类：普通 App UID（10000–19999）、SDK 沙箱 UID（20000–29999）及 isolated/App-Zygote UID（90000–99999）隐藏，root/system 豁免，且不受 global/allow/deny 模式影响；空 Deny 规则也能仅为该目标加载 pathmask。VFS `path_lookupat` / `do_filp_open` 探针的 `maxactive` 提升至 512，且对仅命中 `app_hide` 的未配置 App 在双 VFS hook 生效且无 `ino=0` 路径规则时跳过读路径 `*at` 的 `strncpy_from_user()`。
- 启动时 service 在 pathmask insmod 参数中传入 `/sys/module/clockguard,/sys/module/pathmask`（若 `procguard` 已加载则一并包含 `/sys/module/procguard`）。`apply_procguard` 也会同步扩展/卸载前裁剪 `/sys/module/procguard`。热启用直接写运行时参数，热停用先清规则再 `rmmod clockguard`，普通热切换不重载 pathmask、不清零探针统计；若 pathmask 尚未加载且非 `state=paused`，则通过正常 service 路径加载一次（处于暂停状态时只提示 `PATHMASK_CLOCKGUARD_HIDE_PAUSED` 而不静默恢复）。insmod 成功后先提交 `app_profiles` 再写 `app_hide_path`，避免出现 `profile_mode=1` 却零规则提交的状态。
- pathmask 通过 `symres` 动态解析 module notifier，并在发布 insmod 时的 app-hide 目标前注册。notifier 注册成功时，即使 root 绕过 service 直接 `rmmod` 某个被隐藏模块，也会仅从 `app_hide_path` 中移除退出的 `/sys/module/<name>`，保留其他规则（如 `/sys/module/pathmask`），避免陈旧 `(dev, inode)` 误伤后续 unrelated 模块。直接重新 insmod ClockGuard 不会自动重新隐藏，需通过 service/WebUI 再启用。
- 新增只读 `app_hide_notifier` 状态参数。某些 GKI 分支无法解析 notifier 符号时，pathmask 仍可加载、stat 遮罩仍生效，但 direct rmmod **不会**自动清理；service 会记录警告并输出 `PATHMASK_CLOCKGUARD_HIDE_DEGRADED`，WebUI 也显示降级状态，不会假报为完整确认。正常 service 停用仍先清规则，清理失败时拒绝卸载 ClockGuard。
- 必须成对升级 `pathmask.ko` 与 `service.sh`。旧 pathmask 没有 `app_hide_path` 时无法确认遮罩，启用操作会返回错误，不会假报成功。

### 7.2 逐命中诊断日志（默认关闭）

`hit_log` 是 root 可写的运行时诊断开关，默认 `0`，不持久化，模块重新加载后恢复关闭。它只记录 `block_cross_proc=1` 且 caller 命中当前 `scope_mode` 的受限跨进程动态时钟解析；root、调用者自身、同进程兄弟线程（`same_thread_group`）及其他未进入该分类的原生放行路径不会产生记录。需要定位检测器读取了哪些目标时，可在模块已加载后执行：

```sh
echo 1 > /sys/module/clockguard/parameters/hit_log
#运行待观察的 App 或测试程序
dmesg | grep 'clockguard: hit '
cat /sys/module/clockguard/parameters/hit_log_seq
echo 0 > /sys/module/clockguard/parameters/hit_log
```

每条记录包含序号、`event`、`kind`、caller PID/TID/UID/comm、原始 `raw` clockid、target PID/comm/UID、`perthread`、`which`、查找及匹配状态、`start_time` 和当前模式。`kind` 为 `0=gettime64`、`1=gettime32`、`2=other`；`event=classify` 表示普通分类路径，`timer_redirect` 和 `nanosleep` 分别表示对应的 Top2 旁路。`matched=0` 也会进入日志路径，可辅助排查尚未加入名单的目标，但受下面的限频限制，不能保证每个未匹配目标都留下记录；`found=0` 表示目标 PID 当时不存在。覆盖范围仅限当前已注册的 classify、timer_create 重定向和 nanosleep 入口；`posix_cpu_timer_get` 目前没有专用 hook，因此不会产生 `timer_get` 事件，但如果内核实现经已挂钩的 `posix_cpu_clock_get` 采样，仍可能出现 `classify` 记录。重定向后的 sleeper 内部记录会被抑制；在未内联的 KMI 上，一次 nanosleep／timer 操作可能对应多条不同探针记录，序号统计的是日志事件而非唯一 syscall，不能把这份日志当作全 syscall 审计。

日志对 `matched=1` 和 `matched=0` 使用独立的 `ratelimit_state`：两者窗口均为 5 秒，匹配记录突发上限为 512、未匹配记录为 10。这样低 PID 未匹配扫描不会耗尽匹配目标的 printk 预算；任一类别超出自己的上限仍会丢记录，序号在限频前分配，`hit_log_seq` 可用于比较已分配总数与实际打印序号。未匹配记录仍是 best-effort：若 App 反复从低 PID 开始扫描，高 PID 的未匹配目标可能始终轮不到打印配额，因此不能把它当作完整目标枚举或全 syscall 审计。进程名中的控制字符会替换为 `?`，避免伪造多行日志。该开关只供 root 诊断，日志含 UID 和进程名，不应开放给普通 App；开启期间 dmesg 本身也会成为新增痕迹，诊断结束应立即关闭，不能把它当作正式隐身运行模式。即使关闭，`hit_log`／`hit_log_seq` 参数名也会出现在未做 sysfs 遮罩的目录列表中，正式隐身仍需配合已有的 `/sys/module/clockguard` 遮罩。

**开启日志会额外执行格式化和 printk，可能改变 Top4 时序测量结果；不要在启用期间据此评估纳秒级时序差。** 默认关闭时仅保留少量条件判断和诊断字段初始化，不打印、不分配日志序号，也不改变目标名单或防护决策。

`matched` 只表示目标名单匹配，不是最终“已冻结／已拦截”结果；记录没有单独的 outcome 字段，需结合 `event`、`kind`、`mode` 和 `native_ok` 解读。当前自动化重点覆盖 freeze 下的普通读取、timer_create 重定向、未匹配 nanosleep，以及“64 次未匹配读取耗尽配额后，匹配记录仍可打印”的独立限频回归；block、32 位 compat、getres、settime、匹配目标的 nanosleep 及并发切换 `hit_log` 尚未有专门压测，不能把这些路径的日志行为视为已全部验证。

### 已知残余风险（已文档化，待真机评估）

1. **Top2 降级路径**：TIMER_ABSTIME 在该目标**首次** `clock_gettime` 之前就被设置时，快照尚不存在，set 钩子跳过归一化（定时器仍被重定向，不泄漏真实值，但 `timer_gettime` 推出的"现在"与之后的冻结值差一个常量偏移）。相对定时器不受影响。
2. **Top3 溢出策略为 fail-open**：128 个槽位全部被活目标占满时透传真实值并计数告警。Top1 后普通 App 无法制造槽位，实际不可达；误配置超宽 `target_comms` 时可能触发。
3. **Top4 残余时序差**：未命中 exit 已改为与命中快路径相同的"取锁 + hint 空探测"，剩余差值主要来自命中路径的写回和首次读的建槽全扫描（约数十纳秒量级）；`maxactive` 耗尽（`missed` 计数）时命中调用仍会漏网透传真实值。注意空探测让 `cg_freeze_lock`覆盖所有受限跨进程读取（含 PID 扫描），锁竞争只发生在受限（App）调用者之间——正是被征税的攻击路径。
4. **block 模式本质上仍可被 B1 一步检测**（读 PID 1 必然返回错误而非 0），不适合需要隐身的场景——已在 WebUI/文档中说明。
5. 模式热切换时，freeze 期间创建的已重定向定时器不会被追溯修改（其时钟已指向 sleeper kthread，无真实值泄漏，仅与 block 策略不一致）。
6. **已修复（审查复核追加）**：`posix_cpu` 后端已改挂 `posix_cpu_nsleep`（`hooked=7`：6 个必需 + 1 个可选 `posix_cpu_clock_set`），消除用户态 `rqtp` 改写、`.rodata` 失败、`rmtp` 契约破坏及非 leader TID 指纹；经 QEMU 核实，Linux 原生 `posix_cpu_nsleep()` 仅对自身线程返回 `-EINVAL` 而允许跨进程 `MAKE_THREAD_CPUCLOCK` 睡眠，因此跨进程 `perthread` 在 `freeze` 下同样虚拟化至 `cg_sleeper`（按对应 `perthread` 槽位归一化 `TIMER_ABSTIME`），在 `block` 下走 `deny_mode`；`cg_aux_probes` 仅在 legacy syscall fallback（`block` 模式）下注册。32 位 `_time32` 的实际运行表现仍待有 32 位测试程序的设备进一步验证。
7. **sysfs 遮罩的边界**：`app_hide_path` 现支持最多 4 条逗号分隔路径，service 默认同时遮罩 `/sys/module/clockguard,/sys/module/pathmask`（及已加载的 `/sys/module/procguard`），但不处理 `/proc/modules`、kallsyms、dmesg、探针时序或其他环境痕迹；目录项过滤遵循现有 `hide_dirents`，若用户设为 `0`，stat/read 已隐藏但 readdir 仍可能泄漏。当前 getdents hook 只有 `__arm64_sys_*` 入口，32 位 compat 进程的 readdir 仍可能泄漏（VFS stat/open hooks 仍覆盖），这是该 hook 系列原有的边界。直接手工重新 insmod ClockGuard 不会自动重新应用规则。`runas_app` 与 `untrusted_app` 的 SELinux 结果不能互相外推，仍需按目标 App 域验证。
8. **notifier 降级时的 root 直接卸载风险**：若 `app_hide_notifier=0`，普通 App 的 stat/read 遮罩仍有效，但 root 直接 `rmmod clockguard` 后可能留下陈旧 `(dev, inode)` 规则，后续 sysfs inode 复用时误伤无关模块。该状态会通过只读参数、service 警告/receipt 和 WebUI 明示；应通过 service/WebUI 停用或升级内核模块，不能把降级状态当作完整加固。
9. **启动失败保护的失败方向**：若 pathmask 的连续加载失败保护已触发，启动流程仍可能先加载 ClockGuard、再因保护跳过 pathmask，此时 sysfs 遮罩不会生效；`boot_state` 会保留失败原因。此路径需要后续把 companion 依赖检查前移，不能仅依赖 WebUI 状态发现。

### 验证状态

- **默认 `target_comms` 同步**：内核、包装 conf、service 种子／回退、WebUI 常量与 placeholder、默认测试 fixture 已统一加入 `sui,daemon,busybox`。QEMU 新增直接读取内核默认值的断言，WebUI 新增默认名单渲染断言；`DEFAULT_SYNC_OK`、service／App 配置回归和 WebUI 68/68 均通过。既有持久化配置不自动迁移。
- **hit_log 诊断日志（本轮）**：8 个 KMI 均编译通过；7 个有 QEMU 镜像的 KMI 全绿，`android12-5.10` 为 279 项，其余 6 个各 286 项，失败均为 0。新增用例验证 `hit_log` 默认 `0`、权限 `0600/0400`、关闭时无记录、开启后同时出现 `matched=1`/`matched=0`，以及 caller/target/raw 字段、目标进程名和独立限频优先级；7 个有镜像的 KMI 的日志用例均通过，`missed=0`。`android17-6.18` 因没有现成 QEMU 镜像仅验证编译。`test-clockguard-hide.sh`、`test-app-profiles.sh` 和 WebUI 68/68 smoke 也已重跑通过。
- **hit_log 实机诊断（OnePlus 13）**：首轮全局限频实测会让反复低 PID 扫描淹没 `matched=1` 记录，已改为匹配／未匹配独立限频并增加回归。修订版对 `demo-upload`（UID 10769）抓到 12 个 `native_ok=1` 的匹配目标，各 62 条记录，合计 744 条，与同期 `frozen_hits=744`、`frozen_slots=12` 一致；另外 32 条 `matched=1` 但 `native_ok=0` 的非 leader TID 记录单独区分，不能算作冻结目标。关闭日志时及 3 秒后 `hit_log_seq` 均为 92999、`missed=0`。未匹配高 PID 记录仍受 best-effort 限频影响，不能据此声称已穷举未名单进程；测试后设备已恢复原模块、配置和 App 状态，重新加载使运行计数器清零。
- **最终 QEMU 矩阵已通过**（GKI 裸内核 + busybox）：7 个 KMI 全部编译、insmod/rmmod 健康，`TEST EXIT 0` 且失败数为 0。`android12-5.10` 为 258 项断言，其余 6 个 KMI 均为 265 项；所有模块均没有 `register_module_notifier` / `unregister_module_notifier` 未定义符号依赖。app-hide 覆盖空 Deny、Global、运行时清除/重设、direct `rmmod clockguard` 清理、普通 App、App-Zygote `90123`、普通 isolated `99000`、多用户 App `1010123`、system/root 负例，以及参数文件 open/read；明确断言 `app_hide_notifier=1`。
- **已验证**（QEMU `tools/qemu-smoke`）：原有 freeze/freeze-pid/full/expect-einval/scope-deny/toggle 用例全部通过；新增反向用例 `freeze-f1`（Top1）、`freeze-f2`（Top2相对+abstime 一致性）、`freeze-f4`（Top3 抗冲刷，overflow 计数符合预期）全部通过。过程中捕获并修复一处 CFI panic（`cg_sleeper_start` 间接调用缺 `__nocfi`）。第二轮（B2 空探测 / B3 去钳位 / compat nanosleep）后全矩阵再次全绿，`hooked=8`（6 个 posix + 2 个 nanosleep syscall 入口）。
- **服务与 WebUI 回归**：`test-clockguard-hide.sh` 覆盖真实 writer 的 readback/清除容错/降级 receipt、仅限 ClockGuard 的 already-loaded 递归同步成功与失败（普通 reload 不误报成功）、热切换和清理失败保护；`test-app-profiles.sh` 全通过；WebUI i18n 与 68/68 smoke checks 通过，包含 notifier 降级显示/警告 toast、恢复，以及 conf/运行状态分歧时不误卸载 ClockGuard。
- **最终版 OnePlus 13 实机已通过**：service 重载返回 `PATHMASK_RELOAD_OK active`；`app_hide_notifier=1`、`app_hide_resolved=1`，四条 App profile 与 freeze/EPERM 配置保留，`missed=0`、`hooked=8`。UID 10667/10705 的 stat 和参数读取均为 ENOENT，root 读取正常；热停用/启用、独立遮罩 opt-out/opt-in、direct rmmod 后 notifier 清理及 service 恢复全部通过，pathmask 实例和 profile generation 未变。设备已恢复为 ClockGuard 启用、sysfs 遮罩开启状态。App 的 `/sys/module` readdir 仍受 SELinux 独立限制，不以此冒充 pathmask 目录项验证。
- **跨进程 `MAKE_THREAD_CPUCLOCK` 回归修复（对抗 `luna.safe.luna`）**：
  - **根因**：`6.6.118-android15` 等新/已修补 GKI 内核对跨进程 `MAKE_THREAD_CPUCLOCK` 的 4 个 syscall（`clock_gettime`、`clock_getres`、`timer_create`、`clock_nanosleep`）统一返回 `-EINVAL`；v2.9.5（`cd2b2f1`）在 `cg_posix_get_entry()` 中把命中的跨进程 `perthread` 读取重定向到 `cg_sleeper` 进程时钟，且 `cg_resolve_target()` 硬编码 `ti->native_ok = perthread || thread_group_leader(task)`，造成两个确定性指纹：（1）`clock_gettime`/`timer_create`/`clock_nanosleep` 反常返回 `0`，与仍返回 `-EINVAL` 的 `clock_getres` 自相矛盾；（2）不同线程（如 `4595`/`4763`/`4764`）返回完全相同的 `cg_sleeper` kthread 时间戳（`SCHED=0.000049426s`、`VIRT=0`、`PROF=0`）。
  - **修复**：在 `clockguard_init()` 中（注册探针前）用 `cg_probe_native_cross_proc_thread_ok()` 实测当前内核是否允许跨进程 `perthread` 时钟并记录 `cg_native_cross_proc_thread_ok`（`loaded:` 日志输出 `native_thread_clock=%d`）；`cg_resolve_target()` 改为 `perthread ? cg_native_cross_proc_thread_ok : thread_group_leader(task)`；移除 `cg_posix_get_entry()` 中对 `cg_sleeper_clock()` 的重定向（未修补内核上改为采样真实线程时钟并按 `(tid, perthread=1, start_time)` 冻结，已修补内核上全部 4 个 syscall 原样返回 `-EINVAL`）；`cg_clock_exit()` 中 `CG_DATA_NONE` 的 `cg_freeze_dummy_probe()` 仅在 `regs_return_value(regs) == 0` 时执行，与 `CG_DATA_FREEZE` 对齐。
  - **验证**：`android15-6.6/clockguard.ko` 编译通过（0 警告）；`clockguard-smoke.c` 新增 `native_cross_proc_thread_ok` 探测以同时兼容已修补与未修补内核（未修补分支额外断言目标线程 `VIRT > 0` 且不同线程时间戳不相同）；QEMU `bootA` 与 `android15-6.6` 均为 `native_thread_clock=0`、`native_cross_proc_thread_ok=0`、`411 PASS / 0 FAIL`、`TEST EXIT 0`（其余 KMI 尚未重编）。OnePlus 13 实机加载验证 `cg_probe2` 在 `4595`（`lspd`）和 `4763` 上 4 项 syscall 与原生内核完全一致（`thr` 全为 `-1/22`）；`luna.safe.luna 1.4.5.1` 在仅冻结 `target_pids=4595`（`delta_hits=99`、`slots=1`、`missed=0`）和原 `target_comms`（含 `lspd,app_process64`，`delta_hits=4525`、`slots=46`、`missed=0`）两组下均由「高危风险 / 检测到环境异常」恢复为「可信环境 8/8」。测试后已清理 `/data/local/tmp` 临时文件并恢复设备上原安装的 `clockguard.ko`（磁盘模块未覆盖，待确认后替换）。
- **待真机验证**：F5/F6 的实际纳秒级时序差、SELinux 下 `/proc/modules`/`/sys/module` 等环境痕迹的可见性、`do_cpu_nanosleep` 内联情况（syscall 入口改写已不依赖它）、PROF/VIRT 计时粒度、32 位 compat 路径，以及其余 KMI（5.10–6.18）重编验证。
