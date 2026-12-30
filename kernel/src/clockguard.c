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
 *
 * Anti-detection hardening (defensive assessment findings F1-F5/B1-B3):
 *   - Top1: app/isolated-uid and same-uid processes are never targets,
 *     so an app cannot mint freeze slots or probe the target list by
 *     renaming its own children.
 *   - Top2: timers and clock_nanosleep on a frozen target's clock are
 *     redirected to a permanently sleeping kthread's (constant) CPU
 *     clock, so they can neither fire nor leak the real CPU time;
 *     TIMER_ABSTIME values are normalized against the frozen snapshot.
 *   - Top3: live targets' snapshot slots are never LRU-evicted; only
 *     dead slots are reclaimed (flush attack F4 dead).
 *   - Top4: hit and miss reads pay identical probe cost (CG_DATA_NONE).
 *   - Top5: block mode only neutralizes calls the native kernel would
 *     have succeeded on (errno fingerprints gone), defaults to einval,
 *     and freeze mode refuses to run on the syscall backend.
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
#include <linux/time64.h>
#include <linux/kthread.h>
#include <linux/wait.h>
#include <linux/delay.h>
#include <linux/ratelimit.h>
#include <asm/ptrace.h>

#ifndef TIMER_ABSTIME
#define TIMER_ABSTIME 1
#endif

#include "symres.h"

#define CG_LOG_PREFIX "clockguard: "

#define ANDROID_USER_OFFSET 100000u
#define ANDROID_APP_START 10000u
#define ANDROID_APP_END 19999u
#define ANDROID_SDK_SANDBOX_START 20000u
#define ANDROID_SDK_SANDBOX_END 29999u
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
	"keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox"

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
	/* Probe installed only to keep hit/miss timing symmetric (Top4);
	 * the exit handler is a no-op for this action. */
	CG_DATA_NONE,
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
	kretprobe_handler_t entry;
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
typedef int (*cg_posix_cpu_clock_get_t)(clockid_t clock,
					struct timespec64 *tp);

static cg_find_task_by_vpid_t cg_find_task_by_vpid_fn;
static cg_find_vpid_t cg_find_vpid_fn;
static cg_pid_task_t cg_pid_task_fn;
static cg_task_pid_nr_ns_t cg_task_pid_nr_ns_fn;
static cg_posix_cpu_clock_get_t cg_posix_cpu_clock_get_fn;
static bool cg_thread_lookup_ready;
static bool cg_native_cross_proc_thread_ok;

static bool block_cross_proc = true;
static int cg_action_mode = CG_ACT_MODE_FREEZE;
static int cg_deny_mode = CG_DENY_EINVAL;
static int cg_scope_mode = CG_SCOPE_APPS;
static bool cg_loaded;
/* Diagnostic only: logging is deliberately off in normal operation. */
static bool cg_hit_log;
static atomic64_t cg_hit_log_seq = ATOMIC64_INIT(0);
/* Keep target hits visible when an app floods misses by scanning low PIDs. */
static DEFINE_RATELIMIT_STATE(cg_hit_log_unmatched_rs, 5 * HZ, 10);
static DEFINE_RATELIMIT_STATE(cg_hit_log_matched_rs, 5 * HZ, 512);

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

/* Direct-mapped hint cache so repeated reads of one target find their
 * slot in O(1) instead of scanning all CG_FREEZE_SLOTS entries (Top4).
 * Hints are always re-validated against the slot itself, so stale
 * entries can only cause a miss, never a wrong slot. */
#define CG_SLOT_HINTS 16
struct cg_slot_hint {
	struct cg_freeze_slot *slot;
};
static struct cg_slot_hint cg_slot_hints[CG_SLOT_HINTS];

static atomic64_t cg_blocked_hits = ATOMIC64_INIT(0);
static atomic64_t cg_frozen_hits = ATOMIC64_INIT(0);
static atomic64_t cg_freeze_overflow = ATOMIC64_INIT(0);
static atomic_t cg_seen = ATOMIC_INIT(0);
static atomic_t cg_freeze_seen = ATOMIC_INIT(0);
static atomic_t cg_freeze_overflow_seen = ATOMIC_INIT(0);
static unsigned int cg_hooked_count;
static bool use_posix_cpu_hooks = true;
module_param(use_posix_cpu_hooks, bool, 0400);
MODULE_PARM_DESC(use_posix_cpu_hooks,
		 "1 = hook internal posix_cpu_* handlers (default, zero non-CPU clock overhead), 0 = legacy syscall hooks");
static bool cg_using_posix_hooks;

/*
 * Top2 timer virtualization: in freeze mode a timer created on a matched
 * target's CPU clock is re-pointed at a permanently sleeping kthread
 * whose CPU clock never advances, so the timer can neither fire nor
 * sample the target's real CPU time.  The map remembers which target
 * each redirected timer belongs to so the timer_set hook can keep
 * TIMER_ABSTIME values consistent with the frozen snapshot.
 */
#define CG_TIMER_MAP_SIZE 256
struct cg_timer_map_entry {
	struct k_itimer *timer;
	pid_t target_pid;
	u64 start_time;
	bool perthread;
	u8 which;
	u64 last_used;
};
static DEFINE_RAW_SPINLOCK(cg_timer_map_lock);
static struct cg_timer_map_entry cg_timer_map[CG_TIMER_MAP_SIZE];
static u64 cg_timer_map_seq;

static struct task_struct *cg_sleeper_task;
static pid_t cg_sleeper_pid;
static DECLARE_WAIT_QUEUE_HEAD(cg_sleeper_wq);
/* Cached sleeper CPU clock readings, sampled once at init from process
 * context.  The kthread never runs again, so they stay constant; this
 * avoids calling into posix_cpu_clock_get() from atomic probe context. */
static s64 cg_sleeper_sec[3];
static s64 cg_sleeper_nsec[3];
static bool cg_sleeper_time_valid;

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
static int cg_posix_timer_set_entry(struct kretprobe_instance *ri,
				    struct pt_regs *regs);
static int cg_posix_timer_del_entry(struct kretprobe_instance *ri,
				    struct pt_regs *regs);
static int cg_posix_clock_set_entry(struct kretprobe_instance *ri,
				    struct pt_regs *regs);
static int cg_posix_nsleep_entry(struct kretprobe_instance *ri,
				 struct pt_regs *regs);
static int cg_nanosleep_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs);
static int cg_compat_nanosleep_entry(struct kretprobe_instance *ri,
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
		.required = true,
	},
	{
		.symbol = "posix_cpu_timer_set",
		.entry = cg_posix_timer_set_entry,
		.required = true,
	},
	{
		.symbol = "posix_cpu_timer_del",
		.entry = cg_posix_timer_del_entry,
		.required = true,
	},
	{
		.symbol = "posix_cpu_nsleep",
		.entry = cg_posix_nsleep_entry,
		.required = true,
	},
	{
		.symbol = "posix_cpu_clock_set",
		.entry = cg_posix_clock_set_entry,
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
	{
		.symbol = "__arm64_sys_clock_settime",
		.kind = CG_PROBE_OTHER,
		.required = false,
	},
	{
		/* 32-bit tasks reach clock_settime via the _time32 entry. */
		.symbol = "__arm64_sys_clock_settime32",
		.kind = CG_PROBE_OTHER,
		.required = false,
	},
};

