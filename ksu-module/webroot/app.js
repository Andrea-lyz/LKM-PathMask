// Set up a global error trap before anything else. If app.js fails to
// parse or any top-level statement throws synchronously, the WebUI
// would otherwise stay frozen on the HTML default status text with
// no clue what went wrong (the bottom-of-file try/catch can't catch
// errors thrown above it). This handler writes the error directly
// into #statusText so we can debug from the WebUI alone, without
// needing chrome://inspect to be reachable.
//
// It must never depend on anything declared further down this file.
// `uiLang` is a `let` and EN_TEXT a `const`, both initialised hundreds
// of lines below, so reading them from here before their initialiser
// has run throws a TDZ ReferenceError *inside the trap* -- which is
// precisely the window where the trap is most likely to fire, and the
// failure it would then report is the one thing that stays invisible.
// trapText() degrades to the Chinese source instead.
function trapText(zh, en) {
	try {
		return uiLang === "en" ? en : zh;
	} catch (error) {
		return zh;
	}
}

window.addEventListener("error", (event) => {
	const msg = event && event.message ? event.message : trapText("未知错误", "unknown error");
	const where = event && event.filename
		? `${event.filename}:${event.lineno}:${event.colno}`
		: "";
	const status = document.getElementById("statusText");
	if (status) {
		status.textContent = `${trapText("脚本错误：", "Script error: ")}${msg} ${where}`;
		status.classList.add("statusError");
	}
});
window.addEventListener("unhandledrejection", (event) => {
	const reason = event && event.reason;
	const msg = reason && reason.message ? reason.message
		: typeof reason === "string" ? reason : String(reason);
	const status = document.getElementById("statusText");
	if (status) {
		status.textContent = `${trapText("Promise 错误：", "Promise error: ")}${msg}`;
		status.classList.add("statusError");
	}
});

const MODULE_ID = "pathmask";
const LEGACY_MODULE_ID = "nohello-demo";
const MODULE_NAME = "pathmask";
const LEGACY_MODULE_NAME = "nohello";
const PROCGUARD_MODULE_NAME = "procguard";
const CLOCKGUARD_MODULE_NAME = "clockguard";
const DEFAULT_CLOCKGUARD_TARGET_COMMS = "keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox";
const MODDIR = `/data/adb/modules/${MODULE_ID}`;
const LEGACY_MODDIR = `/data/adb/modules/${LEGACY_MODULE_ID}`;
const CONFIGDIR = "/data/adb/pathmask";
const RELOAD_LOCK = `${CONFIGDIR}/.profile-apply-lock`;
const LEGACY_CONFIGDIR = "/data/adb/nohello";
const LOG_PAGE_LINES = 80;

// Recommended subset of __arm64_sys_* fallback hooks. faccessat is
// intentionally excluded: bisect data on real devices showed Holmes
// "Abnormal Environment 04" trips iff faccessat is hooked, regardless
// of whether the probe ever actually fires for Holmes' UID. Most
// sane callers go through faccessat2 / openat / newfstatat anyway,
// so leaving faccessat off costs almost nothing in coverage. See
// MODULE_PARM_DESC(syscall_hooks) and the kernel-side comment for
// the reasoning chain.
const ALL_SYSCALL_HOOKS = [
	"newfstatat",
	"statx",
	"faccessat",
	"faccessat2",
	"readlinkat",
	"openat",
	"openat2",
];
const DEFAULT_SYSCALL_HOOKS = ALL_SYSCALL_HOOKS.filter(
	(name) => name !== "faccessat",
);
const SYSCALL_HOOK_SET = new Set(ALL_SYSCALL_HOOKS);
const DEFAULT_ALLOW_SYSTEM_UIDS = ["0", "1000", "2000"];
const ALLOW_SYSTEM_UID_SET = new Set(DEFAULT_ALLOW_SYSTEM_UIDS);

const DEFAULT_WAIT_SECONDS = 60;
const DEFAULT_AUTO_SCENE_DEBUGFS = false;
const BOOT_POLL_INTERVAL_MS = 5000;
const BOOT_WAITING_STATES = new Set(["init", "waiting-targets", "waiting-packages"]);
const SCENE_BACKGROUND_STATES = new Set(["late-watching", "late-found-pending", "late-reload-retry"]);

const files = {
	targets: `${CONFIGDIR}/target_path.conf`,
	hideDirents: `${CONFIGDIR}/hide_dirents.conf`,
	globalTargets: `${CONFIGDIR}/global_target_path.conf`,
	globalHideDirents: `${CONFIGDIR}/global_hide_dirents.conf`,
	allowTargets: `${CONFIGDIR}/allow_target_path.conf`,
	allowHideDirents: `${CONFIGDIR}/allow_hide_dirents.conf`,
	scope: `${CONFIGDIR}/scope_mode.conf`,
	allowPackages: `${CONFIGDIR}/allow_packages.conf`,
	allowUids: `${CONFIGDIR}/allow_uids.conf`,
	allowSystemUids: `${CONFIGDIR}/allow_system_uids.conf`,
	waitSeconds: `${CONFIGDIR}/wait_seconds.conf`,
	enableSyscallHooks: `${CONFIGDIR}/enable_syscall_hooks.conf`,
	syscallHooks: `${CONFIGDIR}/syscall_hooks.conf`,
	autoSceneDebugfs: `${CONFIGDIR}/auto_scene_debugfs.conf`,
	sceneDebugfsPaths: `${CONFIGDIR}/scene_debugfs_paths`,
	sceneDebugfsState: `${CONFIGDIR}/scene_debugfs_state`,
	sceneDebugfsWatchStop: `${CONFIGDIR}/scene_debugfs_watch.stop`,
	bootState: `${CONFIGDIR}/boot_state`,
	failCount: `${CONFIGDIR}/load_fail_count`,
	failReason: `${CONFIGDIR}/load_fail_reason`,
	service: `${MODDIR}/service.sh`,
	ko: `${MODDIR}/pathmask.ko`,
	procguardKo: `${MODDIR}/procguard.ko`,
	procguardConf: `${CONFIGDIR}/procguard.conf`,
	clockguardKo: `${MODDIR}/clockguard.ko`,
	clockguardConf: `${CONFIGDIR}/clockguard.conf`,
	clockguardActionMode: `${CONFIGDIR}/clockguard_action_mode.conf`,
	clockguardDenyMode: `${CONFIGDIR}/clockguard_deny_mode.conf`,
	clockguardTargetComms: `${CONFIGDIR}/clockguard_target_comms.conf`,
	clockguardHideSysfs: `${CONFIGDIR}/clockguard_hide_sysfs.conf`,
	writeOpPolicy: `${CONFIGDIR}/write_op_policy.conf`,
	appProfiles: `${CONFIGDIR}/app_profiles.conf`,
	ruleMode: `${CONFIGDIR}/rule_mode.conf`,
	migrationReport: `${CONFIGDIR}/v2_migration_report`,
	resetBackupDir: `${CONFIGDIR}/.last-reset-backup`,
};

let apps = [];
let ruleScopeDraft = "";
let allowAppLoad;
let selectedPackages = new Set();
let allowUidText = "";
let modePaths = { global: [], allow: [] };
let modeHideDirents = { global: true, allow: true };
let activeSharedMode = "global";
let busy = false;
let mutationBusy = false;
const pendingReads = new Set();
let configRefreshSeq = 0;
let clockguardHideRefreshSeq = 0;
let clockguardHideStatus = { enabled: true, path: "", resolved: "", notifier: "" };
let lastSnapshot = {};
let logPages = { status: [], config: [], kernel: [], script: [] };
let activeLog = "status";
let activeLogPage = 0;
let lastReport = "";
let lastValidation = { errors: [], warnings: [], ok: [] };
let bootPollHandle = null;
let confirmDialogResolver = null;
let appDirectory = null;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const pathList = $("#pathList");
const appList = $("#appList");
const statusText = $("#statusText");
const toast = $("#toast");

/* ------------------------------------------------------------------
 * UI language (Simplified Chinese / English)
 *
 * The Simplified Chinese text in the markup and in the literals below
 * doubles as the translation key: EN_TEXT maps each Chinese source
 * string to its English wording, and t() returns the source unchanged
 * when an entry is missing. That keeps the Chinese build byte-identical
 * in behaviour, lets an unfinished translation degrade to Chinese
 * instead of showing empty labels, and keeps the gaps easy to find:
 * whatever still greps out of the markup and the literals in Chinese but
 * has no EN_TEXT entry is simply not translated yet.
 *
 * Static nodes opt in with data-i18n (text), data-i18n-lead (only the
 * leading text node of a label that is followed by a hint), data-i18n-html
 * (innerHTML for hints that embed <code>/<strong>) and data-i18n-title /
 * data-i18n-aria-label / data-i18n-placeholder / data-i18n-alt
 * (attributes). Everything
 * else is translated where the string is produced, through t().
 *
 * Placeholders written as {name} — or as {0}, {1} … when t() is called
 * with an array — are substituted from t()'s second argument in both
 * languages, so the Chinese rendering is unchanged as well.
 * ------------------------------------------------------------------ */

const UI_LANG_KEY = "pathmask.uiLang";
const UI_LANGS = ["zh", "en"];

const EN_TEXT = {
	// Top bar / navigation shell.
	"捐赠": "Donate",
	"刷新": "Refresh",
	"打开 GitHub 项目": "Open the GitHub project",
	"正在读取状态...": "Reading status...",
	"页面": "Pages",
	"界面语言": "Interface language",
	"中文界面": "Chinese interface",
	"主页": "Home",
	"设置": "Settings",
	"常规": "General",
	"主导航": "Main navigation",
	"应用所选模式": "Apply selected mode",
	"热重载未确认生效，请查看诊断。": "Reload did not confirm activation. Check diagnostics.",
	"设置已保存，但未确认防护状态，请查看诊断。": "The setting was saved, but protection status could not be confirmed. Check diagnostics.",
	"模式文件无效，重新应用一个模式可修复。": "The mode file is invalid. Apply a mode to repair it.",
	"逐应用规则": "Per-app rules",
	"内核当前确认 {0} 条逐应用路径。": "The kernel currently confirms {0} per-app paths.",
	"逐应用规则尚未收到内核确认。": "Per-app rules have not been confirmed by the kernel.",
	"高级 UID 选项": "Advanced UID options",
	"已自动迁移旧版规则": "Legacy rules migrated",
	"知道了": "Dismiss",
	"先在主页应用黑名单模式，再应用逐应用草稿。": "Apply Blacklist mode on Home before applying per-app drafts.",
	"开关只编辑手动白名单；运行中豁免状态另行显示（也可能来自高级 UID 或共享 UID）。": "Switches edit the manual whitelist. Active exemptions, which can also come from UID options or shared UIDs, are shown separately.",
	"将 {0} 手动加入白名单": "Add {0} to the manual whitelist",
	"共享路径：运行中已豁免": "Shared paths: currently exempt",
	"共享路径：运行中未豁免": "Shared paths: currently not exempt",
	"全局使用独立路径配置；配置页不需要选择应用。": "Global uses its own independent path list and does not require app selection.",
	"黑名单只使用各应用独立的隐藏路径配置。": "Blacklist uses each app’s own independent hidden path list.",
	"白名单使用独立路径配置，打开开关的应用豁免。": "Whitelist uses its own independent path list and exempts apps with their switch on.",
	"等待重启完成旧版规则迁移，或点击「应用所选模式」立即生效。": "Reboot to finish migrating legacy rules, or apply a mode now.",
	"已选「{0}」，尚未应用。请先保存对应规则。": "Selected “{0}”, not yet applied. Save its rules first.",
	"已保存模式：{0}。": "Saved mode: {0}.",
	"模式已保存，但当前未确认加载。": "Mode saved, but activation has not been confirmed.",
	"没有启用的应用路径，黑名单不会对任何应用生效。": "No app paths are enabled, so the blacklist affects no apps.",
	"正在应用所选模式...": "Applying selected mode…",
	"已应用「{0}」模式。": "Applied “{0}” mode.",
	"未能确认模式切换；保留已保存模式。": "Mode change could not be confirmed. The saved mode was not changed.",
	"模式切换失败，上一模式的运行状态也未确认。": "Mode change failed, and the prior runtime mode could not be confirmed.",
	"「{0}」模式尚未配置隐藏路径，请先到「配置」页添加并保存。": "No hidden paths are configured for “{0}” mode yet. Add and save paths on the Configuration page first.",
	"当前模式还没有配置隐藏路径，点击右上角「添加」新增。": "No hidden paths configured for this mode yet. Tap \"Add\" above to add one.",
	"新版配置资源不可用，当前模式未更改。": "The new configuration resources are unavailable. The current mode was not changed.",
	"新版配置资源未能加载，请重新安装模块包。": "Per-app configuration assets failed to load. Reinstall the module package.",
	"已将旧版黑名单的 {0} 条共享路径迁移到 {1} 个应用。": "Migrated {0} shared path(s) of the old blacklist to {1} app(s).",
	"旧版黑名单没有可迁移的路径，未创建应用配置。": "The old blacklist has no paths to migrate; no app settings were created.",
	"{0} 个已停用的应用配置保持停用。": "{0} disabled app setting(s) stay disabled.",
	"{0} 个应用因超过 256 条路径上限已停用保留，可在配置页调整。": "{0} app(s) were saved disabled due to the 256-path limit and can be adjusted in Configuration.",
	"{0} 条动态或无效路径": "{0} dynamic or invalid path(s)",
	"{0} 条当前不存在的路径": "{0} path(s) that do not exist now",
	"{0} 个未安装或无法解析的应用": "{0} app(s) not installed or not resolvable",
	"{0} 个无法解析的 UID": "{0} unresolved UID(s)",
	"已跳过：{0}。": "Skipped: {0}.",
	"、": ", ",
	"未迁移的路径：{0}": "Paths not migrated: {0}",
	"不存在的路径：{0}": "Missing paths: {0}",
	"未迁移的应用：{0}": "Apps not migrated: {0}",
	"未解析的 UID：{0}": "Unresolved UIDs: {0}",
	"已停用保留的应用：{0}": "Apps saved disabled: {0}",
	"{0} 个共享 UID 的应用已改为 UID 规则。": "{0} app(s) with a shared UID were migrated as UID rules.",
	"改为 UID 规则的应用：{0}": "Apps migrated as UID rules: {0}",
	// Shared-UID (sharedUserId) handling for per-app rules.
	"应用与其他应用共用 UID": "Apps share a UID with other apps",
	"以下应用通过 sharedUserId 与其他应用共用同一个 UID。内核按 UID 生效，无法只对其中一个应用隐藏，按应用规则应用会被整批拒绝。可以把规则转换为手动黑名单 UID 规则，它会同时作用于共用该 UID 的所有应用：":
		"These apps share one UID with other apps through sharedUserId. The kernel works per UID, so it cannot hide paths from just one of them, and applying them as per-app rules rejects the whole batch. You can convert the rules into manual blacklist UID rules, which apply to every app sharing that UID:",
	"转换为 UID 规则并应用": "Convert to UID rules and apply",
	"{0}（用户 {1}）": "{0} (user {1})",
	"UID {0} · 同时属于：{1}": "UID {0} · also owned by: {1}",
	"UID {0} 合并后的路径超过 {1} 条上限，未转换。": "UID {0} would exceed the {1}-path limit after merging; nothing was converted.",
	"没有需要应用的更改。": "There are no changes to apply.",
	"与 {0} 共用此 UID，应用时会提示转换为 UID 规则": "shares this UID with {0}; Apply will offer a UID rule instead",
	"{0} 与 {1} 共用 UID {2}，无法按应用单独隐藏。请改用手动黑名单 UID 规则（UID {2}）。":
		"{0} shares UID {2} with {1}, so it cannot be hidden per app. Use a manual blacklist UID rule (UID {2}) instead.",
	"应用 {0} 未在用户 {1} 中安装，无法解析其 UID。": "{0} is not installed for user {1}, so its UID cannot be resolved.",
	"{0} 的 UID {1} 不是用户 {2} 的普通应用 UID（尾号须在 10000–19999）。":
		"UID {1} of {0} is not an ordinary app UID of user {2} (app ID must be 10000–19999).",
	"无法查询用户 {0} 的已安装应用（cmd package / pm 调用失败或没有返回应用）。请稍后重试，或在诊断页查看「包管理器查询」。":
		"Could not list the installed apps of user {0} (cmd package / pm failed or returned no apps). Retry later, or check \"Package manager query\" on the Diagnostics page.",
	"无法确认 {0} 的 UID 归属。": "Could not verify the UID owner of {0}.",
	"包管理器查询": "Package manager query",
	"{0}：成功，{1} 条 package: 记录": "{0}: OK, {1} package: line(s)",
	"{0}：失败（退出码 {1}，{2} 条 package: 记录）{3}": "{0}: failed (exit code {1}, {2} package: line(s)){3}",
	"共享 UID 的应用规则": "Shared-UID app rules",
	"{0} 条已启用的 app 规则的 UID 被多个应用共用，应用/开机时会被拒绝；请改用手动黑名单 UID 规则：":
		"{0} enabled app rule(s) use a UID shared by several apps and will be rejected on apply/boot; use manual blacklist UID rules instead:",
	"  {0} -> uid {1}（共用：{2}）": "  {0} -> uid {1} (shared with: {2})",
	"升级迁移失败": "Upgrade migration failed",
	"service.sh 未能自动迁移旧版规则，请重启或点击「应用所选模式」重试。{0}": "service.sh could not auto-migrate legacy rules. Reboot or tap \"Apply selected mode\" to retry.{0}",
	"请先在主页应用所选模式。": "Apply the selected mode on Home first.",
	"已保存配置；切换模式请返回主页。": "Configuration saved. Return to Home to change the active mode.",
	"无法读取已安装应用，可点击加载重试。": "Could not read installed apps. Use Load to retry.",
	"应用到模块": "Apply to module",
	"再点一次「应用到模块」确认；规则会写入模块并热重载。": "Click \"Apply to module\" again to confirm; the rules are written and the module is reloaded.",
	"正在应用逐应用规则...": "Applying per-app rules...",
	"应用失败：{0}": "Applying failed: {0}",
	"无法读取模块已有规则，不能应用草稿。可刷新后重试。": "Unable to read the module configuration. Drafts cannot be applied. Refresh to retry.",
	"没有可应用的草稿；无法确定 Android 用户的草稿未写入。": "No applicable drafts. Drafts without an Android user were not written.",
	"已确认 {0} 条逐应用路径；{1} 个草稿的 Android 用户未知，未写入。": "The kernel confirmed {0} per-app paths. {1} drafts with an unknown Android user were not written.",
	"内核已确认 {0} 条逐应用路径，配置已保存。": "The kernel confirmed {0} per-app paths and the configuration was saved.",
	"模块已有规则": "Module profile",
	"无法校验现有逐应用配置，未覆盖文件。": "The existing per-app configuration could not be verified. No file was overwritten.",
	"同一应用的配置已被修改。请记下未应用的更改，重新打开 WebUI 后再编辑。": "This profile changed in another session. Note your unapplied edits, then reopen WebUI and edit again.",
	"合并后的规则无效或超过上限。": "The merged profiles are invalid or exceed the limit.",
	"无法创建规则暂存文件。": "Unable to create a staging file for the profiles.",
	"没有收到内核生效确认。": "No confirmation was received from the kernel.",
	"搜索名称、包名或 UID": "Search by name, package, or UID",
	"包含系统应用": "Include system apps",
	"显示更多": "Show more",
	"返回应用列表": "Back to app list",
	"草稿 · 未应用": "Draft · not applied",
	"应用功能": "App features",
	"应用功能（草稿）": "App features (draft)",
	"启用此应用配置": "Enable this app profile",
	"目录列表过滤": "Directory listing filter",
	"此应用还没有草稿路径。": "This app has no draft paths.",
	"撤销更改": "Discard changes",
	"保存草稿": "Save draft",
	"有草稿": "Has draft",
	"无法读取应用列表，请确认已在 KernelSU WebUI 中打开后重试。": "Could not read apps. Open PathMask in KernelSU WebUI and retry.",
	"没有匹配的应用": "No matching apps",
	"已显示 {0} 个，共匹配 {1} 个应用": "Showing {0} of {1} matching apps",
	"这条路径已经添加。": "That path has already been added.",
	"已保存草稿（未应用）": "Draft saved (not applied)",
	"此草稿的路径数量已达上限。": "This draft has reached the path limit.",
	// Detail footer feedback: save / discard / remove UID.
	"已保存": "Saved",
	"有未保存的更改（离开此页时自动暂存）": "Unsaved changes (kept automatically when you leave)",
	"已应用到模块": "Applied to module",
	"草稿已保存，需「应用到模块」后生效。": "Draft saved. Tap \"Apply to module\" to make it take effect.",
	"去应用": "Go to Apply",
	"已撤销更改，恢复为模块当前规则。": "Changes discarded; back to the module's current rule.",
	"撤销": "Undo",
	"删除 UID {0} 的规则？": "Remove the rule for UID {0}?",
	"将删除此 UID 的全部隐藏路径与开关。删除会先记为草稿，点击「应用到模块」后才会从模块中移除。":
		"This removes all hidden paths and switches for this UID. The removal is staged as a draft and only leaves the module after you tap \"Apply to module\".",
	"此 UID 尚未应用到模块，删除后会丢弃它的草稿。": "This UID has not been applied to the module yet; removing it discards its draft.",
	"删除": "Remove",
	"UID {0} 已标记为待删除，点击「应用到模块」后生效。": "UID {0} is marked for removal. Tap \"Apply to module\" to make it take effect.",
	"已删除 UID {0} 的草稿。": "Draft for UID {0} removed.",
	"已恢复 UID {0}。": "UID {0} restored.",
	"防护": "Guard",
	"诊断": "Health",
	"日志": "Logs",
	"报告": "Report",
	"保存配置": "Save config",
	"暂停隐藏": "Pause hiding",
	"保存并热重载": "Save & reload",

	// Status summary cards.
	"模块状态": "Module",
	"作用模式": "Scope",
	"隐藏路径": "Hidden paths",
	"作用 UID": "Target UIDs",
	"白名单 UID": "Allowlist UIDs",
	"黑名单 UID": "Denylist UIDs",
	"未知": "Unknown",
	"已加载": "Loaded",
	"旧模块已加载": "Legacy module loaded",
	"未加载": "Not loaded",

	// Scope presets.
	"全局": "Global",
	"白名单": "Allowlist",
	"黑名单": "Denylist",

	// Path rows.
	"组": "Group",
	"删": "Del",
	"删除路径": "Remove path",
	"可选 OR 组名。同名组内任一行命中即视为该组满足，所有未分组的行仍需各自存在":
		"Optional OR group name. One hit inside a group satisfies that group; every ungrouped row still has to exist on its own.",
	"勾选后隐藏匹配项的父目录（dir:）。对随机父目录场景必须勾选":
		"Hide the parent directory of the match instead of the entry itself (dir:). Required for random parent directories.",
	"/system/app/example 或 /dev/???/marker":
		"/system/app/example or /dev/???/marker",

	// Mask tab.
	"英文界面": "English interface",
	"状态总览": "Status overview",
	"路径配置说明": "Path configuration help",
	"添加": "Add",
	"自动识别 Scene debugfs": "Auto-detect Scene debugfs",
	"路径": "Path",
	"父级": "Parent",
	"作用范围": "Scope",
	"从 ls 列表中抹掉": "Remove from ls output",
	"在父目录的 <code>ls</code> 结果里抹掉这一行（hook <code>getdents64</code>），让上级目录看起来更\"干净\"。<strong>不影响</strong>父目录本身是否存在，也跟下方路径行里的「父级」是两件事。":
		"Drop this row from the parent directory's <code>ls</code> output (hooks <code>getdents64</code>) so the parent looks cleaner. It does <strong>not</strong> affect whether the parent directory exists, and it is a different thing from the Parent toggle in the path rows below.",
	"syscall 兜底": "syscall fallback",
	"用 kretprobe 拦下 stat / access / readlink / openat 等 7 个 arm64 syscall 入口，绕开 ThinLTO 内联导致的 hook 漏触发。默认勾上 6 个，唯独不挂 <code>faccessat</code>（实测 Holmes \"Abnormal Environment 04\" 通过 <code>access(F_OK)</code> 时序识别这一个 syscall 的 trampoline 开销）。":
		"Hook 7 arm64 syscall entries (stat / access / readlink / openat and friends) with kretprobes, so ThinLTO inlining cannot hide the calls. Six of them are on by default; <code>faccessat</code> is the only one left unhooked, because on a real device Holmes \"Abnormal Environment 04\" trips on the trampoline cost of that single syscall through <code>access(F_OK)</code> timing.",
	"选择具体 syscall（高级）": "Pick individual syscalls (advanced)",
	"取消勾选某项即不挂对应的 kretprobe。<strong>不推荐勾选 <code>faccessat</code></strong>：会触发 Holmes 04，且大多数应用的 <code>access(path)</code> 在 flag=0 时走的是 <code>faccessat2</code>，<code>faccessat</code> 主要被 timing 探测器使用。":
		"Unchecking an entry leaves its kretprobe unhooked. <strong>Leave <code>faccessat</code> unchecked</strong>: it trips Holmes 04, and most apps' <code>access(path)</code> with flag=0 goes through <code>faccessat2</code> anyway, so <code>faccessat</code> is mostly used by timing detectors.",
	"不推荐": "not recommended",
	"access(path), F_OK 时序探测面": "access(path), F_OK timing surface",
	"open() 主路径": "open() main path",
	"open() 新接口": "open() new interface",
	"系统应用": "System apps",
	"加载": "Load",
	"直接填写 UID": "Enter UIDs directly",
	"每行一个 UID": "One UID per line",
	"白名单系统 UID 放行": "Always allow system UIDs",
	"仅 allow 模式生效。勾选表示这些系统/调试 UID 不被隐藏；取消勾选后它们也会按白名单规则被屏蔽。":
		"Only applies in allowlist mode. Checked means these system / debug UIDs are never hidden; unchecked applies the allowlist rule to them as well.",
	"root / su / 文件管理器 helper": "root / su / file manager helper",
	"开机等待秒数": "Boot wait time",
	"路径出现 + 包名解析的总等待秒数": "Total wait for paths + package resolution",
	"默认 60 秒。开机时 service.sh 会用这一段时间等待隐藏路径出现，并在 deny / allow 模式下等待包名解析为 UID。两个阶段共用同一段预算，到期就跳过加载。包名解析慢的设备可以调大。":
		"60 seconds by default. At boot service.sh spends this budget waiting for hidden paths to appear, and in deny / allow mode for package names to resolve into UIDs. Both stages share the budget; once it runs out the load is skipped. Raise it on devices where package resolution is slow.",

	// Status line, toasts and per-scope copy (rendered from JS).
	"正在处理，请稍等": "Still working, one moment",
	"正在读取配置...": "Reading configuration...",
	"正在刷新...": "Refreshing...",
	"正在保存...": "Saving...",
	"正在热重载...": "Reloading...",
	"正在暂停隐藏...": "Pausing hiding...",
	"正在生成诊断...": "Running diagnostics...",
	"正在校验配置...": "Validating configuration...",
	"正在加载应用...": "Loading apps...",
	"正在加载历史诊断...": "Loading diagnostic history...",
	"正在刷新日志...": "Refreshing logs...",
	"正在恢复默认配置...": "Restoring defaults...",
	"正在应用写入伪装策略...": "Applying the write policy...",
	"模块已加载": "Module loaded",
	"模块未加载": "Module not loaded",
	"应用白名单": "App allowlist",
	"应用黑名单": "App denylist",
	"应用列表": "App list",
	"全局模式：所有应用都会看不到隐藏路径，应用列表不会参与判断。":
		"Global mode: every app loses sight of the hidden paths; the app list is not consulted.",

	// Auto-detected Scene debugfs status (rendered from JS).
	"已保存，热重载或重启后开始自动识别":
		"Saved. Auto-detection starts after a hot reload or reboot.",
	"已关闭，热重载或重启后移除已识别路径":
		"Disabled. Detected paths are dropped after a hot reload or reboot.",
	"已识别：{path}": "Detected: {path}",
	"已识别 {count} 个 /dev debugfs 挂载点": "Detected {count} /dev debugfs mount points",
	"未安装 Scene，已跳过自动识别": "Scene is not installed, auto-detection skipped",
	"前台扫描未找到，后台监视 Scene 挂载":
		"Not found by the foreground scan; watching for Scene mounts in the background",
	"已发现晚启动挂载点，正在受控热重载…":
		"Late mount point found, reloading under control…",
	"已发现挂载点，自动热重载正在重试": "Mount point found, retrying the automatic reload",
	"已发现挂载点，但自动热重载失败": "Mount point found, but the automatic reload failed",
	"后台监视超时，可在 Scene 启动后手动热重载":
		"Background watch timed out; hot reload manually once Scene starts",
	"正在等待 Scene debugfs 挂载点…": "Waiting for the Scene debugfs mount point…",
	"自动识别失败，请查看诊断日志": "Auto-detection failed, check the diagnostic log",
	"本次未识别到挂载点，其他隐藏路径不受影响":
		"No mount point detected this time; other hidden paths are unaffected",
	"热重载或重启时自动识别": "Detected automatically on hot reload or reboot",

	// Bridge / boot failures (the WebUI still renders when these fire).
	"KernelSU WebUI API 不可用": "The KernelSU WebUI API is not available",
	"命令失败：{errno}": "Command failed: {errno}",
	"命令超时（{0} 秒），已放弃等待": "The command timed out after {0}s and was abandoned",
	"读取失败": "Failed to read the configuration",
	"脚本初始化失败": "Script initialisation failed",

	// The two global error traps translate through trapText() with
	// inline literals instead of t(), because they can fire while
	// EN_TEXT and uiLang are still in their TDZ. Nothing for them is
	// keyed here.

	// Health list (Diagnostics tab).
	"拦截后端": "Interception backend",
	"VFS 后端生效中（vfs_hooks_active={0}，missed={1}）。":
		"VFS backend active (vfs_hooks_active={0}, missed={1}).",
	"VFS 部分生效，已自动混合回退（vfs_hooks_active={0}/2，missed={1}）。":
		"VFS partially active with automatic hybrid fallback (vfs_hooks_active={0}/2, missed={1}).",
	"Syscall 回退后端运行中（vfs_hooks_active=0，missed={0}）。":
		"Syscall fallback backend running (vfs_hooks_active=0, missed={0}).",
	"探针丢弃计数 missed={0}。": "Probe missed count: {0}.",
	"旧 nohello 模块仍在运行": "The legacy nohello module is still running",
	"卸载旧模块并重启后再安装 PathMask。":
		"Uninstall the old module, reboot, then install PathMask.",
	"查看脚本日志和内核日志，重点找 ko 缺失、KMI 不匹配、UID 为空或目标路径不存在。":
		"Check the script log and the kernel log for a missing .ko, a KMI mismatch, an empty UID list, or target paths that do not exist.",
	"pathmask.ko 不存在": "pathmask.ko is missing",
	"{0} 缺失，重新安装模块包。": "{0} is missing; reinstall the module package.",
	"模块文件存在": "Module file present",
	"procguard.ko 缺失": "procguard.ko is missing",
	"procguard.conf 为启用但模块包里没有 procguard.ko，隔离防护不可用。":
		"procguard.conf enables it, but the module package has no procguard.ko, so the isolated-process guard is unavailable.",
	"隔离防护生效中": "Isolated-process guard active",
	"procguard 已加载，已拦截 {0} 次 readproc 查询。":
		"procguard is loaded and has blocked {0} readproc lookups.",
	"隔离防护已启用但未加载": "Isolated-process guard enabled but not loaded",
	"在「防护」页重新切换一次开关，或点「保存并热重载」。":
		"Toggle it once on the Guard tab, or press Save & reload.",
	"隔离防护已停用": "Isolated-process guard disabled",
	"隔离进程仍可遍历 /proc；需要时到「防护」页启用。":
		"Isolated processes can still walk /proc; enable it on the Guard tab when you need it.",
	"clockguard.ko 缺失": "clockguard.ko is missing",
	"clockguard.conf 为启用但模块包里没有 clockguard.ko，跨进程 CPU 时钟防护不可用。":
		"clockguard.conf enables it, but the module package has no clockguard.ko, so the cross-process CPU clock guard is unavailable.",
	"跨进程 CPU 时钟防护生效中": "Cross-process CPU clock guard active",
	"clockguard 已加载：精确冻结生效（已冻结 {0} 次，槽位 {1}，策略：{2}）。":
		"clockguard is loaded: precision freeze active (frozen {0} reads, {1} slots, mode: {2}).",
	"clockguard 已加载：全局拦截生效（已拦截 {0} 次，返回码：{1}）。":
		"clockguard is loaded: blanket block active (blocked {0} calls, errno: {1}).",
	"跨进程 CPU 时钟防护已启用但未加载": "Cross-process CPU clock guard enabled but not loaded",
	"跨进程 CPU 时钟防护已停用": "Cross-process CPU clock guard disabled",
	"普通应用仍可读取跨进程 CPU 时钟；需要时到「防护」页启用。":
		"Regular apps can still read cross-process CPU clocks; enable it on the Guard tab when you need it.",
	"{0}为空": "{0} is empty",
	"{0} 模式下没有包名或 UID，service.sh 会跳过加载。":
		"No package names or UIDs in {0} mode, so service.sh skips the load.",
	"，系统 UID {0} 个": ", {0} system UIDs",
	"{0}模式有目标": "{0} mode has targets",
	"包名 {0} 个，直接 UID {1} 个{2}。": "{0} package names, {1} direct UIDs{2}.",
	"隐藏路径为空": "No hidden paths",
	"至少保留一个存在的路径，否则模块不会加载。":
		"Keep at least one path that exists, otherwise the module will not load.",
	"仅依赖 Scene 自动识别": "Relies on Scene auto-detection only",
	"如果等待时间内没有识别到 /dev debugfs，模块将跳过加载。":
		"If no /dev debugfs mount shows up within the wait budget, the module skips the load.",
	"隐藏路径配置有效": "Hidden path configuration is valid",
	"{0} 条路径（当前模式下被自身隐藏，跳过 stat 探测）。":
		"{0} paths (hidden from the current mode itself, so the stat probe is skipped).",
	"内核已解析 {0}/{1} 条路径（当前模式下 stat 会被自身拦截，故跳过用户态探测）。":
		"The kernel resolved {0}/{1} paths (stat is intercepted by the module in the current mode, so the userspace probe is skipped).",
	"内核未解析到任何路径": "The kernel resolved no paths at all",
	"配置了 {0} 条路径但内核加载时全部跳过；可能配置变更后未重启或热重载。":
		"{0} paths are configured but every one was skipped at load time; the configuration may have changed without a reboot or hot reload.",
	"部分路径未解析": "Some paths were not resolved",
	"内核仅解析了 {0}/{1} 条路径，剩余的在加载时不存在被跳过；查看 dmesg 找具体哪一条。":
		"The kernel resolved only {0}/{1} paths; the rest did not exist at load time and were skipped. Check dmesg to see which one.",
	"有路径当前不存在": "Some paths do not exist right now",
	"不存在的路径会在内核加载时被跳过。":
		"Paths that do not exist are skipped when the kernel loads the module.",
	"{0} 条路径。": "{0} paths.",
	"Scene 自动识别配置尚未应用": "The Scene auto-detection setting is not applied yet",
	"点击“保存并热重载”或重启后生效。": "Press Save & reload or reboot to apply it.",
	"Scene debugfs 已自动识别": "Scene debugfs was detected automatically",
	"运行时路径已加入内核目标。": "The runtime path was added to the kernel targets.",
	"设备未安装 Scene": "Scene is not installed on this device",
	"已跳过自动识别，不等待，也不会匹配其他工具创建的 /dev debugfs。":
		"Auto-detection is skipped: nothing is waited for, and /dev debugfs mounts created by other tools are not matched.",
	"正在后台等待 Scene 挂载": "Waiting for a Scene mount in the background",
	"其他有效路径已立即加载；后台发现 Scene debugfs 后会执行一次受控热重载。":
		"Other valid paths loaded immediately; once Scene debugfs appears, one controlled hot reload runs.",
	"已发现晚启动的 Scene debugfs": "A late-starting Scene debugfs was found",
	"正在尝试将动态路径补充进内核目标。": "Adding the dynamic path to the kernel targets.",
	"Scene 自动补充热重载失败": "The Scene auto-append hot reload failed",
	"挂载点已经识别，但未确认进入内核目标；请手动点击“保存并热重载”。":
		"The mount point was detected but is not confirmed in the kernel targets; press Save & reload manually.",
	"Scene 后台启动监视超时": "The background watch for Scene timed out",
	"Scene 启动后可手动点击“保存并热重载”。": "Start Scene, then press Save & reload manually.",
	"本次未识别到 Scene debugfs": "No Scene debugfs was detected this time",
	"其他有效隐藏路径仍会正常加载；可在 Scene 运行后再次热重载。":
		"Other valid hidden paths still load normally; hot reload again once Scene is running.",
	"Scene debugfs 自动识别失败": "Scene debugfs auto-detection failed",
	"无法读取 mountinfo 或 stat SELinux 上下文，查看脚本日志。":
		"Could not read mountinfo or stat the SELinux context; check the script log.",
	"连续加载失败保护已触发": "The repeated-failure skip guard tripped",
	"保存并热重载会重置保护并重新尝试加载。":
		"Save & reload resets the guard and retries the load.",
	"最近发生过加载失败": "A load failure happened recently",
	"配置错误": "Configuration error",
	"配置警告": "Configuration warning",
	"配置校验": "Configuration check",
	"模块被禁用": "Module disabled",
	"删除 disable 文件或在 KernelSU 管理器中启用模块。":
		"Delete the disable file or enable the module in KernelSU Manager.",
	"发现旧配置目录": "Legacy configuration directory found",
	"{0} 存在，PathMask 会尝试迁移但不会自动删除。":
		"{0} exists; PathMask tries to migrate it but never deletes it automatically.",

	// Relative timestamps and taint decoding used by the report.
	"0 (干净)": "0 (clean)",
	"{0} (未识别)": "{0} (unrecognised)",
	"{0} 秒前": "{0}s ago",
	"{0} 分钟前": "{0} min ago",
	"{0} 小时前": "{0}h ago",
	"{0} 天前": "{0}d ago",

	// Diagnostic fact gathering.
	"权限被拒（SELinux / capabilities / dmesg_restrict）":
		"Permission denied (SELinux / capabilities / dmesg_restrict)",
	"dmesg_restrict=1（系统锁定，root WebUI shell 也无权读，部分 OnePlus / OEM ROM 默认如此）":
		"dmesg_restrict=1 (locked down: even a root WebUI shell cannot read it; the default on some OnePlus / OEM ROMs)",
	"dmesg 命令失败（{0}）": "dmesg command failed ({0})",
	"dmesg 无 pathmask 相关行": "no pathmask lines in dmesg",

	// Verdict (Diagnostics tab).
	"模块在跑，但 conf 已被修改且未热重载（{0}）":
		"Module is running, but the conf changed without a hot reload ({0})",
	"sysfs 显示的运行参数和 *.conf 不一致；说明你改完 conf 没点「保存并热重载」也没重启。":
		"The running sysfs parameters do not match *.conf: the conf was edited without Save & reload and without a reboot.",
	"用「保存并热重载」让新配置生效，或者重启。":
		"Press Save & reload to apply the new configuration, or reboot.",
	"模块在跑，但只解析到 {0}/{1} 条目标路径":
		"Module is running, but only {0}/{1} target paths resolved",
	"剩余路径在加载时不存在，被内核 skip 了。":
		"The remaining paths did not exist at load time and were skipped by the kernel.",
	"看「dmesg pathmask 相关」段里 'not found (err=...)' 行确认是哪一条。":
		"Look for the 'not found (err=...)' lines in the dmesg section to see which one.",
	"如果是带 ??? 的 glob 行匹配不到，是预期的（路径未生成）；如果是字面路径，多半拼错了或路径被系统改过。":
		"A ??? glob that matches nothing is expected (the path was not created yet); a literal path is most likely misspelled or was changed by the system.",
	"{0}/{1} 个{2}包名当前无法解析为 UID":
		"{0}/{1} {2} package names cannot be resolved to a UID right now",
	"未解析：{0}": "Unresolved: {0}",
	"包名拼错、应用未安装、或者它是隔离进程（隔离 UID 在 90000-98999 / 99000-99999 范围，PM 查不到）。":
		"The name may be misspelled, the app may not be installed, or it may be an isolated process (isolated UIDs live in 90000-98999 / 99000-99999, which PM cannot resolve).",
	"对照「应用{0}」面板里实际显示的包名；如果是隔离进程，手填直接 UID。":
		"Compare against the names actually shown on the App {0} panel; for an isolated process, type the UID directly.",
	"修好 conf 后点「保存并热重载」让新的 UID 解析生效。":
		"Fix the conf, then press Save & reload so the new UID resolution takes effect.",
	"hook 已挂上但从未被任何进程触发":
		"Hooks are installed but no process has ever triggered them",
	"已经过去 {0}，dmesg 里没有任何 'hook fired (first time)' 行。":
		"{0} have passed and dmesg still has no 'hook fired (first time)' line.",
	"说明黑名单里的 UID 实际上从未访问过目标路径，或者它们用了 PathMask 还没覆盖的 syscall。":
		"That means the denylisted UIDs never touched a target path, or they reached it through a syscall PathMask does not cover yet.",
	"如果你期望某个应用被拦截：在 logcat -s pathmask 里搜 hook fired，或者让应用重新启动后重测。":
		"If you expected an app to be intercepted: search for hook fired in logcat -s pathmask, or restart the app and retest.",
	"PathMask 正在运行（已实战触发：{0}）":
		"PathMask is running (already triggered in the wild: {0})",
	"PathMask 正在运行": "PathMask is running",
	"如果实际表现仍异常（被检测到、目标可见），用「校验配置」检查是否所有目标都被解析。":
		"If behaviour still looks wrong (detection hits, visible targets), use Configuration check to confirm every target resolved.",
	"模块被 KSU 禁用": "Module disabled by KernelSU",
	"在 KernelSU 管理器中启用 PathMask，或删除 {0}/disable / remove。":
		"Enable PathMask in KernelSU Manager, or delete {0}/disable / remove.",
	"启用后重启或点「保存并热重载」。": "After enabling, reboot or press Save & reload.",
	"模块文件 pathmask.ko 缺失": "The module file pathmask.ko is missing",
	"重新刷入对应 KMI 的 ksu zip。": "Flash the ksu zip that matches this KMI again.",
	"确认 {0} 在重启后存在。": "Confirm that {0} exists after a reboot.",
	"连续 {0} 次 insmod 失败，已自动跳过加载":
		"{0} insmod failures in a row, so the load was skipped automatically",
	"失败原因：{0}": "Failure reason: {0}",
	"修复底层原因（看下方建议）后再重试。":
		"Fix the underlying cause (see the suggestions below) and retry.",
	"在「快速操作」点「校验配置」找具体原因；修好后用「保存并热重载」即可重置失败保护。":
		"Use Configuration check under Quick actions to find the cause; once fixed, Save & reload resets the failure guard.",
	"最近发生过 {0}/3 次 insmod 失败": "{0}/3 recent insmod failures",
	"下次开机会再试一次；继续失败将触发跳过保护。":
		"The next boot tries once more; further failures trip the skip guard.",
	"如果反复失败，可查看下方 dmesg 与「内核环境」段确认具体原因。":
		"If it keeps failing, check the dmesg and Kernel environment sections below for the exact cause.",
	"dmesg 或 insmod 输出显示 KMI / OEM 内核符号 CRC 不兼容（看下方 dmesg 与「内核环境」段）。":
		"dmesg or insmod output indicates a KMI / OEM kernel symbol CRC mismatch (see dmesg and Kernel environment below).",
	"失败发生在模块初始化时的 kallsyms 符号恢复（并非 KMI / CRC 不兼容）。":
		"The failure happened during kallsyms symbol recovery in module init (not a KMI / CRC mismatch).",
	"请在 {0}/symres.conf 写入 probe 后保存或重启，或升级到支持 kretprobe 自动回退的版本。":
		"Write probe into {0}/symres.conf and reboot/reload, or update to a build with automatic kretprobe fallback.",
	"模块在初始化阶段返回错误（并非 KMI / CRC 不兼容），请看下方 dmesg「模块初始化错误」段。":
		"The module returned an error during initialization (not a KMI / CRC mismatch); see the module init errors section in dmesg below.",
	"重点看下方「dmesg pathmask 相关」段确认具体原因（可能是 KMI / CRC 不兼容、符号解析失败或模块参数错误）。":
		"Check the dmesg section below for the exact cause (possible KMI / CRC mismatch, symbol resolution failure, or invalid module parameter).",
	"service.sh 等待目标路径超时": "service.sh timed out waiting for target paths",
	"开机时 wait_seconds 内目标路径仍不可见，所以 service.sh 主动跳过加载（这是预期行为，不算 bug）。":
		"The target paths never became visible within wait_seconds at boot, so service.sh skipped the load on purpose (expected behaviour, not a bug).",
	"重启一次通常能恢复（系统第一次冷启动挂载较慢）。":
		"One reboot usually clears it (mounts are slow on the first cold boot).",
	"如果反复出现，把 {0}/wait_seconds.conf 调到 90 或 120 秒。":
		"If it keeps happening, raise {0}/wait_seconds.conf to 90 or 120 seconds.",
	"allow 白名单没有解析到任何 UID": "The allowlist resolved no UIDs at all",
	"deny 模式下没有解析到任何 UID": "No UIDs resolved in denylist mode",
	"allow 模式至少需要一个能解析到 UID 的白名单应用。":
		"Allowlist mode needs at least one allowlisted app that resolves to a UID.",
	"deny 模式至少需要一个能解析到 UID 的应用。":
		"Denylist mode needs at least one app that resolves to a UID.",
	"在「应用{0}」里勾选应用，或在「直接 UID」里手填，然后保存并重启。":
		"Tick apps on the App {0} panel or type UIDs directly, then save and reboot.",
	"目标路径列表为空": "The target path list is empty",
	"在「隐藏路径」里至少添加一条路径，否则模块没东西可隐藏，service.sh 会跳过加载。":
		"Add at least one path under Hidden paths; otherwise there is nothing to hide and service.sh skips the load.",
	"失败保护跳过加载": "The failure guard skipped the load",
	"清掉失败计数（点「保存并热重载」会自动清）后再试。":
		"Clear the failure counter (Save & reload does it automatically) and retry.",
	"旧 nohello 模块仍在内核里": "The legacy nohello module is still in the kernel",
	"卸载旧的 nohello 模块再装 PathMask，或者直接在 KernelSU 管理器里把 nohello 禁用并重启。":
		"Uninstall the old nohello module before installing PathMask, or disable nohello in KernelSU Manager and reboot.",
	"service.sh 报告 {0}": "service.sh reports {0}",
	"详情：{0}": "Details: {0}",
	"service.sh 觉得加载成功，但 /proc/modules 里没有 pathmask":
		"service.sh believes the load succeeded, but /proc/modules has no pathmask",
	"模块加载后又被卸载了，或者 insmod 返回 0 但内核拒绝了模块。":
		"The module was unloaded again, or insmod returned 0 while the kernel rejected it.",
	"重启一次再生成诊断；仍然这样的话看「dmesg pathmask 相关」段（如果可读）。":
		"Reboot and run diagnostics again; if it persists, read the dmesg section below (when readable).",
	"service.sh 仍在 {0} 阶段": "service.sh is still in the {0} stage",
	"等几秒后再生成诊断，让开机脚本走完。":
		"Wait a few seconds and run diagnostics again so the boot script can finish.",
	"用户从 WebUI 暂停了隐藏": "Hiding was paused from the WebUI",
	"点「保存并热重载」恢复。": "Press Save & reload to resume.",
	"service.sh 似乎从未被调度执行": "service.sh never seems to have run",
	"没有 /data/adb/pathmask/boot_state 说明开机脚本根本没跑过。":
		"There is no /data/adb/pathmask/boot_state, so the boot script never ran.",
	"先重启一次（这一类问题在 OnePlus / OxygenOS 上首次安装后很常见，重启后正常）。":
		"Reboot once first (common on OnePlus / OxygenOS right after the first install; it settles after a reboot).",
	"重启后还是这样，确认 KSU 管理器里 PathMask 是「已启用」状态。":
		"If it persists after a reboot, make sure PathMask is Enabled in KernelSU Manager.",
	"模块未加载，原因不在已知列表里":
		"The module is not loaded and the cause is not in the known list",
	"先重启一次（很多偶发问题靠重启就能解决）。":
		"Reboot once first (that clears most one-off failures).",
	"还有问题的话，从 root shell 跑：`insmod /data/adb/modules/pathmask/pathmask.ko ; echo exit=$?` 看完整错误，然后把这份诊断 + 这条命令的输出发给开发者。":
		"If it still fails, run this from a root shell: `insmod /data/adb/modules/pathmask/pathmask.ko ; echo exit=$?` and send the developer this report plus that output.",

	// Key facts block.
	"模块加载状态": "Module state",
	"未在 /proc/modules": "not in /proc/modules",
	"模块文件": "Module file",
	"{0} 缺失": "{0} is missing",
	"{0} 字节, sha1={1}": "{0} bytes, sha1={1}",
	"KSU 启用": "Enabled in KSU",
	"模块被禁用（disable / remove flag）": "Module disabled (disable / remove flag)",
	"未被禁用": "not disabled",
	"开机阶段": "Boot stage",
	"boot_state 不存在（service.sh 未执行）": "boot_state missing (service.sh did not run)",
	"失败计数": "Failure count",
	"（含 {0} 条运行时自动识别路径）": " (including {0} runtime auto-detected paths)",
	"（部分路径加载时不存在被 skip）": " (some paths did not exist at load time and were skipped)",
	"路径解析": "Path resolution",
	"内核解析 {0} / 配置 {1}{2}": "kernel {0} / configured {1}{2}",
	"写入伪装策略": "Write policy",
	"（配置为 {0}，未热重载）": " (configured as {0}, not hot reloaded)",
	"符号解析": "Symbol resolution",
	"（KallRecon 未就绪，已自动回退）": " (KallRecon unavailable; fell back automatically)",
	"{0}（symres={1}{2}）{3}": "{0} (symres={1}{2}){3}",
	"VFS（path_lookupat + do_filp_open，vfs_hooks_active={0}）":
		"VFS (path_lookupat + do_filp_open, vfs_hooks_active={0})",
	"混合回退（vfs_hooks_active={0}/2）": "Hybrid fallback (vfs_hooks_active={0}/2)",
	"Syscall 回退（vfs_hooks_active=0）": "Syscall fallback (vfs_hooks_active=0)",
	"探针丢弃": "Missed probes",
	"{0} 次（kretprobe maxactive 曾耗尽）": "{0} (kretprobe maxactive exhausted)",
	"0 次": "0",
	"hook 命中": "Hook hits",
	"已实战触发：{0}": "Triggered in the wild: {0}",
	"挂载 {0} 个，但 dmesg 中尚未见任何 'fired (first time)' 行（开机不久或作用 UID 未访问目标）":
		"{0} hooked, but dmesg has no 'fired (first time)' line yet (early after boot, or the target UIDs have not touched a target)",
	"主动跳过的 hook": "Deliberately unhooked",
	"conf 已修改但内核仍在用旧值（点「保存并热重载」）":
		"conf changed but the kernel still runs the old values (press Save & reload)",
	"{0}/{1} 个包名全部解析成功": "all {0}/{1} package names resolved",
	"{0}/{1} 个包名解析成功，{2} 个失败": "{0}/{1} package names resolved, {2} failed",
	"包名→UID 解析": "Package name to UID",
	"  …+{0} 个未列出": "  …+{0} more not listed",
	"sysfs 孤立 UID": "Orphan UIDs in sysfs",
	"{0}（来源不明，多半是删过包名但没热重载）":
		"{0} (origin unknown; probably package names were removed without a hot reload)",
	"无": "none",
	" … (共 {0} 个)": " … ({0} total)",
	"其他 LKM": "Other LKMs",
	"{0}（说明本机能加载 LKM）": "{0} (so this device can load LKMs)",

	// dmesg / kernel environment / procguard sections of the report.
	"(dmesg 中没有 pathmask 相关行)": "(no pathmask lines in dmesg)",
	"--- raw dmesg pathmask 相关 ---": "--- raw dmesg pathmask lines ---",
	"(空)": "(empty)",
	"内核版本": "Kernel version",
	"(读不到 uname -r)": "(uname -r unavailable)",
	"内核 KMI": "Kernel KMI",
	"{0}（请确认安装的 zip 也是这个 KMI）":
		"{0} (make sure the installed zip matches this KMI)",
	"{0}（{1}）— OEM 改过 GKI；dmesg 可见 CRC / unknown symbol 错误，多半就是这里不兼容。换 SukiSU / KernelPatch 或自编内核试试":
		"{0} ({1}) — the OEM changed the GKI; CRC / unknown symbol errors in dmesg usually come from here. Try SukiSU / KernelPatch or a self-built kernel",
	"{0}（{1}）— OEM 改过 GKI，但当前 dmesg 未见 CRC / unknown symbol 拒绝信号":
		"{0} ({1}) — the OEM changed the GKI, though dmesg shows no CRC / unknown symbol rejection",
	"{0}（{1}）— OEM 改过 GKI，CRC 理论上可能不兼容，但当前模块跑得正常":
		"{0} ({1}) — the OEM changed the GKI, so a CRC mismatch is theoretically possible, but the module runs fine right now",
	"OEM 后缀": "OEM suffix",
	"{0}（如果 insmod 报 invalid module format，多半是 page size 不一致）":
		"{0} (if insmod reports invalid module format, the page size probably differs)",
	"内核污染位": "Kernel taint",
	"dmesg 权限": "dmesg access",
	"可读": "readable",
	"内核拒绝信号": "Kernel rejection signals",
	"dmesg 含 {0} 行 CRC / unknown symbol / invalid module 错误，看下方 dmesg 段获取具体行":
		"dmesg has {0} lines of CRC / unknown symbol / invalid module errors; see the dmesg section below for the exact lines",
	"已加载: {0}": "Loaded: {0}",
	"存在": "present",
	"缺失": "missing",
	"1（启用）": "1 (enabled)",
	"0（停用）": "0 (disabled)",
	"是": "yes",
	"否": "no",

	// Report skeleton.
	"PathMask 诊断报告\n（点「生成诊断」后这里会出现可复制报告）":
		"PathMask diagnostic report\n(press Run diagnostics to fill this with a copyable report)",
	"PathMask 诊断报告": "PathMask diagnostic report",
	"生成时间: {0}": "Generated: {0}",
	"模块版本: {0}": "Module version: {0}",
	"=== 结论 ===": "=== Verdict ===",
	"建议：": "Suggestions:",
	"=== 关键事实 ===": "=== Key facts ===",
	"=== 内核环境 ===": "=== Kernel environment ===",
	"=== 配置文件 ===": "=== Configuration files ===",
	"(未采集)": "(not collected)",
	"=== procguard（隔离防护） ===": "=== procguard (isolated-process guard) ===",
	"=== clockguard（跨进程 CPU 时钟防护） ===": "=== clockguard (cross-process CPU clock guard) ===",
	"=== 脚本日志 logcat ===": "=== Script log (logcat) ===",
	"(无 pathmask 相关 logcat{0})": "(no pathmask logcat lines{0})",
	"=== dmesg pathmask 相关 ===": "=== dmesg pathmask lines ===",
	"(dmesg 不可读：{0})": "(dmesg unreadable: {0})",
	"=== 原始数据 ===": "=== Raw data ===",
	"--- 模块状态 ---": "--- Module state ---",

	// Copy toasts, app loading, procguard panel and boot state.
	"没有可复制内容": "Nothing to copy",
	"已复制": "Copied",
	"已加载 {0} 个应用": "Loaded {0} apps",
	"共 {0} 个应用": "{0} apps",
	"显示前 {0} 个，共匹配 {1} 个应用；输入包名或应用名可缩小范围":
		"Showing the first {0} of {1} matches; type a package or app name to narrow it down",
	"当前模块包未包含 procguard.ko，防护不可用":
		"This module package does not include procguard.ko, so the guard is unavailable",
	"procguard 已加载：已拦截 {0} 次隔离进程对 gid {1} 的查询（missed={2}）":
		"procguard loaded: blocked {0} isolated-process lookups for gid {1} (missed={2})",
	"已启用但尚未加载：重新切换一次开关或热重载后生效":
		"Enabled but not loaded yet: toggle the switch again or hot reload",
	"已停用：隔离进程仍可遍历 /proc": "Disabled: isolated processes can still walk /proc",
	"隔离防护已启用": "Isolated-process guard enabled",
	"当前模块包未包含 clockguard.ko，防护不可用":
		"This module package does not include clockguard.ko, so the guard is unavailable",
	"，后端={0}": ", backend={0}",
	"clockguard 已加载：精确冻结 {0} 次（槽位={1}，hooked={2}，missed={3}{4}）":
		"clockguard loaded: frozen {0} reads (slots={1}, hooked={2}, missed={3}{4})",
	"clockguard 已加载：已拦截 {0} 次跨进程时钟查询（策略={1}，hooked={2}，missed={3}{4}）":
		"clockguard loaded: blocked {0} cross-process clock lookups (policy={1}, hooked={2}, missed={3}{4})",
	"已停用：普通应用仍可读取跨进程 CPU 时钟":
		"Disabled: regular apps can still read cross-process CPU clocks",
	"跨进程 CPU 时钟防护已启用": "Cross-process CPU clock guard enabled",
	"跨进程 CPU 时钟防护已停用": "Cross-process CPU clock guard disabled",
	"防护策略已切换为「精准冻结」": "Guard mode switched to precision freeze",
	"防护策略已切换为「全局拦截」": "Guard mode switched to blanket block",
	"防护策略已保存为 {0}（将于启用后生效）": "Guard mode saved as {0} (applies when enabled)",
	"冻结目标已更新并热生效": "Freeze targets updated and hot-applied",
	"冻结目标已保存（将于启用后生效）": "Freeze targets saved (applies when enabled)",
	"拦截返回码已切换为 {0}": "Block errno switched to {0}",
	"拦截返回码已保存为 {0}（将于启用后生效）": "Block errno saved as {0} (applies when enabled)",
	"开机服务正在准备": "The boot service is starting",
	"service.sh 已开始执行，正在加载配置。":
		"service.sh has started and is loading the configuration.",
	"正在等待隐藏路径出现": "Waiting for hidden paths to appear",
	"还需等待最多 {0} 秒，超时仍不存在的路径会被跳过。{1}":
		"Up to {0}s left; paths that still do not exist are skipped when it expires.{1}",
	"等待已超时，模块可能已跳过加载。{0}":
		"The wait timed out; the module may have skipped the load.{0}",
	"正在等待包名解析为 UID": "Waiting for package names to resolve to UIDs",
	"还需等待最多 {0} 秒，超时未解析到 UID 会跳过加载。{1}":
		"Up to {0}s left; unresolvable UIDs are skipped when it expires.{1}",
	"上次开机时模块已存在": "The module was already loaded at the last boot",
	"service.sh 检测到 pathmask 已被加载，跳过 insmod。":
		"service.sh found pathmask already loaded and skipped insmod.",
	"所有隐藏路径在等待结束时仍不存在":
		"No hidden path existed when the wait ended",
	"service.sh 跳过加载。可调大等待秒数或检查路径是否拼写正确。{0}":
		"service.sh skipped the load. Raise the wait, or check the paths for typos.{0}",
	"allow 白名单未解析到任何 UID": "The allowlist resolved no UIDs",
	"deny 模式下未解析到任何 UID": "No UIDs resolved in denylist mode",
	"service.sh 跳过加载。检查包名是否拼写正确，或填写直接 UID。{0}":
		"service.sh skipped the load. Check the package names for typos, or enter UIDs directly.{0}",
	"隐藏路径配置为空": "The hidden path list is empty",
	"service.sh 立即退出。{0}": "service.sh exits immediately.{0}",
	"连续加载失败保护跳过加载": "The repeated-failure guard skipped the load",
	"保存并热重载会重置保护并重试。{0}":
		"Save & reload resets the guard and retries.{0}",
	"旧 nohello 模块占据内核": "The legacy nohello module occupies the kernel",
	"卸载旧模块后重启即可加载 PathMask。{0}":
		"Uninstall the old module and reboot to load PathMask.{0}",
	"pathmask.ko 文件丢失": "The file pathmask.ko is gone",
	"重新安装模块包。{0}": "Reinstall the module package.{0}",
	"insmod 失败": "insmod failed",
	"查看内核日志找 vermagic / unknown symbol / module_layout 等原因。{0}":
		"Check the kernel log for vermagic / unknown symbol / module_layout and similar.{0}",
	"WebUI 已暂停隐藏": "Hiding is paused from the WebUI",
	"热重载或重启后会恢复加载。": "A hot reload or reboot resumes loading.",

	// Configuration validation.
	"隐藏路径为空。": "The hidden path list is empty.",
	"隐藏路径必须是绝对路径：{0}": "A hidden path must be absolute: {0}",
	"隐藏路径不能包含英文逗号：{0}":
		"A hidden path cannot contain an ASCII comma: {0}",
	"组名不能包含冒号或空白：{0}":
		"A group name cannot contain a colon or whitespace: {0}",
	"重复路径会被重复传入内核：{0}":
		"A duplicate path is passed to the kernel twice: {0}",
	"UID 只能填写数字：{0}": "A UID must be a number: {0}",
	"等待秒数为空，将使用默认值 {0}。": "The wait is empty; the default of {0} is used.",
	"等待秒数只能填写正整数：{0}": "The wait must be a positive integer: {0}",
	"等待秒数必须大于 0。": "The wait must be greater than 0.",
	"等待秒数较大（{0}s），开机加载会变慢。":
		"The wait is long ({0}s); boot loading will be slower.",
	"{0}模式下至少需要选择一个包名、填写一个 UID，或勾选系统 UID 放行。":
		"{0} mode needs at least one package name, one UID, or a system UID exemption.",
	"模块文件不存在：{0}": "The module file does not exist: {0}",
	"内核仅解析了 {0}/{1} 条路径（当前模式下 stat 会被自身拦截，跳过用户态校验）。":
		"The kernel resolved only {0}/{1} paths (stat is intercepted by the module in the current mode, so the userspace check is skipped).",
	"当前所有隐藏路径都不存在，service.sh 会等待后跳过加载。":
		"None of the hidden paths exist right now; service.sh waits and then skips the load.",
	"{0} 条隐藏路径当前不存在，内核加载时会跳过这些路径。":
		"{0} hidden paths do not exist right now and will be skipped when the kernel loads the module.",
	"当前选择的包名可能都无法解析 UID，开机服务可能会跳过加载。":
		"None of the selected package names may resolve to a UID; the boot service may skip the load.",
	"{0} 个包名当前未在 packages.list 中找到。":
		"{0} package names are not in packages.list right now.",
	"配置校验通过。": "Configuration check passed.",
	"配置校验未通过": "Configuration check failed",
	"配置有 {0} 个错误": "{0} configuration errors",
	"配置校验有警告": "Configuration check has warnings",
	"配置校验通过": "Configuration check passed",
	"校验完成：{0} 个警告": "Check finished: {0} warnings",

	// Save / reload / pause flows.
	"已保存，重启后生效": "Saved; takes effect after a reboot",
	"跟随原厂": "OEM default",
	"伪装不存在": "Pretend it does not exist",
	"旧版行为": "Legacy behaviour",
	"写入伪装已切换为「{0}」": "Write policy switched to {0}",
	"热重载完成；未安装 Scene，已跳过自动识别":
		"Hot reload done; Scene is not installed, so auto-detection was skipped",
	"热重载完成，后台继续等待 Scene 启动":
		"Hot reload done; still watching for Scene in the background",
	"热重载完成，但当前未识别到 Scene debugfs":
		"Hot reload done, but no Scene debugfs was detected",
	"热重载完成": "Hot reload done",
	"隐藏已暂停，热重载可恢复": "Hiding paused; a hot reload resumes it",
	"隐藏已暂停": "Hiding paused",
	"logcat 不可读（{0}）": "logcat unreadable ({0})",
	"诊断已生成": "Diagnostics generated",
	"诊断报告已生成": "Diagnostic report generated",
	"（暂无历史诊断。每次点「生成诊断」会自动保存一份。）":
		"(No history yet. Every Run diagnostics saves one snapshot.)",
	"正在启用隔离防护...": "Enabling the isolated-process guard...",
	"正在停用隔离防护...": "Disabling the isolated-process guard...",
	"正在启用跨进程 CPU 时钟防护...": "Enabling cross-process CPU clock guard...",
	"正在停用跨进程 CPU 时钟防护...": "Disabling cross-process CPU clock guard...",
	"正在切换防护策略...": "Switching clockguard mode...",
	"正在应用冻结目标...": "Applying freeze target comms...",
	"正在切换拦截返回码...": "Switching clockguard errno policy...",
	"正在启用 Scene 自动识别...": "Enabling Scene auto-detection...",
	"正在停用 Scene 自动识别...": "Disabling Scene auto-detection...",
	"正在应用 Scene 自动识别...": "Applying Scene auto-detection...",
	"已关闭 Scene 自动识别": "Scene auto-detection turned off",

	// Inline fallbacks that live inside larger templates.
	"很久": "a long while",
	"查看内核日志。": "check the kernel log.",
	"(未解析)": "(unresolved)",
	"无 pathmask 相关 logcat": "no pathmask logcat lines",
	"{0}/3：{1}": "{0}/3: {1}",

	// Guard tab.
	"隔离防护": "Isolated-process guard",
	"启用隔离防护(procguard)": "Enable the isolated-process guard (procguard)",
	"隔离进程会从 zygote 继承 gid 3009(AID_READPROC)，可以遍历全部 <code>/proc/&lt;pid&gt;</code> 并读取任意进程的 mountinfo / cmdline / maps，借此发现 Magisk/KSU 模块挂载(LSPosed Privisolated 披露)。启用后由 procguard.ko 在内核 <code>in_group_p()</code> 处让该 gid 对隔离 UID(90000-99999)失效，<code>/proc/self</code> 不受影响。开关默认关闭，由你决定是否启用。":
		"Isolated processes inherit gid 3009 (AID_READPROC) from zygote, which lets them walk every <code>/proc/&lt;pid&gt;</code> and read any process's mountinfo / cmdline / maps, exposing Magisk/KSU module mounts (disclosed by LSPosed Privisolated). With the guard on, procguard.ko makes that gid fail for isolated UIDs (90000-99999) inside the kernel's <code>in_group_p()</code>; <code>/proc/self</code> is unaffected. The switch is off by default; enabling it is your call.",
	"跨进程 CPU 时钟防护": "Cross-process CPU clock guard",
	"启用跨进程 CPU 时钟防护(clockguard)": "Enable cross-process CPU clock guard (clockguard)",
	"隐藏 ClockGuard sysfs 痕迹": "Hide ClockGuard sysfs traces",
	"默认开启": "On by default",
	"ClockGuard 启用时，通过 pathmask 的独立 App 规则一并隐藏 <code>/sys/module/clockguard</code> 与 <code>/sys/module/pathmask</code>（若 procguard 已加载则含 <code>/sys/module/procguard</code>），普通 App、SDK 沙箱与 isolated UID 不能再 stat 或读取其参数；root/system 不受影响。目录列表跟随现有的 hide_dirents 设置。需要新版 pathmask.ko，关闭 ClockGuard 时只保存此偏好。若内核无法注册 module notifier，stat 遮罩仍可用，但 direct rmmod 不会自动清理，界面会明确显示降级状态。":
		"When ClockGuard is enabled, an independent pathmask app rule hides <code>/sys/module/clockguard</code> and <code>/sys/module/pathmask</code> (plus <code>/sys/module/procguard</code> when loaded) from regular apps, SDK sandboxes, and isolated UIDs, including stat and parameter reads. root/system are unaffected. Directory listings follow the existing hide_dirents setting. A current pathmask.ko is required; while ClockGuard is off, this switch only saves the preference. If the kernel cannot register the module notifier, the stat mask still works but direct rmmod will not clean it up automatically; the UI reports this degraded state.",
	"内核已确认隐藏 {0}": "Kernel confirmed hiding {0}",
	"偏好已关闭，但内核仍残留隐藏规则：{0}": "The preference is off, but the kernel still has a hide rule: {0}",
	"已隐藏 {0}，但 direct rmmod 自动清理不可用": "Hidden {0}, but direct-rmmod automatic cleanup is unavailable",
	"已暂停；恢复 PathMask 隐藏后自动生效": "Paused; resumes automatically when PathMask hiding is resumed",
	"已开启但内核未确认隐藏，请查看诊断": "On, but the kernel has not confirmed hiding; check diagnostics",
	"ClockGuard sysfs 隐藏已随 PathMask 暂停": "ClockGuard sysfs hiding is paused with PathMask",
	"PathMask 当前处于暂停状态，sysfs 模块目录暂未对普通应用隐藏；点击「恢复」后自动生效。":
		"PathMask is currently paused, so module sysfs directories are not hidden from apps yet; click Resume to re-apply them automatically.",
	"ClockGuard sysfs 隐藏未确认": "ClockGuard sysfs hiding not confirmed",
	"偏好已开启，但内核尚未确认隐藏规则；请尝试保存并热重载，或确认 pathmask.ko 已同步升级。":
		"The preference is enabled, but the kernel has not confirmed the hide rule yet; try Save & Hot Reload or confirm pathmask.ko is up to date.",
	"ClockGuard sysfs 隐藏处于降级状态": "ClockGuard sysfs hiding is degraded",
	"stat 遮罩已生效，但 direct rmmod clockguard 不会自动清理规则；请通过 WebUI/service 停用，或升级 pathmask.ko。":
		"The stat mask is active, but direct rmmod clockguard will not clear the rule automatically; disable it through WebUI/service or upgrade pathmask.ko.",
	"规则已写入，但内核尚未确认：{0}": "Rule written but not yet confirmed by the kernel: {0}",
	"已开启；ClockGuard 启用后自动隐藏 /sys/module/clockguard":
		"On; /sys/module/clockguard will be hidden automatically when ClockGuard is enabled",
	"已关闭；普通 App 可 stat /sys/module/clockguard":
		"Off; regular apps can stat /sys/module/clockguard",
	"ClockGuard sysfs 隐藏已开启": "ClockGuard sysfs hiding enabled",
	"ClockGuard sysfs 隐藏已开启，但 direct rmmod 自动清理不可用": "ClockGuard sysfs hiding enabled, but direct-rmmod automatic cleanup is unavailable",
	"跨进程 CPU 时钟防护已启用，但 sysfs 遮罩处于降级状态": "Cross-process CPU clock guard enabled, but sysfs hiding is degraded",
	"ClockGuard sysfs 隐藏已关闭": "ClockGuard sysfs hiding disabled",
	"正在开启 ClockGuard sysfs 隐藏...": "Enabling ClockGuard sysfs hiding...",
	"正在关闭 ClockGuard sysfs 隐藏...": "Disabling ClockGuard sysfs hiding...",
	"限制普通应用(UID 10000-19999)与隔离进程(90000-99999)读取其他进程的动态 POSIX CPU 时钟（<code>clock_gettime</code> / <code>clock_getres</code> / <code>timer_create</code>），防止通过 CPU 活动采样关联后台守护进程。标准单调时钟、自身进程与同进程兄弟线程不受影响。开关默认关闭。":
		"Restricts regular apps (UID 10000-19999) and isolated processes (90000-99999) from reading other processes' dynamic POSIX CPU clocks (<code>clock_gettime</code> / <code>clock_getres</code> / <code>timer_create</code>), preventing CPU activity correlation against background daemons. Standard monotonic clocks, self process, and sibling threads in the same process are unaffected. Off by default.",
	"拦截返回码": "Block errno policy",
	"防护策略": "Guard mode",
	"精准冻结（推荐）": "Precision freeze (Rec.)",
	"全局拦截": "Blanket block",
	"精准冻结仅冻结命中目标进程（comm / exe）的跨进程 CPU 时钟增量，普通进程完全放行；全局拦截则拒绝普通应用全部跨进程 CPU 时钟读取。":
		"Precision freeze freezes CPU clock deltas only for matched target processes (comm / exe) while passing normal processes through; blanket block rejects all cross-process CPU clock reads from regular apps.",
	"冻结目标进程名": "Frozen target comms",
	"热更新": "Hot update",
	"应用目标": "Apply targets",
	"逗号分隔进程名或可执行文件名（支持末尾 * 前缀匹配，同时匹配 comm 与 exe 基名）；留空并应用则不冻结任何进程。":
		"Comma-separated process comm or exe basenames (optional trailing * prefix match, matching both comm and exe); applying an empty list freezes no targets.",
	"热切换": "Hot switch",
	"EPERM（推荐）": "EPERM (Recommended)",
	"EINVAL（模拟不存在）": "EINVAL (Absent PID)",
	"EPERM 显式返回权限拒绝；EINVAL 模拟目标 PID 不存在。两者均在内核写入用户态缓冲前生效，切换立即热更新，不重启 pathmask。":
		"EPERM explicitly denies permission; EINVAL mimics an absent PID. Both take effect before the kernel touches user buffers and hot-switch without restarting pathmask.",
	"正在读取状态…": "Reading status…",
	"写入行为伪装": "Write behaviour masking",
	"检测方对隐藏路径执行写操作（mkdir / Create / rename / 删除）时返回的错误码策略。切换后自动保存并热重载生效。":
		"Which errno a detection tool sees when it performs a write (mkdir / Create / rename / delete) on a hidden path. Changing it saves and hot reloads automatically.",
	"写入伪装说明": "How write masking works",
	"检测方会用写操作探测隐藏路径，并根据错误码反推路径是否存在：在 FUSE 存储上，mkdir 返回 ENOENT 恰恰是\"路径存在但被隐藏\"的特征，返回 EACCES 才与\"路径真实不存在\"一致。":
		"Detection tools probe hidden paths with write operations and infer existence from the errno: on FUSE storage an ENOENT from mkdir is precisely the signature of \"present but hidden\", while EACCES matches \"really does not exist\".",
	"<strong>跟随原厂（默认）</strong>：写操作不被拦截，由原生文件系统 / FUSE 返回原厂错误码，适合一般场景。":
		"<strong>OEM default</strong>: writes are not intercepted; the native filesystem / FUSE returns its own errno. Right for ordinary situations.",
	"<strong>伪装不存在</strong>：mkdir / Create / rename 目标返回 EACCES，删除 / rename 源返回 ENOENT，与\"路径真实不存在\"的错误码画像完全一致，阻断存在性反推。有明确对抗检测需求时选用。":
		"<strong>Pretend it does not exist</strong>: mkdir / Create / rename targets return EACCES and delete / rename sources return ENOENT, matching the errno profile of a path that truly does not exist and cutting off existence inference. Pick this when you are explicitly up against a detector.",
	"<strong>旧版行为</strong>：写操作一律返回 ENOENT，可能与原厂错误码不一致，仅为兼容旧配置保留，不建议主动选择。":
		"<strong>Legacy behaviour</strong>: every write returns ENOENT. This can disagree with the OEM errno and is kept only for old configurations; not recommended.",
	"验证方法：用检测工具对隐藏路径执行 mkdir，期望返回 EACCES 而非 ENOENT。边界：仅对作用范围内的 UID 生效；位于 App 可写目录（如 Documents）下的目标无法完全伪装。":
		"How to verify: run mkdir against a hidden path from the detector and expect EACCES rather than ENOENT. Limits: it only applies to UIDs inside the active scope, and targets inside app-writable directories (Documents, for example) cannot be fully masked.",
	"预期与排查": "What to expect and how to debug",
	"启用后，隔离进程将失去遍历 <code>/proc</code> 的能力（gid 3009 在内核层被摘除）。用 Privisolated 之类的检测 demo 验证时：":
		"With the guard on, isolated processes lose the ability to walk <code>/proc</code> (gid 3009 is dropped in the kernel). When you verify with a detector demo such as Privisolated:",
	"<strong>OK: Not found / INFO: vulnerability fixed</strong>——第一层泄漏已封堵，防护生效。":
		"<strong>OK: Not found / INFO: vulnerability fixed</strong> — the first-layer leak is closed and the guard is working.",
	"<strong>仍然 WARN，且内容是本机挂载路径</strong>——这超出了本模块的范围：说明隔离进程<em>自己的</em> mountinfo 里就能看到模块挂载（第二层问题）。procguard 只负责摘除 gid 3009，不改变挂载可见性；此时应排查其他涉及挂载的模块采用了什么挂载方式，以及 root 方案对隔离进程挂载命名空间的隐藏是否到位。":
		"<strong>Still WARN, and the content is this device's mount paths</strong> — that is outside this module's scope: it means the isolated process can see module mounts in <em>its own</em> mountinfo (a second-layer problem). procguard only removes gid 3009; it does not change mount visibility. Investigate how the other mount-related modules do their mounting, and whether your root solution hides the isolated process's mount namespace properly.",

	// Diagnostics / logs / report tabs.
	"结论": "Verdict",
	"生成诊断": "Run diagnostics",
	"快速操作": "Quick actions",
	"校验配置": "Configuration check",
	"复制诊断报告": "Copy diagnostic report",
	"历史诊断": "Diagnostic history",
	"恢复默认配置": "Restore defaults",
	"日志分页": "Log pages",
	"刷新日志": "Refresh logs",
	"日志类别": "Log categories",
	"日志内容": "Log contents",
	"状态": "Status",
	"配置": "Config",
	"内核": "Kernel",
	"脚本": "Script",
	"上一页": "Previous",
	"下一页": "Next",
	"诊断报告": "Diagnostic report",
	"复制": "Copy",
	"点击“生成诊断”后这里会出现可复制报告":
		"Press Run diagnostics and a copyable report appears here",

	// Modals.
	"支持 PathMask": "Support PathMask",
	"关闭": "Close",
	"如果 PathMask 对你有帮助，欢迎自愿捐赠支持后续维护。":
		"If PathMask is useful to you, a voluntary donation supports its continued maintenance.",
	"微信与支付宝收款二维码": "WeChat and Alipay donation QR code",
	"请使用微信或支付宝扫码。感谢支持！":
		"Scan it with WeChat or Alipay. Thank you!",
	"每次「生成诊断」后会自动保存最近 5 份。点击下方某一份可在右侧显示内容。今天突然不工作？对比之前的快照能快速定位是哪一项变了。":
		"Every Run diagnostics keeps the last five snapshots. Click one below to show it on the right. Something stopped working today? Comparing against an earlier snapshot pinpoints what changed.",
	"选择一项查看内容": "Pick an entry to see its content",
	"复制选中": "Copy selection",
	"每行一个目标，绝对路径。匹配的文件 / 目录会从当前作用范围内的 UID 视角变为不存在。":
		"One target per line, absolute path. Matching files / directories become non-existent from the point of view of UIDs inside the active scope.",
	"开启后，仅在检测到 Scene（<code>com.omarea.vtools</code>）已安装时，才会自动查找 <code>/dev</code> 下文件系统类型为 <code>debugfs</code>、SELinux 上下文为 <code>u:object_r:debugfs:s0</code> 的随机挂载点，并作为本次运行的隐藏路径加入。未安装 Scene 时立即跳过；已有其他有效隐藏路径时，不会阻塞主模块等待 Scene，而是先加载现有目标并在后台监视，发现后受控热重载。只有完全依赖 Scene、没有其他有效目标时，才使用现有最长等待预算。识别结果不会写入下方路径列表，每次开机或热重载都会重新识别。默认关闭。":
		"When this is on, and only when Scene (<code>com.omarea.vtools</code>) is installed, the module looks for a random mount point under <code>/dev</code> whose filesystem type is <code>debugfs</code> and whose SELinux context is <code>u:object_r:debugfs:s0</code>, then adds it to this run's hidden paths. If Scene is not installed it skips immediately; if other valid hidden paths exist it does not block the main module waiting for Scene, but loads the current targets first and watches in the background, then performs a controlled hot reload once the mount appears. Only when everything depends on Scene and no other valid target exists does it spend the full wait budget. The result is never written into the path list below, and it is re-detected on every boot or hot reload. Off by default.",
	"<code>???</code> 通配符": "<code>???</code> wildcard",
	"任意一段路径名（不跨 <code>/</code>），等价于 shell <code>*</code> 但写起来不会被误读。例如 <code>/dev/???/scene_mode_category</code> 会命中 <code>/dev/asldpx_c/scene_mode_category</code>、<code>/dev/xcscvgtp/scene_mode_category</code> 等任意 8 字符随机父目录。":
		"Any single path component (never across <code>/</code>), equivalent to the shell's <code>*</code> but unambiguous to read. For example <code>/dev/???/scene_mode_category</code> matches <code>/dev/asldpx_c/scene_mode_category</code>, <code>/dev/xcscvgtp/scene_mode_category</code> and any other 8-character random parent directory.",
	"可选 OR 分组名。同名组内只要任一行命中即视为该组满足，所有未分组的行仍需各自存在。适用于「老路径 OR 新路径」这类「两套同效」的兼容配置，启动时只要任一路径出现就立即加载，没出现也不会因为等其中某一条而拖慢开机。":
		"Optional OR group name. A hit on any row inside the group satisfies the group; every ungrouped row still has to exist on its own. It is meant for \"old path OR new path\" compatibility sets: the module loads as soon as either path appears, and never slows the boot by waiting for one specific row.",
	"勾选后，命中的不是这条路径本身而是它的<strong>父目录</strong>。配合 <code>???</code> 通配能把整段随机父目录连同其所有子项一并隐藏，封死「文件存在性边信道」类检测（<code>access</code>/<code>mkdir</code>/<code>stat</code> 三连击全部返回 <code>ENOENT</code>）。":
		"When ticked, the match is not the path itself but its <strong>parent directory</strong>. Combined with <code>???</code> it hides a whole random parent directory together with all of its children, closing off file-existence side channels (the <code>access</code>/<code>mkdir</code>/<code>stat</code> triple all return <code>ENOENT</code>).",
	"语法组合": "Combining the prefixes",
	"三种前缀可叠加，固定顺序为 <code>any:&lt;组&gt;:dir:&lt;path&gt;</code>。WebUI 自动按勾选项拼装写入，手工编辑 conf 也按这个顺序。":
		"The three prefixes stack, always in the order <code>any:&lt;group&gt;:dir:&lt;path&gt;</code>. The WebUI assembles them from the checkboxes, and hand-edited conf files use the same order.",

	// Manual blacklist UID rules & batch-by-path editor.
	"按路径批量设置": "Batch by path",
	"手动黑名单 UID": "Manual blacklist UIDs",
	"为应用列表之外的普通应用 UID（如双开、多用户或共享 UID，尾号 10000–19999）单独配置隐藏路径。":
		"Configure per-UID hidden paths for ordinary app UIDs outside the app list (such as dual apps, secondary users, or shared UIDs; app ID 10000–19999).",
	"输入普通应用 UID": "Enter an ordinary app UID",
	"例如 10519 或 99910234": "e.g. 10519 or 99910234",
	"添加 UID": "Add UID",
	"还没有手动 UID 规则。": "No manual UID rules yet.",
	"删除此 UID": "Remove UID",
	"用户 {0} · 对应 {1}": "User {0} · matches {1}",
	"用户 {0} · 手动黑名单 UID": "User {0} · manual blacklist UID",
	"普通应用 UID（{0}）": "Ordinary app UID ({0})",
	"待删除": "Pending removal",
	"{0} 条路径": "{0} path(s)",
	"请输入有效的普通应用 UID（尾号 10000–19999，例如 10519 或 99910234）。":
		"Enter a valid ordinary app UID (app ID 10000–19999, e.g. 10519 or 99910234).",
	"批量草稿": "Batch draft",
	"将一条或多条隐藏路径一次性添加或移除到多个应用与手动 UID，写入草稿后在列表页统一应用。":
		"Add or remove one or more hidden paths across multiple apps and manual UIDs in one step, then apply from the list page.",
	"点选已有路径快捷填入": "Tap an existing path to reuse",
	"还没有添加要批量处理的路径。": "No paths added for batch editing yet.",
	"批量操作": "Batch action",
	"添加到所选目标": "Add to selected targets",
	"从所选目标移除": "Remove from selected targets",
	"同时启用所选目标配置": "Enable selected target rules",
	"同时开启目录列表过滤": "Enable directory listing filter",
	"选择目标应用与 UID": "Select target apps & UIDs",
	"全选当前结果": "Select visible",
	"清空选择": "Clear selection",
	"附带手动 UID（可选，逗号或换行分隔，尾号 10000–19999）":
		"Additional manual UIDs (optional, comma/newline separated, app ID 10000–19999)",
	"例如 99910234, 1010519": "e.g. 99910234, 1010519",
	"批量写入草稿": "Write batch draft",
	"已选 {0} 个": "{0} selected",
	"手动 UID": "Manual UID",
	"已包含": "Included",
	"包含 {0}/{1}": "Has {0}/{1}",
	"没有匹配的目标": "No matching targets",
	"已显示 {0} 个，共匹配 {1} 个目标": "Showing {0} of {1} matching targets",
	"共 {0} 个可选目标": "{0} targets available",
	"请先添加至少一条隐藏路径。": "Add at least one hidden path first.",
	"无效的普通应用 UID：{0}（尾号须在 10000–19999）。":
		"Invalid ordinary app UID: {0} (app ID must be 10000–19999).",
	"请至少选择一个应用或填写一个手动 UID。":
		"Select at least one app or enter a manual UID.",
	"单个目标的路径数超过 {0} 条上限，未写入草稿。":
		"One target would exceed the {0}-path limit; draft was not written.",
	"合并后启用的路径总数为 {0} 条，超过 {1} 条上限，未写入草稿。":
		"Combined active paths would reach {0}, exceeding the {1}-path limit; draft was not written.",
	"已为 {0} 个目标写入 {1} 条路径草稿，点击「应用到模块」生效。":
		"Wrote {1} path(s) into drafts for {0} target(s); click Apply to module to activate.",
	"已从 {0} 个目标移除 {1} 条路径草稿，点击「应用到模块」生效。":
		"Removed {1} path(s) from drafts for {0} target(s); click Apply to module to activate.",
	"保存": "Save",
	"暂停": "Pause",
	"热重载": "Reload",
	"恢复": "Resume",
	"暂停隐藏": "Pause hiding",
	"恢复隐藏": "Resume hiding",
	"隐藏已恢复": "Hiding resumed",
	"已暂停": "Paused",
	"启用规则": "Enabled rules",
	"正在恢复隐藏...": "Resuming hiding...",
	"立即切换": "Switch now",
	"应用草稿前会合并模块已有规则，保留没有修改的应用；支持 ??? 通配符、dir: 父目录与 any:<组>: 前缀。":
		"Pending drafts merge with existing module rules, keeping untouched apps; supports ??? wildcards, dir: parent prefix, and any:<group>: OR groups.",
	"添加路径或通配规则（支持 ??? / dir: / any:<组>:）":
		"Add a path or wildcard rule (supports ??? / dir: / any:<group>:)",
	"更改会自动暂存到本次 WebUI 草稿，点击列表页「应用到模块」或顶部「热重载」后生效。":
		"Changes are staged automatically in this WebUI session; click Apply to module or Reload in the header to activate.",
	"请输入有效路径或通配规则（支持 ??? / dir: / any:<组>:，不超过 255 字节且不含逗号分号）。":
		"Enter a valid path or wildcard rule (supports ??? / dir: / any:<group>:, <= 255 bytes, no commas or semicolons).",
	"已启用 {0} 个 · {1}/256 路径": "{0} enabled · {1}/256 paths",
	"有 {0} 个应用或 UID 存在未应用草稿，点击「应用到模块」或顶部「热重载」生效。":
		"{0} app/UID draft(s) pending; click Apply to module or Reload in the header to activate.",
	"切换即生效": "Applies immediately",
	"正在编辑：{0}（尚未切换，当前运行：{1}）": "Editing: {0} (preview only, running: {1})",
	"移除过时配置": "Prune stale config",
	"撤销上次恢复": "Undo last reset",
	"正在扫描过时配置...": "Scanning for stale configuration...",
	"未发现过时配置，所有应用与路径均有效。": "No stale configuration found; all apps and paths are valid.",
	"正在移除过时配置...": "Removing stale configuration...",
	"确定移除过时配置": "Prune stale configuration?",
	"以下配置对应已卸载应用或当前不存在的静态路径（动态通配规则已跳过，正由全局/白名单对 root 自身隐藏的路径也已跳过）：":
		"The following entries point to uninstalled apps or missing literal paths (wildcard rules and root-hidden active targets were skipped):",
	"确认移除": "Remove selected",
	"取消": "Cancel",
	"已移除 {0} 个过时应用与 {1} 条失效路径（已自动备份，可点「撤销上次恢复」还原）。":
		"Removed {0} uninstalled app(s) and {1} missing path(s) (backup saved; click Undo last reset to restore).",
	"确定恢复默认配置？": "Reset all settings to defaults?",
	"将清空黑名单（{0} 个应用/UID）、全局（{1} 条路径）和白名单（{2} 条路径、{3} 个应用）配置；重置前会自动备份，可随时撤销。":
		"This clears Blacklist ({0} profile(s)), Global ({1} path(s)), and Whitelist ({2} path(s), {3} app(s)). A backup will be saved automatically so you can undo.",
	"确认恢复": "Reset to defaults",
	"已恢复默认配置（已自动备份，可点「撤销上次恢复」还原）":
		"Defaults restored (backup saved; click Undo last reset to revert)",
	"正在撤销恢复...": "Restoring previous backup...",
	"已还原上次恢复前的配置。": "Previous configuration restored from backup.",
	"没有找到可还原的备份。": "No backup available to restore.",
	"黑名单模式不启用共享 Scene 自动识别，请在应用路径中添加 dir:/dev/???/scene_mode_category。":
		"Shared Scene auto-discovery is inactive in Blacklist mode; add dir:/dev/???/scene_mode_category to individual app rules instead.",
	"热重载失败，已自动回滚到上一份配置。": "Hot reload failed; automatically rolled back to previous config.",
	"热重载失败且回滚未确认，请查看诊断。": "Hot reload failed and rollback could not be verified; check diagnostics.",
	"存在": "Exists",
	"不存在": "Missing",
	"匹配 {0} 项": "{0} match(es)",
	"暂未匹配": "No matches yet",
	"发现不存在的隐藏路径": "Missing hidden paths detected",
	"以下已启用应用包含当前不存在的静态路径，直接应用会导致整批黑名单校验失败。请选择处理方式：":
		"These enabled entries contain literal paths that do not exist right now, which would fail validation for the whole batch. Choose how to proceed:",
	"跳过失效路径并应用": "Drop missing paths & apply",
	"停用相关应用并应用": "Disable affected apps & apply",
	"正在校验并应用逐应用规则...": "Validating and applying per-app rules...",
	"已取消应用，草稿仍保留。": "Apply cancelled; drafts were preserved.",
	"当前路径处于激活的全局模式遮罩下（已跳过直接检查）":
		"Paths under active Global mode are hidden from root (probe skipped)",
	"[黑名单] 已卸载应用（用户 {0}）": "[Blacklist] Uninstalled app (user {0})",
	"[黑名单] 不存在路径": "[Blacklist] Missing path",
	"[白名单] 已卸载应用": "[Whitelist] Uninstalled app",
	"[白名单] 不存在路径": "[Whitelist] Missing path",
	"[全局] 不存在路径": "[Global] Missing path",

	// Home overview cards.
	"防护能力总览": "Protection overview",
	"前往防护": "Open guards",
	"跨进程时钟防护": "Cross-process clock guard",
	"运行摘要": "Runtime summary",
	"Scene 自动识别": "Scene auto-detect",
	"连续失败保护": "Boot failure guard",
	"健康检查项": "Health checks",
	"快捷操作": "Quick actions",
	"编辑隐藏规则": "Edit hidden rules",
	"配置路径与应用范围": "Paths, whitelist & app scope",
	"防护与时钟策略": "Guard & clock policy",
	"隔离防护 / 时钟冻结": "Procguard / clock freeze",
	"一键生成诊断": "Run diagnostics",
	"检查内核、日志与规则": "Inspect kernel, logs & rules",
	"查看运行日志": "View runtime logs",
	"内核 dmesg 与脚本日志": "Kernel dmesg & service log",
	"模块包内缺失 procguard.ko": "procguard.ko is missing from the module package",
	"异常": "Error",
	"gid 3009 屏蔽运行中 · 已拦截 {0} 次": "gid 3009 hidden · blocked {0} probes",
	"生效中": "Active",
	"已配置启用，等待下一次热重载或开关切换": "Enabled in config; waiting for hot reload or toggle",
	"待生效": "Pending",
	"未启用 · 隔离进程仍可遍历 /proc": "Disabled · isolated apps can still scan /proc",
	"未启用": "Off",
	"精准冻结 · 已冻结 {0} 次 · 槽位 {1}": "Freeze · {0} reads frozen · {1} slots",
	"精准冻结": "Freeze",
	"全局拦截 · 已拦截 {0} 次 · {1}": "Block · {0} blocked · {1}",
	"模块包内缺失 clockguard.ko": "clockguard.ko is missing from the module package",
	"未启用 · 应用仍可读取跨进程 CPU 时钟": "Disabled · apps can read cross-process CPU clocks",
	"返回 EACCES / ENOENT，阻断存在性探测": "Returns EACCES / ENOENT to block existence probing",
	"兼容模式 · 写操作一律返回 ENOENT": "Compatibility mode · all writes return ENOENT",
	"不拦截写操作，由底层文件系统决定": "Passthrough · native filesystem decides errno",
	"已启用 {0} 个系统调用（含 faccessat 风险项）": "{0} syscalls enabled (includes risky faccessat)",
	"注意": "Caution",
	"已启用 {0} 个安全系统调用兜底": "{0} safe syscall fallbacks enabled",
	"已关闭 · 仅使用 VFS 层挂钩": "Disabled · VFS hooks only",
	"已关闭": "Off",
	"{0} 项异常": "{0} issue(s)",
	"{0} 项注意": "{0} warning(s)",
	"全部正常": "Healthy",
	"{0}：{1}": "{0}: {1}",
	"当前配置与内核运行状态一致，点击右侧按钮可按需生成完整诊断。": "Config matches running kernel state. Run diagnostics anytime for a full check.",
	"已开启 {0} 个应用": "{0} apps enabled",
	"已开启": "On",
	"黑名单未启用": "Off in blacklist",
	"{0} 个挂载点": "{0} mount(s)",
	"未安装": "Not installed",
	"监视中": "Watching",
	"触发 {0}/3 次": "Tripped {0}/3",
	"{0} 项": "{0} check(s)",
	// #24 follow-ups: per-app rule load reports and batch/detail editor hints.
	"要删除已应用的路径：添加或点选这些路径，选择「从所选目标移除」，勾选目标（可用「选中包含这些路径的目标」），批量写入草稿后再「应用到模块」。路径列表里的「移出」只会把路径移出本次批量操作。":
		"To delete applied paths: add or tap those paths, choose \"Remove from selected targets\", tick the targets (\"Select targets containing these paths\" helps), write the batch draft, then \"Apply to module\". \"Drop\" in the path list only takes a path out of this batch.",
	"选中包含这些路径的目标": "Select targets containing these paths",
	"内核无法解析以下 {0} 条路径，已跳过（对应应用本来就看不到它们）：{1}":
		"The kernel could not resolve these {0} path(s) and skipped them (the apps cannot see them anyway): {1}",
	"加载时以下 {0} 条路径不存在，已跳过（等待超时或存储尚未挂载，可点热重载重试）：{1}":
		"These {0} path(s) did not exist when loading and were skipped (wait timed out or storage was not mounted yet; hot reload to retry): {1}",
	"app_profiles.conf 中有 {0} 行被忽略，其余规则照常加载。{1}":
		"{0} line(s) of app_profiles.conf were ignored; the other rules loaded normally. {1}",
	"逐应用规则已加载，部分内容被跳过": "Per-app rules loaded, some entries skipped",
	"逐应用规则未能加载": "Per-app rules failed to load",
	"service.sh 未提供详情。": "service.sh gave no details.",
	"路径无效（须以 / 开头，不超过 255 字节，不含逗号、分号或控制字符）":
		"invalid path (must start with /, at most 255 bytes, no commas, semicolons or control characters)",
	"app 行格式无效（应为 app <用户> <包名> <0|1> <0|1>）":
		"invalid app line (expected app <user> <package> <0|1> <0|1>)",
	"uid 行格式无效或不是普通应用 UID（尾号须在 10000–19999）":
		"invalid uid line or not an ordinary app UID (last five digits must be 10000–19999)",
	"同一应用的 app 行重复出现": "the same app appears in more than one app line",
	"同一 UID 的 uid 行重复出现": "the same UID appears in more than one uid line",
	"无法识别的行（只允许 app、uid、path 行和 # 注释）":
		"unrecognized line (only app, uid and path lines and # comments are allowed)",
	"app / uid 条目超过 1024 个": "more than 1024 app / uid entries",
	"单个条目的路径超过 256 条": "more than 256 paths in one entry",
	"已启用的路径总数超过 256 条": "more than 256 enabled paths in total",
	"path 行前面没有 app / uid 行，不属于任何规则": "path line without a preceding app / uid line; it belongs to no rule",
	"同一条目内重复的路径": "path repeated within the same entry",
	"已忽略 app_profiles.conf 第 {0} 行（{1}）：{2}": "Ignored app_profiles.conf line {0} ({1}): {2}",
	"app_profiles.conf 第 {0} 行无效：{1}。内容：{2}": "app_profiles.conf line {0} is invalid: {1}. Content: {2}",
	"app_profiles.conf 超过 {0} 字节上限。": "app_profiles.conf exceeds the {0}-byte limit.",
	"app_profiles.conf 含有 NUL 字节，无法读取。": "app_profiles.conf contains NUL bytes and cannot be read.",
	"内核拒绝了 UID {0} 的路径 {1}（第 {2} 条），本次规则未生效。":
		"The kernel rejected path {1} of UID {0} (#{2}); these rules were not applied.",
	"{0} 的路径当前不存在：{1}": "A path of {0} does not exist right now: {1}",
	"无法校验现有逐应用配置，未覆盖文件：{0}": "Could not verify the existing per-app config; the file was not overwritten: {0}",
	"无法读取模块已有规则，不能写入或应用草稿：{0}": "Cannot read the module's existing rules, so drafts cannot be written or applied: {0}",
	"app_profiles.conf 中有 {0} 行被忽略，其余规则照常生效；下次「应用到模块」会把它们从文件中移除。{1}":
		"{0} line(s) of app_profiles.conf are ignored; the other rules work normally. The next \"Apply to module\" removes them from the file. {1}",
	"另有 {0} 条路径内核无法解析，已跳过（对应应用本来就看不到它们）：{1}":
		"{0} more path(s) could not be resolved by the kernel and were skipped (the apps cannot see them anyway): {1}",
	"内核已跳过": "Skipped by kernel",
	"内核无法解析此路径，加载时已跳过；对应应用本来就看不到它。":
		"The kernel cannot resolve this path and skipped it when loading; the app cannot see it anyway.",
	"也在 {0} 中生效": "Also active in {0}",
	"移出": "Drop",
	"从本次批量操作中移出路径": "Drop path from this batch",
	"正在读取模块已有规则，请稍后再试；如持续出现请点列表页的刷新。":
		"Still reading the module's existing rules; try again in a moment, or tap Refresh on the list if this persists.",
	"已选中 {0} 个包含这些路径的目标。": "Selected {0} target(s) containing these paths.",
	"当前结果中没有包含这些路径的目标。": "No target in the current results contains these paths.",
};

/*
 * Chinese sources captured on first apply, so switching back to zh
 * restores the original markup exactly (hints contain inline <code> and
 * <strong> that must survive the round trip).
 */
const staticTextSource = new Map();
const staticHtmlSource = new Map();
const staticAttrSource = new Map();
const staticLeadSource = new Map();

let uiLang = detectUiLang();

function detectUiLang() {
	try {
		const saved = window.localStorage.getItem(UI_LANG_KEY);
		if (UI_LANGS.includes(saved)) return saved;
	} catch (error) {
		// Some WebViews run the page without persistent storage; the
		// browser language below still gives a sensible default.
	}
	const tags = navigator.languages && navigator.languages.length
		? navigator.languages
		: [navigator.language || ""];
	for (const tag of tags) {
		if (/^zh/i.test(tag)) return "zh";
		if (/^en/i.test(tag)) return "en";
	}
	return "zh";
}

function t(source, params) {
	if (source === undefined || source === null) return source;
	let text = uiLang === "en" ? (EN_TEXT[source] ?? source) : source;
	if (params) {
		text = Array.isArray(params)
			? text.replace(/\{(\d+)\}/g, (match, index) => (
				params[Number(index)] !== undefined ? String(params[Number(index)]) : match
			))
			: text.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
				Object.prototype.hasOwnProperty.call(params, name)
					? String(params[name])
					: match
			));
	}
	return text;
}

function applyStaticText() {
	for (const el of $$("[data-i18n]")) {
		applyCaptured(staticTextSource, el, (node) => node.textContent, (node, value) => {
			node.textContent = value;
		});
	}
	for (const el of $$("[data-i18n-html]")) {
		applyCaptured(staticHtmlSource, el, (node) => node.innerHTML, (node, value) => {
			node.innerHTML = value;
		});
	}
	for (const el of $$("[data-i18n-lead]")) {
		if (!el.firstChild || el.firstChild.nodeType !== 3) continue;
		applyCaptured(staticLeadSource, el, (node) => node.firstChild.nodeValue, (node, value) => {
			node.firstChild.nodeValue = value;
		});
	}
	for (const attr of ["title", "aria-label", "placeholder", "alt"]) {
		for (const el of $$(`[data-i18n-${attr}]`)) {
			let store = staticAttrSource.get(el);
			if (!store) {
				store = {};
				staticAttrSource.set(el, store);
			}
			if (!(attr in store)) store[attr] = el.getAttribute(attr) || "";
			el.setAttribute(attr, t(store[attr]));
		}
	}
	for (const el of $$(".langOption")) {
		const active = el.dataset.lang === uiLang;
		el.classList.toggle("active", active);
		el.setAttribute("aria-pressed", String(active));
	}
	document.documentElement.lang = uiLang === "en" ? "en" : "zh-CN";
}

/*
 * Remember the Chinese source once, whitespace included, and rewrite it
 * on every language change. Trimming only the lookup key is what lets a
 * hint marked with data-i18n-html keep its indentation while still
 * matching a single-line entry in EN_TEXT.
 */
function applyCaptured(store, el, read, write) {
	if (!store.has(el)) {
		const raw = read(el);
		const start = raw.length - raw.trimStart().length;
		const end = raw.trimEnd().length;
		store.set(el, {
			lead: raw.slice(0, start),
			source: raw.slice(start, end),
			tail: raw.slice(end),
		});
	}
	const record = store.get(el);
	write(el, record.lead + t(record.source) + record.tail);
}

function setUiLang(lang) {
	if (!UI_LANGS.includes(lang) || lang === uiLang) return;
	uiLang = lang;
	try {
		window.localStorage.setItem(UI_LANG_KEY, lang);
	} catch (error) {
		// Best effort only: without storage the choice lasts for this
		// page session, which is still better than refusing to switch.
	}
	applyStaticText();
	refreshRenderedText();
}

/*
 * Re-render the parts of the page that are already on screen. Nothing is
 * re-read from disk and no row is rebuilt, so unsaved edits in the form
 * survive a language switch.
 */
function refreshRenderedText() {
	// The parts that would invent a state (a status line claiming the
	// module is not loaded, a procguard line claiming the .ko is
	// missing) stay out until something has actually been read. The
	// rest -- scope copy, health list, app rows, path rows, verdict --
	// renders unconditionally: the old version bailed out entirely when
	// the config read had failed, which left the page stuck half
	// translated with no way to finish the switch.
	const hasSnapshot = !!lastSnapshot && Object.keys(lastSnapshot).length > 0;
	updateScopeCopy(ruleEditorScope());
	updateRuleModeView();
	renderMigrationNotice(lastSnapshot);
	if (hasSnapshot) {
		updateSummary(lastSnapshot);
		renderProcguard(lastSnapshot);
		renderClockguard(lastSnapshot);
		if (lastSnapshot.sceneDebugfsState || lastSnapshot.sceneDebugfsPathsText) {
			updateAutoSceneDebugfsStatus(lastSnapshot);
		}
		if (lastSnapshot.facts) {
			// Recompute rather than replay. verdict.headline and its
			// suggestions were produced by computeVerdict() through t(),
			// so the stored strings are in whatever language was active
			// when the diagnostic ran. computeVerdict is a pure rule
			// engine over facts and every fact is language-neutral, so
			// re-running it is cheap and is the only way to get the new
			// wording without re-probing the device.
			lastSnapshot.verdict = computeVerdict(lastSnapshot.facts);
			renderVerdictPanel(lastSnapshot);
			// Same reasoning for the two log tabs whose content is
			// partly generated: the kernel tab is dmesg-or-a-translated
			// reason, the script tab is logcat-or-a-translated reason.
			// The status and config tabs are raw shell output with
			// nothing to re-translate.
			setLogContent("kernel", kernelLogText(lastSnapshot.facts));
			setLogContent("script", lastSnapshot.scriptLog
				|| scriptLogFallbackText(lastSnapshot.scriptLogDetail));
		}
	}
	updateHealthList();
	renderApps();
	for (const row of $$(".pathRow")) applyPathRowText(row);
	if (lastReport) {
		lastReport = buildReport(lastSnapshot);
		$("#reportOutput").value = lastReport;
	}
	appDirectory?.refreshText();
	remeasureChrome();
}

/* The sticky bars and fixed footer can wrap in small WebViews or at large text sizes. */
let applyChromeOffsets = () => {};

function observeChromeOffsets() {
	const root = document.documentElement;
	const measurements = [
		[$(".topbar"), "--topbar-h"],
		[$(".tabs"), "--tabs-h"],
	].filter(([element]) => element);

	applyChromeOffsets = () => {
		for (const [element, name] of measurements) {
			root.style.setProperty(name, element.offsetHeight + "px");
		}
	};
	applyChromeOffsets();

	if (typeof ResizeObserver === "undefined") {
		window.addEventListener("resize", applyChromeOffsets);
		return;
	}
	const observer = new ResizeObserver(applyChromeOffsets);
	for (const [element] of measurements) observer.observe(element);
}

function remeasureChrome() {
	applyChromeOffsets();
}

const mutationButtons = [
	"#saveBtn",
	"#pauseBtn",
	"#reloadBtn",
	"#resetDefaultsBtn",
].map($).filter(Boolean);

const readButtonsByKey = {
	refresh: ["#refreshBtn"].map($).filter(Boolean),
	apps: ["#loadAppsBtn"].map($).filter(Boolean),
	diagnostics: ["#runDiagnosticBtn", "#refreshLogsBtn"].map($).filter(Boolean),
	validate: ["#validateConfigBtn"].map($).filter(Boolean),
	prune: ["#pruneStaleBtn"].map($).filter(Boolean),
	history: ["#historyBtn"].map($).filter(Boolean),
};

function shellQuote(value) {
	return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function getKsuBridge() {
	if (typeof window !== "undefined" && window.ksu?.exec) return window.ksu;
	if (typeof ksu !== "undefined" && ksu?.exec) return ksu;
	return null;
}

/*
 * The bridge callback is the only thing that can settle an execShell
 * promise, so a command the manager never answers -- a wedged root
 * shell, a service killed mid-command, a WebView that lost the
 * JavascriptInterface -- used to leave the promise pending forever.
 * runAction() only releases `busy` in its finally block, so one lost
 * callback disabled every action button on the page for the rest of its
 * life, with no way to recover short of leaving and reopening the WebUI.
 * The watchdog turns that permanent lockout into a reported, retryable
 * error. 90s is well past the slowest legitimate command here (a hot
 * reload runs service.sh with a 5s wait budget plus rmmod and dmesg).
 */
/*
 * Overridable so the harness in tools/tests/webui can exercise the
 * timeout path in milliseconds instead of waiting out a real 90s. A
 * page that never sets the global gets the default.
 */
const EXEC_TIMEOUT_MS = (() => {
	const override = Number(typeof window !== "undefined" && window.__pathmaskExecTimeoutMs);
	return Number.isFinite(override) && override > 0 ? override : 90000;
})();

const MAX_CONCURRENT_EXEC = 6;
let activeExecCount = 0;
const execWaitQueue = [];

function pumpExecQueue() {
	while (activeExecCount < MAX_CONCURRENT_EXEC && execWaitQueue.length) {
		const start = execWaitQueue.shift();
		activeExecCount += 1;
		start();
	}
}

function execShell(command, options = {}) {
	const bridge = getKsuBridge();
	if (!bridge) throw new Error(t("KernelSU WebUI API 不可用"));

	const timeoutMs = options.timeoutMs || EXEC_TIMEOUT_MS;

	return new Promise((resolve, reject) => {
		const start = () => {
			const callbackName = `pathmask_exec_${Date.now()}_${Math.random().toString(16).slice(2)}`;
			let timer = 0;
			let settled = false;

			// Single exit point so the watchdog and the callback can never
			// both settle the promise, and neither leaks the global, timer,
			// or concurrency slot.
			const settle = (finish, value) => {
				if (settled) return;
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = 0;
				}
				delete window[callbackName];
				activeExecCount = Math.max(0, activeExecCount - 1);
				pumpExecQueue();
				finish(value);
			};

			window[callbackName] = (errno, stdout, stderr) => {
				if (errno && errno !== 0) {
					const err = new Error(stderr || stdout || t("命令失败：{errno}", { errno }));
					err.errno = errno;
					err.stderr = stderr || "";
					err.stdout = stdout || "";
					settle(reject, err);
					return;
				}
				settle(resolve, stdout || "");
			};

			timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				timer = 0;
				// Leave a self-removing no-op rather than deleting the
				// global: the abandoned command is still running in the root
				// shell, and when it finally finishes the manager evaluates
				// `callbackName(...)` in the page.
				window[callbackName] = () => {
					delete window[callbackName];
				};
				activeExecCount = Math.max(0, activeExecCount - 1);
				pumpExecQueue();
				const err = new Error(t("命令超时（{0} 秒），已放弃等待", [Math.round(timeoutMs / 1000)]));
				err.timeout = true;
				reject(err);
			}, timeoutMs);

			try {
				bridge.exec(command, JSON.stringify({}), callbackName);
			} catch (error) {
				try {
					bridge.exec(command, callbackName);
				} catch (fallbackError) {
					settle(reject, error);
				}
			}
		};

		execWaitQueue.push(start);
		pumpExecQueue();
	});
}

async function safeExec(command) {
	try {
		return await execShell(command);
	} catch (error) {
		return `ERROR: ${error.message}`;
	}
}

/*
 * Variant of safeExec that returns a structured `{ ok, stdout, errno,
 * stderr, error }` result instead of either-stdout-or-error-string.
 * Used by the diagnostic collector so we can tell users *why* a
 * particular probe came back empty -- "dmesg returned EPERM" is much
 * more actionable than "(未生成)". Old call sites continue to use
 * safeExec.
 */
async function probeExec(command) {
	try {
		const stdout = await execShell(command);
		return { ok: true, stdout, errno: 0, stderr: "", error: "" };
	} catch (error) {
		return {
			ok: false,
			stdout: error.stdout || "",
			stderr: error.stderr || "",
			errno: error.errno || 1,
			error: error.message || String(error),
		};
	}
}

function showToast(message, { actionLabel = "", onAction = null } = {}) {
	toast.textContent = message;
	const hasAction = !!actionLabel && typeof onAction === "function";
	toast.classList.toggle("hasAction", hasAction);
	if (hasAction) {
		// Snackbar-style action (e.g. Undo); gets a longer timeout so it can be reached.
		const button = document.createElement("button");
		button.type = "button";
		button.className = "textButton toastAction";
		button.textContent = actionLabel;
		button.addEventListener("click", () => {
			clearTimeout(showToast.timer);
			toast.hidden = true;
			onAction();
		}, { once: true });
		toast.append(" ", button);
	}
	toast.hidden = false;
	clearTimeout(showToast.timer);
	showToast.timer = setTimeout(() => {
		toast.hidden = true;
	}, hasAction ? 8000 : 4200);
}

function syncActionControls(message) {
	busy = mutationBusy || pendingReads.size > 0;
	const saveBtn = $("#saveBtn");
	const reloadBtn = $("#reloadBtn");
	const canSaveHere = activePage === "config" || activePage === "general";
	for (const button of mutationButtons) {
		if (button === saveBtn) button.disabled = mutationBusy || !canSaveHere;
		else button.disabled = mutationBusy;
	}
	for (const radio of $$('input[name="scope"]')) radio.disabled = mutationBusy;
	for (const [key, buttons] of Object.entries(readButtonsByKey)) {
		const locked = pendingReads.has(key) || (mutationBusy && key !== "history");
		for (const button of buttons) button.disabled = locked;
	}
	if (reloadBtn) {
		const hasPending = (activePage === "apps" && !!appDirectory?.hasPendingDrafts())
			|| (!!ruleScopeDraft && ruleScopeDraft !== savedRuleMode());
		reloadBtn.classList.toggle("hasPendingDot", hasPending);
	}
	updateRuleModeView();
	if (message) statusText.textContent = message;
}

async function runAction(message, action) {
	if (mutationBusy) {
		showToast(t("正在处理，请稍等"));
		return;
	}

	mutationBusy = true;
	syncActionControls(message);
	try {
		return await action();
	} catch (error) {
		showToast(error.message);
		throw error;
	} finally {
		mutationBusy = false;
		syncActionControls();
	}
}

async function runReadAction(key, message, action) {
	if (pendingReads.has(key) || (mutationBusy && key !== "history")) {
		showToast(t("正在处理，请稍等"));
		return;
	}

	pendingReads.add(key);
	syncActionControls(message);
	try {
		return await action();
	} catch (error) {
		showToast(error.message);
		throw error;
	} finally {
		pendingReads.delete(key);
		syncActionControls();
	}
}

async function readFile(path) {
	return execShell(`[ -f ${shellQuote(path)} ] && cat ${shellQuote(path)} || true`);
}

async function readFileOrDefault(path, defaultLines = []) {
	const quoted = shellQuote(path);
	const fallback = defaultLines.length
		? `printf '%s\n' ${defaultLines.map(shellQuote).join(" ")}`
		: "true";
	return execShell(`[ -f ${quoted} ] && cat ${quoted} || ${fallback}`);
}

async function writeLines(path, lines) {
	const clean = lines.map((line) => line.trim()).filter(Boolean);
	const body = clean.length
		? `printf '%s\\n' ${clean.map(shellQuote).join(" ")} > ${shellQuote(path)}`
		: `: > ${shellQuote(path)}`;
	await execShell(`mkdir -p ${shellQuote(CONFIGDIR)}; chmod 0700 ${shellQuote(CONFIGDIR)} 2>/dev/null || true; ${body}`);
}

function linesFromText(text) {
	return text.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
}

function countCsv(text) {
	return text.split(",").map((item) => item.trim()).filter(Boolean).length;
}

function firstLine(text) {
	return (text || "").split(/\r?\n/)[0]?.trim() || "";
}

function normalizeScope(value) {
	const scope = (value || "").trim();
	if (scope === "global" || scope === "deny" || scope === "allow") return scope;
	return "deny";
}

function savedRuleMode(snapshot = lastSnapshot) {
	const value = (snapshot.ruleModeText || "").replace(/\n+$/, "");
	return ["global", "deny", "allow"].includes(value) ? value : "";
}

function configuredRuleScope(snapshot = lastSnapshot) {
	return savedRuleMode(snapshot) || normalizeScope(snapshot.scopeText);
}

function runningRuleScope(snapshot = lastSnapshot) {
	const mode = firstLine(snapshot.sysScopeText);
	return snapshot.moduleText?.trim() && ["global", "deny", "allow"].includes(mode) ? mode : "";
}

function emptyBlacklist(snapshot = lastSnapshot) {
	return savedRuleMode(snapshot) === "deny" && !snapshot.moduleText?.trim() &&
		snapshot.bootState?.ruleMode === "deny" && snapshot.bootState.state === "skipped-empty-targets";
}

function currentScope() {
	return ruleScopeDraft || configuredRuleScope();
}

function ruleEditorScope() {
	return currentScope();
}

function scopeLabel(scope) {
	const normal = normalizeScope(scope);
	if (normal === "global") return t("全局");
	if (normal === "allow") return t("白名单");
	return t("黑名单");
}

function updateScopeCopy(scope) {
	const normal = normalizeScope(scope);
	setText("#packagePanelTitle", normal === "allow" ? t("应用白名单") : t("应用列表"));
	setText("#scopeListHint", normal === "allow"
		? t("开关只编辑手动白名单；运行中豁免状态另行显示（也可能来自高级 UID 或共享 UID）。")
		: t("全局模式：所有应用都会看不到隐藏路径，应用列表不会参与判断。"));
	updateAllowSystemUidsState(normal);
}

function renderMigrationNotice(snapshot = lastSnapshot) {
	const panel = $("#migrationNoticePanel");
	if (!panel) return;
	const raw = (snapshot.migrationReportText || "").trim();
	if (!raw) {
		panel.hidden = true;
		return;
	}
	const summary = migrationSummary(raw);
	if (!summary.text && !summary.detail) {
		panel.hidden = true;
		return;
	}
	setText("#migrationNoticeSummary", summary.text || summary.detail);
	const detailNode = $("#migrationNoticeDetail");
	if (detailNode) {
		detailNode.hidden = !summary.detail || !summary.text;
		detailNode.textContent = summary.detail || "";
	}
	panel.hidden = false;
}

async function dismissMigrationNotice() {
	await execShell(`rm -f ${shellQuote(files.migrationReport)} 2>/dev/null || true`);
	lastSnapshot.migrationReportText = "";
	renderMigrationNotice(lastSnapshot);
}

function updateModePreviewBanner() {
	const banner = $("#modePreviewBanner");
	if (!banner) return;
	const saved = savedRuleMode();
	const choice = currentScope();
	const previewing = ["apps", "config"].includes(activePage) && !!saved && choice !== saved;
	banner.hidden = !previewing;
	if (previewing) {
		setText("#modePreviewText", t("正在编辑：{0}（尚未切换，当前运行：{1}）", [scopeLabel(choice), scopeLabel(saved)]));
	}
	const applyBtn = $("#modePreviewApplyBtn");
	if (applyBtn) applyBtn.disabled = mutationBusy || !lastSnapshot.koInfo;
}

function updateRuleModeView() {
	const choice = currentScope();
	const editor = ruleEditorScope();
	const saved = savedRuleMode();
	$("#scopeAppPanel").hidden = $("#scopeUidPanel").hidden = editor === "global";
	setText("#ruleModeHint", choice === "global" ? t("全局使用独立路径配置；配置页不需要选择应用。")
		: choice === "allow" ? t("白名单使用独立路径配置，打开开关的应用豁免。")
			: t("黑名单只使用各应用独立的隐藏路径配置。"));
	const boot = lastSnapshot.bootState;
	let status;
	if (!saved && (lastSnapshot.ruleModeText || boot?.state === "failed-rule-mode")) status = t("模式文件无效，重新应用一个模式可修复。");
	else if (!saved) status = t("等待重启完成旧版规则迁移，或点击「应用所选模式」立即生效。");
	else if (choice !== saved) status = t("已选「{0}」，尚未应用。请先保存对应规则。", [scopeLabel(choice)]);
	else if (emptyBlacklist())
		status = t("没有启用的应用路径，黑名单不会对任何应用生效。");
	else if (runningRuleScope() !== saved || boot?.ruleMode !== saved || !["loaded", "already-loaded"].includes(boot?.state))
		status = t("模式已保存，但当前未确认加载。");
	else status = t("已保存模式：{0}。", [scopeLabel(saved)]);
	setText("#ruleModeStatus", status);
	$("#applyRuleModeBtn").disabled = mutationBusy || !lastSnapshot.koInfo;
	$("#dock-apps").setAttribute("aria-controls", choice === "deny" ? "appsPanel" : "configPanel");
	if (!appDirectory) setText("#directoryStatus", t("新版配置资源未能加载，请重新安装模块包。"));
	updateModePreviewBanner();
}

function sharedModeKey(scope) {
	return normalizeScope(scope) === "allow" ? "allow" : "global";
}

function syncActiveSharedEditor() {
	if (!pathList) return;
	modePaths[activeSharedMode] = collectPaths();
	const hideInput = $("#hideDirentsInput");
	if (hideInput) modeHideDirents[activeSharedMode] = hideInput.checked;
}

function loadSharedEditor(scope, options = {}) {
	if (options.syncCurrent !== false) syncActiveSharedEditor();
	activeSharedMode = sharedModeKey(scope);
	renderPaths(modePaths[activeSharedMode] || []);
	const hideInput = $("#hideDirentsInput");
	if (hideInput) hideInput.checked = modeHideDirents[activeSharedMode] !== false;
}

function syncActiveUidText() {
	const input = $("#denyUidsInput");
	if (input) allowUidText = input.value;
}

function activeDirectUids() {
	syncActiveUidText();
	return linesFromText(allowUidText || "");
}

function sortedAllowPackages() {
	return [...selectedPackages].sort();
}

// Mirror service.sh's accept-list for boolean *.conf files. The kernel
// param itself is bool 0/1, but we accept the same human-friendly values
// here so a manually-edited conf with "true"/"yes" still loads cleanly.
function parseBoolish(text, fallback = false) {
	const v = firstLine(text).toLowerCase();
	if (v === "") return fallback;
	if (v === "1" || v === "true" || v === "yes" || v === "on" || v === "y") return true;
	if (v === "0" || v === "false" || v === "no" || v === "off" || v === "n") return false;
	return fallback;
}

// Mirror of service.sh's hide_dirents normalisation, verbatim: it takes
// `head -n 1 | tr -d '\r'` and matches `0|false|False|no|No` (case
// sensitive, no trimming) as off and everything else -- including a
// missing or empty file -- as on. Keep the two in lockstep; if service.sh
// ever widens its case, widen this set with it.
const HIDE_DIRENTS_OFF = new Set(["0", "false", "False", "no", "No"]);

function parseHideDirents(text) {
	const line = String(text || "").split("\n")[0].replace(/\r/g, "");
	return !HIDE_DIRENTS_OFF.has(line);
}

// Decode the contents of /data/adb/pathmask/syscall_hooks.conf into
// the set of currently-enabled syscall short names. Tolerates either
// a single comma-separated line ("newfstatat,statx") or one token per
// line, in any combination -- service.sh joins both forms before
// passing to insmod, so both should round-trip through here.
//
// Special tokens "all" and "none" reset the running set so that, e.g.,
// a conf containing "all" reads back as every checkbox ticked. An
// empty conf falls back to the recommended default (DEFAULT_SYSCALL_HOOKS).
function parseSyscallHooksText(text) {
	const enabled = new Set();
	let anyToken = false;
	const raw = (text || "").split(/[\s,]+/);
	for (const token of raw) {
		const t = token.trim();
		if (!t || t.startsWith("#")) continue;
		anyToken = true;
		if (t === "all") {
			for (const name of ALL_SYSCALL_HOOKS) enabled.add(name);
			continue;
		}
		if (t === "none") {
			enabled.clear();
			continue;
		}
		if (SYSCALL_HOOK_SET.has(t)) {
			enabled.add(t);
		}
		// Unknown tokens are silently ignored here; service.sh and the
		// kernel both warn separately so we don't double-flag them.
	}
	if (!anyToken) {
		// Empty conf -> use the recommended subset.
		return new Set(DEFAULT_SYSCALL_HOOKS);
	}
	return enabled;
}

function applySyscallHooksToCheckboxes(text) {
	const enabled = parseSyscallHooksText(text);
	for (const cb of document.querySelectorAll('#syscallHooksDetails input[data-syscall]')) {
		cb.checked = enabled.has(cb.dataset.syscall);
	}
}

function collectSyscallHooks() {
	const result = [];
	for (const cb of document.querySelectorAll('#syscallHooksDetails input[data-syscall]')) {
		if (cb.checked) result.push(cb.dataset.syscall);
	}
	return result;
}

// When the master toggle is off the per-syscall list is meaningless --
// service.sh forces "none" anyway -- so disable the checkboxes to make
// the dependency obvious. Keep the <details> expandable either way so
// the user can see what would be enabled if they flip the master back on.
function updateSyscallHooksDisabledState() {
	const master = $("#enableSyscallHooksInput");
	const details = $("#syscallHooksDetails");
	if (!master || !details) return;
	const off = !master.checked;
	for (const cb of details.querySelectorAll('input[data-syscall]')) {
		cb.disabled = off;
	}
	details.classList.toggle("disabled", off);
}

function parseAllowSystemUidsText(text) {
	const enabled = new Set();
	for (const token of (text || "").split(/[\s,]+/)) {
		const uid = token.trim();
		if (!uid || uid.startsWith("#")) continue;
		if (ALLOW_SYSTEM_UID_SET.has(uid)) enabled.add(uid);
	}
	return enabled;
}

function applyAllowSystemUidsToCheckboxes(text) {
	const enabled = parseAllowSystemUidsText(text);
	for (const cb of document.querySelectorAll('#allowSystemUidsDetails input[data-allow-system-uid]')) {
		cb.checked = enabled.has(cb.dataset.allowSystemUid);
	}
}

function collectAllowSystemUids() {
	const result = [];
	for (const cb of document.querySelectorAll('#allowSystemUidsDetails input[data-allow-system-uid]')) {
		if (cb.checked) result.push(cb.dataset.allowSystemUid);
	}
	return result;
}

function updateAllowSystemUidsState(scope = currentScope()) {
	const details = $("#allowSystemUidsDetails");
	if (!details) return;
	const disabled = normalizeScope(scope) !== "allow";
	for (const cb of details.querySelectorAll('input[data-allow-system-uid]')) {
		cb.disabled = disabled;
	}
	details.classList.toggle("disabled", disabled);
}

function setText(selector, value) {
	const node = $(selector);
	if (node) node.textContent = value;
}

function updatePathListEmptyState() {
	const empty = $("#pathListEmpty");
	const header = $(".pathRowHeader");
	const hasRows = pathList && pathList.children.length > 0;
	if (empty) empty.hidden = hasRows;
	if (header) header.hidden = !hasRows;
}

function renderPaths(paths) {
	pathList.textContent = "";
	for (const path of paths) addPathRow(path);
	updatePathListEmptyState();
}


// A target_path.conf line is one of:
//   - literal:                `/system_ext/app/SoterService`
//   - glob (any segment):     `/dev/???/scene_mode_category`
//   - `dir:` prefix:          hide parent of each match
//   - `any:<group>:` prefix:  member of an OR group; the boot wait
//                             is satisfied if *any* member of the
//                             group resolves. Useful for "Scene 8.x
//                             OR Scene 9.3+" style configs where
//                             one of two paths will exist.
//
// Prefix order is fixed: `any:<group>:dir:<path>`. dir: stays
// adjacent to the path so it's obvious which prefix governs which
// behaviour (group membership vs parent-hiding).
function splitTargetLine(raw) {
	let trimmed = (raw || "").trim();
	let group = "";
	const m = trimmed.match(/^any:([^:]*):(.*)$/);
	if (m) {
		group = m[1];
		trimmed = m[2].trim();
	}
	let useParent = false;
	if (trimmed.startsWith("dir:")) {
		useParent = true;
		trimmed = trimmed.slice(4).trim();
	}
	return { group, useParent, path: trimmed };
}

function joinTargetLine(path, useParent, group) {
	const p = (path || "").trim();
	if (!p) return "";
	let out = useParent ? `dir:${p}` : p;
	const g = (group || "").trim();
	if (g) out = `any:${g}:${out}`;
	return out;
}

function addPathRow(value = "", options = {}) {
	const { useParent, path, group } = splitTargetLine(value);

	const row = document.createElement("div");
	row.className = "pathRow";

	const input = document.createElement("input");
	input.type = "text";
	input.className = "pathRowPath";
	input.value = path;

	const groupField = document.createElement("label");
	groupField.className = "pathRowGroupField";
	const groupLabel = document.createElement("span");
	groupLabel.className = "pathRowFieldLabel";
	groupLabel.setAttribute("aria-hidden", "true");
	const groupInput = document.createElement("input");
	groupInput.type = "text";
	groupInput.className = "pathRowGroup";
	groupInput.value = group;
	groupField.append(groupLabel, groupInput);

	const dirToggle = document.createElement("label");
	dirToggle.className = "pathRowDirToggle";
	const dirCheckbox = document.createElement("input");
	dirCheckbox.type = "checkbox";
	dirCheckbox.checked = useParent;
	const dirLabel = document.createElement("span");
	dirLabel.className = "pathRowFieldLabel";
	dirLabel.setAttribute("aria-hidden", "true");
	dirToggle.append(dirCheckbox, dirLabel);

	const remove = document.createElement("button");
	remove.type = "button";
	remove.className = "textButton";
	remove.addEventListener("click", () => {
		row.remove();
		updatePathListEmptyState();
	});

	row.append(input, groupField, dirToggle, remove);
	applyPathRowText(row);
	pathList.append(row);
	updatePathListEmptyState();
	/*
	 * Opt-in rather than the default. 添加 wants the caret waiting in the
	 * new empty field, but renderPaths() rebuilds every row from disk on
	 * each config read and used to focus each one in turn -- so the last
	 * path input kept focus. On an Android WebView a programmatically
	 * focused text input raises the soft keyboard, which is why pressing
	 * 刷新 on the Mask tab popped the IME over the hidden-path list.
	 * The same rebuild runs on page load and after 保存配置 / 恢复默认配置
	 * / toggling procguard, so all of those were affected too.
	 */
	if (options.focus) input.focus();
}

/*
 * The path rows are the one repeated widget that carries translated
 * text, so their labels live here: addPathRow() applies them on
 * creation, and a language switch re-applies them to rows that already
 * exist instead of rebuilding the list (which would drop edits).
 */
function applyPathRowText(row) {
	const inputs = row.querySelectorAll('input[type="text"]');
	const pathInput = inputs[0];
	const groupInput = inputs[1];
	const dirToggle = row.querySelector(".pathRowDirToggle");
	const remove = row.querySelector("button");
	if (pathInput) {
		pathInput.placeholder = t("/system/app/example 或 /dev/???/marker");
		pathInput.setAttribute("aria-label", t("路径"));
	}
	if (groupInput) {
		groupInput.setAttribute("aria-label", t("组"));
		groupInput.parentElement.querySelector(".pathRowFieldLabel").textContent = t("组");
		groupInput.title = t("可选 OR 组名。同名组内任一行命中即视为该组满足，所有未分组的行仍需各自存在");
	}
	if (dirToggle) {
		dirToggle.querySelector("input").setAttribute("aria-label", t("父级"));
		dirToggle.querySelector(".pathRowFieldLabel").textContent = t("父级");
		dirToggle.title = t("勾选后隐藏匹配项的父目录（dir:）。对随机父目录场景必须勾选");
	}
	if (remove) {
		remove.textContent = t("删");
		remove.setAttribute("aria-label", t("删除路径"));
	}
}

function collectPaths() {
	return [...pathList.querySelectorAll(".pathRow")]
		.map((row) => {
			const inputs = row.querySelectorAll('input[type="text"]');
			const pathInput = inputs[0];
			const groupInput = inputs[1];
			const dirCheckbox = row.querySelector('input[type="checkbox"]');
			return joinTargetLine(
				pathInput?.value,
				dirCheckbox?.checked,
				groupInput?.value
			);
		})
		.filter(Boolean);
}

function parsePackageLine(line) {
	const match = line.match(/^package:(.+?)\s+uid:(\d+)$/);
	if (!match) return null;
	return { pkg: match[1], uid: match[2] };
}

/*
 * Rendering cap. A device with "系统应用" enabled can list 400+ packages;
 * building that many labelled rows on every keystroke of the search box
 * is visibly laggy on a phone, and nobody scrolls to row 300 to find an
 * app they could have typed two characters of. The count line below the
 * search box says how many were held back.
 */
const APP_RENDER_LIMIT = 200;

function appMatchesQuery(app, query) {
	if (!query) return true;
	return app.pkg.toLowerCase().includes(query)
		|| (app.label || "").toLowerCase().includes(query)
		|| String(app.uid || "").includes(query);
}

function buildAppRow(app, exemptions) {
	const row = document.createElement("label");
	row.className = selectedPackages.has(app.pkg) ? "appRow allowAppRow switchRow selected" : "appRow allowAppRow switchRow";

	const checkbox = document.createElement("input");
	checkbox.type = "checkbox";
	checkbox.checked = selectedPackages.has(app.pkg);
	checkbox.setAttribute("role", "switch");
	checkbox.setAttribute("aria-label", t("将 {0} 手动加入白名单", [app.label || app.pkg]));
	checkbox.addEventListener("change", () => {
		if (checkbox.checked) selectedPackages.add(app.pkg);
		else selectedPackages.delete(app.pkg);
		// In-place only. The previous version called renderApps()
		// here, which re-sorts selected rows to the top and rebuilds
		// the list from an empty container -- so the row you had just
		// ticked moved away from the pointer and the scroll position
		// reset to the top. Selecting several apps in a row meant
		// hunting for each one again.
		row.classList.toggle("selected", checkbox.checked);
		updateHealthList();
	});

	const text = document.createElement("div");
	text.className = "pkg";
	const name = document.createElement("span");
	name.className = "pkgName";
	name.textContent = app.label || app.pkg;
	text.append(name);
	if (app.label && app.label !== app.pkg) {
		const label = document.createElement("small");
		label.className = "pkgLabel";
		label.textContent = app.pkg;
		text.append(label);
	}

	const uid = document.createElement("div");
	uid.className = "uid";
	uid.textContent = app.uid;
	text.append(uid);
	if (exemptions && /^\d+$/.test(app.uid)) {
		const effective = document.createElement("span");
		effective.className = "pkgLabel runtimeExemption";
		effective.textContent = exemptions.has(app.uid) ? t("共享路径：运行中已豁免") : t("共享路径：运行中未豁免");
		text.append(effective);
	}
	const icon = document.createElement("span");
	icon.className = "directoryIcon";
	icon.setAttribute("aria-hidden", "true");
	window.PathMaskAppDirectory?.setIcon?.(icon, app.pkg);
	row.append(icon, text, checkbox);
	return row;
}

function renderApps() {
	if (!appList) return;
	const searchInput = $("#searchInput");
	const query = (searchInput ? searchInput.value : "").trim().toLowerCase();
	// Search input, scope switches and language switches all rebuild
	// this list; without carrying the offset over, typing one character
	// threw the reader back to the top of a scrollable 340px box.
	const scrollTop = appList.scrollTop;

	const filtered = apps.filter((app) => appMatchesQuery(app, query));
	filtered.sort((a, b) => {
		const selectedA = selectedPackages.has(a.pkg);
		const selectedB = selectedPackages.has(b.pkg);
		if (selectedA !== selectedB) return selectedA ? -1 : 1;
		return a.pkg.localeCompare(b.pkg);
	});

	const shown = filtered.slice(0, APP_RENDER_LIMIT);
	// One append instead of one per row: appending to a live element in
	// a loop makes the engine re-run layout for each row.
	const fragment = document.createDocumentFragment();
	const runningUids = (lastSnapshot.sysDenyUids || "").trim();
	const exemptions = runningRuleScope() === "allow" && /^\d+(,\d+)*$/.test(runningUids)
		? new Set(runningUids.split(",")) : null;
	for (const app of shown) fragment.append(buildAppRow(app, exemptions));

	appList.textContent = "";
	appList.append(fragment);
	appList.scrollTop = scrollTop;

	updateAppListCount(filtered.length, shown.length);
}

function updateAppListCount(matched = 0, shown = 0) {
	const node = $("#appListCount");
	if (!node) return;
	if (!apps.length) {
		node.textContent = "";
		node.hidden = true;
		return;
	}
	node.hidden = false;
	node.textContent = matched > shown
		? t("显示前 {0} 个，共匹配 {1} 个应用；输入包名或应用名可缩小范围", [shown, matched])
		: t("共 {0} 个应用", [matched]);
}

/*
 * KernelSU injects a native package API next to exec: listPackages(type)
 * with type "user" | "system" | "all", and getPackagesInfo(names)
 * returning { packageName, appLabel, isSystem, uid, versionName }.
 *
 * Preferring it over `pm list packages -U` fixes three things at once:
 * rows can show the human-readable app label instead of a bare package
 * name; the 系统应用 toggle filters on the manager's own isSystem flag
 * rather than on `pm -3`, which disagrees with it for preinstalled and
 * updated-system apps; and no `pm` subprocess is spawned, which on some
 * devices costs seconds and is the usual reason 加载 looks like it hung.
 *
 * Older managers only inject exec, so the shell path stays as fallback.
 *
 * These are raw @JavascriptInterface methods, not the `kernelsu` npm
 * wrapper: Java can only hand primitives across, so listPackages returns
 * a JSON string and getPackagesInfo both takes and returns one. The npm
 * package does exactly this JSON.parse / JSON.stringify dance. Passing a
 * JS array straight through would reach Java as "a,b,c" and a string
 * result would never pass Array.isArray, silently forcing the pm path on
 * every real device.
 */
function parseBridgeJson(value) {
	if (Array.isArray(value)) return value;
	if (typeof value !== "string" || value === "") return null;
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : null;
	} catch (error) {
		return null;
	}
}

function loadAppsFromNativeBridge(bridge, showSystem) {
	const names = parseBridgeJson(bridge.listPackages(showSystem ? "all" : "user"));
	if (!names) return null;
	if (!names.length) return [];
	const infos = parseBridgeJson(bridge.getPackagesInfo(JSON.stringify(names)));
	if (!infos?.length) return null;
	const rows = infos
		.filter(info => typeof info?.packageName === "string" && info.packageName)
		.map(info => ({
			pkg: info.packageName,
			uid: info.uid == null ? "" : String(info.uid),
			label: typeof info.appLabel === "string" ? info.appLabel : "",
			system: !!info.isSystem,
		}));
	return rows.length ? rows.sort((a, b) => a.pkg.localeCompare(b.pkg)) : null;
}

async function loadAppsFromShell(showSystem) {
	const command = showSystem ? "pm list packages -U" : "pm list packages -U -3";
	const output = await execShell(command);
	return output.split(/\r?\n/)
		.map(parsePackageLine)
		.filter(Boolean)
		.sort((a, b) => a.pkg.localeCompare(b.pkg));
}

// Both the application directory and the legacy editor use the same
// read-only package reader, but keep separate filters and UI state.
async function readInstalledApps(showSystem) {
	const bridge = getKsuBridge();
	if (typeof bridge?.listPackages === "function" && typeof bridge?.getPackagesInfo === "function") {
		try {
			const rows = loadAppsFromNativeBridge(bridge, showSystem);
			if (rows !== null) return rows;
		} catch (_) {
			// Older managers may expose but fail to implement the native reader.
		}
	}
	return loadAppsFromShell(showSystem);
}

// Map(user -> Map(uid -> [package])) for the shared-UID check. Same query and
// fd caveat as pm_inventory_for_user: stdin from /dev/null, stdout via pipe.
async function readUidOwners(users) {
	const codec = window.PathMaskProfileDrafts;
	const result = new Map();
	await Promise.all([...new Set(users)].map(async (user) => {
		if (!Number.isSafeInteger(user) || user < 0) return;
		const output = await execShell(`(cmd package list packages --user ${user} -U 2>/dev/null < /dev/null || pm list packages --user ${user} -U 2>/dev/null < /dev/null)`);
		const owners = codec.parseUidOwners(output);
		if (owners.size) result.set(user, owners);
	}));
	return result;
}

async function loadApps() {
	statusText.textContent = t("正在加载应用...");
	apps = await readInstalledApps($("#showSystemInput").checked);
	appList.scrollTop = 0;
	renderApps();
	showToast(t("已加载 {0} 个应用", [apps.length]));
}

function renderHealth(items) {
	const list = $("#healthList");
	list.textContent = "";

	for (const item of items) {
		const li = document.createElement("li");
		li.className = `healthItem ${item.level}`;

		const title = document.createElement("strong");
		title.textContent = item.title;

		const body = document.createElement("span");
		body.textContent = item.body;

		li.append(title, body);
		list.append(li);
	}
}

function updatePauseButtonState(paused) {
	const pauseBtn = $("#pauseBtn");
	if (!pauseBtn) return;
	pauseBtn.dataset.paused = paused ? "1" : "0";
	const label = pauseBtn.querySelector("span");
	const icon = pauseBtn.querySelector("svg");
	const fullTitle = paused ? t("恢复隐藏") : t("暂停隐藏");
	pauseBtn.setAttribute("title", fullTitle);
	pauseBtn.setAttribute("aria-label", fullTitle);
	if (label) label.textContent = paused ? t("恢复") : t("暂停");
	if (icon) {
		icon.innerHTML = paused
			? '<path d="M8 5.5v13l10.5-6.5Z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>'
			: '<path d="M8.5 5.5v13M15.5 5.5v13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>';
	}
}

function updateSummary(snapshot) {
	const loaded = !!(snapshot.moduleText || "").trim();
	const legacyLoaded = !!(snapshot.legacyModuleText || "").trim();
	const paused = !loaded && !legacyLoaded && snapshot.bootState?.state === "paused";
	const managed = savedRuleMode(snapshot);
	const scope = runningRuleScope(snapshot) || configuredRuleScope(snapshot);
	const configuredTargetCount = linesFromText(snapshot.targetText || "").length;
	const resolvedTargetCount = Number.parseInt((snapshot.sysResolvedCount || "").trim(), 10);
	const runtimeAutoCount = linesFromText(snapshot.sceneDebugfsPathsText || "").length;
	const targetCount = loaded && Number.isFinite(resolvedTargetCount)
		? resolvedTargetCount
		: configuredTargetCount + runtimeAutoCount;
	const sysUidCount = countCsv(snapshot.sysDenyUids || "");
	const configUidCount = linesFromText(snapshot.uidText || "").length +
		(scope === "allow" ? parseAllowSystemUidsText(snapshot.allowSystemUidText || "").size : 0);

	const moduleStateNode = $("#moduleState");
	const metricCard = moduleStateNode?.closest(".metric");
	setText("#moduleState", loaded ? t("已加载") : paused ? t("已暂停") : legacyLoaded ? t("旧模块已加载") : t("未加载"));
	if (metricCard) {
		metricCard.classList.toggle("metricWarning", paused);
		metricCard.classList.toggle("metricEmphasis", !paused);
	}
	updatePauseButtonState(paused);
	setText("#scopeState", scopeLabel(scope));
	setText("#uidMetricLabel", managed === "deny" ? t("启用规则")
		: scope === "allow" ? t("白名单 UID") : scope === "deny" ? t("黑名单 UID") : t("作用 UID"));
	const pathCount = /^\d+ (\d+)$/.exec((snapshot.sysAppProfiles || "").trim());
	setText("#targetCount", managed === "deny" ? (pathCount?.[1] || (loaded ? "—" : "0")) : String(targetCount));
	let denyRuleCount = 0;
	if (managed === "deny") {
		const summary = appDirectory?.getProfileSummary?.();
		if (snapshot.appProfilesParsed) {
			for (const rule of snapshot.appProfilesParsed.values()) {
				if (rule.enabled && rule.paths.length) denyRuleCount += 1;
			}
		} else if (summary) {
			denyRuleCount = summary.enabledProfiles;
		}
	}
	setText("#uidCount", managed === "global" ? "—" : managed === "deny" ? String(denyRuleCount) : String(sysUidCount || configUidCount));
	updateScopeCopy(ruleEditorScope());
	updateRuleModeView();
	statusText.textContent = loaded ? t("模块已加载") : paused ? t("隐藏已暂停，热重载可恢复") : t("模块未加载");
}

function updateAutoSceneDebugfsStatus(snapshot = lastSnapshot) {
	const node = $("#autoSceneDebugfsStatus");
	if (!node) return;
	const configured = parseBoolish(snapshot.autoSceneDebugfsText, DEFAULT_AUTO_SCENE_DEBUGFS);
	const state = snapshot.sceneDebugfsState || {};
	const applied = state.appliedEnabled === 1;
	const paths = linesFromText(snapshot.sceneDebugfsPathsText || "");
	const loaded = !!(snapshot.moduleText || "").trim();

	let message = "";
	if (configured && savedRuleMode(snapshot) === "deny") {
		message = t("黑名单模式不启用共享 Scene 自动识别，请在应用路径中添加 dir:/dev/???/scene_mode_category。");
	} else if (loaded && configured !== applied) {
		message = configured
			? t("已保存，热重载或重启后开始自动识别")
			: t("已关闭，热重载或重启后移除已识别路径");
	} else if (configured && (state.status === "found" || state.status === "late-found") && paths.length) {
		message = paths.length === 1
			? t("已识别：{path}", { path: paths[0] })
			: t("已识别 {count} 个 /dev debugfs 挂载点", { count: paths.length });
	} else if (configured && state.status === "no-package") {
		message = t("未安装 Scene，已跳过自动识别");
	} else if (configured && state.status === "late-watching") {
		message = t("前台扫描未找到，后台监视 Scene 挂载");
	} else if (configured && state.status === "late-found-pending") {
		message = t("已发现晚启动挂载点，正在受控热重载…");
	} else if (configured && state.status === "late-reload-retry") {
		message = t("已发现挂载点，自动热重载正在重试");
	} else if (configured && state.status === "late-reload-failed") {
		message = t("已发现挂载点，但自动热重载失败");
	} else if (configured && state.status === "watch-timeout") {
		message = t("后台监视超时，可在 Scene 启动后手动热重载");
	} else if (configured && state.status === "waiting") {
		message = t("正在等待 Scene debugfs 挂载点…");
	} else if (configured && state.status === "error") {
		message = t("自动识别失败，请查看诊断日志");
	} else if (configured && state.status === "not-found") {
		message = t("本次未识别到挂载点，其他隐藏路径不受影响");
	} else if (configured) {
		message = t("热重载或重启时自动识别");
	}

	node.textContent = message;
	node.hidden = !message;
}

function updateHealthList() {
	const snapshot = lastSnapshot;
	const items = [];
	const loaded = snapshot.moduleText?.trim();
	const legacyLoaded = snapshot.legacyModuleText?.trim();
	const managed = savedRuleMode(snapshot);
	const scope = configuredRuleScope(snapshot);
	const intentionalEmpty = emptyBlacklist(snapshot);
	const targets = collectPaths();
	const selected = scope === "allow" ? [...selectedPackages] : [];
	const directUids = scope === "allow" ? linesFromText(allowUidText || "") : [];
	const allowSystemUids = scope === "allow" ? collectAllowSystemUids() : [];
	const sysUids = linesFromText((snapshot.sysDenyUids || "").replace(/,/g, "\n"));
	const loadFailCount = Number.parseInt(firstLine(snapshot.loadFailCountText), 10) || 0;
	const loadFailReason = firstLine(snapshot.loadFailReasonText);

	if (loaded) {
		items.push({ level: "ok", title: t("模块已加载"), body: loaded });
		const vfsRaw = (snapshot.sysVfsHooksActive || "").trim();
		const vfsActive = vfsRaw === "" ? -1 : Number.parseInt(vfsRaw, 10);
		const pmMissedRaw = (snapshot.sysPathmaskMissed || "").trim();
		const pmMissed = pmMissedRaw === "" ? 0 : (Number.parseInt(pmMissedRaw, 10) || 0);
		if (vfsRaw !== "" || pmMissedRaw !== "") {
			const backendBody = vfsActive === 2
				? t("VFS 后端生效中（vfs_hooks_active={0}，missed={1}）。", [vfsActive, pmMissed])
				: vfsActive === 1
					? t("VFS 部分生效，已自动混合回退（vfs_hooks_active={0}/2，missed={1}）。", [vfsActive, pmMissed])
					: vfsActive === 0
						? t("Syscall 回退后端运行中（vfs_hooks_active=0，missed={0}）。", [pmMissed])
						: t("探针丢弃计数 missed={0}。", [pmMissed]);
			items.push({
				level: (pmMissed > 0 || vfsActive === 1) ? "warn" : "ok",
				title: t("拦截后端"),
				body: backendBody,
			});
		}
	} else if (legacyLoaded) {
		items.push({ level: "warn", title: t("旧 nohello 模块仍在运行"), body: t("卸载旧模块并重启后再安装 PathMask。") });
	} else if (!intentionalEmpty) {
		items.push({ level: "bad", title: t("模块未加载"), body: t("查看脚本日志和内核日志，重点找 ko 缺失、KMI 不匹配、UID 为空或目标路径不存在。") });
	}

	const bootStatusItem = intentionalEmpty ? null : describeBootState(snapshot, !!loaded);
	if (bootStatusItem) {
		items.push(bootStatusItem);
	}

	if ((snapshot.koInfo || "").includes("No such file") || (snapshot.koInfo || "").includes("missing")) {
		items.push({ level: "bad", title: t("pathmask.ko 不存在"), body: t(`{0} 缺失，重新安装模块包。`, [files.ko]) });
	} else {
		items.push({ level: "ok", title: t("模块文件存在"), body: `${files.ko}` });
	}

	const pgKoPresent = (snapshot.procguardKoInfo || "").trim() === "present";
	const pgLoaded = !!(snapshot.procguardModuleText || "").trim();
	const pgEnabled = parseBoolish(snapshot.procguardConfText, false);
	if (!pgKoPresent && pgEnabled) {
		items.push({ level: "warn", title: t("procguard.ko 缺失"), body: t("procguard.conf 为启用但模块包里没有 procguard.ko，隔离防护不可用。") });
	} else if (pgLoaded) {
		items.push({ level: "ok", title: t("隔离防护生效中"), body: t(`procguard 已加载，已拦截 {0} 次 readproc 查询。`, [(snapshot.procguardHits || "").trim() || "0"]) });
	} else if (pgEnabled) {
		items.push({ level: "warn", title: t("隔离防护已启用但未加载"), body: t("在「防护」页重新切换一次开关，或点「保存并热重载」。") });
	} else {
		items.push({ level: "ok", title: t("隔离防护已停用"), body: t("隔离进程仍可遍历 /proc；需要时到「防护」页启用。") });
	}

	const cgKoPresent = (snapshot.clockguardKoInfo || "").trim() === "present";
	const cgLoaded = !!(snapshot.clockguardModuleText || "").trim();
	const cgEnabled = parseBoolish(snapshot.clockguardConfText, false);
	const cgAction = normalizeClockguardActionMode(snapshot.clockguardRunningActionMode || snapshot.clockguardActionModeText);
	const cgMode = normalizeClockguardDenyMode(snapshot.clockguardRunningDenyMode || snapshot.clockguardDenyModeText);
	if (!cgKoPresent && cgEnabled) {
		items.push({ level: "warn", title: t("clockguard.ko 缺失"), body: t("clockguard.conf 为启用但模块包里没有 clockguard.ko，跨进程 CPU 时钟防护不可用。") });
	} else if (cgLoaded) {
		items.push({
			level: "ok",
			title: t("跨进程 CPU 时钟防护生效中"),
			body: cgAction === "freeze"
				? t("clockguard 已加载：精确冻结生效（已冻结 {0} 次，槽位 {1}，策略：{2}）。", [
					(snapshot.clockguardFrozenHits || "").trim() || "0",
					(snapshot.clockguardFrozenSlots || "").trim() || "0",
					cgAction,
				])
				: t("clockguard 已加载：全局拦截生效（已拦截 {0} 次，返回码：{1}）。", [
					(snapshot.clockguardHits || "").trim() || "0",
					cgMode,
				]),
		});
	} else if (cgEnabled) {
		items.push({ level: "warn", title: t("跨进程 CPU 时钟防护已启用但未加载"), body: t("在「防护」页重新切换一次开关，或点「保存并热重载」。") });
	} else {
		items.push({ level: "ok", title: t("跨进程 CPU 时钟防护已停用"), body: t("普通应用仍可读取跨进程 CPU 时钟；需要时到「防护」页启用。") });
	}

	const pmPaused = !(snapshot.moduleText || "").trim() && snapshot.bootState?.state === "paused";
	if (cgLoaded && clockguardHideStatus.enabled && clockguardHideStatus.path &&
		clockguardHideStatus.resolved === "1" && clockguardHideStatus.notifier !== "1") {
		items.push({
			level: "warn",
			title: t("ClockGuard sysfs 隐藏处于降级状态"),
			body: t("stat 遮罩已生效，但 direct rmmod clockguard 不会自动清理规则；请通过 WebUI/service 停用，或升级 pathmask.ko。"),
		});
	} else if (cgLoaded && clockguardHideStatus.enabled && (!clockguardHideStatus.path || clockguardHideStatus.resolved !== "1")) {
		items.push(pmPaused
			? {
				level: "warn",
				title: t("ClockGuard sysfs 隐藏已随 PathMask 暂停"),
				body: t("PathMask 当前处于暂停状态，sysfs 模块目录暂未对普通应用隐藏；点击「恢复」后自动生效。"),
			}
			: {
				level: "warn",
				title: t("ClockGuard sysfs 隐藏未确认"),
				body: t("偏好已开启，但内核尚未确认隐藏规则；请尝试保存并热重载，或确认 pathmask.ko 已同步升级。"),
			});
	}

	const autoSceneEnabled = managed !== "deny" && !!$("#autoSceneDebugfsInput")?.checked;
	if (managed === "deny") {
		const receipt = /^\d+ (\d+)$/.exec((snapshot.sysAppProfiles || "").trim());
		items.push({ level: receipt || intentionalEmpty ? "ok" : "warn", title: t("逐应用规则"),
			body: receipt ? t("内核当前确认 {0} 条逐应用路径。", [receipt[1]])
				 : intentionalEmpty ? t("没有启用的应用路径，黑名单不会对任何应用生效。")
					: t("逐应用规则尚未收到内核确认。") });
	} else {
		if ((scope === "deny" || scope === "allow") && selected.length === 0 && directUids.length === 0 && allowSystemUids.length === 0 && sysUids.length === 0) {
			const listName = scope === "allow" ? t("白名单") : t("黑名单");
			items.push({ level: "bad", title: t(`{0}为空`, [listName]), body: t(`{0} 模式下没有包名或 UID，service.sh 会跳过加载。`, [scope]) });
		} else if (scope === "deny" || scope === "allow") {
			const listName = scope === "allow" ? t("白名单") : t("黑名单");
			const systemPart = scope === "allow" ? t(`，系统 UID {0} 个`, [allowSystemUids.length]) : "";
			items.push({ level: "ok", title: t(`{0}模式有目标`, [listName]), body: t(`包名 {0} 个，直接 UID {1} 个{2}。`, [selected.length, directUids.length, systemPart]) });
		}

		if (targets.length === 0 && !autoSceneEnabled) {
			items.push({ level: "bad", title: t("隐藏路径为空"), body: t("至少保留一个存在的路径，否则模块不会加载。") });
		} else if (targets.length === 0) {
			items.push({ level: "warn", title: t("仅依赖 Scene 自动识别"), body: t("如果等待时间内没有识别到 /dev debugfs，模块将跳过加载。") });
		} else if (snapshot.targetProbeHidden) {
			const resolved = Number.isFinite(snapshot.targetResolvedCount) ? snapshot.targetResolvedCount : -1;
			if (resolved < 0) {
				items.push({ level: "ok", title: t("隐藏路径配置有效"), body: t(`{0} 条路径（当前模式下被自身隐藏，跳过 stat 探测）。`, [targets.length]) });
			} else if (resolved === targets.length) {
				items.push({ level: "ok", title: t("隐藏路径配置有效"), body: t(`内核已解析 {0}/{1} 条路径（当前模式下 stat 会被自身拦截，故跳过用户态探测）。`, [resolved, targets.length]) });
			} else if (resolved === 0) {
				items.push({ level: "warn", title: t("内核未解析到任何路径"), body: t(`配置了 {0} 条路径但内核加载时全部跳过；可能配置变更后未重启或热重载。`, [targets.length]) });
			} else {
				items.push({ level: "warn", title: t("部分路径未解析"), body: t(`内核仅解析了 {0}/{1} 条路径，剩余的在加载时不存在被跳过；查看 dmesg 找具体哪一条。`, [resolved, targets.length]) });
			}
		} else if ((snapshot.targetProbe || "").includes("MISS")) {
			items.push({ level: "warn", title: t("有路径当前不存在"), body: t("不存在的路径会在内核加载时被跳过。") });
		} else {
			items.push({ level: "ok", title: t("隐藏路径配置有效"), body: t(`{0} 条路径。`, [targets.length]) });
		}
	}
	const sceneState = snapshot.sceneDebugfsState || {};
	const sceneApplied = sceneState.appliedEnabled === 1;
	if (loaded && autoSceneEnabled !== sceneApplied) {
		items.push({ level: "warn", title: t("Scene 自动识别配置尚未应用"), body: t("点击“保存并热重载”或重启后生效。") });
	} else if (autoSceneEnabled && (sceneState.status === "found" || sceneState.status === "late-found")) {
		const autoPaths = linesFromText(snapshot.sceneDebugfsPathsText || "");
		items.push({ level: "ok", title: t("Scene debugfs 已自动识别"), body: autoPaths.join("\n") || t("运行时路径已加入内核目标。") });
	} else if (autoSceneEnabled && sceneState.status === "no-package") {
		items.push({ level: "ok", title: t("设备未安装 Scene"), body: t("已跳过自动识别，不等待，也不会匹配其他工具创建的 /dev debugfs。") });
	} else if (autoSceneEnabled && sceneState.status === "late-watching") {
		items.push({ level: "warn", title: t("正在后台等待 Scene 挂载"), body: t("其他有效路径已立即加载；后台发现 Scene debugfs 后会执行一次受控热重载。") });
	} else if (autoSceneEnabled && (sceneState.status === "late-found-pending" || sceneState.status === "late-reload-retry")) {
		items.push({ level: "warn", title: t("已发现晚启动的 Scene debugfs"), body: t("正在尝试将动态路径补充进内核目标。") });
	} else if (autoSceneEnabled && sceneState.status === "late-reload-failed") {
		items.push({ level: "bad", title: t("Scene 自动补充热重载失败"), body: t("挂载点已经识别，但未确认进入内核目标；请手动点击“保存并热重载”。") });
	} else if (autoSceneEnabled && sceneState.status === "watch-timeout") {
		items.push({ level: "warn", title: t("Scene 后台启动监视超时"), body: t("Scene 启动后可手动点击“保存并热重载”。") });
	} else if (autoSceneEnabled && sceneState.status === "not-found") {
		items.push({ level: "warn", title: t("本次未识别到 Scene debugfs"), body: t("其他有效隐藏路径仍会正常加载；可在 Scene 运行后再次热重载。") });
	} else if (autoSceneEnabled && sceneState.status === "error") {
		items.push({ level: "warn", title: t("Scene debugfs 自动识别失败"), body: t("无法读取 mountinfo 或 stat SELinux 上下文，查看脚本日志。") });
	}

	if (loadFailCount >= 3) {
		items.push({ level: "bad", title: t("连续加载失败保护已触发"), body: loadFailReason || t("保存并热重载会重置保护并重新尝试加载。") });
	} else if (loadFailCount > 0) {
		items.push({
			level: "warn",
			title: t("最近发生过加载失败"),
			body: t("{0}/3：{1}", [loadFailCount, loadFailReason || t("查看内核日志。")]),
		});
	}

	for (const message of lastValidation.errors) {
		items.push({ level: "bad", title: t("配置错误"), body: message });
	}
	for (const message of lastValidation.warnings) {
		items.push({ level: "warn", title: t("配置警告"), body: message });
	}
	for (const message of lastValidation.ok) {
		items.push({ level: "ok", title: t("配置校验"), body: message });
	}

	if ((snapshot.moduleFlags || "").includes("disable")) {
		items.push({ level: "bad", title: t("模块被禁用"), body: t("删除 disable 文件或在 KernelSU 管理器中启用模块。") });
	}

	if ((snapshot.legacyConfigInfo || "").trim()) {
		items.push({ level: "warn", title: t("发现旧配置目录"), body: t(`{0} 存在，PathMask 会尝试迁移但不会自动删除。`, [LEGACY_CONFIGDIR]) });
	}

	renderHealth(items);
	renderHomeOverview(snapshot, items);
}

function setHomePill(selector, text, tone) {
	const node = $(selector);
	if (!node) return;
	node.textContent = text;
	node.dataset.tone = tone;
}

function renderHomeOverview(snapshot = lastSnapshot, healthItems = []) {
	if (!snapshot || !$("#homeGuardsPanel")) return;

	const pgKoPresent = (snapshot.procguardKoInfo || "").trim() === "present";
	const pgLoaded = !!(snapshot.procguardModuleText || "").trim();
	const pgEnabled = parseBoolish(snapshot.procguardConfText, false);
	if (!pgKoPresent && pgEnabled) {
		setText("#homeProcguardDetail", t("模块包内缺失 procguard.ko"));
		setHomePill("#homeProcguardPill", t("异常"), "bad");
	} else if (pgLoaded) {
		setText("#homeProcguardDetail", t("gid 3009 屏蔽运行中 · 已拦截 {0} 次", [(snapshot.procguardHits || "").trim() || "0"]));
		setHomePill("#homeProcguardPill", t("生效中"), "ok");
	} else if (pgEnabled) {
		setText("#homeProcguardDetail", t("已配置启用，等待下一次热重载或开关切换"));
		setHomePill("#homeProcguardPill", t("待生效"), "warn");
	} else {
		setText("#homeProcguardDetail", t("未启用 · 隔离进程仍可遍历 /proc"));
		setHomePill("#homeProcguardPill", t("未启用"), "off");
	}

	const cgKoPresent = (snapshot.clockguardKoInfo || "").trim() === "present";
	const cgLoaded = !!(snapshot.clockguardModuleText || "").trim();
	const cgEnabled = parseBoolish(snapshot.clockguardConfText, false);
	const cgAction = normalizeClockguardActionMode(snapshot.clockguardRunningActionMode || snapshot.clockguardActionModeText);
	const cgMode = normalizeClockguardDenyMode(snapshot.clockguardRunningDenyMode || snapshot.clockguardDenyModeText);
	if (!cgKoPresent && cgEnabled) {
		setText("#homeClockguardDetail", t("模块包内缺失 clockguard.ko"));
		setHomePill("#homeClockguardPill", t("异常"), "bad");
	} else if (cgLoaded) {
		if (cgAction === "freeze") {
			setText("#homeClockguardDetail", t("精准冻结 · 已冻结 {0} 次 · 槽位 {1}", [
				(snapshot.clockguardFrozenHits || "").trim() || "0",
				(snapshot.clockguardFrozenSlots || "").trim() || "0",
			]));
			setHomePill("#homeClockguardPill", t("精准冻结"), "ok");
		} else {
			setText("#homeClockguardDetail", t("全局拦截 · 已拦截 {0} 次 · {1}", [
				(snapshot.clockguardHits || "").trim() || "0",
				cgMode.toUpperCase(),
			]));
			setHomePill("#homeClockguardPill", t("全局拦截"), "ok");
		}
	} else if (cgEnabled) {
		setText("#homeClockguardDetail", t("已配置启用，等待下一次热重载或开关切换"));
		setHomePill("#homeClockguardPill", t("待生效"), "warn");
	} else {
		setText("#homeClockguardDetail", t("未启用 · 应用仍可读取跨进程 CPU 时钟"));
		setHomePill("#homeClockguardPill", t("未启用"), "off");
	}

	const wpRaw = (snapshot.writePolicyText || "").trim();
	const wp = ["passthrough", "eacces", "enoent"].includes(wpRaw) ? wpRaw : "passthrough";
	if (wp === "eacces") {
		setText("#homeWritePolicyDetail", t("返回 EACCES / ENOENT，阻断存在性探测"));
		setHomePill("#homeWritePolicyPill", t("伪装不存在"), "ok");
	} else if (wp === "enoent") {
		setText("#homeWritePolicyDetail", t("兼容模式 · 写操作一律返回 ENOENT"));
		setHomePill("#homeWritePolicyPill", t("旧版行为"), "warn");
	} else {
		setText("#homeWritePolicyDetail", t("不拦截写操作，由底层文件系统决定"));
		setHomePill("#homeWritePolicyPill", t("跟随原厂"), "off");
	}

	const sysHooksOn = parseBoolish(snapshot.enableSyscallHooksText, true);
	const enabledHooks = sysHooksOn ? [...parseSyscallHooksText(snapshot.syscallHooksText)] : [];
	if (!sysHooksOn) {
		setText("#homeSyscallDetail", t("已关闭 · 仅使用 VFS 层挂钩"));
		setHomePill("#homeSyscallPill", t("已关闭"), "off");
	} else if (enabledHooks.includes("faccessat")) {
		setText("#homeSyscallDetail", t("已启用 {0} 个系统调用（含 faccessat 风险项）", [enabledHooks.length]));
		setHomePill("#homeSyscallPill", t("注意"), "warn");
	} else {
		setText("#homeSyscallDetail", t("已启用 {0} 个安全系统调用兜底", [enabledHooks.length]));
		setHomePill("#homeSyscallPill", t("生效中"), "ok");
	}

	const badCount = healthItems.filter((item) => item.level === "bad").length;
	const warnCount = healthItems.filter((item) => item.level === "warn").length;
	const firstIssue = healthItems.find((item) => item.level !== "ok");
	if (badCount > 0) {
		setHomePill("#homeHealthBadge", t("{0} 项异常", [badCount]), "bad");
	} else if (warnCount > 0) {
		setHomePill("#homeHealthBadge", t("{0} 项注意", [warnCount]), "warn");
	} else {
		setHomePill("#homeHealthBadge", t("全部正常"), "ok");
	}
	setText(
		"#homeHealthSummary",
		firstIssue
			? t("{0}：{1}", [firstIssue.title, firstIssue.body])
			: t("当前配置与内核运行状态一致，点击右侧按钮可按需生成完整诊断。"),
	);

	const managed = savedRuleMode(snapshot);
	const scope = runningRuleScope(snapshot) || configuredRuleScope(snapshot);
	let direntsText;
	if (managed === "deny") {
		let dirApps = 0;
		if (snapshot.appProfilesParsed) {
			for (const rule of snapshot.appProfilesParsed.values()) {
				if (rule.enabled && rule.paths.length && rule.filterDirectory) dirApps += 1;
			}
		}
		direntsText = dirApps > 0 ? t("已开启 {0} 个应用", [dirApps]) : t("已关闭");
	} else {
		const hideFlag = parseHideDirents(scope === "allow" ? snapshot.allowHideText : snapshot.globalHideText);
		direntsText = hideFlag ? t("已开启") : t("已关闭");
	}
	setText("#homeDirentsValue", direntsText);

	const autoSceneEnabled = parseBoolish(snapshot.autoSceneDebugfsText, DEFAULT_AUTO_SCENE_DEBUGFS);
	const sceneState = snapshot.sceneDebugfsState || {};
	let sceneText;
	if (managed === "deny") {
		sceneText = t("黑名单未启用");
	} else if (!autoSceneEnabled) {
		sceneText = t("已关闭");
	} else if (sceneState.status === "found" || sceneState.status === "late-found") {
		const count = linesFromText(snapshot.sceneDebugfsPathsText || "").length;
		sceneText = t("{0} 个挂载点", [count]);
	} else if (sceneState.status === "no-package") {
		sceneText = t("未安装");
	} else if (sceneState.status === "late-watching" || sceneState.status === "waiting") {
		sceneText = t("监视中");
	} else {
		sceneText = t("已开启");
	}
	setText("#homeSceneValue", sceneText);

	const loadFailCount = Number.parseInt(firstLine(snapshot.loadFailCountText), 10) || 0;
	setText("#homeFailGuardValue", t("触发 {0}/3 次", [loadFailCount]));
	setText("#homeHealthCountValue", t("{0} 项", [healthItems.length]));
}

function paginate(text) {
	const lines = (text || "").split(/\r?\n/);
	const pages = [];
	for (let i = 0; i < lines.length; i += LOG_PAGE_LINES) {
		pages.push(lines.slice(i, i + LOG_PAGE_LINES).join("\n"));
	}
	return pages.length ? pages : [""];
}

function renderLogPage() {
	const pages = logPages[activeLog] || [""];
	activeLogPage = Math.max(0, Math.min(activeLogPage, pages.length - 1));
	$("#logOutput").value = pages[activeLogPage] || "";
	$("#logPageInfo").textContent = `${activeLogPage + 1} / ${pages.length}`;
	$("#prevLogBtn").disabled = activeLogPage <= 0;
	$("#nextLogBtn").disabled = activeLogPage >= pages.length - 1;
}

function setLogContent(key, text) {
	logPages[key] = paginate(text);
	if (key === activeLog) activeLogPage = 0;
	renderLogPage();
}

/*
 * Diagnostic redesign (v2.3.3+):
 *
 * The previous buildReport just dumped four blobs of stdout. When a
 * user reported "module not loaded" we got a wall of text where the
 * actual signal -- did service.sh run, what bootState did it reach,
 * is the kernel even allowed to load LKMs, did dmesg return EPERM --
 * was scattered across sections or simply absent. The new pipeline
 * is three-layered:
 *
 *   1. gatherDiagnosticFacts(snapshot)
 *      Runs probe-only shell, parses outputs into a structured `facts`
 *      object that carries typed flags: `moduleLoaded` (bool),
 *      `bootStateName` (string|null), `dmesgAvailable` (bool with
 *      reason if not), `oemKernelTag` (string|null), etc.
 *
 *   2. computeVerdict(facts)
 *      Pure JS rule engine that turns facts into a verdict string +
 *      a list of next-step suggestions. No shell, no DOM. Each rule
 *      is a single if/return so adding a new failure mode is one
 *      bullet point in this function.
 *
 *   3. buildReport(snapshot)
 *      Renders the report top-down: verdict -> key facts -> kernel
 *      env -> config -> next steps -> raw dump. Raw stays for the
 *      developer audience but is now last, not first.
 *
 * The verdict is also rendered into #verdictBox at the top of the
 * Diagnosis tab so the user sees it without copying the report.
 */

const FACT_OK = "ok";
const FACT_BAD = "bad";
const FACT_WARN = "warn";
const FACT_INFO = "info";

const STATUS_GLYPH = {
	[FACT_OK]: "✓",
	[FACT_WARN]: "⚠",
	[FACT_BAD]: "✗",
	[FACT_INFO]: "·",
};

// Detects OEM-modded GKI build tags. When any of these appear in
// `uname -r`, modversions CRC mismatches become substantially more
// likely because the OEM kernel ships a private vmlinux against
// which our DDK-built .ko was not linked. This is purely an
// informational signal -- a clean upstream build also runs fine.
const OEM_KERNEL_HINTS = [
	{ pattern: /abogki/i,        vendor: "OEM GKI (OGKI)" },
	{ pattern: /-perf\b/i,       vendor: "OEM perf build" },
	{ pattern: /oneplus/i,       vendor: "OnePlus" },
	{ pattern: /oxygen/i,        vendor: "OxygenOS" },
	{ pattern: /coloros/i,       vendor: "ColorOS" },
	{ pattern: /miui/i,          vendor: "MIUI" },
	{ pattern: /xiaomi/i,        vendor: "Xiaomi" },
	{ pattern: /-realme/i,       vendor: "Realme" },
	{ pattern: /-vivo/i,         vendor: "vivo" },
	{ pattern: /samsung|exynos/i, vendor: "Samsung / Exynos" },
];

function detectOemKernel(unameR) {
	const text = (unameR || "").toString();
	for (const { pattern, vendor } of OEM_KERNEL_HINTS) {
		const m = text.match(pattern);
		if (m) return { tag: m[0], vendor };
	}
	return null;
}

// Derive the GKI KMI label ("androidXX-Y.Z") from `uname -r`. Used to
// flag a mismatch between the zip the user installed and the kernel
// they're running on.
function detectKmiFromUname(unameR) {
	const m = (unameR || "").match(/(\d+)\.(\d+)\.\d+-(android\d+)/);
	if (!m) return null;
	return `${m[3]}-${m[1]}.${m[2]}`;
}

/*
 * Decode `/proc/sys/kernel/tainted` bitmask into the human-readable
 * flag names (matches kernel/panic.c::TAINT_FLAGS). 4608 = 0x1200 =
 * TAINT_OOT_MODULE (12) + TAINT_LIVEPATCH (9), seen on most OnePlus
 * builds because their stock kernel ships unsigned third-party
 * drivers; PathMask itself also flips OOT_MODULE on insmod, so a
 * non-zero value is not by itself a problem -- we just want to
 * decode it so the user/dev can recognise what's there. Bit names
 * track Linux 6.x; older kernels ignore unknown bits.
 */
const TAINT_FLAGS = [
	{ bit: 0,  name: "P (proprietary)" },
	{ bit: 1,  name: "F (forced)" },
	{ bit: 2,  name: "S (SMP unsafe)" },
	{ bit: 3,  name: "R (forced rmmod)" },
	{ bit: 4,  name: "M (machine check)" },
	{ bit: 5,  name: "B (bad page)" },
	{ bit: 6,  name: "U (userspace)" },
	{ bit: 7,  name: "D (oops)" },
	{ bit: 8,  name: "A (acpi-override)" },
	{ bit: 9,  name: "W (warning)" },
	{ bit: 10, name: "C (staging)" },
	{ bit: 11, name: "I (firmware-workaround)" },
	{ bit: 12, name: "O (out-of-tree, e.g. PathMask itself)" },
	{ bit: 13, name: "E (unsigned)" },
	{ bit: 14, name: "L (soft-lockup)" },
	{ bit: 15, name: "K (livepatch)" },
	{ bit: 16, name: "X (auxiliary)" },
	{ bit: 17, name: "T (struct random)" },
	{ bit: 18, name: "N (test)" },
];

function decodeTaint(value) {
	const v = Number.parseInt(String(value || "").trim(), 10);
	if (!Number.isFinite(v) || v <= 0) return { value: 0, names: [] };
	const names = TAINT_FLAGS.filter(({ bit }) => v & (1 << bit)).map(({ name }) => name);
	return { value: v, names };
}

/*
 * Render-time formatters for the diagnostic facts.
 *
 * Facts stay language-neutral -- a bitmask, a `kind` discriminator, an
 * epoch -- and the wording is produced here. That is what lets the
 * verdict box, the report and the kernel log tab be re-rendered in the
 * other language without re-running a single probe. Translating at
 * gather time instead would freeze those strings in whatever language
 * the diagnostic happened to run in.
 */
function taintPretty(info) {
	if (!info) return "";
	if (info.value <= 0) return t("0 (干净)");
	return info.names.length
		? `${info.value} = ${info.names.join(" + ")}`
		: t("{0} (未识别)", [info.value]);
}

function dmesgReason(state) {
	if (!state || state.available) return "";
	switch (state.kind) {
		case "denied":
			return t("权限被拒（SELinux / capabilities / dmesg_restrict）");
		case "restricted":
			return t("dmesg_restrict=1（系统锁定，root WebUI shell 也无权读，部分 OnePlus / OEM ROM 默认如此）");
		case "failed":
			return t("dmesg 命令失败（{0}）", [state.detail || t("未知")]);
		case "empty":
			return t("dmesg 无 pathmask 相关行");
		default:
			return "";
	}
}

function kernelLogText(facts) {
	if (!facts) return "";
	return facts.dmesgState.available
		? (facts.dmesgRaw || t("(dmesg 中没有 pathmask 相关行)"))
		: t("(dmesg 不可读：{0})", [dmesgReason(facts.dmesgState)]);
}

// `detail` is the raw stderr / errno text from the logcat probe; empty
// means logcat worked and simply had nothing to say.
function scriptLogReasonText(detail) {
	return detail ? t("logcat 不可读（{0}）", [detail]) : "";
}

function scriptLogFallbackText(detail) {
	return t("({0})", [scriptLogReasonText(detail) || t("无 pathmask 相关 logcat")]);
}

/*
 * Pull the most actionable single lines out of the `dmesg | grep
 * pathmask|...` blob so the verdict layer can branch on typed
 * signals instead of regex-spelunking. Most loaders print:
 *
 *   pathmask: target[N] /path ino=... dev=...
 *   pathmask: hooked __arm64_sys_xxx
 *   pathmask: skip __arm64_sys_xxx (disabled)
 *   pathmask: <hook> hook fired (first time)
 *   pathmask: loaded -- N target(s) hidden, scope=...
 *
 * Negative signals (CRC mismatch, unresolved symbols, EXECfail) are
 * what we most want to elevate -- if any of these is present the
 * report should turn the OEM-suffix banner from info to actionable.
 */
function summarizeDmesg(text) {
	const lines = (text || "").split(/\r?\n/);
	const sum = {
		hookedSymbols: [],     // ["__arm64_sys_newfstatat", ...]
		skippedSymbols: [],    // ["__arm64_sys_faccessat"]
		hookFiredFirstTime: [],// ["inode_permission", "vfs_getattr"]
		loadedLine: "",        // "pathmask: loaded -- 3 target(s) hidden..."
		targetLines: [],       // ["target[0] /dev/cpuset/scene-daemon ino=346 dev=0:80"]
		notFoundLines: [],     // ["pathmask: /dev/foo not found (err=-2), skip"]
		kallsymsLines: [],     // KallRecon / kretprobe symbol resolution lines
		kallsymsFailed: false,
		initErrorLines: [],    // pathmask module_init errors
		errorLines: [],        // disagrees, unknown symbol, etc
	};
	// dmesg keeps every load cycle since boot (each hot reload appends
	// its own hooked/fired/target lines), so the same line repeats per
	// cycle. Dedupe while preserving first-seen order for display.
	const pushUnique = (arr, value) => {
		if (!arr.includes(value)) arr.push(value);
	};
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		// strip the kernel timestamp prefix `[   12.345678]` for prettier display
		const clean = line.replace(/^\s*\[\s*\d+\.\d+\]\s*/, "");
		let m;
		if ((m = clean.match(/^pathmask:\s+hooked\s+(\S+)/))) {
			pushUnique(sum.hookedSymbols, m[1]);
		} else if ((m = clean.match(/^pathmask:\s+skip\s+(\S+)\s+\(disabled\)/))) {
			pushUnique(sum.skippedSymbols, m[1]);
		} else if ((m = clean.match(/^pathmask:\s+(\w+(?:\s+\w+)?)\s+hook fired \(first time\)/))) {
			pushUnique(sum.hookFiredFirstTime, m[1]);
		} else if (clean.startsWith("pathmask: loaded -- ")) {
			sum.loadedLine = clean.replace(/^pathmask:\s+/, "");
		} else if ((m = clean.match(/^pathmask:\s+target\[\d+\]\s+(.+)/))) {
			pushUnique(sum.targetLines, m[1]);
		} else if (/^pathmask:\s+(?:cannot resolve legacy target|app uid=\d+ cannot resolve)\s+/.test(clean) ||
		           (/pathmask:.*not found|skip/.test(clean) && clean.includes("err="))) {
			pushUnique(sum.notFoundLines, clean.replace(/^pathmask:\s+/, ""));
		} else if (/^(?:pathmask|clockguard):\s+.*(?:kallsyms recovery failed|offsets not found|falling back to kretprobe|resolved VFS path helpers|kallsyms ready|symres=|failed sprint_symbol check|could not resolve VFS path helpers)|^\[kallrecon\]/i.test(clean)) {
			pushUnique(sum.kallsymsLines, clean);
			if (/kallsyms recovery failed|could not resolve VFS path helpers/i.test(clean)) {
				sum.kallsymsFailed = true;
			}
		} else if (/^pathmask:\s+.*(?:register_kretprobe\([^)]+\) failed|no valid targets|invalid symres=)/i.test(clean)) {
			pushUnique(sum.initErrorLines, clean);
		} else if (/disagrees about version of symbol|Unknown symbol|invalid module format|exec format error|module_layout/i.test(clean)) {
			const prefixMatch = /^([A-Za-z0-9_.-]+):/.exec(clean);
			const prefix = prefixMatch ? prefixMatch[1].toLowerCase() : "";
			const isOtherSubsystem = /\/system_dlkm\/|\/vendor\/lib\/modules\/|f2fs|ext4/i.test(clean);
			const mentionsOurMod = /pathmask|procguard|clockguard|nohello/i.test(clean);
			const knownLoaderPrefix = !prefix || ["pathmask", "procguard", "clockguard", "nohello", "module", "insmod", "modprobe", "kernel"].includes(prefix);
			if (!isOtherSubsystem && (mentionsOurMod || knownLoaderPrefix)) {
				sum.errorLines.push(clean);
			}
		}
	}
	return sum;
}

/*
 * Parse the `--- sysfs parameters ---` block from statusLog into a
 * { name: value } map. Used by the verdict to spot stale config
 * (user changed conf but never reloaded; sysfs reflects the last
 * insmod, not the conf on disk).
 */
function parseSysfsParams(statusLog) {
	const params = {};
	const lines = (statusLog || "").split(/\r?\n/);
	let in_section = false;
	for (const line of lines) {
		if (line.startsWith("---")) {
			in_section = line.includes("sysfs parameters");
			continue;
		}
		if (!in_section) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const k = line.slice(0, eq).trim();
		const v = line.slice(eq + 1).trim();
		if (k) params[k] = v;
	}
	return params;
}

function secondsAgo(epoch, now) {
	if (!epoch || !Number.isFinite(epoch) || epoch <= 0) return null;
	const ref = Number.isFinite(now) && now > 0 ? now : Math.floor(Date.now() / 1000);
	const diff = ref - epoch;
	if (diff < 0) return null;
	if (diff < 60) return t(`{0} 秒前`, [diff]);
	if (diff < 3600) return t(`{0} 分钟前`, [Math.floor(diff / 60)]);
	if (diff < 86400) return t(`{0} 小时前`, [Math.floor(diff / 3600)]);
	return t(`{0} 天前`, [Math.floor(diff / 86400)]);
}

// Compare two normalised comma-separated strings irrespective of order
// and whitespace. "a,b,c" == "c, a, b". Used for stale-config detection.
function csvEquivalent(a, b) {
	const norm = (s) => (s || "").split(/[,\s]+/).map((x) => x.trim()).filter(Boolean).sort().join(",");
	return norm(a) === norm(b);
}

/*
 * Run all probes as separate small shell calls. Earlier versions
 * tried to do this in one combined shell with a magic separator
 * (`###PMSEP###`), but on at least one OnePlus / OxygenOS WebUI
 * exec bridge the whole probe came back with empty stdout while
 * other neighbouring `safeExec` calls succeeded -- the symptom was
 * a verdict that swore the module wasn't loaded while the raw
 * /proc/modules dump in the same report clearly showed it was.
 * Splitting the probes makes each round-trip independent: a
 * malformed sub-probe drops one fact, not all of them, and we get
 * per-probe stderr / errno for the few signals (dmesg, getenforce
 * on builds without it) where the failure mode itself is the fact
 * we want to surface to the user.
 *
 * Each probeExec call is sub-ms on a local KSU bridge, so the
 * extra round trips are not noticeable.
 */
async function gatherDiagnosticFacts(snapshot) {
	// One-shot small probes. Each `?? ""` keeps "ERROR: …" out of
	// the typed facts (probeExec already returns a structured
	// object so we don't need that suffix); we use { ok, stdout,
	// stderr } directly.
	const trim = (s) => (s || "").trim();
	const ok = (r) => trim(r && r.ok ? r.stdout : "");

	// Resolve every package in deny_packages.conf to its current UID
	// using the same three strategies service.sh uses on boot
	// (packages.list -> pm list packages -U -> stat data dir). One
	// combined shell so this is a single round-trip; per-package
	// failure becomes an empty UID column. We emit one line per
	// package, format `<pkg>\t<uid>` (empty uid => unresolved). No
	// magic separator between sections needed because the format is
	// already line-oriented and self-describing.
	const denyPackages = linesFromText(snapshot.pkgText || "");
	const denyPackagesShellArg = denyPackages
		.map((p) => p.replace(/[^a-zA-Z0-9._\-]/g, ""))   // sanitise
		.filter(Boolean)
		.map((p) => `'${p}'`)                              // single-quote each
		.join(" ");
	const denyResolveScript = denyPackagesShellArg ? `
resolve_pkg() {
  PKG="$1"
  # 1) /data/system/packages.list (the canonical PM cache)
  if [ -f /data/system/packages.list ]; then
    PUID=$(awk -v p="$PKG" '$1 == p { print $2; exit }' /data/system/packages.list 2>/dev/null)
    if [ -n "$PUID" ] && [ "$PUID" -eq "$PUID" ] 2>/dev/null; then
      printf '%s\\t%s\\n' "$PKG" "$PUID"; return
    fi
  fi
  # 2) pm list packages -U <pkg>
  LINE=$(pm list packages --user 0 -U "$PKG" 2>/dev/null | head -n1)
  case "$LINE" in
    package:"$PKG"' uid:'*)
      PUID="\${LINE##* uid:}"; PUID="\${PUID%% *}"
      if [ -n "$PUID" ] && [ "$PUID" -eq "$PUID" ] 2>/dev/null; then
        printf '%s\\t%s\\n' "$PKG" "$PUID"; return
      fi
      ;;
  esac
  # 3) stat the data dir
  for D in "/data/user/0/$PKG" "/data/data/$PKG"; do
    [ -d "$D" ] || continue
    PUID=$(stat -c '%u' "$D" 2>/dev/null)
    if [ -n "$PUID" ] && [ "$PUID" -eq "$PUID" ] 2>/dev/null; then
      printf '%s\\t%s\\n' "$PKG" "$PUID"; return
    fi
  done
  printf '%s\\t\\n' "$PKG"   # unresolved
}
for PKG in ${denyPackagesShellArg}; do
  resolve_pkg "$PKG"
done
true
` : "true";

	// Package manager health, queried exactly like pm_inventory_for_user
	// (stdin from /dev/null, stdout through a pipe) for user 0 and every user
	// with an app rule. stderr is merged so a failure shows its reason.
	const pmUsers = new Set([0]);
	for (const key of snapshot.appProfilesParsed?.keys?.() || []) {
		const m = /^(0|[1-9][0-9]*):/.exec(key);
		if (m && Number(m[1]) <= 21474) pmUsers.add(Number(m[1]));
	}
	const pmQueryScript = `for u in ${[...pmUsers].join(" ")}; do
  out=$(cmd package list packages --user "$u" -U 2>&1 < /dev/null); rc=$?
  printf '@@pm cmd %s %s\n' "$u" "$rc"; printf '%s\n' "$out"
  if [ "$rc" -ne 0 ] || ! printf '%s\n' "$out" | grep -q '^package:'; then
    out=$(pm list packages --user "$u" -U 2>&1 < /dev/null); rc=$?
    printf '@@pm pm %s %s\n' "$u" "$rc"; printf '%s\n' "$out"
  fi
done
true`;

	const [
		unameRes,
		taintRes,
		dmesgRestrictRes,
		pagesizeRes,
		selinuxRes,
		kosumRes,
		kosizeRes,
		modulesRes,
		dmesgRes,
		denyResolveRes,
		pmQueryRes,
	] = await Promise.all([
		probeExec(`uname -r 2>&1`),
		probeExec(`cat /proc/sys/kernel/tainted 2>&1`),
		probeExec(`cat /proc/sys/kernel/dmesg_restrict 2>&1`),
		probeExec(`getconf PAGE_SIZE 2>&1`),
		probeExec(`getenforce 2>&1`),
		probeExec(`[ -f ${shellQuote(files.ko)} ] && sha1sum ${shellQuote(files.ko)} 2>&1 | awk '{print $1}' || echo missing`),
		probeExec(`[ -f ${shellQuote(files.ko)} ] && stat -c '%s' ${shellQuote(files.ko)} 2>&1 || echo missing`),
		probeExec(`cat /proc/modules 2>&1`),
		probeExec(`dmesg 2>&1 | grep -Ei 'pathmask|procguard|clockguard|nohello|kallrecon|module_layout|disagrees|unknown symbol|invalid module|exec format' | tail -n 80`),
		probeExec(denyResolveScript),
		probeExec(pmQueryScript),
	]);

	const pmQueries = [];
	for (const raw of (pmQueryRes?.stdout || "").split(/\r?\n/)) {
		const head = /^@@pm (cmd|pm) (\d+) (\d+)$/.exec(raw.trim());
		if (head) {
			pmQueries.push({ tool: head[1], user: Number(head[2]), rc: Number(head[3]), text: "" });
		} else if (pmQueries.length) {
			pmQueries[pmQueries.length - 1].text += raw + "\n";
		}
	}
	const pmOwners = new Map();
	const codec = window.PathMaskProfileDrafts;
	for (const query of pmQueries) {
		const lines = query.text.split("\n").map(l => l.trim()).filter(Boolean);
		query.packageLines = lines.filter(l => l.startsWith("package:")).length;
		query.errorText = lines.filter(l => !l.startsWith("package:")).slice(0, 2).join(" | ");
		query.ok = query.rc === 0 && query.packageLines > 0;
		if (query.ok && codec && !pmOwners.has(query.user)) pmOwners.set(query.user, codec.parseUidOwners(query.text));
		delete query.text;
	}
	const sharedUidProfiles = codec && snapshot.appProfilesParsed
		? codec.sharedUidConflicts(snapshot.appProfilesParsed, pmOwners) : [];

	const allModules = ok(modulesRes);
	const ourModule = allModules.split(/\r?\n/).find((l) => l.startsWith("pathmask "));
	const moduleLoaded = !!ourModule;
	const otherLkms = allModules
		.split(/\r?\n/)
		.map((l) => l.split(" ")[0])
		.filter((n) => n && n !== "pathmask" && n !== "procguard" && n !== "clockguard" && n !== "nohello");

	const dmesgRaw = ok(dmesgRes);
	const dmesgRestrict = ok(dmesgRestrictRes);
	// dmesg_restrict=1 + empty dmesgRaw == almost certainly EPERM,
	// not "kernel never logged anything about us". Distinguish so
	// the report stops lying about it. Order: explicit error
	// (EPERM in stderr) > dmesg_restrict gate > really empty.
	//
	// Stored as a `kind` discriminator rather than a finished string:
	// the reason is rendered through dmesgReason() so it follows the
	// current UI language. Translating here would freeze it in whatever
	// language the diagnostic happened to run in, and a later switch to
	// English would leave a Chinese line in the middle of the report.
	let dmesgState;
	const dmesgErr = (dmesgRes && (dmesgRes.stderr || "")) || "";
	if (dmesgRaw && !/Operation not permitted|Permission denied/i.test(dmesgRaw)) {
		dmesgState = { available: true, kind: "" };
	} else if (/Operation not permitted|Permission denied/i.test(dmesgErr) ||
	           /Operation not permitted|Permission denied/i.test(dmesgRaw)) {
		dmesgState = { available: false, kind: "denied" };
	} else if (dmesgRestrict === "1") {
		dmesgState = { available: false, kind: "restricted" };
	} else if (!dmesgRes || !dmesgRes.ok) {
		dmesgState = {
			available: false,
			kind: "failed",
			detail: (dmesgRes && (dmesgRes.stderr || dmesgRes.error)) || "",
		};
	} else {
		dmesgState = { available: false, kind: "empty" };
	}

	const koSha = ok(kosumRes);
	const koSize = ok(kosizeRes);
	const unameR = ok(unameRes);
	const oem = detectOemKernel(unameR);
	const kmi = detectKmiFromUname(unameR);
	const taintInfo = decodeTaint(ok(taintRes));
	const dmesgSummary = summarizeDmesg(dmesgRaw);
	const sysfsParams = parseSysfsParams(snapshot.statusLog || "");

	let bootStateName = null;
	let bootStateDetail = null;
	let bootStateUpdated = 0;
	if (snapshot.bootState && snapshot.bootState.state) {
		bootStateName = snapshot.bootState.state;
		bootStateDetail = snapshot.bootState.detail || null;
		bootStateUpdated = Number.parseInt(snapshot.bootState.updated || "0", 10) || 0;
	}
	const nowEpoch = snapshot.nowEpoch || Math.floor(Date.now() / 1000);

	const failCount = Number.parseInt(firstLine(snapshot.loadFailCountText), 10) || 0;
	const failReason = firstLine(snapshot.loadFailReasonText);
	const koMissing = (snapshot.koInfo || "").includes("missing") ||
		(snapshot.koInfo || "").includes("No such file");
	const ksuDisabled = (snapshot.moduleFlags || "").includes("disable");

	// Compare what the user has in conf right now vs what the kernel
	// is actually running with (pulled from sysfs at insmod time).
	// Mismatch == "user changed conf but never reloaded". This is one
	// of the two top false-positive causes of "the module isn't doing
	// anything" support pings.
	const confSyscallHooks = (snapshot.syscallHooksText || "")
		.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#")).join(",");
	const confEnableSyscallHooks = firstLine(snapshot.enableSyscallHooksText);
	const managed = savedRuleMode(snapshot);
	const confScopeMode = configuredRuleScope(snapshot);
	const confDirectUids = linesFromText(snapshot.uidText || "");
	const confAllowSystemUids = normalizeScope(confScopeMode) === "allow"
		? [...parseAllowSystemUidsText(snapshot.allowSystemUidText || "")]
		: [];
	const confScopeUids = [...new Set([...confAllowSystemUids, ...confDirectUids])];

	// Resolve configured packages before stale detection so sysfs deny_uids can
	// be compared against the full expected UID set, not just direct UID files.
	const denyPackagesEntries = [];
	const unresolvedDenyPackages = [];
	const resolvedDenyUids = new Set();
	if (denyResolveRes && denyResolveRes.ok) {
		for (const raw of (denyResolveRes.stdout || "").split(/\r?\n/)) {
			const line = raw.replace(/\r$/, "");
			if (!line) continue;
			const tab = line.indexOf("\t");
			if (tab < 0) continue;
			const pkg = line.slice(0, tab).trim();
			const uid = line.slice(tab + 1).trim();
			if (!pkg) continue;
			denyPackagesEntries.push({ pkg, uid: uid || null });
			if (uid) resolvedDenyUids.add(uid);
			else unresolvedDenyPackages.push(pkg);
		}
	}
	const confDenyUidsCsv = [...new Set([...confScopeUids, ...resolvedDenyUids])].join(",");
	const confTargets = managed === "deny" ? [] : linesFromText(snapshot.targetText || "");
	const sysResolvedCount = Number.parseInt(sysfsParams.resolved_count || "-1", 10);
	const sysScopeMode = sysfsParams.scope_mode || firstLine(snapshot.sysScopeText);
	const appReceipt = /^\d+ (\d+)$/.exec((sysfsParams.app_profiles || snapshot.sysAppProfiles || "").trim());
	const sysSyscallHooks = sysfsParams.syscall_hooks || "";
	const sysEnableSyscallHooks = sysfsParams.enable_syscall_hooks || "";
	const sysDenyUidsCsv = sysfsParams.deny_uids || "";
	const sysTargetPaths = sysfsParams.target_paths || "";

	const stale = {
		scope: !!moduleLoaded && sysScopeMode && confScopeMode &&
			sysScopeMode !== confScopeMode,
		// enable_syscall_hooks is bool: kernel exposes Y/N in sysfs,
		// conf stores 1/0 (or human variants). Normalise both.
		enableSyscallHooks: !!moduleLoaded && sysEnableSyscallHooks &&
			confEnableSyscallHooks &&
			(sysEnableSyscallHooks === "Y") !== /^(1|true|yes|on)$/i.test(confEnableSyscallHooks),
		// syscall_hooks string: skip when conf is empty (means "fall
		// back to enable_syscall_hooks") because sysfs will then echo
		// the kernel-internal default which differs from "".
		syscallHooks: !!moduleLoaded && confSyscallHooks &&
			!csvEquivalent(sysSyscallHooks, confSyscallHooks),
		denyUids: !!moduleLoaded && managed !== "deny" && confScopeMode !== "global" && confDenyUidsCsv &&
			!csvEquivalent(sysDenyUidsCsv, confDenyUidsCsv),
	};
	const anyStale = stale.scope || stale.enableSyscallHooks ||
		stale.syscallHooks || stale.denyUids;

	// Package resolution was parsed above for stale detection as well as the
	// unresolved/orphan checks below. Three failure modes are worth surfacing:
	// unresolved package names, stale sysfs UIDs, and package UID changes after
	// editing config without hot reload.
	// Orphan UIDs: sysfs has a UID that no current package resolves
	// to. Only meaningful when the module is loaded and we have at
	// least one resolved package (otherwise we'd false-positive when
	// PM is briefly unavailable).
	const sysDenyUidSet = new Set(
		(sysfsParams.deny_uids || "").split(",").map((s) => s.trim()).filter(Boolean),
	);
	const orphanSysDenyUids = (moduleLoaded && resolvedDenyUids.size > 0)
		? [...sysDenyUidSet].filter((u) => !resolvedDenyUids.has(u))
		: [];
	// But there's a third source of UIDs in sysfs: deny_uids.conf
	// (manually-listed UIDs separate from package names). Don't flag
	// those as orphans -- they're legitimate.
	const directDenyUids = new Set(confScopeUids);
	const trueOrphans = orphanSysDenyUids.filter((u) => !directDenyUids.has(u));

	return {
		moduleLoaded,
		moduleLine: ourModule || "",
		bootStateName,
		bootStateDetail,
		bootStateUpdated,
		nowEpoch,
		hasBootState: !!(snapshot.bootStateText && snapshot.bootStateText.trim()),
		failCount,
		failReason,
		koMissing,
		koSha: koSha === "missing" ? "" : koSha,
		koSize: koSize === "missing" ? 0 : Number.parseInt(koSize, 10) || 0,
		ksuDisabled,
		unameR,
		kmi,
		oem,
		pageSize: ok(pagesizeRes),
		selinux: ok(selinuxRes),
		taintInfo,
		otherLkms,
		dmesgRaw,
		dmesgState,
		dmesgSummary,
		sysfsParams,
		writePolicyText: snapshot.writePolicyText || "",
		sysResolvedCount,
		confTargetCount: confTargets.length,
		managed,
		intentionalEmpty: emptyBlacklist(snapshot),
		appPathCount: appReceipt ? Number(appReceipt[1]) : null,
		confSyscallHooks,
		confEnableSyscallHooks,
		stale,
		anyStale,
		denyPackagesEntries,
		unresolvedDenyPackages,
		resolvedDenyUids: [...resolvedDenyUids],
		orphanDenyUids: trueOrphans,
		directDenyUids: [...directDenyUids],
		allowSystemUids: confAllowSystemUids,
		pmQueryError: pmQueryRes?.ok ? null
			: { rc: pmQueryRes?.errno ?? 1, text: (pmQueryRes?.stderr || pmQueryRes?.error || "").trim() },
		pmQueries,
		sharedUidProfiles,
	};
}

/*
 * Pure rule engine: facts -> { level, headline, suggestions[] }.
 *
 * Rules go top-down, first match wins. Order matters: we start from
 * the most specific actionable cases (KSU disable flag, fail count
 * >= 3) and end at "module not loaded for unknown reason" so the
 * user is never told to look at "scope_mode is empty" when the
 * actual problem is "the .ko isn't on disk".
 */
function buildInsmodFailureCauseSuggestions(facts) {
	const dmesg = facts.dmesgSummary || {};
	const failReason = facts.failReason || "";
	const hasLoaderError = (dmesg.errorLines && dmesg.errorLines.length > 0) ||
		/Exec format error|Invalid module format|Unknown symbol|disagrees/i.test(failReason);
	const hasKallsymsFailure = !!dmesg.kallsymsFailed ||
		/No data available/i.test(failReason);
	const hasInitError = dmesg.initErrorLines && dmesg.initErrorLines.length > 0;

	if (hasLoaderError) {
		return [
			t("dmesg 或 insmod 输出显示 KMI / OEM 内核符号 CRC 不兼容（看下方 dmesg 与「内核环境」段）。"),
		];
	}
	if (hasKallsymsFailure) {
		return [
			t("失败发生在模块初始化时的 kallsyms 符号恢复（并非 KMI / CRC 不兼容）。"),
			t("请在 {0}/symres.conf 写入 probe 后保存或重启，或升级到支持 kretprobe 自动回退的版本。", [CONFIGDIR]),
		];
	}
	if (hasInitError) {
		return [
			t("模块在初始化阶段返回错误（并非 KMI / CRC 不兼容），请看下方 dmesg「模块初始化错误」段。"),
		];
	}
	return [
		t("重点看下方「dmesg pathmask 相关」段确认具体原因（可能是 KMI / CRC 不兼容、符号解析失败或模块参数错误）。"),
	];
}

function computeVerdict(facts) {
	if (["failed-app-profiles", "failed-rule-mode", "failed-upgrade-migration"].includes(facts.bootStateName)) {
		return { level: FACT_BAD, headline: t(`service.sh 报告 {0}`, [facts.bootStateName]),
			suggestions: [t(`详情：{0}`, [(facts.bootStateDetail && localizeAppProfileError(facts.bootStateDetail)) || t("无")])] };
	}
	if (facts.intentionalEmpty) return { level: FACT_INFO,
		headline: t("没有启用的应用路径，黑名单不会对任何应用生效。"), suggestions: [] };
	if (facts.moduleLoaded) {
		// Stack of post-loaded checks. Order matters: stale config
		// dominates over "everything looks fine" because the user
		// is likely about to ask "I changed conf X but it doesn't
		// take effect", which we want to answer up-front.
		if (facts.anyStale) {
			const which = [];
			if (facts.stale.scope)              which.push("scope_mode");
			if (facts.stale.enableSyscallHooks) which.push("enable_syscall_hooks");
			if (facts.stale.syscallHooks)       which.push("syscall_hooks");
			if (facts.stale.denyUids)           which.push("deny_uids");
			return {
				level: FACT_WARN,
				headline: t(`模块在跑，但 conf 已被修改且未热重载（{0}）`, [which.join(", ")]),
				suggestions: [
					t("sysfs 显示的运行参数和 *.conf 不一致；说明你改完 conf 没点「保存并热重载」也没重启。"),
					t("用「保存并热重载」让新配置生效，或者重启。"),
				],
			};
		}
		if (facts.managed === "deny" && facts.appPathCount === null) return { level: FACT_WARN,
			headline: t("逐应用规则尚未收到内核确认。"), suggestions: [] };
		if (facts.confTargetCount > 0 && facts.sysResolvedCount >= 0 &&
		    facts.sysResolvedCount < facts.confTargetCount) {
			// Glob lines that legitimately match nothing should not
			// trigger this warning, but we don't know glob-vs-literal
			// from this layer. Word it cautiously.
			return {
				level: FACT_WARN,
				headline: t(`模块在跑，但只解析到 {0}/{1} 条目标路径`, [facts.sysResolvedCount, facts.confTargetCount]),
				suggestions: [
					t("剩余路径在加载时不存在，被内核 skip 了。"),
					t("看「dmesg pathmask 相关」段里 'not found (err=...)' 行确认是哪一条。"),
					t("如果是带 ??? 的 glob 行匹配不到，是预期的（路径未生成）；如果是字面路径，多半拼错了或路径被系统改过。"),
				],
			};
		}
		// Unresolved scoped packages: deny/allow mode + at least one package
		// in conf failed to resolve to a UID. In deny mode that means a target
		// app is not hidden; in allow mode it means a trusted app is not exempt.
		const scopeMode = normalizeScope(facts.sysfsParams.scope_mode || "deny");
		const denyMode = scopeMode === "deny";
		const allowMode = scopeMode === "allow";
		const scopedListMode = denyMode || allowMode;
		if (scopedListMode && facts.unresolvedDenyPackages && facts.unresolvedDenyPackages.length > 0) {
			const total = (facts.denyPackagesEntries || []).length;
			const unresolved = facts.unresolvedDenyPackages;
			const listName = allowMode ? t("白名单") : t("黑名单");
			return {
				level: FACT_WARN,
				headline: t(`{0}/{1} 个{2}包名当前无法解析为 UID`, [unresolved.length, total, listName]),
				suggestions: [
					t(`未解析：{0}`, [unresolved.join(", ")]),
					t("包名拼错、应用未安装、或者它是隔离进程（隔离 UID 在 90000-98999 / 99000-99999 范围，PM 查不到）。"),
					t(`对照「应用{0}」面板里实际显示的包名；如果是隔离进程，手填直接 UID。`, [allowMode ? t("白名单") : t("黑名单")]),
					t("修好 conf 后点「保存并热重载」让新的 UID 解析生效。"),
				],
			};
		}
		// Hooks-mounted-but-never-fired warning. If the user
		// genuinely has zero listed UIDs hitting target paths this is
		// false-positive friendly, so we only fire it when the
		// scope is deny + boot_state was old enough that an
		// access-loop should have happened by now (>5 min).
		const ageOldEnough = facts.bootStateUpdated > 0 &&
			(facts.nowEpoch - facts.bootStateUpdated > 300);
		const denyUidCount = (facts.sysfsParams.deny_uids || "").split(",").filter(Boolean).length;
		if (denyMode && denyUidCount > 0 && ageOldEnough &&
		    facts.dmesgState.available &&
		    facts.dmesgSummary.hookFiredFirstTime.length === 0 &&
		    facts.dmesgSummary.loadedLine) {
			return {
				level: FACT_WARN,
				headline: t("hook 已挂上但从未被任何进程触发"),
				suggestions: [
					t(`已经过去 {0}，dmesg 里没有任何 'hook fired (first time)' 行。`,
					[secondsAgo(facts.bootStateUpdated, facts.nowEpoch) || t("很久")]),
					t("说明黑名单里的 UID 实际上从未访问过目标路径，或者它们用了 PathMask 还没覆盖的 syscall。"),
					t("如果你期望某个应用被拦截：在 logcat -s pathmask 里搜 hook fired，或者让应用重新启动后重测。"),
				],
			};
		}
		return {
			level: FACT_OK,
			headline: facts.dmesgSummary.hookFiredFirstTime.length > 0
				? t(`PathMask 正在运行（已实战触发：{0}）`, [facts.dmesgSummary.hookFiredFirstTime.join(" + ")])
				: t("PathMask 正在运行"),
			suggestions: [
				t("如果实际表现仍异常（被检测到、目标可见），用「校验配置」检查是否所有目标都被解析。"),
			],
		};
	}

	if (facts.ksuDisabled) {
		return {
			level: FACT_BAD,
			headline: t("模块被 KSU 禁用"),
			suggestions: [
				t(`在 KernelSU 管理器中启用 PathMask，或删除 {0}/disable / remove。`, [MODDIR]),
				t("启用后重启或点「保存并热重载」。"),
			],
		};
	}

	if (facts.koMissing) {
		return {
			level: FACT_BAD,
			headline: t("模块文件 pathmask.ko 缺失"),
			suggestions: [
				t("重新刷入对应 KMI 的 ksu zip。"),
				t(`确认 {0} 在重启后存在。`, [files.ko]),
			],
		};
	}

	if (facts.failCount >= 3) {
		return {
			level: FACT_BAD,
			headline: t(`连续 {0} 次 insmod 失败，已自动跳过加载`, [facts.failCount]),
			suggestions: [
				facts.failReason
					? t(`失败原因：{0}`, [facts.failReason])
					: t("修复底层原因（看下方建议）后再重试。"),
				...buildInsmodFailureCauseSuggestions(facts),
				t("在「快速操作」点「校验配置」找具体原因；修好后用「保存并热重载」即可重置失败保护。"),
			],
		};
	}

	if (facts.failCount >= 1) {
		return {
			level: FACT_WARN,
			headline: t(`最近发生过 {0}/3 次 insmod 失败`, [facts.failCount]),
			suggestions: [
				facts.failReason
					? t(`失败原因：{0}`, [facts.failReason])
					: t("下次开机会再试一次；继续失败将触发跳过保护。"),
				...buildInsmodFailureCauseSuggestions(facts),
			],
		};
	}

	if (facts.bootStateName === "skipped-targets-missing") {
		return {
			level: FACT_WARN,
			headline: t("service.sh 等待目标路径超时"),
			suggestions: [
				t("开机时 wait_seconds 内目标路径仍不可见，所以 service.sh 主动跳过加载（这是预期行为，不算 bug）。"),
				t("重启一次通常能恢复（系统第一次冷启动挂载较慢）。"),
				t(`如果反复出现，把 {0}/wait_seconds.conf 调到 90 或 120 秒。`, [CONFIGDIR]),
			],
		};
	}

	if (facts.bootStateName === "skipped-no-uids") {
		const allowMode = (facts.bootStateDetail || "").indexOf("allow mode") !== -1;
		return {
			level: FACT_WARN,
			headline: allowMode ? t("allow 白名单没有解析到任何 UID") : t("deny 模式下没有解析到任何 UID"),
			suggestions: [
				allowMode
					? t("allow 模式至少需要一个能解析到 UID 的白名单应用。")
					: t("deny 模式至少需要一个能解析到 UID 的应用。"),
				t(`在「应用{0}」里勾选应用，或在「直接 UID」里手填，然后保存并重启。`, [allowMode ? t("白名单") : t("黑名单")]),
			],
		};
	}

	if (facts.bootStateName === "skipped-empty-targets") {
		return {
			level: FACT_BAD,
			headline: t("目标路径列表为空"),
			suggestions: [
				t("在「隐藏路径」里至少添加一条路径，否则模块没东西可隐藏，service.sh 会跳过加载。"),
			],
		};
	}

	if (facts.bootStateName === "skipped-fail-guard") {
		return {
			level: FACT_BAD,
			headline: t("失败保护跳过加载"),
			suggestions: [
				t("清掉失败计数（点「保存并热重载」会自动清）后再试。"),
			],
		};
	}

	if (facts.bootStateName === "skipped-legacy-loaded") {
		return {
			level: FACT_BAD,
			headline: t("旧 nohello 模块仍在内核里"),
			suggestions: [
				t("卸载旧的 nohello 模块再装 PathMask，或者直接在 KernelSU 管理器里把 nohello 禁用并重启。"),
			],
		};
	}

	if (facts.bootStateName && facts.bootStateName.startsWith("failed-")) {
		const isInsmodFail = facts.bootStateName === "failed-insmod";
		return {
			level: FACT_BAD,
			headline: t(`service.sh 报告 {0}`, [facts.bootStateName]),
			suggestions: [
				t(`详情：{0}`, [facts.bootStateDetail || t("无")]),
				...(isInsmodFail
					? buildInsmodFailureCauseSuggestions(facts)
					: [t("如果反复失败，可查看下方 dmesg 与「内核环境」段确认具体原因。")]),
			],
		};
	}

	if (facts.bootStateName === "loaded" && !facts.moduleLoaded) {
		return {
			level: FACT_BAD,
			headline: t("service.sh 觉得加载成功，但 /proc/modules 里没有 pathmask"),
			suggestions: [
				t("模块加载后又被卸载了，或者 insmod 返回 0 但内核拒绝了模块。"),
				t("重启一次再生成诊断；仍然这样的话看「dmesg pathmask 相关」段（如果可读）。"),
			],
		};
	}

	if (facts.bootStateName && BOOT_WAITING_STATES.has(facts.bootStateName)) {
		return {
			level: FACT_INFO,
			headline: t(`service.sh 仍在 {0} 阶段`, [facts.bootStateName]),
			suggestions: [
				t("等几秒后再生成诊断，让开机脚本走完。"),
			],
		};
	}

	if (facts.bootStateName === "paused") {
		return {
			level: FACT_INFO,
			headline: t("用户从 WebUI 暂停了隐藏"),
			suggestions: [
				t("点「保存并热重载」恢复。"),
			],
		};
	}

	if (!facts.hasBootState) {
		return {
			level: FACT_BAD,
			headline: t("service.sh 似乎从未被调度执行"),
			suggestions: [
				t("没有 /data/adb/pathmask/boot_state 说明开机脚本根本没跑过。"),
				t("先重启一次（这一类问题在 OnePlus / OxygenOS 上首次安装后很常见，重启后正常）。"),
				t("重启后还是这样，确认 KSU 管理器里 PathMask 是「已启用」状态。"),
			],
		};
	}

	return {
		level: FACT_BAD,
		headline: t("模块未加载，原因不在已知列表里"),
		suggestions: [
			t("先重启一次（很多偶发问题靠重启就能解决）。"),
			t("还有问题的话，从 root shell 跑：`insmod /data/adb/modules/pathmask/pathmask.ko ; echo exit=$?` 看完整错误，然后把这份诊断 + 这条命令的输出发给开发者。"),
		],
	};
}

/*
 * Report labels are padded out to a fixed column, but the report is
 * bilingual. String.padEnd counts code units while a CJK character
 * occupies two cells in the monospace font the report is read in, so
 * every Chinese label overflowed its column by roughly its own length
 * and the 关键事实 / 内核环境 blocks came out ragged. Pad on display
 * width instead. English labels longer than the column simply are not
 * padded, which is the same behaviour as before and keeps the report
 * narrow enough to read on a phone.
 */
const FACT_LABEL_COLUMN = 16;

function displayWidth(text) {
	let width = 0;
	for (const ch of String(text)) {
		const code = ch.codePointAt(0);
		const wide = (code >= 0x1100 && code <= 0x115f) ||   // Hangul Jamo
			(code >= 0x2e80 && code <= 0xa4cf) ||            // CJK radicals .. Yi
			(code >= 0xac00 && code <= 0xd7a3) ||            // Hangul syllables
			(code >= 0xf900 && code <= 0xfaff) ||            // CJK compatibility
			(code >= 0xfe30 && code <= 0xfe6f) ||            // CJK forms / small variants
			(code >= 0xff00 && code <= 0xff60) ||            // fullwidth forms
			(code >= 0xffe0 && code <= 0xffe6) ||
			(code >= 0x20000 && code <= 0x3fffd);            // CJK ext B+
		width += wide ? 2 : 1;
	}
	return width;
}

function fmtFactRow(label, level, value) {
	const glyph = STATUS_GLYPH[level] || STATUS_GLYPH[FACT_INFO];
	const text = String(label);
	const pad = Math.max(1, FACT_LABEL_COLUMN - displayWidth(text));
	return `${text}${" ".repeat(pad)}${glyph} ${value}`;
}

function buildKeyFacts(facts) {
	const lines = [];
	lines.push(fmtFactRow(
		t("模块加载状态"),
		facts.moduleLoaded ? FACT_OK : facts.intentionalEmpty ? FACT_INFO : FACT_BAD,
		facts.moduleLoaded ? facts.moduleLine : facts.intentionalEmpty
			? t("没有启用的应用路径，黑名单不会对任何应用生效。") : t("未在 /proc/modules"),
	));
	lines.push(fmtFactRow(
		t("模块文件"),
		facts.koMissing ? FACT_BAD : FACT_OK,
		facts.koMissing
			? t(`{0} 缺失`, [files.ko])
			: t(`{0} 字节, sha1={1}`, [facts.koSize, (facts.koSha || "?").slice(0, 12)]),
	));
	lines.push(fmtFactRow(
		t("KSU 启用"),
		facts.ksuDisabled ? FACT_BAD : FACT_OK,
		facts.ksuDisabled ? t("模块被禁用（disable / remove flag）") : t("未被禁用"),
	));
	if (facts.hasBootState) {
		const detail = facts.bootStateDetail ? `（detail=${facts.bootStateDetail}）` : "";
		const ageStr = secondsAgo(facts.bootStateUpdated, facts.nowEpoch);
		const age = ageStr ? `（${ageStr}）` : "";
		lines.push(fmtFactRow(
			t("开机阶段"),
			facts.bootStateName === "loaded" && facts.moduleLoaded ? FACT_OK :
				(facts.bootStateName && facts.bootStateName.startsWith("skipped-") ? FACT_WARN :
					(facts.bootStateName && facts.bootStateName.startsWith("failed-") ? FACT_BAD : FACT_INFO)),
			`${facts.bootStateName || "?"}${age}${detail}`,
		));
	} else {
		lines.push(fmtFactRow(t("开机阶段"), FACT_BAD, t("boot_state 不存在（service.sh 未执行）")));
	}
	const failLevel = facts.failCount >= 3 ? FACT_BAD : facts.failCount > 0 ? FACT_WARN : FACT_OK;
	lines.push(fmtFactRow(
		t("失败计数"),
		failLevel,
		t("{0} / 3{1}", [facts.failCount, facts.failReason ? ` (${facts.failReason})` : ""]),
	));

	// Resolved-vs-configured target count: this is the single most
	// useful "did the kernel actually accept all my targets" signal.
	// Only emit when the module is loaded; if it isn't, sysfs is
	// stale or empty so the comparison is meaningless.
	if (facts.managed === "deny" && facts.appPathCount !== null && facts.moduleLoaded) {
		lines.push(fmtFactRow(t("逐应用规则"), FACT_OK, t("内核当前确认 {0} 条逐应用路径。", [facts.appPathCount])));
	} else if (facts.moduleLoaded && facts.confTargetCount > 0 && facts.sysResolvedCount >= 0) {
		const resolved = facts.sysResolvedCount;
		const configured = facts.confTargetCount;
		// resolved > configured happens when Scene auto-discovery adds
		// runtime paths on top of the configured list -- that is a
		// success, not a "skipped targets" warning.
		const note = resolved === configured
			? ""
			: resolved > configured
				? t(`（含 {0} 条运行时自动识别路径）`, [resolved - configured])
				: t("（部分路径加载时不存在被 skip）");
		lines.push(fmtFactRow(
			t("路径解析"),
			resolved >= configured ? FACT_OK : FACT_WARN,
			t(`内核解析 {0} / 配置 {1}{2}`, [resolved, configured, note]),
		));
	}

	// write_op_policy: the running value is the insmod-time sysfs param,
	// the conf value is the persistent file; mismatch means the user
	// switched the policy but has not hot-reloaded yet.
	const writePolicyRunning = ((facts.sysfsParams || {}).write_op_policy || "").trim();
	if (facts.moduleLoaded && writePolicyRunning) {
		const confWritePolicy = (firstLine(facts.writePolicyText || "") || "passthrough").trim();
		const writePolicyStale = confWritePolicy !== writePolicyRunning;
		lines.push(fmtFactRow(
			t("写入伪装策略"),
			writePolicyStale ? FACT_WARN : FACT_OK,
			t("{0}{1}", [
				writePolicyRunning,
				writePolicyStale ? t("（配置为 {0}，未热重载）", [confWritePolicy]) : "",
			]),
		));
	}

	const symresMode = ((facts.sysfsParams || {}).symres || "").trim();
	const symresMethod = ((facts.sysfsParams || {}).symres_method || "").trim();
	const kallreconStatus = ((facts.sysfsParams || {}).kallrecon_status || "").trim();
	if (facts.moduleLoaded && (symresMethod || symresMode)) {
		const isFallback = symresMode === "auto" && symresMethod.includes("probe") &&
			kallreconStatus && kallreconStatus !== "ok" && kallreconStatus !== "skipped";
		const statusNote = kallreconStatus ? `, kallrecon=${kallreconStatus}` : "";
		const fallbackNote = isFallback ? t("（KallRecon 未就绪，已自动回退）") : "";
		lines.push(fmtFactRow(
			t("符号解析"),
			isFallback ? FACT_INFO : FACT_OK,
			t("{0}（symres={1}{2}）{3}", [symresMethod || "?", symresMode || "auto", statusNote, fallbackNote]),
		));
	}

	const vfsRaw = ((facts.sysfsParams || {}).vfs_hooks_active || "").trim();
	if (facts.moduleLoaded && vfsRaw !== "") {
		const vfsActive = Number.parseInt(vfsRaw, 10);
		const vfsLevel = vfsActive === 2 ? FACT_OK : (vfsActive === 1 ? FACT_WARN : FACT_INFO);
		const vfsValue = vfsActive === 2
			? t("VFS（path_lookupat + do_filp_open，vfs_hooks_active={0}）", [vfsActive])
			: vfsActive === 1
				? t("混合回退（vfs_hooks_active={0}/2）", [vfsActive])
				: t("Syscall 回退（vfs_hooks_active=0）");
		lines.push(fmtFactRow(t("拦截后端"), vfsLevel, vfsValue));
	}
	const missedRaw = ((facts.sysfsParams || {}).missed || "").trim();
	if (facts.moduleLoaded && missedRaw !== "") {
		const pmMissed = Number.parseInt(missedRaw, 10) || 0;
		lines.push(fmtFactRow(
			t("探针丢弃"),
			pmMissed > 0 ? FACT_WARN : FACT_OK,
			pmMissed > 0 ? t("{0} 次（kretprobe maxactive 曾耗尽）", [pmMissed]) : t("0 次"),
		));
	}

	// Hook fired: shows whether any listed UID has actually triggered
	// our hooks since boot. Empty list on a freshly-loaded module is
	// fine; empty list 5+ minutes after load is suspicious.
	if (facts.moduleLoaded && facts.dmesgState.available) {
		const fired = facts.dmesgSummary.hookFiredFirstTime || [];
		const hooked = facts.dmesgSummary.hookedSymbols || [];
		const skipped = facts.dmesgSummary.skippedSymbols || [];
		if (fired.length > 0) {
			lines.push(fmtFactRow(
				t("hook 命中"),
				FACT_OK,
				t(`已实战触发：{0}`, [fired.join(", ")]),
			));
		} else if (hooked.length > 0) {
			lines.push(fmtFactRow(
				t("hook 命中"),
				FACT_INFO,
				t(`挂载 {0} 个，但 dmesg 中尚未见任何 'fired (first time)' 行（开机不久或作用 UID 未访问目标）`, [hooked.length]),
			));
		}
		if (skipped.length > 0) {
			lines.push(fmtFactRow(
				t("主动跳过的 hook"),
				FACT_INFO,
				skipped.join(", "),
			));
		}
	}

	// Stale-config indicators: each stale flag gets its own line so
	// the user can see precisely which knob is out of sync.
	if (facts.moduleLoaded && facts.anyStale) {
		const labels = {
			scope:               "scope_mode",
			enableSyscallHooks:  "enable_syscall_hooks",
			syscallHooks:        "syscall_hooks",
			denyUids:            "deny_uids",
		};
		for (const [key, label] of Object.entries(labels)) {
			if (!facts.stale[key]) continue;
			lines.push(fmtFactRow(
				`stale: ${label}`,
				FACT_WARN,
				t("conf 已修改但内核仍在用旧值（点「保存并热重载」）"),
			));
		}
	}

	// Package manager query as service.sh runs it. A failure here is what
	// turns every app rule into "cannot query package manager".
	for (const query of facts.pmQueries || []) {
		const command = `${query.tool === "cmd" ? "cmd package" : "pm"} list packages --user ${query.user} -U`;
		const fallbackOk = query.tool === "cmd" && (facts.pmQueries || [])
			.some(q => q.tool === "pm" && q.user === query.user && q.ok);
		lines.push(fmtFactRow(
			t("包管理器查询"),
			query.ok ? FACT_OK : fallbackOk ? FACT_WARN : FACT_BAD,
			query.ok
				? t("{0}：成功，{1} 条 package: 记录", [command, query.packageLines])
				: t("{0}：失败（退出码 {1}，{2} 条 package: 记录）{3}", [command, query.rc, query.packageLines,
					query.errorText ? `: ${query.errorText}` : ""]),
		));
	}
	if (facts.pmQueryError) {
		lines.push(fmtFactRow(t("包管理器查询"), FACT_BAD,
			t("{0}：失败（退出码 {1}，{2} 条 package: 记录）{3}", ["cmd package list packages --user 0 -U",
				facts.pmQueryError.rc, 0, facts.pmQueryError.text ? `: ${facts.pmQueryError.text}` : ""])));
	}
	if (facts.sharedUidProfiles && facts.sharedUidProfiles.length > 0) {
		lines.push(fmtFactRow(
			t("共享 UID 的应用规则"),
			FACT_WARN,
			t("{0} 条已启用的 app 规则的 UID 被多个应用共用，应用/开机时会被拒绝；请改用手动黑名单 UID 规则：", [facts.sharedUidProfiles.length]),
		));
		for (const item of facts.sharedUidProfiles.slice(0, 8)) {
			lines.push(t("  {0} -> uid {1}（共用：{2}）", [item.key, item.uid, item.others.join(", ")]));
		}
		if (facts.sharedUidProfiles.length > 8) {
			lines.push(t(`  …+{0} 个未列出`, [facts.sharedUidProfiles.length - 8]));
		}
	}

	// Package -> UID map. We render this whenever any package
	// is listed in conf, even when the module isn't loaded, because
	// "did this package even resolve" is the question users have
	// most often. Layout: <pkg> -> uid (or '(未解析)'). Compact view
	// shows up to 8 packages then "...+N more"; full list is in
	// the report's raw config dump anyway.
	if (facts.denyPackagesEntries && facts.denyPackagesEntries.length > 0) {
		const total = facts.denyPackagesEntries.length;
		const unresolved = facts.unresolvedDenyPackages.length;
		const headLevel = unresolved === 0 ? FACT_OK :
			(unresolved === total ? FACT_BAD : FACT_WARN);
		const summary = unresolved === 0
			? t(`{0}/{1} 个包名全部解析成功`, [total, total])
			: t(`{0}/{1} 个包名解析成功，{2} 个失败`, [total - unresolved, total, unresolved]);
		lines.push(fmtFactRow(t("包名→UID 解析"), headLevel, summary));
		const preview = facts.denyPackagesEntries.slice(0, 8).map((e) => {
			return t("  {0} -> {1}", [e.pkg, e.uid || t("(未解析)")]);
		});
		for (const p of preview) lines.push(p);
		if (total > 8) {
			lines.push(t(`  …+{0} 个未列出`, [total - 8]));
		}
	}

	// Orphan UIDs in sysfs: kernel deny_uids has scoped UIDs that don't
	// match any package now in conf and aren't in deny_uids.conf
	// either. Most often means user removed a package from conf
	// but didn't hot-reload, so kernel still hides for the old UID.
	if (facts.orphanDenyUids && facts.orphanDenyUids.length > 0) {
		lines.push(fmtFactRow(
			t("sysfs 孤立 UID"),
			FACT_WARN,
			t(`{0}（来源不明，多半是删过包名但没热重载）`, [facts.orphanDenyUids.join(", ")]),
		));
	}

	const otherCount = facts.otherLkms.length;
	const otherSummary = otherCount === 0
		? t("无")
		: t("{0}{1}", [
			facts.otherLkms.slice(0, 5).join(", "),
			otherCount > 5 ? t(" … (共 {0} 个)", [otherCount]) : "",
		]);
	lines.push(fmtFactRow(
		t("其他 LKM"),
		otherCount > 0 ? FACT_OK : FACT_INFO,
		otherCount > 0 ? t("{0}（说明本机能加载 LKM）", [otherSummary]) : otherSummary,
	));
	return lines.join("\n");
}

/*
 * Render the parsed dmesgSummary into a structured block instead of
 * dumping the 80 raw grep lines. The raw block is appended at the
 * bottom for completeness, but the grouped summary is what users /
 * developers will actually read.
 */
function buildDmesgSection(summary, raw) {
	if (!summary) return raw || t("(dmesg 中没有 pathmask 相关行)");
	const out = [];
	if (summary.loadedLine) {
		out.push("[load summary]");
		out.push("  " + summary.loadedLine);
	}
	if (summary.targetLines.length) {
		out.push("[target inodes]");
		// Not `for (const t of ...)`: that shadows the translation
		// function for the whole loop body, and the next person to add
		// a translated string in here gets a confusing TypeError.
		for (const line of summary.targetLines) out.push("  " + line);
	}
	if (summary.hookedSymbols.length) {
		out.push("[hooked symbols]");
		out.push("  " + summary.hookedSymbols.join(", "));
	}
	if (summary.skippedSymbols.length) {
		out.push("[skipped symbols (disabled by user)]");
		out.push("  " + summary.skippedSymbols.join(", "));
	}
	if (summary.hookFiredFirstTime.length) {
		out.push("[hook fired (first time)]");
		out.push("  " + summary.hookFiredFirstTime.join(", "));
	}
	if (summary.notFoundLines.length) {
		out.push("[paths not found at insmod]");
		for (const l of summary.notFoundLines) out.push("  " + l);
	}
	if (summary.kallsymsLines && summary.kallsymsLines.length) {
		out.push("[symbol resolution / kallsyms]");
		for (const l of summary.kallsymsLines) out.push("  " + l);
	}
	if (summary.initErrorLines && summary.initErrorLines.length) {
		out.push("[module init errors]");
		for (const l of summary.initErrorLines) out.push("  " + l);
	}
	if (summary.errorLines.length) {
		out.push("[errors / kernel rejection]");
		for (const l of summary.errorLines) out.push("  " + l);
	}
	if (out.length === 0) {
		return raw && raw.trim() ? raw : t("(dmesg 中没有 pathmask 相关行)");
	}
	out.push("");
	out.push(t("--- raw dmesg pathmask 相关 ---"));
	out.push(raw && raw.trim() ? raw : t("(空)"));
	return out.join("\n");
}

function buildKernelEnv(facts) {
	const lines = [];
	lines.push(fmtFactRow(t("内核版本"), FACT_INFO, facts.unameR || t("(读不到 uname -r)")));
	if (facts.kmi) {
		lines.push(fmtFactRow(t("内核 KMI"), FACT_INFO, t(`{0}（请确认安装的 zip 也是这个 KMI）`, [facts.kmi])));
	}
	if (facts.oem) {
		// Only elevate to ⚠ when there's actual evidence of CRC
		// trouble in dmesg (or when the module is failed-to-load
		// and we have no dmesg to check). On a working install
		// "abogki" / "oneplus" / etc. is harmless, and pinning a
		// permanent ⚠ on every OnePlus user's report just trains
		// them to ignore warnings.
		const dmesgHasCrcError = (facts.dmesgSummary && facts.dmesgSummary.errorLines &&
			facts.dmesgSummary.errorLines.length > 0);
		const dmesgHasInitFailure = (facts.dmesgSummary && (facts.dmesgSummary.kallsymsFailed ||
			(facts.dmesgSummary.initErrorLines && facts.dmesgSummary.initErrorLines.length > 0))) ||
			/No data available/i.test(facts.failReason || "");
		const elevate = !facts.moduleLoaded &&
			(dmesgHasCrcError || (!facts.dmesgState.available && !dmesgHasInitFailure));
		const oemMessage = elevate
			? t(`{0}（{1}）— OEM 改过 GKI；dmesg 可见 CRC / unknown symbol 错误，多半就是这里不兼容。换 SukiSU / KernelPatch 或自编内核试试`, [facts.oem.tag, facts.oem.vendor])
			: (!facts.moduleLoaded
				? t(`{0}（{1}）— OEM 改过 GKI，但当前 dmesg 未见 CRC / unknown symbol 拒绝信号`, [facts.oem.tag, facts.oem.vendor])
				: t(`{0}（{1}）— OEM 改过 GKI，CRC 理论上可能不兼容，但当前模块跑得正常`, [facts.oem.tag, facts.oem.vendor]));
		lines.push(fmtFactRow(t("OEM 后缀"), elevate ? FACT_WARN : FACT_INFO, oemMessage));
	}
	if (facts.pageSize) {
		lines.push(fmtFactRow(
			"Page size",
			FACT_INFO,
			t(`{0}（如果 insmod 报 invalid module format，多半是 page size 不一致）`, [facts.pageSize]),
		));
	}
	if (facts.selinux) {
		lines.push(fmtFactRow("SELinux", FACT_INFO, facts.selinux));
	}
	if (facts.taintInfo) {
		lines.push(fmtFactRow(
			t("内核污染位"),
			facts.taintInfo.value === 0 ? FACT_OK : FACT_INFO,
			taintPretty(facts.taintInfo),
		));
	}
	lines.push(fmtFactRow(
		t("dmesg 权限"),
		facts.dmesgState.available ? FACT_OK : FACT_WARN,
		facts.dmesgState.available ? t("可读") : dmesgReason(facts.dmesgState),
	));
	if (facts.dmesgSummary && facts.dmesgSummary.errorLines.length > 0) {
		lines.push(fmtFactRow(
			t("内核拒绝信号"),
			FACT_BAD,
			t(`dmesg 含 {0} 行 CRC / unknown symbol / invalid module 错误，看下方 dmesg 段获取具体行`, [facts.dmesgSummary.errorLines.length]),
		));
	}
	return lines.join("\n");
}

function buildProcguardSection(snapshot) {
	const koPresent = (snapshot.procguardKoInfo || "").trim() === "present";
	const loaded = !!(snapshot.procguardModuleText || "").trim();
	const enabled = parseBoolish(snapshot.procguardConfText, false);
	const lines = [
		t("procguard.ko: {0}", [koPresent ? t("存在") : t("缺失")]),
		t("procguard.conf: {0}", [enabled ? t("1（启用）") : t("0（停用）")]),
		t(`已加载: {0}`, [loaded ? t("是") : t("否")]),
	];
	if (loaded) {
		lines.push(`blocked_hits: ${(snapshot.procguardHits || "").trim() || "0"}`);
		lines.push(`missed: ${(snapshot.procguardMissed || "").trim() || "0"}`);
		lines.push(`target_gid: ${(snapshot.procguardGid || "").trim() || "3009"}`);
	}
	return lines.join("\n");
}

function buildClockguardSection(snapshot) {
	const koPresent = (snapshot.clockguardKoInfo || "").trim() === "present";
	const loaded = !!(snapshot.clockguardModuleText || "").trim();
	const enabled = parseBoolish(snapshot.clockguardConfText, false);
	const confAction = normalizeClockguardActionMode(snapshot.clockguardActionModeText);
	const confMode = normalizeClockguardDenyMode(snapshot.clockguardDenyModeText);
	const confComms = normalizeClockguardComms(snapshot.clockguardTargetCommsText);
	const lines = [
		t("clockguard.ko: {0}", [koPresent ? t("存在") : t("缺失")]),
		t("clockguard.conf: {0}", [enabled ? t("1（启用）") : t("0（停用）")]),
		`clockguard_action_mode.conf: ${confAction}`,
		`clockguard_deny_mode.conf: ${confMode}`,
		`clockguard_target_comms.conf: ${confComms}`,
		t(`已加载: {0}`, [loaded ? t("是") : t("否")]),
	];
	if (loaded) {
		lines.push(`action_mode: ${normalizeClockguardActionMode(snapshot.clockguardRunningActionMode || confAction)}`);
		lines.push(`frozen_hits: ${(snapshot.clockguardFrozenHits || "").trim() || "0"}`);
		lines.push(`frozen_slots: ${(snapshot.clockguardFrozenSlots || "").trim() || "0"}`);
		lines.push(`blocked_hits: ${(snapshot.clockguardHits || "").trim() || "0"}`);
		lines.push(`missed: ${(snapshot.clockguardMissed || "").trim() || "0"}`);
		lines.push(`hooked_count: ${(snapshot.clockguardHooked || "").trim() || "0"}`);
		if ((snapshot.clockguardHookBackend || "").trim()) {
			lines.push(`hook_backend: ${(snapshot.clockguardHookBackend || "").trim()}`);
		}
		lines.push(`deny_mode: ${normalizeClockguardDenyMode(snapshot.clockguardRunningDenyMode || confMode)}`);
		if ((snapshot.clockguardRunningComms || "").trim()) {
			lines.push(`target_comms: ${(snapshot.clockguardRunningComms || "").trim()}`);
		}
	}
	return lines.join("\n");
}

function buildReport(snapshot = lastSnapshot) {
	const facts = snapshot.facts;
	const verdict = snapshot.verdict;
	if (!facts || !verdict) {
		// First call before refreshDiagnostics has populated facts.
		// Return a stub so the textarea isn't empty.
		return t("PathMask 诊断报告\n（点「生成诊断」后这里会出现可复制报告）");
	}

	const parts = [
		t("PathMask 诊断报告"),
		t(`生成时间: {0}`, [new Date().toLocaleString()]),
		t(`模块版本: {0}`, [snapshot.moduleProp || "?"]),
		"",
		t("=== 结论 ==="),
		`${STATUS_GLYPH[verdict.level] || "·"} ${verdict.headline}`,
		...(verdict.suggestions.length
			? ["", t("建议："), ...verdict.suggestions.map((s, i) => `  ${i + 1}. ${s}`)]
			: []),
		"",
		t("=== 关键事实 ==="),
		buildKeyFacts(facts),
		"",
		t("=== 内核环境 ==="),
		buildKernelEnv(facts),
		"",
		t("=== 配置文件 ==="),
		snapshot.configLog || t("(未采集)"),
		"",
		t("=== procguard（隔离防护） ==="),
		buildProcguardSection(snapshot),
		"",
		t("=== clockguard（跨进程 CPU 时钟防护） ==="),
		buildClockguardSection(snapshot),
		"",
		t("=== 脚本日志 logcat ==="),
		snapshot.scriptLog && !/^ERROR:/.test(snapshot.scriptLog) && snapshot.scriptLog.trim()
			? snapshot.scriptLog
			: t("(无 pathmask 相关 logcat{0})", [
				scriptLogReasonText(snapshot.scriptLogDetail)
					? t("；{0}", [scriptLogReasonText(snapshot.scriptLogDetail)])
					: "",
			]),
		"",
		t("=== dmesg pathmask 相关 ==="),
		facts.dmesgState.available
			? buildDmesgSection(facts.dmesgSummary, facts.dmesgRaw)
			: t(`(dmesg 不可读：{0})`, [dmesgReason(facts.dmesgState)]),
		"",
		t("=== 原始数据 ==="),
		t("--- 模块状态 ---"),
		snapshot.statusLog || t("(未采集)"),
	];
	return parts.join("\n");
}

// Render verdict + key facts directly into the Diagnosis tab so the
// user sees actionable info without copying the report. The same
// content is duplicated into #reportOutput for those who do copy.
function renderVerdictPanel(snapshot) {
	const box = $("#verdictBox");
	if (!box) return;
	const verdict = snapshot && snapshot.verdict;
	const facts = snapshot && snapshot.facts;
	if (!verdict || !facts) {
		box.hidden = true;
		box.textContent = "";
		return;
	}
	box.hidden = false;
	box.dataset.level = verdict.level;
	box.textContent = "";

	const head = document.createElement("div");
	head.className = "verdictHead";
	head.textContent = `${STATUS_GLYPH[verdict.level] || "·"}  ${verdict.headline}`;
	box.append(head);

	if (verdict.suggestions.length) {
		const ol = document.createElement("ol");
		ol.className = "verdictSuggestions";
		for (const s of verdict.suggestions) {
			const li = document.createElement("li");
			li.textContent = s;
			ol.append(li);
		}
		box.append(ol);
	}
}

async function copyText(text) {
	if (!text) {
		showToast(t("没有可复制内容"));
		return;
	}

	if (navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			showToast(t("已复制"));
			return;
		} catch (error) {
			/* Fall back to textarea copy below. */
		}
	}

	const area = document.createElement("textarea");
	area.value = text;
	document.body.append(area);
	area.select();
	document.execCommand("copy");
	area.remove();
	showToast(t("已复制"));
}

function renderProcguard(snapshot) {
	const input = $("#procguardEnableInput");
	const stats = $("#procguardStats");
	if (!input || !stats) return;
	const koPresent = (snapshot.procguardKoInfo || "").trim() === "present";
	const loaded = !!(snapshot.procguardModuleText || "").trim();
	const enabled = parseBoolish(snapshot.procguardConfText, false);
	input.disabled = !koPresent;
	input.checked = enabled || loaded;
	if (!koPresent) {
		stats.textContent = t("当前模块包未包含 procguard.ko，防护不可用");
		return;
	}
	if (loaded) {
		const hits = (snapshot.procguardHits || "").trim() || "0";
		const missed = (snapshot.procguardMissed || "").trim() || "0";
		const gid = (snapshot.procguardGid || "").trim() || "3009";
		stats.textContent = t(`procguard 已加载：已拦截 {0} 次隔离进程对 gid {1} 的查询（missed={2}）`, [hits, gid, missed]);
	} else if (enabled) {
		stats.textContent = t("已启用但尚未加载：重新切换一次开关或热重载后生效");
	} else {
		stats.textContent = t("已停用：隔离进程仍可遍历 /proc");
	}
}

// The companion has its own lifecycle and never unloads PathMask.
async function setProcguardEnabled(enable) {
	await writeLines(files.procguardConf, [enable ? "1" : "0"]);
	try {
		const output = await execShell(withReloadLock(`sh ${shellQuote(files.service)} --apply-procguard`));
		if (!linesFromText(output).includes("PATHMASK_PROCGUARD_OK " + (enable ? "enabled" : "disabled")))
			throw new Error(t("设置已保存，但未确认防护状态，请查看诊断。"));
	} finally {
		await refreshConfig().catch(() => {});
	}
	showToast(enable ? t("隔离防护已启用") : t("隔离防护已停用"));
}

function normalizeClockguardActionMode(text) {
	return firstLine(text || "").trim() === "block" ? "block" : "freeze";
}

function normalizeClockguardDenyMode(text) {
	return firstLine(text || "").trim() === "eperm" ? "eperm" : "einval";
}

function normalizeClockguardComms(text) {
	if (text === undefined || text === null) return DEFAULT_CLOCKGUARD_TARGET_COMMS;
	return String(text)
		.split(/[\r\n,]+/)
		.map((s) => s.trim())
		.filter((s) => s && !s.startsWith("#"))
		.join(",");
}

function renderClockguard(snapshot) {
	const input = $("#clockguardEnableInput");
	const stats = $("#clockguardStats");
	const actionRadios = $$('input[name="clockguardActionMode"]');
	const radios = $$('input[name="clockguardDenyMode"]');
	const freezeOptions = $("#clockguardFreezeOptions");
	const blockOptions = $("#clockguardBlockOptions");
	const commsInput = $("#clockguardTargetCommsInput");
	const commsBtn = $("#saveClockguardCommsBtn");
	const koPresent = (snapshot.clockguardKoInfo || "").trim() === "present";
	const loaded = !!(snapshot.clockguardModuleText || "").trim();
	const enabled = parseBoolish(snapshot.clockguardConfText, false);
	const actionMode = normalizeClockguardActionMode(
		loaded && snapshot.clockguardRunningActionMode
			? snapshot.clockguardRunningActionMode
			: snapshot.clockguardActionModeText,
	);
	const mode = normalizeClockguardDenyMode(
		loaded && snapshot.clockguardRunningDenyMode
			? snapshot.clockguardRunningDenyMode
			: snapshot.clockguardDenyModeText,
	);
	const comms = loaded && snapshot.clockguardRunningComms !== undefined && snapshot.clockguardRunningComms !== null
		? normalizeClockguardComms(snapshot.clockguardRunningComms)
		: normalizeClockguardComms(snapshot.clockguardTargetCommsText);
	for (const radio of actionRadios) {
		radio.disabled = !koPresent;
		radio.checked = radio.value === actionMode;
	}
	for (const radio of radios) {
		radio.disabled = !koPresent;
		radio.checked = radio.value === mode;
	}
	if (freezeOptions) freezeOptions.hidden = actionMode !== "freeze";
	if (blockOptions) blockOptions.hidden = actionMode !== "block";
	if (commsInput) {
		commsInput.disabled = !koPresent;
		if (document.activeElement !== commsInput) commsInput.value = comms;
	}
	if (commsBtn) commsBtn.disabled = !koPresent;
	if (!input || !stats) return;
	input.disabled = !koPresent;
	input.checked = enabled || loaded;
	if (!koPresent) {
		stats.textContent = t("当前模块包未包含 clockguard.ko，防护不可用");
		return;
	}
	if (loaded) {
		const frozenHits = (snapshot.clockguardFrozenHits || "").trim() || "0";
		const frozenSlots = (snapshot.clockguardFrozenSlots || "").trim() || "0";
		const hits = (snapshot.clockguardHits || "").trim() || "0";
		const missed = (snapshot.clockguardMissed || "").trim() || "0";
		const hooked = (snapshot.clockguardHooked || "").trim() || "0";
		const backend = (snapshot.clockguardHookBackend || "").trim();
		const backendPart = backend ? t("，后端={0}", [backend]) : "";
		stats.textContent = actionMode === "freeze"
			? t("clockguard 已加载：精确冻结 {0} 次（槽位={1}，hooked={2}，missed={3}{4}）", [frozenHits, frozenSlots, hooked, missed, backendPart])
			: t("clockguard 已加载：已拦截 {0} 次跨进程时钟查询（策略={1}，hooked={2}，missed={3}{4}）", [hits, mode, hooked, missed, backendPart]);
	} else if (enabled) {
		stats.textContent = t("已启用但尚未加载：重新切换一次开关或热重载后生效");
	} else {
		stats.textContent = t("已停用：普通应用仍可读取跨进程 CPU 时钟");
	}
}

async function refreshClockguardHideSysfs() {
	const seq = ++clockguardHideRefreshSeq;
	const [confText, pathText, resolvedText, notifierText] = await Promise.all([
		readFileOrDefault(files.clockguardHideSysfs, ["1"]),
		safeExec(`cat /sys/module/${MODULE_NAME}/parameters/app_hide_path 2>/dev/null || true`),
		safeExec(`cat /sys/module/${MODULE_NAME}/parameters/app_hide_resolved 2>/dev/null || true`),
		safeExec(`cat /sys/module/${MODULE_NAME}/parameters/app_hide_notifier 2>/dev/null || true`),
	]);
	if (seq !== clockguardHideRefreshSeq) return;
	const input = $("#clockguardHideSysfsInput");
	const stats = $("#clockguardHideStats");
	const enabled = parseBoolish(confText, true);
	const path = (pathText || "").trim();
	const resolved = (resolvedText || "").trim();
	const notifier = (notifierText || "").trim();
	const koPresent = (lastSnapshot.clockguardKoInfo || "").trim() === "present";
	const cgLoaded = !!(lastSnapshot.clockguardModuleText || "").trim();
	const pmPaused = !(lastSnapshot.moduleText || "").trim() && lastSnapshot.bootState?.state === "paused";
	clockguardHideStatus = { enabled, path, resolved, notifier };
	if (input) {
		input.checked = enabled;
		input.disabled = !koPresent;
	}
	if (!stats) return;
	if (!enabled && path) {
		stats.textContent = t("偏好已关闭，但内核仍残留隐藏规则：{0}", [path]);
	} else if (path && resolved === "1" && notifier === "1") {
		stats.textContent = t("内核已确认隐藏 {0}", [path]);
	} else if (path && resolved === "1") {
		stats.textContent = t("已隐藏 {0}，但 direct rmmod 自动清理不可用", [path]);
	} else if (path) {
		stats.textContent = t("规则已写入，但内核尚未确认：{0}", [path]);
	} else if (enabled && cgLoaded && pmPaused) {
		stats.textContent = t("已暂停；恢复 PathMask 隐藏后自动生效");
	} else if (enabled && cgLoaded) {
		stats.textContent = t("已开启但内核未确认隐藏，请查看诊断");
	} else if (enabled) {
		stats.textContent = t("已开启；ClockGuard 启用后自动隐藏 /sys/module/clockguard");
	} else {
		stats.textContent = t("已关闭；普通 App 可 stat /sys/module/clockguard");
	}
}

async function readClockguardApplyState() {
	const [confText, actionText, denyText] = await Promise.all([
		readFile(files.clockguardConf),
		readFile(files.clockguardActionMode),
		readFile(files.clockguardDenyMode),
	]);
	return {
		// --apply-clockguard also uses this file to choose enable versus
		// disable.  Never infer intent from a potentially divergent loaded
		// module, or a hide/mode edit could unload ClockGuard as a side effect.
		confEnabled: parseBoolish(confText, false),
		action: normalizeClockguardActionMode(actionText),
		deny: normalizeClockguardDenyMode(denyText),
	};
}

async function setClockguardHideSysfs(enable) {
	const previousConf = await readFile(files.clockguardHideSysfs);
	await writeLines(files.clockguardHideSysfs, [enable ? "1" : "0"]);
	let hideDegraded = false;
	try {
		const state = await readClockguardApplyState();
		if (state.confEnabled)
			hideDegraded = await applyClockguardWithReceipt(state.action, state.deny);
	} catch (error) {
		await writeLines(files.clockguardHideSysfs, linesFromText(previousConf)).catch(() => {});
		throw error;
	} finally {
		await refreshConfig().catch(() => {});
	}
	showToast(enable && hideDegraded
		? t("ClockGuard sysfs 隐藏已开启，但 direct rmmod 自动清理不可用")
		: enable ? t("ClockGuard sysfs 隐藏已开启") : t("ClockGuard sysfs 隐藏已关闭"));
}

async function applyClockguardWithReceipt(expectedAction, expectedDeny) {
	const output = await execShell(withReloadLock(`sh ${shellQuote(files.service)} --apply-clockguard`));
	const lines = linesFromText(output);
	const ok = lines.some((l) =>
		l === `PATHMASK_CLOCKGUARD_OK enabled ${expectedAction} ${expectedDeny}`
		|| l === `PATHMASK_CLOCKGUARD_OK enabled ${expectedDeny}`
		|| l === "PATHMASK_CLOCKGUARD_OK enabled",
	);
	if (!ok)
		throw new Error(t("设置已保存，但未确认防护状态，请查看诊断。"));
	return lines.includes("PATHMASK_CLOCKGUARD_HIDE_DEGRADED direct-rmmod-auto-cleanup-unavailable");
}

async function setClockguardEnabled(enable) {
	const previousConf = await readFile(files.clockguardConf);
	await writeLines(files.clockguardConf, [enable ? "1" : "0"]);
	let hideDegraded = false;
	try {
		const state = await readClockguardApplyState();
		const output = await execShell(withReloadLock(`sh ${shellQuote(files.service)} --apply-clockguard`));
		const lines = linesFromText(output);
		const ok = enable
			? lines.some((l) => l === `PATHMASK_CLOCKGUARD_OK enabled ${state.action} ${state.deny}` || l.startsWith("PATHMASK_CLOCKGUARD_OK enabled"))
			: lines.includes("PATHMASK_CLOCKGUARD_OK disabled");
		if (!ok)
			throw new Error(t("设置已保存，但未确认防护状态，请查看诊断。"));
		hideDegraded = lines.includes("PATHMASK_CLOCKGUARD_HIDE_DEGRADED direct-rmmod-auto-cleanup-unavailable");
	} catch (error) {
		// Do not leave a disabled preference beside a still-loaded, hidden
		// ClockGuard when the service rejected the clear/unload operation.
		await writeLines(files.clockguardConf, linesFromText(previousConf)).catch(() => {});
		throw error;
	} finally {
		await refreshConfig().catch(() => {});
	}
	showToast(enable && hideDegraded
		? t("跨进程 CPU 时钟防护已启用，但 sysfs 遮罩处于降级状态")
		: enable ? t("跨进程 CPU 时钟防护已启用") : t("跨进程 CPU 时钟防护已停用"));
}

async function setClockguardActionMode(mode) {
	const normalized = normalizeClockguardActionMode(mode);
	await writeLines(files.clockguardActionMode, [normalized]);
	const state = await readClockguardApplyState();
	const shouldApply = state.confEnabled;
	try {
		if (shouldApply) {
			await applyClockguardWithReceipt(normalized, state.deny);
		}
	} finally {
		await refreshConfig().catch(() => {});
	}
	if (shouldApply) {
		showToast(normalized === "freeze" ? t("防护策略已切换为「精准冻结」") : t("防护策略已切换为「全局拦截」"));
	} else {
		showToast(t("防护策略已保存为 {0}（将于启用后生效）", [normalized]));
	}
}

async function setClockguardDenyMode(mode) {
	const normalized = normalizeClockguardDenyMode(mode);
	await writeLines(files.clockguardDenyMode, [normalized]);
	const state = await readClockguardApplyState();
	const shouldApply = state.confEnabled;
	try {
		if (shouldApply) {
			await applyClockguardWithReceipt(state.action, normalized);
		}
	} finally {
		await refreshConfig().catch(() => {});
	}
	showToast(
		shouldApply
			? t("拦截返回码已切换为 {0}", [normalized.toUpperCase()])
			: t("拦截返回码已保存为 {0}（将于启用后生效）", [normalized.toUpperCase()]),
	);
}

async function saveClockguardTargetComms() {
	const normalized = normalizeClockguardComms($("#clockguardTargetCommsInput")?.value || "");
	await writeLines(files.clockguardTargetComms, normalized ? [normalized] : []);
	const state = await readClockguardApplyState();
	const shouldApply = state.confEnabled;
	try {
		if (shouldApply) {
			await applyClockguardWithReceipt(state.action, state.deny);
		}
	} finally {
		await refreshConfig().catch(() => {});
	}
	showToast(shouldApply ? t("冻结目标已更新并热生效") : t("冻结目标已保存（将于启用后生效）"));
}

async function refreshConfig() {
	const seq = ++configRefreshSeq;
	const [
		legacyTargetText,
		legacyHideText,
		globalTargetTextRaw,
		globalHideTextRaw,
		allowTargetTextRaw,
		allowHideTextRaw,
		scopeText,
		ruleModeText,
		migrationReportText,
		sysAppProfilesRaw,
		allowPkgText,
		allowUidTextRaw,
		allowSystemUidText,
		waitText,
		enableSyscallHooksText,
		syscallHooksText,
		autoSceneDebugfsText,
		sceneDebugfsPathsText,
		sceneDebugfsStateText,
		bootStateText,
		moduleText,
		legacyModuleText,
		sysScopeText,
		sysDenyUids,
		sysResolvedCount,
		sysVfsHooksActive,
		sysPathmaskMissed,
		procguardConfText,
		writePolicyText,
		procguardModuleText,
		procguardKoInfo,
		procguardHits,
		procguardMissed,
		procguardGid,
		clockguardConfText,
		clockguardActionModeText,
		clockguardDenyModeText,
		clockguardTargetCommsText,
		clockguardModuleText,
		clockguardKoInfo,
		clockguardHits,
		clockguardFrozenHits,
		clockguardFrozenSlots,
		clockguardMissed,
		clockguardHooked,
		clockguardHookBackend,
		clockguardRunningActionMode,
		clockguardRunningDenyMode,
		clockguardRunningComms,
		koInfo,
		moduleFlags,
		legacyConfigInfo,
		loadFailCountText,
		loadFailReasonText,
		nowText,
		appProfilesText,
		resetBackupExists,
	] = await Promise.all([
		readFile(files.targets),
		readFile(files.hideDirents),
		readFile(files.globalTargets),
		readFile(files.globalHideDirents),
		readFile(files.allowTargets),
		readFile(files.allowHideDirents),
		readFile(files.scope),
		readFile(files.ruleMode),
		readFile(files.migrationReport),
		safeExec(`cat /sys/module/${MODULE_NAME}/parameters/app_profiles 2>/dev/null || true`),
		readFile(files.allowPackages),
		readFile(files.allowUids),
		readFileOrDefault(files.allowSystemUids, DEFAULT_ALLOW_SYSTEM_UIDS),
		readFile(files.waitSeconds),
		readFile(files.enableSyscallHooks),
		readFile(files.syscallHooks),
		readFile(files.autoSceneDebugfs),
		readFile(files.sceneDebugfsPaths),
		readFile(files.sceneDebugfsState),
		readFile(files.bootState),
		safeExec(`grep '^${MODULE_NAME} ' /proc/modules || true`),
		safeExec(`grep '^${LEGACY_MODULE_NAME} ' /proc/modules || true`),
		safeExec(`[ -f /sys/module/${MODULE_NAME}/parameters/scope_mode ] && cat /sys/module/${MODULE_NAME}/parameters/scope_mode || true`),
		safeExec(`[ -f /sys/module/${MODULE_NAME}/parameters/deny_uids ] && cat /sys/module/${MODULE_NAME}/parameters/deny_uids || true`),
		safeExec(`[ -f /sys/module/${MODULE_NAME}/parameters/resolved_count ] && cat /sys/module/${MODULE_NAME}/parameters/resolved_count || true`),
		safeExec(`[ -f /sys/module/${MODULE_NAME}/parameters/vfs_hooks_active ] && cat /sys/module/${MODULE_NAME}/parameters/vfs_hooks_active || true`),
		safeExec(`[ -f /sys/module/${MODULE_NAME}/parameters/missed ] && cat /sys/module/${MODULE_NAME}/parameters/missed || true`),
		readFile(files.procguardConf),
		readFile(files.writeOpPolicy),
		safeExec(`grep '^${PROCGUARD_MODULE_NAME} ' /proc/modules || true`),
		safeExec(`[ -f ${shellQuote(files.procguardKo)} ] && echo present || echo missing`),
		safeExec(`[ -f /sys/module/${PROCGUARD_MODULE_NAME}/parameters/blocked_hits ] && cat /sys/module/${PROCGUARD_MODULE_NAME}/parameters/blocked_hits || true`),
		safeExec(`[ -f /sys/module/${PROCGUARD_MODULE_NAME}/parameters/missed ] && cat /sys/module/${PROCGUARD_MODULE_NAME}/parameters/missed || true`),
		safeExec(`[ -f /sys/module/${PROCGUARD_MODULE_NAME}/parameters/target_gid ] && cat /sys/module/${PROCGUARD_MODULE_NAME}/parameters/target_gid || true`),
		readFile(files.clockguardConf),
		readFile(files.clockguardActionMode),
		readFile(files.clockguardDenyMode),
		readFileOrDefault(files.clockguardTargetComms, [DEFAULT_CLOCKGUARD_TARGET_COMMS]),
		safeExec(`grep '^${CLOCKGUARD_MODULE_NAME} ' /proc/modules || true`),
		safeExec(`[ -f ${shellQuote(files.clockguardKo)} ] && echo present || echo missing`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/blocked_hits ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/blocked_hits || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/frozen_hits ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/frozen_hits || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/frozen_slots ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/frozen_slots || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/missed ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/missed || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/hooked_count ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/hooked_count || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/hook_backend ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/hook_backend || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/action_mode ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/action_mode || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/deny_mode ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/deny_mode || true`),
		safeExec(`[ -f /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/target_comms ] && cat /sys/module/${CLOCKGUARD_MODULE_NAME}/parameters/target_comms || true`),
		safeExec(`[ -f ${shellQuote(files.ko)} ] && ls -l ${shellQuote(files.ko)} || echo missing`),
		safeExec(`ls -1 ${shellQuote(MODDIR)}/disable ${shellQuote(MODDIR)}/remove 2>/dev/null || true`),
		safeExec(`[ -d ${shellQuote(LEGACY_CONFIGDIR)} ] && echo ${shellQuote(LEGACY_CONFIGDIR)} || true`),
		readFile(files.failCount),
		readFile(files.failReason),
		safeExec(`date +%s 2>/dev/null || echo 0`),
		readFile(files.appProfiles),
		safeExec(`[ -d ${shellQuote(files.resetBackupDir)} ] && echo yes || true`),
	]);
	if (seq !== configRefreshSeq) return;
	const sysAppProfiles = savedRuleMode({ ruleModeText }) === "deny" ? sysAppProfilesRaw : "";
	const appProfilesParsed = window.PathMaskProfileDrafts?.decodeRules(appProfilesText || "") || null;
	const undoBtn = $("#undoResetBtn");
	if (undoBtn) undoBtn.hidden = resetBackupExists.trim() !== "yes";

	const configured = configuredRuleScope({ ruleModeText, scopeText });
	const managed = savedRuleMode({ ruleModeText });
	const scope = ruleScopeDraft || configured;
	const globalTargetText = globalTargetTextRaw || (!managed && configured === "global" ? legacyTargetText : "");
	const globalHideText = globalHideTextRaw || (!managed && configured === "global" ? legacyHideText : "");
	const allowTargetText = allowTargetTextRaw || (!managed && configured === "allow" ? legacyTargetText : "");
	const allowHideText = allowHideTextRaw || (!managed && configured === "allow" ? legacyHideText : "");
	const targetText = configured === "global" ? globalTargetText : configured === "allow" ? allowTargetText : "";
	const hideText = configured === "global" ? globalHideText : configured === "allow" ? allowHideText : "";
	// Not parseBoolish: the toggle has to show what the kernel will be
	// loaded with, and service.sh normalises this flag with its own,
	// narrower case (0|false|False|no|No -> 0, anything else -> 1). A
	// hand-edited "off" therefore still loads with hide_dirents=1, and a
	// toggle that read it as disabled would hide that from the user.
	modePaths = {
		global: linesFromText(globalTargetText),
		allow: linesFromText(allowTargetText),
	};
	modeHideDirents = {
		global: parseHideDirents(globalHideText),
		allow: parseHideDirents(allowHideText),
	};
	loadSharedEditor(scope === "deny" ? activeSharedMode : scope, { syncCurrent: false });
	$("#enableSyscallHooksInput").checked = parseBoolish(enableSyscallHooksText, true);
	$("#autoSceneDebugfsInput").checked = parseBoolish(autoSceneDebugfsText, DEFAULT_AUTO_SCENE_DEBUGFS);
	applySyscallHooksToCheckboxes(syscallHooksText);
	updateSyscallHooksDisabledState();
	const scopeInput = document.querySelector(`input[name="scope"][value="${scope}"]`);
	if (scopeInput) scopeInput.checked = true;
	const writePolicyRaw = (writePolicyText || "").trim() || "passthrough";
	const writePolicy = ["passthrough", "eacces", "enoent"].includes(writePolicyRaw) ? writePolicyRaw : "passthrough";
	const writePolicyInput = document.querySelector(`input[name="writePolicy"][value="${writePolicy}"]`);
	if (writePolicyInput) writePolicyInput.checked = true;
	applyAllowSystemUidsToCheckboxes(allowSystemUidText);
	updateAllowSystemUidsState(scope);
	const allowPackageLines = linesFromText(allowPkgText);
	selectedPackages = new Set(allowPackageLines);
	allowUidText = linesFromText(allowUidTextRaw).join("\n");
	const uidInput = $("#denyUidsInput");
	if (uidInput) uidInput.value = allowUidText;
	const pkgText = configured === "allow" ? allowPkgText : "";
	const uidText = configured === "allow" ? allowUidTextRaw : "";
	updateScopeCopy(scope);
	$("#waitSecondsInput").value = parseWaitSeconds(waitText);

	lastSnapshot = {
		...lastSnapshot,
		targetText,
		hideText,
		globalTargetText,
		globalHideText,
		allowTargetText,
		allowHideText,
		scopeText,
		ruleModeText,
		migrationReportText,
		sysAppProfiles,
		pkgText,
		uidText,
		allowPkgText,
		allowUidText: allowUidTextRaw,
		allowSystemUidText,
		waitText,
		enableSyscallHooksText,
		syscallHooksText,
		autoSceneDebugfsText,
		sceneDebugfsPathsText,
		sceneDebugfsStateText,
		sceneDebugfsState: parseSceneDebugfsState(sceneDebugfsStateText),
		bootStateText,
		bootState: parseBootState(bootStateText),
		nowEpoch: Number.parseInt((nowText || "0").trim(), 10) || 0,
		moduleText,
		legacyModuleText,
		sysScopeText,
		sysDenyUids,
		sysResolvedCount,
		sysVfsHooksActive,
		sysPathmaskMissed,
		procguardConfText,
		procguardModuleText,
		procguardKoInfo,
		procguardHits,
		procguardMissed,
		procguardGid,
		clockguardConfText,
		clockguardActionModeText,
		clockguardDenyModeText,
		clockguardTargetCommsText,
		clockguardModuleText,
		clockguardKoInfo,
		clockguardHits,
		clockguardFrozenHits,
		clockguardFrozenSlots,
		clockguardMissed,
		clockguardHooked,
		clockguardHookBackend,
		clockguardRunningActionMode,
		clockguardRunningDenyMode,
		clockguardRunningComms,
		writePolicyText,
		koInfo,
		moduleFlags,
		legacyConfigInfo,
		loadFailCountText,
		loadFailReasonText,
		appProfilesText,
		appProfilesParsed,
	};

	renderApps();
	await Promise.all([
		refreshTargetProbe(),
		appDirectory?.reloadStored(),
		refreshClockguardHideSysfs(),
	]);
	if (seq !== configRefreshSeq) return;
	updateSummary(lastSnapshot);
	renderMigrationNotice(lastSnapshot);
	renderProcguard(lastSnapshot);
	renderClockguard(lastSnapshot);
	updateAutoSceneDebugfsStatus(lastSnapshot);
	updateHealthList();
	scheduleBootPolling(lastSnapshot.bootState);
}

function parseWaitSeconds(text) {
	const value = Number.parseInt(firstLine(text), 10);
	if (Number.isFinite(value) && value > 0) return value;
	return DEFAULT_WAIT_SECONDS;
}

// "PATHMASK_APP_PROFILES_SKIPPED <uid> <path>" lines of a profile apply, or
// "<uid> <path>" values of boot_state's profile_skipped.
function parseSkippedProfilePath(text) {
	const m = /^([0-9]+) (\/.*)$/.exec(String(text || ""));
	return m ? { uid: Number(m[1]), path: m[2] } : null;
}

function parseSkippedProfilePaths(output) {
	return String(output || "").split(/\r?\n/)
		.map(line => /^PATHMASK_APP_PROFILES_SKIPPED (.*)$/.exec(line)?.[1])
		.map(parseSkippedProfilePath)
		.filter(Boolean);
}

function parseBootState(text) {
	const out = { state: "", updated: 0, deadline: 0, detail: "", ruleMode: "",
		profileIgnored: 0, profileIgnoredFirst: "", profileSkipped: [], profileMissing: [] };
	if (!text) return out;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const idx = line.indexOf("=");
		if (idx <= 0) continue;
		const key = line.slice(0, idx);
		const value = line.slice(idx + 1);
		if (key === "state") out.state = value;
		else if (key === "updated") out.updated = Number.parseInt(value, 10) || 0;
		else if (key === "deadline") out.deadline = Number.parseInt(value, 10) || 0;
		else if (key === "detail") out.detail = value;
		else if (key === "rule_mode") out.ruleMode = value;
		else if (key === "profile_ignored") out.profileIgnored = Number.parseInt(value, 10) || 0;
		else if (key === "profile_ignored_first") out.profileIgnoredFirst = value;
		else if (key === "profile_skipped") {
			const item = parseSkippedProfilePath(value);
			if (item) out.profileSkipped.push(item);
		} else if (key === "profile_missing") {
			const item = parseSkippedProfilePath(value);
			if (item) out.profileMissing.push(item);
		}
	}
	return out;
}

function parseSceneDebugfsState(text) {
	const out = { enabled: 0, appliedEnabled: 0, status: "", packageStatus: "", count: 0, updated: 0, detail: "" };
	for (const rawLine of (text || "").split(/\r?\n/)) {
		const line = rawLine.trim();
		const idx = line.indexOf("=");
		if (idx <= 0) continue;
		const key = line.slice(0, idx);
		const value = line.slice(idx + 1);
		if (key === "enabled") out.enabled = Number.parseInt(value, 10) || 0;
		else if (key === "applied_enabled") out.appliedEnabled = Number.parseInt(value, 10) || 0;
		else if (key === "status") out.status = value;
		else if (key === "package_status") out.packageStatus = value;
		else if (key === "count") out.count = Number.parseInt(value, 10) || 0;
		else if (key === "updated") out.updated = Number.parseInt(value, 10) || 0;
		else if (key === "detail") out.detail = value;
	}
	return out;
}

function stopBootPolling() {
	if (bootPollHandle) {
		clearInterval(bootPollHandle);
		bootPollHandle = null;
	}
}

function scheduleBootPolling(bootState) {
	const bootWaiting = !!bootState && BOOT_WAITING_STATES.has(bootState.state);
	const sceneWaiting = SCENE_BACKGROUND_STATES.has(lastSnapshot.sceneDebugfsState?.status || "");
	if (!bootWaiting && !sceneWaiting) {
		stopBootPolling();
		return;
	}
	if (bootPollHandle) return;
	bootPollHandle = setInterval(() => {
		if (busy) return;
		Promise.all([
			readFile(files.bootState),
			readFile(files.sceneDebugfsState),
			readFile(files.sceneDebugfsPaths),
			safeExec(`grep '^${MODULE_NAME} ' /proc/modules || true`),
			safeExec(`date +%s 2>/dev/null || echo 0`),
		]).then(([text, sceneText, scenePathsText, moduleText, nowText]) => {
			const next = parseBootState(text);
			const nextScene = parseSceneDebugfsState(sceneText);
			const wasWaiting = lastSnapshot.bootState && BOOT_WAITING_STATES.has(lastSnapshot.bootState.state);
			const wasSceneWaiting = SCENE_BACKGROUND_STATES.has(lastSnapshot.sceneDebugfsState?.status || "");
			lastSnapshot.bootStateText = text;
			lastSnapshot.bootState = next;
			lastSnapshot.sceneDebugfsStateText = sceneText;
			lastSnapshot.sceneDebugfsState = nextScene;
			lastSnapshot.sceneDebugfsPathsText = scenePathsText;
			lastSnapshot.moduleText = moduleText;
			lastSnapshot.nowEpoch = Number.parseInt((nowText || "0").trim(), 10) || 0;
			updateSummary(lastSnapshot);
			updateAutoSceneDebugfsStatus(lastSnapshot);
			updateHealthList();
			const stillBootWaiting = BOOT_WAITING_STATES.has(next.state);
			const stillSceneWaiting = SCENE_BACKGROUND_STATES.has(nextScene.status);
			if (!stillBootWaiting && !stillSceneWaiting) {
				stopBootPolling();
				if (wasWaiting || wasSceneWaiting) {
					void refreshConfig().catch(() => {});
				}
			}
		}).catch(() => {});
	}, BOOT_POLL_INTERVAL_MS);
}

// Per-app rule warnings of a loaded module (boot_state profile_* lines).
function describeProfileLoadNotes(boot) {
	const notes = [];
	if (boot?.profileMissing?.length) {
		notes.push(t("加载时以下 {0} 条路径不存在，已跳过（等待超时或存储尚未挂载，可点热重载重试）：{1}", [
			boot.profileMissing.length,
			boot.profileMissing.map(item => `UID ${item.uid} ${item.path}`).join("；"),
		]));
	}
	if (boot?.profileSkipped?.length) {
		notes.push(t("内核无法解析以下 {0} 条路径，已跳过（对应应用本来就看不到它们）：{1}", [
			boot.profileSkipped.length,
			boot.profileSkipped.map(item => `UID ${item.uid} ${item.path}`).join("；"),
		]));
	}
	if (boot?.profileIgnored > 0) {
		notes.push(t("app_profiles.conf 中有 {0} 行被忽略，其余规则照常加载。{1}", [
			boot.profileIgnored,
			localizeProfileLine(boot.profileIgnoredFirst, true) || boot.profileIgnoredFirst,
		]));
	}
	return notes.join("\n");
}

function describeBootState(snapshot, moduleLoaded) {
	const boot = snapshot.bootState;
	if (!boot || !boot.state) return null;

	const now = snapshot.nowEpoch || Math.floor(Date.now() / 1000);
	const remaining = boot.deadline ? Math.max(0, boot.deadline - now) : 0;
	const detailSuffix = boot.detail ? `（${boot.detail}）` : "";

	switch (boot.state) {
		case "init":
			return moduleLoaded ? null : {
				level: "warn",
				title: t("开机服务正在准备"),
				body: t("service.sh 已开始执行，正在加载配置。"),
			};
		case "waiting-targets":
			return {
				level: "warn",
				title: t("正在等待隐藏路径出现"),
				body: remaining > 0
					? t(`还需等待最多 {0} 秒，超时仍不存在的路径会被跳过。{1}`, [remaining, detailSuffix])
					: t(`等待已超时，模块可能已跳过加载。{0}`, [detailSuffix]),
			};
		case "waiting-packages":
			return {
				level: "warn",
				title: t("正在等待包名解析为 UID"),
				body: remaining > 0
					? t(`还需等待最多 {0} 秒，超时未解析到 UID 会跳过加载。{1}`, [remaining, detailSuffix])
					: t(`等待已超时，模块可能已跳过加载。{0}`, [detailSuffix]),
			};
		case "loaded": {
			const notes = describeProfileLoadNotes(boot);
			return notes ? { level: "warn", title: t("逐应用规则已加载，部分内容被跳过"), body: notes } : null;
		}
		case "failed-app-profiles":
			return {
				level: "bad",
				title: t("逐应用规则未能加载"),
				body: boot.detail ? localizeAppProfileError(boot.detail) : t("service.sh 未提供详情。"),
			};
		case "already-loaded":
			return moduleLoaded ? null : {
				level: "warn",
				title: t("上次开机时模块已存在"),
				body: t("service.sh 检测到 pathmask 已被加载，跳过 insmod。"),
			};
		case "skipped-targets-missing":
			return {
				level: "warn",
				title: t("所有隐藏路径在等待结束时仍不存在"),
				body: t(`service.sh 跳过加载。可调大等待秒数或检查路径是否拼写正确。{0}`, [detailSuffix]),
			};
		case "skipped-no-uids": {
			const allowMode = (boot.detail || "").indexOf("allow mode") !== -1;
			return {
				level: "warn",
				title: allowMode ? t("allow 白名单未解析到任何 UID") : t("deny 模式下未解析到任何 UID"),
				body: t(`service.sh 跳过加载。检查包名是否拼写正确，或填写直接 UID。{0}`, [detailSuffix]),
			};
		}
		case "skipped-empty-targets":
			return {
				level: "bad",
				title: t("隐藏路径配置为空"),
				body: t(`service.sh 立即退出。{0}`, [detailSuffix]),
			};
		case "skipped-fail-guard":
			return {
				level: "bad",
				title: t("连续加载失败保护跳过加载"),
				body: t(`保存并热重载会重置保护并重试。{0}`, [detailSuffix]),
			};
		case "skipped-legacy-loaded":
			return {
				level: "warn",
				title: t("旧 nohello 模块占据内核"),
				body: t(`卸载旧模块后重启即可加载 PathMask。{0}`, [detailSuffix]),
			};
		case "failed-missing-ko":
			return {
				level: "bad",
				title: t("pathmask.ko 文件丢失"),
				body: t(`重新安装模块包。{0}`, [detailSuffix]),
			};
		case "failed-insmod":
			return {
				level: "bad",
				title: t("insmod 失败"),
				body: t(`查看内核日志找 vermagic / unknown symbol / module_layout 等原因。{0}`, [detailSuffix]),
			};
		case "failed-upgrade-migration":
			return {
				level: "bad",
				title: t("升级迁移失败"),
				body: t(`service.sh 未能自动迁移旧版规则，请重启或点击「应用所选模式」重试。{0}`, [detailSuffix]),
			};
		case "paused":
			return {
				level: "warn",
				title: t("WebUI 已暂停隐藏"),
				body: t("热重载或重启后会恢复加载。"),
			};
		default:
			return null;
	}
}

async function refreshTargetProbe(paths = savedRuleMode() === "deny" ? [] : linesFromText(lastSnapshot.targetText || "")) {
	if (!paths.length) {
		lastSnapshot.targetProbe = "";
		lastSnapshot.targetProbeHidden = false;
		lastSnapshot.targetResolvedCount = -1;
		return;
	}

	/*
	 * In global/allow scope, the module's own syscall hooks may intercept stat()
	 * for this WebUI shell. A direct `[ -e ]`
	 * probe would falsely report MISS for paths that the kernel actually
	 * resolved successfully, because that's exactly what global hiding
	 * does. Skip the stat probe and fall back to the kernel-side
	 * resolved_count parameter, which is set during insmod (before any
	 * hook is active) and is the ground truth.
	 *
	 * resolved_count tells us how many paths succeeded but not which
	 * ones, so we can only confidently mark them all OK when the count
	 * matches the configured list. When it's less, we surface a generic
	 * "kernel resolved N/M" so the UI no longer blames the wrong cause.
	 */
	const loaded = (lastSnapshot.moduleText || "").trim();
	const scope = runningRuleScope() || configuredRuleScope();
	if (loaded && (scope === "global" || scope === "allow")) {
		const resolved = Number.parseInt((lastSnapshot.sysResolvedCount || "").trim(), 10);
		if (Number.isFinite(resolved) && resolved >= 0) {
			lastSnapshot.targetProbe = paths.map((path) => (
				`HIDDEN ${path}`
			)).join("\n");
			lastSnapshot.targetProbeHidden = true;
			lastSnapshot.targetResolvedCount = resolved;
			return;
		}
	}
	lastSnapshot.targetProbeHidden = false;
	lastSnapshot.targetResolvedCount = -1;

	/*
	 * Build a probe per raw line. Three cases:
	 *   - literal `/foo/bar`       -> `[ -e /foo/bar ]`
	 *   - glob   `/dev/???/marker` -> emit a DYNAMIC marker; we don't
	 *                                expand from the WebUI because
	 *                                shell pathname expansion against
	 *                                /dev/<random> from an unrelated
	 *                                UID can interact poorly with
	 *                                selinux directory readability
	 *                                and produce confusing MISS
	 *                                verdicts. The kernel's
	 *                                resolved_count sysfs param is
	 *                                the source of truth.
	 *   - `dir:` prefix            -> strip prefix, then test the path
	 *                                that produces the parent the
	 *                                kernel will actually hide.
	 */
	const probes = paths.map((rawLine) => {
		const { path } = splitTargetLine(rawLine);
		const tag = shellQuote(rawLine);
		// Detect glob metas. We do *not* attempt to expand globs in
		// the WebUI: shell pathname expansion against /dev/<random>
		// from an unrelated UID can interact poorly with selinux
		// directory readability and produce confusing MISS verdicts.
		// The kernel knows what was resolved (resolved_count sysfs
		// param), so the UI surfaces glob lines verbatim with a
		// DYNAMIC marker and trusts the kernel side instead.
		if (path.indexOf("???") !== -1
		    || path.indexOf("*") !== -1
		    || path.indexOf("?") !== -1
		    || path.indexOf("[") !== -1) {
			return `echo DYNAMIC ${tag}`;
		}
		return `if [ -e ${shellQuote(path)} ]; then echo OK ${tag}; else echo MISS ${tag}; fi`;
	}).join("; ");
	lastSnapshot.targetProbe = await safeExec(probes);
}

async function validateConfig(options = {}) {
	const { throwOnError = false, requireModuleFile = false, stored = false } = options;
	const errors = [];
	const warnings = [];
	if (stored && savedRuleMode() === "deny") {
		const result = await probeExec(`sh ${shellQuote(files.service)} --check-app-profiles ${shellQuote(files.appProfiles)}`);
		if (!result.ok) errors.push(localizeAppProfileError((result.stderr || result.error || t("配置校验未通过")).trim()));
		else {
			for (const line of (result.stdout || "").split(/\r?\n/)) {
				if (/^app profiles: ignored line /.test(line)) warnings.push(localizeAppProfileError(line));
			}
		}
		return showValidation(errors, warnings, throwOnError);
	}
	const scope = stored ? configuredRuleScope() : ruleEditorScope();
	const paths = stored ? linesFromText(lastSnapshot.targetText || "") : collectPaths();
	const seenPaths = new Set();
	const directUids = scope === "global" ? [] : stored ? linesFromText(lastSnapshot.uidText || "") : activeDirectUids();
	const allowSystemUids = scope !== "allow" ? [] : stored
		? [...parseAllowSystemUidsText(lastSnapshot.allowSystemUidText || "")] : collectAllowSystemUids();
	const packages = stored ? linesFromText(lastSnapshot.pkgText || "") : [...selectedPackages].sort();
	const autoScene = stored ? parseBoolish(lastSnapshot.autoSceneDebugfsText, DEFAULT_AUTO_SCENE_DEBUGFS) : $("#autoSceneDebugfsInput").checked;
	if (!paths.length && !autoScene) errors.push(t("隐藏路径为空。"));

	for (const rawLine of paths) {
		const { path, group } = splitTargetLine(rawLine);
		if (!path.startsWith("/")) {
			errors.push(t(`隐藏路径必须是绝对路径：{0}`, [rawLine]));
		}
		if (rawLine.includes(",")) {
			errors.push(t(`隐藏路径不能包含英文逗号：{0}`, [rawLine]));
		}
		if (group && /[:\s]/.test(group)) {
			errors.push(t(`组名不能包含冒号或空白：{0}`, [rawLine]));
		}
		if (seenPaths.has(rawLine)) {
			warnings.push(t(`重复路径会被重复传入内核：{0}`, [rawLine]));
		}
		seenPaths.add(rawLine);
	}

	for (const uid of directUids) {
		if (!/^\d+$/.test(uid)) {
			errors.push(t(`UID 只能填写数字：{0}`, [uid]));
		}
	}

	const waitRaw = stored ? firstLine(lastSnapshot.waitText) : $("#waitSecondsInput").value.trim();
	if (!waitRaw) {
		warnings.push(t(`等待秒数为空，将使用默认值 {0}。`, [DEFAULT_WAIT_SECONDS]));
	} else if (!/^\d+$/.test(waitRaw)) {
		errors.push(t(`等待秒数只能填写正整数：{0}`, [waitRaw]));
	} else {
		const waitNum = Number.parseInt(waitRaw, 10);
		if (waitNum <= 0) {
			errors.push(t("等待秒数必须大于 0。"));
		} else if (waitNum > 600) {
			warnings.push(t(`等待秒数较大（{0}s），开机加载会变慢。`, [waitNum]));
		}
	}

	if ((scope === "deny" || scope === "allow") && packages.length === 0 && directUids.length === 0 && allowSystemUids.length === 0) {
		const listName = scope === "allow" ? t("白名单") : t("黑名单");
		errors.push(t(`{0}模式下至少需要选择一个包名、填写一个 UID，或勾选系统 UID 放行。`, [listName]));
	}

	if (requireModuleFile && ((lastSnapshot.koInfo || "").includes("missing") ||
	    (lastSnapshot.koInfo || "").includes("No such file"))) {
		errors.push(t(`模块文件不存在：{0}`, [files.ko]));
	}

	const needsPkgProbe = (scope === "deny" || scope === "allow") && packages.length > 0;
	const [, packageProbe] = await Promise.all([
		refreshTargetProbe(paths),
		needsPkgProbe ? safeExec(`
for p in ${packages.map(shellQuote).join(" ")}; do
	if [ -f /data/system/packages.list ] && grep -q "^$p " /data/system/packages.list 2>/dev/null; then
		echo "OK $p"
	else
		echo "MISS $p"
	fi
done
true
`) : Promise.resolve(""),
	]);
	if (lastSnapshot.targetProbeHidden) {
		const resolved = Number.isFinite(lastSnapshot.targetResolvedCount) ? lastSnapshot.targetResolvedCount : -1;
		if (resolved >= 0 && resolved < paths.length) {
			warnings.push(t(`内核仅解析了 {0}/{1} 条路径（当前模式下 stat 会被自身拦截，跳过用户态校验）。`, [resolved, paths.length]));
		}
	} else {
		const probeLines = linesFromText(lastSnapshot.targetProbe || "");
		const missLines = probeLines.filter((line) => line.startsWith("MISS "));
		if (paths.length && missLines.length === paths.length) {
			warnings.push(t("当前所有隐藏路径都不存在，service.sh 会等待后跳过加载。"));
		} else if (missLines.length) {
			warnings.push(t(`{0} 条隐藏路径当前不存在，内核加载时会跳过这些路径。`, [missLines.length]));
		}
	}

	if (needsPkgProbe) {
		const packageProbeLines = linesFromText(packageProbe);
		const missingPackages = packageProbeLines.filter((line) => line.startsWith("MISS "));
		if (missingPackages.length === packages.length && directUids.length === 0 && allowSystemUids.length === 0) {
			warnings.push(t("当前选择的包名可能都无法解析 UID，开机服务可能会跳过加载。"));
		} else if (missingPackages.length) {
			warnings.push(t(`{0} 个包名当前未在 packages.list 中找到。`, [missingPackages.length]));
		}
	}

	return showValidation(errors, warnings, throwOnError);
}

function showValidation(errors, warnings, throwOnError) {
	const ok = errors.length || warnings.length ? [] : [t("配置校验通过。")];
	lastValidation = { errors, warnings, ok };
	updateHealthList();

	if (errors.length) {
		statusText.textContent = t("配置校验未通过");
		showToast(t(`配置有 {0} 个错误`, [errors.length]));
		if (throwOnError) throw new Error(errors[0]);
		return false;
	}

	statusText.textContent = warnings.length ? t("配置校验有警告") : t("配置校验通过");
	showToast(warnings.length ? t(`校验完成：{0} 个警告`, [warnings.length]) : t("配置校验通过"));
	return true;
}

async function saveConfig() {
	const editor = activePage;
	if (editor !== "config" && editor !== "general") return;
	const entries = readConfigurationEdits();
	const pending = editor === "config" && ruleScopeDraft && ruleScopeDraft !== savedRuleMode();
	if (editor !== "general") await validateConfig({ throwOnError: true });
	await persistConfiguration(entries);
	await refreshConfig();
	const message = pending ? t("已保存配置；切换模式请返回主页。") : t("已保存，重启后生效");
	statusText.textContent = message;
	showToast(message);
}

/*
 * Keys, not pre-translated strings. A module-level `t()` call freezes
 * each label in whatever language was active when app.js was parsed, so
 * a user who switched to English still got a toast reading
 * "Write policy switched to 跟随原厂". Translate at the point of use.
 */
const WRITE_POLICY_LABEL_KEYS = {
	passthrough: "跟随原厂",
	eacces: "伪装不存在",
	enoent: "旧版行为",
};

function writePolicyLabel(value) {
	const key = WRITE_POLICY_LABEL_KEYS[value];
	return key ? t(key) : value;
}

// Snapshot the visible editor before any asynchronous validation or writes.
function readConfigurationEdits() {
	if (activePage === "general") {
		const wait = $("#waitSecondsInput").value.trim();
		if (wait && (!/^\d+$/.test(wait) || Number(wait) <= 0)) throw new Error(t("等待秒数必须大于 0。"));
		return [
			[files.enableSyscallHooks, [$("#enableSyscallHooksInput").checked ? "1" : "0"]],
			[files.syscallHooks, [collectSyscallHooks().join(",")]],
			[files.waitSeconds, [String(currentWaitSeconds())]],
		];
	}
	const scope = ruleEditorScope();
	syncActiveSharedEditor();
	syncActiveUidText();
	// Each mode writes only its own independent config files.
	// auto_scene_debugfs.conf is owned by the Protection settings page.
	if (scope === "allow") {
		return [
			[files.allowTargets, modePaths.allow],
			[files.allowHideDirents, [modeHideDirents.allow ? "1" : "0"]],
			[files.allowPackages, sortedAllowPackages()],
			[files.allowUids, linesFromText(allowUidText || "")],
			[files.allowSystemUids, collectAllowSystemUids()],
		];
	}
	return [
		[files.globalTargets, modePaths.global],
		[files.globalHideDirents, [modeHideDirents.global ? "1" : "0"]],
	];
}

async function persistConfiguration(entries) {
	await Promise.all(entries.map(([path, values]) => writeLines(path, values)));
}

// Shell helpers for the reload lock shared with scene-debugfs-watch.sh. The
// owner writes its pid so a lock left by a killed shell (manager closed,
// SIGKILL) can be reclaimed instead of blocking every reload until reboot.
function reloadLockShell() {
	return `lock=${shellQuote(RELOAD_LOCK)}
reload_lock_held=0
reload_lock_owner_alive() {
	owner=$(cat "$lock/pid" 2>/dev/null) || owner=''
	case "$owner" in ''|*[!0-9]*) return 1 ;; esac
	kill -0 "$owner" 2>/dev/null
}
take_reload_lock() {
	# A transient holder (typically the Scene watcher) is waited out for a
	# few seconds instead of failing instantly, so a quick background reload
	# does not surface as a generic error. A dead owner is still reclaimed at
	# once, and a live owner that never releases still fails -- never loops
	# forever.
	waited=0
	while :; do
		if mkdir "$lock" 2>/dev/null; then
			reload_lock_held=1
			printf '%s\\n' "$$" > "$lock/pid" || { drop_reload_lock; return 1; }
			return 0
		fi
		[ -d "$lock" ] && [ ! -L "$lock" ] || return 1
		if reload_lock_owner_alive; then
			[ "$waited" -lt 5 ] || return 1
			waited=$((waited + 1))
			sleep 1
			continue
		fi
		# No live owner: give a fresh owner a moment to record its pid
		# after mkdir, then reclaim the lock if it is still ownerless.
		sleep 1
		reload_lock_owner_alive && continue
		rm -f "$lock/pid" 2>/dev/null
		rmdir "$lock" 2>/dev/null || return 1
	done
}
drop_reload_lock() {
	[ "$reload_lock_held" = 1 ] || return 0
	rm -f "$lock/pid" 2>/dev/null
	rmdir "$lock" 2>/dev/null
	reload_lock_held=0
}`;
}

// Mode trials and profile commits already own this lock. Other reloads and
// pause take it here so a late background reload can't undo the action.
// Always isolate inside a subshell: KernelSU/libsu executes commands in a
// persistent root shell, so a top-level `exit` would kill the shell session
// and a top-level `trap ... EXIT` would never run until the shell died.
function withReloadLock(command) {
	return `(
mkdir -p ${shellQuote(CONFIGDIR)} || exit 30
${reloadLockShell()}
trap 'drop_reload_lock || true' EXIT
take_reload_lock || exit 30
${command}
)`;
}

function reloadCommand() {
	return `rm -f ${shellQuote(files.sceneDebugfsWatchStop)} ${shellQuote(files.failCount)} ${shellQuote(files.failReason)} 2>/dev/null || true
if grep -q '^${MODULE_NAME} ' /proc/modules 2>/dev/null; then rmmod ${MODULE_NAME} || exit 20; fi
if grep -q '^${MODULE_NAME} ' /proc/modules 2>/dev/null; then exit 21; fi
PATHMASK_REQUIRE_RELOAD_RECEIPT=1 PATHMASK_RESET_FAIL_GUARD=1 PATHMASK_IGNORE_FAIL_GUARD=1 PATHMASK_INITIAL_DELAY_SECONDS=0 PATHMASK_WAIT_SECONDS=5 sh ${shellQuote(files.service)}
rc=$?
dmesg | grep -Ei 'pathmask|procguard|clockguard|nohello|unknown symbol|invalid module|exec format|module_layout' | tail -n 30
exit "$rc"`;
}

async function snapshotConfigEntries(entries) {
	const contents = await Promise.all(entries.map(([path]) => readFile(path)));
	return entries.map(([path], index) => [path, linesFromText(contents[index] || "")]);
}

async function reloadSavedSettings(options = {}) {
	const { rollbackEntries = null } = options;
	let output = "";
	let failed = false;
	try {
		output = await execShell(withReloadLock(reloadCommand()));
	} catch (error) {
		failed = true;
		const detail = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join("\n");
		if (detail) setLogContent("kernel", detail);
	}
	if (!failed) {
		setLogContent("kernel", output);
		await refreshConfig();
		const receipts = linesFromText(output);
		const unloaded = !lastSnapshot.moduleText?.trim();
		if (receipts.includes("PATHMASK_RELOAD_OK empty-blacklist") && unloaded) return "empty";
		// Only Scene's late mount is configured and the watcher will load it.
		if (receipts.includes("PATHMASK_RELOAD_OK scene-pending") && unloaded) return "scene-pending";
		if (receipts.includes("PATHMASK_RELOAD_OK active") && !unloaded) return "active";
	}
	if (rollbackEntries) {
		try {
			await persistConfiguration(rollbackEntries);
			const rbOut = await execShell(withReloadLock(reloadCommand()));
			const rbReceipts = linesFromText(rbOut);
			const rbOk = rbReceipts.includes("PATHMASK_RELOAD_OK active")
				|| rbReceipts.includes("PATHMASK_RELOAD_OK empty-blacklist")
				|| rbReceipts.includes("PATHMASK_RELOAD_OK scene-pending");
			await refreshConfig().catch(() => {});
			if (rbOk) throw new Error(t("热重载失败，已自动回滚到上一份配置。"));
		} catch (rbError) {
			if (rbError.message === t("热重载失败，已自动回滚到上一份配置。")) throw rbError;
			await refreshConfig().catch(() => {});
			throw new Error(t("热重载失败且回滚未确认，请查看诊断。"));
		}
		throw new Error(t("热重载失败且回滚未确认，请查看诊断。"));
	}
	await refreshConfig().catch(() => {});
	throw new Error(t("热重载未确认生效，请查看诊断。"));
}

async function applyRuleMode() {
	const mode = currentScope();
	if (mode === "deny" && !appDirectory) throw new Error(t("新版配置资源不可用，当前模式未更改。"));
	const legacyFallback = !savedRuleMode() && mode === configuredRuleScope();
	const reload = reloadCommand();
	const service = shellQuote(files.service);
	// Modes are decoupled: switching mode trial-loads that mode's own config
	// and updates rule_mode.conf only after receiving PATHMASK_RULE_MODE_OK.
	const script = `(
umask 077
mkdir -p ${shellQuote(CONFIGDIR)} || exit 30
cfg=${shellQuote(files.ruleMode)}
if [ -e "$cfg" ] || [ -L "$cfg" ]; then
	[ -f "$cfg" ] && [ ! -L "$cfg" ] || exit 30
fi
${reloadLockShell()}
stage=''
finish() {
	[ -z "$stage" ] || rm -f "$stage"
	drop_reload_lock || true
}
trap finish EXIT
take_reload_lock || exit 30
stage=$(mktemp ${shellQuote(CONFIGDIR + "/.rule-mode.XXXXXX")}) || exit 30
mode=${shellQuote(mode)}
printf '%s\n' "$mode" > "$stage" || exit 30
chmod 0600 "$stage" || exit 30
if [ "$mode" = deny ]; then
	# Skip user-space [ -e ] before rmmod: an active Global (or root-hidden
	# Allowlist) mode hides configured paths from UID 0 itself. The kernel
	# verifies real path existence after unloading the previous module.
	sh ${service} --check-app-profiles --no-path-check ${shellQuote(files.appProfiles)} || exit 31
else
	# Fail fast before rmmod if the target shared-path mode has no paths
	# configured (and Scene auto-discovery is off), leaving the active mode intact.
	tfile=${shellQuote(mode === "global" ? files.globalTargets : files.allowTargets)}
	auto_scene=$(head -n 1 ${shellQuote(files.autoSceneDebugfs)} 2>/dev/null | tr -d '\\r ')
	case "$auto_scene" in 1|true|True|yes|Yes|on|On) auto_scene=1 ;; *) auto_scene=0 ;; esac
	has_targets=0
	if grep -Eq '^[[:space:]]*[^#[:space:]]' "$tfile" 2>/dev/null; then
		has_targets=1
	elif [ ${legacyFallback ? "1" : "0"} = 1 ] && [ ! -e "$tfile" ] && grep -Eq '^[[:space:]]*[^#[:space:]]' ${shellQuote(files.targets)} 2>/dev/null; then
		has_targets=1
	fi
	if [ "$auto_scene" != 1 ] && [ "$has_targets" != 1 ]; then
		printf '%s\\n' RULE_MODE_EMPTY_TARGETS >&2
		exit 35
	fi
fi
recover() {
	if ( ${reload} ) >/dev/null 2>&1; then
		printf '%s\\n' RULE_MODE_UNCONFIRMED >&2
		exit 32
	fi
	printf '%s\\n' RULE_MODE_ROLLBACK_UNCONFIRMED >&2
	exit 33
}
output=$(
	export PATHMASK_RULE_MODE_REQUEST="$mode"
	${reload}
) || recover
printf '%s\\n' "$output" | grep -Fxq "PATHMASK_RULE_MODE_OK $mode" || recover
mv "$stage" "$cfg" || recover
printf '%s\\n' "$output"
)`;
	let output;
	try {
		output = await execShell(script);
	} catch (error) {
		await refreshConfig().catch(() => {});
		// KernelSU WebView bridges may collapse non-zero exit codes (e.g. to 1)
		// or pass errno as a string, so match stderr sentinels as well as errno.
		const code = Number(error.errno);
		const detail = `${error.stderr || ""}\n${error.message || ""}`;
		if (code === 35 || detail.includes("RULE_MODE_EMPTY_TARGETS"))
			throw new Error(t("「{0}」模式尚未配置隐藏路径，请先到「配置」页添加并保存。", [scopeLabel(mode)]));
		if (code === 33 || detail.includes("RULE_MODE_ROLLBACK_UNCONFIRMED"))
			throw new Error(t("模式切换失败，上一模式的运行状态也未确认。"));
		if (code === 32 || detail.includes("RULE_MODE_UNCONFIRMED"))
			throw new Error(t("未能确认模式切换；保留已保存模式。"));
		throw error;
	}
	if (!linesFromText(output).includes("PATHMASK_RULE_MODE_OK " + mode))
		throw new Error(t("未能确认模式切换；保留已保存模式。"));
	ruleScopeDraft = "";
	setLogContent("kernel", output);
	await refreshConfig();
	showToast(t("已应用「{0}」模式。", [scopeLabel(mode)]));
}

// Summarize the PATHMASK_MIGRATION report written by a one-time v2.8.x upgrade:
// what moved into per-app profiles and what was skipped or capped.
function migrationSummary(output) {
	const rows = linesFromText(output)
		.filter(line => line.startsWith("PATHMASK_MIGRATION "))
		.map(line => line.slice("PATHMASK_MIGRATION ".length));
	const pick = kind => rows.filter(row => row === kind || row.startsWith(kind + " "))
		.map(row => row.slice(kind.length + 1));
	const newApps = pick("app-new");
	const mergedApps = pick("app-merged").filter(row => !/ 0$/.test(row));
	const disabledApps = pick("app-disabled").filter(row => !/ 0$/.test(row));
	const cappedApps = pick("app-capped");
	const migratedPaths = pick("path");
	const skippedPaths = [...pick("skip-dynamic"), ...pick("skip-invalid"), ...pick("skip-pattern")];
	const missingPaths = pick("skip-missing");
	const skippedPackages = pick("skip-package");
	const skippedUids = pick("skip-uid");
	// "shared-uid <pkg> <uid>": a sharedUserId package became a UID rule.
	const sharedUidApps = pick("shared-uid").map((row) => {
		const [pkg, uid] = row.split(" ");
		return uid ? `${pkg} → UID ${uid}` : row;
	});
	const parts = [];
	const appCount = newApps.length + mergedApps.length + disabledApps.length;
	if (appCount) parts.push(t("已将旧版黑名单的 {0} 条共享路径迁移到 {1} 个应用。", [migratedPaths.length, appCount]));
	else if (pick("app-nopath").length) parts.push(t("旧版黑名单没有可迁移的路径，未创建应用配置。"));
	if (disabledApps.length) parts.push(t("{0} 个已停用的应用配置保持停用。", [disabledApps.length]));
	if (cappedApps.length) parts.push(t("{0} 个应用因超过 256 条路径上限已停用保留，可在配置页调整。", [cappedApps.length]));
	if (sharedUidApps.length) parts.push(t("{0} 个共享 UID 的应用已改为 UID 规则。", [sharedUidApps.length]));
	const skipped = [];
	if (skippedPaths.length) skipped.push(t("{0} 条动态或无效路径", [skippedPaths.length]));
	if (missingPaths.length) skipped.push(t("{0} 条当前不存在的路径", [missingPaths.length]));
	if (skippedPackages.length) skipped.push(t("{0} 个未安装或无法解析的应用", [skippedPackages.length]));
	if (skippedUids.length) skipped.push(t("{0} 个无法解析的 UID", [skippedUids.length]));
	if (skipped.length) parts.push(t("已跳过：{0}。", [skipped.join(t("、"))]));
	const details = [];
	const list = items => items.slice(0, 6).join(", ") + (items.length > 6 ? " …" : "");
	const appNameOf = row => {
		const parts = row.split(" ");
		return parts[0] === "uid" && parts[1] ? "UID " + parts[1] : (parts[1] || row);
	};
	if (cappedApps.length) details.push(t("已停用保留的应用：{0}", [list(cappedApps.map(appNameOf))]));
	if (sharedUidApps.length) details.push(t("改为 UID 规则的应用：{0}", [list(sharedUidApps)]));
	if (skippedPaths.length) details.push(t("未迁移的路径：{0}", [list(skippedPaths)]));
	if (missingPaths.length) details.push(t("不存在的路径：{0}", [list(missingPaths)]));
	if (skippedPackages.length) details.push(t("未迁移的应用：{0}", [list(skippedPackages)]));
	if (skippedUids.length) details.push(t("未解析的 UID：{0}", [list(skippedUids)]));
	return { text: parts.join(" "), detail: details.join("；") };
}

// write_op_policy is an insmod parameter fed by service.sh from the
// persistent conf, so switching it requires a full module reload.
async function applyWritePolicy() {
	const checked = document.querySelector('input[name="writePolicy"]:checked');
	const value = checked ? checked.value : "passthrough";
	await writeLines(files.writeOpPolicy, [value]);
	statusText.textContent = t("正在应用写入伪装策略...");
	const result = await reloadSavedSettings();
	showToast(result === "empty" ? t("没有启用的应用路径，黑名单不会对任何应用生效。")
		: result === "scene-pending" ? t("热重载完成，后台继续等待 Scene 启动")
			: t(`写入伪装已切换为「{0}」`, [writePolicyLabel(value)]));
}

// auto_scene_debugfs is a device-level protection setting applied from the
// settings page. Like the write policy it persists to its conf and takes
// effect through a hot reload of the saved settings.
async function applyAutoSceneDebugfs() {
	const enabled = $("#autoSceneDebugfsInput").checked;
	await writeLines(files.autoSceneDebugfs, [enabled ? "1" : "0"]);
	statusText.textContent = t("正在应用 Scene 自动识别...");
	const result = await reloadSavedSettings();
	if (result === "empty") {
		showToast(t("没有启用的应用路径，黑名单不会对任何应用生效。"));
		return;
	}
	if (result === "scene-pending") {
		showToast(t("热重载完成，后台继续等待 Scene 启动"));
		return;
	}
	if (!enabled) {
		showToast(t("已关闭 Scene 自动识别"));
		return;
	}
	const sceneState = lastSnapshot.sceneDebugfsState || {};
	if (sceneState.status === "no-package") {
		showToast(t("热重载完成；未安装 Scene，已跳过自动识别"));
	} else if (sceneState.status === "late-watching") {
		showToast(t("热重载完成，后台继续等待 Scene 启动"));
	} else if (sceneState.status !== "found" && sceneState.status !== "late-found") {
		showToast(t("热重载完成，但当前未识别到 Scene debugfs"));
	} else {
		showToast(t("热重载完成"));
	}
}

async function reloadModule() {
	const editor = activePage;
	let rollbackEntries = null;
	if (editor === "config" || editor === "general") {
		const entries = readConfigurationEdits();
		if (editor !== "general") await validateConfig({ throwOnError: true, requireModuleFile: true });
		const prevEntries = await snapshotConfigEntries(entries);
		const defaultLinesFor = (path) => {
			if (path === files.globalHideDirents || path === files.allowHideDirents || path === files.enableSyscallHooks) return ["1"];
			if (path === files.syscallHooks) return [DEFAULT_SYSCALL_HOOKS.join(",")];
			if (path === files.waitSeconds) return [String(DEFAULT_WAIT_SECONDS)];
			if (path === files.allowSystemUids) return DEFAULT_ALLOW_SYSTEM_UIDS;
			return [];
		};
		const changed = prevEntries.some(([path, prevLines], i) => {
			const effectivePrev = prevLines.length ? prevLines : defaultLinesFor(path);
			const nextLines = entries[i][1];
			return effectivePrev.length !== nextLines.length || effectivePrev.some((line, j) => line !== nextLines[j]);
		});
		if (changed) rollbackEntries = prevEntries;
		await persistConfiguration(entries);
	}
	// Only an explicit choice switches modes. Without a saved mode the
	// displayed scope is derived from legacy scope_mode.conf, and applying it
	// would silently move an upgraded install onto per-app-only blacklist rules.
	if ((editor === "config" || editor === "home") && ruleScopeDraft && ruleScopeDraft !== savedRuleMode()) {
		await applyRuleMode();
		return;
	}
	statusText.textContent = t("正在热重载...");
	const result = await reloadSavedSettings({ rollbackEntries });
	if (result === "empty") {
		showToast(t("没有启用的应用路径，黑名单不会对任何应用生效。"));
		return;
	}
	const sceneState = lastSnapshot.sceneDebugfsState || {};
	const sceneRequested = savedRuleMode() !== "deny" && $("#autoSceneDebugfsInput").checked;
	if (sceneRequested && sceneState.status === "no-package") {
		showToast(t("热重载完成；未安装 Scene，已跳过自动识别"));
	} else if (sceneRequested && sceneState.status === "late-watching") {
		showToast(t("热重载完成，后台继续等待 Scene 启动"));
	} else if (sceneRequested && sceneState.status !== "found" && sceneState.status !== "late-found") {
		showToast(t("热重载完成，但当前未识别到 Scene debugfs"));
	} else {
		showToast(t("热重载完成"));
	}
}

async function pauseHiding() {
	await execShell(withReloadLock(`touch ${shellQuote(files.sceneDebugfsWatchStop)} || exit 20
if grep -q '^${MODULE_NAME} ' /proc/modules 2>/dev/null; then
	rmmod ${MODULE_NAME} || exit 20
fi
if grep -q '^${MODULE_NAME} ' /proc/modules 2>/dev/null; then exit 21; fi
printf 'state=paused\nupdated=%s\ndetail=paused via WebUI\n' "$(date +%s 2>/dev/null || echo 0)" > ${shellQuote(files.bootState)}`));
	await refreshConfig();
	statusText.textContent = t("隐藏已暂停，热重载可恢复");
	showToast(t("隐藏已暂停"));
}

async function resumeHiding() {
	statusText.textContent = t("正在恢复隐藏...");
	const result = await reloadSavedSettings();
	showToast(result === "empty" ? t("没有启用的应用路径，黑名单不会对任何应用生效。")
		: result === "scene-pending" ? t("热重载完成，后台继续等待 Scene 启动")
			: t("隐藏已恢复"));
}

function snapshotConfBackupShell() {
	return `bdir=${shellQuote(files.resetBackupDir)}
umask 077
rm -rf "$bdir" 2>/dev/null || true
mkdir -p "$bdir" || exit 1
chmod 0700 "$bdir" 2>/dev/null || true
for f in ${shellQuote(CONFIGDIR)}/*.conf; do
	[ -f "$f" ] && [ ! -L "$f" ] && cp "$f" "$bdir/" || true
done`;
}

async function confirmAndRestoreDefaults() {
	const profileInfo = await readAppProfileConfig().catch(() => null);
	const profileCount = profileInfo ? profileInfo.profiles.size : 0;
	const globalCount = modePaths.global.length;
	const allowPathCount = modePaths.allow.length;
	const allowAppCount = selectedPackages.size + linesFromText(allowUidText || "").length;
	const choice = await openConfirmDialog({
		title: t("确定恢复默认配置？"),
		message: t("将清空黑名单（{0} 个应用/UID）、全局（{1} 条路径）和白名单（{2} 条路径、{3} 个应用）配置；重置前会自动备份，可随时撤销。", [profileCount, globalCount, allowPathCount, allowAppCount]),
		actions: [
			{ id: "confirm", label: t("确认恢复"), cls: "primary" },
			{ id: "cancel", label: t("取消"), cls: "textButton" },
		],
	});
	if (choice !== "confirm") return;
	await runAction(t("正在恢复默认配置..."), restoreDefaults).catch(() => {});
}

async function restoreDefaults() {
	await execShell(snapshotConfBackupShell());
	await Promise.all([
		writeLines(files.globalTargets, []),
		writeLines(files.globalHideDirents, ["1"]),
		writeLines(files.allowTargets, []),
		writeLines(files.allowHideDirents, ["1"]),
		writeLines(files.enableSyscallHooks, ["1"]),
		writeLines(files.syscallHooks, [DEFAULT_SYSCALL_HOOKS.join(",")]),
		writeLines(files.autoSceneDebugfs, [DEFAULT_AUTO_SCENE_DEBUGFS ? "1" : "0"]),
		writeLines(files.allowPackages, []),
		writeLines(files.allowUids, []),
		writeLines(files.allowSystemUids, DEFAULT_ALLOW_SYSTEM_UIDS),
		writeLines(files.waitSeconds, [String(DEFAULT_WAIT_SECONDS)]),
		writeLines(files.ruleMode, ["deny"]),
		writeLines(files.appProfiles, []),
		execShell(`rm -f ${shellQuote(files.migrationReport)} ${shellQuote(CONFIGDIR)}/.migrated-* 2>/dev/null || true`),
	]);
	ruleScopeDraft = "";
	await refreshConfig();
	showToast(t("已恢复默认配置（已自动备份，可点「撤销上次恢复」还原）"));
}

async function undoLastReset() {
	const restored = await execShell(`bdir=${shellQuote(files.resetBackupDir)}
if [ ! -d "$bdir" ]; then echo MISSING; exit 0; fi
mkdir -p ${shellQuote(CONFIGDIR)} || exit 1
for f in "$bdir"/*.conf; do
	[ -f "$f" ] && cp "$f" ${shellQuote(CONFIGDIR)}/ || true
done
rm -rf "$bdir" 2>/dev/null || true
echo OK`);
	if (restored.trim() === "MISSING") {
		showToast(t("没有找到可还原的备份。"));
		await refreshConfig();
		return;
	}
	ruleScopeDraft = "";
	await refreshConfig();
	showToast(t("已还原上次恢复前的配置。"));
}

async function probePathStatusMap(rawPaths) {
	const map = new Map();
	const codec = window.PathMaskProfileDrafts;
	const unique = [...new Set((rawPaths || []).map(p => String(p || "").trim()).filter(Boolean))];
	if (!unique.length) return map;
	const lines = unique.map(raw => {
		const inner = codec ? codec.stripPathPrefixes(raw) : raw;
		const pattern = inner.replace(/\?\?\?/g, "*");
		const isGlob = /[*?[]/.test(pattern);
		const qRaw = shellQuote(raw);
		if (isGlob) {
			return `c=0; set +f; for m in ${pattern}; do [ -e "$m" ] && c=$((c + 1)); done; set -f; if [ "$c" -gt 0 ]; then printf 'GLOB_HIT\\t%s\\t%s\\n' ${qRaw} "$c"; else printf 'GLOB_EMPTY\\t%s\\n' ${qRaw}; fi`;
		}
		return `if [ -e ${shellQuote(inner)} ]; then printf 'OK\\t%s\\n' ${qRaw}; else printf 'MISS\\t%s\\n' ${qRaw}; fi`;
	});
	const out = await safeExec(`#PM_PROFILE_PROBE\n${lines.join("\n")}`);
	for (const line of (out || "").split(/\r?\n/)) {
		const parts = line.split("\t");
		if (parts[0] === "OK" && parts[1]) map.set(parts[1], { status: "ok" });
		else if (parts[0] === "MISS" && parts[1]) map.set(parts[1], { status: "miss" });
		else if (parts[0] === "GLOB_HIT" && parts[1]) map.set(parts[1], { status: "glob-hit", count: Number(parts[2]) || 1 });
		else if (parts[0] === "GLOB_EMPTY" && parts[1]) map.set(parts[1], { status: "glob-empty" });
	}
	return map;
}

async function writeEncodedAppProfiles(text) {
	const prefix = CONFIGDIR + "/.profile-write.";
	const work = (await execShell(`umask 077; mkdir -p ${shellQuote(CONFIGDIR)} && mktemp -d ${shellQuote(prefix + "XXXXXX")}`)).trim();
	if (!work.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(work.slice(prefix.length)))
		throw new Error(t("无法创建规则暂存文件。"));
	const candidate = work + "/candidate";
	const cleanup = `rm -f ${shellQuote(candidate)}; rmdir ${shellQuote(work)} 2>/dev/null`;
	try {
		await execShell(`umask 077; : > ${shellQuote(candidate)}`);
		const lines = text.match(/[^\n]*\n/g) || [];
		for (let i = 0; i < lines.length; i += 24) {
			const chunk = lines.slice(i, i + 24).join("");
			await execShell(`printf '%s' ${shellQuote(chunk)} >> ${shellQuote(candidate)}`);
		}
		await execShell(`chmod 0600 ${shellQuote(candidate)} && mv ${shellQuote(candidate)} ${shellQuote(files.appProfiles)} && rmdir ${shellQuote(work)} 2>/dev/null || true`);
	} catch (error) {
		await execShell(cleanup).catch(() => {});
		throw error;
	}
}

async function pruneStaleConfigs() {
	const codec = window.PathMaskProfileDrafts;
	const profileInfo = await readAppProfileConfig().catch(() => null);
	const loaded = !!(lastSnapshot.moduleText || "").trim();
	const runningScope = loaded ? runningRuleScope() : "";
	const skipGlobalPaths = runningScope === "global";
	const exemptUids = (lastSnapshot.sysDenyUids || "").split(",").map(s => s.trim()).filter(Boolean);
	const skipAllowPaths = runningScope === "allow" && !exemptUids.includes("0");

	const usersToQuery = new Set();
	if (profileInfo) {
		for (const key of profileInfo.profiles.keys()) {
			const m = /^(0|[1-9][0-9]*):.+$/.exec(key);
			if (m) usersToQuery.add(Number(m[1]));
		}
	}
	const allowPkgs = sortedAllowPackages();
	if (allowPkgs.length) usersToQuery.add(0);

	const literalPaths = new Set();
	if (profileInfo && codec) {
		for (const rule of profileInfo.profiles.values()) {
			for (const p of rule.paths) if (!codec.isDynamicPath(p)) literalPaths.add(p);
		}
	}
	if (!skipGlobalPaths && codec) {
		for (const p of modePaths.global) if (!codec.isDynamicPath(p)) literalPaths.add(p);
	}
	if (!skipAllowPaths && codec) {
		for (const p of modePaths.allow) if (!codec.isDynamicPath(p)) literalPaths.add(p);
	}

	const userList = [...usersToQuery];
	const [pathStatus, ...pkgOutputs] = await Promise.all([
		probePathStatusMap([...literalPaths]),
		...userList.map(u => safeExec(
			`(cmd package list packages --user ${u} -U 2>/dev/null < /dev/null || pm list packages --user ${u} -U 2>/dev/null < /dev/null)` +
			(u === 0 ? ` | { grep '^package:' || awk '{ print "package:" $1 }' /data/system/packages.list 2>/dev/null || true; }` : "")
		)),
	]);

	const installedByUser = new Map();
	userList.forEach((u, idx) => {
		const pkgs = new Set();
		for (const line of (pkgOutputs[idx] || "").split(/\r?\n/)) {
			const m = /^package:([A-Za-z0-9_.]+)/.exec(line.trim());
			if (m) pkgs.add(m[1]);
		}
		if (pkgs.size > 0) installedByUser.set(u, pkgs);
	});

	const items = [];
	let removedApps = 0;
	let removedPaths = 0;
	const prunedProfiles = new Map();
	let profilesChanged = false;
	if (profileInfo && codec) {
		for (const [key, rule] of profileInfo.profiles) {
			const appMatch = /^(0|[1-9][0-9]*):(.+)$/.exec(key);
			if (appMatch) {
				const uidUser = Number(appMatch[1]);
				const pkg = appMatch[2];
				const installed = installedByUser.get(uidUser);
				if (installed && !installed.has(pkg)) {
					removedApps += 1;
					profilesChanged = true;
					items.push({ level: "bad", title: t("[黑名单] 已卸载应用（用户 {0}）", [uidUser]), body: pkg });
					continue;
				}
			}
			const miss = rule.paths.filter(p => !codec.isDynamicPath(p) && pathStatus.get(p)?.status === "miss");
			if (miss.length) {
				removedPaths += miss.length;
				profilesChanged = true;
				items.push({ level: "warn", title: t("[黑名单] 不存在路径"), body: `${key}: ${miss.join(", ")}` });
				const kept = rule.paths.filter(p => !miss.includes(p));
				if (kept.length) prunedProfiles.set(key, { ...rule, paths: kept });
			} else {
				prunedProfiles.set(key, { ...rule, paths: rule.paths.slice() });
			}
		}
	}

	const installed0 = installedByUser.get(0);
	const staleAllowPkgs = installed0 ? allowPkgs.filter(p => !installed0.has(p)) : [];
	for (const pkg of staleAllowPkgs) {
		removedApps += 1;
		items.push({ level: "bad", title: t("[白名单] 已卸载应用"), body: pkg });
	}
	const staleGlobalPaths = !skipGlobalPaths && codec
		? modePaths.global.filter(p => !codec.isDynamicPath(p) && pathStatus.get(p)?.status === "miss") : [];
	for (const p of staleGlobalPaths) {
		removedPaths += 1;
		items.push({ level: "warn", title: t("[全局] 不存在路径"), body: p });
	}
	const staleAllowPaths = !skipAllowPaths && codec
		? modePaths.allow.filter(p => !codec.isDynamicPath(p) && pathStatus.get(p)?.status === "miss") : [];
	for (const p of staleAllowPaths) {
		removedPaths += 1;
		items.push({ level: "warn", title: t("[白名单] 不存在路径"), body: p });
	}

	if (!items.length) {
		showToast(skipGlobalPaths
			? t("当前路径处于激活的全局模式遮罩下（已跳过直接检查）")
			: t("未发现过时配置，所有应用与路径均有效。"));
		return;
	}

	const choice = await openConfirmDialog({
		title: t("确定移除过时配置"),
		message: t("以下配置对应已卸载应用或当前不存在的静态路径（动态通配规则已跳过，正由全局/白名单对 root 自身隐藏的路径也已跳过）："),
		items,
		actions: [
			{ id: "confirm", label: t("确认移除"), cls: "primary" },
			{ id: "cancel", label: t("取消"), cls: "textButton" },
		],
	});
	if (choice !== "confirm") return;

	await runAction(t("正在移除过时配置..."), async () => {
		await execShell(snapshotConfBackupShell());
		const tasks = [];
		if (profilesChanged && codec) {
			const encoded = codec.encodeRules(prunedProfiles);
			if (!encoded) throw new Error(t("合并后的规则无效或超过上限。"));
			tasks.push(writeEncodedAppProfiles(encoded.text));
		}
		if (staleGlobalPaths.length) {
			const nextGlobal = modePaths.global.filter(p => !staleGlobalPaths.includes(p));
			tasks.push(writeLines(files.globalTargets, nextGlobal));
		}
		if (staleAllowPaths.length) {
			const nextAllow = modePaths.allow.filter(p => !staleAllowPaths.includes(p));
			tasks.push(writeLines(files.allowTargets, nextAllow));
		}
		if (staleAllowPkgs.length) {
			const nextAllowPkgs = allowPkgs.filter(p => !staleAllowPkgs.includes(p));
			tasks.push(writeLines(files.allowPackages, nextAllowPkgs));
		}
		await Promise.all(tasks);
		await refreshConfig();
		showToast(t("已移除 {0} 个过时应用与 {1} 条失效路径（已自动备份，可点「撤销上次恢复」还原）。", [removedApps, removedPaths]));
	});
}

function currentWaitSeconds() {
	const value = Number.parseInt($("#waitSecondsInput").value, 10);
	if (Number.isFinite(value) && value > 0) return value;
	return DEFAULT_WAIT_SECONDS;
}

async function refreshDiagnostics() {
	const [, statusLog, configLog, scriptProbe, modulePropRaw] = await Promise.all([
		refreshConfig(),
		safeExec(`
echo '--- basic ---'
date 2>/dev/null || true
uname -a 2>/dev/null || true
getprop ro.build.version.release 2>/dev/null || true
getprop ro.product.manufacturer 2>/dev/null || true
getprop ro.product.device 2>/dev/null || true
echo '--- modules ---'
grep -E '^(pathmask|procguard|clockguard|nohello) ' /proc/modules 2>/dev/null || true
echo '--- module files ---'
ls -l ${shellQuote(MODDIR)} 2>/dev/null || true
ls -l ${shellQuote(LEGACY_MODDIR)} 2>/dev/null || true
echo '--- sysfs parameters ---'
for f in /sys/module/pathmask/parameters/*; do [ -f "$f" ] && echo "$(basename "$f")=$(cat "$f" 2>/dev/null)"; done
echo '--- procguard parameters ---'
for f in /sys/module/procguard/parameters/*; do [ -f "$f" ] && echo "$(basename "$f")=$(cat "$f" 2>/dev/null)"; done
echo '--- clockguard parameters ---'
for f in /sys/module/clockguard/parameters/*; do [ -f "$f" ] && echo "$(basename "$f")=$(cat "$f" 2>/dev/null)"; done
echo '--- load failure guard ---'
[ -f ${shellQuote(files.failCount)} ] && echo "load_fail_count=$(cat ${shellQuote(files.failCount)} 2>/dev/null)" || echo "load_fail_count=0"
[ -f ${shellQuote(files.failReason)} ] && echo "load_fail_reason=$(cat ${shellQuote(files.failReason)} 2>/dev/null)"
true
`),
		safeExec(`
echo '--- persistent config ---'
for f in ${shellQuote(CONFIGDIR)}/*.conf; do [ -f "$f" ] && echo "### $f" && cat "$f" && echo; done
echo '--- boot state ---'
# boot_state lives outside the *.conf glob above and is the single
# most useful signal when the module is "just not loaded": it tells
# us which exit branch service.sh took. Missing file means service.sh
# never ran at all (KSU service.d scheduling issue, not a PathMask bug).
if [ -f ${shellQuote(files.bootState)} ]; then
  cat ${shellQuote(files.bootState)} 2>/dev/null
else
  echo "(no boot_state file -- service.sh did not run, or persist dir is unwritable)"
fi
echo '--- Scene debugfs auto-discovery ---'
if [ -f ${shellQuote(files.sceneDebugfsState)} ]; then
  cat ${shellQuote(files.sceneDebugfsState)} 2>/dev/null
else
  echo "(no scene_debugfs_state)"
fi
if [ -s ${shellQuote(files.sceneDebugfsPaths)} ]; then
  echo 'runtime paths:'
  cat ${shellQuote(files.sceneDebugfsPaths)} 2>/dev/null
fi
echo '--- legacy config ---'
for f in ${shellQuote(LEGACY_CONFIGDIR)}/*.conf; do [ -f "$f" ] && echo "### $f" && cat "$f" && echo; done
echo '--- target existence ---'
scope=$(cat ${shellQuote(files.ruleMode)} 2>/dev/null | head -n1 | tr -d ' \\t\\r\\n')
target_file=""
if [ "$scope" = "global" ]; then target_file=${shellQuote(files.globalTargets)};
elif [ "$scope" = "allow" ]; then target_file=${shellQuote(files.allowTargets)}; fi
if [ -n "$target_file" ] && [ -f "$target_file" ]; then
  loaded=$(grep -c '^${MODULE_NAME} ' /proc/modules 2>/dev/null || echo 0)
  if [ "$loaded" -gt 0 ]; then
    resolved=$(cat /sys/module/${MODULE_NAME}/parameters/resolved_count 2>/dev/null || echo ?)
    echo "(scope=$scope, kernel resolved $resolved target(s); skipping user-space stat probe to avoid self-hide)"
  else
    while IFS= read -r p || [ -n "$p" ]; do
      [ -z "$p" ] && continue
      case "$p" in \\#*) continue;; esac
      raw="$p"
      case "$p" in
        any:*:*)
          rest=\${p#any:}
          p=\${rest#*:}
          ;;
      esac
      case "$p" in dir:*) p=\${p#dir:};; esac
      pat=$(printf '%s' "$p" | sed 's/[?][?][?]/*/g')
      case "$pat" in
        *'*'*|*'?'*|*'['*)
          first=$(/system/bin/sh -c "for m in $pat; do [ -e \\"\\$m\\" ] && echo \\"\\$m\\" && break; done" 2>/dev/null)
          if [ -n "$first" ]; then
            echo "HIT $raw -> $first"
          else
            echo "EMPTY $raw (glob currently has no matches)"
          fi
          ;;
        *)
          if [ -e "$pat" ]; then
            echo "OK $raw"
          else
            echo "MISS $raw"
          fi
          ;;
      esac
    done < "$target_file"
  fi
fi
true
`),
		// logcat is a separate trip because on stricter ROMs it returns
		// `Operation not permitted` -- we want to surface that distinctly
		// from "no pathmask lines logged" instead of swallowing it. The raw
		// stderr is what gets stored; the wording is produced by
		// scriptLogReasonText() at render time so it follows a language
		// switch like every other report line.
		probeExec(`logcat -d -s pathmask nohello 2>&1 | tail -n 300`),
		safeExec(`grep '^version=' ${shellQuote(MODDIR + "/module.prop")} 2>/dev/null | head -n1`),
	]);
	let scriptLog = "";
	let scriptLogDetail = "";
	if (scriptProbe.ok) {
		scriptLog = scriptProbe.stdout || "";
	} else {
		scriptLog = "";
		scriptLogDetail = scriptProbe.stderr || scriptProbe.error || `errno=${scriptProbe.errno}`;
	}

	const moduleProp = (firstLine(modulePropRaw) || "").replace(/^version=/, "");

	// Snapshot has the latest config-driven facts; gather kernel /
	// module / dmesg signals next, then run the verdict engine and
	// build the layered report.
	lastSnapshot.statusLog = statusLog;
	lastSnapshot.configLog = configLog;
	lastSnapshot.scriptLog = scriptLog;
	lastSnapshot.scriptLogDetail = scriptLogDetail;
	lastSnapshot.moduleProp = moduleProp;

	const facts = await gatherDiagnosticFacts(lastSnapshot);
	const verdict = computeVerdict(facts);

	lastSnapshot.facts = facts;
	lastSnapshot.verdict = verdict;

	setLogContent("status", statusLog);
	setLogContent("config", configLog);
	setLogContent("script", scriptLog || scriptLogFallbackText(scriptLogDetail));
	setLogContent("kernel", kernelLogText(facts));
	renderVerdictPanel(lastSnapshot);
	lastReport = buildReport(lastSnapshot);
	$("#reportOutput").value = lastReport;
	statusText.textContent = t("诊断已生成");
	showToast(t("诊断报告已生成"));
	updateHealthList();
	// Save snapshot to /data/adb/pathmask/diag-history/. Best-effort:
	// any failure here (FS read-only, dir not creatable) is logged
	// but doesn't break the diagnostic flow itself.
	saveDiagnosticHistory(lastReport).catch(() => {});
}

const DIAG_HISTORY_DIR = `${CONFIGDIR}/diag-history`;
const DIAG_HISTORY_KEEP = 5;

async function saveDiagnosticHistory(report) {
	if (!report) return;
	const epoch = Math.floor(Date.now() / 1000);
	// One file per snapshot. Keep at most DIAG_HISTORY_KEEP, trim
	// older ones in the same shell to keep this single round trip.
	const path = `${DIAG_HISTORY_DIR}/diag-${epoch}.txt`;
	// Heredoc with a quoted marker keeps the report content literal
	// (no $/`/\ expansion). Marker includes a random-ish suffix so a
	// report that quotes itself can't accidentally close the heredoc.
	const marker = `PMHIST_EOF_${epoch}_${Math.random().toString(36).slice(2, 8)}`;
	const cmd = `
mkdir -p ${shellQuote(DIAG_HISTORY_DIR)} 2>/dev/null || true
chmod 0700 ${shellQuote(DIAG_HISTORY_DIR)} 2>/dev/null || true
cat > ${shellQuote(path)} <<'${marker}'
${report}
${marker}
chmod 0600 ${shellQuote(path)} 2>/dev/null || true
# Trim older snapshots: keep the newest ${DIAG_HISTORY_KEEP} only.
ls -1t ${shellQuote(DIAG_HISTORY_DIR)}/diag-*.txt 2>/dev/null | awk -v keep=${DIAG_HISTORY_KEEP} 'NR>keep' | xargs -r rm -f 2>/dev/null || true
true
`;
	await safeExec(cmd);
}

async function listDiagnosticHistory() {
	const out = await safeExec(`ls -1t ${shellQuote(DIAG_HISTORY_DIR)}/diag-*.txt 2>/dev/null || true`);
	return (out || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

async function readDiagnosticHistory(path) {
	return await safeExec(`[ -f ${shellQuote(path)} ] && cat ${shellQuote(path)} || echo "(not found)"`);
}

let historySelectedPath = "";

async function openHistoryModal() {
	const list = await listDiagnosticHistory();
	const ul = $("#historyList");
	const view = $("#historyView");
	if (!ul || !view) return;
	ul.textContent = "";
	view.value = "";
	historySelectedPath = "";

	if (list.length === 0) {
		const li = document.createElement("li");
		li.className = "healthItem level-info";
		li.textContent = t("（暂无历史诊断。每次点「生成诊断」会自动保存一份。）");
		ul.append(li);
		openModal("historyModal");
		return;
	}

	for (const path of list) {
		// Path looks like .../diag-1779623417.txt; pull the epoch out
		// and render as local time so users can compare runs at a
		// glance without doing date math.
		const m = path.match(/diag-(\d+)\.txt$/);
		const epoch = m ? Number.parseInt(m[1], 10) : 0;
		const when = epoch ? new Date(epoch * 1000).toLocaleString() : path;
		const li = document.createElement("li");
		li.className = "healthItem level-info historyItem";
		li.tabIndex = 0;
		li.textContent = when;
		li.dataset.path = path;
		li.addEventListener("click", () => selectHistory(path, li));
		li.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				selectHistory(path, li);
			}
		});
		ul.append(li);
	}
	openModal("historyModal");
}

async function selectHistory(path, liElem) {
	const all = $("#historyList").querySelectorAll(".historyItem");
	for (const node of all) node.classList.remove("active");
	if (liElem) liElem.classList.add("active");
	historySelectedPath = path;
	const text = await readDiagnosticHistory(path);
	$("#historyView").value = text || t("(空)");
}

// Settings keeps its last subpage, while the Dock tracks only the three top-level destinations.
let activePage = "home";
let settingsTab = "general";

function switchTab(tab, options = {}) {
	if (tab === "apps" && currentScope() !== "deny") tab = "config";
	if (tab === "settings") tab = settingsTab;
	const page = tab === "home" ? "home" : ["apps", "appDetail", "batchPaths", "config"].includes(tab) ? "apps" : "settings";
	if (page === "settings") settingsTab = tab;
	$("#settingsShell").hidden = page !== "settings";
	$(".actions").hidden = ["appDetail", "batchPaths"].includes(tab);

	let target = null;
	for (const button of $$(".tab")) {
		const active = button.dataset.tab === settingsTab;
		button.classList.toggle("active", active);
		button.setAttribute("aria-selected", String(active));
		button.tabIndex = active ? 0 : -1;
		if (active) target = button;
	}
	for (const panel of $$(".tabPanel")) {
		panel.classList.toggle("active", panel.id === tab + "Panel");
	}
	for (const button of $$("[data-dock-page]")) {
		if (button.dataset.dockPage === page) button.setAttribute("aria-current", "page");
		else button.removeAttribute("aria-current");
	}
	if (activePage !== tab) document.scrollingElement?.scrollTo?.(0, 0);
	activePage = tab;
	if (tab === "config") loadSharedEditor(ruleEditorScope());
	updateScopeCopy(ruleEditorScope());
	syncActionControls();
	remeasureChrome();
	glassDock?.sync();
	if (tab === "apps") appDirectory?.showList();
	if (tab === "config" && ruleEditorScope() === "allow") {
		renderApps();
		if (!apps.length && !allowAppLoad) {
			allowAppLoad = loadApps().catch(() => setText("#appListCount", t("无法读取已安装应用，可点击加载重试。")))
				.finally(() => { allowAppLoad = undefined; });
		}
	}
	if (options.focus !== false && page === "settings" && target) target.focus();
}

// Sync ARIA from the classes the markup ships with, without moving
// focus: this runs during page setup, and stealing focus on load would
// drop a keyboard user into the middle of the page.
function initTabs() {
	for (const button of $$(".tab")) {
		const active = button.classList.contains("active");
		button.setAttribute("aria-selected", String(active));
		button.tabIndex = active ? 0 : -1;
	}
	for (const button of $$(".logTab")) {
		button.setAttribute("aria-pressed", String(button.classList.contains("active")));
	}
}

function switchLog(log) {
	activeLog = log;
	activeLogPage = 0;
	for (const button of $$(".logTab")) {
		const active = button.dataset.log === log;
		button.classList.toggle("active", active);
		button.setAttribute("aria-pressed", String(active));
	}
	renderLogPage();
}

/*
 * Modal focus handling. `aria-modal="true"` tells a screen reader to
 * ignore the page behind the dialog, but it does not stop Tab from
 * leaving it, and focus used to fall back to <body> on close -- so the
 * next Tab restarted at the top of the page instead of returning to the
 * button that opened the dialog. Trap Tab inside the open modal and put
 * focus back where it came from.
 */
const FOCUSABLE_SELECTOR = [
	'a[href]',
	'button:not([disabled])',
	'input:not([disabled])',
	'select:not([disabled])',
	'textarea:not([disabled])',
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

let modalRestoreFocus = null;

function openModal(id) {
	const modal = document.getElementById(id);
	if (!modal) return;
	modalRestoreFocus = document.activeElement;
	modal.hidden = false;
	// Defer the focus call so the dialog has actually rendered
	// before we move focus into it; avoids a flash where the
	// previously focused element keeps its outline.
	setTimeout(() => {
		// Not querySelector("[data-modal-close]"): in every dialog here
		// the first element carrying that attribute is the full-screen
		// backdrop div, which is not focusable, so focus() on it was a
		// no-op and the dialog opened with focus still behind it.
		const focusable = [...modal.querySelectorAll(FOCUSABLE_SELECTOR)];
		const target = focusable[0];
		if (target) target.focus();
	}, 0);
}

function closeModal(id) {
	const modal = document.getElementById(id);
	if (!modal) return;
	modal.hidden = true;
	if (id === "confirmModal" && confirmDialogResolver) {
		const resolve = confirmDialogResolver;
		confirmDialogResolver = null;
		resolve(null);
	}
	if (modalRestoreFocus && document.contains(modalRestoreFocus)) {
		modalRestoreFocus.focus();
	}
	modalRestoreFocus = null;
}

function openConfirmDialog({ title = "", message = "", items = [], actions = [] } = {}) {
	if (confirmDialogResolver) {
		const prev = confirmDialogResolver;
		confirmDialogResolver = null;
		prev(null);
	}
	$("#confirmModalTitle").textContent = title;
	$("#confirmModalMessage").textContent = message;
	const list = $("#confirmModalList");
	list.textContent = "";
	for (const item of items) {
		const li = document.createElement("li");
		li.className = `healthItem ${item.level || "warn"}`;
		const strong = document.createElement("strong");
		strong.textContent = item.title || "";
		const span = document.createElement("span");
		span.textContent = item.body || "";
		li.append(strong, span);
		list.append(li);
	}
	list.hidden = items.length === 0;
	const bar = $("#confirmModalActions");
	bar.textContent = "";
	return new Promise((resolve) => {
		confirmDialogResolver = resolve;
		const listActions = actions.length ? actions : [{ id: "cancel", label: t("取消"), cls: "textButton" }];
		for (const action of listActions) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = action.cls || "";
			btn.textContent = action.label;
			btn.addEventListener("click", () => {
				const done = confirmDialogResolver;
				confirmDialogResolver = null;
				closeModal("confirmModal");
				if (done) done(action.id);
			});
			bar.append(btn);
		}
		openModal("confirmModal");
	});
}

function trapModalFocus(event) {
	const open = $$(".modal").filter((modal) => !modal.hidden);
	if (open.length === 0) return;
	const modal = open[open.length - 1];
	const focusable = [...modal.querySelectorAll(FOCUSABLE_SELECTOR)];
	if (focusable.length === 0) return;
	const first = focusable[0];
	const last = focusable[focusable.length - 1];
	const active = document.activeElement;
	if (event.shiftKey) {
		if (active === first || !modal.contains(active)) {
			event.preventDefault();
			last.focus();
		}
	} else if (active === last || !modal.contains(active)) {
		event.preventDefault();
		first.focus();
	}
}

document.addEventListener("click", (event) => {
	const trigger = event.target.closest("[data-modal-close]");
	if (!trigger) return;
	const id = trigger.getAttribute("data-modal-close");
	if (id) closeModal(id);
});

document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		for (const modal of $$(".modal")) {
			if (!modal.hidden) closeModal(modal.id);
		}
		return;
	}
	if (event.key === "Tab") trapModalFocus(event);
});

// Arrow / Home / End move between tabs, the pattern the tablist role
// advertises. Left and right are not swapped for RTL because the two
// supported locales are both left-to-right.
function handleTablistKeys(event, selector) {
	const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
	if (!keys.includes(event.key)) return;
	const buttons = $$(selector);
	const index = buttons.indexOf(document.activeElement);
	if (index < 0) return;
	event.preventDefault();
	let next;
	if (event.key === "Home") next = 0;
	else if (event.key === "End") next = buttons.length - 1;
	else next = (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
	return buttons[next];
}

$("#addPathBtn").addEventListener("click", () => addPathRow("", { focus: true }));
$("#pathHelpBtn").addEventListener("click", () => openModal("pathHelpModal"));
$("#draftPathHelpBtn")?.addEventListener("click", () => openModal("pathHelpModal"));
$("#batchPathHelpBtn")?.addEventListener("click", () => openModal("pathHelpModal"));
$("#modePreviewApplyBtn")?.addEventListener("click", () =>
	runAction(t("正在应用所选模式..."), applyRuleMode).catch(() => {}));
$("#homeOpenGuardsBtn")?.addEventListener("click", () => switchTab("procguard"));
$("#homeProcguardRow")?.addEventListener("click", () => switchTab("procguard"));
$("#homeClockguardRow")?.addEventListener("click", () => switchTab("procguard"));
$("#homeWritePolicyRow")?.addEventListener("click", () => switchTab("procguard"));
$("#homeSyscallRow")?.addEventListener("click", () => switchTab("general"));
$("#homeQuickRulesBtn")?.addEventListener("click", () => switchTab("apps"));
$("#homeQuickGuardBtn")?.addEventListener("click", () => switchTab("procguard"));
$("#homeQuickDiagBtn")?.addEventListener("click", () => {
	switchTab("diagnosis");
	runReadAction("diagnostics", t("正在生成诊断..."), refreshDiagnostics).catch(() => {});
});
$("#homeQuickLogsBtn")?.addEventListener("click", () => switchTab("logs"));
$("#donateBtn").addEventListener("click", () => openModal("donateModal"));
$("#historyBtn").addEventListener("click", () => runReadAction("history", t("正在加载历史诊断..."), openHistoryModal).catch(() => {}));
$("#historyCopyBtn").addEventListener("click", () => copyText($("#historyView").value).catch((error) => showToast(error.message)));
$("#loadAppsBtn").addEventListener("click", () => runReadAction("apps", t("正在加载应用..."), loadApps).catch(() => {}));
$("#refreshBtn").addEventListener("click", () => runReadAction("refresh", t("正在刷新..."), refreshConfig).catch(() => {}));

// Live-update the per-syscall sub-panel disabled state when the master
// toggle is flipped, so it visibly tracks the dependency without waiting
// for the next refresh.
$("#enableSyscallHooksInput").addEventListener("change", updateSyscallHooksDisabledState);
$("#procguardEnableInput").addEventListener("change", () => {
	const enable = $("#procguardEnableInput").checked;
	runAction(enable ? t("正在启用隔离防护...") : t("正在停用隔离防护..."), () => setProcguardEnabled(enable)).catch(() => refreshConfig());
});
$("#clockguardEnableInput")?.addEventListener("change", () => {
	const enable = $("#clockguardEnableInput").checked;
	runAction(enable ? t("正在启用跨进程 CPU 时钟防护...") : t("正在停用跨进程 CPU 时钟防护..."), () => setClockguardEnabled(enable)).catch(() => refreshConfig());
});
$("#clockguardHideSysfsInput")?.addEventListener("change", () => {
	const enable = $("#clockguardHideSysfsInput").checked;
	runAction(enable ? t("正在开启 ClockGuard sysfs 隐藏...") : t("正在关闭 ClockGuard sysfs 隐藏..."), () => setClockguardHideSysfs(enable)).catch(() => refreshConfig());
});
for (const radio of $$('input[name="clockguardActionMode"]')) {
	radio.addEventListener("change", () => runAction(t("正在切换防护策略..."), () => setClockguardActionMode(radio.value)).catch(() => refreshConfig()));
}
$("#saveClockguardCommsBtn")?.addEventListener("click", () => {
	runAction(t("正在应用冻结目标..."), saveClockguardTargetComms).catch(() => refreshConfig());
});
for (const radio of $$('input[name="clockguardDenyMode"]')) {
	radio.addEventListener("change", () => runAction(t("正在切换拦截返回码..."), () => setClockguardDenyMode(radio.value)).catch(() => refreshConfig()));
}
for (const radio of $$('input[name="writePolicy"]')) {
	radio.addEventListener("change", () => runAction(t("正在应用写入伪装策略..."), applyWritePolicy).catch(() => refreshConfig()));
}
$("#autoSceneDebugfsInput").addEventListener("change", () => {
	const enabled = $("#autoSceneDebugfsInput").checked;
	runAction(enabled ? t("正在启用 Scene 自动识别...") : t("正在停用 Scene 自动识别..."), applyAutoSceneDebugfs).catch(() => refreshConfig());
});
for (const cb of document.querySelectorAll('#allowSystemUidsDetails input[data-allow-system-uid]')) {
	cb.addEventListener("change", updateHealthList);
}
$("#searchInput").addEventListener("input", renderApps);
// The 系统应用 toggle used to have no listener at all, so flipping it
// did nothing until the user also pressed 加载 -- which reads as a
// broken checkbox. Reload through the busy lock so it cannot overlap
// another action.
$("#showSystemInput").addEventListener("change", (event) => {
	// runAction() only toasts when busy, but the checkbox has already
	// flipped by then: undo it so the box never claims a filter the
	// list on screen was not loaded with.
	if (busy) {
		event.target.checked = !event.target.checked;
		showToast(t("正在处理，请稍等"));
		return;
	}
	runReadAction("apps", t("正在加载应用..."), loadApps).catch(() => {});
});
$("#applyRuleModeBtn").addEventListener("click", () =>
	runAction(t("正在应用所选模式..."), applyRuleMode).catch(() => {}));
$("#saveBtn").addEventListener("click", () => runAction(t("正在保存..."), saveConfig).catch(() => {}));
$("#pauseBtn").addEventListener("click", () => {
	if ($("#pauseBtn").dataset.paused === "1") {
		runAction(t("正在恢复隐藏..."), resumeHiding).catch(() => {});
		return;
	}
	runAction(t("正在暂停隐藏..."), pauseHiding).catch(() => {});
});
$("#reloadBtn").addEventListener("click", () => {
	if (activePage === "apps" && appDirectory?.hasPendingDrafts?.()) {
		if (mutationBusy) {
			showToast(t("正在处理，请稍等"));
			return;
		}
		void appDirectory.applyPendingDrafts().catch(() => {});
		return;
	}
	runAction(t("正在热重载..."), reloadModule).catch(() => {});
});
$("#runDiagnosticBtn").addEventListener("click", () => runReadAction("diagnostics", t("正在生成诊断..."), refreshDiagnostics).catch(() => {}));
$("#validateConfigBtn").addEventListener("click", () => runReadAction("validate", t("正在校验配置..."), () => validateConfig({ stored: true })).catch(() => {}));
$("#pruneStaleBtn")?.addEventListener("click", () => runReadAction("prune", t("正在扫描过时配置..."), pruneStaleConfigs).catch(() => {}));
$("#refreshLogsBtn").addEventListener("click", () => runReadAction("diagnostics", t("正在刷新日志..."), refreshDiagnostics).catch(() => {}));
$("#copyReportBtn").addEventListener("click", () => copyText(lastReport || buildReport()).catch((error) => showToast(error.message)));
$("#copyReportBtn2").addEventListener("click", () => copyText($("#reportOutput").value).catch((error) => showToast(error.message)));
$("#resetDefaultsBtn").addEventListener("click", () => void confirmAndRestoreDefaults().catch(() => {}));
$("#undoResetBtn")?.addEventListener("click", () => runAction(t("正在撤销恢复..."), undoLastReset).catch(() => {}));
$("#prevLogBtn").addEventListener("click", () => {
	activeLogPage -= 1;
	renderLogPage();
});
$("#nextLogBtn").addEventListener("click", () => {
	activeLogPage += 1;
	renderLogPage();
});

for (const button of $$(".tab")) {
	// focus: false — a click has already put focus on the button, and
	// calling focus() again would scroll the sticky header on some
	// WebViews.
	button.addEventListener("click", () => switchTab(button.dataset.tab, { focus: false }));
}

for (const button of $$("[data-dock-page]")) {
	button.addEventListener("click", () => {
		switchTab(button.dataset.dockPage, { focus: false });
	});
}

const tabGroup = $(".tabGroup");
if (tabGroup) {
	tabGroup.addEventListener("keydown", (event) => {
		const next = handleTablistKeys(event, ".tab");
		if (next) switchTab(next.dataset.tab);
	});
}

for (const button of $$(".logTab")) {
	button.addEventListener("click", () => switchLog(button.dataset.log));
}

const logTabs = $(".logTabs");
if (logTabs) {
	logTabs.addEventListener("keydown", (event) => {
		const next = handleTablistKeys(event, ".logTab");
		if (next) {
			switchLog(next.dataset.log);
			next.focus();
		}
	});
}

for (const radio of document.querySelectorAll('input[name="scope"]')) {
	radio.addEventListener("change", () => {
		if (!radio.checked) return;
		ruleScopeDraft = radio.value;
		if (ruleScopeDraft === "global" || ruleScopeDraft === "allow") loadSharedEditor(ruleScopeDraft);
		updateScopeCopy(ruleEditorScope());
		updateRuleModeView();
		updateHealthList();
	});
}

$("#denyUidsInput").addEventListener("input", () => {
	syncActiveUidText();
	updateHealthList();
});
$("#waitSecondsInput").addEventListener("input", updateHealthList);

for (const button of $$(".langOption")) {
	button.addEventListener("click", () => setUiLang(button.dataset.lang));
}
applyStaticText();
initTabs();
// After applyStaticText: the translated labels are what set the final
// top bar and footer heights.
observeChromeOffsets();
const glassDock = window.PathMaskGlass?.mountDock($("#mainDock"));
window.PathMaskGlass?.mountSurface($(".topbar"), "liquid-glass-topbar");
// Read the checked bytes and fingerprint from the same snapshot. Neither a
// broken read nor a malformed on-disk ruleset is treated as an empty one.
function appProfileSnapshotShell() {
	return `cfg=${shellQuote(files.appProfiles)}
profile_snapshot() {
	if [ ! -e "$cfg" ] && [ ! -L "$cfg" ]; then
		fingerprint=missing
		encoded=''
		return 0
	fi
	[ -f "$cfg" ] && [ ! -L "$cfg" ] || return 1
	size=$(wc -c < "$cfg") && [ "$size" -le 131072 ] || return 1
	encoded=$(base64 < "$cfg") || return 1
	checksum=$(printf '%s' "$encoded" | sha256sum) || return 1
	fingerprint="\${checksum%% *}"
}`;
}

// Reasons of pm_parse_app_profiles (app-profiles.sh) and of the WebUI codec.
function localizeProfileLineReason(reason) {
	const known = {
		"invalid path": t("路径无效（须以 / 开头，不超过 255 字节，不含逗号、分号或控制字符）"),
		"invalid app line": t("app 行格式无效（应为 app <用户> <包名> <0|1> <0|1>）"),
		"invalid uid line": t("uid 行格式无效或不是普通应用 UID（尾号须在 10000–19999）"),
		"duplicate app entry": t("同一应用的 app 行重复出现"),
		"duplicate uid entry": t("同一 UID 的 uid 行重复出现"),
		"unrecognized line": t("无法识别的行（只允许 app、uid、path 行和 # 注释）"),
		"more than 1024 app/uid entries": t("app / uid 条目超过 1024 个"),
		"more than 256 paths in one entry": t("单个条目的路径超过 256 条"),
		"more than 256 enabled paths": t("已启用的路径总数超过 256 条"),
		"path without a preceding app/uid line": t("path 行前面没有 app / uid 行，不属于任何规则"),
		"duplicate path": t("同一条目内重复的路径"),
	};
	return known[reason] || reason;
}

// "line <N>: <reason>: <line>" -> readable text, or null.
function localizeProfileLine(text, ignored) {
	const m = /^line (\d+): ([^:]+): (.*)$/.exec(String(text || "").trim());
	if (!m) return null;
	return ignored
		? t("已忽略 app_profiles.conf 第 {0} 行（{1}）：{2}", [m[1], localizeProfileLineReason(m[2]), m[3]])
		: t("app_profiles.conf 第 {0} 行无效：{1}。内容：{2}", [m[1], localizeProfileLineReason(m[2]), m[3]]);
}

// Turn the English "app profiles: ..." lines of service.sh (APP_PROFILE_ERROR
// from app-profiles.sh) into readable text. Unknown lines pass through.
function localizeAppProfileError(text) {
	return String(text || "").split(/\r?\n/).map((line) => {
		const body = line.trim().replace(/^app profiles:\s*/, "");
		let m = /^invalid app profile configuration: (line .*)$/.exec(body);
		if (m) return localizeProfileLine(m[1], false) || line;
		m = /^ignored (line .*)$/.exec(body);
		if (m) return localizeProfileLine(m[1], true) || line;
		m = /^invalid app profile configuration: configuration exceeds (\d+) bytes$/.exec(body);
		if (m) return t("app_profiles.conf 超过 {0} 字节上限。", [m[1]]);
		if (body === "invalid app profile configuration: configuration contains NUL bytes")
			return t("app_profiles.conf 含有 NUL 字节，无法读取。");
		m = /^kernel did not accept path (\d+) for uid (\d+) \((.*)\)$/.exec(body);
		if (m) return t("内核拒绝了 UID {0} 的路径 {1}（第 {2} 条），本次规则未生效。", [m[2], m[3], m[1]]);
		m = /^configured path is not available for (\S+): (.*)$/.exec(body);
		if (m) return t("{0} 的路径当前不存在：{1}", [m[1].replace(/^uid:/, "UID ").replace(/^\d+:/, ""), m[2]]);
		m = /^(\S+) shares UID (\d+) with (.+); use a UID rule \(uid \d+\) instead$/.exec(body);
		if (m) return t("{0} 与 {1} 共用 UID {2}，无法按应用单独隐藏。请改用手动黑名单 UID 规则（UID {2}）。", [m[1], m[3], m[2]]);
		m = /^package (\S+) is not installed for user (\d+)$/.exec(body);
		if (m) return t("应用 {0} 未在用户 {1} 中安装，无法解析其 UID。", [m[1], m[2]]);
		m = /^UID (\d+) of (\S+) is not an ordinary app UID for user (\d+)$/.exec(body);
		if (m) return t("{0} 的 UID {1} 不是用户 {2} 的普通应用 UID（尾号须在 10000–19999）。", [m[2], m[1], m[3]]);
		m = /^cannot query package manager for user (\d+)$/.exec(body);
		if (m) return t("无法查询用户 {0} 的已安装应用（cmd package / pm 调用失败或没有返回应用）。请稍后重试，或在诊断页查看「包管理器查询」。", [m[1]]);
		m = /^cannot verify UID ownership for (\S+)$/.exec(body);
		if (m) return t("无法确认 {0} 的 UID 归属。", [m[1]]);
		return line;
	}).join("\n");
}

async function readAppProfileConfig() {
	const output = await execShell(`${appProfileSnapshotShell()}
profile_snapshot || exit 22
printf '%s\n%s' "$fingerprint" "$encoded"`);
	const match = /^(missing|[a-f0-9]{64})(?:\r?\n([\s\S]*))?$/.exec(output);
	const codec = window.PathMaskProfileDrafts;
	let report = null;
	if (match && codec) {
		try {
			const bytes = Uint8Array.from(atob(match[2] || ""), ch => ch.charCodeAt(0));
			report = codec.decodeRulesReport(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch (_) {
			// Invalid encoding is not safe to replace with a newly saved file.
		}
	}
	if (report?.profiles) {
		// Ignored lines (orphan / repeated paths) are dropped by the next save.
		const warnings = report.warnings.map(item => localizeProfileLine(`line ${item.line}: ${item.reason}: ${item.text}`, true));
		return { fingerprint: match[1], profiles: report.profiles, warnings };
	}
	const detail = report?.error
		? (report.error.line
			? localizeProfileLine(`line ${report.error.line}: ${report.error.reason}: ${report.error.text}`, false)
			: report.error.reason)
		: "";
	throw new Error(detail
		? t("无法校验现有逐应用配置，未覆盖文件：{0}", [detail])
		: t("无法校验现有逐应用配置，未覆盖文件。"));
}

async function applyAppProfileChanges(changes, baseline) {
	if (savedRuleMode() !== "deny" || currentScope() !== "deny")
		throw new Error(t("请先在主页应用所选模式。"));
	if (mutationBusy) throw new Error(t("正在处理，请稍等"));
	return runAction(t("正在应用逐应用规则..."), async () => {
		const codec = window.PathMaskProfileDrafts;
		const { fingerprint, profiles } = await readAppProfileConfig();
		for (const [key, value] of changes) {
			if (JSON.stringify(profiles.get(key)) !== JSON.stringify(baseline.get(key)))
				throw new Error(t("同一应用的配置已被修改。请记下未应用的更改，重新打开 WebUI 后再编辑。"));
			profiles.set(key, value);
		}
		// A rule without paths installs nothing, whatever its switches say:
		// deleting the last path, a batch removal, or a converted shared-UID
		// app would otherwise leave an `app ... 1 1` line behind. Drop every
		// such entry, including hand-written ones, instead of writing it back.
		for (const [key, value] of [...profiles])
			if (!value.paths.length) profiles.delete(key);
		const result = codec.encodeRules(profiles);
		if (!result) throw new Error(t("合并后的规则无效或超过上限。"));
		const hasUidProfiles = [...profiles.keys()].some(key => codec.isUidKey(key));
		const hasDynamicPaths = [...profiles.values()].some(
			rule => rule.enabled && rule.paths.some(p => codec.isDynamicPath(p)),
		);
		const normalizeRulePath = (p) => (p.length > 1 ? p.replace(/\/+$/, "") || "/" : p);
		const hasDuplicateAfterNorm = [...profiles.values()].some((rule) => {
			if (!rule.enabled || rule.paths.length < 2) return false;
			return new Set(rule.paths.map(normalizeRulePath)).size !== rule.paths.length;
		});
		// service.sh lists each path the kernel could not resolve (and left
		// out) as PATHMASK_APP_PROFILES_SKIPPED before the receipt; the
		// receipt then counts only the accepted paths.
		const ackCountShell = `ack_count=$(printf '%s\\n' "$output" | sed -n "s/^PATHMASK_APP_PROFILES_OK $request \\([0-9][0-9]*\\)$/\\1/p" | tail -n 1)
skipped=$(printf '%s\\n' "$output" | grep -c '^PATHMASK_APP_PROFILES_SKIPPED ' || true)`;
		const ackShell = hasDynamicPaths
			? `${ackCountShell}
[ -n "$ack_count" ] && [ "$ack_count" -ge 0 ] && [ "$ack_count" -le ${codec.maxPaths} ] || exit 27`
			: (hasUidProfiles || hasDuplicateAfterNorm) && result.pathCount > 0
				? `${ackCountShell}
[ -n "$ack_count" ] && [ $((ack_count + skipped)) -ge 1 ] && [ "$ack_count" -le ${result.pathCount} ] || exit 27`
				: `${ackCountShell}
if [ "$skipped" = 0 ]; then
	printf '%s\\n' "$output" | grep -Fxq "PATHMASK_APP_PROFILES_OK $request ${result.pathCount}" || exit 27
else
	[ -n "$ack_count" ] && [ $((ack_count + skipped)) -eq ${result.pathCount} ] || exit 27
fi`;

		const prefix = CONFIGDIR + "/.profile-write.";
		const work = (await execShell(`umask 077; mkdir -p ${shellQuote(CONFIGDIR)} && mktemp -d ${shellQuote(prefix + "XXXXXX")}`)).trim();
		if (!work.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(work.slice(prefix.length)))
			throw new Error(t("无法创建规则暂存文件。"));
		const candidate = work + "/candidate";
		const cleanup = `rm -f ${shellQuote(candidate)}; rmdir ${shellQuote(work)} 2>/dev/null`;
		let handedOff = false;
		try {
			await execShell(`umask 077; : > ${shellQuote(candidate)}`);
			// Keep command strings below the bridge and Android argv limits.
			const lines = result.text.match(/[^\n]*\n/g) || [];
			for (let i = 0; i < lines.length; i += 24) {
				const chunk = lines.slice(i, i + 24).join("");
				await execShell(`printf '%s' ${shellQuote(chunk)} >> ${shellQuote(candidate)}`);
			}
			// After handoff the shell owns cleanup even if the bridge times out.
			handedOff = true;
			const output = await execShell(`(
${appProfileSnapshotShell()}
${reloadLockShell()}
finish() {
	${cleanup} || true
	drop_reload_lock || true
}
trap finish EXIT
take_reload_lock || exit 23
[ "$(cat ${shellQuote(files.ruleMode)})" = deny ] || exit 29
expected=${shellQuote(fingerprint)}
profile_snapshot && [ "$fingerprint" = "$expected" ] || exit 24
candidate=${shellQuote(candidate)}
sh ${shellQuote(files.service)} --check-app-profiles "$candidate" || exit 25
request="$(date +%s)$$"
export PATHMASK_PROFILE_REQUEST="$request" PATHMASK_APP_PROFILES_STAGE="$candidate"
output=$( ( ${reloadCommand()} ) 2>&1 ) || {
	err_lines=$(printf '%s\n' "$output" | grep -E 'app profiles:|printf:|failed|insmod' | head -n 5)
	if [ -n "$err_lines" ]; then
		printf '%s\n' "$err_lines" >&2
	else
		printf '%s\n' "$output" >&2
	fi
	unset PATHMASK_PROFILE_REQUEST PATHMASK_APP_PROFILES_STAGE
	(${reloadCommand()}) >/dev/null 2>&1 || true
	exit 26
}
${ackShell}
profile_snapshot && [ "$fingerprint" = "$expected" ] || exit 24
mv "$candidate" "$cfg" || exit 28
printf '%s\n' "$output"
)`).catch((error) => {
				const localized = new Error(localizeAppProfileError(error?.message || String(error)));
				localized.errno = error?.errno;
				throw localized;
			});
			const ackMatch = /^PATHMASK_APP_PROFILES_OK [0-9]+ ([0-9]+)$/m.exec(output);
			const committed = ackMatch ? Number(ackMatch[1]) : -1;
			const skipped = parseSkippedProfilePaths(output);
			const ackOk = hasDynamicPaths
				? (committed >= 0 && committed <= codec.maxPaths)
				: (hasUidProfiles || hasDuplicateAfterNorm) && result.pathCount > 0
					? (committed >= 0 && committed + skipped.length >= 1 && committed <= result.pathCount)
					: committed >= 0 && committed + skipped.length === result.pathCount;
			if (!ackOk)
				throw new Error(t("没有收到内核生效确认。"));
			setLogContent("kernel", output);
			await refreshConfig().catch(() => {});
			return { profiles, pathCount: committed, skipped };
		} finally {
			if (!handedOff) await execShell(cleanup).catch(() => {});
		}
	});
}

appDirectory = window.PathMaskAppDirectory?.mount({
	t,
	readApps: readInstalledApps,
	matches: appMatchesQuery,
	navigate: tab => switchTab(tab, { focus: false }),
	readProfiles: async () => {
		const { profiles, warnings } = await readAppProfileConfig();
		return { profiles, warnings };
	},
	kernelSkipped: () => lastSnapshot.bootState?.profileSkipped || [],
	applyProfiles: applyAppProfileChanges,
	canApplyProfiles: () => savedRuleMode() === "deny" && currentScope() === "deny",
	probePaths: probePathStatusMap,
	readUidOwners,
	confirmDialog: openConfirmDialog,
	onDraftChange: () => syncActionControls(),
	notify: showToast,
});
$("#dismissMigrationBtn")?.addEventListener("click", () => {
	void dismissMigrationNotice().catch(() => {});
});
updateRuleModeView();

try {
	runReadAction("refresh", t("正在读取配置..."), refreshConfig).catch((error) => {
		statusText.textContent = t("读取失败");
		showToast(error.message);
	});
} catch (error) {
	// Synchronous failure during top-level setup. Surface it loudly
	// so the WebUI doesn't get stuck on the HTML default status text
	// with no clue what went wrong.
	statusText.textContent = t("脚本初始化失败");
	if (typeof toast !== "undefined" && toast) {
		toast.textContent = error && error.message ? error.message : String(error);
		toast.hidden = false;
	}
	throw error;
}
