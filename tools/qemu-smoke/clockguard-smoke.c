#define _GNU_SOURCE
#include <errno.h>
#include <linux/types.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAKE_PROCESS_CPUCLOCK(pid, clock) \
	((clockid_t)((~(unsigned int)(pid) << 3) | (unsigned int)(clock)))
#define MAKE_THREAD_CPUCLOCK(tid, clock) \
	((clockid_t)((~(unsigned int)(tid) << 3) | (unsigned int)(clock) | 4u))

#define TS_SENTINEL_SEC  ((time_t)0x55aa55aaL)
#define TS_SENTINEL_NSEC ((long)0x12345678L)
#define RES_SENTINEL_SEC  ((time_t)0x11223344L)
#define RES_SENTINEL_NSEC ((long)0x55667788L)

static int g_failed;
static volatile sig_atomic_t g_sigusr1_count;

static void sigusr1_handler(int signo)
{
	(void)signo;
	g_sigusr1_count++;
}
/* ARM64 Bionic static startup requires PT_TLS alignment >= 64. */
__attribute__((aligned(64))) static _Thread_local uint64_t g_bionic_tls_align = 1;

static void report_pass(const char *msg)
{
	printf("TEST PASS: clockguard %s\n", msg);
}

static void report_fail(const char *msg)
{
	printf("TEST FAIL: clockguard %s\n", msg);
	g_failed = 1;
}

static int raw_clock_gettime(clockid_t clk, struct timespec *ts)
{
	return (int)syscall(__NR_clock_gettime, clk, ts);
}

static int raw_clock_getres(clockid_t clk, struct timespec *res)
{
	return (int)syscall(__NR_clock_getres, clk, res);
}

static int raw_clock_nanosleep(clockid_t clk, int flags,
			       const struct timespec *req, struct timespec *rem)
{
	return (int)syscall(__NR_clock_nanosleep, clk, flags, req, rem);
}

static int raw_timer_create(clockid_t clk, struct sigevent *sev, int *tid)
{
	return (int)syscall(__NR_timer_create, clk, sev, tid);
}

static int raw_timer_delete(int tid)
{
	return (int)syscall(__NR_timer_delete, tid);
}

static int raw_timer_settime(int tid, int flags,
			     const struct itimerspec *val,
			     struct itimerspec *old)
{
	return (int)syscall(__NR_timer_settime, tid, flags, val, old);
}

static int raw_timer_gettime(int tid, struct itimerspec *val)
{
	return (int)syscall(__NR_timer_gettime, tid, val);
}

static pid_t raw_gettid(void)
{
	return (pid_t)syscall(__NR_gettid);
}

static int check_allow_clock(const char *label, clockid_t clk)
{
	struct timespec ts;
	struct timespec res;

	memset(&ts, 0, sizeof(ts));
	memset(&res, 0, sizeof(res));

	if (raw_clock_gettime(clk, &ts) != 0) {
		char buf[160];
		snprintf(buf, sizeof(buf), "%s clock_gettime failed errno=%d",
			 label, errno);
		report_fail(buf);
		return -1;
	}
	if (raw_clock_getres(clk, &res) != 0) {
		char buf[160];
		snprintf(buf, sizeof(buf), "%s clock_getres failed errno=%d",
			 label, errno);
		report_fail(buf);
		return -1;
	}
	return 0;
}

static void check_block_clock(const char *label, clockid_t clk, int expected_errno)
{
	struct timespec ts = { TS_SENTINEL_SEC, TS_SENTINEL_NSEC };
	struct timespec res = { RES_SENTINEL_SEC, RES_SENTINEL_NSEC };
	int rc;
	int err;
	char buf[192];

	errno = 0;
	rc = raw_clock_gettime(clk, &ts);
	err = errno;
	if (rc != -1 || err != expected_errno) {
		snprintf(buf, sizeof(buf),
			 "%s clock_gettime rc=%d errno=%d (expected -1/%d)",
			 label, rc, err, expected_errno);
		report_fail(buf);
	} else if (ts.tv_sec != TS_SENTINEL_SEC || ts.tv_nsec != TS_SENTINEL_NSEC) {
		snprintf(buf, sizeof(buf),
			 "%s clock_gettime modified user buffer (%ld,%ld)",
			 label, (long)ts.tv_sec, ts.tv_nsec);
		report_fail(buf);
	}

	errno = 0;
	rc = raw_clock_getres(clk, &res);
	err = errno;
	if (rc != -1 || err != expected_errno) {
		snprintf(buf, sizeof(buf),
			 "%s clock_getres rc=%d errno=%d (expected -1/%d)",
			 label, rc, err, expected_errno);
		report_fail(buf);
	} else if (res.tv_sec != RES_SENTINEL_SEC || res.tv_nsec != RES_SENTINEL_NSEC) {
		snprintf(buf, sizeof(buf),
			 "%s clock_getres modified user buffer (%ld,%ld)",
			 label, (long)res.tv_sec, res.tv_nsec);
		report_fail(buf);
	}
}

struct sibling_ctx {
	int ready_pipe_w;
	int stop_pipe_r;
};

static void *sibling_thread_fn(void *arg)
{
	struct sibling_ctx *ctx = (struct sibling_ctx *)arg;
	pid_t tid = raw_gettid();
	char ch = 0;

	if (write(ctx->ready_pipe_w, &tid, sizeof(tid)) != sizeof(tid))
		return NULL;

	/* Stay alive until parent closes stop_pipe. */
	while (read(ctx->stop_pipe_r, &ch, 1) > 0)
		;
	return NULL;
}

struct helper_proc {
	pid_t pid;
	int pipe_w;
	int done_r;
};

static int ts_cmp(const struct timespec *a, const struct timespec *b)
{
	if (a->tv_sec != b->tv_sec)
		return a->tv_sec < b->tv_sec ? -1 : 1;
	if (a->tv_nsec != b->tv_nsec)
		return a->tv_nsec < b->tv_nsec ? -1 : 1;
	return 0;
}

