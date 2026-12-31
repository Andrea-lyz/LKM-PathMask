#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef __NR_statfs
#define __NR_statfs 43
#endif
#ifndef __NR_faccessat
#define __NR_faccessat 48
#endif
#ifndef __NR_openat
#define __NR_openat 56
#endif
#ifndef __NR_readlinkat
#define __NR_readlinkat 78
#endif
#ifndef __NR_newfstatat
#define __NR_newfstatat 79
#endif
#ifndef __NR_statx
#define __NR_statx 291
#endif
#ifndef __NR_faccessat2
#define __NR_faccessat2 439
#endif
#ifndef STATX_BASIC_STATS
#define STATX_BASIC_STATS 0x000007ffU
#endif

/* ARM64 Bionic static startup requires PT_TLS alignment >= 64. */
__attribute__((aligned(64))) static _Thread_local uint64_t g_bionic_tls_align = 1;

static int g_failed;

struct pm_statx_buf {
	uint8_t raw[256];
};

static void report_pass(const char *msg)
{
	printf("TEST PASS: pathmask-smoke %s\n", msg);
}

static void report_fail(const char *msg, const char *detail)
{
	printf("TEST FAIL: pathmask-smoke %s (%s)\n", msg, detail);
	g_failed = 1;
}

static int mem_is_filled(const void *buf, size_t len, uint8_t byte)
{
	const uint8_t *p = (const uint8_t *)buf;
	size_t i;

	for (i = 0; i < len; i++) {
		if (p[i] != byte)
			return 0;
	}
	return 1;
}

static void check_stat_enoent_sentinel(const char *label, int dfd,
				       const char *path, int flags)
{
	struct stat st;
	long rc;
	int err;
	char detail[128];

	memset(&st, 0xAA, sizeof(st));
	errno = 0;
	rc = syscall(__NR_newfstatat, dfd, path, &st, flags);
	err = errno;
	if (rc != -1 || err != ENOENT) {
		snprintf(detail, sizeof(detail), "rc=%ld errno=%d", rc, err);
		report_fail(label, detail);
		return;
	}
	if (!mem_is_filled(&st, sizeof(st), 0xAA)) {
		report_fail(label, "stat buffer clobbered");
		return;
	}
	report_pass(label);
}

static void check_statx_enoent_sentinel(const char *label, int dfd,
					const char *path, int flags)
{
	struct pm_statx_buf sx;
	long rc;
	int err;
	char detail[128];

	memset(&sx, 0x55, sizeof(sx));
	errno = 0;
	rc = syscall(__NR_statx, dfd, path, flags, STATX_BASIC_STATS, &sx);
	err = errno;
	if (rc != -1 || err != ENOENT) {
		snprintf(detail, sizeof(detail), "rc=%ld errno=%d", rc, err);
		report_fail(label, detail);
		return;
	}
	if (!mem_is_filled(&sx, sizeof(sx), 0x55)) {
		report_fail(label, "statx buffer clobbered");
		return;
	}
	report_pass(label);
}

static void check_readlink_enoent_sentinel(const char *label, const char *path)
{
	char buf[64];
	long rc;
	int err;
	char detail[128];

	memset(buf, 0xCC, sizeof(buf));
	errno = 0;
	rc = syscall(__NR_readlinkat, AT_FDCWD, path, buf, sizeof(buf));
	err = errno;
	if (rc != -1 || err != ENOENT) {
		snprintf(detail, sizeof(detail), "rc=%ld errno=%d", rc, err);
		report_fail(label, detail);
		return;
	}
	if (!mem_is_filled(buf, sizeof(buf), 0xCC)) {
		report_fail(label, "readlinkat buffer clobbered");
		return;
	}
	report_pass(label);
}

static void check_enoent_syscall(const char *label, long rc, int err)
{
	char detail[128];

	if (rc == -1 && err == ENOENT) {
		report_pass(label);
		return;
	}
	if (rc >= 0)
		close((int)rc);
	snprintf(detail, sizeof(detail), "rc=%ld errno=%d", rc, err);
	report_fail(label, detail);
}

