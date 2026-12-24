# PathMask 路径遮罩小白使用说明

PathMask 是一个 Android GKI/arm64 内核模块演示项目。它可以把指定路径在指定 App 面前伪装成“不存在”。请只在你自己的设备或你有明确授权的设备上测试。

当前版本：**v2.9.5**（versionCode **65**）。本版为热修复版本，修复 2.9.4 无限重启的
根因（#40）：ClockGuard 的 `cg_sleeper` 内核线程此前永久处于 `TASK_UNINTERRUPTIBLE`
（D 态），在启用 `hung_task_panic=1` 或 `llkd` / OEM D 态看门狗的设备上会于开机
约 1–2 分钟后触发内核 panic 并反复重启。现改为 `TASK_IDLE` 休眠；命中的跨进程
按线程时钟读取改为虚拟化返回而不再泄漏 `-EINVAL`；PathMask 仅在注册/注销
notifier 两个符号同时解析成功时才注册，`getdents_exit` 与 `sys_openat2_entry`
改用原子安全的 raw 用户拷贝；`service.sh` 在加载伴随模块前先评估开机失败保护。
完整说明见[更新日志](update/changelog.md)。

## ⚠️ 重要提示

**PathMask 不是为了对抗游戏反作弊 / Root 检测而设计的**，它只是一个通用的 VFS 路径遮罩演示模块。把它套到游戏上属于不当使用，存在以下风险：

- 游戏反作弊可能把"系统能看见但目标 UID 看不见"的 kretprobe 行为识别为内核外挂信号。
- 一旦被判定为外挂，账号可能被临时或永久封禁；部分游戏会进一步封设备 / 硬件指纹。
- 本项目不会针对任何游戏反作弊做兼容测试，也不会跟进绕过检测的更新。

如果你坚持要用在这种场景，**封号、封机一切后果自负**。

## 我应该下载哪个文件

去 GitHub Release 下载和你设备 KMI 对应的模块包：

```text
android14-5.15_pathmask-ksu.zip
android14-6.1_pathmask-ksu.zip
android15-6.6_pathmask-ksu.zip
android16-6.12_pathmask-ksu.zip
android17-6.18_pathmask-ksu.zip
```

如果你的设备是 Android 15 / 6.6，就下载：

```text
android15-6.6_pathmask-ksu.zip
```

不要直接把 `.ko` 当 KernelSU 模块刷入。KernelSU 需要刷入的是 `*-ksu.zip`。

## 怎么安装

1. 打开 KernelSU 管理器。
2. 进入模块页。
3. 选择本地安装。
4. 选择对应的 `*_pathmask-ksu.zip`。
5. 安装完成后重启手机。

## 怎么确认是否加载成功

打开终端或 adb shell：

```sh
su
grep '^pathmask ' /proc/modules
```

有类似输出就说明内核模块已经加载：

```text
pathmask 28672 0 - Live 0x0000000000000000 (O)
```

也可以看参数：

```sh
cat /sys/module/pathmask/parameters/target_paths
cat /sys/module/pathmask/parameters/scope_mode
cat /sys/module/pathmask/parameters/deny_uids
```

## WebUI 怎么用

KernelSU 管理器里进入 PathMask 的 WebUI。

底部是「主页｜配置｜设置」。在**主页**选择作用模式，**配置**页立即显示对应编辑器。选择本身不切换运行规则；保存好配置后，在主页点「应用所选模式」，或者在共享路径编辑器里点「保存并热重载」。

| 模式 | 配置页 |
| --- | --- |
| 全局 | 只编辑共享路径，不显示应用列表。 |
| 黑名单 | 搜索应用，进入详情编辑各自的路径并保存草稿。应用黑名单模式后，再在列表点「应用到模块」确认草稿。没有启用的应用路径时，不使用旧版共享路径。 |
| 白名单 | 先编辑共享路径，再使用下方应用开关。打开表示**手动加入白名单**，不会进入详情；运行中的共享路径豁免状态另行显示。 |

两个应用列表都可按应用名称、包名或 UID 搜索。「设置」里提供语言、防护、诊断、日志、报告等入口。旧版「共享路径 + 统一黑名单应用」编辑器已彻底移除。

**升级与迁移规则：**