static uint64_t ts_to_ns(const struct timespec *ts)
{
	return (uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec;
}

static void burn_self_cpu_ms(uint64_t ms)
{
	struct timespec start = { 0, 0 }, cur = { 0, 0 };
	volatile uint64_t acc = 1;

	raw_clock_gettime(CLOCK_THREAD_CPUTIME_ID, &start);
	for (;;) {
		uint64_t i;

		for (i = 0; i < 200000ULL; i++)
			acc = (acc * 1103515245ULL + 12345ULL) ^ i;
		if (raw_clock_gettime(CLOCK_THREAD_CPUTIME_ID, &cur) != 0)
			break;
		if (ts_to_ns(&cur) - ts_to_ns(&start) >= ms * 1000000ULL)
			break;
	}
	(void)acc;
}

static int spawn_helper_named(struct helper_proc *h, const char *comm)
{
	int pfd[2];
	int done[2];
	char b = 0;
	pid_t pid;

	if (pipe(pfd) != 0 || pipe(done) != 0)
		return -1;

	pid = fork();
	if (pid < 0)
		return -1;

	if (pid == 0) {
		close(pfd[1]);
		close(done[0]);
		if (comm && comm[0])
			prctl(PR_SET_NAME, comm, 0, 0, 0);
		if (write(done[1], "R", 1) != 1)
			_exit(1);
		while (read(pfd[0], &b, 1) > 0) {
			if (b == 'Q')
				break;
			if (b == 'B') {
				burn_self_cpu_ms(40);
				if (write(done[1], "D", 1) != 1)
					_exit(1);
			}
		}
		_exit(0);
	}

	close(pfd[0]);
	close(done[1]);
	if (read(done[0], &b, 1) != 1) {
		close(done[0]);
		close(pfd[1]);
		waitpid(pid, NULL, 0);
		return -1;
	}
	h->pid = pid;
	h->pipe_w = pfd[1];
	h->done_r = done[0];
	return 0;
}

static int spawn_helper(struct helper_proc *h)
{
	return spawn_helper_named(h, NULL);
}

static int spawn_helper_exe(struct helper_proc *h, const char *self_path,
			    const char *exe_basename, const char *comm,
			    char *link_path_out, size_t link_path_sz)
{
	const char *slash;
	int pfd[2];
	int done[2];
	char b = 0;
	pid_t pid;

	slash = strrchr(self_path, '/');
	if (slash) {
		size_t dir_len = (size_t)(slash - self_path);

		if (dir_len + 1 + strlen(exe_basename) + 1 > link_path_sz)
			return -1;
		memcpy(link_path_out, self_path, dir_len);
		snprintf(link_path_out + dir_len, link_path_sz - dir_len,
			 "/%s", exe_basename);
	} else {
		if (snprintf(link_path_out, link_path_sz, "./%s",
			     exe_basename) >= (int)link_path_sz)
			return -1;
	}

	unlink(link_path_out);
	if (link(self_path, link_path_out) != 0)
		return -1;

	if (pipe(pfd) != 0 || pipe(done) != 0) {
		unlink(link_path_out);
		return -1;
	}

	pid = fork();
	if (pid < 0) {
		close(pfd[0]);
		close(pfd[1]);
		close(done[0]);
		close(done[1]);
		unlink(link_path_out);
		return -1;
	}

	if (pid == 0) {
		char *argv_child[4];

		dup2(pfd[0], STDIN_FILENO);
		dup2(done[1], STDOUT_FILENO);
		close(pfd[0]);
		close(pfd[1]);
		close(done[0]);
		close(done[1]);
		argv_child[0] = link_path_out;
		argv_child[1] = "--helper-burn";
		argv_child[2] = (char *)(comm ? comm : exe_basename);
		argv_child[3] = NULL;
		execv(link_path_out, argv_child);
		_exit(127);
	}

	close(pfd[0]);
	close(done[1]);
	if (read(done[0], &b, 1) != 1 || b != 'R') {
		close(done[0]);
		close(pfd[1]);
		waitpid(pid, NULL, 0);
		unlink(link_path_out);
		return -1;
	}
	h->pid = pid;
	h->pipe_w = pfd[1];
	h->done_r = done[0];
	return 0;
}

static int trigger_helper_burn(struct helper_proc *h)
{
	char b = 0;

	if (write(h->pipe_w, "B", 1) != 1)
		return -1;
	if (read(h->done_r, &b, 1) != 1 || b != 'D')
		return -1;
	return 0;
}

static void stop_helper(struct helper_proc *h)
{
	if (h->pipe_w >= 0) {
		(void)write(h->pipe_w, "Q", 1);
		close(h->pipe_w);
		h->pipe_w = -1;
	}
	if (h->done_r >= 0) {
		close(h->done_r);
		h->done_r = -1;
	}
	if (h->pid > 0) {
		waitpid(h->pid, NULL, 0);
		h->pid = -1;
	}
}

static int run_as_uid(uid_t uid, int (*fn)(void *ctx), void *ctx)
{
	pid_t pid = fork();
	int status = 0;

	if (pid < 0) {
		report_fail("fork failed");
		return -1;
	}

	if (pid == 0) {
		if (setgid((gid_t)uid) != 0 || setuid((uid_t)uid) != 0) {
			printf("TEST FAIL: clockguard setuid(%u) errno=%d\n",
			       (unsigned int)uid, errno);
			_exit(1);
		}
		_exit(fn(ctx) == 0 ? 0 : 1);
	}

	if (waitpid(pid, &status, 0) < 0 || !WIFEXITED(status) ||
	    WEXITSTATUS(status) != 0) {
		g_failed = 1;
		return -1;
	}
	return 0;
}

struct test_args {
	pid_t helper_pid;
	int expected_errno;
	bool native_thread_ok;
};

struct freeze_args {
	struct helper_proc *target;
	struct helper_proc *exe_target;
	struct helper_proc *normal;
};

static int write_sysfs_str(const char *path, const char *val)
{
	FILE *fp = fopen(path, "w");
	int rc;

	if (!fp)
		return -1;
	rc = fputs(val, fp);
	if (fclose(fp) != 0 || rc < 0)
		return -1;
	return 0;
}

static int check_frozen_proc_clocks(const char *tag, pid_t pid,
				    struct helper_proc *proc)
{
	struct timespec before[3], after[3], res;
	int w;

	for (w = 0; w <= 2; w++) {
		if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(pid, w),
				      &before[w]) != 0) {
			char buf[128];
			snprintf(buf, sizeof(buf),
				 "%s initial clock_gettime failed", tag);
			report_fail(buf);
			return -1;
		}
	}
	if (raw_clock_getres(MAKE_PROCESS_CPUCLOCK(pid, 2), &res) != 0) {
		char buf[128];
		snprintf(buf, sizeof(buf), "%s clock_getres failed", tag);
		report_fail(buf);
		return -1;
	}
	if (trigger_helper_burn(proc) != 0) {
		char buf[128];
		snprintf(buf, sizeof(buf), "%s helper burn failed", tag);
		report_fail(buf);
		return -1;
	}
	for (w = 0; w <= 2; w++) {
		if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(pid, w),
				      &after[w]) != 0) {
			char buf[128];
			snprintf(buf, sizeof(buf),
				 "%s second clock_gettime failed", tag);
			report_fail(buf);
			return -1;
		}
		if (ts_cmp(&after[w], &before[w]) != 0) {
			char buf[160];
			snprintf(buf, sizeof(buf),
				 "%s clock w=%d changed (%ld.%09ld -> %ld.%09ld)",
				 tag, w, (long)before[w].tv_sec, before[w].tv_nsec,
				 (long)after[w].tv_sec, after[w].tv_nsec);
			report_fail(buf);
		}
	}
	/*
	 * No cross-clock ordering assertion anymore: since the B3 hardening
	 * each clock is frozen independently at its own first-sampled real
	 * value (the old VIRT <= PROF <= SCHED clamp was removed because it
	 * forced nanosecond-exact PROF/SCHED equalities no native kernel
	 * produces).  Per-clock dt=0 above is the assertion that matters.
	 */
	return 0;
}

static int child_freeze_check(void *raw_ctx)
{
	struct freeze_args *fa = (struct freeze_args *)raw_ctx;
	struct timespec n_before, n_after;

	g_failed = 0;
	if (check_frozen_proc_clocks("freeze target", fa->target->pid,
				     fa->target) != 0)
		return -1;
	if (fa->exe_target &&
	    check_frozen_proc_clocks("freeze exe_target", fa->exe_target->pid,
				     fa->exe_target) != 0)
		return -1;

	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->normal->pid, 2),
			      &n_before) != 0) {
		report_fail("freeze initial normal clock_gettime failed");
		return -1;
	}
	if (trigger_helper_burn(fa->normal) != 0) {
		report_fail("freeze normal helper burn failed");
		return -1;
	}
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->normal->pid, 2),
			      &n_after) != 0) {
		report_fail("freeze second normal clock_gettime failed");
		return -1;
	}
	if (ts_cmp(&n_after, &n_before) <= 0) {
		char buf[160];
		snprintf(buf, sizeof(buf),
			 "freeze normal process did not advance (%ld.%09ld -> %ld.%09ld)",
			 (long)n_before.tv_sec, n_before.tv_nsec,
			 (long)n_after.tv_sec, n_after.tv_nsec);
		report_fail(buf);
	}

	return g_failed ? -1 : 0;
}

