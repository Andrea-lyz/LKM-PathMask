// SPDX-License-Identifier: GPL-2.0
/*
 * PathMask - selective path hiding demo for Android arm64 / GKI.
 *
 * The module stores target identities as (dev, inode) pairs and makes matching
 * paths appear absent to selected UIDs or globally. Target resolution uses
 * kern_path()/path_put() resolved through KallRecon so the .ko does not
 * import OEM-pruned VFS helper exports directly.
 */

#include <linux/module.h>
#include <linux/notifier.h>
#include <linux/kernel.h>
#include <linux/kprobes.h>
#include <linux/cred.h>
#include <linux/dcache.h>
#include <linux/err.h>
#include <linux/fs.h>
#include <linux/file.h>
#include <linux/namei.h>
#include <linux/path.h>
#include <linux/version.h>
#include <linux/dirent.h>
#include <linux/slab.h>
#include <linux/mutex.h>
#include <linux/rcupdate.h>
#include <linux/spinlock.h>
#include <linux/fs_struct.h>
#include <linux/workqueue.h>
#include <linux/sort.h>
#include <linux/string.h>
#include <linux/uidgid.h>
#include <linux/uaccess.h>
#include <asm/syscall.h>
#include <asm/unistd.h>

#include "symres.h"

#define PM_LOG_PREFIX "pathmask: "

#define MAX_HIDE_TARGETS 64
#define MAX_APP_TARGETS 256
#define MAX_DENY_UIDS 1024
#define TARGET_PATHS_LEN 4096
#define TARGET_TEXT_LEN 256
#define UID_LIST_LEN 8192
#define ANDROID_USER_OFFSET 100000u
/*
 * Android isolated UID layout (see frameworks/base android/os/Process.java):
 *
 *   90000 - 98999 : App Zygote isolated UIDs (FIRST/LAST_APP_ZYGOTE_ISOLATED_UID),
 *                   used by services declared with android:useAppZygote="true".
 *                   Each app reserves a slot of NUM_UIDS_PER_APP_ZYGOTE = 100
 *                   UIDs in this range. Both the App Zygote process itself and
 *                   the isolated services it forks live here -- including the
 *                   `zygotePreloadName` callback that runs *before* the
 *                   service is created.
 *   99000 - 99999 : Regular isolated UIDs (FIRST/LAST_ISOLATED_UID), used by
 *                   plain android:isolatedProcess="true" services that do not
 *                   opt into App Zygote.
 *
 * Detectors such as Holmes' "Abnormal Environment (04)" run their native
 * /proc/self/maps + linker integrity probe inside the App Zygote preload
 * callback, on purpose: the process holds an UID in 90000-98999 which most
 * Magisk/Zygisk denylist and unmount-based hide schemes never filter against,
 * so /data/adb/<root>/... is still visible from there. Treating this range
 * as "isolated" too closes that gap when scope_mode=deny is in effect.
 */
#define ANDROID_APP_ZYGOTE_ISOLATED_START 90000u
#define ANDROID_APP_ZYGOTE_ISOLATED_END 98999u
#define ANDROID_ISOLATED_START 99000u
#define ANDROID_ISOLATED_END 99999u
#define ANDROID_SDK_SANDBOX_START 20000u
#define ANDROID_SDK_SANDBOX_END 29999u
#define PM_MAX_APP_HIDE_TARGETS 4
#define PM_APP_HIDE_PATHS_LEN (TARGET_TEXT_LEN * PM_MAX_APP_HIDE_TARGETS)

enum pathmask_scope_mode {
	SCOPE_GLOBAL = 0,
	SCOPE_DENY,
	SCOPE_ALLOW,
};

static char *target_path = "/data/local/tmp/pathmask";
module_param(target_path, charp, 0600);
MODULE_PARM_DESC(target_path, "Legacy single absolute path to hide");

static char target_paths[TARGET_PATHS_LEN];
module_param_string(target_paths, target_paths, sizeof(target_paths), 0600);
MODULE_PARM_DESC(target_paths, "Comma-separated absolute paths to hide");

/*
 * Internal app-scoped hide targets (comma-separated).  This is deliberately
 * separate from target_paths: the latter follows scope_mode, while these
 * targets are meant for companion-module artifacts (and pathmask itself) that
 * must be invisible to ordinary, SDK-sandbox, and isolated apps in every scope
 * mode without hiding them from root/system.  The parameter callback is
 * registered below, after the resolver and RCU helpers are defined.
 */
static char pm_app_hide_path[PM_APP_HIDE_PATHS_LEN];

static bool hide_dirents = true;
module_param(hide_dirents, bool, 0600);
MODULE_PARM_DESC(hide_dirents, "Hide target from getdents64 directory listings");

static bool hide_isolated = true;
module_param(hide_isolated, bool, 0600);
MODULE_PARM_DESC(hide_isolated, "Also hide from Android isolated-process UIDs (90000-98999 App Zygote, 99000-99999 plain isolated) in deny scope");

/*
 * Syscall fallback hooks: 7 kretprobes on the arm64 syscall entry stubs
 * `__arm64_sys_{newfstatat,statx,faccessat,faccessat2,readlinkat,openat,
 * openat2}`. Introduced in v2.2.5/v2.2.7 to cover stat()/access()/
 * readlink()/openat() paths that ThinLTO inlines away from `vfs_getattr`
 * / `inode_permission` on Android GKI 5.15+.
 *
 * The trade-off is that these hooks sit on the hottest path in the
 * kernel: every dlopen/fopen/access/"does this exist" call -- in any
 * process -- executes them. The kretprobe entry+exit trampoline on
 * arm64 adds a small but very measurable overhead per call (hundreds
 * of ns to ~1us on Snapdragon-class SoCs). Detectors that time-
 * fingerprint a tight stat()/access() loop can pick that up. Holmes'
 * "Abnormal Environment (04)" was bisected on real device data to a
 * single syscall: it trips iff `__arm64_sys_faccessat` is hooked,
 * regardless of which other probes are active or whether they actually
 * fire on Holmes' UID. The most plausible explanation is that
 * Holmes uses access(F_OK), which is the cheapest of these syscalls
 * (no perm check, no inode fill), so the trampoline percentage
 * overhead is the most visible. faccessat2 is fine even though it
 * shares the trampoline machinery, because bionic's access() picks
 * faccessat for flag=0 callers, and Holmes apparently hardcodes that.
 *
 * Two knobs control which of the 7 are registered:
 *
 *   syscall_hooks=
 *     Comma-separated allowlist. Tokens are the short syscall names
 *     ("newfstatat", "statx", "faccessat", "faccessat2", "readlinkat",
 *     "openat", "openat2") plus "all" / "none". Empty string falls
 *     through to enable_syscall_hooks for backward compat.
 *     Default: 6-of-7, every probe except faccessat. This is the
 *     observed sweet spot from the bisect: chunqiu / native
 *     anti-cheat scanners use stat/openat (covered), Holmes uses
 *     access(F_OK) timing (not covered, by design).
 *
 *   enable_syscall_hooks=
 *     Legacy boolean kept for backward compatibility with
 *     pre-v2.4 configs and CLI insmod calls. Only consulted when
 *     syscall_hooks is empty; "1" enables all 7 probes, "0"
 *     disables all 7.
 *
 * `vfs_getattr` and `__arm64_sys_getdents64` remain unconditionally
 * hooked; `inode_permission` is skipped when both VFS lookup hooks
 * (`path_lookupat` + `do_filp_open`) are active and write_op_policy is
 * not `enoent`.
 */
static bool enable_syscall_hooks;
module_param(enable_syscall_hooks, bool, 0600);
MODULE_PARM_DESC(enable_syscall_hooks,
	"Legacy boolean: 1 = enable all 7 __arm64_sys_* fallback hooks, 0 = none. Only consulted when `syscall_hooks` is empty. Modern callers should use `syscall_hooks=` to pick a subset.");

static bool vfs_lookup_hooks = true;
module_param(vfs_lookup_hooks, bool, 0400);
MODULE_PARM_DESC(vfs_lookup_hooks,
	"1 = hook VFS path_lookupat/do_filp_open (default, supersedes read syscall probes), 0 = use syscall fallback probes only");

static unsigned int vfs_hooks_active;
module_param(vfs_hooks_active, uint, 0400);
MODULE_PARM_DESC(vfs_hooks_active,
	"Number of active VFS lookup/open kretprobes (0-2)");

#define PM_SYSCALL_HOOKS_LEN 256
static char syscall_hooks[PM_SYSCALL_HOOKS_LEN] =
	"newfstatat,statx,faccessat2,readlinkat,openat,openat2";
module_param_string(syscall_hooks, syscall_hooks, sizeof(syscall_hooks), 0600);
MODULE_PARM_DESC(syscall_hooks,
	"Comma-separated subset of __arm64_sys_* fallback probes to register. Tokens: newfstatat,statx,faccessat,faccessat2,readlinkat,openat,openat2 (or 'all' / 'none'). Default omits faccessat because it is the only probe Holmes Abnormal Environment 04 fingerprints via access(F_OK) timing. Empty string falls back to enable_syscall_hooks.");

static char scope_mode[16] = "global";
module_param_string(scope_mode, scope_mode, sizeof(scope_mode), 0600);
MODULE_PARM_DESC(scope_mode, "Hide scope: global, deny, or allow");

enum pathmask_write_op_policy {
	WRITE_OP_PASSTHROUGH = 0,
	WRITE_OP_EACCES,
	WRITE_OP_ENOENT,
};

static char write_op_policy[16] = "passthrough";
module_param_string(write_op_policy, write_op_policy, sizeof(write_op_policy), 0600);
MODULE_PARM_DESC(write_op_policy,
	"write-class syscall policy on hidden targets: passthrough (default, native fs semantics), eacces (syscall-level absent-emulation incl. open(O_CREAT)), enoent (legacy blanket ENOENT)");

static enum pathmask_write_op_policy active_write_policy = WRITE_OP_PASSTHROUGH;

static char deny_uids[UID_LIST_LEN];
module_param_string(deny_uids, deny_uids, sizeof(deny_uids), 0600);
MODULE_PARM_DESC(deny_uids, "Comma-separated scope UIDs: hidden in deny mode, exempt in allow mode");

/* Per-app updates are staged privately and published as one RCU snapshot. */
static bool profile_mode;
module_param(profile_mode, bool, 0400);
MODULE_PARM_DESC(profile_mode,
		 "Load with no legacy target_paths; per-app rules arrive via app_profiles");

static DEFINE_MUTEX(pm_app_rules_lock);
static bool pm_app_rules_ready;
static bool pm_app_hide_ready;
static bool pm_app_hide_resolved;
static bool pm_module_nb_registered;
static bool getdents_registered;

struct hidden_target {
	dev_t dev;
	unsigned long long ino;
	char path[TARGET_TEXT_LEN];
	size_t path_len;
	size_t base_off;
	size_t base_len;
	dev_t parent_dev;
	unsigned long long parent_ino;
	bool parent_ok;
	/*
	 * False when the inode was not materialised at insmod time
	 * (i_ino == 0, happens on FUSE before the daemon fills the
	 * node). Matching by (ino=0, dev) would hit every not-yet-
	 * materialised inode on that filesystem, so such targets are
	 * hidden via the path-based syscall hooks only.
	 */
	bool inode_ok;
	/*
	 * Shared-storage alias state: when the target lives under a
	 * storage root (/storage/emulated/0 etc.), string matching tries
	 * every discovered root spelling (see pm_storage_roots) instead
	 * of only the configured one, so /sdcard/X and
	 * /storage/emulated/0/X hide identically.
	 */
	bool under_storage;
	size_t storage_suffix_off;
	size_t storage_suffix_len;
};

struct pm_app_hide_set {
	unsigned int count;
	bool has_path_only;
	struct hidden_target targets[PM_MAX_APP_HIDE_TARGETS];
};

static struct hidden_target targets[MAX_HIDE_TARGETS];
static unsigned int target_count;
static struct pm_app_hide_set __rcu *pm_app_hide_set;
static bool pm_has_path_only_targets;

struct pm_app_target {
	uid_t uid;
	bool filter_dirents;
	struct hidden_target target;
};

struct pm_app_rules {
	u64 generation;
	unsigned int count;
	bool rejected;
	struct pm_app_target entries[MAX_APP_TARGETS];
};

static struct pm_app_rules __rcu *pm_active_apps;
static struct pm_app_rules *pm_pending_apps;
static u64 pm_ino_bloom[2];
static u64 pm_app_uid_bloom[2];

static inline void pm_bloom_bits(u64 val, unsigned int *b1, unsigned int *b2)
{
	u64 h1 = val * 0x9e3779b97f4a7c15ULL;
	u64 h2 = (val ^ (h1 >> 31)) * 0xbf58476d1ce4e5b9ULL;

	*b1 = (unsigned int)((h1 >> 57) & 127u);
	*b2 = (unsigned int)((h2 >> 57) & 127u);
}

static inline void pm_bloom_set(u64 bloom[2], u64 val)
{
	unsigned int b1, b2;

	pm_bloom_bits(val, &b1, &b2);
	bloom[b1 >> 6] |= 1ULL << (b1 & 63u);
	bloom[b2 >> 6] |= 1ULL << (b2 & 63u);
}

static inline bool pm_bloom_test(const u64 bloom[2], u64 val)
{
	unsigned int b1, b2;

	pm_bloom_bits(val, &b1, &b2);
	return (READ_ONCE(bloom[b1 >> 6]) & (1ULL << (b1 & 63u))) &&
	       (READ_ONCE(bloom[b2 >> 6]) & (1ULL << (b2 & 63u)));
}

static void pm_compute_blooms(const struct pm_app_rules *apps,
			      u64 ino_out[2], u64 uid_out[2],
			      bool *path_only_out)
{
	unsigned int i;
	bool path_only = false;
	const struct pm_app_hide_set *app_hide;

	ino_out[0] = 0;
	ino_out[1] = 0;
	uid_out[0] = 0;
	uid_out[1] = 0;

	for (i = 0; i < target_count; i++) {
		if (targets[i].inode_ok)
			pm_bloom_set(ino_out, targets[i].ino);
		else
			path_only = true;
	}

	/* The app-class target set has its own RCU lifetime, but shares the
	 * inode bloom with the other rule classes so the hot-path prefilter
	 * remains effective.  Publishers serialize updates with
	 * pm_app_rules_lock.
	 */
	rcu_read_lock();
	app_hide = rcu_dereference(pm_app_hide_set);
	if (app_hide) {
		for (i = 0; i < app_hide->count; i++) {
			if (app_hide->targets[i].inode_ok)
				pm_bloom_set(ino_out, app_hide->targets[i].ino);
			else
				path_only = true;
		}
	}
	rcu_read_unlock();

	if (apps) {
		for (i = 0; i < apps->count; i++) {
			pm_bloom_set(uid_out, (u64)apps->entries[i].uid);
			if (apps->entries[i].target.inode_ok)
				pm_bloom_set(ino_out, apps->entries[i].target.ino);
			else
				path_only = true;
		}
	}
	if (path_only_out)
		*path_only_out = path_only;
}

/*
 * Read-only sysfs view of how many target paths the module successfully
 * resolved at insmod time. Exposed at
 * /sys/module/pathmask/parameters/resolved_count so that the WebUI health
 * check can avoid running stat() against the configured paths in global
 * scope (those calls would now be intercepted by our own syscall hooks
 * and falsely reported as "missing"). target_count itself is the source
 * of truth -- module_param_named() simply mirrors it.
 */
