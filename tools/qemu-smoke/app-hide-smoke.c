#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

/* ARM64 Bionic static startup requires PT_TLS alignment >= 64. */
__attribute__((aligned(64))) static _Thread_local uint64_t g_bionic_tls_align = 1;

#define CG_PATH "/sys/module/clockguard"
#define PM_PATH "/sys/module/pathmask"
#define MODULE_DIR "/sys/module"

static int g_failed;

static void report_pass(const char *msg)
{
	printf("TEST PASS: app-hide-smoke %s\n", msg);
}

static void report_fail(const char *msg, const char *detail)
{
	printf("TEST FAIL: app-hide-smoke %s (%s)\n", msg, detail);
	g_failed = 1;
}

static void check_stat_result(const char *label, const char *path,
			      int expect_hidden)
{
	struct stat st;
	char detail[160];

	errno = 0;
	if (expect_hidden) {
		if (stat(path, &st) == -1 && errno == ENOENT) {
			report_pass(label);
			return;
		}
	} else if (stat(path, &st) == 0) {
		report_pass(label);
		return;
	}
	snprintf(detail, sizeof(detail), "path=%s errno=%d", path, errno);
	report_fail(label, detail);
}

static void check_parameter_open(const char *label, int expect_hidden)
{
	char buf[32];
	char detail[160];
	int fd;
	ssize_t n;

	errno = 0;
	fd = open(CG_PATH "/parameters/action_mode", O_RDONLY);
	if (expect_hidden) {
		if (fd < 0 && errno == ENOENT) {
			report_pass(label);
			return;
		}
	} else if (fd < 0 && errno != ENOENT) {
		/* Sysfs parameter permissions can still deny an app after the
		 * path itself is visible; that is not a hide-rule failure.
		 */
		report_pass(label);
		return;
	} else if (fd >= 0) {
		n = read(fd, buf, sizeof(buf));
		close(fd);
		fd = -1;
		if (n >= 0) {
			report_pass(label);
			return;
		}
	}
	if (fd >= 0)
		close(fd);
	snprintf(detail, sizeof(detail), "path=%s errno=%d", CG_PATH, errno);
	report_fail(label, detail);
}

static void check_root_parameter_read(void)
{
	char buf[32];
	char detail[160];
	int fd = open(CG_PATH "/parameters/action_mode", O_RDONLY);
	ssize_t n;

	if (fd < 0) {
		snprintf(detail, sizeof(detail), "open errno=%d", errno);
		report_fail("root parameter open/read", detail);
		return;
	}
	n = read(fd, buf, sizeof(buf));
	close(fd);
	if (n < 0) {
		snprintf(detail, sizeof(detail), "read errno=%d", errno);
		report_fail("root parameter open/read", detail);
		return;
	}
	report_pass("root parameter open/read");
}

static void check_listing(const char *label, int expect_hidden)
{
	DIR *dir;
	struct dirent *entry;
	int found = 0;
	char detail[160];

	errno = 0;
	dir = opendir(MODULE_DIR);
	if (!dir) {
		snprintf(detail, sizeof(detail), "opendir errno=%d", errno);
		report_fail(label, detail);
		return;
	}
	while ((entry = readdir(dir)) != NULL) {
		if (!strcmp(entry->d_name, "clockguard")) {
			found = 1;
			break;
		}
	}
	closedir(dir);
	if ((expect_hidden && !found) || (!expect_hidden && found)) {
		report_pass(label);
		return;
	}
	snprintf(detail, sizeof(detail), "found=%d expected_hidden=%d",
		 found, expect_hidden);
	report_fail(label, detail);
}