int main(int argc, char **argv)
{
	struct stat st;
	struct pm_statx_buf sx;
	struct statfs sfs;
	char detail[128];
	int dirfd;
	int fd;
	long rc;
	int err;

	(void)g_bionic_tls_align;

	if (argc == 3 && !strcmp(argv[1], "--expect-enoent")) {
		rc = lstat(argv[2], &st);
		err = rc == -1 ? errno : 0;
		if (rc == -1 && err == ENOENT)
			return 0;
		fprintf(stderr, "lstat(%s): rc=%ld errno=%d, expected ENOENT\n",
			argv[2], rc, err);
		return 1;
	}
	if (argc != 1)
		return 2;

	/* 1-3: Sentinel buffer integrity on newfstatat, statx, readlinkat */
	check_stat_enoent_sentinel("newfstatat sentinel", AT_FDCWD,
				   "/test/hidden", 0);
	check_statx_enoent_sentinel("statx sentinel", AT_FDCWD,
				    "/test/hidden", 0);
	check_readlink_enoent_sentinel("readlinkat sentinel",
				       "/test/hidden_sym");

	/* 4: Raw faccessat + faccessat2 both ENOENT (no contradiction) */
	errno = 0;
	rc = syscall(__NR_faccessat, AT_FDCWD, "/test/hidden", F_OK, 0);
	check_enoent_syscall("raw faccessat", rc, errno);

	errno = 0;
	rc = syscall(__NR_faccessat2, AT_FDCWD, "/test/hidden", F_OK, 0);
	check_enoent_syscall("raw faccessat2", rc, errno);

	/* 5: Relative paths via dirfd */
	dirfd = open("/test", O_RDONLY | O_DIRECTORY);
	if (dirfd < 0) {
		snprintf(detail, sizeof(detail), "open(/test) errno=%d", errno);
		report_fail("open dirfd /test", detail);
		return 1;
	}
	check_stat_enoent_sentinel("dirfd relative fstatat", dirfd,
				   "hidden", 0);

	errno = 0;
	rc = syscall(__NR_openat, dirfd, "hidden", O_RDONLY, 0);
	check_enoent_syscall("dirfd relative openat O_RDONLY", rc, errno);

	errno = 0;
	rc = syscall(__NR_openat, dirfd, "hidden", O_WRONLY, 0);
	check_enoent_syscall("dirfd relative openat O_WRONLY", rc, errno);

	/* 6: chdir + AT_FDCWD relative lookup */
	if (chdir("/test") != 0) {
		snprintf(detail, sizeof(detail), "chdir(/test) errno=%d", errno);
		report_fail("chdir /test", detail);
	} else {
		check_stat_enoent_sentinel("cwd relative fstatat", AT_FDCWD,
					   "hidden", 0);
		if (chdir("/") != 0)
			report_fail("restore chdir /", "failed");
	}

	/* 7: Non-canonical path */
	check_stat_enoent_sentinel("non-canonical path", AT_FDCWD,
				   "//test/./visible/../hidden", 0);

	/* 8: Symlink pointing to hidden target vs AT_SYMLINK_NOFOLLOW */
	check_stat_enoent_sentinel("symlink follow to hidden", AT_FDCWD,
				   "/tmp/sym_to_hidden", 0);
	memset(&st, 0, sizeof(st));
	errno = 0;
	rc = syscall(__NR_newfstatat, AT_FDCWD, "/tmp/sym_to_hidden", &st,
		     AT_SYMLINK_NOFOLLOW);
	err = errno;
	if (rc == 0 && S_ISLNK(st.st_mode)) {
		report_pass("symlink nofollow visible");
	} else {
		snprintf(detail, sizeof(detail), "rc=%ld errno=%d mode=%o",
			 rc, err, (unsigned int)st.st_mode);
		report_fail("symlink nofollow visible", detail);
	}

	/* 9: Descendant under hidden directory */
	check_stat_enoent_sentinel("descendant fstatat", AT_FDCWD,
				   "/test/hidden/sub/leaf", 0);
	errno = 0;
	rc = syscall(__NR_openat, AT_FDCWD, "/test/hidden/sub/leaf",
		     O_RDONLY, 0);
	check_enoent_syscall("descendant openat O_RDONLY", rc, errno);

	/* 10: Previously uncovered path syscalls (chdir, statfs) */
	errno = 0;
	rc = chdir("/test/hidden");
	check_enoent_syscall("chdir hidden", rc, errno);

	memset(&sfs, 0x77, sizeof(sfs));
	errno = 0;
	rc = syscall(__NR_statfs, "/test/hidden", &sfs);
	err = errno;
	if (rc == -1 && err == ENOENT && mem_is_filled(&sfs, sizeof(sfs), 0x77)) {
		report_pass("statfs hidden sentinel");
	} else {
		snprintf(detail, sizeof(detail), "rc=%ld errno=%d", rc, err);
		report_fail("statfs hidden sentinel", detail);
	}

	/* 11: Error-path masking on openat (O_WRONLY on dir -> ENOENT, O_CREAT|O_EXCL -> ENOENT) */
	errno = 0;
	rc = syscall(__NR_openat, AT_FDCWD, "/test/hidden", O_WRONLY, 0);
	check_enoent_syscall("openat O_WRONLY on hidden dir", rc, errno);

	errno = 0;
	rc = syscall(__NR_openat, AT_FDCWD, "/test/hidden_file",
		     O_CREAT | O_EXCL | O_RDWR, 0600);
	check_enoent_syscall("openat O_CREAT|O_EXCL on hidden file", rc, errno);

	/* 12: Visible control checks */
	if (syscall(__NR_newfstatat, AT_FDCWD, "/test/visible/ok", &st, 0) != 0 ||
	    syscall(__NR_statx, AT_FDCWD, "/test/visible/ok", 0,
		    STATX_BASIC_STATS, &sx) != 0 ||
	    syscall(__NR_faccessat, AT_FDCWD, "/test/visible/ok", F_OK, 0) != 0 ||
	    syscall(__NR_newfstatat, dirfd, "visible/ok", &st, 0) != 0) {
		snprintf(detail, sizeof(detail), "errno=%d", errno);
		report_fail("visible control checks", detail);
	} else {
		fd = (int)syscall(__NR_openat, AT_FDCWD, "/test/visible/ok",
				  O_RDONLY, 0);
		if (fd < 0) {
			snprintf(detail, sizeof(detail), "openat errno=%d",
				 errno);
			report_fail("visible control checks", detail);
		} else {
			close(fd);
			report_pass("visible control checks");
		}
	}

	close(dirfd);
	return g_failed ? 1 : 0;
}
