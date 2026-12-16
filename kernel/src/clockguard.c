// SPDX-License-Identifier: GPL-2.0
/*
 * ClockGuard - mitigate cross-process POSIX CPU clock side-channels on
 * Android arm64 / GKI.
 *
 * Unprivileged Android apps can encode any target PID/TID into a negative
 * dynamic clockid_t (MAKE_PROCESS_CPUCLOCK / MAKE_THREAD_CPUCLOCK) and call
 * clock_gettime() / clock_getres() / timer_create(). Upstream Linux does not
 * enforce hidepid=2 or ptrace_may_access() in posix_cpu_clock_get(), letting
 * apps poll 1..pid_max to correlate background daemon CPU activity with
 * Keystore2 / Binder transactions.
 *
 * Two enforcement modes are supported for restricted callers:
 *   - freeze (default): allow normal system processes untouched, and for
 *     matched target processes (target_comms / target_pids) let the first
 *     clock_gettime() sample real kernel values then freeze subsequent reads
 *     for that (pid, start_time) to that snapshot (dt = 0).
 *   - block: neutralize cross-process dynamic CPU clocks at syscall entry
 *     with EPERM or EINVAL before the kernel touches user buffers.
 */

#include <linux/module.h>
#include <linux/kernel.h>
#include <linux/kprobes.h>
#include <linux/cred.h>
#include <linux/uidgid.h>
#include <linux/sched.h>
#include <linux/sched/signal.h>
#include <linux/sched/task.h>
#include <linux/mm_types.h>
#include <linux/fs.h>
#include <linux/dcache.h>
#include <linux/pid.h>
#include <linux/rcupdate.h>
#include <linux/atomic.h>
#include <linux/limits.h>
#include <linux/mutex.h>
#include <linux/slab.h>
#include <linux/string.h>
#include <linux/uaccess.h>
#include <linux/spinlock.h>
#include <linux/posix-timers.h>
#include <asm/ptrace.h>

#include "symres.h"

#define CG_LOG_PREFIX "clockguard: "

#define ANDROID_USER_OFFSET 100000u
#define ANDROID_APP_START 10000u
#define ANDROID_APP_END 19999u
#define ANDROID_ISOLATED_START 90000u
#define ANDROID_ISOLATED_END 99999u

#define CG_MAX_DENY_UIDS 1024
#define CG_UID_LIST_LEN 4096
#define CG_MAX_TARGET_COMMS 64
#define CG_MAX_NAME_LEN 64
#define CG_COMM_LIST_LEN 2048
#define CG_MAX_TARGET_PIDS 256
#define CG_PID_LIST_LEN 2048
#define CG_FREEZE_SLOTS 128
#define CG_INVALID_CLOCKID ((u64)0x7fffffffU)
#define CG_INVALID_CPUCLOCK ((u64)3U)

#define CG_DEFAULT_TARGET_COMMS \
	"keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd"

enum cg_action_mode_val {
	CG_ACT_MODE_FREEZE = 0,
	CG_ACT_MODE_BLOCK,
};

enum cg_deny_mode_val {
	CG_DENY_EPERM = 0,
	CG_DENY_EINVAL,
};

enum cg_scope_mode_val {
	CG_SCOPE_APPS = 0,
	CG_SCOPE_DENY,
};

enum cg_probe_kind {
	CG_PROBE_GETTIME64 = 0,
	CG_PROBE_GETTIME32,
	CG_PROBE_OTHER,
};

enum cg_data_action {
	CG_DATA_OVERRIDE_ERRNO = 0,
	CG_DATA_FREEZE,
};

struct cg_uid_table {
	unsigned int count;
	uid_t uids[CG_MAX_DENY_UIDS];
};

struct cg_comm_rule {
	char text[CG_MAX_NAME_LEN];
	u8 len;
	bool prefix;
};

struct cg_comm_table {
	unsigned int count;
	struct cg_comm_rule rules[CG_MAX_TARGET_COMMS];
};

struct cg_pid_table {
	unsigned int count;
	pid_t pids[CG_MAX_TARGET_PIDS];
};

struct cg_freeze_slot {
	bool valid;
	bool perthread;
	pid_t pid;
	u64 start_time;
	bool has_clock[3];
	s64 sec[3];
	s64 nsec[3];
	u64 last_used;
};

struct cg_compat_timespec32 {
	s32 tv_sec;
	s32 tv_nsec;
};

struct cg_timespec64 {
	s64 tv_sec;
	s64 tv_nsec;
};

struct cg_probe_data {
	u8 action;
	bool compat32;
	bool perthread;
	u8 which;
	long override_errno;
	pid_t target_pid;
	u64 start_time;
	struct timespec64 *k_tp;
	void __user *user_tp;
};

struct cg_syscall_probe {
	const char *symbol;
	enum cg_probe_kind kind;
	bool required;
	bool registered;
	struct kretprobe rp;
};

typedef struct task_struct *(*cg_find_task_by_vpid_t)(pid_t nr);
typedef struct pid *(*cg_find_vpid_t)(int nr);
typedef struct task_struct *(*cg_pid_task_t)(struct pid *pid,
					     enum pid_type type);
typedef pid_t (*cg_task_pid_nr_ns_t)(struct task_struct *tsk,
				     enum pid_type type,
				     struct pid_namespace *ns);

static cg_find_task_by_vpid_t cg_find_task_by_vpid_fn;
static cg_find_vpid_t cg_find_vpid_fn;
static cg_pid_task_t cg_pid_task_fn;
static cg_task_pid_nr_ns_t cg_task_pid_nr_ns_fn;
static bool cg_thread_lookup_ready;

static bool block_cross_proc = true;
static int cg_action_mode = CG_ACT_MODE_FREEZE;
static int cg_deny_mode = CG_DENY_EPERM;
static int cg_scope_mode = CG_SCOPE_APPS;

static DEFINE_MUTEX(cg_cfg_lock);
static struct cg_uid_table __rcu *cg_deny_table;
static char cg_deny_uids_str[CG_UID_LIST_LEN];

static struct cg_comm_table __rcu *cg_target_comm_table;
static char cg_target_comms_str[CG_COMM_LIST_LEN];
static bool cg_target_comms_initialized;

static struct cg_pid_table __rcu *cg_target_pid_table;
static char cg_target_pids_str[CG_PID_LIST_LEN];

static DEFINE_RAW_SPINLOCK(cg_freeze_lock);
static struct cg_freeze_slot cg_freeze_slots[CG_FREEZE_SLOTS];
static u64 cg_freeze_lru_seq;

static atomic64_t cg_blocked_hits = ATOMIC64_INIT(0);
static atomic64_t cg_frozen_hits = ATOMIC64_INIT(0);
static atomic_t cg_seen = ATOMIC_INIT(0);
static atomic_t cg_freeze_seen = ATOMIC_INIT(0);
static unsigned int cg_hooked_count;
static bool use_posix_cpu_hooks = true;
module_param(use_posix_cpu_hooks, bool, 0400);
MODULE_PARM_DESC(use_posix_cpu_hooks,
		 "1 = hook internal posix_cpu_* handlers (default, zero non-CPU clock overhead), 0 = legacy syscall hooks");
