/* SPDX-License-Identifier: GPL-2.0 */
/*
 * Shared two-tier kernel symbol resolver (KallRecon + kretprobe fallback)
 * with sprint_symbol() verification.
 */

#ifndef PATHMASK_SYMRES_H
#define PATHMASK_SYMRES_H

#include <linux/kallsyms.h>
#include <linux/kprobes.h>
#include <linux/printk.h>
#include <linux/string.h>

#include "core.h"
#include "hint.h"

#ifndef __nocfi
#define __nocfi
#endif

enum pm_symres_mode {
	PM_SYMRES_AUTO = 0,
	PM_SYMRES_KALLRECON,
	PM_SYMRES_PROBE,
};

struct pm_symres_state {
	enum pm_symres_mode mode;
	bool kallrecon_ok;
	bool used_kallrecon;
	bool used_probe;
	const char *kallrecon_status;
};

static inline const char *pm_symres_fail_str(enum kallrecon_fail reason)
{
	switch (reason) {
	case KALLRECON_OK:
		return "ok";
	case KALLRECON_NO_ANCHOR:
		return "no-anchor";
	case KALLRECON_NO_TOKEN_INDEX:
		return "no-token-index";
	case KALLRECON_NO_OFFSETS:
		return "no-offsets";
	case KALLRECON_NO_LAYOUT:
		return "no-layout";
	case KALLRECON_HINT_INVALID:
		return "hint-invalid";
	case KALLRECON_TIMEOUT:
		return "timeout";
	default:
		return "failed";
	}
}

static inline const char *pm_symres_method_str(const struct pm_symres_state *st)
{
	if (st->used_kallrecon && st->used_probe)
		return "kallrecon+probe";
	if (st->used_kallrecon)
		return "kallrecon";
	if (st->used_probe)
		return "probe";
	return "none";
}

static inline bool pm_symres_verify_addr(const char *name, unsigned long addr,
					 const char *log_prefix)
{
	char buf[KSYM_SYMBOL_LEN];
	size_t len = strlen(name);
	const char *rest;
	const char *plus;

	if (!addr)
		return false;

	sprint_symbol(buf, addr);
	if (strncmp(buf, name, len) != 0)
		goto fail;

	rest = buf + len;
	if (strncmp(rest, "+0x0/", 5) == 0) {
		if (!strchr(rest + 5, '['))
			return true;
		goto fail;
	}

	if (strncmp(rest, ".cfi+0x0/", 9) == 0) {
		if (!strchr(rest + 9, '['))
			return true;
		goto fail;
	}

	if (strncmp(rest, ".llvm.", 6) == 0 || rest[0] == '$') {
		plus = strstr(rest, "+0x0/");
		if (plus && !strchr(plus + 5, '[') && !strchr(rest, ' '))
			return true;
	}

fail:
	pr_warn("%sresolved %s -> %pK failed sprint_symbol check (%s)\n",
		log_prefix, name, (void *)addr, buf);
	return false;
}

static int pm_symres_noop_handler(struct kretprobe_instance *ri,
				  struct pt_regs *regs)
{
	return 0;
}

static inline unsigned long pm_symres_resolve_kretprobe(const char *name,
							const char *log_prefix)
{
	struct kretprobe rp;
	unsigned long addr;
	int ret;

	memset(&rp, 0, sizeof(rp));
	rp.kp.symbol_name = name;
	rp.kp.flags = KPROBE_FLAG_DISABLED;
	rp.handler = pm_symres_noop_handler;
	rp.maxactive = 1;

	ret = register_kretprobe(&rp);
	if (ret) {
		pr_warn("%sresolve %s via kretprobe failed: %d\n",
			log_prefix, name, ret);
		return 0;
	}

	addr = (unsigned long)rp.kp.addr;
	unregister_kretprobe(&rp);

	if (!addr)
		pr_warn("%sresolve %s via kretprobe returned NULL\n",
			log_prefix, name);

	return addr;
}

static inline int pm_symres_init(struct pm_symres_state *st,
				 const char *mode_str, const char *log_prefix)
{
	struct kallrecon_hint hint = {
		.scan_back = 0x2000000,
	};
	char tmp[16];
	char *s;
	enum kallrecon_fail reason;

	memset(st, 0, sizeof(*st));
	st->kallrecon_status = "uninit";

	if (mode_str) {
		strscpy(tmp, mode_str, sizeof(tmp));
		s = strim(tmp);
	} else {
		tmp[0] = '\0';
		s = tmp;
	}

	if (!s[0] || strcmp(s, "auto") == 0) {
		st->mode = PM_SYMRES_AUTO;
	} else if (strcmp(s, "kallrecon") == 0) {
		st->mode = PM_SYMRES_KALLRECON;
	} else if (strcmp(s, "probe") == 0) {
		st->mode = PM_SYMRES_PROBE;
	} else {
		pr_err("%sinvalid symres=%s (expected auto, kallrecon, or probe)\n",
		       log_prefix, s);
		return -EINVAL;
	}

	if (st->mode == PM_SYMRES_PROBE) {
		st->kallrecon_status = "skipped";
		pr_info("%ssymres=probe; skipping KallRecon scan\n",
			log_prefix);
		return 0;
	}

	find_kallsyms_base();
	if (kallrecon_fail_reason() == KALLRECON_NO_OFFSETS) {
		pr_info("%soffsets not found; retrying with 32 MiB scan window\n",
			log_prefix);
		kallrecon_supply(&hint);
		find_kallsyms_base();
	}

	if (klnum_val && kallrecon_klp) {
		st->kallrecon_ok = true;
		st->kallrecon_status = "ok";
		pr_info("%skallsyms ready, %u symbols\n",
			log_prefix, klnum_val);
		return 0;
	}

	reason = kallrecon_fail_reason();
	st->kallrecon_status = (reason == KALLRECON_OK)
		? "incomplete"
		: pm_symres_fail_str(reason);

	if (st->mode == PM_SYMRES_KALLRECON) {
		pr_err("%skallsyms recovery failed (reason=%s)\n",
		       log_prefix, st->kallrecon_status);
		return -ENODATA;
	}

	pr_warn("%skallsyms recovery failed (reason=%s); falling back to kretprobe resolver\n",
		log_prefix, st->kallrecon_status);
	return 0;
}

static unsigned long __nocfi pm_symres_call_klp(const char *name)
{
	if (!kallrecon_klp)
		return 0;
	return kallrecon_klp(name);
}

static inline unsigned long pm_symres_lookup(struct pm_symres_state *st,
					     const char *name,
					     const char *log_prefix)
{
	unsigned long addr = 0;

	if (st->mode != PM_SYMRES_PROBE && st->kallrecon_ok) {
		addr = pm_symres_call_klp(name);
		if (!addr && klnum_val)
			addr = kallsyms_name_to_addr(name);
		if (addr && pm_symres_verify_addr(name, addr, log_prefix)) {
			st->used_kallrecon = true;
			return addr;
		}
		addr = 0;
	}

	if (st->mode != PM_SYMRES_KALLRECON) {
		addr = pm_symres_resolve_kretprobe(name, log_prefix);
		if (addr && pm_symres_verify_addr(name, addr, log_prefix)) {
			st->used_probe = true;
			return addr;
		}
	}

	return 0;
}

#endif