module_param_named(resolved_count, target_count, uint, 0400);
MODULE_PARM_DESC(resolved_count,
		 "Number of target paths successfully resolved at load time");

static enum pathmask_scope_mode active_scope = SCOPE_GLOBAL;
static uid_t deny_uid_list[MAX_DENY_UIDS];
static unsigned int deny_uid_count;

/*
 * Android shared storage is reachable through several alias paths
 * (/storage/emulated/0, /sdcard, /storage/self/primary, /mnt/sdcard).
 * The path-string hooks only match the literal spelling an app passes,
 * so a target configured as /storage/emulated/0/X would stay visible
 * via /sdcard/X. At load time we resolve the candidate roots and keep
 * the ones that hit the same (dev, ino) object as the canonical root;
 * targets under a storage root are then matched against every spelling.
 */
#define PM_STORAGE_CANDIDATES 4

static const char *const pm_storage_candidates[PM_STORAGE_CANDIDATES] = {
	"/storage/emulated/0",
	"/storage/self/primary",
	"/sdcard",
	"/mnt/sdcard",
};

static struct pm_storage_root {
	char path[TARGET_TEXT_LEN];
	size_t len;
} pm_storage_roots[PM_STORAGE_CANDIDATES];
static unsigned int pm_storage_root_count;

typedef int (*pm_kern_path_t)(const char *name, unsigned int flags,
			      struct path *path);
typedef void (*pm_path_put_t)(const struct path *path);
typedef int (*pm_close_fd_t)(unsigned int fd);
typedef char *(*pm_d_path_t)(const struct path *path, char *buf, int buflen);
typedef int (*pm_module_notifier_register_t)(struct notifier_block *nb);
typedef int (*pm_module_notifier_unregister_t)(struct notifier_block *nb);

static pm_kern_path_t pm_kern_path;
static pm_path_put_t pm_path_put;
static pm_close_fd_t pm_close_fd;
static pm_d_path_t pm_d_path;
static pm_module_notifier_register_t pm_register_module_notifier_fn;
static pm_module_notifier_unregister_t pm_unregister_module_notifier_fn;
static struct task_struct *pm_resolving_task;

/*
 * On Android GKI builds with CONFIG_CFI_CLANG=y the indirect call below
 * would otherwise be checked against the CFI jump table. kallsyms gives us
 * the raw function body address (not the jump-table entry), so the call
 * fails CFI verification and the kernel panics silently before pstore
 * can persist the trace. Wrap the indirect calls in __nocfi helpers so
 * only these sites bypass the type-id check; the rest of the module
 * keeps full CFI coverage.
 */
#ifndef __nocfi
#define __nocfi
#endif

static int __nocfi pm_invoke_kern_path(const char *name, unsigned int flags,
				       struct path *path)
{
	int ret;

	WRITE_ONCE(pm_resolving_task, current);
	ret = pm_kern_path(name, flags, path);
	WRITE_ONCE(pm_resolving_task, NULL);
	return ret;
}

static void __nocfi pm_invoke_path_put(const struct path *path)
{
	pm_path_put(path);
}

static int __nocfi pm_invoke_close_fd(unsigned int fd)
{
	if (!pm_close_fd)
		return -ENOSYS;
	return pm_close_fd(fd);
}

static char *__nocfi pm_invoke_d_path(const struct path *path, char *buf,
				      int buflen)
{
	if (!pm_d_path)
		return ERR_PTR(-ENOSYS);
	return pm_d_path(path, buf, buflen);
}

static int __nocfi pm_invoke_register_module_notifier(struct notifier_block *nb)
{
	/*
	 * Register only when the matching unregister helper resolved as
	 * well.  Registering with only half of the pair would leave a
	 * dangling entry on module_notify_list after rmmod or an init
	 * rollback, because the unregister side would be a no-op.
	 */
	if (!pm_register_module_notifier_fn || !pm_unregister_module_notifier_fn)
		return -ENOENT;
	return pm_register_module_notifier_fn(nb);
}

static int __nocfi pm_invoke_unregister_module_notifier(struct notifier_block *nb)
{
	if (!pm_unregister_module_notifier_fn)
		return -ENOENT;
	return pm_unregister_module_notifier_fn(nb);
}

struct pm_deferred_path_put {
	struct work_struct work;
	struct path path;
};

static struct workqueue_struct *pm_put_wq;

static void pm_deferred_path_put_fn(struct work_struct *work)
{
	struct pm_deferred_path_put *w =
		container_of(work, struct pm_deferred_path_put, work);

	pm_invoke_path_put(&w->path);
	kfree(w);
}

static bool pm_schedule_path_put(const struct path *path)
{
	struct pm_deferred_path_put *w;

	if (!pm_put_wq)
		return false;

	w = kmalloc(sizeof(*w), GFP_ATOMIC);
	if (!w)
		return false;

	w->path = *path;
	INIT_WORK(&w->work, pm_deferred_path_put_fn);
	queue_work(pm_put_wq, &w->work);
	return true;
}

static char symres[16] = "auto";
module_param_string(symres, symres, sizeof(symres), 0400);
MODULE_PARM_DESC(symres,
	"Symbol resolution mode: auto (KallRecon with kretprobe fallback), kallrecon, or probe");

static struct pm_symres_state pm_symres;

static int pm_symres_method_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%s\n", pm_symres_method_str(&pm_symres));
}

static const struct kernel_param_ops pm_symres_method_ops = {
	.get = pm_symres_method_get,
};
module_param_cb(symres_method, &pm_symres_method_ops, NULL, 0400);
MODULE_PARM_DESC(symres_method,
	"Actual symbol resolution backend used at load time");

static int pm_kallrecon_status_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%s\n", pm_symres.kallrecon_status ?: "uninit");
}

static const struct kernel_param_ops pm_kallrecon_status_ops = {
	.get = pm_kallrecon_status_get,
};
module_param_cb(kallrecon_status, &pm_kallrecon_status_ops, NULL, 0400);
MODULE_PARM_DESC(kallrecon_status,
	"KallRecon initialization status at load time");

static int resolve_path_helpers(void)
{
	if (!pm_kern_path)
		pm_kern_path = (pm_kern_path_t) pm_symres_lookup(&pm_symres,
								 "kern_path",
								 PM_LOG_PREFIX);
	if (!pm_path_put)
		pm_path_put = (pm_path_put_t) pm_symres_lookup(&pm_symres,
							       "path_put",
							       PM_LOG_PREFIX);

	if (!pm_kern_path || !pm_path_put)
		return -ENOENT;

	/*
	 * close_fd() is needed by the openat exit hook to release the fd
	 * that the syscall already allocated before we override the return
	 * value to -ENOENT. It's optional: if the symbol is not resolvable
	 * we just don't hook openat at all.
	 */
	if (!pm_close_fd)
		pm_close_fd = (pm_close_fd_t) pm_symres_lookup(&pm_symres,
							       "close_fd",
							       PM_LOG_PREFIX);
	if (!pm_d_path)
		pm_d_path = (pm_d_path_t) pm_symres_lookup(&pm_symres,
							   "d_path",
							   PM_LOG_PREFIX);

	/* These notifier symbols are not exported on every GKI branch.
	 * Resolve them indirectly so an unavailable optional safety net does
	 * not prevent the whole module from loading.
	 */
	if (!pm_register_module_notifier_fn)
		pm_register_module_notifier_fn =
			(pm_module_notifier_register_t) pm_symres_lookup(&pm_symres,
							 "register_module_notifier",
							 PM_LOG_PREFIX);
	if (!pm_unregister_module_notifier_fn)
		pm_unregister_module_notifier_fn =
			(pm_module_notifier_unregister_t) pm_symres_lookup(&pm_symres,
							 "unregister_module_notifier",
							 PM_LOG_PREFIX);

	pr_info(PM_LOG_PREFIX
		"resolved VFS path helpers via %s (symres=%s, kallrecon=%s)\n",
		pm_symres_method_str(&pm_symres), symres,
		pm_symres.kallrecon_status ?: "uninit");
	return 0;
}

struct pm_proc_ids {
	uid_t uid;
	uid_t euid;
	uid_t fsuid;
};

static inline void pm_read_proc_ids(struct pm_proc_ids *ids)
{
	ids->uid = __kuid_val(current_uid());
	ids->euid = __kuid_val(current_euid());
	ids->fsuid = __kuid_val(current_fsuid());
}

static inline bool pm_scope_hides_ids(const struct pm_proc_ids *ids);
static inline bool pm_ids_match_app_hide(const struct pm_proc_ids *ids);
static bool pm_app_hide_inode_match(dev_t dev, u64 ino,
				    const struct pm_proc_ids *ids);

struct pm_query {
	const struct pm_app_rules *apps;
	const struct pm_app_hide_set *app_hide;
	uid_t uid;
	unsigned int first;
	bool legacy;
};

/* Only consider the exact, ordinary process identity for per-app rules. */
static bool pm_ordinary_app_uid(uid_t uid)
{
	uid_t app_id = uid % ANDROID_USER_OFFSET;

	return uid <= INT_MAX && app_id >= 10000u && app_id <= 19999u;
}

static inline bool pm_ids_eligible_for_apps(const struct pm_proc_ids *ids)
{
	return ids->uid == ids->euid && ids->uid == ids->fsuid &&
	       pm_ordinary_app_uid(ids->uid);
}

static bool pm_find_app_first(const struct pm_app_rules *apps, uid_t uid,
			      unsigned int *first_out)
{
	unsigned int low = 0, high;

	if (!apps || !apps->count)
		return false;

	high = apps->count;
	while (low < high) {
		unsigned int mid = low + (high - low) / 2;

		if (apps->entries[mid].uid < uid)
			low = mid + 1;
		else
			high = mid;
	}
	if (low < apps->count && apps->entries[low].uid == uid) {
		*first_out = low;
		return true;
	}
	return false;
}

/* Called with rcu_read_lock() held. Entries are sorted by UID at commit. */
static void pm_prepare_query(struct pm_query *query,
			     const struct pm_proc_ids *ids, bool dirents)
{
	const struct pm_app_rules *apps;
	unsigned int first = 0;

	query->legacy = target_count && (!dirents || READ_ONCE(hide_dirents)) &&
			pm_scope_hides_ids(ids);
	query->apps = NULL;
	query->app_hide = NULL;
	if ((!dirents || READ_ONCE(hide_dirents)) && pm_ids_match_app_hide(ids))
		query->app_hide = rcu_dereference(pm_app_hide_set);
	query->uid = ids->uid;
	query->first = 0;
	if (!pm_ids_eligible_for_apps(ids))
		return;

	apps = rcu_dereference(pm_active_apps);
	if (pm_find_app_first(apps, ids->uid, &first)) {
		query->apps = apps;
		query->first = first;
	}
}

static bool pm_inode_matches(const struct hidden_target *target, dev_t dev, u64 ino)
{
	return target->inode_ok && target->dev == dev && target->ino == ino;
}

static bool pm_match_inode(const struct pm_query *query, dev_t dev, u64 ino,
			   bool dirents)
{
	const struct pm_app_rules *apps = query->apps;
	unsigned int i;

	if (query->legacy) {
		for (i = 0; i < target_count; i++) {
			if (pm_inode_matches(&targets[i], dev, ino))
				return true;
		}
	}
	if (query->app_hide) {
		for (i = 0; i < query->app_hide->count; i++) {
			if (pm_inode_matches(&query->app_hide->targets[i], dev,
					     ino))
				return true;
		}
	}
	if (!apps)
		return false;
	for (i = query->first; i < apps->count && apps->entries[i].uid == query->uid; i++) {
		const struct pm_app_target *entry = &apps->entries[i];

		if ((!dirents || entry->filter_dirents) && pm_inode_matches(&entry->target, dev, ino))
			return true;
	}
	return false;
}