static bool cg_using_posix_hooks;

struct cg_posix_probe {
	const char *symbol;
	kretprobe_handler_t entry;
	bool required;
	bool registered;
	struct kretprobe rp;
};

static int cg_posix_get_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs);
static int cg_posix_getres_entry(struct kretprobe_instance *ri,
				 struct pt_regs *regs);
static int cg_posix_timer_create_entry(struct kretprobe_instance *ri,
				       struct pt_regs *regs);

static struct cg_posix_probe cg_posix_probes[] = {
	{
		.symbol = "posix_cpu_clock_get",
		.entry = cg_posix_get_entry,
		.required = true,
	},
	{
		.symbol = "posix_cpu_clock_getres",
		.entry = cg_posix_getres_entry,
		.required = true,
	},
	{
		.symbol = "posix_cpu_timer_create",
		.entry = cg_posix_timer_create_entry,
		.required = false,
	},
};

static struct cg_syscall_probe cg_probes[] = {
	{
		.symbol = "__arm64_sys_clock_gettime",
		.kind = CG_PROBE_GETTIME64,
		.required = true,
	},
	{
		.symbol = "__arm64_sys_clock_getres",
		.kind = CG_PROBE_OTHER,
		.required = true,
	},
	{
		.symbol = "__arm64_sys_timer_create",
		.kind = CG_PROBE_OTHER,
		.required = false,
	},
	{
		.symbol = "__arm64_sys_clock_gettime32",
		.kind = CG_PROBE_GETTIME32,
		.required = false,
	},
	{
		.symbol = "__arm64_sys_clock_getres_time32",
		.kind = CG_PROBE_OTHER,
		.required = false,
	},
	{
		.symbol = "__arm64_compat_sys_timer_create",
		.kind = CG_PROBE_OTHER,
		.required = false,
	},
	{
		.symbol = "__arm64_compat_sys_clock_gettime",
		.kind = CG_PROBE_GETTIME32,
		.required = false,
	},
	{
		.symbol = "__arm64_compat_sys_clock_getres",
		.kind = CG_PROBE_OTHER,
		.required = false,
	},
};

#ifndef __nocfi
#define __nocfi
#endif

static char symres[16] = "auto";
module_param_string(symres, symres, sizeof(symres), 0400);
MODULE_PARM_DESC(symres,
		 "Symbol resolution mode: auto, kallrecon, or probe");

static struct pm_symres_state cg_symres;

static int cg_symres_method_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%s\n", pm_symres_method_str(&cg_symres));
}

static const struct kernel_param_ops cg_symres_method_ops = {
	.get = cg_symres_method_get,
};
module_param_cb(symres_method, &cg_symres_method_ops, NULL, 0400);
MODULE_PARM_DESC(symres_method,
		 "Actual symbol resolution backend used at load time");

static int cg_kallrecon_status_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%s\n", cg_symres.kallrecon_status ?: "uninit");
}

static const struct kernel_param_ops cg_kallrecon_status_ops = {
	.get = cg_kallrecon_status_get,
};
module_param_cb(kallrecon_status, &cg_kallrecon_status_ops, NULL, 0400);
MODULE_PARM_DESC(kallrecon_status,
		 "KallRecon initialization status at load time");

static void cg_resolve_pid_helpers(void)
{
	cg_find_task_by_vpid_fn = (cg_find_task_by_vpid_t)pm_symres_lookup(
		&cg_symres, "find_task_by_vpid", CG_LOG_PREFIX);
	if (!cg_find_task_by_vpid_fn) {
		cg_find_vpid_fn = (cg_find_vpid_t)pm_symres_lookup(
			&cg_symres, "find_vpid", CG_LOG_PREFIX);
		cg_pid_task_fn = (cg_pid_task_t)pm_symres_lookup(
			&cg_symres, "pid_task", CG_LOG_PREFIX);
	}
	cg_task_pid_nr_ns_fn = (cg_task_pid_nr_ns_t)pm_symres_lookup(
		&cg_symres, "__task_pid_nr_ns", CG_LOG_PREFIX);

	cg_thread_lookup_ready =
		(cg_find_task_by_vpid_fn != NULL) ||
		(cg_find_vpid_fn != NULL && cg_pid_task_fn != NULL);
}

static struct task_struct *__nocfi cg_find_task_by_vpid(pid_t nr)
{
	struct pid *pid;

	if (cg_find_task_by_vpid_fn)
		return cg_find_task_by_vpid_fn(nr);

	if (cg_find_vpid_fn && cg_pid_task_fn) {
		pid = cg_find_vpid_fn(nr);
		if (!pid)
			return NULL;
		return cg_pid_task_fn(pid, PIDTYPE_PID);
	}

	return NULL;
}

static pid_t __nocfi cg_current_pid(void)
{
	if (cg_task_pid_nr_ns_fn)
		return cg_task_pid_nr_ns_fn(current, PIDTYPE_PID, NULL);
	return current->pid;
}

static pid_t __nocfi cg_current_tgid(void)
{
	if (cg_task_pid_nr_ns_fn)
		return cg_task_pid_nr_ns_fn(current, PIDTYPE_TGID, NULL);
	return current->tgid;
}

static void cg_clear_freeze_cache(void)
{
	unsigned long flags;

	raw_spin_lock_irqsave(&cg_freeze_lock, flags);
	memset(cg_freeze_slots, 0, sizeof(cg_freeze_slots));
	cg_freeze_lru_seq = 0;
	raw_spin_unlock_irqrestore(&cg_freeze_lock, flags);
}

static int cg_block_cross_proc_set(const char *val,
				   const struct kernel_param *kp)
{
	bool v = false;
	int ret;

	ret = kstrtobool(val, &v);
	if (ret)
		return ret;

	WRITE_ONCE(block_cross_proc, v);
	cg_clear_freeze_cache();
	return 0;
}

static int cg_block_cross_proc_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%c\n", READ_ONCE(block_cross_proc) ? 'Y' : 'N');
}

static const struct kernel_param_ops cg_block_cross_proc_ops = {
	.set = cg_block_cross_proc_set,
	.get = cg_block_cross_proc_get,
};
module_param_cb(block_cross_proc, &cg_block_cross_proc_ops, NULL, 0600);
MODULE_PARM_DESC(block_cross_proc,
		 "1 = guard cross-process dynamic CPU clocks (hot-toggleable)");