- **全新安装**：默认进入黑名单模式（`rule_mode=deny`）和空应用列表；全局、白名单、黑名单三套配置完全独立，按需在「配置」页分别编辑。
- **从 v2.8.3 升级（原为全局 / 白名单模式）**：不做逐应用迁移，直接将原 `target_path.conf` / `hide_dirents.conf` 拷贝到对应模式的独立配置文件（`global_*` 或 `allow_*`）并写入 `rule_mode.conf`，不影响另外两种模式。
- **从 v2.8.3 升级（原为黑名单模式）**：首次开机会自动将旧版黑名单（`deny_packages.conf` 及可唯一解析到普通应用的 `deny_uids.conf`）× `target_path.conf` 中当前存在的固定路径迁移为逐应用 `app_profiles.conf`（目录过滤沿用 `hide_dirents.conf`），并在 WebUI 主页展示一次性迁移提示。含 `???`、`*` 等通配的动态路径（如 Scene 的随机 `/dev/<hash>`）、当前不存在的路径、未安装应用和无法解析的 UID 会跳过并列出；若展开后超过内核 256 条活跃路径上限，按配置顺序先启用满 256 条，超出的应用以停用状态保留在 `app_profiles.conf` 中供后续调整。旧文件保留在磁盘上不删除，但不再被模块和 WebUI 读取。
- **三模式完全解耦**：全局（`global_target_path.conf` / `global_hide_dirents.conf`）、白名单（`allow_target_path.conf` / `allow_hide_dirents.conf` / `allow_*.conf`）、黑名单（`app_profiles.conf`）互不共享、互不覆盖，切换模式不再跨模式搬运路径。

别人问你“为什么模块未加载”时，让他点：

```text
设置 -> 诊断 -> 生成诊断 -> 复制诊断报告
```

把完整报告发出来，比截图靠谱。

## 防护页是什么

`防护` 是 2.6.0 新增的隔离防护。Android 的隔离进程（`android:isolatedProcess` 声明的服务）会从 zygote 继承 gid 3009（AID_READPROC），可以绕过 hidepid 遍历全部 `/proc`，读取任意进程的 mountinfo / cmdline / maps，借此发现模块挂载——这就是 LSPosed Privisolated 披露的漏洞。打开开关后，伴生内核模块 procguard.ko 会在内核对隔离 UID（90000-99999）摘掉这个 gid，隔离进程之后只能看到自己的 `/proc/self`，进程遍历消失。

默认停用。启用或停用只加载或卸载 procguard，不热重载 PathMask；没有启用逐应用路径时，防护开关仍能独立生效。

注意它只封堵"进程遍历"这一层泄漏。如果启用后检测 demo 仍然 WARN 出本机挂载路径，那是第二层问题：隔离进程自己的 mountinfo 里就有模块挂载，需要自行排查其他涉及挂载的模块采用了什么挂载方式，以及 root 方案对隔离进程挂载命名空间的隐藏是否到位。详见页内的"预期与排查"卡片。

## 默认隐藏什么

新版本全新安装**不再预置任何默认隐藏路径或默认应用**，默认进入黑名单模式且三种模式初始均为空列表，由用户在 WebUI「配置」页按需添加。

从 v2.8.3 升级的设备会保留并自动迁移你此前配置的规则（见上文升级与迁移规则）。

## 保存和热重载有什么区别

`保存配置`：只写配置文件，重启后由开机脚本加载新配置。

`保存并热重载`：保存后立刻执行 `rmmod pathmask` 和 `insmod pathmask.ko`，不需要重启。

`暂停隐藏`：临时卸载 `pathmask`，隐藏立即停止；不会禁用模块，重启或再次点击“保存并热重载”会恢复。

`校验配置`：检查路径格式、黑名单/白名单是否为空、UID 是否为数字、目标路径当前是否存在、包名是否可能解析不到 UID。

热重载很方便，但如果某些内核或 KernelSU 环境不稳定，可能会黑屏重启。遇到这种情况就只保存配置，然后手动重启手机。

如果模块连续多次 `insmod` 失败，开机脚本会自动跳过后续加载，避免反复失败影响启动。修好配置后，在 WebUI 点击“保存并热重载”会重置这个保护并重新尝试加载。

## 常见问题

### 1. UI 显示模块未加载

先看：

```sh
su
grep '^pathmask ' /proc/modules
logcat -d -s pathmask
dmesg | grep -Ei 'pathmask|unknown symbol|invalid module|module_layout'
```

如果 `/proc/modules` 里没有 `pathmask`，说明模块确实没加载。

### 2. dmesg 没有 pathmask 日志

`dmesg` 是内核环形日志，旧日志可能被覆盖。判断模块是否加载，优先看：