static int child_freeze_pid_check(void *raw_ctx)
{
	struct freeze_args *fa = (struct freeze_args *)raw_ctx;
	struct timespec before, after;

	g_failed = 0;
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->target->pid, 2), &before) != 0) {
		report_fail("freeze-pid initial clock_gettime failed");
		return -1;
	}
	if (trigger_helper_burn(fa->target) != 0) {
		report_fail("freeze-pid helper burn failed");
		return -1;
	}
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->target->pid, 2), &after) != 0) {
		report_fail("freeze-pid second clock_gettime failed");
		return -1;
	}
	if (ts_cmp(&after, &before) != 0) {
		char buf[160];
		snprintf(buf, sizeof(buf),
			 "freeze-pid target clock changed (%ld.%09ld -> %ld.%09ld)",
			 (long)before.tv_sec, before.tv_nsec,
			 (long)after.tv_sec, after.tv_nsec);
		report_fail(buf);
	}
	return g_failed ? -1 : 0;
}

/* Generate one matched and one unmatched read for hit_log testing, plus an
 * intra-process sibling thread read that must NOT pollute hit_log. */
static int child_log_check(void *raw_ctx)
{
	struct freeze_args *fa = (struct freeze_args *)raw_ctx;
	int ready[2], stop[2];
	struct sibling_ctx sctx;
	pthread_t th;
	pid_t sibling_tid = 0;
	struct timespec ts;

	g_failed = 0;
	if (pipe(ready) != 0 || pipe(stop) != 0) {
		report_fail("log sibling pipe failed");
		return -1;
	}
	sctx.ready_pipe_w = ready[1];
	sctx.stop_pipe_r = stop[0];
	if (pthread_create(&th, NULL, sibling_thread_fn, &sctx) != 0) {
		close(ready[0]);
		close(ready[1]);
		close(stop[0]);
		close(stop[1]);
		report_fail("log sibling pthread_create failed");
		return -1;
	}
	if (read(ready[0], &sibling_tid, sizeof(sibling_tid)) != sizeof(sibling_tid) ||
	    sibling_tid <= 0) {
		close(ready[0]);
		close(ready[1]);
		close(stop[1]);
		pthread_join(th, NULL);
		close(stop[0]);
		report_fail("log sibling tid read failed");
		return -1;
	}
	close(ready[0]);
	close(ready[1]);
	if (raw_clock_gettime(MAKE_THREAD_CPUCLOCK(sibling_tid, 2), &ts) != 0) {
		close(stop[1]);
		pthread_join(th, NULL);
		close(stop[0]);
		report_fail("log sibling clock_gettime failed");
		return -1;
	}
	close(stop[1]);
	pthread_join(th, NULL);
	close(stop[0]);

	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->target->pid, 2),
			      &ts) != 0) {
		report_fail("log target clock_gettime failed");
		return -1;
	}
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->normal->pid, 2),
			      &ts) != 0) {
		report_fail("log normal clock_gettime failed");
		return -1;
	}
	return 0;
}

/* Exhaust the miss printk budget before generating one matched read. */
static int child_log_priority_check(void *raw_ctx)
{
	struct freeze_args *fa = (struct freeze_args *)raw_ctx;
	struct timespec ts;
	int i;

	g_failed = 0;
	for (i = 0; i < 64; i++) {
		if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->normal->pid, 2),
				      &ts) != 0) {
			report_fail("log priority normal clock_gettime failed");
			return -1;
		}
	}
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->target->pid, 2),
			      &ts) != 0) {
		report_fail("log priority target clock_gettime failed");
		return -1;
	}
	return 0;
}

static int child_log_timer_check(void *raw_ctx)
{
	struct freeze_args *fa = (struct freeze_args *)raw_ctx;
	int timer_id = -1;

	g_failed = 0;
	if (raw_timer_create(MAKE_PROCESS_CPUCLOCK(fa->target->pid, 2),
			     NULL, &timer_id) != 0) {
		report_fail("log timer_create failed");
		return -1;
	}
	if (raw_timer_delete(timer_id) != 0) {
		report_fail("log timer_delete failed");
		return -1;
	}
	return 0;
}

static int child_log_nanosleep_check(void *raw_ctx)
{
	struct freeze_args *fa = (struct freeze_args *)raw_ctx;
	struct timespec req = { 0, 0 };

	g_failed = 0;
	/* An unmatched zero-length sleep returns immediately and exercises
	 * the nanosleep logging branch without redirecting to the sleeper. */
	if (raw_clock_nanosleep(MAKE_PROCESS_CPUCLOCK(fa->normal->pid, 2),
				0, &req, NULL) != 0) {
		report_fail("log clock_nanosleep failed");
		return -1;
	}
	return 0;
}

static bool probe_native_cross_proc_thread_ok(pid_t pid)
{
	struct timespec ts = { 0, 0 };

	return raw_clock_gettime(MAKE_THREAD_CPUCLOCK(pid, 2), &ts) == 0;
}