static int cg_action_mode_set(const char *val, const struct kernel_param *kp)
{
	char tmp[32];
	char *s;

	if (!val)
		return -EINVAL;

	strscpy(tmp, val, sizeof(tmp));
	s = strim(tmp);

	if (!strcmp(s, "freeze")) {
		WRITE_ONCE(cg_action_mode, CG_ACT_MODE_FREEZE);
		cg_clear_freeze_cache();
		return 0;
	}
	if (!strcmp(s, "block")) {
		WRITE_ONCE(cg_action_mode, CG_ACT_MODE_BLOCK);
		cg_clear_freeze_cache();
		return 0;
	}

	return -EINVAL;
}

static int cg_action_mode_get(char *buf, const struct kernel_param *kp)
{
	int mode = READ_ONCE(cg_action_mode);

	return sprintf(buf, "%s\n",
		       mode == CG_ACT_MODE_BLOCK ? "block" : "freeze");
}

static const struct kernel_param_ops cg_action_mode_ops = {
	.set = cg_action_mode_set,
	.get = cg_action_mode_get,
};
module_param_cb(action_mode, &cg_action_mode_ops, NULL, 0600);
MODULE_PARM_DESC(action_mode,
		 "Enforcement mode: freeze (default, targeted) or block (blanket)");

static int cg_deny_mode_set(const char *val, const struct kernel_param *kp)
{
	char tmp[32];
	char *s;

	if (!val)
		return -EINVAL;

	strscpy(tmp, val, sizeof(tmp));
	s = strim(tmp);

	if (!strcmp(s, "eperm")) {
		WRITE_ONCE(cg_deny_mode, CG_DENY_EPERM);
		return 0;
	}
	if (!strcmp(s, "einval")) {
		WRITE_ONCE(cg_deny_mode, CG_DENY_EINVAL);
		return 0;
	}

	return -EINVAL;
}

static int cg_deny_mode_get(char *buf, const struct kernel_param *kp)
{
	int mode = READ_ONCE(cg_deny_mode);

	return sprintf(buf, "%s\n",
		       mode == CG_DENY_EINVAL ? "einval" : "eperm");
}

static const struct kernel_param_ops cg_deny_mode_ops = {
	.set = cg_deny_mode_set,
	.get = cg_deny_mode_get,
};
module_param_cb(deny_mode, &cg_deny_mode_ops, NULL, 0600);
MODULE_PARM_DESC(deny_mode,
		 "Errno policy in block mode: eperm (default) or einval");

static int cg_scope_mode_set(const char *val, const struct kernel_param *kp)
{
	char tmp[32];
	char *s;

	if (!val)
		return -EINVAL;

	strscpy(tmp, val, sizeof(tmp));
	s = strim(tmp);

	if (!strcmp(s, "apps")) {
		WRITE_ONCE(cg_scope_mode, CG_SCOPE_APPS);
		return 0;
	}
	if (!strcmp(s, "deny")) {
		WRITE_ONCE(cg_scope_mode, CG_SCOPE_DENY);
		return 0;
	}

	return -EINVAL;
}

static int cg_scope_mode_get(char *buf, const struct kernel_param *kp)
{
	int mode = READ_ONCE(cg_scope_mode);

	return sprintf(buf, "%s\n",
		       mode == CG_SCOPE_DENY ? "deny" : "apps");
}

static const struct kernel_param_ops cg_scope_mode_ops = {
	.set = cg_scope_mode_set,
	.get = cg_scope_mode_get,
};
module_param_cb(scope_mode, &cg_scope_mode_ops, NULL, 0600);
MODULE_PARM_DESC(scope_mode,
		 "Caller restriction scope: apps (default) or deny");

static bool cg_uid_in_table(const struct cg_uid_table *tbl, uid_t uid)
{
	unsigned int i;

	if (!tbl)
		return false;

	for (i = 0; i < tbl->count; i++) {
		if (tbl->uids[i] == uid)
			return true;
	}
	return false;
}

static int cg_deny_uids_set(const char *val, const struct kernel_param *kp)
{
	struct cg_uid_table *tbl, *old;
	char *buf, *cursor, *item, *canon;
	unsigned int i;
	size_t pos = 0;

	tbl = kzalloc(sizeof(*tbl), GFP_KERNEL);
	if (!tbl)
		return -ENOMEM;

	canon = kzalloc(CG_UID_LIST_LEN, GFP_KERNEL);
	if (!canon) {
		kfree(tbl);
		return -ENOMEM;
	}

	if (val && val[0]) {
		buf = kstrdup(val, GFP_KERNEL);
		if (!buf) {
			kfree(canon);
			kfree(tbl);
			return -ENOMEM;
		}

		cursor = buf;
		while ((item = strsep(&cursor, ",")) != NULL) {
			unsigned int uid;
			int ret;

			item = strim(item);
			if (!*item)
				continue;

			ret = kstrtouint(item, 10, &uid);
			if (ret) {
				kfree(buf);
				kfree(canon);
				kfree(tbl);
				return -EINVAL;
			}

			if (cg_uid_in_table(tbl, (uid_t)uid))
				continue;

			if (tbl->count >= CG_MAX_DENY_UIDS) {
				kfree(buf);
				kfree(canon);
				kfree(tbl);
				return -ENOSPC;
			}

			tbl->uids[tbl->count++] = (uid_t)uid;
		}
		kfree(buf);
	}

	for (i = 0; i < tbl->count; i++) {
		int n;

		n = snprintf(canon + pos, CG_UID_LIST_LEN - pos,
			     i ? ",%u" : "%u", tbl->uids[i]);
		if (n < 0 || (size_t)n >= CG_UID_LIST_LEN - pos) {
			kfree(canon);
			kfree(tbl);
			return -ENOSPC;
		}
		pos += (size_t)n;
	}

	mutex_lock(&cg_cfg_lock);
	old = rcu_dereference_protected(cg_deny_table,
					lockdep_is_held(&cg_cfg_lock));
	rcu_assign_pointer(cg_deny_table, tbl);
	strscpy(cg_deny_uids_str, canon, sizeof(cg_deny_uids_str));
	mutex_unlock(&cg_cfg_lock);

	kfree(canon);
	if (old) {
		synchronize_rcu();
		kfree(old);
	}

	return 0;
}

static int cg_deny_uids_get(char *buf, const struct kernel_param *kp)
{
	int len;

	mutex_lock(&cg_cfg_lock);
	len = scnprintf(buf, PAGE_SIZE, "%s\n", cg_deny_uids_str);
	mutex_unlock(&cg_cfg_lock);

	return len;
}

static const struct kernel_param_ops cg_deny_uids_ops = {
	.set = cg_deny_uids_set,
	.get = cg_deny_uids_get,
};
module_param_cb(deny_uids, &cg_deny_uids_ops, NULL, 0600);
MODULE_PARM_DESC(deny_uids,
		 "Comma-separated UIDs restricted when scope_mode=deny");