static bool is_target_inode(const struct inode *inode)
{
	struct pm_proc_ids ids;
	const struct pm_app_rules *apps;
	dev_t dev;
	u64 ino;
	unsigned int i, first = 0;
	bool matched = false;

	if (!inode || !inode->i_sb || !inode->i_ino)
		return false;

	ino = inode->i_ino;
	if (!pm_bloom_test(pm_ino_bloom, ino))
		return false;

	dev = inode->i_sb->s_dev;
	pm_read_proc_ids(&ids);

	if (pm_app_hide_inode_match(dev, ino, &ids))
		return true;

	if (target_count && pm_scope_hides_ids(&ids)) {
		for (i = 0; i < target_count; i++) {
			if (pm_inode_matches(&targets[i], dev, ino))
				return true;
		}
	}

	if (!pm_ids_eligible_for_apps(&ids) ||
	    !pm_bloom_test(pm_app_uid_bloom, (u64)ids.uid) ||
	    rcu_access_pointer(pm_active_apps) == NULL)
		return false;

	rcu_read_lock();
	apps = rcu_dereference(pm_active_apps);
	if (pm_find_app_first(apps, ids.uid, &first)) {
		for (i = first; i < apps->count && apps->entries[i].uid == ids.uid; i++) {
			if (pm_inode_matches(&apps->entries[i].target, dev, ino)) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

static inline bool is_denied_uid(uid_t uid)
{
	unsigned int low = 0, high = deny_uid_count;

	while (low < high) {
		unsigned int mid = low + (high - low) / 2;

		if (deny_uid_list[mid] < uid)
			low = mid + 1;
		else if (deny_uid_list[mid] > uid)
			high = mid;
		else
			return true;
	}

	return false;
}

static inline bool is_android_isolated_uid(uid_t uid)
{
	uid_t app_id = uid % ANDROID_USER_OFFSET;

	if (app_id >= ANDROID_ISOLATED_START && app_id <= ANDROID_ISOLATED_END)
		return true;

	/*
	 * App Zygote isolated services (android:useAppZygote="true") and the
	 * App Zygote process itself (the one that runs the zygotePreloadName
	 * Java callback before fork) hold UIDs in 90000-98999. Detectors that
	 * deliberately probe /proc/self/maps or the linker from inside their
	 * own ZygotePreload land here, not in 99000-99999, so we have to
	 * treat this range as isolated as well.
	 */
	return app_id >= ANDROID_APP_ZYGOTE_ISOLATED_START &&
	       app_id <= ANDROID_APP_ZYGOTE_ISOLATED_END;
}

static inline bool pm_ids_match_denied(const struct pm_proc_ids *ids)
{
	if (is_denied_uid(ids->uid))
		return true;
	if (ids->euid != ids->uid && is_denied_uid(ids->euid))
		return true;
	if (ids->fsuid != ids->uid && ids->fsuid != ids->euid &&
	    is_denied_uid(ids->fsuid))
		return true;
	return false;
}

static inline bool pm_ids_match_isolated(const struct pm_proc_ids *ids)
{
	if (is_android_isolated_uid(ids->uid))
		return true;
	if (ids->euid != ids->uid && is_android_isolated_uid(ids->euid))
		return true;
	if (ids->fsuid != ids->uid && ids->fsuid != ids->euid &&
	    is_android_isolated_uid(ids->fsuid))
		return true;
	return false;
}

static bool pm_sdk_sandbox_uid(uid_t uid)
{
	uid_t app_id = uid % ANDROID_USER_OFFSET;

	return uid <= INT_MAX && app_id >= ANDROID_SDK_SANDBOX_START &&
	       app_id <= ANDROID_SDK_SANDBOX_END;
}

static inline bool pm_ids_match_sdk_sandbox(const struct pm_proc_ids *ids)
{
	return pm_sdk_sandbox_uid(ids->uid) ||
	       pm_sdk_sandbox_uid(ids->euid) ||
	       pm_sdk_sandbox_uid(ids->fsuid);
}

/*
 * App-class targets are independent of scope_mode.  Check all three credential
 * IDs so a setuid/fsuid transition cannot bypass the companion-artifact hide.
 * Root and system UIDs are intentionally not in this class; SDK sandbox,
 * isolated, and App Zygote UIDs are included because detectors can run there.
 */
static inline bool pm_ids_match_app_hide(const struct pm_proc_ids *ids)
{
	if (pm_ordinary_app_uid(ids->uid) ||
	    pm_ordinary_app_uid(ids->euid) ||
	    pm_ordinary_app_uid(ids->fsuid))
		return true;
	if (pm_ids_match_sdk_sandbox(ids))
		return true;
	return pm_ids_match_isolated(ids);
}

static bool pm_app_hide_inode_match(dev_t dev, u64 ino,
				    const struct pm_proc_ids *ids)
{
	const struct pm_app_hide_set *set;
	unsigned int i;
	bool matched = false;

	if (!pm_ids_match_app_hide(ids) ||
	    !rcu_access_pointer(pm_app_hide_set))
		return false;

	rcu_read_lock();
	set = rcu_dereference(pm_app_hide_set);
	if (set) {
		for (i = 0; i < set->count; i++) {
			if (pm_inode_matches(&set->targets[i], dev, ino)) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

static inline bool pm_scope_hides_ids(const struct pm_proc_ids *ids)
{
	if (active_scope == SCOPE_GLOBAL)
		return true;

	if (active_scope == SCOPE_ALLOW)
		return deny_uid_count && !pm_ids_match_denied(ids);

	if (READ_ONCE(hide_isolated) && pm_ids_match_isolated(ids))
		return true;

	return pm_ids_match_denied(ids);
}

static int parse_scope_mode(void)
{
	if (!strcmp(scope_mode, "global")) {
		active_scope = SCOPE_GLOBAL;
		return 0;
	}

	if (!strcmp(scope_mode, "deny")) {
		active_scope = SCOPE_DENY;
		return 0;
	}

	if (!strcmp(scope_mode, "allow")) {
		active_scope = SCOPE_ALLOW;
		return 0;
	}

	pr_err(PM_LOG_PREFIX "unsupported scope_mode=%s\n", scope_mode);
	return -EINVAL;
}

static int parse_write_op_policy(void)
{
	if (!strcmp(write_op_policy, "passthrough")) {
		active_write_policy = WRITE_OP_PASSTHROUGH;
		return 0;
	}

	if (!strcmp(write_op_policy, "eacces")) {
		active_write_policy = WRITE_OP_EACCES;
		return 0;
	}

	if (!strcmp(write_op_policy, "enoent")) {
		active_write_policy = WRITE_OP_ENOENT;
		return 0;
	}

	pr_err(PM_LOG_PREFIX "unsupported write_op_policy=%s\n",
	       write_op_policy);
	return -EINVAL;
}

static int pm_compare_uid(const void *a, const void *b)
{
	uid_t left = *(const uid_t *)a;
	uid_t right = *(const uid_t *)b;

	return (left > right) - (left < right);
}

static int add_deny_uid(uid_t uid)
{
	unsigned int i;

	if (deny_uid_count >= MAX_DENY_UIDS) {
		pr_warn(PM_LOG_PREFIX "too many deny UIDs, skip %u\n", uid);
		return -ENOSPC;
	}

	/* Linear scan during init before parse_deny_uids() sorts the array. */
	for (i = 0; i < deny_uid_count; i++) {
		if (deny_uid_list[i] == uid)
			return 0;
	}

	deny_uid_list[deny_uid_count++] = uid;
	pr_info(PM_LOG_PREFIX "deny_uid[%u]=%u\n", deny_uid_count - 1, uid);
	return 0;
}

static int parse_deny_uids(void)
{
	char *buf, *cursor, *item;
	int ret = 0;

	if (!deny_uids[0])
		return 0;

	buf = kstrdup(deny_uids, GFP_KERNEL);
	if (!buf)
		return -ENOMEM;

	cursor = buf;
	while ((item = strsep(&cursor, ",")) != NULL) {
		unsigned int uid;

		item = strim(item);
		if (!*item)
			continue;

		ret = kstrtouint(item, 10, &uid);
		if (ret) {
			pr_warn(PM_LOG_PREFIX "invalid deny uid %s\n", item);
			continue;
		}

		add_deny_uid((uid_t)uid);
	}

	kfree(buf);

	if (deny_uid_count > 1)
		sort(deny_uid_list, deny_uid_count, sizeof(deny_uid_list[0]),
		     pm_compare_uid, NULL);

	if (active_scope == SCOPE_DENY && !deny_uid_count)
		pr_warn(PM_LOG_PREFIX "scope_mode=deny but deny_uids is empty\n");
	if (active_scope == SCOPE_ALLOW && !deny_uid_count)
		pr_warn(PM_LOG_PREFIX "scope_mode=allow but allow UID list is empty; legacy scope disabled\n");

	return 0;
}

static void discover_storage_aliases(void)
{
	struct path path;
	dev_t canon_dev = 0;
	unsigned long long canon_ino = 0;
	bool canon_set = false;
	unsigned int i;

	pm_storage_root_count = 0;

	if (!pm_kern_path || !pm_path_put)
		return;

	for (i = 0; i < ARRAY_SIZE(pm_storage_candidates); i++) {
		struct inode *inode;
		int ret;

		ret = pm_invoke_kern_path(pm_storage_candidates[i],
					  LOOKUP_FOLLOW, &path);
		if (ret)
			continue;

		inode = d_inode(path.dentry);
		if (!inode || !inode->i_sb) {
			pm_invoke_path_put(&path);
			continue;
		}

		if (!canon_set) {
			canon_dev = inode->i_sb->s_dev;
			canon_ino = inode->i_ino;
			canon_set = true;
		} else if (inode->i_sb->s_dev != canon_dev ||
			   inode->i_ino != canon_ino) {
			pm_invoke_path_put(&path);
			continue;
		}
		pm_invoke_path_put(&path);

		strscpy(pm_storage_roots[pm_storage_root_count].path,
			pm_storage_candidates[i],
			sizeof(pm_storage_roots[pm_storage_root_count].path));
		pm_storage_roots[pm_storage_root_count].len =
			strlen(pm_storage_candidates[i]);
		pm_storage_root_count++;
	}

	if (pm_storage_root_count > 1) {
		pr_info(PM_LOG_PREFIX "%u storage alias root(s) active\n",
			pm_storage_root_count - 1);
	}
	if (pm_storage_root_count == 0) {
		pr_warn(PM_LOG_PREFIX
			"no shared-storage alias root resolved (count=%u)\n",
			pm_storage_root_count);
	}
}

static int pm_resolve_target(struct hidden_target *target, const char *path_name)
{
	struct path path;
	struct inode *inode;
	struct dentry *parent;
	int ret;
	size_t plen;
	unsigned int i;

	if (strlen(path_name) >= sizeof(target->path))
		return -ENAMETOOLONG;
	if (!pm_kern_path || !pm_path_put)
		return -ENOENT;

	ret = pm_invoke_kern_path(path_name, 0, &path);
	if (ret)
		return ret;
	inode = d_inode(path.dentry);
	if (!inode || !inode->i_sb) {
		pm_invoke_path_put(&path);
		return -ENOENT;
	}

	target->ino = inode->i_ino;
	target->dev = inode->i_sb->s_dev;
	target->inode_ok = inode->i_ino != 0;
	target->parent_dev = 0;
	target->parent_ino = 0;
	target->parent_ok = false;
	spin_lock(&path.dentry->d_lock);
	parent = path.dentry->d_parent;
	if (parent && parent != path.dentry) {
		struct inode *pinode = d_inode(parent);

		if (pinode && pinode->i_sb && pinode->i_ino) {
			target->parent_dev = pinode->i_sb->s_dev;
			target->parent_ino = pinode->i_ino;
			target->parent_ok = true;
		}
	}
	spin_unlock(&path.dentry->d_lock);
	strscpy(target->path, path_name, sizeof(target->path));
	strscpy(target->path, path_name, sizeof(target->path));
	plen = strlen(target->path);
	while (plen > 1 && target->path[plen - 1] == '/')
		target->path[--plen] = '\0';
	target->path_len = plen;
	{
		size_t slash = plen;

		while (slash > 0 && target->path[slash - 1] != '/')
			slash--;
		target->base_off = slash;
		target->base_len = plen - slash;
	}
	target->under_storage = false;
	for (i = 0; i < pm_storage_root_count; i++) {
		size_t rlen = pm_storage_roots[i].len;

		if (!strncmp(target->path, pm_storage_roots[i].path, rlen) &&
		    (!target->path[rlen] || target->path[rlen] == '/')) {
			target->under_storage = true;
			target->storage_suffix_off = rlen;
			target->storage_suffix_len = plen - rlen;
			break;
		}
	}
	pm_invoke_path_put(&path);
	return 0;
}

static int add_target_path(const char *path_name)
{
	int ret;

	if (target_count == ARRAY_SIZE(targets)) {
		pr_warn(PM_LOG_PREFIX "too many legacy targets, skipping remaining paths\n");
		return -ENOSPC;
	}
	ret = pm_resolve_target(&targets[target_count], path_name);
	if (ret) {
		pr_warn(PM_LOG_PREFIX "cannot resolve legacy target %s: %d\n", path_name, ret);
		return ret;
	}
	if (!targets[target_count].inode_ok)
		WRITE_ONCE(pm_has_path_only_targets, true);
	pr_info(PM_LOG_PREFIX "target[%u] %s ino=%llu dev=%u:%u\n", target_count,
		path_name, targets[target_count].ino, MAJOR(targets[target_count].dev),
		MINOR(targets[target_count].dev));
	target_count++;
	return 0;
}

static int resolve_target_paths(const char *paths)
{
	char *buf, *cursor, *item;
	int ret = -ENOENT;

	buf = kstrdup(paths, GFP_KERNEL);
	if (!buf)
		return -ENOMEM;

	cursor = buf;
	while ((item = strsep(&cursor, ",")) != NULL) {
		item = strim(item);
		if (!*item)
			continue;

		ret = add_target_path(item);
		if (ret && target_count == 0)
			continue;
	}

	kfree(buf);

	if (!target_count)
		return ret;

	return 0;
}

/* Each request refers to exactly one staging generation. A failed add
 * poisons that generation; readers continue to use the last valid commit.
 */
static int pm_compare_owner(const void *a, const void *b)
{
	uid_t left = ((const struct pm_app_target *)a)->uid;
	uid_t right = ((const struct pm_app_target *)b)->uid;

	return (left > right) - (left < right);
}

static bool pm_valid_rule_path(const char *path)
{
	const unsigned char *p = (const unsigned char *)path;
	size_t len;
	bool has_component = false;

	if (!path || path[0] != '/')
		return false;
	len = strlen(path);
	if (len < 2 || len >= TARGET_TEXT_LEN || path[len - 1] == ' ')
		return false;
	for (; *p; p++) {
		if (*p < 32 || *p == 127 || *p == ',' || *p == ';')
			return false;
		if (*p != '/')
			has_component = true;
	}
	return has_component;
}

/*
 * A path the kernel cannot resolve is not fatal for its transaction: the
 * failing add returns the error but leaves the generation usable, and user
 * space leaves the path out and expects a smaller committed count. Such a
 * path does not exist for the app either (e.g. KernelSU's /system/bin/su is
 * only provided to root through syscall hooks and kern_path() never sees it),
 * so there is nothing to hide. Every other failure still poisons the
 * generation.
 */
static bool pm_app_target_skippable(int err)
{
	return err == -ENOENT || err == -ENOTDIR;
}

/* One path per write, separated from the fixed header by one space. */
static int pm_add_app_target(struct pm_app_rules *apps, char *args)
{
	char *uid_text = strsep(&args, " ");
	char *flag = strsep(&args, " ");
	struct pm_app_target *entry;
	size_t arg_len;
	unsigned int uid, i;
	int ret;

	if (!uid_text || kstrtouint(uid_text, 10, &uid) || !pm_ordinary_app_uid(uid) ||
	    !flag || (strcmp(flag, "0") && strcmp(flag, "1")) || !pm_valid_rule_path(args))
		return -EINVAL;
	arg_len = strlen(args);
	while (arg_len > 1 && args[arg_len - 1] == '/')
		args[--arg_len] = '\0';
	if (*flag == '1' && !getdents_registered) {
		pr_warn(PM_LOG_PREFIX "app uid=%u target %s requires getdents64 hook (unavailable)\n",
			uid, args);
		return -EOPNOTSUPP;
	}
	if (apps->count == MAX_APP_TARGETS)
		return -ENOSPC;
	for (i = 0; i < apps->count; i++) {
		if (apps->entries[i].uid == uid && !strcmp(apps->entries[i].target.path, args))
			return -EEXIST;
	}

	/* pm_resolve_target() reports missing helpers as -ENOENT, too. */
	if (!pm_kern_path || !pm_path_put)
		return -EOPNOTSUPP;
	entry = &apps->entries[apps->count];
	ret = pm_resolve_target(&entry->target, args);
	if (ret) {
		pr_warn(PM_LOG_PREFIX "app uid=%u cannot resolve %s: %d%s\n",
			uid, args, ret,
			pm_app_target_skippable(ret) ? " (skipped)" : "");
		return ret;
	}
	if (!entry->target.inode_ok)
		pr_info(PM_LOG_PREFIX
			"app uid=%u target %s has ino=0 (FUSE/unmaterialised); hiding via path-matching hooks only\n",
			uid, entry->target.path);
	entry->uid = uid;
	entry->filter_dirents = *flag == '1';
	apps->count++;
	return 0;
}

static void pm_publish_app_rules(struct pm_app_rules *next)
{
	struct pm_app_rules *previous = rcu_dereference_protected(pm_active_apps,
						lockdep_is_held(&pm_app_rules_lock));
	u64 new_ino[2], new_uid[2];
	bool new_path_only = false;
	bool old_path_only = READ_ONCE(pm_has_path_only_targets);
	bool need_sync = (previous != NULL);

	pm_compute_blooms(next, new_ino, new_uid, &new_path_only);

	if ((pm_ino_bloom[0] & ~new_ino[0]) || (pm_ino_bloom[1] & ~new_ino[1]) ||
	    (pm_app_uid_bloom[0] & ~new_uid[0]) ||
	    (pm_app_uid_bloom[1] & ~new_uid[1]) ||
	    (old_path_only && !new_path_only))
		need_sync = true;

	/* Widen before publishing so concurrent readers never hit false negatives. */
	WRITE_ONCE(pm_ino_bloom[0], pm_ino_bloom[0] | new_ino[0]);
	WRITE_ONCE(pm_ino_bloom[1], pm_ino_bloom[1] | new_ino[1]);
	WRITE_ONCE(pm_app_uid_bloom[0], pm_app_uid_bloom[0] | new_uid[0]);
	WRITE_ONCE(pm_app_uid_bloom[1], pm_app_uid_bloom[1] | new_uid[1]);
	if (new_path_only)
		WRITE_ONCE(pm_has_path_only_targets, true);
	smp_wmb();

	rcu_assign_pointer(pm_active_apps, next);
	if (need_sync) {
		synchronize_rcu();
		WRITE_ONCE(pm_ino_bloom[0], new_ino[0]);
		WRITE_ONCE(pm_ino_bloom[1], new_ino[1]);
		WRITE_ONCE(pm_app_uid_bloom[0], new_uid[0]);
		WRITE_ONCE(pm_app_uid_bloom[1], new_uid[1]);
		WRITE_ONCE(pm_has_path_only_targets, new_path_only);
	}
	if (previous)
		kvfree(previous);
}

static bool pm_hidden_target_same(const struct hidden_target *a,
				  const struct hidden_target *b)
{
	return a->inode_ok == b->inode_ok &&
	       a->dev == b->dev &&
	       a->ino == b->ino &&
	       a->parent_ok == b->parent_ok &&
	       a->parent_dev == b->parent_dev &&
	       a->parent_ino == b->parent_ino &&
	       !strcmp(a->path, b->path);
}

static int pm_canonicalize_app_hide_paths(const char *val, char *canon,
					  size_t canon_sz)
{
	char *buf, *cursor, *item;
	const char *seen[PM_MAX_APP_HIDE_TARGETS];
	unsigned int count = 0, i;
	size_t pos = 0;

	if (!val || !canon || !canon_sz)
		return -EINVAL;
	if (strnlen(val, PM_APP_HIDE_PATHS_LEN) == PM_APP_HIDE_PATHS_LEN)
		return -ENAMETOOLONG;

	buf = kstrdup(val, GFP_KERNEL);
	if (!buf)
		return -ENOMEM;

	canon[0] = '\0';
	cursor = buf;
	while ((item = strsep(&cursor, ",")) != NULL) {
		size_t len;
		bool dup = false;
		int n;

		item = strim(item);
		if (!*item)
			continue;
		len = strlen(item);
		while (len > 1 && item[len - 1] == '/')
			item[--len] = '\0';
		if (!pm_valid_rule_path(item)) {
			kfree(buf);
			return -EINVAL;
		}
		for (i = 0; i < count; i++) {
			if (!strcmp(seen[i], item)) {
				dup = true;
				break;
			}
		}
		if (dup)
			continue;
		if (count >= PM_MAX_APP_HIDE_TARGETS) {
			kfree(buf);
			return -ENOSPC;
		}
		seen[count++] = item;
		n = snprintf(canon + pos, canon_sz - pos,
			     pos ? ",%s" : "%s", item);
		if (n < 0 || (size_t)n >= canon_sz - pos) {
			kfree(buf);
			return -ENOSPC;
		}
		pos += (size_t)n;
	}

	kfree(buf);
	return 0;
}

/*
 * Publish up to PM_MAX_APP_HIDE_TARGETS app-class targets while
 * pm_app_rules_lock is held.  The inode bloom is only widened here; narrowing
 * is left to pm_publish_app_rules(), which already performs the required RCU
 * grace period.  Stale bloom bits are harmless because every actual match
 * still checks the published target set.
 */
static int pm_app_hide_apply_locked(const char *canon)
{
	struct pm_app_hide_set *new_set = NULL;
	struct pm_app_hide_set *old_set;
	u64 ino_bloom[2];
	unsigned int i;
	int ret = 0;

	if (canon[0]) {
		char *buf, *cursor, *item;

		new_set = kzalloc(sizeof(*new_set), GFP_KERNEL);
		if (!new_set)
			return -ENOMEM;
		buf = kstrdup(canon, GFP_KERNEL);
		if (!buf) {
			kfree(new_set);
			return -ENOMEM;
		}
		cursor = buf;
		while ((item = strsep(&cursor, ",")) != NULL) {
			item = strim(item);
			if (!*item)
				continue;
			if (new_set->count >= PM_MAX_APP_HIDE_TARGETS) {
				ret = -ENOSPC;
				break;
			}
			ret = pm_resolve_target(&new_set->targets[new_set->count],
						item);
			if (ret)
				break;
			if (!new_set->targets[new_set->count].inode_ok)
				new_set->has_path_only = true;
			new_set->count++;
		}
		kfree(buf);
		if (ret) {
			kfree(new_set);
			return ret;
		}
		if (!new_set->count) {
			kfree(new_set);
			new_set = NULL;
		}
	}

	old_set = rcu_dereference_protected(pm_app_hide_set,
					    lockdep_is_held(&pm_app_rules_lock));
	if (old_set && new_set && old_set->count == new_set->count) {
		bool same = true;

		for (i = 0; i < new_set->count; i++) {
			if (!pm_hidden_target_same(&old_set->targets[i],
						   &new_set->targets[i])) {
				same = false;
				break;
			}
		}
		if (same) {
			kfree(new_set);
			strscpy(pm_app_hide_path, canon,
				sizeof(pm_app_hide_path));
			WRITE_ONCE(pm_app_hide_resolved, true);
			return 0;
		}
	}

	if (new_set) {
		ino_bloom[0] = READ_ONCE(pm_ino_bloom[0]);
		ino_bloom[1] = READ_ONCE(pm_ino_bloom[1]);
		for (i = 0; i < new_set->count; i++) {
			if (new_set->targets[i].inode_ok)
				pm_bloom_set(ino_bloom,
					     new_set->targets[i].ino);
		}
		WRITE_ONCE(pm_ino_bloom[0], ino_bloom[0]);
		WRITE_ONCE(pm_ino_bloom[1], ino_bloom[1]);
		if (new_set->has_path_only)
			WRITE_ONCE(pm_has_path_only_targets, true);
	}

	/* Publish only after the targets and the prefilter are fully visible. */
	smp_wmb();
	rcu_assign_pointer(pm_app_hide_set, new_set);
	strscpy(pm_app_hide_path, new_set ? canon : "",
		sizeof(pm_app_hide_path));
	WRITE_ONCE(pm_app_hide_resolved, new_set != NULL);

	if (old_set) {
		synchronize_rcu();
		kfree(old_set);
	}
	pr_info(PM_LOG_PREFIX "app-hide targets %s (resolved=%d count=%u)\n",
		(new_set && canon[0]) ? canon : "<none>", new_set != NULL,
		new_set ? new_set->count : 0u);
	return 0;
}

/*
 * A root user can bypass service.sh and rmmod a companion module directly.
 * Trim only the departing module's /sys/module/<name> entry while it is going
 * away, before its sysfs inode can be reused by an unrelated module, keeping
 * any other app-hide entries (e.g. /sys/module/pathmask) active.
 */
static int pm_module_notifier(struct notifier_block *nb, unsigned long action,
			      void *data)
{
	struct module *mod = data;
	char mod_path[TARGET_TEXT_LEN];
	char *copy, *remaining, *cursor, *item;
	size_t mod_len, pos = 0;
	bool dropped = false;

	(void)nb;
	if (action != MODULE_STATE_GOING || !mod || !mod->name[0])
		return NOTIFY_DONE;

	mod_len = (size_t)scnprintf(mod_path, sizeof(mod_path),
				    "/sys/module/%s", mod->name);

	mutex_lock(&pm_app_rules_lock);
	if (!pm_app_hide_ready || !pm_app_hide_path[0]) {
		mutex_unlock(&pm_app_rules_lock);
		return NOTIFY_DONE;
	}

	copy = kstrdup(pm_app_hide_path, GFP_KERNEL);
	remaining = kzalloc(PM_APP_HIDE_PATHS_LEN, GFP_KERNEL);
	if (!copy || !remaining) {
		kfree(copy);
		kfree(remaining);
		mutex_unlock(&pm_app_rules_lock);
		return NOTIFY_DONE;
	}

	cursor = copy;
	while ((item = strsep(&cursor, ",")) != NULL) {
		item = strim(item);
		if (!*item)
			continue;
		if (!strcmp(item, mod_path) ||
		    (!strncmp(item, mod_path, mod_len) &&
		     item[mod_len] == '/')) {
			dropped = true;
			continue;
		}
		if (pos < PM_APP_HIDE_PATHS_LEN) {
			int n = snprintf(remaining + pos,
					 PM_APP_HIDE_PATHS_LEN - pos,
					 pos ? ",%s" : "%s", item);
			if (n > 0 && (size_t)n < PM_APP_HIDE_PATHS_LEN - pos)
				pos += (size_t)n;
		}
	}
	kfree(copy);

	if (dropped)
		(void)pm_app_hide_apply_locked(remaining);
	kfree(remaining);
	mutex_unlock(&pm_app_rules_lock);
	return dropped ? NOTIFY_OK : NOTIFY_DONE;
}

static struct notifier_block pm_module_nb = {
	.notifier_call = pm_module_notifier,
};

/*
 * Drop the module notifier without WARN_ON: a failure here must never turn
 * into a panic on panic_on_warn kernels during init rollback or rmmod.
 * Registration requires both notifier symbols (see
 * pm_invoke_register_module_notifier), so a registered notifier always has a
 * callable unregister helper; a failure can only come from the kernel
 * rejecting the unregister itself, which is logged and otherwise ignored.
 */
static void pm_module_notifier_unregister(void)
{
	int ret;

	if (!pm_module_nb_registered)
		return;
	ret = pm_invoke_unregister_module_notifier(&pm_module_nb);
	if (ret)
		pr_warn(PM_LOG_PREFIX
			"unregister_module_notifier failed: %d\n", ret);
	pm_module_nb_registered = false;
}

static int pm_app_hide_path_set(const char *val, const struct kernel_param *kp)
{
	char *canon;
	int ret;

	(void)kp;
	canon = kzalloc(PM_APP_HIDE_PATHS_LEN, GFP_KERNEL);
	if (!canon)
		return -ENOMEM;

	ret = pm_canonicalize_app_hide_paths(val, canon, PM_APP_HIDE_PATHS_LEN);
	if (ret) {
		kfree(canon);
		return ret;
	}

	mutex_lock(&pm_app_rules_lock);
	if (!pm_app_hide_ready) {
		/* insmod parameters are parsed before pathmask_init(). */
		strscpy(pm_app_hide_path, canon, sizeof(pm_app_hide_path));
		WRITE_ONCE(pm_app_hide_resolved, false);
		ret = 0;
	} else {
		ret = pm_app_hide_apply_locked(canon);
	}
	mutex_unlock(&pm_app_rules_lock);
	kfree(canon);
	return ret;
}

static int pm_app_hide_path_get(char *buf, const struct kernel_param *kp)
{
	int len;

	(void)kp;
	mutex_lock(&pm_app_rules_lock);
	len = scnprintf(buf, PAGE_SIZE, "%s\n", pm_app_hide_path);
	mutex_unlock(&pm_app_rules_lock);
	return len;
}

static const struct kernel_param_ops pm_app_hide_path_ops = {
	.set = pm_app_hide_path_set,
	.get = pm_app_hide_path_get,
};
module_param_cb(app_hide_path, &pm_app_hide_path_ops, NULL, 0600);
MODULE_PARM_DESC(app_hide_path,
		 "Runtime comma-separated paths hidden from app/sandbox/isolated UIDs in every scope mode");

static int pm_app_hide_resolved_get(char *buf, const struct kernel_param *kp)
{
	(void)kp;
	return scnprintf(buf, PAGE_SIZE, "%u\n",
			 READ_ONCE(pm_app_hide_resolved) ? 1 : 0);
}

static const struct kernel_param_ops pm_app_hide_resolved_ops = {
	.get = pm_app_hide_resolved_get,
};
module_param_cb(app_hide_resolved, &pm_app_hide_resolved_ops, NULL, 0400);
MODULE_PARM_DESC(app_hide_resolved,
		 "Whether the runtime app-hide path resolved successfully");

static int pm_app_hide_notifier_get(char *buf, const struct kernel_param *kp)
{
	(void)kp;
	return scnprintf(buf, PAGE_SIZE, "%u\n",
			 READ_ONCE(pm_module_nb_registered) ? 1 : 0);
}

static const struct kernel_param_ops pm_app_hide_notifier_ops = {
	.get = pm_app_hide_notifier_get,
};
module_param_cb(app_hide_notifier, &pm_app_hide_notifier_ops, NULL, 0400);
MODULE_PARM_DESC(app_hide_notifier,
		 "Whether direct module unload automatically clears app_hide_path");

static int pm_app_profiles_set(const char *val, const struct kernel_param *kp)
{
	char *text, *args, *command, *generation_text;
	struct pm_app_rules *next;
	u64 generation;
	int ret = -EINVAL;

	(void)kp;
	mutex_lock(&pm_app_rules_lock);
	if (!pm_app_rules_ready) {
		ret = -EAGAIN;
		goto unlock;
	}
	if (!val || strnlen(val, 512) == 512 || strchr(val, '\n'))
		goto unlock;
	text = kstrdup(val, GFP_KERNEL);
	if (!text) {
		ret = -ENOMEM;
		goto unlock;
	}
	args = text;
	command = strsep(&args, " ");
	generation_text = strsep(&args, " ");
	if (!generation_text || kstrtoull(generation_text, 10, &generation) || !generation)
		goto out;

	if (!strcmp(command, "begin") && !args) {
		next = kvzalloc(sizeof(*next), GFP_KERNEL);
		if (!next) {
			ret = -ENOMEM;
			goto out;
		}
		next->generation = generation;
		kvfree(pm_pending_apps);
		pm_pending_apps = next;
		ret = 0;
		goto out;
	}
	next = pm_pending_apps;
	if (!next || next->generation != generation) {
		ret = -ESTALE;
		goto out;
	}
	if (!strcmp(command, "abort") && !args) {
		pm_pending_apps = NULL;
		kvfree(next);
		ret = 0;
	} else if (next->rejected) {
		ret = -EINVAL;
	} else if (!strcmp(command, "add") && args) {
		ret = pm_add_app_target(next, args);
		if (ret && !pm_app_target_skippable(ret))
			next->rejected = true;
	} else if (!strcmp(command, "commit") && !args) {
		sort(next->entries, next->count, sizeof(next->entries[0]), pm_compare_owner, NULL);
		pm_pending_apps = NULL;
		pm_publish_app_rules(next);
		pr_info(PM_LOG_PREFIX "%u app path(s) committed\n", next->count);
		ret = 0;
	} else {
		next->rejected = true;
	}

out:
	kfree(text);
unlock:
	mutex_unlock(&pm_app_rules_lock);
	return ret;
}

static int pm_app_profiles_get(char *buffer, const struct kernel_param *kp)
{
	const struct pm_app_rules *apps;
	int n;

	(void)kp;
	rcu_read_lock();
	apps = rcu_dereference(pm_active_apps);
	n = scnprintf(buffer, 64, "%llu %u\n",
		      apps ? (unsigned long long)apps->generation : 0ULL,
		      apps ? apps->count : 0);
	rcu_read_unlock();
	return n;
}

static const struct kernel_param_ops pm_app_profiles_ops = {
	.set = pm_app_profiles_set,
	.get = pm_app_profiles_get,
};

module_param_cb(app_profiles, &pm_app_profiles_ops, NULL, 0600);
MODULE_PARM_DESC(app_profiles, "Stage and commit per-app rules; read committed generation and count");

static struct kretprobe kp_inode_perm;
static bool inode_perm_registered;
static atomic_t pm_perm_seen = ATOMIC_INIT(0);
static atomic_t pm_getattr_seen = ATOMIC_INIT(0);

struct inode_perm_data {
	unsigned long matched;
};

/*
 * Hook inode_permission rather than security_inode_permission. The latter is
 * a tiny LSM dispatcher that ThinLTO inlines into its callers on Android GKI
 * 5.15+, leaving the exported symbol live in kallsyms but never actually
 * called -- the kretprobe would attach but never fire.
 *
 * inode_permission's signature differs across kernel versions:
 *   < 5.12: int inode_permission(struct inode *, int)
 *   5.12+:  int inode_permission(struct user_namespace *, struct inode *, int)
 *   6.3+:   int inode_permission(struct mnt_idmap *, struct inode *, int)
 * which shifts the inode argument from x0 to x1 starting with 5.12.
 */
#if LINUX_VERSION_CODE >= KERNEL_VERSION(5, 12, 0)
#define PM_PERM_INODE_REG 1
#else
#define PM_PERM_INODE_REG 0
#endif

/*
 * errno policy for write-class syscalls. inode_permission/vfs_getattr are
 * consulted mid-operation by filesystems (FUSE+BPF does this during
 * mkdir/rename via lookup_one_qstr_excl-style flows), so a blanket -ENOENT
 * override leaks through as the syscall errno: mkdir on a hidden but
 * existing directory reports ENOENT where stock returns EACCES/EEXIST --
 * a deterministic fingerprint. passthrough (default) leaves the return
 * value untouched so the native fs/FUSE policy produces the stock errno;
 * parents of hidden targets are virtually never writable by the probing
 * app, so the native result is the stock one.
 *
 * arm64 only ships the *at variants (no mkdir/rename/link/symlink/rmdir
 * numbers). Kernel threads have no user pt_regs frame; treat them as
 * non-write-class so they keep the legacy behaviour.
 */
static inline bool pm_is_write_class_syscall(void)
{
	int nr;

	if (current->flags & PF_KTHREAD)
		return false;

	nr = syscall_get_nr(current, task_pt_regs(current));
	switch (nr) {
	case __NR_mkdirat:
	case __NR_renameat:
	case __NR_renameat2:
	case __NR_linkat:
	case __NR_symlinkat:
	case __NR_unlinkat:
		return true;
	default:
		return false;
	}
}

static inline void pm_apply_hide_errno(struct pt_regs *regs)
{
	if (pm_is_write_class_syscall()) {
		switch (active_write_policy) {
		case WRITE_OP_PASSTHROUGH:
			return;
		case WRITE_OP_EACCES:
			regs_set_return_value(regs, -EACCES);
			return;
		case WRITE_OP_ENOENT:
			break;
		}
	}

	regs_set_return_value(regs, -ENOENT);
}

static int perm_inode_entry(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct inode_perm_data *d = (struct inode_perm_data *)ri->data;
	struct inode *inode = (struct inode *)regs->regs[PM_PERM_INODE_REG];

	if (unlikely(!atomic_read(&pm_perm_seen)) &&
	    atomic_cmpxchg(&pm_perm_seen, 0, 1) == 0)
		pr_info(PM_LOG_PREFIX "inode_permission hook fired (first time)\n");

	if (!is_target_inode(inode))
		return 1;

	d->matched = 1;
	return 0;
}

static int perm_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct inode_perm_data *d = (struct inode_perm_data *)ri->data;

	if (d->matched)
		pm_apply_hide_errno(regs);
	return 0;
}

static struct kretprobe kp_inode_getattr;

/*
 * Same reasoning as the perm hook: security_inode_getattr is a tiny LSM
 * dispatcher inlined by ThinLTO. vfs_getattr is the actual VFS entry point,
 * exported and large enough that it stays out-of-line. Both functions take
 * `const struct path *` as the first argument, so the entry handler is
 * unchanged.
 */
static int getattr_entry(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct inode_perm_data *d = (struct inode_perm_data *)ri->data;
	struct path *path = (struct path *)regs->regs[0];
	struct inode *inode = NULL;

	if (unlikely(!atomic_read(&pm_getattr_seen)) &&
	    atomic_cmpxchg(&pm_getattr_seen, 0, 1) == 0)
		pr_info(PM_LOG_PREFIX "vfs_getattr hook fired (first time)\n");

	if (path && path->dentry)
		inode = d_inode(path->dentry);

	if (!is_target_inode(inode))
		return 1;

	d->matched = 1;
	return 0;
}

static int getattr_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct inode_perm_data *d = (struct inode_perm_data *)ri->data;

	if (d->matched)
		pm_apply_hide_errno(regs);
	return 0;
}

/*
 * Even though `vfs_getattr` and `inode_permission` are EXPORT_SYMBOL on GKI
 * 5.15+ and our kretprobe attaches to them, ThinLTO can still inline copies
 * of them into in-kernel callers (e.g. vfs_statx, link_path_walk). The
 * kallsyms entry remains valid for module use, but no in-kernel call site
 * actually goes through it, so the kretprobe never fires for stat()/statx()
 * /access()/openat()-into-target. Symbol export does not imply inline
 * immunity on LTO kernels.
 *
 * The arm64 syscall entry stubs (`__arm64_sys_*`) are different: they are
 * stored as function pointers in `sys_call_table[]`, so the linker is forced
 * to keep an out-of-line copy at a fixed address. They sit at the very top
 * of the syscall path, before any inlined VFS dispatch. Hooking them gives
 * a guaranteed interception point for the metadata-leaking syscalls.
 *
 * For openat / openat2 we additionally have to release the fd that the
 * syscall body already allocated before we override the return value to
 * -ENOENT. That requires close_fd(), resolved earlier through kallsyms.
 */
struct syscall_match_data {
	bool matched;
	bool needs_close;
	long err;
};

static atomic_t pm_syscall_seen = ATOMIC_INIT(0);

/*
 * Alias-aware prefix match for one target. Targets under a shared
 * storage root compare against every discovered root spelling, so
 * /sdcard/X, /storage/self/primary/X and /mnt/sdcard/X all hide like
 * the configured /storage/emulated/0/X. Non-storage targets keep the
 * single literal-prefix rule.
 */
static bool pm_target_prefix_match(const char *p,
				   const struct hidden_target *t)
{
	size_t plen;

	if (t->under_storage) {
		const char *suffix = t->path + t->storage_suffix_off;
		unsigned int i;

		for (i = 0; i < pm_storage_root_count; i++) {
			size_t rlen = pm_storage_roots[i].len;
			char next;

			if (strncmp(p, pm_storage_roots[i].path, rlen))
				continue;
			if (strncmp(p + rlen, suffix, t->storage_suffix_len))
				continue;
			next = p[rlen + t->storage_suffix_len];
			if (!next || next == '/')
				return true;
		}
		return false;
	}

	plen = t->path_len;
	if (!plen)
		return false;
	if (strncmp(p, t->path, plen) == 0) {
		char next = p[plen];

		if (!next || next == '/')
			return true;
	}
	return false;
}

static bool pm_app_hide_path_match(const char *p,
				   const struct pm_proc_ids *ids)
{
	const struct pm_app_hide_set *set;
	unsigned int i;
	bool matched = false;

	if (!pm_ids_match_app_hide(ids) ||
	    !rcu_access_pointer(pm_app_hide_set))
		return false;

	rcu_read_lock();
	set = rcu_dereference(pm_app_hide_set);
	if (set) {
		for (i = 0; i < set->count; i++) {
			if (pm_target_prefix_match(p, &set->targets[i])) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

static bool pm_proc_path_scope(struct pm_proc_ids *ids, bool *legacy_out,
			       bool *apps_out)
{
	const struct pm_app_rules *apps;
	unsigned int first = 0;
	bool legacy, eligible, app_hide, has_apps = false;

	pm_read_proc_ids(ids);
	legacy = target_count && pm_scope_hides_ids(ids);
	app_hide = rcu_access_pointer(pm_app_hide_set) &&
		   pm_ids_match_app_hide(ids);
	eligible = pm_ids_eligible_for_apps(ids) &&
		   pm_bloom_test(pm_app_uid_bloom, (u64)ids->uid) &&
		   rcu_access_pointer(pm_active_apps) != NULL;

	if (legacy) {
		*legacy_out = true;
		*apps_out = eligible;
		return true;
	}

	*legacy_out = false;
	if (app_hide) {
		*apps_out = eligible;
		return true;
	}
	if (!eligible) {
		*apps_out = false;
		return false;
	}

	rcu_read_lock();
	apps = rcu_dereference(pm_active_apps);
	if (pm_find_app_first(apps, ids->uid, &first))
		has_apps = true;
	rcu_read_unlock();

	*apps_out = has_apps;
	return has_apps;
}

static bool sys_path_matches_target_scoped(const char *p,
					   const struct pm_proc_ids *ids,
					   bool legacy, bool check_apps)
{
	const struct pm_app_rules *apps;
	unsigned int i, first = 0;
	bool matched = false;

	if (!p || p[0] != '/')
		return false;

	if (pm_app_hide_path_match(p, ids))
		return true;

	if (legacy) {
		for (i = 0; i < target_count; i++) {
			if (pm_target_prefix_match(p, &targets[i]))
				return true;
		}
	}

	if (!check_apps)
		return false;

	rcu_read_lock();
	apps = rcu_dereference(pm_active_apps);
	if (pm_find_app_first(apps, ids->uid, &first)) {
		for (i = first; i < apps->count && apps->entries[i].uid == ids->uid; i++) {
			if (pm_target_prefix_match(p, &apps->entries[i].target)) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

/*
 * Shared core: read filename from user_regs->regs[regno], match against
 * targets, return true if this syscall should be blocked. Called by both
 * read-side and write-side syscall entry handlers. We avoid
 * container_of(ri->rp, ...) because `kretprobe_instance` has no portable
 * `rp` field across the 5.10 / 5.15+ KMI lines (5.15 introduced an `rph`
 * indirection and `get_kretprobe()`, neither exists on 5.10), so each
 * syscall kind gets its own thin entry handler that just sets
 * `needs_close` correctly.
 */
static bool sys_path_match_user_reg_scoped(struct pt_regs *user_regs,
					   unsigned int regno,
					   const struct pm_proc_ids *ids,
					   bool legacy, bool check_apps)
{
	char buf[TARGET_TEXT_LEN];
	long len;

	if (!user_regs)
		return false;

	len = strncpy_from_user(buf,
				(const char __user *)user_regs->regs[regno],
				sizeof(buf));
	if (len <= 0 || len >= sizeof(buf))
		return false;
	buf[sizeof(buf) - 1] = '\0';

	return sys_path_matches_target_scoped(buf, ids, legacy, check_apps);
}

static bool sys_path_match_user_reg(struct pt_regs *regs, unsigned int regno)
{
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];
	struct pm_proc_ids ids;
	bool legacy = false, check_apps = false;

	if (!user_regs)
		return false;
	if (!pm_proc_path_scope(&ids, &legacy, &check_apps))
		return false;

	return sys_path_match_user_reg_scoped(user_regs, regno, &ids,
					      legacy, check_apps);
}

static bool sys_read_path_match_user_reg(struct pt_regs *regs,
					 unsigned int regno)
{
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];
	struct pm_proc_ids ids;
	bool legacy = false, check_apps = false;

	if (!user_regs)
		return false;
	if (!pm_proc_path_scope(&ids, &legacy, &check_apps))
		return false;

	/* Unprofiled apps only need app_hide.  When both VFS hooks are active
	 * and every app-hide target has a valid inode, skip strncpy_from_user()
	 * on every *at syscall and let the VFS hooks handle hiding. */
	if (!legacy && !check_apps && READ_ONCE(vfs_hooks_active) == 2) {
		const struct pm_app_hide_set *set;
		bool need_path;

		rcu_read_lock();
		set = rcu_dereference(pm_app_hide_set);
		need_path = set && set->has_path_only;
		rcu_read_unlock();
		if (!need_path)
			return false;
	}

	return sys_path_match_user_reg_scoped(user_regs, regno, &ids,
					      legacy, check_apps);
}

static int sys_path_entry(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct syscall_match_data *d = (struct syscall_match_data *)ri->data;

	/*
	 * All hooked read-side syscalls share the same prefix:
	 *   sys_xxxat(int dfd, const char __user *filename, ...)
	 * so the user filename pointer always lands in user_regs->regs[1].
	 */
	if (!sys_read_path_match_user_reg(regs, 1))
		return 1;

	d->matched = true;
	d->needs_close = false;
	d->err = -ENOENT;
	if (unlikely(!atomic_read(&pm_syscall_seen)) &&
	    atomic_cmpxchg(&pm_syscall_seen, 0, 1) == 0)
		pr_info(PM_LOG_PREFIX
			"syscall path hook fired (first time)\n");
	return 0;
}

static int sys_openat_entry(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct syscall_match_data *d = (struct syscall_match_data *)ri->data;

	/*
	 * For openat we can only fake -ENOENT if we also have a way to
	 * release the fd the syscall body just allocated. Without close_fd
	 * we'd leak; bail out and let the open succeed rather than corrupt
	 * the fd table.
	 */
	if (!pm_close_fd || !sys_read_path_match_user_reg(regs, 1))
		return 1;

	d->matched = true;
	d->needs_close = true;
	d->err = -ENOENT;

	/*
	 * Under write_op_policy=eacces an open with O_CREAT must present
	 * the absent profile (-EACCES, "create denied on a nonexistent
	 * entry"): on FUSE+redaction storage -ENOENT here is exactly the
	 * signature of an existing-but-hidden object. Plain opens keep
	 * -ENOENT. Flags live in regs[2] for openat.
	 */
	if (active_write_policy == WRITE_OP_EACCES &&
	    (((struct pt_regs *)regs->regs[0])->regs[2] & O_CREAT))
		d->err = -EACCES;

	if (unlikely(!atomic_read(&pm_syscall_seen)) &&
	    atomic_cmpxchg(&pm_syscall_seen, 0, 1) == 0)
		pr_info(PM_LOG_PREFIX
			"syscall path hook fired (first time)\n");
	return 0;
}

/*
 * openat2 variant of the open hook: same semantics, but the flags are the
 * first u64 of struct open_how pointed to by regs[2]. No first-fire log
 * here; the shared pm_syscall_seen counter covers the family.
 */
static int sys_openat2_entry(struct kretprobe_instance *ri,
			     struct pt_regs *regs)
{
	struct syscall_match_data *d = (struct syscall_match_data *)ri->data;
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];

	if (!pm_close_fd || !sys_read_path_match_user_reg(regs, 1))
		return 1;

	d->matched = true;
	d->needs_close = true;
	d->err = -ENOENT;

	if (active_write_policy == WRITE_OP_EACCES && user_regs) {
		u64 how_flags = 0;
		unsigned long not_copied;
		const void __user *how = (const void __user *)user_regs->regs[2];

		/*
		 * Syscall-fallback entry probes run in atomic context: never
		 * fault in the user page here (CONFIG_DEBUG_ATOMIC_SLEEP would
		 * report "sleeping function called from invalid context").
		 * The native syscall reads open_how right after this probe, so
		 * the page is normally resident; if the raw copy comes up
		 * short, keep -ENOENT rather than guessing the flags.
		 */
		if (access_ok(how, sizeof(how_flags))) {
			pagefault_disable();
			not_copied = raw_copy_from_user(&how_flags, how,
							 sizeof(how_flags));
			pagefault_enable();
			if (!not_copied && (how_flags & O_CREAT))
				d->err = -EACCES;
		}
	}

	return 0;
}

static int sys_path_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct syscall_match_data *d = (struct syscall_match_data *)ri->data;
	long ret = (long)regs->regs[0];

	if (!d->matched)
		return 0;

	if (d->needs_close && ret >= 0) {
		/*
		 * The openat body succeeded and ret is the new fd. Close it
		 * before overriding the return value, otherwise the caller
		 * sees -ENOENT but the kernel keeps the fd allocated forever.
		 */
		pm_invoke_close_fd((unsigned int)ret);
	}

	regs_set_return_value(regs, d->err);
	return 0;
}

/*
 * The probe table mirrors a small per-symbol descriptor with its own entry
 * handler so we don't need to pull `struct kretprobe *` out of the live
 * `struct kretprobe_instance` (which would tie us to a specific KMI).
 */
typedef int (*pm_syscall_entry_t)(struct kretprobe_instance *,
				  struct pt_regs *);

static struct pm_syscall_probe {
	const char *symbol;
	const char *short_name;
	pm_syscall_entry_t entry;
	struct kretprobe rp;
	bool registered;
	bool enabled;
} pm_syscall_probes[] = {
	{ .symbol = "__arm64_sys_newfstatat", .short_name = "newfstatat",
	  .entry = sys_path_entry   },
	{ .symbol = "__arm64_sys_statx",      .short_name = "statx",
	  .entry = sys_path_entry   },
	{ .symbol = "__arm64_sys_faccessat",  .short_name = "faccessat",
	  .entry = sys_path_entry   },
	{ .symbol = "__arm64_sys_faccessat2", .short_name = "faccessat2",
	  .entry = sys_path_entry   },
	{ .symbol = "__arm64_sys_readlinkat", .short_name = "readlinkat",
	  .entry = sys_path_entry   },
	{ .symbol = "__arm64_sys_openat",     .short_name = "openat",
	  .entry = sys_openat_entry },
	{ .symbol = "__arm64_sys_openat2",    .short_name = "openat2",
	  .entry = sys_openat2_entry },
};

/*
 * Parse `syscall_hooks=` into per-entry `enabled` flags. Recognised
 * tokens (case-sensitive, surrounding whitespace stripped):
 *
 *   "all"     -> every probe enabled
 *   "none"    -> every probe disabled
 *   shortname -> just that probe enabled (additive)
 *
 * "all" / "none" act as a reset over what came before, so users can
 * write "all,~faccessat"-style expressions as "all" + a follow-up
 * conf-side filter -- but the kernel does not implement the "~"
 * token itself; that's the WebUI's job.
 *
 * When `syscall_hooks` is empty we honour the legacy
 * `enable_syscall_hooks` boolean (1 = all, 0 = none) so older
 * configs keep working unchanged.
 *
 * Returns the number of enabled probes after parsing.
 */
static unsigned int parse_syscall_hooks(void)
{
	char *buf, *cursor, *item;
	unsigned int i, enabled_count = 0;
	bool any_token_seen = false;

	for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++)
		pm_syscall_probes[i].enabled = false;

	if (!syscall_hooks[0]) {
		/* Legacy path. */
		if (enable_syscall_hooks) {
			for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++)
				pm_syscall_probes[i].enabled = true;
			return ARRAY_SIZE(pm_syscall_probes);
		}
		return 0;
	}

	buf = kstrdup(syscall_hooks, GFP_KERNEL);
	if (!buf) {
		pr_warn(PM_LOG_PREFIX
			"kstrdup(syscall_hooks) failed, treating as 'none'\n");
		return 0;
	}

	cursor = buf;
	while ((item = strsep(&cursor, ",")) != NULL) {
		item = strim(item);
		if (!*item)
			continue;
		any_token_seen = true;

		if (!strcmp(item, "all")) {
			for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++)
				pm_syscall_probes[i].enabled = true;
			continue;
		}
		if (!strcmp(item, "none")) {
			for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++)
				pm_syscall_probes[i].enabled = false;
			continue;
		}

		for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++) {
			if (!strcmp(item, pm_syscall_probes[i].short_name)) {
				pm_syscall_probes[i].enabled = true;
				break;
			}
		}
		if (i == ARRAY_SIZE(pm_syscall_probes))
			pr_warn(PM_LOG_PREFIX
				"unknown syscall_hooks token '%s' (ignored)\n",
				item);
	}

	kfree(buf);

	/*
	 * If the conf had only whitespace tokens, treat that the same as
	 * empty -> fall back to the legacy boolean. Any concrete token
	 * (even an unrecognised one) means the user intended a subset.
	 */
	if (!any_token_seen) {
		if (enable_syscall_hooks) {
			for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++)
				pm_syscall_probes[i].enabled = true;
			return ARRAY_SIZE(pm_syscall_probes);
		}
		return 0;
	}

	for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++)
		if (pm_syscall_probes[i].enabled)
			enabled_count++;
	return enabled_count;
}