/*
 * Auxiliary syscall probes registered only on the legacy syscall fallback
 * backend (block mode only).  On the posix_cpu backend, posix_cpu_nsleep
 * covers both 64-bit and 32-bit (_time32) clock_nanosleep callers after
 * the kernel has copied and validated rqtp onto the kernel stack and
 * cleared rmtp for TIMER_ABSTIME.
 */
static struct cg_syscall_probe cg_aux_probes[] = {
	{
		.symbol = "__arm64_sys_clock_nanosleep",
		.kind = CG_PROBE_OTHER,
		.entry = cg_nanosleep_entry,
		.required = true,
	},
	{
		.symbol = "__arm64_sys_clock_nanosleep_time32",
		.kind = CG_PROBE_OTHER,
		.entry = cg_compat_nanosleep_entry,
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
	memset(cg_slot_hints, 0, sizeof(cg_slot_hints));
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

static int cg_hit_log_set(const char *val, const struct kernel_param *kp)
{
	bool v = false;
	int ret;

	ret = kstrtobool(val, &v);
	if (ret)
		return ret;
	WRITE_ONCE(cg_hit_log, v);
	return 0;
}

static int cg_hit_log_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%u\n", READ_ONCE(cg_hit_log) ? 1U : 0U);
}

static const struct kernel_param_ops cg_hit_log_ops = {
	.set = cg_hit_log_set,
	.get = cg_hit_log_get,
};
module_param_cb(hit_log, &cg_hit_log_ops, NULL, 0600);
MODULE_PARM_DESC(hit_log,
		 "1 = rate-limited diagnostic logging of restricted CPU clock resolutions (default 0)");

static int cg_hit_log_seq_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%llu\n",
		       (unsigned long long)atomic64_read(&cg_hit_log_seq));
}

static const struct kernel_param_ops cg_hit_log_seq_ops = {
	.get = cg_hit_log_seq_get,
};
module_param_cb(hit_log_seq, &cg_hit_log_seq_ops, NULL, 0400);
MODULE_PARM_DESC(hit_log_seq,
		 "Last diagnostic sequence assigned before printk rate limiting");