static bool cg_comm_rule_exists(const struct cg_comm_table *tbl,
				const char *text, u8 len, bool prefix)
{
	unsigned int i;

	if (!tbl)
		return false;

	for (i = 0; i < tbl->count; i++) {
		const struct cg_comm_rule *r = &tbl->rules[i];

		if (r->len == len && r->prefix == prefix &&
		    !strcmp(r->text, text))
			return true;
	}
	return false;
}

static int cg_target_comms_set(const char *val, const struct kernel_param *kp)
{
	struct cg_comm_table *tbl, *old;
	char *buf, *cursor, *item, *canon;
	unsigned int i;
	size_t pos = 0;

	tbl = kzalloc(sizeof(*tbl), GFP_KERNEL);
	if (!tbl)
		return -ENOMEM;

	canon = kzalloc(CG_COMM_LIST_LEN, GFP_KERNEL);
	if (!canon) {
		kfree(tbl);
		return -ENOMEM;
	}

	if (val && val[0]) {
		buf = kstrdup(val, GFP_KERNEL);
		if (!buf) {
			kfree(canon);
			kfree(tbl);
			return -ENOMEM;
		}

		cursor = buf;
		while ((item = strsep(&cursor, ",")) != NULL) {
			size_t len;
			bool prefix = false;

			item = strim(item);
			if (!*item)
				continue;

			len = strlen(item);
			if (item[len - 1] == '*') {
				prefix = true;
				len--;
				item[len] = '\0';
			}

			if (len == 0 || len >= CG_MAX_NAME_LEN ||
			    strchr(item, '*')) {
				kfree(buf);
				kfree(canon);
				kfree(tbl);
				return -EINVAL;
			}

			if (cg_comm_rule_exists(tbl, item, (u8)len, prefix))
				continue;

			if (tbl->count >= CG_MAX_TARGET_COMMS) {
				kfree(buf);
				kfree(canon);
				kfree(tbl);
				return -ENOSPC;
			}

			strscpy(tbl->rules[tbl->count].text, item,
				sizeof(tbl->rules[tbl->count].text));
			tbl->rules[tbl->count].len = (u8)len;
			tbl->rules[tbl->count].prefix = prefix;
			tbl->count++;
		}
		kfree(buf);
	}

	for (i = 0; i < tbl->count; i++) {
		int n;

		n = snprintf(canon + pos, CG_COMM_LIST_LEN - pos,
			     i ? ",%s%s" : "%s%s",
			     tbl->rules[i].text,
			     tbl->rules[i].prefix ? "*" : "");
		if (n < 0 || (size_t)n >= CG_COMM_LIST_LEN - pos) {
			kfree(canon);
			kfree(tbl);
			return -ENOSPC;
		}
		pos += (size_t)n;
	}

	mutex_lock(&cg_cfg_lock);
	old = rcu_dereference_protected(cg_target_comm_table,
					lockdep_is_held(&cg_cfg_lock));
	rcu_assign_pointer(cg_target_comm_table, tbl);
	strscpy(cg_target_comms_str, canon, sizeof(cg_target_comms_str));
	cg_target_comms_initialized = true;
	mutex_unlock(&cg_cfg_lock);

	kfree(canon);
	cg_clear_freeze_cache();
	if (old) {
		synchronize_rcu();
		kfree(old);
	}

	return 0;
}

static int cg_target_comms_get(char *buf, const struct kernel_param *kp)
{
	int len;

	mutex_lock(&cg_cfg_lock);
	len = scnprintf(buf, PAGE_SIZE, "%s\n", cg_target_comms_str);
	mutex_unlock(&cg_cfg_lock);

	return len;
}

static const struct kernel_param_ops cg_target_comms_ops = {
	.set = cg_target_comms_set,
	.get = cg_target_comms_get,
};
module_param_cb(target_comms, &cg_target_comms_ops, NULL, 0600);
MODULE_PARM_DESC(target_comms,
		 "Comma-separated target comm or exe basenames (optional trailing *) frozen in freeze mode");

static bool cg_pid_in_table(const struct cg_pid_table *tbl, pid_t pid)
{
	unsigned int i;

	if (!tbl)
		return false;

	for (i = 0; i < tbl->count; i++) {
		if (tbl->pids[i] == pid)
			return true;
	}
	return false;
}

static int cg_target_pids_set(const char *val, const struct kernel_param *kp)
{
	struct cg_pid_table *tbl, *old;
	char *buf, *cursor, *item, *canon;
	unsigned int i;
	size_t pos = 0;

	tbl = kzalloc(sizeof(*tbl), GFP_KERNEL);
	if (!tbl)
		return -ENOMEM;

	canon = kzalloc(CG_PID_LIST_LEN, GFP_KERNEL);
	if (!canon) {
		kfree(tbl);
		return -ENOMEM;
	}

	if (val && val[0]) {
		buf = kstrdup(val, GFP_KERNEL);
		if (!buf) {
			kfree(canon);
			kfree(tbl);
			return -ENOMEM;
		}

		cursor = buf;
		while ((item = strsep(&cursor, ",")) != NULL) {
			int pid;
			int ret;

			item = strim(item);
			if (!*item)
				continue;

			ret = kstrtoint(item, 10, &pid);
			if (ret || pid <= 0) {
				kfree(buf);
				kfree(canon);
				kfree(tbl);
				return -EINVAL;
			}

			if (cg_pid_in_table(tbl, (pid_t)pid))
				continue;

			if (tbl->count >= CG_MAX_TARGET_PIDS) {
				kfree(buf);
				kfree(canon);
				kfree(tbl);
				return -ENOSPC;
			}

			tbl->pids[tbl->count++] = (pid_t)pid;
		}
		kfree(buf);
	}

	for (i = 0; i < tbl->count; i++) {
		int n;

		n = snprintf(canon + pos, CG_PID_LIST_LEN - pos,
			     i ? ",%d" : "%d", tbl->pids[i]);
		if (n < 0 || (size_t)n >= CG_PID_LIST_LEN - pos) {
			kfree(canon);
			kfree(tbl);
			return -ENOSPC;
		}
		pos += (size_t)n;
	}

	mutex_lock(&cg_cfg_lock);
	old = rcu_dereference_protected(cg_target_pid_table,
					lockdep_is_held(&cg_cfg_lock));
	rcu_assign_pointer(cg_target_pid_table, tbl);
	strscpy(cg_target_pids_str, canon, sizeof(cg_target_pids_str));
	mutex_unlock(&cg_cfg_lock);

	kfree(canon);
	cg_clear_freeze_cache();
	if (old) {
		synchronize_rcu();
		kfree(old);
	}

	return 0;
}

static int cg_target_pids_get(char *buf, const struct kernel_param *kp)
{
	int len;

	mutex_lock(&cg_cfg_lock);
	len = scnprintf(buf, PAGE_SIZE, "%s\n", cg_target_pids_str);
	mutex_unlock(&cg_cfg_lock);

	return len;
}

