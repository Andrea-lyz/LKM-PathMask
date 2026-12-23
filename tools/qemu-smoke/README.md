# PathMask QEMU 冒烟测试

跨 KMI 验证 `pathmask.ko` 能否正常 insmod、解析 target_paths、过滤 getdents
返回值的最小化测试。**不需要 Android userspace、KernelSU、刷机**，只用 GKI
裸内核 + busybox initramfs，单轮通常数秒，watchdog 上限 120 秒。

## 用途

- 改完代码后做"换 KMI 不会编译失败、不会 insmod 崩、hook 能挂上"的 30 秒
  门槛验证。
- CI 矩阵 build 完每个 KMI 自动跑一遍，发版前拦回归。
- **不能**替代真机：FUSE/sdcardfs、SELinux、scope_mode=deny + UID 过滤、
  OEM 私有挂载这些场景这里测不到。

## 一次性环境准备

需要 WSL2 (Ubuntu 推荐) 或裸 Linux。Windows 主机：

```powershell
wsl --install -d Ubuntu-24.04
```

然后在 WSL 里：

```bash
sudo apt update
sudo apt install -y qemu-system-arm cpio gzip curl
```

## 目录布局

```
tools/qemu-smoke/
├── README.md            ← 你正在看
├── init                 ← initramfs 里的 PID 1 测试脚本
├── setup.sh             ← 一次性准备 (拷 Image / 拉 busybox / 拉 .ko)
├── build-initramfs.sh   ← 把 busybox + ko + init 打包成 initramfs
├── run-qemu.sh          ← 起 QEMU 跑一个 KMI 的测试
├── run-all.sh           ← 跑全部 KMI 的矩阵
├── app-hide-smoke.c     ← App/isolation/system UID 与 sysfs 目录项回归
└── work/                ← 自动生成 (kernels/ modules/ initramfs / busybox)
```

`work/` 在 .gitignore 里，里面才放真正的内核镜像和模块，仓库本身不臃肿。

## 第一次跑

```bash
cd tools/qemu-smoke

# 把 Image 从 Windows 路径拷过来 + 下载 busybox + 拉对应 KMI 的 .ko
./setup.sh /mnt/e/我开发的模块/Test

# 跑单个 KMI
./run-qemu.sh android13-5.15

# 或者跑全部
./run-all.sh
```

`setup.sh` 在第一次执行时：

- 自动遍历你给的 Windows 目录，按子目录名识别 KMI，拷 Image 到
  `work/kernels/<kmi>/Image`。
- 下载 busybox-aarch64 静态二进制到 `work/busybox`（约 1.1 MB）。
- 对每个 KMI 检查 `work/modules/<kmi>_pathmask.ko`：本地有就用，没有就
  从 GitHub Release `pathmask-latest` 自动拉。

后续你本地 build 出新 .ko 直接覆盖到 `work/modules/<kmi>_pathmask.ko` 即可。

## 测试做了什么

`init` 在 initramfs 里跑下面这套：

1. mount /proc /sys /dev
2. 创建 `/test/visible` 和 `/test/hidden` 两个目录
3. `insmod pathmask.ko target_paths=/test/hidden`
4. 读 `/sys/module/pathmask/parameters/resolved_count`，断言 = 1
5. `ls /test/`，断言看不到 `hidden`、看得到 `visible`
6. `stat /test/hidden`，断言 ENOENT
7. `dmesg | grep pathmask:`，打印 hook 注册日志
8. `poweroff -f` 让 QEMU 退出

每一步 PASS / FAIL 都打到串口，run-qemu.sh 抓串口输出，按 `=== TEST EXIT 0 ===`
判断成败。

## ClockGuard / app-hide 扩展

`init` 在 ClockGuard 加载后还会用 `app-hide-smoke` 验证独立的 `app_hide_path`（支持最多 4 条逗号分隔路径）：
空 Deny 规则仅靠该目标加载、Global 下 root/system 仍可见、普通 App、SDK 沙箱 `20123`、App-Zygote
UID、普通 isolated UID 和多用户 App 的 `stat` / 后代访问 / 参数 open/read /
`/sys/module` 目录项隐藏，以及运行时清除、重新设置后的可见性恢复。脚本还明确检查
`app_hide_notifier=1`；最后直接 `rmmod` 并重新 insmod ClockGuard，分别在单路径与多路径（同时隐藏 `clockguard` 与 `pathmask`）下确认 module
notifier 仅清除了退出的 `clockguard` 规则（保留 `pathmask` 隐藏），不会发生陈旧 inode 误匹配。这些是裸内核结果；Android
SELinux 对 `readdir` 的额外限制仍需真机分别验证。若某个内核无法解析 notifier，
模块会降级运行并通过该参数暴露状态，不能把 direct rmmod 自动清理当作已保证。

ClockGuard 还提供默认关闭的 `hit_log` 诊断开关和只读 `hit_log_seq`。QEMU 中的 `log`、`log-timer`、`log-nanosleep` 模式分别覆盖普通读取（含同进程兄弟线程放行且不污染日志）、定时器重定向和 `posix_cpu_nsleep`；`log-priority` 先制造 64 次未匹配读取、再制造 1 次匹配读取，验证匹配与未匹配独立限频，避免低 PID 扫描淹没目标记录。`init` 会验证关闭时无日志、基础记录恰好两条、timer 重定向恰好一条、字段与目标名、限频优先级，以及不出现 sleeper 内部假目标。`freeze-f2` 额外覆盖跨进程 `MAKE_THREAD_CPUCLOCK` 睡眠虚拟化（及 `block` 下自身线程 `EINVAL`、跨进程拦截）、非 leader TID `EINVAL` 一致性、只读 `rqtp` 页、`EINTR` 不改写 `req`/`rem`、非法 `timespec` 校验、`TIMER_ABSTIME {0,0}` 撤防及非零过去时间立即到期。真机排查时可按 `docs/clockguard-plan.md` 的说明临时开启，但限频、KMI 探针路径和 printk 开销会影响记录数量与时序测量。`init` 还会直接读取并断言内核默认 `target_comms` 包含 `sui,daemon,busybox`，防止内核与包装默认值漂移。

## 退出码

| 退出码 | 含义 |
|---|---|
| 0 | 全部断言通过 |
| 1 | 有断言失败（看输出确定哪一步） |
| 124 | QEMU 120 秒 watchdog 超时（内核可能没起来或者死循环） |
| 其它 | 环境问题 (qemu 没装、Image 找不到、busybox 缺) |

## 调试

启动 QEMU 时加 `-s -S` 让它停在 entry 等 gdb，配合 `vmlinux` 可以单步。
本套件没默认开因为 `vmlinux` 一份 443 MB，按需自己加。