static void register_syscall_hooks(void)
{
	unsigned int i;

	for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++) {
		struct pm_syscall_probe *p = &pm_syscall_probes[i];
		int ret;

		if (!p->enabled) {
			pr_info(PM_LOG_PREFIX "skip %s (disabled)\n",
				p->symbol);
			continue;
		}

		p->rp.kp.symbol_name = p->symbol;
		p->rp.entry_handler = p->entry;
		p->rp.handler = sys_path_exit;
		p->rp.data_size = sizeof(struct syscall_match_data);
		p->rp.maxactive = 40;

		ret = register_kretprobe(&p->rp);
		if (ret) {
			/*
			 * Some older kernels lack faccessat2 etc. Tolerate
			 * per-symbol failure: keep the rest of the syscall
			 * hooks active and just log the missing one.
			 */
			pr_warn(PM_LOG_PREFIX
				"register_kretprobe(%s) failed: %d (skip)\n",
				p->symbol, ret);
			continue;
		}
		p->registered = true;
		pr_info(PM_LOG_PREFIX "hooked %s\n", p->symbol);
	}
}

static void unregister_syscall_hooks(void)
{
	unsigned int i;

	for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++) {
		struct pm_syscall_probe *p = &pm_syscall_probes[i];

		if (p->registered) {
			unregister_kretprobe(&p->rp);
			p->registered = false;
		}
	}
}