static const struct kernel_param_ops cg_target_pids_ops = {
	.set = cg_target_pids_set,
	.get = cg_target_pids_get,
};
module_param_cb(target_pids, &cg_target_pids_ops, NULL, 0600);
MODULE_PARM_DESC(target_pids,
		 "Comma-separated explicit target PIDs frozen in freeze mode");

static int cg_hits_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%lld\n",
		       (long long)atomic64_read(&cg_blocked_hits));
}

static const struct kernel_param_ops cg_hits_ops = {
	.get = cg_hits_get,
};
module_param_cb(blocked_hits, &cg_hits_ops, NULL, 0400);
MODULE_PARM_DESC(blocked_hits,
		 "Total cross-process dynamic CPU clock calls blocked in block mode");

static int cg_frozen_hits_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%lld\n",
		       (long long)atomic64_read(&cg_frozen_hits));
}

static const struct kernel_param_ops cg_frozen_hits_ops = {
	.get = cg_frozen_hits_get,
};
module_param_cb(frozen_hits, &cg_frozen_hits_ops, NULL, 0400);
MODULE_PARM_DESC(frozen_hits,
		 "Total cross-process CPU clock reads frozen in freeze mode");

static int cg_frozen_slots_get(char *buf, const struct kernel_param *kp)
{
	unsigned long flags;
	unsigned int i;
	unsigned int count = 0;

	raw_spin_lock_irqsave(&cg_freeze_lock, flags);
	for (i = 0; i < CG_FREEZE_SLOTS; i++) {
		if (cg_freeze_slots[i].valid)
			count++;
	}
	raw_spin_unlock_irqrestore(&cg_freeze_lock, flags);

	return sprintf(buf, "%u\n", count);
}

static const struct kernel_param_ops cg_frozen_slots_ops = {
	.get = cg_frozen_slots_get,
};
module_param_cb(frozen_slots, &cg_frozen_slots_ops, NULL, 0400);
MODULE_PARM_DESC(frozen_slots,
		 "Number of active target snapshot slots in freeze cache");

static unsigned long cg_missed_total(void)
{
	unsigned int i;
	unsigned long total = 0;

	for (i = 0; i < ARRAY_SIZE(cg_posix_probes); i++) {
		if (cg_posix_probes[i].registered)
			total += cg_posix_probes[i].rp.nmissed;
	}
	for (i = 0; i < ARRAY_SIZE(cg_probes); i++) {
		if (cg_probes[i].registered)
			total += cg_probes[i].rp.nmissed;
	}
	return total;
}

static int cg_missed_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%lu\n", cg_missed_total());
}

static const struct kernel_param_ops cg_missed_ops = {
	.get = cg_missed_get,
};
module_param_cb(missed, &cg_missed_ops, NULL, 0400);
MODULE_PARM_DESC(missed,
		 "Sum of kretprobe nmissed across registered ClockGuard probes");

static const char *cg_hook_backend_str(void)
{
	if (cg_using_posix_hooks)
		return "posix_cpu";
	return cg_hooked_count ? "syscall" : "none";
}

static int cg_hook_backend_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%s\n", cg_hook_backend_str());
}

static const struct kernel_param_ops cg_hook_backend_ops = {
	.get = cg_hook_backend_get,
};
module_param_cb(hook_backend, &cg_hook_backend_ops, NULL, 0400);
MODULE_PARM_DESC(hook_backend,
		 "Active ClockGuard hook backend: posix_cpu, syscall, or none");

static int cg_hooked_count_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%u\n", cg_hooked_count);
}

static const struct kernel_param_ops cg_hooked_count_ops = {
	.get = cg_hooked_count_get,
};
module_param_cb(hooked_count, &cg_hooked_count_ops, NULL, 0400);
MODULE_PARM_DESC(hooked_count,
		 "Number of syscall probes registered by ClockGuard");

static int cg_thread_lookup_ready_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%d\n", cg_thread_lookup_ready ? 1 : 0);
}

static const struct kernel_param_ops cg_thread_lookup_ready_ops = {
	.get = cg_thread_lookup_ready_get,
};
module_param_cb(thread_lookup_ready, &cg_thread_lookup_ready_ops, NULL, 0400);
MODULE_PARM_DESC(thread_lookup_ready,
		 "1 when task lookup helpers were resolved via symres");

static inline bool cg_uid_is_app_or_isolated(uid_t uid)
{
	uid_t app_id = uid % ANDROID_USER_OFFSET;

	return (app_id >= ANDROID_APP_START && app_id <= ANDROID_APP_END) ||
	       (app_id >= ANDROID_ISOLATED_START &&
		app_id <= ANDROID_ISOLATED_END);
}

static bool cg_caller_restricted(void)
{
	uid_t u = __kuid_val(current_uid());
	uid_t e = __kuid_val(current_euid());
	uid_t f = __kuid_val(current_fsuid());
	int scope = READ_ONCE(cg_scope_mode);
	const struct cg_uid_table *tbl;
	bool hit;

	if (scope == CG_SCOPE_APPS) {
		if (cg_uid_is_app_or_isolated(u))
			return true;
		if (e != u && cg_uid_is_app_or_isolated(e))
			return true;
		if (f != u && f != e && cg_uid_is_app_or_isolated(f))
			return true;
		return false;
	}

	rcu_read_lock();
	tbl = rcu_dereference(cg_deny_table);
	hit = cg_uid_in_table(tbl, u) ||
	      (e != u && cg_uid_in_table(tbl, e)) ||
	      (f != u && f != e && cg_uid_in_table(tbl, f));
	rcu_read_unlock();

	return hit;
}

static bool cg_comm_matches(const struct cg_comm_table *tbl, const char *comm)
{
	unsigned int i;

	if (!tbl || !comm[0])
		return false;

	for (i = 0; i < tbl->count; i++) {
		const struct cg_comm_rule *r = &tbl->rules[i];

		if (r->prefix) {
			if (!strncmp(comm, r->text, r->len))
				return true;
		} else {
			if (!strcmp(comm, r->text))
				return true;
		}
	}
	return false;
}

/* Caller holds rcu_read_lock(). */
static bool cg_task_exe_matches(struct task_struct *task,
				const struct cg_comm_table *ctbl)
{
	struct mm_struct *mm;
	struct file *exe_file;
	struct dentry *dentry;
	const unsigned char *name;
	char exe_name[CG_MAX_NAME_LEN];
	bool have_name = false;

	if (task->flags & PF_KTHREAD)
		return false;

	task_lock(task);
	mm = task->mm;
	if (mm) {
		exe_file = rcu_dereference(mm->exe_file);
		if (exe_file) {
			dentry = READ_ONCE(exe_file->f_path.dentry);
			if (dentry) {
				name = READ_ONCE(dentry->d_name.name);
				if (name) {
					strscpy(exe_name, (const char *)name,
						sizeof(exe_name));
					have_name = true;
				}
			}
		}
	}
	task_unlock(task);

	return have_name && cg_comm_matches(ctbl, exe_name);
}