```sh
grep '^pathmask ' /proc/modules
```

### 3. Unknown symbol / Invalid module format

通常是 `.ko` 和设备内核 KMI 不匹配，或者厂商内核裁剪了符号。请先换对应 KMI 的 Release 包。

如果日志里出现 `Unknown symbol filp_open`，说明你使用的是旧版 PathMask 包，请更新到新版 Release。

### 4. 黑名单 / 白名单模式不生效

检查 UID 是否解析到了：

```sh
cat /sys/module/pathmask/parameters/deny_uids
```

如果为空，说明包名没有解析到 UID。deny / allow 模式都会因此跳过加载，避免配置实际没有生效。确认 App 已安装、包名写对，或者在 WebUI 里直接填写 UID。

### 5. 路径没隐藏

检查目标路径是否在模块加载前存在：

```sh
cat /sys/module/pathmask/parameters/target_paths
ls -ld /你要隐藏的路径
```

路径不存在时加载模块，会被跳过。

## 一键排查命令

```sh
su
grep '^pathmask ' /proc/modules
ls -l /data/adb/modules/pathmask/pathmask.ko
cat /data/adb/pathmask/target_path.conf 2>/dev/null
cat /data/adb/pathmask/scope_mode.conf 2>/dev/null
cat /data/adb/pathmask/deny_packages.conf 2>/dev/null
cat /data/adb/pathmask/deny_uids.conf 2>/dev/null
cat /sys/module/pathmask/parameters/target_paths 2>/dev/null
cat /sys/module/pathmask/parameters/scope_mode 2>/dev/null
cat /sys/module/pathmask/parameters/deny_uids 2>/dev/null
logcat -d -s pathmask
dmesg | grep -Ei 'pathmask|unknown symbol|invalid module|module_layout'
```

## KSU 管理器更新按钮怎么部署

KernelSU 的 `module.prop` 支持 `updateJson=<url>`。PathMask 不能只放一个统一更新链接，因为不同 KMI 需要不同的 `.ko`，刷错包会加载失败。

现在的部署方式是按 KMI 拆分更新清单：

```text
update/android12-5.10.json
update/android13-5.10.json
update/android13-5.15.json
update/android14-5.15.json
update/android14-6.1.json
update/android15-6.6.json
update/android16-6.12.json
update/android17-6.18.json
```

GitHub Actions 打包时会自动给对应 zip 注入对应的 `updateJson`。例如：

```text
android15-6.6_pathmask-ksu.zip
updateJson=https://raw.githubusercontent.com/Andrea-lyz/LKM-PathMask/main/update/android15-6.6.json
```

这个 JSON 里的 `zipUrl` 再指向：

```text
https://github.com/Andrea-lyz/LKM-PathMask/releases/download/pathmask-latest/android15-6.6_pathmask-ksu.zip
```

以后发新版时需要做三件事：

1. 提高 `ksu-module/module.prop` 里的 `version` 和 `versionCode`。
2. 同步修改 `update/*.json` 里的 `version`、`versionCode` 和更新说明链接。
3. 推送到 `main`，等待 Actions 重新生成 Release 资产。

KSU 管理器判断是否有更新主要看 `versionCode`，所以每次发新版都要递增。

## 配置文件分别是干什么的

PathMask 的持久化配置都放在 `/data/adb/pathmask`。一般建议用 WebUI 改，手动查看或排查时可以看下面这些文件。

`/data/adb/pathmask/target_path.conf`

要隐藏的路径列表，一行一个绝对路径。空行和 `#` 开头的注释会被忽略。除非已开启 Scene debugfs 自动识别并找到运行时目标，否则模块加载前至少要有一个路径真实存在。

`/data/adb/pathmask/auto_scene_debugfs.conf`

Scene debugfs 自动识别开关，默认 `0`（关闭）。开启后，启动服务只在确认官方 Scene 包 `com.omarea.vtools` 已安装时，才会查找 `/dev` 下文件系统类型为 `debugfs`、SELinux 上下文为 `u:object_r:debugfs:s0` 的随机挂载点，并把完整挂载路径加入本次运行的隐藏列表。明确未安装 Scene 时会立即跳过，不消耗等待预算，也不会误匹配其他工具的 `/dev` debugfs。已有其他有效隐藏路径时，Scene 自动识别不再阻塞主服务：模块立即加载现有目标，最长 10 分钟的非阻塞后台监视器继续等待 Scene 挂载，并在发现后执行一次受控热重载。只有完全依赖 Scene、没有任何其他有效目标时，才保留原有共享前台等待截止时间。随机路径不会写入 `target_path.conf`，每次开机或热重载都会重新识别。最近一次结果保存在 `scene_debugfs_state` 和 `scene_debugfs_paths`，仅用于诊断。