/*
 * Write-class syscall hooks, active only with write_op_policy=eacces.
 * The inode_permission level cannot shape mkdir/rename errno on FUSE+BPF
 * storage: the ENOENT there is produced by Android's native package
 * redaction during lookup and never passes through a permission check we
 * can hook. The syscall entry stubs are the guaranteed interception point
 * (same reasoning as the read-side fallback hooks above), so we rewrite
 * the final errno to make a hidden-but-existing path present the exact
 * profile of a genuinely absent one:
 *
 *   mkdirat / linkat / symlinkat / renameat(dst)  -> -EACCES
 *   unlinkat / renameat(src)                      -> -ENOENT
 */
struct write_syscall_data {
	bool matched;
	long err;
};

static atomic_t pm_write_seen = ATOMIC_INIT(0);

static void write_match_log_once(void)
{
	if (unlikely(!atomic_read(&pm_write_seen)) &&
	    atomic_cmpxchg(&pm_write_seen, 0, 1) == 0)
		pr_info(PM_LOG_PREFIX
			"write-class syscall hook fired (first time)\n");
}

static int sys_mkdirat_entry(struct kretprobe_instance *ri,
			     struct pt_regs *regs)
{
	struct write_syscall_data *d = (struct write_syscall_data *)ri->data;

	if (!sys_path_match_user_reg(regs, 1))
		return 1;