/* Caller holds rcu_read_lock(). */
static bool cg_task_matches_target(struct task_struct *task)
{
	const struct cg_pid_table *ptbl;
	const struct cg_comm_table *ctbl;
	struct task_struct *leader;
	char comm[TASK_COMM_LEN];

	ptbl = rcu_dereference(cg_target_pid_table);
	if (ptbl && (cg_pid_in_table(ptbl, task->pid) ||
		     cg_pid_in_table(ptbl, task->tgid)))
		return true;

	ctbl = rcu_dereference(cg_target_comm_table);
	if (!ctbl || !ctbl->count)
		return false;

	memcpy(comm, task->comm, TASK_COMM_LEN);
	comm[TASK_COMM_LEN - 1] = '\0';
	if (cg_comm_matches(ctbl, comm))
		return true;

	leader = READ_ONCE(task->group_leader);
	if (leader && leader != task) {
		memcpy(comm, leader->comm, TASK_COMM_LEN);
		comm[TASK_COMM_LEN - 1] = '\0';
		if (cg_comm_matches(ctbl, comm))
			return true;
	}

	if (cg_task_exe_matches(task, ctbl))
		return true;

	return false;
}

static int cg_ts_cmp(s64 s1, s64 n1, s64 s2, s64 n2)
{
	if (s1 != s2)
		return s1 < s2 ? -1 : 1;
	if (n1 != n2)
		return n1 < n2 ? -1 : 1;
	return 0;
}

static int cg_classify_cpu_clock(u32 raw, enum cg_probe_kind kind,
				 struct cg_probe_data *d,
				 struct timespec64 *k_tp,
				 void __user *user_tp,
				 bool *neutralize_out)
{
	struct task_struct *task;
	s32 clk = (s32)raw;
	pid_t target;
	bool perthread;
	bool same_tg;

	*neutralize_out = false;

	if (!READ_ONCE(block_cross_proc))
		return 1;

	if (clk >= 0 || (raw & 3u) == 3u)
		return 1;

	if (!cg_caller_restricted())
		return 1;

	/*
	 * Dynamic CPU clock encoding (include/linux/posix-timers.h):
	 *   clock = (~pid << 3) | (perthread << 2) | which
	 * Decode using unsigned arithmetic so sign extension stays well-defined.
	 */
	target = (pid_t)(~((raw >> 3) | 0xe0000000u));
	perthread = (raw & 4u) != 0;

	if (target <= 0)
		return 1;

	if (!perthread) {
		if (target == cg_current_tgid() || target == cg_current_pid())
			return 1;
	} else {
		if (target == cg_current_pid())
			return 1;
	}

	if (READ_ONCE(cg_action_mode) == CG_ACT_MODE_FREEZE) {
		u64 start_time = 0;
		bool matched = false;

		if (kind == CG_PROBE_OTHER || !cg_thread_lookup_ready)
			return 1;

		rcu_read_lock();
		task = cg_find_task_by_vpid(target);
		if (task) {
			same_tg = same_thread_group(task, current);
			if (!same_tg && cg_task_matches_target(task)) {
				matched = true;
				start_time = task->start_time;
			}
		} else {
			same_tg = false;
		}
		rcu_read_unlock();

		if (!matched)
			return 1;

		d->action = CG_DATA_FREEZE;
		d->compat32 = (kind == CG_PROBE_GETTIME32);
		d->perthread = perthread;
		d->which = (u8)(raw & 3u);
		d->target_pid = target;
		d->start_time = start_time;
		d->k_tp = k_tp;
		d->user_tp = user_tp;
		return 0;
	}

	if (perthread && cg_thread_lookup_ready) {
		rcu_read_lock();
		task = cg_find_task_by_vpid(target);
		same_tg = task && same_thread_group(task, current);
		rcu_read_unlock();
		if (same_tg)
			return 1;
	}

	if (unlikely(!atomic_read(&cg_seen)) &&
	    atomic_cmpxchg(&cg_seen, 0, 1) == 0)
		pr_info(CG_LOG_PREFIX
			"blocked cross-process CPU clock (first time)\n");

	*neutralize_out = true;
	atomic64_inc(&cg_blocked_hits);

	if (READ_ONCE(cg_deny_mode) == CG_DENY_EPERM) {
		d->action = CG_DATA_OVERRIDE_ERRNO;
		d->override_errno = -EPERM;
		return 0;
	}

	return 1;
}

static int cg_posix_get_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	bool neutralize = false;
	int rc;

	rc = cg_classify_cpu_clock((u32)regs->regs[0], CG_PROBE_GETTIME64, d,
				   (struct timespec64 *)regs->regs[1], NULL,
				   &neutralize);
	if (neutralize)
		regs->regs[0] = CG_INVALID_CPUCLOCK;
	return rc;
}

static int cg_posix_getres_entry(struct kretprobe_instance *ri,
				 struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	bool neutralize = false;
	int rc;

	rc = cg_classify_cpu_clock((u32)regs->regs[0], CG_PROBE_OTHER, d,
				   NULL, NULL, &neutralize);
	if (neutralize)
		regs->regs[0] = CG_INVALID_CPUCLOCK;
	return rc;
}

static int cg_posix_timer_create_entry(struct kretprobe_instance *ri,
				       struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	struct k_itimer *new_timer = (struct k_itimer *)regs->regs[0];
	bool neutralize = false;
	int rc;

	if (!new_timer)
		return 1;

	rc = cg_classify_cpu_clock((u32)new_timer->it_clock, CG_PROBE_OTHER, d,
				   NULL, NULL, &neutralize);
	if (neutralize)
		new_timer->it_clock = (clockid_t)CG_INVALID_CPUCLOCK;
	return rc;
}

static int cg_clock_entry_common(struct kretprobe_instance *ri,
				 struct pt_regs *regs,
				 enum cg_probe_kind kind)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];
	bool neutralize = false;
	int rc;

	if (!user_regs)
		return 1;

	rc = cg_classify_cpu_clock((u32)user_regs->regs[0], kind, d, NULL,
				   (void __user *)user_regs->regs[1],
				   &neutralize);
	if (neutralize)
		user_regs->regs[0] = CG_INVALID_CLOCKID;
	return rc;
}

static int cg_clock_entry_64(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	return cg_clock_entry_common(ri, regs, CG_PROBE_GETTIME64);
}

static int cg_clock_entry_32(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	return cg_clock_entry_common(ri, regs, CG_PROBE_GETTIME32);
}

static int cg_clock_entry_other(struct kretprobe_instance *ri,
				struct pt_regs *regs)
{
	return cg_clock_entry_common(ri, regs, CG_PROBE_OTHER);
}