static int child_app_full(void *raw_ctx)
{
	struct test_args *args = (struct test_args *)raw_ctx;
	int ready[2];
	int stop[2];
	struct sibling_ctx sctx;
	pthread_t th;
	pid_t sibling_tid = 0;
	int which;
	int timer_id = -1;
	int rc;
	int err;
	int prev_failed = g_failed;

	g_failed = 0;

	if (pipe(ready) != 0 || pipe(stop) != 0) {
		report_fail("uid=10123 pipe failed");
		return -1;
	}

	sctx.ready_pipe_w = ready[1];
	sctx.stop_pipe_r = stop[0];
	if (pthread_create(&th, NULL, sibling_thread_fn, &sctx) != 0) {
		report_fail("uid=10123 pthread_create failed");
		return -1;
	}

	if (read(ready[0], &sibling_tid, sizeof(sibling_tid)) != sizeof(sibling_tid) ||
	    sibling_tid <= 0) {
		report_fail("uid=10123 sibling tid read failed");
		close(stop[1]);
		pthread_join(th, NULL);
		return -1;
	}
	close(ready[0]);
	close(ready[1]);

	check_allow_clock("self CLOCK_MONOTONIC", CLOCK_MONOTONIC);
	check_allow_clock("self CLOCK_PROCESS_CPUTIME_ID", CLOCK_PROCESS_CPUTIME_ID);
	check_allow_clock("self CLOCK_THREAD_CPUTIME_ID", CLOCK_THREAD_CPUTIME_ID);

	for (which = 0; which <= 2; which++) {
		char lbl[96];

		snprintf(lbl, sizeof(lbl), "self pid=0 which=%d", which);
		check_allow_clock(lbl, MAKE_PROCESS_CPUCLOCK(0, which));

		snprintf(lbl, sizeof(lbl), "self getpid which=%d", which);
		check_allow_clock(lbl, MAKE_PROCESS_CPUCLOCK(getpid(), which));

		snprintf(lbl, sizeof(lbl), "self tid=0 which=%d", which);
		check_allow_clock(lbl, MAKE_THREAD_CPUCLOCK(0, which));

		snprintf(lbl, sizeof(lbl), "self gettid which=%d", which);
		check_allow_clock(lbl, MAKE_THREAD_CPUCLOCK(raw_gettid(), which));

		snprintf(lbl, sizeof(lbl), "self sibling_tid which=%d", which);
		check_allow_clock(lbl, MAKE_THREAD_CPUCLOCK(sibling_tid, which));
	}
	if (g_failed == 0)
		report_pass("uid=10123 self + sibling thread clocks allowed");

	for (which = 0; which <= 2; which++) {
		char lbl[96];

		snprintf(lbl, sizeof(lbl), "uid=10123 pid=1 which=%d", which);
		check_block_clock(lbl, MAKE_PROCESS_CPUCLOCK(1, which),
				  args->expected_errno);

		snprintf(lbl, sizeof(lbl), "uid=10123 helper which=%d", which);
		check_block_clock(lbl, MAKE_PROCESS_CPUCLOCK(args->helper_pid, which),
				  args->expected_errno);
	}

	{
		int thr_expected = args->native_thread_ok ?
			args->expected_errno : EINVAL;
		struct timespec zero_ts = { 0, 0 };

		check_block_clock("uid=10123 helper thread clock",
				  MAKE_THREAD_CPUCLOCK(args->helper_pid, 2),
				  thr_expected);

		errno = 0;
		rc = raw_clock_nanosleep(
			MAKE_THREAD_CPUCLOCK(args->helper_pid, 2), 0,
			&zero_ts, NULL);
		err = errno;
		if (rc != -1 || err != thr_expected) {
			char buf[160];
			snprintf(buf, sizeof(buf),
				 "uid=10123 cross-proc thread clock_nanosleep rc=%d errno=%d (expected -1/%d)",
				 rc, err, thr_expected);
			report_fail(buf);
		}
		errno = 0;
		rc = raw_clock_nanosleep(
			MAKE_THREAD_CPUCLOCK(raw_gettid(), 2), 0,
			&zero_ts, NULL);
		err = errno;
		if (rc != -1 || err != EINVAL) {
			char buf[160];
			snprintf(buf, sizeof(buf),
				 "uid=10123 self thread clock_nanosleep rc=%d errno=%d (expected -1/%d)",
				 rc, err, EINVAL);
			report_fail(buf);
		}
	}

	errno = 0;
	rc = raw_timer_create(MAKE_PROCESS_CPUCLOCK(args->helper_pid, 2), NULL,
			      &timer_id);
	err = errno;
	if (rc != -1 || err != args->expected_errno) {
		char buf[160];
		snprintf(buf, sizeof(buf),
			 "uid=10123 timer_create rc=%d errno=%d (expected -1/%d)",
			 rc, err, args->expected_errno);
		report_fail(buf);
		if (rc == 0)
			raw_timer_delete(timer_id);
	}

	close(stop[1]);
	pthread_join(th, NULL);
	close(stop[0]);

	if (g_failed == 0)
		report_pass("uid=10123 cross-process clocks blocked without buffer clobber");

	rc = g_failed ? -1 : 0;
	g_failed = prev_failed || g_failed;
	return rc;
}

static int child_isolated_check(void *raw_ctx)
{
	struct test_args *args = (struct test_args *)raw_ctx;
	g_failed = 0;

	if (check_allow_clock("uid=99001 self", MAKE_PROCESS_CPUCLOCK(getpid(), 2)) == 0)
		check_block_clock("uid=99001 helper",
				  MAKE_PROCESS_CPUCLOCK(args->helper_pid, 2),
				  args->expected_errno);

	if (g_failed == 0)
		report_pass("uid=99001 isolated self allowed & cross-proc blocked");
	return g_failed ? -1 : 0;
}

static int child_expect_allow(void *raw_ctx)
{
	struct test_args *args = (struct test_args *)raw_ctx;
	g_failed = 0;
	check_allow_clock("cross-proc allowed",
			  MAKE_PROCESS_CPUCLOCK(args->helper_pid, 2));
	return g_failed ? -1 : 0;
}

static int child_expect_block_simple(void *raw_ctx)
{
	struct test_args *args = (struct test_args *)raw_ctx;
	int which;
	int timer_id = -1;
	int rc;
	int err;

	g_failed = 0;
	check_allow_clock("self allowed", MAKE_PROCESS_CPUCLOCK(getpid(), 2));

	for (which = 0; which <= 2; which++) {
		char lbl[96];

		snprintf(lbl, sizeof(lbl), "helper which=%d", which);
		check_block_clock(lbl, MAKE_PROCESS_CPUCLOCK(args->helper_pid, which),
				  args->expected_errno);
	}

	errno = 0;
	rc = raw_timer_create(MAKE_PROCESS_CPUCLOCK(args->helper_pid, 2), NULL,
			      &timer_id);
	err = errno;
	if (rc != -1 || err != args->expected_errno) {
		char buf[160];
		snprintf(buf, sizeof(buf),
			 "timer_create rc=%d errno=%d (expected -1/%d)",
			 rc, err, args->expected_errno);
		report_fail(buf);
		if (rc == 0)
			raw_timer_delete(timer_id);
	}

	return g_failed ? -1 : 0;
}

/*
 * Top1 reverse test (F1): an app-uid child renamed to a target comm must
 * NOT be frozen; its CPU clock has to keep advancing like the plain-named
 * control child.  Runs as uid 10123 so the children are app-uid too.
 */
static int child_f1_check(void *raw_ctx)
{
	struct helper_proc named = { -1, -1, -1 };
	struct helper_proc plain = { -1, -1, -1 };
	struct timespec a, b;
	int rc = -1;

	(void)raw_ctx;
	g_failed = 0;

	if (spawn_helper_named(&named, "magiskd") != 0 ||
	    spawn_helper_named(&plain, "plain-svc") != 0) {
		report_fail("f1 spawn helper failed");
		goto out;
	}

	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(named.pid, 2), &a) != 0 ||
	    trigger_helper_burn(&named) != 0 ||
	    raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(named.pid, 2), &b) != 0) {
		report_fail("f1 renamed child clock read failed");
		goto out;
	}
	if (ts_cmp(&b, &a) <= 0) {
		report_fail("f1 app-uid child named magiskd was frozen (clock did not advance)");
		goto out;
	}

	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(plain.pid, 2), &a) != 0 ||
	    trigger_helper_burn(&plain) != 0 ||
	    raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(plain.pid, 2), &b) != 0) {
		report_fail("f1 control child clock read failed");
		goto out;
	}
	if (ts_cmp(&b, &a) <= 0) {
		report_fail("f1 control child clock did not advance");
		goto out;
	}

	rc = 0;
out:
	stop_helper(&named);
	stop_helper(&plain);
	return (rc != 0 || g_failed) ? -1 : 0;
}

/*
 * Top2 reverse test (F2): timers on a frozen target's CPU clock must not
 * track the target's real CPU time, and TIMER_ABSTIME values must agree
 * with the frozen clock_gettime snapshot.  Runs as uid 10123 against a
 * root-owned matched helper.
 */
struct f2_args {
	struct helper_proc *target;
	struct helper_proc *mt_target;
	pid_t worker_tid;
	bool native_thread_ok;
};