	d->matched = true;
	d->err = -EACCES;
	write_match_log_once();
	return 0;
}

static int sys_unlinkat_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs)
{
	struct write_syscall_data *d = (struct write_syscall_data *)ri->data;

	if (!sys_path_match_user_reg(regs, 1))
		return 1;

	d->matched = true;
	d->err = -ENOENT;
	write_match_log_once();
	return 0;
}

/*
 * renameat/renameat2/linkat carry two paths: oldpath in regs[1] and
 * newpath in regs[3]. A hidden source means "absent" (-ENOENT); a hidden
 * destination means "not writable" (-EACCES). Source wins when both hit.
 */
static int sys_two_path_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs)
{
	struct write_syscall_data *d = (struct write_syscall_data *)ri->data;
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];
	struct pm_proc_ids ids;
	bool legacy = false, check_apps = false;

	if (!user_regs || !pm_proc_path_scope(&ids, &legacy, &check_apps))
		return 1;

	if (sys_path_match_user_reg_scoped(user_regs, 1, &ids, legacy, check_apps)) {
		d->matched = true;
		d->err = -ENOENT;
	} else if (sys_path_match_user_reg_scoped(user_regs, 3, &ids, legacy,
						  check_apps)) {
		d->matched = true;
		d->err = -EACCES;
	} else {
		return 1;
	}

	write_match_log_once();
	return 0;
}

/*
 * symlinkat(target, newdfd, linkpath): regs[1] is the symlink content
 * string, not a lookup target; the path being created is regs[2].
 */
static int sys_symlinkat_entry(struct kretprobe_instance *ri,
			       struct pt_regs *regs)
{
	struct write_syscall_data *d = (struct write_syscall_data *)ri->data;

	if (!sys_path_match_user_reg(regs, 2))
		return 1;

	d->matched = true;
	d->err = -EACCES;
	write_match_log_once();
	return 0;
}

static int sys_write_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct write_syscall_data *d = (struct write_syscall_data *)ri->data;

	if (d->matched)
		regs_set_return_value(regs, d->err);
	return 0;
}

static struct pm_write_probe {
	const char *symbol;
	pm_syscall_entry_t entry;
	struct kretprobe rp;
	bool registered;
} pm_write_probes[] = {
	{ .symbol = "__arm64_sys_mkdirat",   .entry = sys_mkdirat_entry },
	{ .symbol = "__arm64_sys_unlinkat",  .entry = sys_unlinkat_entry },
	{ .symbol = "__arm64_sys_renameat",  .entry = sys_two_path_entry },
	{ .symbol = "__arm64_sys_renameat2", .entry = sys_two_path_entry },
	{ .symbol = "__arm64_sys_linkat",    .entry = sys_two_path_entry },
	{ .symbol = "__arm64_sys_symlinkat", .entry = sys_symlinkat_entry },
};

static void register_write_hooks(void)
{
	unsigned int i;

	for (i = 0; i < ARRAY_SIZE(pm_write_probes); i++) {
		struct pm_write_probe *p = &pm_write_probes[i];
		int ret;

		p->rp.kp.symbol_name = p->symbol;
		p->rp.entry_handler = p->entry;
		p->rp.handler = sys_write_exit;
		p->rp.data_size = sizeof(struct write_syscall_data);
		p->rp.maxactive = 40;

		ret = register_kretprobe(&p->rp);
		if (ret) {
			pr_warn(PM_LOG_PREFIX
				"register_kretprobe(%s) failed: %d (skip)\n",
				p->symbol, ret);
			continue;
		}
		p->registered = true;
		pr_info(PM_LOG_PREFIX "hooked %s (write-class)\n",
			p->symbol);
	}
}

static void unregister_write_hooks(void)
{
	unsigned int i;

	for (i = 0; i < ARRAY_SIZE(pm_write_probes); i++) {
		struct pm_write_probe *p = &pm_write_probes[i];

		if (p->registered) {
			unregister_kretprobe(&p->rp);
			p->registered = false;
		}
	}
}

#define GETDENTS_BUF_LIMIT 65536u

static struct kretprobe kp_getdents;

struct getdents_cb_data {
	struct linux_dirent64 __user *dirent;
	unsigned int fd;
	unsigned int len;
	dev_t dir_dev;
	u64 dir_ino;
	struct pm_proc_ids ids;
};

static bool pm_get_directory(unsigned int fd, dev_t *dev, u64 *ino)
{
	struct file *file = fget(fd);
	struct inode *inode;
	bool known = false;

	if (!file)
		return false;
	inode = file_inode(file);
	if (inode && inode->i_sb && inode->i_ino && S_ISDIR(inode->i_mode)) {
		*dev = inode->i_sb->s_dev;
		*ino = inode->i_ino;
		known = true;
	}
	fput(file);
	return known;
}

static bool pm_target_matches_parent_dir(const struct hidden_target *target,
					 dev_t dir_dev, u64 dir_ino)
{
	if (!target->inode_ok)
		return false;
	if (!target->parent_ok)
		return target->dev == dir_dev;
	return target->parent_dev == dir_dev && target->parent_ino == dir_ino;
}