static int run_child(uid_t uid, int expect_hidden, int check_pathmask_mode)
{
	pid_t pid = fork();
	int status;

	if (pid < 0) {
		report_fail("fork", strerror(errno));
		return 1;
	}
	if (pid == 0) {
		char label[128];
		int expect_pm_hidden = (check_pathmask_mode == 2) ? 1 :
				       (check_pathmask_mode == 1) ? expect_hidden : 0;

		if (setresgid(uid, uid, uid) || setresuid(uid, uid, uid)) {
			fprintf(stderr, "setresuid/gid(%u): %s\n", uid,
				strerror(errno));
			_exit(2);
		}
		g_failed = 0;
		snprintf(label, sizeof(label), "uid=%u stat", uid);
		check_stat_result(label, CG_PATH, expect_hidden);
		snprintf(label, sizeof(label), "uid=%u descendant stat", uid);
		check_stat_result(label, CG_PATH "/parameters", expect_hidden);
		snprintf(label, sizeof(label), "uid=%u parameter open/read", uid);
		check_parameter_open(label, expect_hidden);
		snprintf(label, sizeof(label), "uid=%u module listing", uid);
		check_listing(label, expect_hidden);
		if (check_pathmask_mode) {
			snprintf(label, sizeof(label), "uid=%u pathmask stat", uid);
			check_stat_result(label, PM_PATH, expect_pm_hidden);
			snprintf(label, sizeof(label), "uid=%u kernel control", uid);
			check_stat_result(label, "/sys/module/kernel", 0);
		} else {
			/* The pathmask module itself is the non-hidden control. */
			snprintf(label, sizeof(label), "uid=%u pathmask control", uid);
			check_stat_result(label, PM_PATH, 0);
		}
		fflush(NULL);
		_exit(g_failed ? 1 : 0);
	}
	if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status) ||
	    WEXITSTATUS(status) != 0) {
		report_fail("child status", "app/system UID check failed");
		return 1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	int expect_hidden = 1;
	int check_pathmask_mode = 0;
	int i;
	int rc = 0;

	(void)g_bionic_tls_align;
	for (i = 1; i < argc; i++) {
		if (!strncmp(argv[i], "--mode=", 7)) {
			if (!strcmp(argv[i] + 7, "visible"))
				expect_hidden = 0;
			else if (!strcmp(argv[i] + 7, "hidden"))
				expect_hidden = 1;
			else {
				fprintf(stderr, "usage: %s [--mode=hidden|visible] [--also-hide-pathmask|--only-hide-pathmask]\n", argv[0]);
				return 2;
			}
		} else if (!strcmp(argv[i], "--mode") && i + 1 < argc) {
			i++;
			if (!strcmp(argv[i], "visible"))
				expect_hidden = 0;
			else if (!strcmp(argv[i], "hidden"))
				expect_hidden = 1;
			else {
				fprintf(stderr, "usage: %s [--mode=hidden|visible] [--also-hide-pathmask|--only-hide-pathmask]\n", argv[0]);
				return 2;
			}
		} else if (!strcmp(argv[i], "--also-hide-pathmask")) {
			check_pathmask_mode = 1;
		} else if (!strcmp(argv[i], "--only-hide-pathmask")) {
			expect_hidden = 0;
			check_pathmask_mode = 2;
		} else {
			fprintf(stderr, "usage: %s [--mode=hidden|visible] [--also-hide-pathmask|--only-hide-pathmask]\n", argv[0]);
			return 2;
		}
	}

	/* Root must never be hidden by the app-class rule. */
	check_stat_result("root clockguard control", CG_PATH, 0);
	check_stat_result("root pathmask control", PM_PATH, 0);
	check_root_parameter_read();
	rc |= run_child(10123, expect_hidden, check_pathmask_mode);
	rc |= run_child(20123, expect_hidden, check_pathmask_mode);
	rc |= run_child(90123, expect_hidden, check_pathmask_mode);
	rc |= run_child(99000, expect_hidden, check_pathmask_mode);
	rc |= run_child(1010123, expect_hidden, check_pathmask_mode);
	/* A system UID is the negative control in both modes. */
	rc |= run_child(1000, 0, check_pathmask_mode ? 1 : 0);
	if (!g_failed && !rc)
		report_pass("all UID and listing checks");
	return g_failed || rc ? 1 : 0;
}