static int spawn_mt_helper_named(struct helper_proc *h, const char *comm,
				 pid_t *worker_tid_out)
{
	int pfd[2];
	int done[2];
	pid_t worker_tid = -1;
	pid_t pid;

	if (pipe(pfd) != 0 || pipe(done) != 0)
		return -1;

	pid = fork();
	if (pid < 0) {
		close(pfd[0]);
		close(pfd[1]);
		close(done[0]);
		close(done[1]);
		return -1;
	}

	if (pid == 0) {
		struct sibling_ctx sctx;
		pthread_t th;
		int wready[2], wstop[2];
		pid_t tid = -1;
		char b = 0;

		close(pfd[1]);
		close(done[0]);
		if (comm && comm[0])
			prctl(PR_SET_NAME, comm, 0, 0, 0);
		if (pipe(wready) != 0 || pipe(wstop) != 0)
			_exit(1);
		sctx.ready_pipe_w = wready[1];
		sctx.stop_pipe_r = wstop[0];
		if (pthread_create(&th, NULL, sibling_thread_fn, &sctx) != 0)
			_exit(1);
		if (read(wready[0], &tid, sizeof(tid)) != sizeof(tid) || tid <= 0)
			_exit(1);
		close(wready[0]);
		close(wready[1]);
		if (write(done[1], &tid, sizeof(tid)) != sizeof(tid))
			_exit(1);
		while (read(pfd[0], &b, 1) > 0) {
			if (b == 'Q')
				break;
		}
		close(wstop[1]);
		pthread_join(th, NULL);
		close(wstop[0]);
		_exit(0);
	}

	close(pfd[0]);
	close(done[1]);
	if (read(done[0], &worker_tid, sizeof(worker_tid)) != sizeof(worker_tid) ||
	    worker_tid <= 0) {
		close(done[0]);
		close(pfd[1]);
		waitpid(pid, NULL, 0);
		return -1;
	}
	h->pid = pid;
	h->pipe_w = pfd[1];
	h->done_r = done[0];
	*worker_tid_out = worker_tid;
	return 0;
}