正常开机仍保留加载前 10 秒稳定等待；WebUI 手动热重载和 Scene 后台补偿热重载发生在系统已经就绪之后，会跳过这段仅供开机使用的延迟，但仍保留原有 5 秒目标/UID 兜底等待。

`/data/adb/pathmask/scope_mode.conf`

隐藏范围。填 `deny` 表示黑名单模式，只对指定 App/UID 隐藏；填 `allow` 表示白名单模式，默认隐藏所有 App/UID，但指定 App/UID 被豁免；填 `global` 表示全局隐藏，所有进程都看不到目标路径。

`/data/adb/pathmask/hide_dirents.conf`

是否隐藏上级目录里的列表项。填 `1` 时，`ls /system_ext/app` 这类目录列表里也会过滤目标；填 `0` 时，只处理直接访问、stat/getattr 等检查。

`/data/adb/pathmask/deny_packages.conf`

黑名单包名列表，一行一个包名。只在 deny 模式下生效；这些包名会被隐藏。开机脚本会把包名解析成 UID，再传给内核模块。

`/data/adb/pathmask/deny_uids.conf`

直接填写黑名单 UID，一行一个数字。只在 deny 模式下生效。

`/data/adb/pathmask/allow_packages.conf`

白名单包名列表，一行一个包名。只在 allow 模式下生效；这些包名会被豁免，其它 App 默认看不到目标路径。

`/data/adb/pathmask/allow_uids.conf`

直接填写白名单 UID，一行一个数字。只在 allow 模式下生效。适合包名解析失败、测试 shell UID，或者你已经知道目标 App UID 的情况。

`/data/adb/pathmask/allow_system_uids.conf`

白名单模式下的系统 UID 放行预设，一行一个数字。默认是 `0`、`1000`、`2000`；删掉某一行后，root/helper、Android system 服务或 ADB/shell 也会按白名单规则被隐藏。

`/data/adb/pathmask/wait_seconds.conf`

开机时等待隐藏路径出现、以及 deny / allow 模式下等待包名解析为 UID 的总秒数预算。默认 60。两个等待阶段共用同一个截止时间，所以最坏情况下只会延迟这么多，而不是这一项的两倍。路径或包名出现得慢的设备可以调大；也可以在 WebUI 的「开机等待秒数」里直接改。

`/data/adb/pathmask/procguard.conf`

隔离防护开关，默认 `0`（停用）。填 `1` 时开机脚本会加载伴生模块 procguard.ko；在 WebUI「防护」页切换开关就是写这个文件，即时生效，不需要等重启。

`/data/adb/pathmask/write_op_policy.conf`

写入行为伪装策略，控制检测方对隐藏路径执行写操作（mkdir / Create / rename / 删除）时得到的错误码。`passthrough`（默认）不拦截写操作，由原生文件系统返回原厂错误码；`eacces` 让写操作返回与"路径真实不存在"一致的错误码（mkdir/Create 等返回 EACCES，删除/rename 源返回 ENOENT），阻断存在性反推；`enoent` 为旧版行为，一律返回 ENOENT。在 WebUI「防护」页切换，自动保存并热重载。

`/data/adb/pathmask/app_profiles.conf`

逐应用规则。在黑名单模式下，于 WebUI「配置」页确认后，只合并已修改的应用，内核确认后才保存。格式按应用分组：

```text
app <userId> <包名> <启用 0|1> <目录过滤 0|1>
path <绝对路径>
```

`path` 行属于它上面那条 `app` 行。只有启用且至少有一条路径的应用才生成运行规则；无有效 UID 的旧版作用域不会随逐应用模式一起加载。路径必须能解析，最长 255 个 UTF-8 字节，不允许逗号或分号。仅当 Android 用户和包名能唯一解析到普通应用 UID 时才接受；共享 UID、系统 UID、isolated 与 app-zygote 进程不纳入逐应用规则。开机脚本提交整份规则，校验失败会明确报错，不进行部分下发。

`/data/adb/pathmask/boot_state`