static bool cg_read_user_ts(void __user *uptr, bool compat32,
			    s64 *sec, s64 *nsec)
{
	unsigned long rem;

	if (compat32) {
		struct cg_compat_timespec32 ts32;

		if (!access_ok(uptr, sizeof(ts32)))
			return false;
		pagefault_disable();
		rem = raw_copy_from_user(&ts32, uptr, sizeof(ts32));
		pagefault_enable();
		if (rem)
			return false;
		*sec = ts32.tv_sec;
		*nsec = ts32.tv_nsec;
		return true;
	} else {
		struct cg_timespec64 ts64;

		if (!access_ok(uptr, sizeof(ts64)))
			return false;
		pagefault_disable();
		rem = raw_copy_from_user(&ts64, uptr, sizeof(ts64));
		pagefault_enable();
		if (rem)
			return false;
		*sec = ts64.tv_sec;
		*nsec = ts64.tv_nsec;
		return true;
	}
}

static void cg_write_user_ts(void __user *uptr, bool compat32,
			     s64 sec, s64 nsec)
{
	unsigned long rem;

	if (compat32) {
		struct cg_compat_timespec32 ts32 = {
			.tv_sec = (s32)sec,
			.tv_nsec = (s32)nsec,
		};

		if (!access_ok(uptr, sizeof(ts32)))
			return;
		pagefault_disable();
		rem = raw_copy_to_user(uptr, &ts32, sizeof(ts32));
		pagefault_enable();
		(void)rem;
	} else {
		struct cg_timespec64 ts64 = {
			.tv_sec = sec,
			.tv_nsec = nsec,
		};

		if (!access_ok(uptr, sizeof(ts64)))
			return;
		pagefault_disable();
		rem = raw_copy_to_user(uptr, &ts64, sizeof(ts64));
		pagefault_enable();
		(void)rem;
	}
}

static struct cg_freeze_slot *cg_get_freeze_slot_locked(pid_t pid,
							bool perthread,
							u64 start_time)
{
	struct cg_freeze_slot *free_slot = NULL;
	struct cg_freeze_slot *reuse_pid = NULL;
	struct cg_freeze_slot *oldest = NULL;
	unsigned int i;

	for (i = 0; i < CG_FREEZE_SLOTS; i++) {
		struct cg_freeze_slot *s = &cg_freeze_slots[i];

		if (!s->valid) {
			if (!free_slot)
				free_slot = s;
			continue;
		}
		if (s->pid == pid && s->perthread == perthread) {
			if (s->start_time == start_time)
				return s;
			reuse_pid = s;
		}
		if (!oldest || s->last_used < oldest->last_used)
			oldest = s;
	}

	if (reuse_pid) {
		memset(reuse_pid, 0, sizeof(*reuse_pid));
		reuse_pid->valid = true;
		reuse_pid->pid = pid;
		reuse_pid->perthread = perthread;
		reuse_pid->start_time = start_time;
		return reuse_pid;
	}

	if (!free_slot)
		free_slot = oldest;

	memset(free_slot, 0, sizeof(*free_slot));
	free_slot->valid = true;
	free_slot->pid = pid;
	free_slot->perthread = perthread;
	free_slot->start_time = start_time;
	return free_slot;
}

static int cg_clock_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	struct cg_freeze_slot *slot;
	s64 cur_sec = 0, cur_nsec = 0;
	s64 out_sec = 0, out_nsec = 0;
	bool need_write = false;
	unsigned long flags;
	u8 w;

	if (d->action == CG_DATA_OVERRIDE_ERRNO) {
		regs_set_return_value(regs, d->override_errno);
		return 0;
	}

	if (regs_return_value(regs) != 0)
		return 0;

	w = d->which;
	if (w > 2)
		return 0;

	if (d->k_tp) {
		cur_sec = d->k_tp->tv_sec;
		cur_nsec = d->k_tp->tv_nsec;
	} else if (d->user_tp) {
		if (!cg_read_user_ts(d->user_tp, d->compat32,
				     &cur_sec, &cur_nsec))
			return 0;
	} else {
		return 0;
	}

	raw_spin_lock_irqsave(&cg_freeze_lock, flags);
	slot = cg_get_freeze_slot_locked(d->target_pid, d->perthread,
					 d->start_time);
	slot->last_used = ++cg_freeze_lru_seq;

	if (!slot->has_clock[w]) {
		out_sec = cur_sec;
		out_nsec = cur_nsec;
		if (out_sec < 0 || out_nsec < 0) {
			out_sec = 0;
			out_nsec = 0;
		}
		/* Maintain 0 <= VIRT(1) <= PROF(0) <= SCHED(2) across clocks. */
		if (w == 1) {
			if (slot->has_clock[0] &&
			    cg_ts_cmp(out_sec, out_nsec,
				      slot->sec[0], slot->nsec[0]) > 0) {
				out_sec = slot->sec[0];
				out_nsec = slot->nsec[0];
			}
			if (slot->has_clock[2] &&
			    cg_ts_cmp(out_sec, out_nsec,
				      slot->sec[2], slot->nsec[2]) > 0) {
				out_sec = slot->sec[2];
				out_nsec = slot->nsec[2];
			}
		} else if (w == 0) {
			if (slot->has_clock[1] &&
			    cg_ts_cmp(out_sec, out_nsec,
				      slot->sec[1], slot->nsec[1]) < 0) {
				out_sec = slot->sec[1];
				out_nsec = slot->nsec[1];
			}
			if (slot->has_clock[2] &&
			    cg_ts_cmp(out_sec, out_nsec,
				      slot->sec[2], slot->nsec[2]) > 0) {
				out_sec = slot->sec[2];
				out_nsec = slot->nsec[2];
			}
		} else {
			if (slot->has_clock[0] &&
			    cg_ts_cmp(out_sec, out_nsec,
				      slot->sec[0], slot->nsec[0]) < 0) {
				out_sec = slot->sec[0];
				out_nsec = slot->nsec[0];
			}
			if (slot->has_clock[1] &&
			    cg_ts_cmp(out_sec, out_nsec,
				      slot->sec[1], slot->nsec[1]) < 0) {
				out_sec = slot->sec[1];
				out_nsec = slot->nsec[1];
			}
		}
		slot->sec[w] = out_sec;
		slot->nsec[w] = out_nsec;
		slot->has_clock[w] = true;
		need_write = (out_sec != cur_sec || out_nsec != cur_nsec);
	} else {
		out_sec = slot->sec[w];
		out_nsec = slot->nsec[w];
		need_write = true;
	}
	raw_spin_unlock_irqrestore(&cg_freeze_lock, flags);

	if (unlikely(!atomic_read(&cg_freeze_seen)) &&
	    atomic_cmpxchg(&cg_freeze_seen, 0, 1) == 0)
		pr_info(CG_LOG_PREFIX
			"froze targeted cross-process CPU clock (first time)\n");

	atomic64_inc(&cg_frozen_hits);

	if (need_write) {
		if (d->k_tp) {
			d->k_tp->tv_sec = out_sec;
			d->k_tp->tv_nsec = out_nsec;
		} else {
			cg_write_user_ts(d->user_tp, d->compat32,
					 out_sec, out_nsec);
		}
	}

	return 0;
}