static int child_f2_check(void *raw_ctx)
{
	struct f2_args *fa = (struct f2_args *)raw_ctx;
	pid_t pid = fa->target->pid;
	clockid_t clk = MAKE_PROCESS_CPUCLOCK(pid, 2);
	clockid_t vclk = MAKE_PROCESS_CPUCLOCK(pid, 1);
	clockid_t tclk = MAKE_THREAD_CPUCLOCK(pid, 2);
	struct timespec s1, s2, s3, v1, t1, zero_ts = { 0, 0 };
	struct timespec req, req_copy, rem, bad_ts, short_req;
	struct itimerspec it, disarm;
	struct sigaction sa, old_sa;
	struct sigevent sev;
	void *ro_page = MAP_FAILED;
	uint64_t rem1_ns, rem2_ns, implied_ns, frozen_ns, abstime_ns;
	int timer_id = -1, vtimer_id = -1, sig_timer_id = -1, mt_timer = -1;
	int err, r;
	pid_t killer;
	int rc = -1;

	g_failed = 0;

	/* Establish the frozen snapshots first (normal detector flow). */
	if (raw_clock_gettime(clk, &s1) != 0 ||
	    raw_clock_gettime(vclk, &v1) != 0) {
		report_fail("f2 initial clock_gettime failed");
		return -1;
	}
	(void)v1;

	if (fa->native_thread_ok) {
		struct timespec tv1 = { 0, 0 };

		if (raw_clock_gettime(tclk, &t1) != 0) {
			report_fail("f2 initial thread clock_gettime failed");
			return -1;
		}
		/* Regression guard against cg_sleeper leakage: a burned
		 * userspace thread must report non-zero VIRT (unlike a
		 * kthread whose VIRT is always 0). */
		if (raw_clock_gettime(MAKE_THREAD_CPUCLOCK(pid, 1), &tv1) != 0 ||
		    (tv1.tv_sec == 0 && tv1.tv_nsec == 0)) {
			report_fail("f2 target thread VIRT clock is zero (sleeper leak?)");
			return -1;
		}
		/* Cross-process MAKE_THREAD_CPUCLOCK nanosleep is valid
		 * natively on unpatched kernels (only self-thread returns
		 * -EINVAL), so verify zero and abstime<=snapshot return 0
		 * immediately. */
		if (raw_clock_nanosleep(tclk, 0, &zero_ts, NULL) != 0 ||
		    raw_clock_nanosleep(tclk, TIMER_ABSTIME, &t1, NULL) != 0) {
			report_fail("f2 cross-proc thread clock_nanosleep immediate sleep failed");
			return -1;
		}
	} else {
		/* Patched GKI kernels reject cross-process MAKE_THREAD_CPUCLOCK
		 * with -EINVAL across all four syscalls. */
		check_block_clock("f2 patched target thread", tclk, EINVAL);
		errno = 0;
		r = raw_timer_create(tclk, NULL, &mt_timer);
		if (r != -1 || errno != EINVAL) {
			if (r == 0)
				raw_timer_delete(mt_timer);
			report_fail("f2 patched target thread timer_create did not return EINVAL");
			return -1;
		}
		errno = 0;
		r = raw_clock_nanosleep(tclk, 0, &zero_ts, NULL);
		if (r != -1 || errno != EINVAL) {
			report_fail("f2 patched target thread clock_nanosleep did not return EINVAL");
			return -1;
		}
		if (g_failed)
			return -1;
	}

	/* P1 #1b: non-leader TID encoded as PROCESS_CPUCLOCK must return
	 * EINVAL consistently across gettime/timer_create/nanosleep.
	 * THREAD_CPUCLOCK on that TID matches native kernel behavior. */
	if (fa->worker_tid > 0) {
		clockid_t bad_proc = MAKE_PROCESS_CPUCLOCK(fa->worker_tid, 2);
		clockid_t good_thr = MAKE_THREAD_CPUCLOCK(fa->worker_tid, 2);
		struct timespec ta, tb;

		errno = 0;
		r = raw_clock_gettime(bad_proc, &ta);
		if (r != -1 || errno != EINVAL) {
			report_fail("f2 non-leader proc clock_gettime did not return EINVAL");
			return -1;
		}
		errno = 0;
		r = raw_timer_create(bad_proc, NULL, &mt_timer);
		if (r != -1 || errno != EINVAL) {
			if (r == 0)
				raw_timer_delete(mt_timer);
			report_fail("f2 non-leader proc timer_create did not return EINVAL");
			return -1;
		}
		errno = 0;
		r = raw_clock_nanosleep(bad_proc, 0, &zero_ts, NULL);
		if (r != -1 || errno != EINVAL) {
			report_fail("f2 non-leader proc clock_nanosleep did not return EINVAL");
			return -1;
		}
		if (fa->native_thread_ok) {
			if (raw_clock_gettime(good_thr, &ta) != 0 ||
			    raw_clock_gettime(good_thr, &tb) != 0 ||
			    ts_cmp(&ta, &tb) != 0) {
				report_fail("f2 worker thread clock did not freeze consistently");
				return -1;
			}
			/* Regression guard against cg_sleeper leakage: target
			 * leader thread and worker thread must not share the
			 * same kthread timestamp. */
			if (ts_cmp(&t1, &ta) == 0) {
				report_fail("f2 distinct threads returned identical timestamp (sleeper leak?)");
				return -1;
			}
			if (raw_timer_create(good_thr, NULL, &mt_timer) != 0) {
				report_fail("f2 worker thread timer_create failed");
				return -1;
			}
			raw_timer_delete(mt_timer);
			mt_timer = -1;
		} else {
			check_block_clock("f2 patched worker thread", good_thr, EINVAL);
			errno = 0;
			r = raw_timer_create(good_thr, NULL, &mt_timer);
			if (r != -1 || errno != EINVAL) {
				if (r == 0)
					raw_timer_delete(mt_timer);
				report_fail("f2 patched worker thread timer_create did not return EINVAL");
				return -1;
			}
			errno = 0;
			r = raw_clock_nanosleep(good_thr, 0, &zero_ts, NULL);
			if (r != -1 || errno != EINVAL) {
				report_fail("f2 patched worker thread clock_nanosleep did not return EINVAL");
				return -1;
			}
			if (g_failed)
				return -1;
		}
	}

	/* Part 1: a relative timer must not track the target's real burn. */
	if (raw_timer_create(clk, NULL, &timer_id) != 0) {
		report_fail("f2 timer_create failed");
		return -1;
	}
	memset(&it, 0, sizeof(it));
	it.it_value.tv_sec = 10;
	if (raw_timer_settime(timer_id, 0, &it, NULL) != 0 ||
	    raw_timer_gettime(timer_id, &it) != 0) {
		report_fail("f2 relative timer_settime/gettime failed");
		goto out;
	}
	rem1_ns = ts_to_ns(&it.it_value);
	if (trigger_helper_burn(fa->target) != 0 ||
	    raw_timer_gettime(timer_id, &it) != 0) {
		report_fail("f2 relative timer re-read failed");
		goto out;
	}
	rem2_ns = ts_to_ns(&it.it_value);
	if (rem1_ns > rem2_ns && rem1_ns - rem2_ns > 5000000ULL) {
		report_fail("f2 relative timer tracked the target's real CPU time");
		goto out;
	}

	/* Part 2: TIMER_ABSTIME must agree with the frozen snapshot. */
	if (raw_clock_gettime(clk, &s2) != 0) {
		report_fail("f2 second clock_gettime failed");
		goto out;
	}
	if (ts_cmp(&s2, &s1) != 0) {
		report_fail("f2 frozen clock moved between reads");
		goto out;
	}

	memset(&it, 0, sizeof(it));
	it.it_value = s2;
	it.it_value.tv_sec += 5;	/* T = S + 5s */
	abstime_ns = ts_to_ns(&it.it_value);
	if (raw_timer_settime(timer_id, TIMER_ABSTIME, &it, NULL) != 0 ||
	    raw_timer_gettime(timer_id, &it) != 0) {
		report_fail("f2 abstime timer_settime/gettime failed");
		goto out;
	}
	frozen_ns = ts_to_ns(&s2);
	implied_ns = abstime_ns - ts_to_ns(&it.it_value);
	if (implied_ns > frozen_ns + 1000000ULL ||
	    frozen_ns > implied_ns + 1000000ULL) {
		char buf[160];

		snprintf(buf, sizeof(buf),
			 "f2 abstime implied now %llu ns != frozen %llu ns",
			 (unsigned long long)implied_ns,
			 (unsigned long long)frozen_ns);
		report_fail(buf);
		goto out;
	}

	if (trigger_helper_burn(fa->target) != 0 ||
	    raw_timer_gettime(timer_id, &it) != 0 ||
	    raw_clock_gettime(clk, &s3) != 0) {
		report_fail("f2 post-burn reads failed");
		goto out;
	}
	if (ts_cmp(&s3, &s2) != 0) {
		report_fail("f2 frozen clock moved after target burn");
		goto out;
	}
	implied_ns = abstime_ns - ts_to_ns(&it.it_value);
	if (implied_ns > frozen_ns + 1000000ULL ||
	    frozen_ns > implied_ns + 1000000ULL) {
		report_fail("f2 abstime implied now moved after target burn");
		goto out;
	}

	/* P1 #3a: TIMER_ABSTIME with it_value={0,0} must disarm on both SCHED
	 * and VIRT (even when S <= K). */
	memset(&disarm, 0, sizeof(disarm));
	if (raw_timer_settime(timer_id, TIMER_ABSTIME, &disarm, NULL) != 0 ||
	    raw_timer_gettime(timer_id, &it) != 0 ||
	    it.it_value.tv_sec != 0 || it.it_value.tv_nsec != 0) {
		report_fail("f2 TIMER_ABSTIME {0,0} did not disarm SCHED timer");
		goto out;
	}
	if (raw_timer_create(vclk, NULL, &vtimer_id) != 0) {
		report_fail("f2 virt timer_create failed");
		goto out;
	}
	memset(&it, 0, sizeof(it));
	it.it_value.tv_sec = 10;
	if (raw_timer_settime(vtimer_id, 0, &it, NULL) != 0 ||
	    raw_timer_settime(vtimer_id, TIMER_ABSTIME, &disarm, NULL) != 0 ||
	    raw_timer_gettime(vtimer_id, &it) != 0 ||
	    it.it_value.tv_sec != 0 || it.it_value.tv_nsec != 0) {
		report_fail("f2 TIMER_ABSTIME {0,0} did not disarm VIRT timer");
		goto out;
	}

	/* P1 #2: read-only rqtp page + invalid timespec + EINTR invariance. */
	ro_page = mmap(NULL, 4096, PROT_READ | PROT_WRITE,
		       MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (ro_page == MAP_FAILED) {
		report_fail("f2 mmap ro_page failed");
		goto out;
	}
	*(struct timespec *)ro_page = s2;
	if (mprotect(ro_page, 4096, PROT_READ) != 0) {
		report_fail("f2 mprotect ro_page failed");
		goto out;
	}
	if (raw_clock_nanosleep(clk, TIMER_ABSTIME,
				(const struct timespec *)ro_page, NULL) != 0) {
		report_fail("f2 read-only TIMER_ABSTIME clock_nanosleep failed");
		goto out;
	}

	bad_ts.tv_sec = s2.tv_sec;
	bad_ts.tv_nsec = 1000000005L;
	errno = 0;
	r = raw_clock_nanosleep(clk, TIMER_ABSTIME, &bad_ts, NULL);
	if (r != -1 || errno != EINVAL) {
		report_fail("f2 invalid timespec clock_nanosleep did not return EINVAL");
		goto out;
	}

	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = sigusr1_handler;
	sigemptyset(&sa.sa_mask);
	if (sigaction(SIGUSR1, &sa, &old_sa) != 0) {
		report_fail("f2 sigaction failed");
		goto out;
	}

	req = s2;
	req.tv_sec += 5;
	req_copy = req;
	rem.tv_sec = TS_SENTINEL_SEC;
	rem.tv_nsec = TS_SENTINEL_NSEC;
	g_sigusr1_count = 0;
	killer = fork();
	if (killer < 0) {
		sigaction(SIGUSR1, &old_sa, NULL);
		report_fail("f2 killer fork failed");
		goto out;
	}
	if (killer == 0) {
		pid_t parent = getppid();

		usleep(30000);
		kill(parent, SIGUSR1);
		_exit(0);
	}
	errno = 0;
	r = raw_clock_nanosleep(clk, TIMER_ABSTIME, &req, &rem);
	err = errno;
	waitpid(killer, NULL, 0);
	if (r != -1 || err != EINTR) {
		char buf[160];
		snprintf(buf, sizeof(buf),
			 "f2 EINTR clock_nanosleep rc=%d errno=%d", r, err);
		sigaction(SIGUSR1, &old_sa, NULL);
		report_fail(buf);
		goto out;
	}
	if (memcmp(&req, &req_copy, sizeof(req)) != 0 ||
	    rem.tv_sec != TS_SENTINEL_SEC || rem.tv_nsec != TS_SENTINEL_NSEC) {
		sigaction(SIGUSR1, &old_sa, NULL);
		report_fail("f2 TIMER_ABSTIME clock_nanosleep mutated req or rem");
		goto out;
	}

	if (fa->native_thread_ok) {
		/* Verify a 5 ms relative sleep on cross-process MAKE_THREAD_CPUCLOCK
		 * stays redirected onto cg_sleeper and does NOT wake after a 40 ms
		 * real CPU burn by the target thread. */
		short_req.tv_sec = 0;
		short_req.tv_nsec = 5000000L;
		g_sigusr1_count = 0;
		killer = fork();
		if (killer < 0) {
			sigaction(SIGUSR1, &old_sa, NULL);
			report_fail("f2 thread nanosleep killer fork failed");
			goto out;
		}
		if (killer == 0) {
			pid_t parent = getppid();

			usleep(10000);
			(void)trigger_helper_burn(fa->target);
			kill(parent, SIGUSR1);
			_exit(0);
		}
		errno = 0;
		r = raw_clock_nanosleep(tclk, 0, &short_req, NULL);
		err = errno;
		waitpid(killer, NULL, 0);
		if (r != -1 || err != EINTR) {
			char buf[160];
			snprintf(buf, sizeof(buf),
				 "f2 thread relative clock_nanosleep woke early rc=%d errno=%d",
				 r, err);
			sigaction(SIGUSR1, &old_sa, NULL);
			report_fail(buf);
			goto out;
		}
	}

	/* P1 #3b: non-zero past TIMER_ABSTIME on SCHED must fire immediately
	 * rather than silently disarming. */
	memset(&sev, 0, sizeof(sev));
	sev.sigev_notify = SIGEV_SIGNAL;
	sev.sigev_signo = SIGUSR1;
	g_sigusr1_count = 0;
	if (raw_timer_create(clk, &sev, &sig_timer_id) != 0) {
		sigaction(SIGUSR1, &old_sa, NULL);
		report_fail("f2 sig timer_create failed");
		goto out;
	}
	memset(&it, 0, sizeof(it));
	it.it_value.tv_sec = 0;
	it.it_value.tv_nsec = 1;
	if (raw_timer_settime(sig_timer_id, TIMER_ABSTIME, &it, NULL) != 0) {
		sigaction(SIGUSR1, &old_sa, NULL);
		report_fail("f2 past TIMER_ABSTIME timer_settime failed");
		goto out;
	}
	if (!g_sigusr1_count)
		usleep(1000);
	if (raw_timer_gettime(sig_timer_id, &it) != 0 ||
	    it.it_value.tv_sec != 0 || it.it_value.tv_nsec != 0 ||
	    g_sigusr1_count == 0) {
		sigaction(SIGUSR1, &old_sa, NULL);
		report_fail("f2 past TIMER_ABSTIME did not fire immediately");
		goto out;
	}
	sigaction(SIGUSR1, &old_sa, NULL);

	rc = 0;
out:
	if (ro_page != MAP_FAILED)
		munmap(ro_page, 4096);
	if (sig_timer_id >= 0)
		raw_timer_delete(sig_timer_id);
	if (vtimer_id >= 0)
		raw_timer_delete(vtimer_id);
	if (timer_id >= 0)
		raw_timer_delete(timer_id);
	return (rc != 0 || g_failed) ? -1 : 0;
}

/*
 * Top3 reverse test (F4): flooding the snapshot cache with 130 live
 * same-name targets must not evict the original target's slot; its clock
 * must stay frozen across a burn.  All helpers are root-owned (app-uid
 * processes are excluded from targeting by Top1).
 */
#define F4_CHURN 130

struct f4_args {
	struct helper_proc *original;
	pid_t churn[F4_CHURN];
};

static int child_f4_read_original(void *raw_ctx)
{
	struct f4_args *fa = (struct f4_args *)raw_ctx;
	struct timespec ts;

	g_failed = 0;
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->original->pid, 2),
			      &ts) != 0) {
		report_fail("f4 initial original read failed");
		return -1;
	}
	return 0;
}