开机脚本运行到哪一阶段的状态文件，由 service.sh 自动写入：`init`、`waiting-targets`、`waiting-packages`、`loaded`、`already-loaded`、`paused`、`skipped-*`、`failed-*` 等。WebUI 健康检查会读它显示「正在等待，剩 X 秒」之类的进度，避免误以为没生效。手动改没意义，是观测用的。

## 自己打包

Windows PowerShell：

```powershell
.\tools\package_ksu.ps1 -KoPath .\kernel\out\android15-6.6\pathmask.ko -ProcguardKoPath .\kernel\out\android15-6.6\procguard.ko -Output .\out\pathmask-ksu.zip
```

指定隐藏路径：

```powershell
.\tools\package_ksu.ps1 -KoPath .\kernel\out\android15-6.6\pathmask.ko -Output .\out\pathmask-ksu.zip -TargetPath "/dev/scene,/system_ext/app/SoterService"
```

Linux / WSL：

```sh
sh tools/package_ksu.sh kernel/out/android15-6.6/pathmask.ko out/pathmask-ksu.zip
```

示例中的 KMI 要替换成设备实际的 KMI。两套脚本都会从文件名的 KMI 前缀或父目录
识别更新通道，显式指定路径也一样生效。不指定 ko 时会选择最新构建，因此有多个 KMI
产物时建议明确指定。Shell 自动包含同目录的 `procguard.ko`；PowerShell 需传入
`-ProcguardKoPath`。默认配置仍来自 `ksu-module/`，只有明确传入的参数才会覆盖。

## 自己从源码编译

已有 Docker 时，可以直接使用和 CI 相同版本的 DDK：

```sh
sh kernel/scripts/build-ddkk.sh android15-6.6
```

脚本先拉取并校验固定依赖，再清理和构建该 KMI，产物放在
`kernel/out/android15-6.6/`。默认 DDK 镜像版本是 `20260828`，
可用 `DDK_RELEASE` 环境变量覆盖。已在 DDK 内或已有内核构建目录时：

```sh
cd kernel
sh scripts/fetch-deps.sh
CONFIG_KSU=m CC=clang make KDIR=/path/to/kernel/build VER=android15-6.6
```

不传 `VER` 时使用 `out/local/`，不会自动设置标准 KMI 更新通道。
`deps.lst` 和 `.sdk-version` 使用完整提交 SHA；依赖目录版本不符或有本地修改时
会报错并保留现场，不会覆盖修改。`make format` 只处理 `src/` 中的自主源码。

如果发布的 ko 跟你的设备内核不兼容（例如 `disagrees about version of symbol module_layout`），可以用厂商开源的内核源码自己编一份精确兼容的 ko。

前提：

- Linux 环境（WSL2 / Ubuntu / Debian 均可）
- 厂商开源内核源码（如 MiCode/Xiaomi_Kernel_OpenSource 对应分支）
- Google AOSP prebuilt clang（跟你设备内核 banner 里的 clang 版本一致）

步骤概要：

```sh
# 1. 克隆厂商内核源码
git clone --depth=1 -b <你设备的分支> <厂商内核仓库> kernel-source

# 2. 配置 + 禁 LTO（避免内存爆炸）
cd kernel-source
make ARCH=arm64 LLVM=1 gki_defconfig
./scripts/config --file .config -d LTO_CLANG -d LTO_CLANG_THIN -e LTO_NONE -d CFI_CLANG
make ARCH=arm64 LLVM=1 olddefconfig

# 3. 编到 vmlinux.symvers 出来即可（不需要完整 vmlinux）
make ARCH=arm64 LLVM=1 LLVM_IAS=1 -j4 vmlinux
# 如果 BTF/pahole 报错可以忽略，只要 vmlinux.symvers 产出就行

# 4. 软链 Module.symvers
ln -sf vmlinux.symvers Module.symvers

# 5. 编 pathmask.ko
cd /path/to/lkm-build-OP13/kernel
sh scripts/fetch-deps.sh
KDIR=/path/to/kernel-source make VER=local ARCH=arm64 CC=clang LLVM=1 LLVM_IAS=1

# 6. 验证
modinfo out/local/pathmask.ko | grep vermagic
llvm-readelf -SW out/local/pathmask.ko | grep __versions  # 大小应非零
```

将 `kernel/out/local/pathmask.ko` 用 `tools/package_ksu.ps1` 或
`tools/package_ksu.sh` 打包成 KSU zip。`local` 不自动设置更新通道；
若需要对应的标准更新通道，构建时将 `VER` 改为设备实际 KMI。