static bool pm_app_hide_parent_match(dev_t dir_dev, u64 dir_ino,
				     const struct pm_proc_ids *ids)
{
	const struct pm_app_hide_set *set;
	unsigned int i;
	bool matched = false;

	if (!pm_ids_match_app_hide(ids) ||
	    !rcu_access_pointer(pm_app_hide_set))
		return false;

	rcu_read_lock();
	set = rcu_dereference(pm_app_hide_set);
	if (set) {
		for (i = 0; i < set->count; i++) {
			if (pm_target_matches_parent_dir(&set->targets[i],
							 dir_dev, dir_ino)) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

static bool pm_dir_has_hidden_children(const struct pm_proc_ids *ids,
					bool legacy, bool check_apps,
					dev_t dir_dev, u64 dir_ino)
{
	const struct pm_app_rules *apps;
	unsigned int i, first = 0;
	bool matched = false;

	if (pm_app_hide_parent_match(dir_dev, dir_ino, ids))
		return true;

	if (legacy) {
		for (i = 0; i < target_count; i++) {
			if (pm_target_matches_parent_dir(&targets[i], dir_dev,
							 dir_ino))
				return true;
		}
	}

	if (!check_apps)
		return false;

	rcu_read_lock();
	apps = rcu_dereference(pm_active_apps);
	if (pm_find_app_first(apps, ids->uid, &first)) {
		for (i = first; i < apps->count && apps->entries[i].uid == ids->uid; i++) {
			const struct pm_app_target *entry = &apps->entries[i];

			if (entry->filter_dirents &&
			    pm_target_matches_parent_dir(&entry->target,
							 dir_dev, dir_ino)) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

static int getdents_entry(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct getdents_cb_data *d = (struct getdents_cb_data *)ri->data;
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];
	bool legacy, check_apps, app_hide;

	if (!user_regs)
		return 1;

	pm_read_proc_ids(&d->ids);
	legacy = target_count && READ_ONCE(hide_dirents) &&
		 pm_scope_hides_ids(&d->ids);
	check_apps = pm_ids_eligible_for_apps(&d->ids) &&
		     pm_bloom_test(pm_app_uid_bloom, (u64)d->ids.uid) &&
		     rcu_access_pointer(pm_active_apps) != NULL;
	app_hide = READ_ONCE(hide_dirents) &&
		   rcu_access_pointer(pm_app_hide_set) &&
		   pm_ids_match_app_hide(&d->ids);

	if (!legacy && !app_hide) {
		const struct pm_app_rules *apps;
		unsigned int i, first = 0;
		bool has_dirent_app = false;

		if (!check_apps)
			return 1;

		rcu_read_lock();
		apps = rcu_dereference(pm_active_apps);
		if (pm_find_app_first(apps, d->ids.uid, &first)) {
			for (i = first; i < apps->count && apps->entries[i].uid == d->ids.uid; i++) {
				if (apps->entries[i].filter_dirents) {
					has_dirent_app = true;
					break;
				}
			}
		}
		rcu_read_unlock();
		if (!has_dirent_app)
			return 1;
	}

	d->fd = (unsigned int)user_regs->regs[0];
	d->dirent = (struct linux_dirent64 __user *)user_regs->regs[1];
	d->len = min((unsigned int)user_regs->regs[2], GETDENTS_BUF_LIMIT);
	if (!d->len || !d->dirent ||
	    !pm_get_directory(d->fd, &d->dir_dev, &d->dir_ino))
		return 1;

	if (!pm_dir_has_hidden_children(&d->ids, legacy, check_apps,
					d->dir_dev, d->dir_ino))
		return 1;

	return 0;
}

static int getdents_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct getdents_cb_data *d = (struct getdents_cb_data *)ri->data;
	long ret = regs->regs[0];
	struct linux_dirent64 *kbuf, *prev, *cur;
	struct pm_query query;
	dev_t dev;
	u64 ino;
	long bpos, new_len;
	const size_t hdr_off = offsetof(struct linux_dirent64, d_name);
	const size_t min_reclen = offsetof(struct linux_dirent64, d_name) + 1;
	bool modified = false;

	if (ret <= 0 || !d->dirent || (size_t)ret > d->len)
		return 0;
	/* The fd could have changed while the syscall was running. */
	if (!pm_get_directory(d->fd, &dev, &ino) || dev != d->dir_dev || ino != d->dir_ino)
		return 0;

	kbuf = kmalloc(ret, GFP_ATOMIC);
	if (!kbuf)
		return 0;
	/*
	 * kretprobe handlers run in atomic context (preemption disabled),
	 * so copy_from_user()/copy_to_user() must never fault in user pages
	 * here -- that would trip CONFIG_DEBUG_ATOMIC_SLEEP ("sleeping
	 * function called from invalid context").  The dirent buffer was
	 * just written by the getdents64 syscall itself, so its pages are
	 * resident; use raw copies with pagefaults disabled and simply skip
	 * filtering for this call if a page is unexpectedly not present.
	 */
	if (!access_ok(d->dirent, ret))
		goto out;
	pagefault_disable();
	if (raw_copy_from_user(kbuf, d->dirent, ret)) {
		pagefault_enable();
		goto out;
	}
	pagefault_enable();

	prev = NULL;
	bpos = 0;
	new_len = ret;

	rcu_read_lock();
	pm_prepare_query(&query, &d->ids, true);
	while (bpos + (long)hdr_off < new_len) {
		unsigned short reclen;

		cur = (struct linux_dirent64 *)((char *)kbuf + bpos);
		reclen = cur->d_reclen;

		if (reclen < min_reclen || reclen > new_len - bpos)
			break;

		if (pm_match_inode(&query, dev, cur->d_ino, true)) {
			modified = true;
			if (prev) {
				if ((unsigned int)prev->d_reclen + reclen <= 65535u) {
					prev->d_reclen += reclen;
					bpos += reclen;
					continue;
				}
			}

			new_len -= reclen;
			if (new_len > bpos)
				memmove(cur, (char *)cur + reclen, new_len - bpos);
			continue;
		}

		prev = cur;
		bpos += reclen;
	}
	rcu_read_unlock();

	if (modified) {
		unsigned long not_copied;

		pagefault_disable();
		not_copied = raw_copy_to_user(d->dirent, kbuf, new_len);
		pagefault_enable();
		if (not_copied)
			pr_warn_ratelimited(PM_LOG_PREFIX "copy_to_user failed\n");
		else
			regs->regs[0] = new_len;
	}

out:
	kfree(kbuf);
	return 0;
}

static int pm_register_getdents_hook(void)
{
	int ret;

	kp_getdents.kp.symbol_name = "__arm64_sys_getdents64";
	kp_getdents.entry_handler = getdents_entry;
	kp_getdents.handler = getdents_exit;
	kp_getdents.data_size = sizeof(struct getdents_cb_data);
	kp_getdents.maxactive = 20;
	ret = register_kretprobe(&kp_getdents);
	if (!ret) {
		getdents_registered = true;
		pr_info(PM_LOG_PREFIX "hooked __arm64_sys_getdents64\n");
	}
	return ret;
}

static bool path_lookupat_registered;
static bool do_filp_open_registered;
static struct kretprobe kp_path_lookupat;
static struct kretprobe kp_do_filp_open;
static atomic_t pm_vfs_lookup_seen = ATOMIC_INIT(0);
static atomic_t pm_vfs_open_seen = ATOMIC_INIT(0);

struct pm_lookup_data {
	struct path *path;
	struct pm_proc_ids ids;
	bool legacy;
	bool check_apps;
};

struct pm_open_data {
	int dfd;
	struct filename *pathname;
	bool is_creat;
	struct pm_proc_ids ids;
	bool legacy;
	bool check_apps;
};

static inline bool pm_is_pure_kthread(void)
{
	return (current->flags & PF_KTHREAD) && !(current->flags & PF_IO_WORKER);
}

static bool pm_dev_has_targets(bool legacy, const struct pm_app_rules *apps,
			       uid_t uid, unsigned int first, dev_t dev)
{
	unsigned int i;

	if (legacy) {
		for (i = 0; i < target_count; i++) {
			if (targets[i].inode_ok && targets[i].dev == dev)
				return true;
		}
	}
	if (apps) {
		for (i = first; i < apps->count && apps->entries[i].uid == uid; i++) {
			const struct hidden_target *t = &apps->entries[i].target;

			if (t->inode_ok && t->dev == dev)
				return true;
		}
	}
	return false;
}

static bool pm_app_hide_dev_has_target(const struct pm_app_hide_set *set,
				       dev_t dev)
{
	unsigned int i;

	if (!set)
		return false;
	for (i = 0; i < set->count; i++) {
		if (set->targets[i].inode_ok && set->targets[i].dev == dev)
			return true;
	}
	return false;
}

static bool pm_dentry_is_hidden(struct dentry *dentry,
				const struct pm_proc_ids *ids,
				bool legacy, bool check_apps)
{
	const struct pm_app_rules *apps = NULL;
	const struct pm_app_hide_set *app_hide = NULL;
	struct super_block *sb;
	struct dentry *cur;
	dev_t dev;
	unsigned int first = 0;
	unsigned int depth;
	bool matched = false;

	if (!dentry)
		return false;
	sb = READ_ONCE(dentry->d_sb);
	if (!sb)
		return false;
	dev = sb->s_dev;

	rcu_read_lock();
	if (pm_ids_match_app_hide(ids))
		app_hide = rcu_dereference(pm_app_hide_set);
	if (check_apps) {
		apps = rcu_dereference(pm_active_apps);
		if (!pm_find_app_first(apps, ids->uid, &first))
			apps = NULL;
	}
	if (!pm_dev_has_targets(legacy, apps, ids->uid, first, dev) &&
	    !pm_app_hide_dev_has_target(app_hide, dev))
		goto out_unlock;

	cur = dentry;
	for (depth = 0; depth < 64 && cur; depth++) {
		struct inode *inode = d_inode(cur);
		struct dentry *parent;

		if (inode && inode->i_ino) {
			unsigned int i;
			u64 ino = inode->i_ino;

			if (legacy) {
				for (i = 0; i < target_count; i++) {
					if (pm_inode_matches(&targets[i], dev,
							     ino)) {
						matched = true;
						goto out_unlock;
					}
				}
			}
			if (app_hide) {
				for (i = 0; i < app_hide->count; i++) {
					if (pm_inode_matches(
						    &app_hide->targets[i],
						    dev, ino)) {
						matched = true;
						goto out_unlock;
					}
				}
			}
			if (apps) {
				for (i = first;
				     i < apps->count &&
				     apps->entries[i].uid == ids->uid;
				     i++) {
					if (pm_inode_matches(
						    &apps->entries[i].target,
						    dev, ino)) {
						matched = true;
						goto out_unlock;
					}
				}
			}
		}

		parent = READ_ONCE(cur->d_parent);
		if (!parent || parent == cur)
			break;
		cur = parent;
	}

out_unlock:
	rcu_read_unlock();
	return matched;
}

static noinline bool pm_path_matches_d_path(const struct path *path,
					    const struct pm_proc_ids *ids,
					    bool legacy, bool check_apps)
{
	char buf[TARGET_TEXT_LEN * 2];
	char *p;

	if (!pm_d_path)
		return false;
	p = pm_invoke_d_path(path, buf, sizeof(buf));
	if (IS_ERR_OR_NULL(p))
		return false;
	return sys_path_matches_target_scoped(p, ids, legacy, check_apps);
}

static bool pm_path_is_hidden(const struct path *path,
			      const struct pm_proc_ids *ids,
			      bool legacy, bool check_apps)
{
	if (!path || !path->dentry)
		return false;
	if (pm_dentry_is_hidden(path->dentry, ids, legacy, check_apps))
		return true;
	if (READ_ONCE(pm_has_path_only_targets))
		return pm_path_matches_d_path(path, ids, legacy, check_apps);
	return false;
}

static bool pm_get_dfd_dir(int dfd, dev_t *dev, u64 *ino)
{
	if (dfd == AT_FDCWD) {
		struct fs_struct *fs = current->fs;
		struct dentry *dentry;
		struct inode *inode;
		struct super_block *sb;
		unsigned long ino_val;
		bool known = false;

		if (!fs)
			return false;
		rcu_read_lock();
		dentry = READ_ONCE(fs->pwd.dentry);
		if (dentry) {
			inode = d_inode_rcu(dentry);
			if (inode) {
				sb = READ_ONCE(inode->i_sb);
				ino_val = READ_ONCE(inode->i_ino);
				if (sb && ino_val) {
					*dev = sb->s_dev;
					*ino = ino_val;
					known = true;
				}
			}
		}
		rcu_read_unlock();
		return known;
	}

	if (dfd < 0)
		return false;
	return pm_get_directory((unsigned int)dfd, dev, ino);
}

static bool pm_relpath_matches_target(const char *rel, dev_t dir_dev,
				      u64 dir_ino,
				      const struct hidden_target *t)
{
	const char *base;
	char next;

	if (!t->parent_ok || !t->base_len)
		return false;
	if (t->parent_dev != dir_dev || t->parent_ino != dir_ino)
		return false;

	base = t->path + t->base_off;
	if (strncmp(rel, base, t->base_len) != 0)
		return false;
	next = rel[t->base_len];
	return !next || next == '/';
}

static bool pm_open_err_matches_target(int dfd, const char *name,
				       const struct pm_proc_ids *ids,
				       bool legacy, bool check_apps)
{
	const struct pm_app_rules *apps;
	const struct pm_app_hide_set *app_hide;
	dev_t dir_dev = 0;
	u64 dir_ino = 0;
	unsigned int i, first = 0;
	bool matched = false;

	if (!name || !name[0])
		return false;

	if (name[0] == '/')
		return sys_path_matches_target_scoped(name, ids, legacy,
						      check_apps);

	while (name[0] == '.' && name[1] == '/') {
		name += 2;
		while (name[0] == '/')
			name++;
	}
	if (!name[0])
		return false;

	if (!pm_get_dfd_dir(dfd, &dir_dev, &dir_ino))
		return false;

	if (legacy) {
		for (i = 0; i < target_count; i++) {
			if (pm_relpath_matches_target(name, dir_dev, dir_ino,
						      &targets[i]))
				return true;
		}
	}

	if (pm_ids_match_app_hide(ids) &&
	    rcu_access_pointer(pm_app_hide_set)) {
		rcu_read_lock();
		app_hide = rcu_dereference(pm_app_hide_set);
		if (app_hide) {
			for (i = 0; i < app_hide->count; i++) {
				if (pm_relpath_matches_target(
					    name, dir_dev, dir_ino,
					    &app_hide->targets[i])) {
					rcu_read_unlock();
					return true;
				}
			}
		}
		rcu_read_unlock();
	}

	if (!check_apps)
		return false;

	rcu_read_lock();
	apps = rcu_dereference(pm_active_apps);
	if (pm_find_app_first(apps, ids->uid, &first)) {
		for (i = first; i < apps->count && apps->entries[i].uid == ids->uid; i++) {
			if (pm_relpath_matches_target(name, dir_dev, dir_ino,
						      &apps->entries[i].target)) {
				matched = true;
				break;
			}
		}
	}
	rcu_read_unlock();
	return matched;
}

static int path_lookupat_entry(struct kretprobe_instance *ri,
			       struct pt_regs *regs)
{
	struct pm_lookup_data *d = (struct pm_lookup_data *)ri->data;

	if (unlikely(current == READ_ONCE(pm_resolving_task)) ||
	    pm_is_pure_kthread() || !regs->regs[2])
		return 1;

	/*
	 * Skip the kretprobe return trampoline for __NR_truncate (arm64
	 * syscall 45): APatch/KernelPatch timing probes compare
	 * truncate(128B) against truncate(""), and arming the exit
	 * trampoline adds an extra BRK round-trip only to the 128-byte
	 * branch.
	 */
	if (!(current->flags & PF_KTHREAD) &&
	    syscall_get_nr(current, task_pt_regs(current)) == __NR_truncate)
		return 1;

	if (!pm_proc_path_scope(&d->ids, &d->legacy, &d->check_apps))
		return 1;

	d->path = (struct path *)regs->regs[2];
	return 0;
}

static int path_lookupat_exit(struct kretprobe_instance *ri,
			      struct pt_regs *regs)
{
	struct pm_lookup_data *d = (struct pm_lookup_data *)ri->data;

	if ((long)regs_return_value(regs) != 0 || !d->path || !d->path->dentry)
		return 0;

	if (!pm_path_is_hidden(d->path, &d->ids, d->legacy, d->check_apps))
		return 0;

	if (pm_is_write_class_syscall() &&
	    active_write_policy == WRITE_OP_PASSTHROUGH)
		return 0;

	if (unlikely(!atomic_read(&pm_vfs_lookup_seen)) &&
	    atomic_cmpxchg(&pm_vfs_lookup_seen, 0, 1) == 0)
		pr_info(PM_LOG_PREFIX "path_lookupat hook fired (first time)\n");

	if (pm_schedule_path_put(d->path)) {
		d->path->mnt = NULL;
		d->path->dentry = NULL;
		regs_set_return_value(regs, -ENOENT);
	}
	return 0;
}

static int do_filp_open_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs)
{
	struct pm_open_data *d = (struct pm_open_data *)ri->data;

	if (unlikely(current == READ_ONCE(pm_resolving_task)) ||
	    pm_is_pure_kthread())
		return 1;

	if (!pm_proc_path_scope(&d->ids, &d->legacy, &d->check_apps))
		return 1;

	d->dfd = (int)regs->regs[0];
	d->pathname = (struct filename *)regs->regs[1];
	/* op->open_flag is the first int of struct open_flags. */
	d->is_creat = regs->regs[2] &&
		      ((*(const int *)regs->regs[2]) & O_CREAT);
	return 0;
}

static int do_filp_open_exit(struct kretprobe_instance *ri,
			     struct pt_regs *regs)
{
	struct pm_open_data *d = (struct pm_open_data *)ri->data;
	struct file *filp = (struct file *)(unsigned long)regs_return_value(regs);
	long hide_err;

	hide_err = (active_write_policy == WRITE_OP_EACCES && d->is_creat)
		   ? -EACCES
		   : -ENOENT;

	if (!IS_ERR_OR_NULL(filp)) {
		if (!pm_path_is_hidden(&filp->f_path, &d->ids, d->legacy,
				       d->check_apps))
			return 0;

		if (unlikely(!atomic_read(&pm_vfs_open_seen)) &&
		    atomic_cmpxchg(&pm_vfs_open_seen, 0, 1) == 0)
			pr_info(PM_LOG_PREFIX
				"do_filp_open hook fired (first time)\n");

		fput(filp);
		regs_set_return_value(regs, (unsigned long)ERR_PTR(hide_err));
		return 0;
	}

	if (IS_ERR(filp)) {
		long ferr = PTR_ERR(filp);

		if ((ferr == -EACCES || ferr == -EISDIR || ferr == -EEXIST ||
		     ferr == -ENOTDIR || ferr == -EROFS || ferr == -EPERM ||
		     ferr == -ELOOP) &&
		    d->pathname && !IS_ERR(d->pathname) && d->pathname->name &&
		    pm_open_err_matches_target(d->dfd, d->pathname->name,
					       &d->ids, d->legacy,
					       d->check_apps)) {
			if (unlikely(!atomic_read(&pm_vfs_open_seen)) &&
			    atomic_cmpxchg(&pm_vfs_open_seen, 0, 1) == 0)
				pr_info(PM_LOG_PREFIX
					"do_filp_open hook fired (first time)\n");

			regs_set_return_value(regs,
					      (unsigned long)ERR_PTR(hide_err));
		}
	}

	return 0;
}

static int register_one_vfs_probe(struct kretprobe *rp, const char *sym,
				  kretprobe_handler_t entry,
				  kretprobe_handler_t exit_fn,
				  size_t data_size)
{
	unsigned long addr;
	int ret;

	memset(rp, 0, sizeof(*rp));
	addr = pm_symres_lookup(&pm_symres, sym, PM_LOG_PREFIX);
	if (addr)
		rp->kp.addr = (kprobe_opcode_t *)addr;
	else
		rp->kp.symbol_name = sym;
	rp->entry_handler = entry;
	rp->handler = exit_fn;
	rp->data_size = data_size;
	rp->maxactive = 512;

	ret = register_kretprobe(rp);
	if (ret)
		pr_warn(PM_LOG_PREFIX "register_kretprobe(%s) failed: %d\n",
			sym, ret);
	else
		pr_info(PM_LOG_PREFIX "hooked %s (VFS)\n", sym);
	return ret;
}

static void register_vfs_lookup_hooks(void)
{
	vfs_hooks_active = 0;

	pm_put_wq = alloc_workqueue("pm_put", WQ_UNBOUND, 0);
	if (!pm_put_wq) {
		pr_warn(PM_LOG_PREFIX
			"alloc_workqueue(pm_put) failed; skipping path_lookupat\n");
	} else if (!register_one_vfs_probe(&kp_path_lookupat, "path_lookupat",
					   path_lookupat_entry,
					   path_lookupat_exit,
					   sizeof(struct pm_lookup_data))) {
		path_lookupat_registered = true;
		vfs_hooks_active++;
	} else {
		destroy_workqueue(pm_put_wq);
		pm_put_wq = NULL;
	}

	if (!register_one_vfs_probe(&kp_do_filp_open, "do_filp_open",
				    do_filp_open_entry, do_filp_open_exit,
				    sizeof(struct pm_open_data))) {
		do_filp_open_registered = true;
		vfs_hooks_active++;
	}
}

static void unregister_vfs_lookup_hooks(void)
{
	if (path_lookupat_registered) {
		unregister_kretprobe(&kp_path_lookupat);
		path_lookupat_registered = false;
	}
	if (do_filp_open_registered) {
		unregister_kretprobe(&kp_do_filp_open);
		do_filp_open_registered = false;
	}
	vfs_hooks_active = 0;
}

static unsigned long pm_missed_total(void)
{
	unsigned int i;
	unsigned long total = kp_inode_getattr.nmissed;

	if (inode_perm_registered)
		total += kp_inode_perm.nmissed;

	if (path_lookupat_registered)
		total += kp_path_lookupat.nmissed;
	if (do_filp_open_registered)
		total += kp_do_filp_open.nmissed;
	if (getdents_registered)
		total += kp_getdents.nmissed;
	for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++) {
		if (pm_syscall_probes[i].registered)
			total += pm_syscall_probes[i].rp.nmissed;
	}
	for (i = 0; i < ARRAY_SIZE(pm_write_probes); i++) {
		if (pm_write_probes[i].registered)
			total += pm_write_probes[i].rp.nmissed;
	}
	return total;
}

static int pm_missed_get(char *buf, const struct kernel_param *kp)
{
	(void)kp;
	return sprintf(buf, "%lu\n", pm_missed_total());
}

static const struct kernel_param_ops pm_missed_ops = {
	.get = pm_missed_get,
};
module_param_cb(missed, &pm_missed_ops, NULL, 0400);
MODULE_PARM_DESC(missed,
	"Sum of kretprobe nmissed across registered PathMask probes");

static int __init pathmask_init(void)
{
	/*
	 * profile_mode and the internal app-hide target both mean that an empty
	 * legacy list is intentional: never fall back to the legacy single-path
	 * default and hide a path nobody configured.
	 */
	const char *paths = target_paths[0] ? target_paths
					   : ((profile_mode || pm_app_hide_path[0]) ? "" : target_path);
	int ret;

	ret = pm_symres_init(&pm_symres, symres, PM_LOG_PREFIX);
	if (ret)
		return ret;

	ret = parse_scope_mode();
	if (ret)
		return ret;

	ret = parse_write_op_policy();
	if (ret)
		return ret;

	ret = parse_deny_uids();
	if (ret)
		return ret;
	if (!deny_uid_count && (active_scope == SCOPE_ALLOW ||
	    (profile_mode && active_scope == SCOPE_DENY)))
		paths = "";

	ret = resolve_path_helpers();
	if (ret) {
		pr_err(PM_LOG_PREFIX "could not resolve VFS path helpers (err=%d)\n",
		       ret);
		return ret;
	}

	discover_storage_aliases();

	ret = resolve_target_paths(paths);
	if (ret) {
		/*
		 * profile_mode means service.sh is about to push per-app rules
		 * through app_profiles; an empty legacy list is then expected
		 * rather than an error.
		 */
		if (!profile_mode && !pm_app_hide_path[0]) {
			pr_err(PM_LOG_PREFIX "no valid targets (err=%d)\n", ret);
			return ret;
		}
		pr_info(PM_LOG_PREFIX
			"no legacy targets; waiting for per-app or app-hide rules\n");
	}
	ret = 0;

	/* Mark the rule class ready before registering the notifier.  Otherwise
	 * a direct clockguard rmmod between publication and registration could
	 * miss the clear and leave an inode rule behind.
	 */
	mutex_lock(&pm_app_rules_lock);
	pm_app_hide_ready = true;
	mutex_unlock(&pm_app_rules_lock);

	ret = pm_invoke_register_module_notifier(&pm_module_nb);
	if (ret) {
		/* The notifier is an optional direct-rmmod safety net.  The
		 * service still clears app_hide_path before its normal unload;
		 * keep pathmask usable on kernels where the symbols cannot be
		 * resolved, and expose the degraded state to root.
		 */
		pr_warn(PM_LOG_PREFIX
			"module notifier unavailable (%d); direct rmmod will not auto-clear app_hide_path\n",
			ret);
		pm_module_nb_registered = false;
		ret = 0;
	} else {
		pm_module_nb_registered = true;
	}

	/* Resolve an insmod-time app-hide request after the VFS helpers exist.
	 * A missing companion sysfs directory is retryable by the service after
	 * insmod; it must not prevent the rest of pathmask from loading.
	 */
	{
		char *requested = NULL;

		mutex_lock(&pm_app_rules_lock);
		if (pm_app_hide_path[0]) {
			requested = kstrdup(pm_app_hide_path, GFP_KERNEL);
			if (!requested) {
				pm_app_hide_ready = false;
				(void)pm_app_hide_apply_locked("");
				mutex_unlock(&pm_app_rules_lock);
				pm_module_notifier_unregister();
				return -ENOMEM;
			}
			ret = pm_app_hide_apply_locked(requested);
			if (ret && ret != -ENOENT && ret != -ENOTDIR) {
				pm_app_hide_ready = false;
				(void)pm_app_hide_apply_locked("");
				mutex_unlock(&pm_app_rules_lock);
				pm_module_notifier_unregister();
				pr_err(PM_LOG_PREFIX "cannot resolve app-hide targets %s: %d\n",
				       requested, ret);
				kfree(requested);
				return ret;
			}
			if (ret)
				pr_warn(PM_LOG_PREFIX
					"app-hide targets %s are not available yet: %d\n",
					requested, ret);
			kfree(requested);
		}
		mutex_unlock(&pm_app_rules_lock);
	}

	{
		u64 init_ino[2], init_uid[2];
		bool init_path_only = false;

		pm_compute_blooms(NULL, init_ino, init_uid, &init_path_only);
		WRITE_ONCE(pm_ino_bloom[0], init_ino[0]);
		WRITE_ONCE(pm_ino_bloom[1], init_ino[1]);
		WRITE_ONCE(pm_app_uid_bloom[0], init_uid[0]);
		WRITE_ONCE(pm_app_uid_bloom[1], init_uid[1]);
		WRITE_ONCE(pm_has_path_only_targets, init_path_only);
	}

	if (vfs_lookup_hooks)
		register_vfs_lookup_hooks();

	kp_inode_getattr.kp.symbol_name = "vfs_getattr";
	kp_inode_getattr.entry_handler = getattr_entry;
	kp_inode_getattr.handler = getattr_exit;
	kp_inode_getattr.data_size = sizeof(struct inode_perm_data);
	kp_inode_getattr.maxactive = 40;
	ret = register_kretprobe(&kp_inode_getattr);
	if (ret) {
		pr_err(PM_LOG_PREFIX
		       "register_kretprobe(vfs_getattr) failed: %d\n",
		       ret);
		unregister_vfs_lookup_hooks();
		if (pm_put_wq) {
			destroy_workqueue(pm_put_wq);
			pm_put_wq = NULL;
		}
		pm_module_notifier_unregister();
		mutex_lock(&pm_app_rules_lock);
		pm_app_hide_ready = false;
		(void)pm_app_hide_apply_locked("");
		mutex_unlock(&pm_app_rules_lock);
		return ret;
	}
	pr_info(PM_LOG_PREFIX "hooked vfs_getattr\n");

	if (!path_lookupat_registered || !do_filp_open_registered ||
	    active_write_policy == WRITE_OP_ENOENT) {
		kp_inode_perm.kp.symbol_name = "inode_permission";
		kp_inode_perm.entry_handler = perm_inode_entry;
		kp_inode_perm.handler = perm_exit;
		kp_inode_perm.data_size = sizeof(struct inode_perm_data);
		kp_inode_perm.maxactive = 40;
		ret = register_kretprobe(&kp_inode_perm);
		if (ret) {
			pr_err(PM_LOG_PREFIX
			       "register_kretprobe(inode_permission) failed: %d\n",
			       ret);
			unregister_kretprobe(&kp_inode_getattr);
			unregister_vfs_lookup_hooks();
			if (pm_put_wq) {
				destroy_workqueue(pm_put_wq);
				pm_put_wq = NULL;
			}
			pm_module_notifier_unregister();
			mutex_lock(&pm_app_rules_lock);
			pm_app_hide_ready = false;
			(void)pm_app_hide_apply_locked("");
			mutex_unlock(&pm_app_rules_lock);
			return ret;
		}
		inode_perm_registered = true;
		pr_info(PM_LOG_PREFIX "hooked inode_permission\n");
	} else {
		pr_info(PM_LOG_PREFIX
			"skip inode_permission (superseded by VFS hooks)\n");
	}

	{
		unsigned int wanted = parse_syscall_hooks();
		unsigned int skipped = 0;
		unsigned int i;

		if (path_lookupat_registered) {
			for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++) {
				if (pm_syscall_probes[i].enabled &&
				    strcmp(pm_syscall_probes[i].short_name, "openat") &&
				    strcmp(pm_syscall_probes[i].short_name, "openat2")) {
					pm_syscall_probes[i].enabled = false;
					skipped++;
				}
			}
		}
		if (do_filp_open_registered) {
			for (i = 0; i < ARRAY_SIZE(pm_syscall_probes); i++) {
				if (pm_syscall_probes[i].enabled &&
				    (!strcmp(pm_syscall_probes[i].short_name, "openat") ||
				     !strcmp(pm_syscall_probes[i].short_name, "openat2"))) {
					pm_syscall_probes[i].enabled = false;
					skipped++;
				}
			}
		}

		if (wanted > skipped) {
			register_syscall_hooks();
			pr_info(PM_LOG_PREFIX
				"syscall fallback: %u of %u probe(s) active (%u superseded by VFS hooks)\n",
				wanted - skipped,
				(unsigned int)ARRAY_SIZE(pm_syscall_probes),
				skipped);
		} else {
			pr_info(PM_LOG_PREFIX
				"syscall fallback: 0 active (%u requested, %u superseded by VFS hooks)\n",
				wanted, skipped);
		}
	}

	if (active_write_policy == WRITE_OP_EACCES)
		register_write_hooks();
	else
		pr_info(PM_LOG_PREFIX
			"write-class syscall hooks disabled (write_op_policy=%s)\n",
			write_op_policy);

	if (hide_dirents || profile_mode) {
		ret = pm_register_getdents_hook();
		if (ret)
			pr_warn(PM_LOG_PREFIX
				"getdents64 filtering unavailable (%d); listings may leak\n",
				ret);
	} else {
		pr_info(PM_LOG_PREFIX
			"hide_dirents=0, directory listings are not filtered\n");
	}

	pr_info(PM_LOG_PREFIX
		"loaded -- %u target(s) hidden, scope=%s, scope_uid_count=%u hide_isolated=%d vfs_hooks=%u enable_syscall_hooks=%d syscall_hooks=\"%s\" write_op_policy=%s symres=%s(%s)\n",
		target_count, scope_mode, deny_uid_count, hide_isolated,
		vfs_hooks_active, enable_syscall_hooks, syscall_hooks,
		write_op_policy, symres, pm_symres_method_str(&pm_symres));
	mutex_lock(&pm_app_rules_lock);
	pm_app_rules_ready = true;
	mutex_unlock(&pm_app_rules_lock);
	return 0;
}

static void __exit pathmask_exit(void)
{
	unsigned long total_missed = pm_missed_total();

	pm_module_notifier_unregister();
	mutex_lock(&pm_app_rules_lock);
	pm_app_rules_ready = false;
	pm_app_hide_ready = false;
	kvfree(pm_pending_apps);
	pm_pending_apps = NULL;
	(void)pm_app_hide_apply_locked("");
	pm_publish_app_rules(NULL);
	mutex_unlock(&pm_app_rules_lock);

	unregister_vfs_lookup_hooks();
	if (inode_perm_registered) {
		unregister_kretprobe(&kp_inode_perm);
		inode_perm_registered = false;
	}
	unregister_kretprobe(&kp_inode_getattr);
	unregister_syscall_hooks();
	unregister_write_hooks();
	if (getdents_registered) {
		unregister_kretprobe(&kp_getdents);
	}
	if (pm_put_wq) {
		destroy_workqueue(pm_put_wq);
		pm_put_wq = NULL;
	}

	pr_info(PM_LOG_PREFIX "unloaded -- %u target(s) visible again (missed=%lu)\n",
		target_count, total_missed);
}

module_init(pathmask_init);
module_exit(pathmask_exit);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Andrea-lyz");
MODULE_DESCRIPTION("Selective path masking demo via kretprobes");