static int child_f4_read_churn(void *raw_ctx)
{
	struct f4_args *fa = (struct f4_args *)raw_ctx;
	struct timespec ts;
	int i;

	g_failed = 0;
	for (i = 0; i < F4_CHURN; i++) {
		if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->churn[i], 2),
				      &ts) != 0) {
			char buf[128];

			snprintf(buf, sizeof(buf),
				 "f4 churn read %d failed errno=%d", i, errno);
			report_fail(buf);
			return -1;
		}
	}
	return 0;
}

static int child_f4_check(void *raw_ctx)
{
	struct f4_args *fa = (struct f4_args *)raw_ctx;
	struct timespec a, b;

	g_failed = 0;
	if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->original->pid, 2), &a) != 0 ||
	    trigger_helper_burn(fa->original) != 0 ||
	    raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(fa->original->pid, 2), &b) != 0) {
		report_fail("f4 original re-read failed");
		return -1;
	}
	if (ts_cmp(&a, &b) != 0) {
		report_fail("f4 original target slot was evicted by churn (clock jumped)");
		return -1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	const char *mode = "full";
	struct helper_proc helper = { -1, -1, -1 };
	struct test_args args;
	int i;

	setvbuf(stdout, NULL, _IONBF, 0);
	(void)g_bionic_tls_align;

	for (i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--helper-burn") == 0 && i + 1 < argc) {
			char b = 0;

			if (argv[i + 1][0])
				prctl(PR_SET_NAME, argv[i + 1], 0, 0, 0);
			if (write(STDOUT_FILENO, "R", 1) != 1)
				return 1;
			while (read(STDIN_FILENO, &b, 1) > 0) {
				if (b == 'Q')
					break;
				if (b == 'B') {
					burn_self_cpu_ms(40);
					if (write(STDOUT_FILENO, "D", 1) != 1)
						return 1;
				}
			}
			return 0;
		}
		if (strncmp(argv[i], "--mode=", 7) == 0)
			mode = argv[i] + 7;
	}

	if (strcmp(mode, "freeze") == 0) {
		struct helper_proc target = { -1, -1, -1 };
		struct helper_proc exe_target = { -1, -1, -1 };
		struct helper_proc normal = { -1, -1, -1 };
		struct freeze_args fa;
		struct timespec root_before, root_after;
		struct timespec exe_root_before, exe_root_after;
		char exe_link_path[512];

		exe_link_path[0] = '\0';
		if (spawn_helper_named(&target, "zn-daemon") != 0 ||
		    spawn_helper_exe(&exe_target, argv[0], "zygiskd64",
				     "panion64 ommega", exe_link_path,
				     sizeof(exe_link_path)) != 0 ||
		    spawn_helper_named(&normal, "normal-svc") != 0) {
			report_fail("freeze spawn helper failed");
			stop_helper(&target);
			stop_helper(&exe_target);
			stop_helper(&normal);
			if (exe_link_path[0])
				unlink(exe_link_path);
			return 1;
		}
		fa.target = &target;
		fa.exe_target = &exe_target;
		fa.normal = &normal;
		if (run_as_uid(10123, child_freeze_check, &fa) == 0)
			report_pass("freeze comm+exe target dt=0 and normal proc dt>0");

		if (raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(target.pid, 2), &root_before) == 0 &&
		    trigger_helper_burn(&target) == 0 &&
		    raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(target.pid, 2), &root_after) == 0 &&
		    ts_cmp(&root_after, &root_before) > 0 &&
		    raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(exe_target.pid, 2), &exe_root_before) == 0 &&
		    trigger_helper_burn(&exe_target) == 0 &&
		    raw_clock_gettime(MAKE_PROCESS_CPUCLOCK(exe_target.pid, 2), &exe_root_after) == 0 &&
		    ts_cmp(&exe_root_after, &exe_root_before) > 0) {
			report_pass("uid=0 sees advancing target cpu clock in freeze mode");
		} else {
			report_fail("uid=0 failed to observe advancing target cpu clock");
		}
		stop_helper(&target);
		stop_helper(&exe_target);
		stop_helper(&normal);
		if (exe_link_path[0])
			unlink(exe_link_path);
		return g_failed ? 1 : 0;
	}

	if (strcmp(mode, "log") == 0 || strcmp(mode, "log-timer") == 0 ||
	    strcmp(mode, "log-nanosleep") == 0 ||
	    strcmp(mode, "log-priority") == 0) {
		struct helper_proc target = { -1, -1, -1 };
		struct helper_proc normal = { -1, -1, -1 };
		struct freeze_args fa;
		const char *target_name;
		const char *normal_name;
		int priority = strcmp(mode, "log-priority") == 0;
		int rc;

		target_name = priority ? "zn-priority" : "zn-daemon";
		normal_name = priority ? "normal-priority" : "normal-svc";
		if (spawn_helper_named(&target, target_name) != 0 ||
		    spawn_helper_named(&normal, normal_name) != 0) {
			report_fail("log spawn helper failed");
			stop_helper(&target);
			stop_helper(&normal);
			return 1;
		}
		fa.target = &target;
		fa.exe_target = NULL;
		fa.normal = &normal;
		if (priority)
			rc = run_as_uid(10123, child_log_priority_check, &fa);
		else if (strcmp(mode, "log-timer") == 0)
			rc = run_as_uid(10123, child_log_timer_check, &fa);
		else if (strcmp(mode, "log-nanosleep") == 0)
			rc = run_as_uid(10123, child_log_nanosleep_check, &fa);
		else
			rc = run_as_uid(10123, child_log_check, &fa);
		if (rc == 0)
			report_pass("log workload reads completed (assert records in init)");
		stop_helper(&target);
		stop_helper(&normal);
		return g_failed ? 1 : 0;
	}

	if (strcmp(mode, "freeze-pid") == 0) {
		struct helper_proc normal = { -1, -1, -1 };
		struct freeze_args fa;
		char pid_buf[32];

		if (spawn_helper_named(&normal, "normal-svc") != 0) {
			report_fail("freeze-pid spawn_helper_named failed");
			return 1;
		}
		snprintf(pid_buf, sizeof(pid_buf), "%d\n", (int)normal.pid);
		if (write_sysfs_str("/sys/module/clockguard/parameters/target_pids", pid_buf) != 0) {
			report_fail("freeze-pid write target_pids failed");
			stop_helper(&normal);
			return 1;
		}
		fa.target = &normal;
		fa.exe_target = NULL;
		fa.normal = &normal;
		if (run_as_uid(10123, child_freeze_pid_check, &fa) == 0)
			report_pass("freeze-pid explicit target_pids dt=0");
		write_sysfs_str("/sys/module/clockguard/parameters/target_pids", "\n");
		stop_helper(&normal);
		return g_failed ? 1 : 0;
	}

	if (strcmp(mode, "freeze-f1") == 0) {
		if (run_as_uid(10123, child_f1_check, NULL) == 0)
			report_pass("freeze-f1 app-uid renamed child not frozen");
		return g_failed ? 1 : 0;
	}

	if (strcmp(mode, "freeze-f2") == 0) {
		struct helper_proc target = { -1, -1, -1 };
		struct helper_proc mt_target = { -1, -1, -1 };
		struct f2_args fa;
		pid_t worker_tid = -1;

		if (spawn_helper_named(&target, "zn-daemon") != 0 ||
		    trigger_helper_burn(&target) != 0 ||
		    spawn_mt_helper_named(&mt_target, "zn-mt", &worker_tid) != 0) {
			report_fail("freeze-f2 spawn/prep helper failed");
			stop_helper(&target);
			stop_helper(&mt_target);
			return 1;
		}
		fa.target = &target;
		fa.mt_target = &mt_target;
		fa.worker_tid = worker_tid;
		fa.native_thread_ok = probe_native_cross_proc_thread_ok(target.pid);
		printf("[clockguard-smoke] native_cross_proc_thread_ok=%d\n",
		       fa.native_thread_ok ? 1 : 0);
		if (run_as_uid(10123, child_f2_check, &fa) == 0)
			report_pass("freeze-f2 timer/nanosleep virtualized consistently");
		stop_helper(&mt_target);
		stop_helper(&target);
		return g_failed ? 1 : 0;
	}

	if (strcmp(mode, "freeze-f4") == 0) {
		struct helper_proc original = { -1, -1, -1 };
		struct helper_proc churn[F4_CHURN];
		struct f4_args fa;
		int i, spawned = 0;

		for (i = 0; i < F4_CHURN; i++)
			churn[i] = (struct helper_proc){ -1, -1, -1 };

		if (spawn_helper_named(&original, "zn-daemon") != 0) {
			report_fail("freeze-f4 spawn original failed");
			return 1;
		}
		fa.original = &original;
		/* Read the original first so its slot is the LRU oldest. */
		if (run_as_uid(10123, child_f4_read_original, &fa) != 0) {
			stop_helper(&original);
			return 1;
		}
		for (i = 0; i < F4_CHURN; i++) {
			if (spawn_helper_named(&churn[i], "zn-churn") != 0)
				break;
			fa.churn[i] = churn[i].pid;
			spawned++;
		}
		if (spawned < F4_CHURN) {
			report_fail("freeze-f4 spawn churn failed");
		} else if (run_as_uid(10123, child_f4_read_churn, &fa) == 0 &&
			   run_as_uid(10123, child_f4_check, &fa) == 0) {
			report_pass("freeze-f4 live slot survives 130-target churn");
		}
		for (i = 0; i < spawned; i++)
			stop_helper(&churn[i]);
		stop_helper(&original);
		return g_failed ? 1 : 0;
	}

	if (spawn_helper(&helper) != 0) {
		report_fail("spawn_helper failed");
		return 1;
	}

	args.helper_pid = helper.pid;
	args.native_thread_ok = probe_native_cross_proc_thread_ok(helper.pid);

	if (strcmp(mode, "full") == 0) {
		int which;
		int timer_id = -1;

		args.expected_errno = EPERM;

		for (which = 0; which <= 2; which++) {
			char lbl[64];
			snprintf(lbl, sizeof(lbl), "root helper which=%d", which);
			check_allow_clock(lbl, MAKE_PROCESS_CPUCLOCK(helper.pid, which));
		}
		if (raw_timer_create(MAKE_PROCESS_CPUCLOCK(helper.pid, 2), NULL, &timer_id) == 0) {
			raw_timer_delete(timer_id);
		} else {
			report_fail("root timer_create failed");
		}
		if (g_failed == 0)
			report_pass("uid=0 cross-process allowed");

		if (run_as_uid(2000, child_expect_allow, &args) == 0)
			report_pass("uid=2000 shell exempt allowed");

		run_as_uid(10123, child_app_full, &args);
		if (run_as_uid(20123, child_expect_block_simple, &args) == 0)
			report_pass("uid=20123 SDK sandbox self allowed & cross-proc blocked");
		run_as_uid(99001, child_isolated_check, &args);
	} else if (strcmp(mode, "expect-einval") == 0) {
		args.expected_errno = EINVAL;
		if (run_as_uid(10123, child_expect_block_simple, &args) == 0)
			report_pass("deny_mode=einval enforced");
	} else if (strcmp(mode, "scope-deny") == 0) {
		args.expected_errno = EPERM;
		if (run_as_uid(10123, child_expect_block_simple, &args) == 0)
			report_pass("scope_mode=deny blocked uid=10123");
		if (run_as_uid(10124, child_expect_allow, &args) == 0)
			report_pass("scope_mode=deny allowed uid=10124");
	} else if (strcmp(mode, "toggle-off") == 0) {
		args.expected_errno = 0;
		if (run_as_uid(10123, child_expect_allow, &args) == 0)
			report_pass("block_cross_proc=0 allowed cross-process");
	} else if (strcmp(mode, "toggle-on") == 0) {
		args.expected_errno = EPERM;
		if (run_as_uid(10123, child_expect_block_simple, &args) == 0)
			report_pass("block_cross_proc=1 re-enabled blocking");
	} else {
		report_fail("unknown --mode");
	}

	stop_helper(&helper);
	return g_failed ? 1 : 0;
}
