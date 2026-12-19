#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define PROBE_PATH "/tmp/pg_probe"
#define AID_READPROC ((gid_t)3009)

static int g_failed;
/* ARM64 Bionic static startup requires PT_TLS alignment >= 64. */
__attribute__((aligned(64))) static _Thread_local uint64_t g_bionic_tls_align = 1;

static void report_pass(const char *msg)
{
	printf("TEST PASS: procguard %s\n", msg);
}

static void report_fail(const char *msg, int got, int expected)
{
	printf("TEST FAIL: procguard %s (got=%d expected=%d)\n", msg, got, expected);
	g_failed = 1;
}

static int setup_probe_file(void)
{
	int fd;

	(void)unlink(PROBE_PATH);
	fd = open(PROBE_PATH, O_CREAT | O_WRONLY | O_TRUNC, 0640);
	if (fd < 0)
		return -errno;
	close(fd);
	if (chown(PROBE_PATH, 0, AID_READPROC) != 0)
		return -errno;
	if (chmod(PROBE_PATH, 0640) != 0)
		return -errno;
	return 0;
}

static int try_open_as(uid_t uid, gid_t extra_gid)
{
	pid_t pid;
	int status = 0;

	pid = fork();
	if (pid < 0)
		return errno ? errno : EAGAIN;
	if (pid == 0) {
		int fd;

		if (setgroups(1, &extra_gid) != 0)
			_exit(errno ? errno : EPERM);
		if (setgid((gid_t)uid) != 0)
			_exit(errno ? errno : EPERM);
		if (setuid(uid) != 0)
			_exit(errno ? errno : EPERM);

		fd = open(PROBE_PATH, O_RDONLY);
		if (fd >= 0) {
			close(fd);
			_exit(0);
		}
		_exit(errno ? errno : EACCES);
	}
	if (waitpid(pid, &status, 0) < 0)
		return errno ? errno : ECHILD;
	if (!WIFEXITED(status))
		return ECHILD;
	return WEXITSTATUS(status);
}

static void check_case(const char *label, uid_t uid, int expected)
{
	int got = try_open_as(uid, AID_READPROC);

	if (got == expected)
		report_pass(label);
	else
		report_fail(label, got, expected);
}

int main(int argc, char **argv)
{
	const char *mode = NULL;
	int rc;

	(void)g_bionic_tls_align;

	if (argc >= 2 && strncmp(argv[1], "--mode=", 7) == 0)
		mode = argv[1] + 7;
	if (!mode || (strcmp(mode, "blocked") != 0 && strcmp(mode, "disabled") != 0)) {
		fprintf(stderr, "usage: %s --mode=blocked|disabled\n", argv[0]);
		return 2;
	}

	rc = setup_probe_file();
	if (rc != 0) {
		report_fail("setup probe file", -rc, 0);
		return 1;
	}

	if (strcmp(mode, "blocked") == 0) {
		check_case("regular app uid 10123 keeps gid 3009", 10123u, 0);
		check_case("isolated uid 99001 denied", 99001u, EACCES);
		check_case("app-zygote isolated uid 90001 denied", 90001u, EACCES);
		check_case("secondary-user isolated uid 1099001 denied", 1099001u, EACCES);
	} else {
		check_case("isolated uid 99001 allowed when block_isolated=0", 99001u, 0);
	}

	(void)unlink(PROBE_PATH);
	return g_failed ? 1 : 0;
}