static void cg_unregister_probes(void)
{
	unsigned int i;

	for (i = 0; i < ARRAY_SIZE(cg_posix_probes); i++) {
		if (cg_posix_probes[i].registered) {
			unregister_kretprobe(&cg_posix_probes[i].rp);
			cg_posix_probes[i].registered = false;
		}
	}
	for (i = 0; i < ARRAY_SIZE(cg_probes); i++) {
		if (cg_probes[i].registered) {
			unregister_kretprobe(&cg_probes[i].rp);
			cg_probes[i].registered = false;
		}
	}
	cg_using_posix_hooks = false;
	cg_hooked_count = 0;
}

static int cg_register_posix_probes(void)
{
	unsigned int i;

	for (i = 0; i < ARRAY_SIZE(cg_posix_probes); i++) {
		struct cg_posix_probe *p = &cg_posix_probes[i];
		unsigned long addr;
		int ret;

		memset(&p->rp, 0, sizeof(p->rp));
		addr = pm_symres_lookup(&cg_symres, p->symbol, CG_LOG_PREFIX);
		if (addr)
			p->rp.kp.addr = (kprobe_opcode_t *)addr;
		else
			p->rp.kp.symbol_name = p->symbol;
		p->rp.entry_handler = p->entry;
		p->rp.handler = cg_clock_exit;
		p->rp.data_size = sizeof(struct cg_probe_data);
		p->rp.maxactive = 128;

		ret = register_kretprobe(&p->rp);
		if (ret) {
			if (p->required) {
				pr_warn(CG_LOG_PREFIX
					"register_kretprobe(%s) failed: %d; falling back to syscall hooks\n",
					p->symbol, ret);
				cg_unregister_probes();
				return ret;
			}
			pr_info(CG_LOG_PREFIX "skip optional %s: %d\n",
				p->symbol, ret);
			continue;
		}

		p->registered = true;
		cg_hooked_count++;
		pr_info(CG_LOG_PREFIX "hooked %s (posix_cpu)\n", p->symbol);
	}

	cg_using_posix_hooks = true;
	return 0;
}

static void cg_free_rcu_tables(void)
{
	struct cg_uid_table *old_uid;
	struct cg_comm_table *old_comm;
	struct cg_pid_table *old_pid;

	mutex_lock(&cg_cfg_lock);
	old_uid = rcu_dereference_protected(cg_deny_table,
					    lockdep_is_held(&cg_cfg_lock));
	rcu_assign_pointer(cg_deny_table, NULL);
	cg_deny_uids_str[0] = '\0';

	old_comm = rcu_dereference_protected(cg_target_comm_table,
					     lockdep_is_held(&cg_cfg_lock));
	rcu_assign_pointer(cg_target_comm_table, NULL);
	cg_target_comms_str[0] = '\0';
	cg_target_comms_initialized = false;

	old_pid = rcu_dereference_protected(cg_target_pid_table,
					    lockdep_is_held(&cg_cfg_lock));
	rcu_assign_pointer(cg_target_pid_table, NULL);
	cg_target_pids_str[0] = '\0';
	mutex_unlock(&cg_cfg_lock);

	if (old_uid || old_comm || old_pid) {
		synchronize_rcu();
		kfree(old_uid);
		kfree(old_comm);
		kfree(old_pid);
	}
}

static int __init clockguard_init(void)
{
	unsigned int i;
	int ret;

	if (!cg_target_comms_initialized) {
		ret = cg_target_comms_set(CG_DEFAULT_TARGET_COMMS, NULL);
		if (ret) {
			cg_free_rcu_tables();
			return ret;
		}
	}

	ret = pm_symres_init(&cg_symres, symres, CG_LOG_PREFIX);
	if (ret == -EINVAL) {
		cg_free_rcu_tables();
		return ret;
	}
	cg_resolve_pid_helpers();

	if (use_posix_cpu_hooks && cg_register_posix_probes() == 0)
		goto loaded;

	for (i = 0; i < ARRAY_SIZE(cg_probes); i++) {
		struct cg_syscall_probe *p = &cg_probes[i];

		p->rp.kp.symbol_name = p->symbol;
		if (p->kind == CG_PROBE_GETTIME64)
			p->rp.entry_handler = cg_clock_entry_64;
		else if (p->kind == CG_PROBE_GETTIME32)
			p->rp.entry_handler = cg_clock_entry_32;
		else
			p->rp.entry_handler = cg_clock_entry_other;
		p->rp.handler = cg_clock_exit;
		p->rp.data_size = sizeof(struct cg_probe_data);
		p->rp.maxactive = 128;

		ret = register_kretprobe(&p->rp);
		if (ret) {
			if (p->required) {
				pr_err(CG_LOG_PREFIX
				       "register_kretprobe(%s) failed: %d\n",
				       p->symbol, ret);
				cg_unregister_probes();
				cg_free_rcu_tables();
				return ret;
			}
			pr_info(CG_LOG_PREFIX
				"skip optional %s: %d\n",
				p->symbol, ret);
			continue;
		}

		p->registered = true;
		cg_hooked_count++;
		pr_info(CG_LOG_PREFIX "hooked %s\n", p->symbol);
	}

loaded:
	pr_info(CG_LOG_PREFIX
		"loaded: backend=%s hooked=%u action_mode=%s deny_mode=%s scope_mode=%s block_cross_proc=%d thread_lookup_ready=%d symres=%s(%s)\n",
		cg_hook_backend_str(),
		cg_hooked_count,
		READ_ONCE(cg_action_mode) == CG_ACT_MODE_BLOCK ? "block" : "freeze",
		READ_ONCE(cg_deny_mode) == CG_DENY_EINVAL ? "einval" : "eperm",
		READ_ONCE(cg_scope_mode) == CG_SCOPE_DENY ? "deny" : "apps",
		READ_ONCE(block_cross_proc) ? 1 : 0,
		cg_thread_lookup_ready ? 1 : 0,
		symres, pm_symres_method_str(&cg_symres));

	return 0;
}

static void __exit clockguard_exit(void)
{
	unsigned long total_missed = cg_missed_total();

	cg_unregister_probes();
	cg_free_rcu_tables();
	cg_clear_freeze_cache();

	pr_info(CG_LOG_PREFIX
		"unloaded: frozen_hits=%lld blocked_hits=%lld missed=%lu\n",
		(long long)atomic64_read(&cg_frozen_hits),
		(long long)atomic64_read(&cg_blocked_hits),
		total_missed);
}

module_init(clockguard_init);
module_exit(clockguard_exit);

MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Isolate or freeze cross-process dynamic POSIX CPU clocks for Android apps");