static int cg_action_mode_set(const char *val, const struct kernel_param *kp)
{
	char tmp[32];
	char *s;

	if (!val)
		return -EINVAL;

	strscpy(tmp, val, sizeof(tmp));
	s = strim(tmp);

	if (!strcmp(s, "freeze")) {
		/* Top5: freeze needs the posix backend for timer/nanosleep
		 * virtualization; refuse the switch on the syscall backend
		 * (module params set before init are still allowed; init
		 * itself enforces the requirement). */
		if (cg_loaded && !cg_using_posix_hooks) {
			pr_warn(CG_LOG_PREFIX
				"refusing action_mode=freeze on the syscall backend\n");
			return -EINVAL;
		}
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
		 "Errno policy in block mode: einval (default) or eperm");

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

static int cg_freeze_overflow_get(char *buf, const struct kernel_param *kp)
{
	return sprintf(buf, "%lld\n",
		       (long long)atomic64_read(&cg_freeze_overflow));
}

static const struct kernel_param_ops cg_freeze_overflow_ops = {
	.get = cg_freeze_overflow_get,
};
module_param_cb(freeze_overflow, &cg_freeze_overflow_ops, NULL, 0400);
MODULE_PARM_DESC(freeze_overflow,
		 "Freeze reads passed through because all slots held live targets (Top3 fail-open counter)");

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
	for (i = 0; i < ARRAY_SIZE(cg_aux_probes); i++) {
		if (cg_aux_probes[i].registered)
			total += cg_aux_probes[i].rp.nmissed;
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
	       (app_id >= ANDROID_SDK_SANDBOX_START &&
		app_id <= ANDROID_SDK_SANDBOX_END) ||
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
	pid_t sleeper_pid;
	uid_t task_uid;

	sleeper_pid = READ_ONCE(cg_sleeper_pid);
	if (task == READ_ONCE(cg_sleeper_task) ||
	    (sleeper_pid > 0 &&
	     (task->pid == sleeper_pid || task->tgid == sleeper_pid)))
		return false;

	/*
	 * Top1 anti-detection: never treat app/isolated-uid processes or
	 * processes sharing the caller's uid as targets.  An app can then
	 * no longer mint freeze slots (or probe the target list) by
	 * renaming its own children (F1/F4).  Real targets (keymint, ksud,
	 * magiskd, ...) run as root/system and are unaffected.
	 */
	task_uid = __kuid_val(__task_cred(task)->uid);
	if (cg_uid_is_app_or_isolated(task_uid))
		return false;
	if (task_uid == __kuid_val(current_uid()) ||
	    task_uid == __kuid_val(current_euid()))
		return false;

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

struct cg_target_info {
	pid_t target;
	bool perthread;
	u8 which;
	bool task_found;
	bool same_tg;
	bool same_uid;
	bool matched;
	bool native_ok;
	u64 start_time;
	/* Diagnostic snapshot, populated only when hit_log is enabled. */
	bool log_enabled;
	uid_t uid;
	char comm[TASK_COMM_LEN];
};

static void cg_log_copy_comm(char *dst, const char *src)
{
	unsigned char c;
	int i;

	memcpy(dst, src, TASK_COMM_LEN);
	dst[TASK_COMM_LEN - 1] = '\0';
	for (i = 0; i < TASK_COMM_LEN - 1 && dst[i]; i++) {
		c = (unsigned char)dst[i];
		if (c < 0x20 || c == 0x7f)
			dst[i] = '?';
	}
}

/* Diagnostic only: enabling this deliberately perturbs Top4 timing. */
static void cg_log_hit(u32 raw, const struct cg_target_info *ti,
		       enum cg_probe_kind kind, const char *event)
{
	char caller_comm[TASK_COMM_LEN];
	struct ratelimit_state *rs;
	unsigned long long seq;

	if (!ti->log_enabled || !READ_ONCE(cg_hit_log))
		return;
	/* Redirected timers/nanosleep can re-enter probes on our sleeper
	 * clock.  Those are internal artifacts, not app target reads. */
	if (READ_ONCE(cg_sleeper_pid) > 0 &&
	    ti->target == READ_ONCE(cg_sleeper_pid))
		return;

	seq = (unsigned long long)atomic64_inc_return(&cg_hit_log_seq);
	/* A miss flood must not consume the entire target-hit printk budget. */
	rs = ti->matched ? &cg_hit_log_matched_rs : &cg_hit_log_unmatched_rs;
	if (!__ratelimit(rs))
		return;
	cg_log_copy_comm(caller_comm, current->comm);
	pr_info(CG_LOG_PREFIX
		"hit seq=%llu event=%s kind=%d caller=%d/%d uid=%u caller_comm=%s raw=0x%08x target=%d target_comm=%s target_uid=%d perthread=%d which=%u found=%d matched=%d same_tg=%d same_uid=%d native_ok=%d start_time=%llu mode=%s\n",
		seq, event, (int)kind, current->pid, current->tgid,
		(unsigned int)__kuid_val(current_uid()), caller_comm, raw,
		ti->target, ti->task_found ? ti->comm : "-",
		ti->task_found ? (int)ti->uid : -1,
		ti->perthread ? 1 : 0, (unsigned int)ti->which,
		ti->task_found ? 1 : 0, ti->matched ? 1 : 0,
		ti->same_tg ? 1 : 0, ti->same_uid ? 1 : 0,
		ti->native_ok ? 1 : 0,
		(unsigned long long)ti->start_time,
		READ_ONCE(cg_action_mode) == CG_ACT_MODE_BLOCK ? "block" : "freeze");
}

/*
 * Decode a dynamic CPU clockid and resolve everything the freeze/block
 * decisions need about the target.  Returns false when the call is not a
 * restricted cross-process dynamic CPU clock access (caller passes it
 * through untouched).
 */
static bool cg_resolve_target(u32 raw, struct cg_target_info *ti)
{
	struct task_struct *task;
	s32 clk = (s32)raw;
	pid_t target;
	bool perthread;

	memset(ti, 0, sizeof(*ti));

	if (!READ_ONCE(block_cross_proc))
		return false;

	if (clk >= 0 || (raw & 3u) == 3u)
		return false;

	if (!cg_caller_restricted())
		return false;

	/*
	 * Dynamic CPU clock encoding (include/linux/posix-timers.h):
	 *   clock = (~pid << 3) | (perthread << 2) | which
	 * Decode using unsigned arithmetic so sign extension stays well-defined.
	 */
	target = (pid_t)(~((raw >> 3) | 0xe0000000u));
	perthread = (raw & 4u) != 0;

	if (target <= 0)
		return false;

	if (!perthread) {
		if (target == cg_current_tgid() || target == cg_current_pid())
			return false;
	} else {
		if (target == cg_current_pid())
			return false;
	}

	ti->target = target;
	ti->perthread = perthread;
	ti->which = (u8)(raw & 3u);
	ti->log_enabled = READ_ONCE(cg_hit_log);

	if (!cg_thread_lookup_ready)
		return true;

	rcu_read_lock();
	task = cg_find_task_by_vpid(target);
	if (task) {
		if (same_thread_group(task, current)) {
			rcu_read_unlock();
			return false;
		}
		if (ti->log_enabled) {
			ti->uid = __kuid_val(__task_cred(task)->uid);
			cg_log_copy_comm(ti->comm, task->comm);
		}
		ti->task_found = true;
		ti->start_time = task->start_time;
		{
			uid_t tu = __kuid_val(__task_cred(task)->uid);

			ti->same_uid = tu == __kuid_val(current_uid()) ||
				       tu == __kuid_val(current_euid());
			ti->matched = cg_task_matches_target(task);
			/* Whether the native kernel would return success:
			 * process clocks need a thread-group leader; cross-
			 * process per-thread clocks depend on whether the
			 * running kernel enforces same_thread_group(). */
			ti->native_ok = perthread ?
				cg_native_cross_proc_thread_ok :
				thread_group_leader(task);
		}
	}
	rcu_read_unlock();

	return true;
}

static int cg_classify_cpu_clock(u32 raw, enum cg_probe_kind kind,
				 struct cg_probe_data *d,
				 struct timespec64 *k_tp,
				 void __user *user_tp,
				 bool *neutralize_out)
{
	struct cg_target_info ti;

	*neutralize_out = false;
	d->action = CG_DATA_NONE;

	if (!cg_resolve_target(raw, &ti))
		return 1;
	cg_log_hit(raw, &ti, kind, "classify");

	if (READ_ONCE(cg_action_mode) == CG_ACT_MODE_FREEZE) {
		if (kind == CG_PROBE_OTHER || !cg_thread_lookup_ready)
			return 1;

		/*
		 * Top4 anti-detection: always install the return probe for
		 * restricted cross-process CPU clock reads so hit and miss
		 * paths pay identical entry + trampoline cost.  Misses keep
		 * CG_DATA_NONE and run a cost-mirroring dummy probe in the
		 * exit handler (B2).
		 */
		if (!ti.matched) {
			/* Arm the exit handler with the target coords so the
			 * CG_DATA_NONE path can mirror the hit path's lock +
			 * lookup cost (B2 timing equalization). */
			d->perthread = ti.perthread;
			d->which = ti.which;
			d->target_pid = ti.target;
			d->start_time = ti.start_time;
			return 0;
		}

		d->action = CG_DATA_FREEZE;
		d->compat32 = (kind == CG_PROBE_GETTIME32);
		d->perthread = ti.perthread;
		d->which = ti.which;
		d->target_pid = ti.target;
		d->start_time = ti.start_time;
		d->k_tp = k_tp;
		d->user_tp = user_tp;
		return 0;
	}

	/*
	 * Top5 block mode: only neutralize when the native kernel would
	 * have succeeded, so guarded and native kernels agree on every
	 * error path (no EPERM-for-nonexistent-PID or sibling-TID
	 * fingerprints, B2).  Same-uid targets stay readable (B1).
	 * Without lookup helpers the old blanket behavior is kept.
	 */
	if (cg_thread_lookup_ready &&
	    (ti.same_tg || !ti.task_found || ti.same_uid || !ti.native_ok))
		return 1;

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

/* Helper prototypes; implementations live near the freeze-cache code. */
static clockid_t cg_sleeper_clock(u8 which);
static bool cg_timer_map_find_locked(struct k_itimer *timer,
				     struct cg_timer_map_entry *out);
static void cg_timer_map_insert(struct k_itimer *timer,
				const struct cg_target_info *ti);
static void cg_timer_map_remove(struct k_itimer *timer);
static bool cg_sample_target_cpu_clock(pid_t pid, bool perthread, u8 which,
				       s64 *sec, s64 *nsec);
static bool cg_freeze_peek_value(pid_t pid, bool perthread,
				 u64 start_time, u8 which,
				 s64 *sec, s64 *nsec);
static void cg_freeze_dummy_probe(pid_t pid, bool perthread,
				  u64 start_time);
static struct timespec64 cg_ts_add_saturated(struct timespec64 a,
					     struct timespec64 b);

static int cg_posix_timer_create_entry(struct kretprobe_instance *ri,
				       struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	struct k_itimer *new_timer = (struct k_itimer *)regs->regs[0];
	struct cg_target_info ti;
	bool neutralize = false;
	int rc;

	if (!new_timer)
		return 1;

	/*
	 * Top2: in freeze mode, virtualize timers created on a matched
	 * target's CPU clock by re-pointing them at the sleeper kthread's
	 * (never advancing) CPU clock.  The timer can then neither fire
	 * nor sample the target's real CPU time; the timer_set hook keeps
	 * TIMER_ABSTIME values consistent with the frozen snapshot.
	 */
	if (READ_ONCE(cg_action_mode) == CG_ACT_MODE_FREEZE &&
	    READ_ONCE(cg_sleeper_pid) > 0 &&
	    cg_resolve_target((u32)new_timer->it_clock, &ti) &&
	    ti.matched && ti.native_ok) {
		cg_log_hit((u32)new_timer->it_clock, &ti, CG_PROBE_OTHER,
			   "timer_redirect");
		new_timer->it_clock = cg_sleeper_clock(ti.which);
		cg_timer_map_insert(new_timer, &ti);
		return 1;
	}

	rc = cg_classify_cpu_clock((u32)new_timer->it_clock, CG_PROBE_OTHER, d,
				   NULL, NULL, &neutralize);
	if (neutralize)
		new_timer->it_clock = (clockid_t)CG_INVALID_CPUCLOCK;
	return rc;
}

static int cg_posix_timer_set_entry(struct kretprobe_instance *ri,
				    struct pt_regs *regs)
{
	struct k_itimer *timer = (struct k_itimer *)regs->regs[0];
	int flags = (int)regs->regs[1];
	struct itimerspec64 *val = (struct itimerspec64 *)regs->regs[2];
	struct cg_timer_map_entry e;
	struct timespec64 snap, k_ts, delta;
	unsigned long lock_flags;
	s64 ssec, snsec;

	/* Entry-only probe: never install the return probe. */
	if (!timer || !val || !(flags & TIMER_ABSTIME))
		return 1;

	/* POSIX: it_value == {0, 0} always disarms the timer regardless of
	 * TIMER_ABSTIME.  Never shift it into an armed expiry when S < K. */
	if (val->it_value.tv_sec == 0 && val->it_value.tv_nsec == 0)
		return 1;

	raw_spin_lock_irqsave(&cg_timer_map_lock, lock_flags);
	if (!cg_timer_map_find_locked(timer, &e)) {
		raw_spin_unlock_irqrestore(&cg_timer_map_lock, lock_flags);
		return 1;
	}
	raw_spin_unlock_irqrestore(&cg_timer_map_lock, lock_flags);

	/* Stale-entry guard: only adjust timers still pointing at the
	 * sleeper clock (the k_itimer memory may have been reused). */
	if (timer->it_clock != cg_sleeper_clock(e.which))
		return 1;

	/*
	 * Normalize the absolute expiry onto the sleeper timebase by mapping
	 * T -> K + (T - S), so timer_gettime reports T - S and thus agrees
	 * with the frozen snapshot S.  Relative timers need no adjustment:
	 * the sleeper clock never advances, so their remaining time stays
	 * constant exactly like a frozen clock.
	 *
	 * Note: TIMER_RETRY in do_timer_settime() cannot re-enter here with
	 * a double-subtracted value because cg_sleeper never runs CPU ticks.
	 *
	 * S comes from a read-only peek at the snapshot cache and K from
	 * the init-time cached sleeper readings; if no snapshot exists yet
	 * (TIMER_ABSTIME armed before the first clock_gettime of this
	 * target) we skip the adjustment - the timer stays redirected to
	 * the sleeper clock, so this degrades consistency but never leaks
	 * the target's real CPU time.
	 */
	if (!cg_sleeper_time_valid)
		return 1;
	if (!cg_freeze_peek_value(e.target_pid, e.perthread, e.start_time,
				  e.which, &ssec, &snsec))
		return 1;

	snap.tv_sec = ssec;
	snap.tv_nsec = (long)snsec;
	k_ts.tv_sec = cg_sleeper_sec[e.which];
	k_ts.tv_nsec = (long)cg_sleeper_nsec[e.which];
	if (timespec64_compare(&val->it_value, &snap) <= 0) {
		/* Non-zero past/present expiry: keep armed at 1 ns instead of
		 * clamping to {0, 0} (which would silently disarm).  On
		 * SCHED/PROF where K >= 1 ns this fires immediately; on VIRT
		 * (K == 0 on a kthread) it remains armed without disarming. */
		val->it_value.tv_sec = 0;
		val->it_value.tv_nsec = 1;
		return 1;
	}
	delta = timespec64_sub(val->it_value, snap);
	val->it_value = cg_ts_add_saturated(k_ts, delta);
	return 1;
}

static int cg_posix_timer_del_entry(struct kretprobe_instance *ri,
				    struct pt_regs *regs)
{
	struct k_itimer *timer = (struct k_itimer *)regs->regs[0];

	if (timer)
		cg_timer_map_remove(timer);
	return 1;
}

static int cg_posix_clock_set_entry(struct kretprobe_instance *ri,
				    struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	bool neutralize = false;
	int rc;

	/*
	 * Top5: route clock_settime through the same classify decision as
	 * clock_gettime so block mode cannot contradict itself (B3).
	 * Freeze mode passes through: the native EPERM on CPU clocks is
	 * normal and consistent with a successful frozen read.
	 */
	rc = cg_classify_cpu_clock((u32)regs->regs[0], CG_PROBE_OTHER, d,
				   NULL, NULL, &neutralize);
	if (neutralize)
		regs->regs[0] = CG_INVALID_CPUCLOCK;
	return rc;
}

static int cg_posix_nsleep_entry(struct kretprobe_instance *ri,
				 struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	u32 raw = (u32)regs->regs[0];
	int flags = (int)regs->regs[1];
	struct timespec64 *kt = (struct timespec64 *)regs->regs[2];
	struct cg_target_info ti;
	bool neutralize = false;
	int rc;

	if (READ_ONCE(cg_action_mode) == CG_ACT_MODE_FREEZE) {
		if (READ_ONCE(cg_sleeper_pid) <= 0)
			return 1;
		if (!cg_resolve_target(raw, &ti))
			return 1;
		cg_log_hit(raw, &ti, CG_PROBE_OTHER, "nanosleep");
		/* Native posix_cpu_nsleep() allows cross-process per-thread
		 * clocks (it only rejects self-thread with -EINVAL) and
		 * rejects non-leader process clocks (!native_ok) with -EINVAL.
		 * Redirect valid matched clocks to cg_sleeper and let
		 * non-leader process clocks fall through to native -EINVAL. */
		if (!ti.matched || !ti.native_ok)
			return 1;

		if ((flags & TIMER_ABSTIME) && kt) {
			s64 ssec, snsec;

			if (!cg_sleeper_time_valid ||
			    !cg_freeze_peek_value(ti.target, ti.perthread,
						  ti.start_time, ti.which,
						  &ssec, &snsec)) {
				pr_warn_ratelimited(CG_LOG_PREFIX
					"nanosleep abstime fixup skipped; redirecting without conversion\n");
			} else {
				struct timespec64 snap = {
					.tv_sec = ssec,
					.tv_nsec = (long)snsec,
				};
				struct timespec64 k_ts = {
					.tv_sec = cg_sleeper_sec[ti.which],
					.tv_nsec = (long)cg_sleeper_nsec[ti.which],
				};

				if (timespec64_compare(kt, &snap) <= 0) {
					if (!signal_pending(current)) {
						kt->tv_sec = 0;
						kt->tv_nsec = 0;
						regs->regs[1] &= ~(unsigned long)TIMER_ABSTIME;
					}
				} else {
					struct timespec64 delta =
						timespec64_sub(*kt, snap);

					*kt = cg_ts_add_saturated(k_ts, delta);
				}
			}
		}

		regs->regs[0] = (u64)(u32)cg_sleeper_clock(ti.which);
		return 1;
	}

	rc = cg_classify_cpu_clock(raw, CG_PROBE_OTHER, d, NULL, NULL,
				   &neutralize);
	if (neutralize)
		regs->regs[0] = CG_INVALID_CPUCLOCK;
	return rc;
}

static int cg_nanosleep_entry_common(struct kretprobe_instance *ri,
				     struct pt_regs *regs, bool compat32)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	struct pt_regs *user_regs = (struct pt_regs *)regs->regs[0];
	bool neutralize = false;
	u32 raw;
	int rc;

	(void)compat32;
	if (!user_regs)
		return 1;

	raw = (u32)user_regs->regs[0];

	rc = cg_classify_cpu_clock(raw, CG_PROBE_OTHER, d, NULL, NULL,
				   &neutralize);
	if (neutralize)
		user_regs->regs[0] = CG_INVALID_CLOCKID;
	return rc;
}

static int cg_nanosleep_entry(struct kretprobe_instance *ri,
			      struct pt_regs *regs)
{
	return cg_nanosleep_entry_common(ri, regs, false);
}

static int cg_compat_nanosleep_entry(struct kretprobe_instance *ri,
				     struct pt_regs *regs)
{
	/* 32-bit tasks arrive via __arm64_sys_clock_nanosleep_time32 with
	 * old_timespec32 user pointers. */
	return cg_nanosleep_entry_common(ri, regs, true);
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

/*
 * Top5: the snapshot source is never the user buffer anymore (anti F9
 * poisoning); this is only the write-back path.  Returns false when the
 * copy failed so the caller can fail with -EFAULT instead of silently
 * leaking the real value.
 */
static bool cg_write_user_ts(void __user *uptr, bool compat32,
			     s64 sec, s64 nsec)
{
	unsigned long rem;

	if (compat32) {
		struct cg_compat_timespec32 ts32 = {
			.tv_sec = (s32)sec,
			.tv_nsec = (s32)nsec,
		};

		if (!access_ok(uptr, sizeof(ts32)))
			return false;
		pagefault_disable();
		rem = raw_copy_to_user(uptr, &ts32, sizeof(ts32));
		pagefault_enable();
		return rem == 0;
	} else {
		struct cg_timespec64 ts64 = {
			.tv_sec = sec,
			.tv_nsec = nsec,
		};

		if (!access_ok(uptr, sizeof(ts64)))
			return false;
		pagefault_disable();
		rem = raw_copy_to_user(uptr, &ts64, sizeof(ts64));
		pagefault_enable();
		return rem == 0;
	}
}

static u32 cg_slot_hint_idx(pid_t pid, bool perthread, u64 start_time)
{
	u32 h = (u32)pid * 2654435761u;

	h ^= (u32)start_time;
	h ^= (u32)(start_time >> 32);
	h ^= perthread ? 0x9e3779b9u : 0u;
	return h & (CG_SLOT_HINTS - 1);
}

/*
 * Caller holds cg_freeze_lock (raw spinlock, irqs off).  A slot is dead
 * when its process is gone or the pid was reused (start_time changed).
 * find_task_by_vpid() is a pure RCU walk, safe in this atomic context.
 */
static bool cg_slot_target_dead_locked(const struct cg_freeze_slot *s)
{
	struct task_struct *task;
	bool dead;

	if (!cg_thread_lookup_ready)
		return false;

	rcu_read_lock();
	task = cg_find_task_by_vpid(s->pid);
	dead = !task || task->start_time != s->start_time;
	rcu_read_unlock();

	return dead;
}

/*
 * Caller holds cg_freeze_lock.  Returns the slot for (pid, perthread,
 * start_time), creating it if needed.  Top3 anti-flush (F4): a live
 * target's slot is NEVER evicted; only dead slots are reclaimed.  When
 * every slot holds a live target, *overflow is set and NULL is returned
 * (the caller passes the real value through and counts it).
 */
static struct cg_freeze_slot *cg_get_freeze_slot_locked(pid_t pid,
							bool perthread,
							u64 start_time,
							bool *overflow)
{
	struct cg_freeze_slot *free_slot = NULL;
	struct cg_freeze_slot *reuse_pid = NULL;
	struct cg_freeze_slot *s;
	struct cg_slot_hint *hint;
	unsigned int i;

	*overflow = false;
	hint = &cg_slot_hints[cg_slot_hint_idx(pid, perthread, start_time)];

	/* O(1) fast path for repeated reads of the same target (Top4). */
	s = hint->slot;
	if (s && s->valid && s->pid == pid && s->perthread == perthread &&
	    s->start_time == start_time)
		return s;

	for (i = 0; i < CG_FREEZE_SLOTS; i++) {
		s = &cg_freeze_slots[i];

		if (!s->valid) {
			if (!free_slot)
				free_slot = s;
			continue;
		}
		if (s->pid == pid && s->perthread == perthread) {
			if (s->start_time == start_time) {
				hint->slot = s;
				return s;
			}
			reuse_pid = s;
		}
	}

	if (reuse_pid) {
		s = reuse_pid;
	} else if (free_slot) {
		s = free_slot;
	} else {
		/* No free slot: reclaim a dead one, oldest-first is not
		 * required for correctness; take the first dead slot. */
		s = NULL;
		for (i = 0; i < CG_FREEZE_SLOTS; i++) {
			if (cg_freeze_slots[i].valid &&
			    cg_slot_target_dead_locked(&cg_freeze_slots[i])) {
				s = &cg_freeze_slots[i];
				break;
			}
		}
		if (!s) {
			*overflow = true;
			return NULL;
		}
	}

	memset(s, 0, sizeof(*s));
	s->valid = true;
	s->pid = pid;
	s->perthread = perthread;
	s->start_time = start_time;
	hint->slot = s;
	return s;
}

/*
 * Caller holds cg_freeze_lock.  Store the sampled real value as the
 * frozen value for clock w.
 *
 * B3: no cross-clock clamping (VIRT <= PROF <= SCHED) anymore.  The old
 * clamp forced nanosecond-exact equalities between PROF and SCHED (and
 * VIRT/PROF) that essentially never occur natively - a deterministic
 * fingerprint (F7).  Each clock is now frozen independently at its own
 * first-sampled real value; cross-clock orderings across asynchronous
 * first reads also occur natively, so this removes the anomaly instead
 * of creating one.
 */
static void cg_freeze_init_clock_locked(struct cg_freeze_slot *slot, u8 w,
					s64 sec, s64 nsec)
{
	if (sec < 0 || nsec < 0) {
		sec = 0;
		nsec = 0;
	}
	slot->sec[w] = sec;
	slot->nsec[w] = nsec;
	slot->has_clock[w] = true;
}

static int cg_clock_exit(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct cg_probe_data *d = (struct cg_probe_data *)ri->data;
	struct cg_freeze_slot *slot;
	s64 cur_sec = 0, cur_nsec = 0;
	s64 out_sec = 0, out_nsec = 0;
	bool need_write = false;
	bool overflow = false;
	unsigned long flags;
	u8 w;

	if (d->action == CG_DATA_OVERRIDE_ERRNO) {
		regs_set_return_value(regs, d->override_errno);
		return 0;
	}

	if (d->action == CG_DATA_NONE) {
		/* Top4/B2: mirror the hit path's lock + hint probe so miss
		 * exits cost nearly the same as hit exits.  Skip failed
		 * native reads symmetrically with CG_DATA_FREEZE. */
		if (regs_return_value(regs) == 0)
			cg_freeze_dummy_probe(d->target_pid, d->perthread,
					      d->start_time);
		return 0;
	}

	if (d->action != CG_DATA_FREEZE)
		return 0;

	if (regs_return_value(regs) != 0)
		return 0;

	w = d->which;
	if (w > 2)
		return 0;

	if (d->k_tp) {
		/* posix backend: the kernel sampled into its own buffer. */
		cur_sec = d->k_tp->tv_sec;
		cur_nsec = d->k_tp->tv_nsec;
	} else {
		/*
		 * Top5: never source the snapshot from the user buffer (anti
		 * F9).  This branch is unreachable in practice - freeze mode
		 * requires the posix backend, where k_tp is always set - so
		 * fail closed by leaving the native value untouched.
		 */
		return 0;
	}

	raw_spin_lock_irqsave(&cg_freeze_lock, flags);
	slot = cg_get_freeze_slot_locked(d->target_pid, d->perthread,
					 d->start_time, &overflow);
	if (!slot) {
		raw_spin_unlock_irqrestore(&cg_freeze_lock, flags);
		atomic64_inc(&cg_freeze_overflow);
		if (unlikely(!atomic_read(&cg_freeze_overflow_seen)) &&
		    atomic_cmpxchg(&cg_freeze_overflow_seen, 0, 1) == 0)
			pr_warn(CG_LOG_PREFIX
				"freeze slots exhausted by live targets; passing real value through (see freeze_overflow)\n");
		return 0;
	}
	slot->last_used = ++cg_freeze_lru_seq;

	if (!slot->has_clock[w]) {
		cg_freeze_init_clock_locked(slot, w, cur_sec, cur_nsec);
		out_sec = slot->sec[w];
		out_nsec = slot->nsec[w];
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
		} else if (d->user_tp &&
			   !cg_write_user_ts(d->user_tp, d->compat32,
					     out_sec, out_nsec)) {
			/* Top5: never silently leak the real value. */
			regs_set_return_value(regs, -EFAULT);
		}
	}

	return 0;
}

/*
 * Top2 helpers: sleeper kthread, redirected-timer map, direct CPU clock
 * sampling and snapshot ensure.
 */

/*
 * Permanently sleeping kthread whose CPU clock never advances.
 *
 * wait_event_idle() parks the thread in TASK_IDLE (TASK_UNINTERRUPTIBLE |
 * TASK_NOLOAD) instead of plain TASK_UNINTERRUPTIBLE.  A permanent D-state
 * kthread is reported by khungtaskd after hung_task_timeout_secs and can
 * panic the kernel when hung_task_panic=1 (llkd.rc sets this on many
 * devices), and llkd/OEM D-state watchdogs react the same way; TASK_IDLE
 * tasks are skipped by both and are excluded from the load average.
 * kthread_stop() still wakes the thread: wake_up_process() matches
 * TASK_NORMAL, which overlaps TASK_IDLE's UNINTERRUPTIBLE bit.
 */
static int cg_sleeper_fn(void *unused)
{
	wait_event_idle(cg_sleeper_wq, kthread_should_stop());
	return 0;
}

static void __nocfi cg_sleeper_start(void)
{
	struct task_struct *task;
	unsigned int w;

	task = kthread_run(cg_sleeper_fn, NULL, "cg_sleeper");
	if (IS_ERR(task)) {
		pr_warn(CG_LOG_PREFIX "failed to start sleeper kthread: %ld\n",
			PTR_ERR(task));
		WRITE_ONCE(cg_sleeper_task, NULL);
		WRITE_ONCE(cg_sleeper_pid, 0);
		return;
	}
	WRITE_ONCE(cg_sleeper_task, task);
	if (cg_task_pid_nr_ns_fn)
		WRITE_ONCE(cg_sleeper_pid,
			   cg_task_pid_nr_ns_fn(task, PIDTYPE_PID, NULL));
	else
		WRITE_ONCE(cg_sleeper_pid, task->pid);

	/*
	 * Let the kthread run once and fall asleep, then cache its CPU
	 * clock readings.  This runs in insmod process context (safe to
	 * call posix_cpu_clock_get here, and no ClockGuard probe is
	 * registered yet anyway).  The kthread never runs again, so the
	 * cached values remain exact for the module's lifetime.
	 */
	msleep(20);
	cg_sleeper_time_valid = true;
	for (w = 0; w < 3; w++) {
		if (!cg_sample_target_cpu_clock(READ_ONCE(cg_sleeper_pid),
						false, w,
						&cg_sleeper_sec[w],
						&cg_sleeper_nsec[w])) {
			cg_sleeper_time_valid = false;
			break;
		}
	}
	if (!cg_sleeper_time_valid)
		pr_warn(CG_LOG_PREFIX
			"could not sample sleeper clock; TIMER_ABSTIME virtualization degraded\n");
}

static void cg_sleeper_stop(void)
{
	struct task_struct *task = READ_ONCE(cg_sleeper_task);

	WRITE_ONCE(cg_sleeper_pid, 0);
	WRITE_ONCE(cg_sleeper_task, NULL);
	if (task)
		kthread_stop(task);
}

static clockid_t cg_sleeper_clock(u8 which)
{
	u32 clk = (~(u32)READ_ONCE(cg_sleeper_pid) << 3) | (which & 3u);

	return (clockid_t)(s32)clk;
}

/*
 * Sample a task's real CPU clock by calling the resolved
 * posix_cpu_clock_get() directly.  Only ever called from module init
 * (process context, before any ClockGuard probe is registered) to cache
 * the sleeper kthread's constant CPU clock; never from probe context.
 */
static bool __nocfi cg_sample_target_cpu_clock(pid_t pid, bool perthread,
					       u8 which, s64 *sec, s64 *nsec)
{
	struct timespec64 ts;
	u32 clk;
	int rc;

	if (!cg_posix_cpu_clock_get_fn || pid <= 0 || which > 2)
		return false;

	clk = (~(u32)pid << 3) | (perthread ? 4u : 0u) | which;
	rc = cg_posix_cpu_clock_get_fn((clockid_t)(s32)clk, &ts);
	if (rc != 0)
		return false;

	*sec = ts.tv_sec;
	*nsec = ts.tv_nsec;
	return true;
}

static struct timespec64 cg_ts_add_saturated(struct timespec64 a,
					     struct timespec64 b)
{
	if (b.tv_sec > S64_MAX - a.tv_sec - 1) {
		struct timespec64 sat = {
			.tv_sec = S64_MAX - 1,
			.tv_nsec = NSEC_PER_SEC - 1,
		};
		return sat;
	}
	return timespec64_add(a, b);
}

static bool cg_timer_map_find_locked(struct k_itimer *timer,
				     struct cg_timer_map_entry *out)
{
	unsigned int i;

	for (i = 0; i < CG_TIMER_MAP_SIZE; i++) {
		if (cg_timer_map[i].timer == timer) {
			cg_timer_map[i].last_used = ++cg_timer_map_seq;
			*out = cg_timer_map[i];
			return true;
		}
	}
	return false;
}

static void cg_timer_map_insert(struct k_itimer *timer,
				const struct cg_target_info *ti)
{
	struct cg_timer_map_entry *e, *victim = NULL;
	unsigned long flags;
	unsigned int i;

	raw_spin_lock_irqsave(&cg_timer_map_lock, flags);
	for (i = 0; i < CG_TIMER_MAP_SIZE; i++) {
		if (cg_timer_map[i].timer == timer) {
			victim = &cg_timer_map[i];
			goto found;
		}
	}
	for (i = 0; i < CG_TIMER_MAP_SIZE; i++) {
		if (!cg_timer_map[i].timer) {
			victim = &cg_timer_map[i];
			goto found;
		}
	}
	victim = &cg_timer_map[0];
	for (i = 1; i < CG_TIMER_MAP_SIZE; i++) {
		if (cg_timer_map[i].last_used < victim->last_used)
			victim = &cg_timer_map[i];
	}
found:
	e = victim;
	e->timer = timer;
	e->target_pid = ti->target;
	e->start_time = ti->start_time;
	e->perthread = ti->perthread;
	e->which = ti->which;
	e->last_used = ++cg_timer_map_seq;
	raw_spin_unlock_irqrestore(&cg_timer_map_lock, flags);
}

static void cg_timer_map_remove(struct k_itimer *timer)
{
	unsigned long flags;
	unsigned int i;

	raw_spin_lock_irqsave(&cg_timer_map_lock, flags);
	for (i = 0; i < CG_TIMER_MAP_SIZE; i++) {
		if (cg_timer_map[i].timer == timer) {
			memset(&cg_timer_map[i], 0, sizeof(cg_timer_map[i]));
			break;
		}
	}
	raw_spin_unlock_irqrestore(&cg_timer_map_lock, flags);
}

/*
 * B2 timing equalization: the CG_DATA_NONE exit path takes the same lock
 * and probes the same hint slot the hit fast path touches, so hit and
 * miss exits cost nearly the same.  The result is deliberately discarded
 * into cg_timing_sink (which also keeps the loads from being optimized
 * away); no slot is created or modified.
 *
 * Note: this puts cg_freeze_lock on every restricted cross-process read,
 * including pid-scanning misses - contention only among restricted
 * (app) callers, which is the attack path being taxed anyway.
 */
static u64 cg_timing_sink;

static void cg_freeze_dummy_probe(pid_t pid, bool perthread, u64 start_time)
{
	struct cg_freeze_slot *s;
	unsigned long flags;

	raw_spin_lock_irqsave(&cg_freeze_lock, flags);
	s = cg_slot_hints[cg_slot_hint_idx(pid, perthread, start_time)].slot;
	if (s)
		cg_timing_sink ^= (u64)s->pid ^ s->start_time ^
				  (u64)s->valid ^ (u64)s->last_used;
	raw_spin_unlock_irqrestore(&cg_freeze_lock, flags);
}

/*
 * Look up the frozen value for (pid, perthread, start_time, which)
 * without creating or initializing anything.  Returns false when no
 * snapshot exists yet; callers then degrade to redirect-only behavior,
 * which can cost consistency but never leaks the real CPU time.
 */
static bool cg_freeze_peek_value(pid_t pid, bool perthread,
				 u64 start_time, u8 which,
				 s64 *sec, s64 *nsec)
{
	struct cg_freeze_slot *s;
	unsigned long flags;
	unsigned int i;
	bool found = false;

	if (which > 2)
		return false;

	raw_spin_lock_irqsave(&cg_freeze_lock, flags);
	s = cg_slot_hints[cg_slot_hint_idx(pid, perthread, start_time)].slot;
	if (s && s->valid && s->pid == pid && s->perthread == perthread &&
	    s->start_time == start_time && s->has_clock[which]) {
		*sec = s->sec[which];
		*nsec = s->nsec[which];
		found = true;
		goto out;
	}
	for (i = 0; i < CG_FREEZE_SLOTS; i++) {
		s = &cg_freeze_slots[i];
		if (s->valid && s->pid == pid && s->perthread == perthread &&
		    s->start_time == start_time && s->has_clock[which]) {
			*sec = s->sec[which];
			*nsec = s->nsec[which];
			found = true;
			goto out;
		}
	}
out:
	raw_spin_unlock_irqrestore(&cg_freeze_lock, flags);
	return found;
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
	for (i = 0; i < ARRAY_SIZE(cg_aux_probes); i++) {
		if (cg_aux_probes[i].registered) {
			unregister_kretprobe(&cg_aux_probes[i].rp);
			cg_aux_probes[i].registered = false;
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
		/* Top4 installs a return probe on every restricted
		 * cross-process read, so allow more concurrency. */
		p->rp.maxactive = 256;

		ret = register_kretprobe(&p->rp);
		if (ret) {
			if (p->required) {
				pr_warn(CG_LOG_PREFIX
					"register_kretprobe(%s) failed: %d; posix_cpu backend unavailable\n",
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

static int cg_register_syscall_probe(struct cg_syscall_probe *p)
{
	int ret;

	memset(&p->rp, 0, sizeof(p->rp));
	p->rp.kp.symbol_name = p->symbol;
	if (p->entry)
		p->rp.entry_handler = p->entry;
	else if (p->kind == CG_PROBE_GETTIME64)
		p->rp.entry_handler = cg_clock_entry_64;
	else if (p->kind == CG_PROBE_GETTIME32)
		p->rp.entry_handler = cg_clock_entry_32;
	else
		p->rp.entry_handler = cg_clock_entry_other;
	p->rp.handler = cg_clock_exit;
	p->rp.data_size = sizeof(struct cg_probe_data);
	/* Top5: the syscall path can sleep on user page faults while an
	 * instance is held, so allow more concurrency than before. */
	p->rp.maxactive = 256;

	ret = register_kretprobe(&p->rp);
	if (ret)
		return ret;

	p->registered = true;
	cg_hooked_count++;
	pr_info(CG_LOG_PREFIX "hooked %s\n", p->symbol);
	return 0;
}

/*
 * Probe whether this kernel permits cross-process MAKE_THREAD_CPUCLOCK reads.
 * Newer/patched GKI kernels enforce same_thread_group() and return -EINVAL on
 * all four syscalls; older unpatched kernels succeed.  Runs from module init
 * in process context before any ClockGuard probe is registered.
 */
static void cg_probe_native_cross_proc_thread_ok(void)
{
	pid_t probe_pid = READ_ONCE(cg_sleeper_pid);
	s64 sec = 0, nsec = 0;

	if (probe_pid <= 0)
		probe_pid = 1;
	if (!cg_posix_cpu_clock_get_fn || probe_pid <= 0 ||
	    probe_pid == cg_current_tgid()) {
		cg_native_cross_proc_thread_ok = false;
		return;
	}
	cg_native_cross_proc_thread_ok =
		cg_sample_target_cpu_clock(probe_pid, true, 2, &sec, &nsec);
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
	cg_posix_cpu_clock_get_fn = (cg_posix_cpu_clock_get_t)pm_symres_lookup(
		&cg_symres, "posix_cpu_clock_get", CG_LOG_PREFIX);

	if (use_posix_cpu_hooks) {
		/* The sleeper kthread must exist before any probe goes live
		 * so the Top2 timer redirect never has a gap. */
		cg_sleeper_start();
		cg_probe_native_cross_proc_thread_ok();
		if (READ_ONCE(cg_sleeper_pid) > 0 &&
		    cg_register_posix_probes() == 0)
			goto loaded;
		cg_unregister_probes();
		cg_sleeper_stop();
	}

	cg_probe_native_cross_proc_thread_ok();

	/*
	 * Top5: freeze mode needs the posix_cpu backend for timer and
	 * nanosleep virtualization; refuse to load rather than silently
	 * falling back to the syscall backend with holes in the
	 * protection.  block mode may still use the syscall backend.
	 */
	if (READ_ONCE(cg_action_mode) == CG_ACT_MODE_FREEZE) {
		pr_err(CG_LOG_PREFIX
		       "action_mode=freeze requires the posix_cpu hook backend; refusing to load (insmod with action_mode=block to use the syscall backend)\n");
		cg_unregister_probes();
		cg_free_rcu_tables();
		return -EOPNOTSUPP;
	}

	pr_warn(CG_LOG_PREFIX
		"posix_cpu backend unavailable; using syscall hooks (block mode only)\n");

	for (i = 0; i < ARRAY_SIZE(cg_probes); i++) {
		ret = cg_register_syscall_probe(&cg_probes[i]);
		if (ret) {
			if (cg_probes[i].required) {
				pr_err(CG_LOG_PREFIX
				       "register_kretprobe(%s) failed: %d\n",
				       cg_probes[i].symbol, ret);
				cg_unregister_probes();
				cg_free_rcu_tables();
				return ret;
			}
			pr_info(CG_LOG_PREFIX "skip optional %s: %d\n",
				cg_probes[i].symbol, ret);
		}
	}
	for (i = 0; i < ARRAY_SIZE(cg_aux_probes); i++) {
		ret = cg_register_syscall_probe(&cg_aux_probes[i]);
		if (ret) {
			if (cg_aux_probes[i].required) {
				pr_err(CG_LOG_PREFIX
				       "register_kretprobe(%s) failed: %d\n",
				       cg_aux_probes[i].symbol, ret);
				cg_unregister_probes();
				cg_free_rcu_tables();
				return ret;
			}
			pr_info(CG_LOG_PREFIX "skip optional %s: %d\n",
				cg_aux_probes[i].symbol, ret);
		}
	}

loaded:
	cg_loaded = true;
	pr_info(CG_LOG_PREFIX
		"loaded: backend=%s hooked=%u action_mode=%s deny_mode=%s scope_mode=%s block_cross_proc=%d thread_lookup_ready=%d native_thread_clock=%d symres=%s(%s)\n",
		cg_hook_backend_str(),
		cg_hooked_count,
		READ_ONCE(cg_action_mode) == CG_ACT_MODE_BLOCK ? "block" : "freeze",
		READ_ONCE(cg_deny_mode) == CG_DENY_EINVAL ? "einval" : "eperm",
		READ_ONCE(cg_scope_mode) == CG_SCOPE_DENY ? "deny" : "apps",
		READ_ONCE(block_cross_proc) ? 1 : 0,
		cg_thread_lookup_ready ? 1 : 0,
		cg_native_cross_proc_thread_ok ? 1 : 0,
		symres, pm_symres_method_str(&cg_symres));

	return 0;
}

static void __exit clockguard_exit(void)
{
	unsigned long total_missed = cg_missed_total();
	unsigned long flags;

	cg_unregister_probes();
	cg_sleeper_stop();
	cg_free_rcu_tables();
	cg_clear_freeze_cache();
	raw_spin_lock_irqsave(&cg_timer_map_lock, flags);
	memset(cg_timer_map, 0, sizeof(cg_timer_map));
	raw_spin_unlock_irqrestore(&cg_timer_map_lock, flags);
	cg_loaded = false;

	pr_info(CG_LOG_PREFIX
		"unloaded: frozen_hits=%lld blocked_hits=%lld freeze_overflow=%lld missed=%lu\n",
		(long long)atomic64_read(&cg_frozen_hits),
		(long long)atomic64_read(&cg_blocked_hits),
		(long long)atomic64_read(&cg_freeze_overflow),
		total_missed);
}

module_init(clockguard_init);
module_exit(clockguard_exit);

MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Isolate or freeze cross-process dynamic POSIX CPU clocks for Android apps");
