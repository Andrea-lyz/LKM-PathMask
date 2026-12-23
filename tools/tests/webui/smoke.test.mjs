/*
 * Smoke test for the PathMask WebUI.
 *
 * app.js is ~4000 lines that run once, at page load, against a bridge
 * that only exists inside KernelSU Manager. Nothing else in this repo
 * executes it: a syntax error, a null query selector, a TDZ read in the
 * error trap, or a handler wired to the wrong id all survive review and
 * only show up as a blank or frozen WebUI on a device. This boots the
 * real index.html and the real app.js in jsdom against a stubbed
 * `window.ksu`, then drives the UI the way a user would.
 *
 * Run: node tools/tests/webui/smoke.test.mjs
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";
import { createKsuStub, resolveCommand } from "./ksu-stub.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const webroot = join(here, "..", "..", "..", "ksu-module", "webroot");
const HTML = readFileSync(join(webroot, "index.html"), "utf8");
const APP = readFileSync(join(webroot, "app.js"), "utf8");
const GLASS = readFileSync(join(webroot, "liquid-glass.js"), "utf8");
const APP_DIRECTORY = readFileSync(join(webroot, "app-directory.js"), "utf8");
const PROFILE_DRAFTS = readFileSync(join(webroot, "profile-drafts.js"), "utf8");

const results = [];
function test(name, fn) {
	results.push({ name, fn });
}

async function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(page, predicate, label, timeout = 8000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		let ok = false;
		try {
			ok = !!predicate(page);
		} catch (error) {
			ok = false;
		}
		if (ok) return;
		await sleep(5);
	}
	throw new Error(`timed out waiting for ${label}`);
}

/*
 * Boot the page. `runScripts: "dangerously"` executes the inline error
 * trap in index.html exactly as a WebView would; app.js is then eval'd
 * by hand because jsdom does not fetch the external <script src>.
 * Instrumenting the evaluated source with one extra assignment is what
 * lets a test read module-scope constants that a classic script keeps
 * off `window`.
 */
async function bootPage(options = {}) {
	const dom = new JSDOM(HTML, {
		runScripts: "dangerously",
		url: "https://pathmask.test/",
	});
	const { window } = dom;
	window.TextDecoder = TextDecoder;
	const thrown = [];
	window.addEventListener("error", (event) => {
		if (event && event.message) thrown.push(String(event.message));
	});
	window.addEventListener("unhandledrejection", (event) => {
		thrown.push(`unhandled rejection: ${event.reason}`);
	});

	const stub = createKsuStub({ window, ...(options.stub || {}) });
	window.ksu = stub.ksu;
	if (options.fullScreen) stub.ksu.fullScreen = options.fullScreen;
	window.eval(GLASS);
	if (!options.withoutDraftCodec) window.eval(PROFILE_DRAFTS);
	window.eval(APP_DIRECTORY);
	if (options.execTimeoutMs) window.__pathmaskExecTimeoutMs = options.execTimeoutMs;
	try {
		window.localStorage.setItem("pathmask.uiLang", options.lang || "zh");
	} catch (error) {
		// Without storage the page falls back to navigator language.
	}

	// Instrument the evaluated source so a test can read module-scope
	// bindings that a classic script keeps off `window`. Each getter is
	// individually guarded: a binding that does not exist in the version
	// under test must yield undefined rather than throw at eval time and
	// take every unrelated check down with it.
	const instrumented = `${APP}
;window.__pm = (function() {
	const safe = (f) => function() { try { return f(); } catch (e) { return undefined; } };
	const defs = {
		uiLang: () => uiLang, apps: () => apps, busy: () => busy,
		lastSnapshot: () => lastSnapshot, EXEC_TIMEOUT_MS: () => EXEC_TIMEOUT_MS,
		t: () => t, EN_TEXT: () => EN_TEXT, parseBoolish: () => parseBoolish,
		parseHideDirents: () => parseHideDirents,
	};
	const out = {};
	for (const k of Object.keys(defs)) {
		Object.defineProperty(out, k, { get: safe(defs[k]), enumerable: true });
	}
	return out;
})();
`;
	window.eval(instrumented);

	const page = {
		window,
		document: window.document,
		thrown,
		stub,
		$: (sel) => window.document.querySelector(sel),
		$$: (sel) => [...window.document.querySelectorAll(sel)],
		pm: () => window.__pm,
		close: () => window.close(),
	};
	return page;
}

// Wait for the load-time refreshConfig to finish (startup no longer auto-runs diagnostics).
async function bootReady(page, label = "") {
	await waitFor(page, () => {
		if (page.pm().busy) return false;
		const text = page.$("#statusText").textContent;
		return label ? text === label : (text === "模块已加载" || text === "模块未加载");
	}, label ? `status "${label}"` : "initial config load");
	return page;
}

function fireChange(page, el) {
	el.dispatchEvent(new page.window.Event("change", { bubbles: true }));
}

function key(page, target, name, init = {}) {
	const event = new page.window.KeyboardEvent("keydown", {
		key: name,
		bubbles: true,
		cancelable: true,
		...init,
	});
	target.dispatchEvent(event);
	return event;
}

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

/*
 * Drain any in-flight action before tearing the window down. app.js keeps
 * closures over `document` and the module-scope globals; a continuation
 * that resumes after window.close() throws "Cannot read properties of
 * undefined (reading 'createElement')", which aborts the whole run rather
 * than failing the one check that caused it.
 */
async function settle(page) {
	try {
		await waitFor(page, () => page.pm().busy === false, "the page to go idle", 4000);
	} catch (error) {
		// Best effort: a wedged page is the subject of its own check.
	}
	await sleep(30);
}

function assertEqual(actual, expected, message) {
	if (actual !== expected) {
		throw new Error(`${message}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`);
	}
}

/* ------------------------------------------------------------------ */

test("page boots without an error reaching #statusText and skips auto-diagnostic", async () => {
	const page = await bootReady(await bootPage());
	try {
		const status = page.$("#statusText").textContent;
		assert(!/脚本错误|Script error|Promise 错误|ERROR:/.test(status),
			`status line reports a failure: ${status}`);
		assertEqual(page.thrown.length, 0, `uncaught errors during boot: ${page.thrown.join(" | ")}`);
		assert(page.$("#verdictBox").hidden === true, "startup must not auto-run diagnostics");
		assert(!page.stub.calls.some(c => c.includes("logcat -d -s pathmask")), "startup does not run logcat diagnostic");
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#verdictBox").hidden === false, "manual diagnostic run");
		assert(page.$("#reportOutput").value.includes("PathMask"), "report textarea should be filled in");
	} finally {
		await settle(page);
		page.close();
	}
});

test("read-only diagnostics run asynchronously without locking unrelated controls", async () => {
	let wedgeDiag = false;
	const page = await bootReady(await bootPage({ execTimeoutMs: 400, stub: {
		hang: (cmd) => wedgeDiag && cmd.includes("logcat -d -s pathmask"),
	} }));
	try {
		wedgeDiag = true;
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => page.$("#runDiagnosticBtn").disabled === true, "diagnostic button locked while in flight");
		assertEqual(page.$("#saveBtn").disabled, true, "save is disabled off editor pages");
		assertEqual(page.$("#pauseBtn").disabled, false, "pause remains interactive during read-only diagnostic");
		assertEqual(page.$("#reloadBtn").disabled, false, "reload remains interactive during read-only diagnostic");
		assertEqual(page.$("#refreshBtn").disabled, false, "refresh remains interactive during read-only diagnostic");
		assertEqual(page.$("#loadAppsBtn").disabled, false, "load apps remains interactive during read-only diagnostic");
		page.$("#dock-settings").click();
		assertEqual(page.$("#saveBtn").disabled, false, "save is enabled on general editor during read-only diagnostic");
		page.$("#dock-apps").click();
		assert(page.$("#appsPanel").classList.contains("active"), "navigation stays responsive during diagnostic");
		wedgeDiag = false;
		await waitFor(page, () => page.$("#runDiagnosticBtn").disabled === false, "diagnostic recovers after timeout");
	} finally {
		wedgeDiag = false;
		await settle(page);
		page.close();
	}
});

test("config read populates every control from the stubbed device", async () => {
	const page = await bootReady(await bootPage());
	try {
		const rows = page.$$("#pathList .pathRow");
		assertEqual(rows.length, 3, "target_path.conf has three lines");
		assertEqual(rows[0].querySelector('input[type="text"]').value, "/dev/cpuset/scene-daemon", "first path");
		// `dir:/dev/???/...` must split into the Parent toggle plus the bare path.
		assertEqual(rows[1].querySelector('input[type="checkbox"]').checked, true, "dir: prefix sets the Parent toggle");
		assertEqual(rows[1].querySelector('input[type="text"]').value, "/dev/???/scene_mode_category", "dir: prefix stripped from the path field");
		assertEqual(page.$('input[name="scope"][value="deny"]').checked, true, "scope radio");
		assertEqual(page.$("#waitSecondsInput").value, "60", "wait seconds");
		assertEqual(page.$("#hideDirentsInput").checked, true, "hide dirents");
		assertEqual(page.$('#syscallHooksDetails input[data-syscall="faccessat"]').checked, false, "faccessat stays off by default");
		assertEqual(page.$('#syscallHooksDetails input[data-syscall="openat2"]').checked, true, "openat2 on");
		assertEqual(page.$("#moduleState").textContent, "已加载", "module state card");
		assertEqual(page.$("#targetCount").textContent, "3", "resolved target count from sysfs");
		assertEqual(page.$("#uidCount").textContent, "3", "deny UID count from sysfs");
	} finally {
		await settle(page);
		page.close();
	}
});

test("refresh does not leave focus in a path input", async () => {
	const page = await bootReady(await bootPage());
	try {
		// 刷新 rebuilds every path row from disk. addPathRow() used to
		// focus its new input unconditionally, so the last row's text
		// field kept focus -- and on an Android WebView a
		// programmatically focused text input raises the soft keyboard,
		// which is the IME popping open over the hidden-path list.
		page.$("#refreshBtn").click();
		await waitFor(page, () => page.pm().busy === false, "refresh to finish");
		await sleep(20);
		assertEqual(page.$$("#pathList .pathRow").length, 3, "rows rebuilt from the conf");

		const active = page.document.activeElement;
		assert(!(active && active.closest && active.closest("#pathList")),
			`focus must not land inside the path list, got <${active && active.tagName}>`);
		assert(!(active instanceof page.window.HTMLInputElement && active.type === "text"),
			`focus must not land on any text input, that is what raises the IME; got <${active && active.tagName} id=${active && active.id}>`);

		// 添加 must still put the caret in the new empty field.
		const before = page.$$("#pathList .pathRow").length;
		page.$("#addPathBtn").click();
		await sleep(10);
		assertEqual(page.$$("#pathList .pathRow").length, before + 1, "添加 appends a row");
		const added = page.$$("#pathList .pathRow")[before];
		assertEqual(page.document.activeElement, added.querySelector('input[type="text"]'),
			"添加 still focuses the new path field");
	} finally {
		await settle(page);
		page.close();
	}
});

test("settings tabs expose tablist semantics and respond to arrow keys", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#dock-settings").click();
		const tablist = page.$('[role="tablist"]');
		assert(tablist, "a role=tablist must exist");
		assertEqual(page.$$(".tab").length, 5, "five tabs");
		for (const tab of page.$$(".tab")) {
			assert(tab.hasAttribute("aria-controls"), `${tab.id} needs aria-controls`);
			assert(page.$(`#${tab.getAttribute("aria-controls")}`), `${tab.id} points at a real panel`);
		}
		// Roving tabindex: exactly one tab is in the tab order.
		assertEqual(page.$$(".tab").filter((t) => t.tabIndex === 0).length, 1, "one tabbable tab");
		assertEqual(page.$("#tab-general").getAttribute("aria-selected"), "true", "initial aria-selected");

		page.$("#tab-general").focus();
		const event = key(page, page.$("#tab-general"), "ArrowRight");
		assert(event.defaultPrevented, "arrow key should be consumed by the tablist");
		assertEqual(page.$("#tab-procguard").getAttribute("aria-selected"), "true", "ArrowRight moves selection");
		assertEqual(page.$("#tab-procguard").tabIndex, 0, "selection follows the tab stop");
		assert(page.$("#procguardPanel").classList.contains("active"), "panel follows selection");
		assert(!page.$("#generalPanel").classList.contains("active"), "previous panel deactivated");
		assertEqual(page.document.activeElement, page.$("#tab-procguard"), "focus follows selection");

		key(page, page.$("#tab-procguard"), "End");
		assertEqual(page.$("#tab-report").getAttribute("aria-selected"), "true", "End jumps to the last tab");
		key(page, page.$("#tab-report"), "ArrowRight");
		assertEqual(page.$("#tab-general").getAttribute("aria-selected"), "true", "arrow keys wrap around");
	} finally {
		await settle(page);
		page.close();
	}
});

test("home selection shows exactly one mode's configuration without applying it", async () => {
	const page = await bootReady(await bootPage());
	try {
		const choose = mode => {
			page.$("#dock-home").click();
			page.$('#homePanel input[name="scope"][value="' + mode + '"]').click();
			page.$("#dock-apps").click();
		};
		const before = page.stub.calls.length;
		assertEqual(page.$("#dock-apps span").textContent, "配置", "Dock is renamed");
		choose("global");
		assert(page.$("#configPanel").classList.contains("active"), "global opens the shared editor");
		assert(!page.$("#sharedPathPanel").hidden && page.$("#scopeAppPanel").hidden && page.$("#scopeUidPanel").hidden, "global only shows the path card");
		assert(!page.$("#appsPanel").classList.contains("active"), "no directory in global mode");
		choose("allow");
		await waitFor(page, () => page.$$(".allowAppRow").length === 3, "whitelist rows");
		assert(!page.$("#scopeAppPanel").hidden, "whitelist shows the app list");
		assert(page.$("#sharedPathPanel").nextElementSibling === page.$("#scopeAppPanel"), "shared paths precede the list");
		const search = page.$("#searchInput");
		search.value = "10123";
		search.dispatchEvent(new page.window.Event("input", { bubbles: true }));
		assertEqual(page.$$(".allowAppRow").length, 1, "whitelist supports UID search");
		page.$('.allowAppRow [role="switch"]').click();
		assert(page.$("#configPanel").classList.contains("active") && !page.$("#appDetailPanel").classList.contains("active"), "whitelist has no detail page");
		choose("deny");
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "blacklist rows");
		assert(!page.$("#configPanel").classList.contains("active"), "blacklist has no shared path card");
		assert(page.$("#profileModeNotice").hidden === false, "draft application needs an explicit active blacklist");
		page.$(".directoryRow").click();
		assert(page.$("#appDetailPanel").classList.contains("active"), "blacklist opens per-app paths");
		choose("allow");
		assertEqual(page.$("#searchInput").value, "10123", "search retained across switching");
		assert(page.$('.allowAppRow [role="switch"]').checked, "whitelist selection retained");
		assert(!page.stub.calls.slice(before).some(s => s.includes("rmmod") || s.includes(" > '/data/adb/pathmask/")), "selection and navigation do not activate or write any rules");
	} finally { await settle(page); page.close(); }
});

test("explicit mode apply hydrates the saved selection only after a service receipt", async () => {
	const conf = {};
	let accept = false;
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("/parameters/scope_mode")) return { stdout: conf["/data/adb/pathmask/rule_mode.conf"] || "deny" };
		if (!command.includes('export PATHMASK_RULE_MODE_REQUEST="$mode"')) return undefined;
		if (!accept) return { errno: 32, stderr: "RULE_MODE_UNCONFIRMED" };
		conf["/data/adb/pathmask/rule_mode.conf"] = "global";
		conf["/data/adb/pathmask/boot_state"] = "state=loaded\nrule_mode=global\n";
		return { stdout: "PATHMASK_RULE_MODE_OK global\n" };
	} } }));
	try {
		page.$('#homePanel input[value="global"]').click();
		page.$("#applyRuleModeBtn").click();
		await waitFor(page, () => page.$("#toast").textContent.includes("未能确认模式切换"), "missing receipt shown");
		assertEqual(conf["/data/adb/pathmask/rule_mode.conf"], undefined, "failed apply leaves previous selection");
		accept = true;
		page.$("#applyRuleModeBtn").click();
		await waitFor(page, () => page.$("#ruleModeStatus").textContent.includes("已保存模式：全局"), "receipt updates home");
		const change = page.stub.calls.find(command => command.includes("PATHMASK_RULE_MODE_REQUEST"));
		assert(change.indexOf("grep -Fxq") < change.indexOf('mv "$stage"'), "receipt gates replacing the saved mode");
		assertEqual(page.$("#scopeState").textContent, "全局", "dashboard follows the applied mode");
	} finally { await settle(page); page.close(); }
});

test("switching from global to blacklist skips pre-unload path stat and keeps modes decoupled", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "rule_mode.conf"]: "global",
		[root + "boot_state"]: "state=loaded\nrule_mode=global\n",
	};
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("/parameters/scope_mode")) return { stdout: conf[root + "rule_mode.conf"] || "global" };
		if (command.includes("/parameters/app_profiles")) return { stdout: conf[root + "rule_mode.conf"] === "deny" ? "1792000000 4" : "0 0" };
		if (!command.includes('export PATHMASK_RULE_MODE_REQUEST="$mode"')) return undefined;
		conf[root + "rule_mode.conf"] = "deny";
		conf[root + "boot_state"] = "state=loaded\nrule_mode=deny\n";
		return { stdout: [
			"PATHMASK_RULE_MODE_OK deny",
			"PATHMASK_RELOAD_OK active",
		].join("\n") };
	} } }));
	try {
		page.$('#homePanel input[value="deny"]').click();
		page.$("#applyRuleModeBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("已应用「黑名单」模式"), "switched to blacklist");
		const change = page.stub.calls.find(command => command.includes("PATHMASK_RULE_MODE_REQUEST"));
		assert(change.includes("--check-app-profiles --no-path-check '/data/adb/pathmask/app_profiles.conf'"),
			"skips user-space [ -e ] before rmmod so global self-hiding cannot deadlock switching back to blacklist");
		assert(!change.includes("--migrate-rule-mode") && !change.includes("PATHMASK_TARGET_PATHS_STAGE"),
			"mode switching does not cross-copy or mutate other modes' files");
		assert(change.indexOf('grep -Fxq "PATHMASK_RULE_MODE_OK $mode"') < change.indexOf('mv "$stage" "$cfg"'),
			"receipt gates replacing rule_mode.conf");
	} finally { await settle(page); page.close(); }
});

test("mode switch maps stderr sentinels even when bridge collapses exit codes to 1", async () => {
	const root = "/data/adb/pathmask/";
	let modeError = { errno: 1, stderr: "RULE_MODE_EMPTY_TARGETS\n" };
	const conf = {
		[root + "rule_mode.conf"]: "deny",
		[root + "boot_state"]: "state=loaded\nrule_mode=deny\n",
	};
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("/parameters/app_profiles")) return { stdout: "1792000000 1" };
		if (command.includes('export PATHMASK_RULE_MODE_REQUEST="$mode"')) return modeError;
	} } }));
	try {
		page.$('#homePanel input[value="allow"]').click();
		page.$("#applyRuleModeBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("尚未配置隐藏路径"),
			"empty whitelist shows actionable guidance");

		modeError = { errno: 1, stderr: "noisy dmesg line\nRULE_MODE_UNCONFIRMED\n" };
		page.$("#toast").hidden = true;
		page.$("#applyRuleModeBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("未能确认模式切换"),
			"collapsed errno=1 still maps RULE_MODE_UNCONFIRMED cleanly");
		assert(!page.$("#toast").textContent.includes("noisy dmesg"), "raw dmesg is never leaked into the toast");
	} finally { await settle(page); page.close(); }
});

test("global and whitelist keep completely independent path lists and hide_dirents", async () => {
	const root = "/data/adb/pathmask/";
	const written = {};
	const conf = {
		[root + "rule_mode.conf"]: "global",
		[root + "boot_state"]: "state=loaded\nrule_mode=global\n",
		[root + "global_target_path.conf"]: "/data/local/tmp/global-only",
		[root + "global_hide_dirents.conf"]: "0",
		[root + "allow_target_path.conf"]: "/data/local/tmp/allow-only",
		[root + "allow_hide_dirents.conf"]: "1",
	};
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		const m = / > '(\/data\/adb\/pathmask\/[^']+)'$/.exec(command);
		if (m) {
			written[m[1]] = command;
			return { stdout: "" };
		}
	} } }));
	try {
		page.$("#dock-apps").click();
		assertEqual(page.$$("#pathList .pathRowPath").map(i => i.value).join(","), "/data/local/tmp/global-only", "global reads its own path file");
		assertEqual(page.$("#hideDirentsInput").checked, false, "global reads its own hide_dirents");
		page.$("#pathList .pathRowPath").value = "/data/local/tmp/global-edited";

		page.$("#dock-home").click();
		page.$('#homePanel input[value="allow"]').click();
		page.$("#dock-apps").click();
		assertEqual(page.$$("#pathList .pathRowPath").map(i => i.value).join(","), "/data/local/tmp/allow-only", "whitelist keeps its own path file");
		assertEqual(page.$("#hideDirentsInput").checked, true, "whitelist keeps its own hide_dirents");

		page.$("#saveBtn").click();
		await waitFor(page, () => !page.pm().busy, "whitelist save");
		assert(written[root + "allow_target_path.conf"] && written[root + "allow_hide_dirents.conf"], "whitelist writes only allow_* files");
		assert(!written[root + "global_target_path.conf"] && !written[root + "target_path.conf"], "whitelist save never touches global or legacy target files");
	} finally { await settle(page); page.close(); }
});

test("empty mode path files render zero rows without injecting legacy defaults", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "rule_mode.conf"]: "global",
		[root + "global_target_path.conf"]: "",
		[root + "allow_target_path.conf"]: "",
		[root + "boot_state"]: "state=skipped-empty-targets\nrule_mode=global\n",
	};
	const page = await bootReady(await bootPage({ stub: { conf } }));
	try {
		page.$("#dock-apps").click();
		assertEqual(page.$$("#pathList .pathRow").length, 0, "no pre-populated default paths in global mode");
		assertEqual(page.$("#pathListEmpty").hidden, false, "empty state hint is shown");
		page.$("#addPathBtn").click();
		assertEqual(page.$$("#pathList .pathRow").length, 1, "add button creates a row");
		assertEqual(page.$("#pathListEmpty").hidden, true, "empty state hint hides once a row exists");
	} finally { await settle(page); page.close(); }
});

test("same-mode reload reports unconfirmed when startup skips loading", async () => {
	const root = "/data/adb/pathmask/";
	let loaded = true;
	const conf = { [root + "rule_mode.conf"]: "global", [root + "boot_state"]: "state=loaded\nrule_mode=global" };
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("PATHMASK_REQUIRE_RELOAD_RECEIPT=1")) {
			loaded = false;
			conf[root + "boot_state"] = "state=skipped-targets-missing\nrule_mode=global";
			return { stdout: "" };
		}
		if (command.includes("/parameters/scope_mode")) return { stdout: loaded ? "global" : "" };
		if (!loaded && (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules"))) return { stdout: "" };
	} } }));
	try {
		page.$("#dock-apps").click();
		page.$("#reloadBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("未确认生效"), "unconfirmed reload");
		assertEqual(page.$("#moduleState").textContent, "未加载", "module remains inactive");
	} finally { await settle(page); page.close(); }
});

test("hot reload without a saved mode keeps the legacy loader", async () => {
	const root = "/data/adb/pathmask/";
	const conf = { [root + "scope_mode.conf"]: "global" };
	const page = await bootReady(await bootPage({ stub: { conf } }));
	try {
		page.$("#dock-apps").click();
		assert(page.$("#configPanel").classList.contains("active"), "legacy global opens the shared editor");
		page.$("#reloadBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("热重载完成"), "plain reload");
		assert(!page.stub.calls.some(command => command.includes("PATHMASK_RULE_MODE_REQUEST")), "no implicit mode trial");
		assertEqual(conf[root + "rule_mode.conf"], undefined, "mode stays unsaved");
	} finally { await settle(page); page.close(); }
});

test("reload waiting on Scene's late mount is confirmed, not failed", async () => {
	const root = "/data/adb/pathmask/";
	let loaded = true;
	const conf = { [root + "rule_mode.conf"]: "global", [root + "auto_scene_debugfs.conf"]: "1",
		[root + "boot_state"]: "state=loaded\nrule_mode=global" };
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("PATHMASK_REQUIRE_RELOAD_RECEIPT=1")) {
			loaded = false;
			conf[root + "boot_state"] = "state=skipped-targets-missing\nrule_mode=global";
			conf[root + "scene_debugfs_state"] = "status=late-watching\napplied=0";
			return { stdout: "PATHMASK_RELOAD_OK scene-pending\n" };
		}
		if (command.includes("/parameters/scope_mode")) return { stdout: loaded ? "global" : "" };
		if (!loaded && (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules"))) return { stdout: "" };
	} } }));
	try {
		page.$("#dock-apps").click();
		page.$("#reloadBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("后台继续等待 Scene"), "pending Scene toast");
	} finally { await settle(page); page.close(); }
});

test("companion activation does not reload an empty blacklist", async () => {
	const root = "/data/adb/pathmask/";
	let companion = false;
	const conf = { [root + "rule_mode.conf"]: "deny", [root + "boot_state"]: "state=skipped-empty-targets\nrule_mode=deny" };
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("--apply-procguard")) {
			assert(!command.includes("rmmod pathmask"), "companion request does not unload PathMask");
			companion = true;
			return { stdout: "PATHMASK_PROCGUARD_OK enabled\n" };
		}
		if (command.endsWith(" > '/data/adb/pathmask/procguard.conf'")) { conf[root + "procguard.conf"] = "1"; return { stdout: "" }; }
		if (command.includes("grep '^procguard '")) return { stdout: companion ? "procguard 4096 0 - Live" : "" };
		if (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules")) return { stdout: "" };
	} } }));
	try {
		page.$("#dock-settings").click(); page.$("#tab-procguard").click();
		page.$("#procguardEnableInput").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("隔离防护已启用"), "companion receipt");
		assert(companion && page.$("#procguardStats").textContent.includes("已加载"), "the companion is active");
		assertEqual(page.$("#moduleState").textContent, "未加载", "empty PathMask is not reloaded");
	} finally { await settle(page); page.close(); }
});

test("clockguard activation, freeze target update, and block/deny_mode hot switch do not reload PathMask", async () => {
	const root = "/data/adb/pathmask/";
	let loaded = false;
	let applyCalls = 0;
	let runningAction = "freeze";
	let runningMode = "eperm";
	let runningComms = "keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox";
	let hidePath = "";
	let hideResolved = "0";
	let hideNotifier = "1";
	const conf = { [root + "rule_mode.conf"]: "deny", [root + "boot_state"]: "state=skipped-empty-targets\nrule_mode=deny", [root + "clockguard_hide_sysfs.conf"]: "1" };
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("--apply-clockguard")) {
			applyCalls++;
			assert(!command.includes("rmmod pathmask"), "clockguard request does not unload PathMask");
			const enabled = conf[root + "clockguard.conf"] === "1";
			runningAction = conf[root + "clockguard_action_mode.conf"] || "freeze";
			runningMode = conf[root + "clockguard_deny_mode.conf"] || "eperm";
			if (root + "clockguard_target_comms.conf" in conf) {
				runningComms = conf[root + "clockguard_target_comms.conf"];
			}
			loaded = enabled;
			hidePath = enabled && conf[root + "clockguard_hide_sysfs.conf"] !== "0" ? "/sys/module/clockguard,/sys/module/pathmask" : "";
			hideResolved = hidePath ? "1" : "0";
			const degraded = enabled && hidePath && hideNotifier === "0" ? "PATHMASK_CLOCKGUARD_HIDE_DEGRADED direct-rmmod-auto-cleanup-unavailable\n" : "";
			return { stdout: enabled ? `PATHMASK_CLOCKGUARD_OK enabled ${runningAction} ${runningMode}\n${degraded}` : "PATHMASK_CLOCKGUARD_OK disabled\n" };
		}
		if (command.endsWith(" > '/data/adb/pathmask/clockguard.conf'")) {
			conf[root + "clockguard.conf"] = command.includes("'1'") ? "1" : "0";
			return { stdout: "" };
		}
		if (command.endsWith(" > '/data/adb/pathmask/clockguard_hide_sysfs.conf'")) {
			conf[root + "clockguard_hide_sysfs.conf"] = command.includes("'1'") ? "1" : "0";
			return { stdout: "" };
		}
		if (command.endsWith(" > '/data/adb/pathmask/clockguard_action_mode.conf'")) {
			conf[root + "clockguard_action_mode.conf"] = command.includes("'block'") ? "block" : "freeze";
			return { stdout: "" };
		}
		if (command.endsWith(" > '/data/adb/pathmask/clockguard_deny_mode.conf'")) {
			conf[root + "clockguard_deny_mode.conf"] = command.includes("'einval'") ? "einval" : "eperm";
			return { stdout: "" };
		}
		if (command.includes("/data/adb/pathmask/clockguard_target_comms.conf") && (command.includes(" > '") || command.includes(": > '"))) {
			const m = /'([^']*)' > '\/data\/adb\/pathmask\/clockguard_target_comms\.conf'/.exec(command);
			conf[root + "clockguard_target_comms.conf"] = m ? m[1] : "";
			return { stdout: "" };
		}
		if (command.includes("grep '^clockguard '")) return { stdout: loaded ? "clockguard 4096 0 - Live" : "" };
		if (command.includes("/sys/module/pathmask/parameters/app_hide_path")) return { stdout: hidePath };
		if (command.includes("/sys/module/pathmask/parameters/app_hide_resolved")) return { stdout: hideResolved };
		if (command.includes("/sys/module/pathmask/parameters/app_hide_notifier")) return { stdout: hideNotifier };
		if (command.includes("/sys/module/clockguard/parameters/action_mode")) return { stdout: loaded ? runningAction : "" };
		if (command.includes("/sys/module/clockguard/parameters/deny_mode")) return { stdout: loaded ? runningMode : "" };
		if (command.includes("/sys/module/clockguard/parameters/target_comms")) return { stdout: loaded ? runningComms : "" };
		if (command.includes("/sys/module/clockguard/parameters/frozen_hits")) return { stdout: loaded ? "25" : "" };
		if (command.includes("/sys/module/clockguard/parameters/frozen_slots")) return { stdout: loaded ? "2" : "" };
		if (command.includes("/sys/module/clockguard/parameters/hooked_count")) return { stdout: loaded ? "6" : "" };
		if (command.includes("/sys/module/clockguard/parameters/blocked_hits")) return { stdout: loaded ? "12" : "" };
		if (command.includes("/sys/module/clockguard/parameters/missed")) return { stdout: loaded ? "0" : "" };
		if (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules")) return { stdout: "" };
	} } }));
	try {
		assertEqual(page.$("#clockguardTargetCommsInput").value, "keymint,soterta-svc,zn-*,rezygisk*,zygisk*,ksud,magisk*,apd,sui,daemon,busybox", "default target comms rendered");
		page.$("#dock-settings").click(); page.$("#tab-procguard").click();
		page.$("#clockguardEnableInput").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("跨进程 CPU 时钟防护已启用"), "clockguard enable receipt");
		assert(loaded && page.$("#clockguardStats").textContent.includes("精确冻结 25 次"), "clockguard defaults to freeze mode");
		assert(!page.$("#clockguardFreezeOptions").hidden && page.$("#clockguardBlockOptions").hidden, "freeze options shown");
		assertEqual(page.$("#moduleState").textContent, "未加载", "empty PathMask is not reloaded");
		assertEqual(hidePath, "/sys/module/clockguard,/sys/module/pathmask", "default sysfs hide is applied with ClockGuard");
		assert(page.$("#clockguardHideStats").textContent.includes("内核已确认隐藏"), "kernel hide acknowledgment is displayed");

		page.$("#clockguardHideSysfsInput").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("ClockGuard sysfs 隐藏已关闭"), "sysfs hide opt-out");
		assertEqual(conf[root + "clockguard_hide_sysfs.conf"], "0", "hide opt-out is persisted");
		assertEqual(hidePath, "", "opt-out clears the runtime rule without disabling ClockGuard");
		assert(loaded && page.$("#clockguardHideStats").textContent.includes("已关闭"), "opt-out leaves ClockGuard active");

		hideNotifier = "0";
		page.$("#clockguardHideSysfsInput").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("ClockGuard sysfs 隐藏已开启"), "sysfs hide re-enable");
		assertEqual(hidePath, "/sys/module/clockguard,/sys/module/pathmask", "re-enable restores the runtime rule");
		assert(page.$("#clockguardHideStats").textContent.includes("direct rmmod 自动清理不可用"), "degraded notifier state is visible");
		assert(page.$("#toast").textContent.includes("direct rmmod"), "degraded receipt produces an immediate warning toast");
		hideNotifier = "1";

		page.$("#clockguardTargetCommsInput").value = "keymint,zn-*";
		page.$("#saveClockguardCommsBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("冻结目标已更新并热生效"), "target_comms hot update");
		assertEqual(page.$("#clockguardTargetCommsInput").value, "keymint,zn-*", "updated target_comms displayed");
		assert(page.$("#clockguardHideStats").textContent.includes("内核已确认隐藏"), "notifier recovery returns to confirmed status");

		const blockRadio = page.$('input[name="clockguardActionMode"][value="block"]');
		blockRadio.checked = true;
		fireChange(page, blockRadio);
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("防护策略已切换为「全局拦截」"), "action_mode switch to block");
		assert(page.$("#clockguardFreezeOptions").hidden && !page.$("#clockguardBlockOptions").hidden, "block options shown");
		assert(page.$("#clockguardStats").textContent.includes("策略=eperm"), "default deny_mode displayed in block mode");

		const einvalRadio = page.$('input[name="clockguardDenyMode"][value="einval"]');
		einvalRadio.checked = true;
		fireChange(page, einvalRadio);
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("拦截返回码已切换为 EINVAL"), "clockguard deny_mode hot switch");
		assert(page.$("#clockguardStats").textContent.includes("策略=einval"), "updated deny_mode displayed");

		page.$("#clockguardEnableInput").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("跨进程 CPU 时钟防护已停用"), "clockguard disable receipt");
		assert(!loaded && page.$("#clockguardStats").textContent.includes("已停用"), "clockguard returns to disabled state");

		// A hand-edited conf can diverge from the loaded module.  Changing only
		// the hide preference must not infer a disable intent and unload it.
		loaded = true;
		hidePath = "/sys/module/clockguard,/sys/module/pathmask";
		hideResolved = "1";
		conf[root + "clockguard.conf"] = "0";
		const applyBeforeDivergentToggle = applyCalls;
		page.$("#clockguardHideSysfsInput").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("ClockGuard sysfs 隐藏已关闭"), "divergent hide preference");
		assertEqual(applyCalls, applyBeforeDivergentToggle, "divergent hide toggle does not call apply-clockguard");
		assert(loaded, "divergent hide toggle leaves ClockGuard loaded");
		assertEqual(conf[root + "clockguard_hide_sysfs.conf"], "0", "divergent hide preference is still saved");

		// Paused PathMask with ClockGuard enabled and hide preference on must
		// report paused status in both the card and health diagnostics.
		conf[root + "clockguard_hide_sysfs.conf"] = "1";
		conf[root + "boot_state"] = "state=paused\nupdated=1792000000\ndetail=paused via WebUI";
		hidePath = "";
		hideResolved = "0";
		page.$("#refreshBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#clockguardHideStats").textContent.includes("已暂停；恢复 PathMask 隐藏后自动生效"), "paused hide status rendered");
		assert(page.$("#healthList").textContent.includes("ClockGuard sysfs 隐藏已随 PathMask 暂停"), "paused hide health warning rendered");
	} finally { await settle(page); page.close(); }
});

test("home overview cards reflect runtime guards and navigate to target panels", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "procguard.conf"]: "1",
		[root + "clockguard.conf"]: "1",
		[root + "clockguard_action_mode.conf"]: "freeze",
		[root + "write_op_policy.conf"]: "eacces",
	};
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("grep '^procguard '")) return { stdout: "procguard 4096 0 - Live" };
				if (command.includes("/sys/module/procguard/parameters/blocked_hits")) return { stdout: "7" };
				if (command.includes("grep '^clockguard '")) return { stdout: "clockguard 4096 0 - Live" };
				if (command.includes("/sys/module/clockguard/parameters/action_mode")) return { stdout: "freeze" };
				if (command.includes("/sys/module/clockguard/parameters/frozen_hits")) return { stdout: "42" };
				if (command.includes("/sys/module/clockguard/parameters/frozen_slots")) return { stdout: "3" };
			},
		},
	}));
	try {
		assert(page.$("#homeProcguardDetail").textContent.includes("已拦截 7 次"), "home procguard hit count rendered");
		assertEqual(page.$("#homeClockguardPill").textContent, "精准冻结", "home clockguard freeze badge rendered");
		assert(page.$("#homeClockguardDetail").textContent.includes("已冻结 42 次"), "home clockguard freeze hits rendered");
		assertEqual(page.$("#homeWritePolicyPill").textContent, "伪装不存在", "home write policy badge rendered");
		assert(page.$("#homeHealthBadge").textContent.length > 0, "home health badge rendered");

		page.$("#homeClockguardRow").click();
		assert(page.$("#procguardPanel").classList.contains("active"), "clicking clockguard card opens procguard tab");
		page.$("#dock-home").click();
		page.$("#homeQuickLogsBtn").click();
		assert(page.$("#logsPanel").classList.contains("active"), "quick logs action opens logs tab");
	} finally { await settle(page); page.close(); }
});

test("whitelist diagnostics and rows honor the active UID set", async () => {
	const root = "/data/adb/pathmask/";
	const conf = { [root + "scope_mode.conf"]: "deny", [root + "rule_mode.conf"]: "allow", [root + "boot_state"]: "state=loaded\nrule_mode=allow" };
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("--- basic ---")) return { stdout: resolveCommand(command)
			.replace("scope_mode=deny", "scope_mode=allow").replace("deny_uids=10123,10124,10125", "deny_uids=0,1000,2000") };
		if (command.includes("/parameters/scope_mode")) return { stdout: "allow" };
		if (command.includes("/parameters/deny_uids")) return { stdout: "0,1000,2000" };
	} } }));
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "whitelist diagnostic");
		assert(!page.pm().lastSnapshot.facts.stale.scope && !page.pm().lastSnapshot.facts.stale.denyUids, "a dormant config is not a stale running scope");
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".allowAppRow").length === 3, "manual whitelist");
		page.$("#showSystemInput").click();
		await waitFor(page, () => page.$$(".allowAppRow").length === 5, "system rows");
		const row = page.$$(".allowAppRow").find(r => r.textContent.includes("com.android.settings"));
		assert(!row.querySelector('[role="switch"]').checked, "system app is not manually selected");
		assertEqual(row.querySelector(".runtimeExemption").textContent, "共享路径：运行中已豁免", "actual UID state is displayed");
	} finally { await settle(page); page.close(); }
});

test("blacklist diagnosis uses stored profiles instead of dormant shared paths", async () => {
	const root = "/data/adb/pathmask/";
	const conf = { [root + "rule_mode.conf"]: "deny", [root + "target_path.conf"]: "dormant invalid path", [root + "boot_state"]: "state=loaded\nrule_mode=deny" };
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("/parameters/app_profiles")) return { stdout: "12345 1" };
		if (command.includes("--check-app-profiles")) return { stdout: "" };
	} } }));
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "blacklist diagnostic");
		assertEqual(page.pm().lastSnapshot.facts.confTargetCount, 0, "dormant paths not counted");
		assertEqual(page.pm().lastSnapshot.facts.appPathCount, 1, "path count comes from the kernel receipt");
		page.$('#homePanel input[value="global"]').click();
		page.$("#dock-settings").click(); page.$("#tab-diagnosis").click(); page.$("#validateConfigBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent === "配置校验通过", "stored profile validation");
		assert(page.stub.calls.some(c => c.includes("--check-app-profiles '/data/adb/pathmask/app_profiles.conf'")), "saved mode wins over preview");
	} finally { await settle(page); page.close(); }
});

test("the glass Dock reuses production pages and keeps the current settings subpage", async () => {
	const fullscreen = [];
	const page = await bootReady(await bootPage({ fullScreen: value => fullscreen.push(value) }));
	try {
		assertEqual(fullscreen.join(","), "true", "requests edge-to-edge in KernelSU");
		assert(page.document.documentElement.classList.contains("no-svg-backdrop"), "non-Chromium picks the glass fallback");
		assertEqual(page.$$("#mainDock .liquidDockItem").length, 3, "three real Dock items");
		assertEqual(page.$$("#mainDock .liquidPill").length, 1, "one glass indicator");
		assert(page.$("#homePanel").classList.contains("active"), "home is initial");
		assert(!page.$(".actions").hidden, "home shows topbar quick actions");
		page.$("#dock-apps").click();
		assert(page.$("#appsPanel").classList.contains("active"), "apps opens the installed-app directory");
		assert(!page.$(".actions").hidden, "directory keeps topbar quick actions visible");
		assert(!page.$("#openLegacyRulesBtn"), "legacy rules entry is removed from Settings");
		page.$("#dock-home").click();
		page.$('#homePanel input[name="scope"][value="global"]').click();
		page.$("#dock-apps").click();
		assert(page.$("#configPanel").classList.contains("active"), "global opens the shared path editor");
		assert(!page.$(".actions").hidden, "editing keeps save and reload available");
		page.$("#dock-settings").click();
		assert(page.$("#generalPanel").classList.contains("active"), "settings opens general");
		assert(!page.$(".actions").hidden, "settings keeps topbar quick actions visible");
		page.$("#tab-logs").click();
		assert(!page.$(".actions").hidden, "settings subpages keep topbar quick actions visible");
		assertEqual(page.$('#mainDock [aria-current="page"]').id, "dock-settings", "subpage preserves Dock selection");
		page.$("#dock-home").click();
		assert(page.$("#settingsShell").hidden, "leaving settings hides its contents");
		page.$("#dock-settings").click();
		assert(page.$("#logsPanel").classList.contains("active"), "settings returns to the last subpage");
	} finally {
		await settle(page);
		page.close();
	}
});

test("the installed app directory keeps per-app drafts isolated and never applies them", async () => {
	const page = await bootReady(await bootPage());
	try {
		const search = value => {
			const input = page.$("#directorySearch");
			input.value = value;
			input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
		};
		const paths = () => page.$$("#draftPathList code").map(node => node.textContent);
		const add = path => {
			page.$("#draftPathInput").value = path;
			page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		};
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "directory native reader");
		const shellCalls = page.stub.calls.length;
		search("10123");
		assertEqual(page.$$(".directoryRow").length, 1, "search by UID");
		assert(page.$(".directoryRow img").src.startsWith("ksu://icon/"), "use the manager icon URI");
		page.$(".directoryRow").click();
		assert(page.$("#appDetailPanel").classList.contains("active"), "opens app details");
		assert(page.$(".actions").hidden, "legacy application commands remain hidden in the draft editor");
		add("relative");
		assertEqual(page.$("#draftPathInput").getAttribute("aria-invalid"), "true", "refuses relative paths");
		const sample = "/data/local/tmp/draft-<example>";
		add(sample);
		add(sample);
		assertEqual(JSON.stringify(paths()), JSON.stringify([sample]), "retains a single literal path");
		assert(!page.$("#draftPathList example"), "path text is not HTML");
		page.$("#draftEnabled").click();
		page.$("#draftDirectoryFilter").click();
		page.$("#saveAppDraftBtn").click();
		assertEqual(page.$("#draftSaveState").textContent, "已保存草稿（未应用）", "marks the draft accurately");
		page.$("#directoryBackBtn").click();
		assertEqual(page.$("#directorySearch").value, "10123", "return preserves search");
		assert(page.$(".directoryRow .directoryBadge"), "row marks the draft");
		search("10124");
		page.$(".directoryRow").click();
		assertEqual(paths().length, 0, "other app does not inherit a path");
		assert(!page.$("#draftEnabled").checked && !page.$("#draftDirectoryFilter").checked, "other app does not inherit switches");
		page.$("#directoryBackBtn").click();
		search("10123");
		page.$(".directoryRow").click();
		assertEqual(JSON.stringify(paths()), JSON.stringify([sample]), "draft survives page changes");
		assert(page.$("#draftDirectoryFilter").checked, "restores draft feature");
		assertEqual(page.stub.calls.slice(shellCalls).filter((c) => !c.includes("#PM_PROFILE_PROBE")).length, 0, "draft flow performs no write or list shell calls");
		page.$("#directoryBackBtn").click();
		search("1000");
		assertEqual(page.$$(".directoryRow").length, 0, "system apps are hidden by default");
		page.$("#directorySystemInput").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 1, "include system apps");
		assertEqual(page.stub.calls.slice(shellCalls).filter((c) => !c.includes("#PM_PROFILE_PROBE")).length, 0, "native reader needs no shell fallback");
	} finally {
		await settle(page);
		page.close();
	}
});

test("settings completely removes the legacy rules editor", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length >= 2, "app directory without backup panel");
		assert(!page.$('#appsPanel .directoryCompatibility, #previewLegacyMigrationBtn, #importAppDraftsBtn, #exportAppDraftsBtn'),
			"blacklist does not mount any backup or upgrade controls");
		assert(page.$("#directorySearch") && page.$("#applyProfilesBtn"), "search and applying drafts remain available");
		page.$("#dock-settings").click();
		assert(!page.$("#openLegacyRulesBtn") && !page.$("#legacyRulesBar") && !page.$("#legacyRulesStatus"),
			"legacy rules UI is fully retired");
	} finally {
		await settle(page);
		page.close();
	}
});

test("missing draft assets surface an error without reviving legacy rules", async () => {
	const page = await bootReady(await bootPage({ withoutDraftCodec: true }));
	try {
		page.$("#dock-apps").click();
		assert(page.$("#appsPanel").classList.contains("active"), "stays on the per-app panel instead of legacy editor");
		assert(page.$("#directoryStatus").textContent.includes("新版配置资源未能加载"), "explains missing assets");
		assertEqual(page.$("#dock-apps").getAttribute("aria-controls"), "appsPanel", "navigation targets appsPanel");
		assertEqual(page.thrown.length, 0, "optional assets did not cause any script error");
	} finally {
		await settle(page);
		page.close();
	}
});

test("home renders and dismisses the automatic v2 upgrade migration notice including capped apps", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "rule_mode.conf"]: "deny",
		[root + "boot_state"]: "state=loaded\nrule_mode=deny",
		[root + "v2_migration_report"]: [
			"PATHMASK_MIGRATION path /dev/cpuset/scene-daemon",
			"PATHMASK_MIGRATION skip-dynamic dir:/dev/???/scene_mode_category",
			"PATHMASK_MIGRATION app-new 0 com.chunqiunativecheck 1",
			"PATHMASK_MIGRATION app-capped 0 luna.safe.luna 1",
			"PATHMASK_MIGRATION active 1",
		].join("\n"),
	};
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("/parameters/app_profiles")) return { stdout: "1792000000 1" };
	} } }));
	try {
		assertEqual(page.$("#migrationNoticePanel").hidden, false, "migration banner is visible on Home");
		assert(page.$("#migrationNoticeSummary").textContent.includes("1 条共享路径迁移到 1 个应用"), "shows migrated counts");
		assert(page.$("#migrationNoticeSummary").textContent.includes("1 个应用因超过 256 条路径上限已停用保留"), "shows capped apps");
		assert(page.$("#migrationNoticeDetail").textContent.includes("luna.safe.luna")
			&& page.$("#migrationNoticeDetail").textContent.includes("scene_mode_category"), "lists capped app and dynamic path");

		// Language switch translates the migration banner live.
		page.$('.langOption[data-lang="en"]').click();
		await sleep(20);
		assert(page.$("#migrationNoticeSummary").textContent.includes("256-path limit"), "banner re-translates to English");

		page.$("#dismissMigrationBtn").click();
		await waitFor(page, () => page.$("#migrationNoticePanel").hidden === true, "banner hides after dismiss");
		assert(page.stub.calls.some(c => c.includes("rm -f '/data/adb/pathmask/v2_migration_report'")), "dismiss removes the report file");
	} finally {
		await settle(page);
		page.close();
	}
});

function profileBridge({ initial = null, noReceipt = false } = {}) {
	return {
		conf: { "/data/adb/pathmask/rule_mode.conf": "deny" },
		respond(command) {
			if (command.includes("profile_snapshot || exit 22")) {
				return { stdout: initial === null ? "missing\n" : "a".repeat(64) + "\n" + Buffer.from(initial).toString("base64") };
			}
			if (command.includes("mktemp -d '/data/adb/pathmask/.profile-write.XXXXXX'")) {
				return { stdout: "/data/adb/pathmask/.profile-write.mock00\n" };
			}
			const acknowledgment = /PATHMASK_APP_PROFILES_OK \$request (\d+)/.exec(command);
			if (acknowledgment) {
				return noReceipt ? { errno: 27, stderr: "No kernel confirmation" }
					: { stdout: "PATHMASK_APP_PROFILES_OK 12345 " + acknowledgment[1] + "\n" };
			}
		},
	};
}

async function saveNewProfile(page) {
	page.$("#dock-apps").click();
	await waitFor(page, () => page.$$(".directoryRow").length === 3, "directory");
	const target = page.$$("#directoryList .directoryRow").find(row => !row.querySelector(".directoryBadge"))
		|| page.$("#directoryList .directoryRow");
	target.click();
	const pkg = page.$("#detailAppPackage").textContent;
	const path = "/data/local/tmp/new-profile";
	const input = page.$("#draftPathInput");
	input.value = path;
	page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
	page.$("#draftEnabled").click();
	page.$("#draftDirectoryFilter").click();
	page.$("#saveAppDraftBtn").click();
	page.$("#directoryBackBtn").click();
	return { pkg, path };
}

test("confirmed profile changes preserve existing profiles across sessions", async () => {
	const initial = "app 0 luna.safe.luna 1 0\npath /data/local/tmp/existing-profile\n";
	const page = await bootReady(await bootPage({ stub: profileBridge({ initial }) }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "existing profiles loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		assertEqual(page.$("#draftPathList code").textContent, "/data/local/tmp/existing-profile", "restores existing paths");
		assert(page.$("#draftEnabled").checked, "restores the existing enable switch");
		page.$("#directoryBackBtn").click();
		const { pkg, path } = await saveNewProfile(page);
		const before = page.stub.calls.length;
		page.$("#applyProfilesBtn").click();
		assertEqual(page.stub.calls.length, before, "first click does not touch the device");
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("内核已确认 2"), "commit confirmation");
		const writes = page.stub.calls.filter(command => command.includes(">> '/data/adb/pathmask/.profile-write.mock00/candidate'"));
		assert(writes.some(command => command.includes("app 0 " + pkg + " 1 1") && command.includes(path)), "updated app was staged");
		assert(writes.some(command => command.includes("/data/local/tmp/existing-profile")), "unmodified profile was preserved");
		const commit = page.stub.calls.find(command => command.includes("PATHMASK_APP_PROFILES_OK $request"));
		assert(commit.includes("--check-app-profiles") && commit.indexOf("grep -Fxq") < commit.indexOf('mv "$candidate" "$cfg"'), "confirmation gates replacement");
	} finally { await settle(page); page.close(); }
});

test("migrated and refreshed profiles replace a previously cached empty directory", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {};
	let onDisk = null;
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("profile_snapshot || exit 22")) {
			return { stdout: onDisk === null ? "missing\n" : "b".repeat(64) + "\n" + Buffer.from(onDisk).toString("base64") };
		}
		if (command.includes("/parameters/scope_mode")) return { stdout: conf[root + "rule_mode.conf"] || "deny" };
		if (command.includes("/parameters/app_profiles")) return { stdout: onDisk ? "1792000000 1" : "" };
		if (command.includes('export PATHMASK_RULE_MODE_REQUEST="$mode"')) {
			conf[root + "rule_mode.conf"] = "deny";
			conf[root + "boot_state"] = "state=loaded\nrule_mode=deny\n";
			onDisk = "app 0 com.chunqiunativecheck 1 1\npath /dev/cpuset/scene-daemon\n";
			return { stdout: [
				"PATHMASK_RULE_MODE_OK deny",
				"PATHMASK_RELOAD_OK active",
			].join("\n") };
		}
	} } }));
	try {
		// Visit the directory and an app detail first so both `stored` and
		// `editing` are populated while app_profiles.conf is still missing.
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "initial directory load");
		page.$(".directoryRow[data-directory-key='0:com.chunqiunativecheck']").click();
		assertEqual(page.$$("#draftPathList code").length, 0, "no paths before migration");
		page.$("#directoryBackBtn").click();

		page.$("#dock-home").click();
		page.$("#applyRuleModeBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#toast").textContent.includes("已应用「黑名单」模式"), "mode switch finished");

		page.$("#dock-apps").click();
		const migratedRow = page.$(".directoryRow[data-directory-key='0:com.chunqiunativecheck']");
		assert(migratedRow.textContent.includes("模块已有规则"), "migrated app shows stored badge without reopening WebUI");
		migratedRow.click();
		assert(page.$("#draftEnabled").checked, "migrated enable flag updates clean detail cache");
		assertEqual(page.$("#draftPathList code").textContent, "/dev/cpuset/scene-daemon", "migrated path appears in detail view");
		page.$("#directoryBackBtn").click();

		// Clicking directory Refresh must also re-read app_profiles.conf.
		onDisk += "app 0 luna.safe.luna 1 0\npath /data/local/tmp/external\n";
		page.$("#refreshDirectoryBtn").click();
		await waitFor(page, () => page.$(".directoryRow[data-directory-key='0:luna.safe.luna']")?.textContent.includes("模块已有规则"),
			"directory refresh reloads stored rules");
	} finally { await settle(page); page.close(); }
});

test("applying per-app profiles refreshes the home summary metrics", async () => {
	const root = "/data/adb/pathmask/";
	let loaded = false;
	const conf = {
		[root + "rule_mode.conf"]: "deny",
		[root + "boot_state"]: "state=skipped-empty-targets\nrule_mode=deny",
	};
	const page = await bootReady(await bootPage({ stub: { conf, respond(command) {
		if (command.includes("profile_snapshot || exit 22")) return { stdout: "missing\n" };
		if (command.includes("mktemp -d '/data/adb/pathmask/.profile-write.XXXXXX'")) {
			return { stdout: "/data/adb/pathmask/.profile-write.mock01\n" };
		}
		const acknowledgment = /PATHMASK_APP_PROFILES_OK \$request (\d+)/.exec(command);
		if (acknowledgment) {
			loaded = true;
			conf[root + "boot_state"] = "state=loaded\nrule_mode=deny";
			return { stdout: "PATHMASK_APP_PROFILES_OK 12345 " + acknowledgment[1] + "\n" };
		}
		if (command.includes("/parameters/app_profiles")) return { stdout: loaded ? "12345 1" : "" };
		if (command.includes("/parameters/scope_mode")) return { stdout: loaded ? "deny" : "" };
		if (!loaded && (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules"))) return { stdout: "" };
	} } }));
	try {
		assertEqual(page.$("#moduleState").textContent, "未加载", "empty blacklist starts unloaded");
		assertEqual(page.$("#targetCount").textContent, "0", "zero active paths initially");
		assert(page.$("#ruleModeStatus").textContent.includes("没有启用的应用路径"), "empty blacklist status shown");

		await saveNewProfile(page);
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#profileApplyState").textContent.includes("内核已确认 1"),
			"profile apply confirmation");

		assertEqual(page.$("#moduleState").textContent, "已加载", "home module state updates after profile apply");
		assertEqual(page.$("#targetCount").textContent, "1", "home path count reflects kernel receipt");
		assert(page.$("#ruleModeStatus").textContent.includes("已保存模式：黑名单"), "home mode status updates without manual refresh");
	} finally { await settle(page); page.close(); }
});

test("profile apply fails visibly without a kernel acknowledgment", async () => {
	const page = await bootReady(await bootPage({ stub: profileBridge({ noReceipt: true }) }));
	try {
		await saveNewProfile(page);
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("应用失败"), "reject missing receipt");
		assert(!page.$("#applyProfilesBtn").disabled, "pending edits are retained");
	} finally { await settle(page); page.close(); }
});

test("profile codec rejects ambiguous and overlong paths", async () => {
	const page = await bootReady(await bootPage());
	try {
		const codec = page.window.PathMaskProfileDrafts;
		for (const path of ["/fixture/with,comma", "/fixture/with;semicolon", "/" + "测".repeat(85)]) {
			assert(!codec.validPath(path), "bad path rejected");
			const profile = "app 0 com.example.fixture 1 0\npath " + path + "\n";
			assert(codec.decodeRules(profile) === null, "invalid path in stored rule rejected");
		}
		assert(codec.validPath("/" + "a".repeat(254)), "255 bytes accepted");
		const orphan = codec.decodeRulesReport("path /fixture");
		assert(orphan.profiles?.size === 0 && orphan.warnings.length === 1 && orphan.warnings[0].line === 1
			&& orphan.warnings[0].reason === "path without a preceding app/uid line", "orphan path is ignored with a warning");
		assert(codec.decodeRules("path relative") === null, "malformed orphan path still rejects");
		const bad = codec.decodeRulesReport("app 0 com.example.fixture 1 0\n# note\npath /a,b\n");
		assert(bad.profiles === null && bad.error.line === 3 && bad.error.reason === "invalid path" && bad.error.text === "path /a,b",
			"rejection names line, reason and content");
		const profiles = codec.decodeRules("app 0 com.example.fixture 1 0\npath /fixture/owner\napp 10 com.example.fixture 0 1\npath /fixture/work\nuid 99910234 1 1\npath /fixture/dual\n");
		assert(profiles?.has("0:com.example.fixture") && profiles.has("10:com.example.fixture") && profiles.has("uid:99910234"),
			"Android users and manual UIDs remain distinct");
		const encoded = codec.encodeRules(profiles);
		assert(encoded && encoded.text.includes("uid 99910234 1 1\npath /fixture/dual\n") && encoded.pathCount === 2,
			"codec round-trips manual UID rules");
		for (const badUid of ["0", "1000", "2000", "9999", "20000", "99000", "010123", "2147483648"]) {
			assert(codec.validAppUid(badUid) === null, "reject non-ordinary UID " + badUid);
			assert(codec.decodeRules("uid " + badUid + " 1 1\npath /fixture/a\n") === null, "reject invalid stored uid " + badUid);
		}
		assertEqual(codec.validAppUid("10519"), 10519, "ordinary user-0 UID accepted");
		assertEqual(codec.validAppUid("99910234"), 99910234, "ordinary multi-user UID accepted");
	} finally { await settle(page); page.close(); }
});

test("manual blacklist UID rules can be added, applied with deduplicated receipt, and removed", async () => {
	const root = "/data/adb/pathmask/";
	const initial = "app 0 com.chunqiunativecheck 1 0\npath /data/local/tmp/shared\n";
	let onDisk = initial;
	const stagedChunks = [];
	const page = await bootReady(await bootPage({ stub: {
		conf: {
			[root + "rule_mode.conf"]: "deny",
			[root + "boot_state"]: "state=loaded\nrule_mode=deny",
		},
		respond(command) {
			if (command.includes("profile_snapshot || exit 22")) {
				return { stdout: "a".repeat(64) + "\n" + Buffer.from(onDisk).toString("base64") };
			}
			if (command.includes("mktemp -d '/data/adb/pathmask/.profile-write.XXXXXX'")) {
				stagedChunks.length = 0;
				return { stdout: "/data/adb/pathmask/.profile-write.uid001\n" };
			}
			if (command.includes(">> '/data/adb/pathmask/.profile-write.uid001/candidate'")) {
				stagedChunks.push(command);
				return { stdout: "" };
			}
			if (command.includes("PATHMASK_APP_PROFILES_OK $request")) {
				// Simulate deduplication (2 raw paths -> 1 kernel path) when app+uid overlap,
				// or exact 1 path after manual UID deletion.
				const committed = /grep -Fxq "PATHMASK_APP_PROFILES_OK \$request (\d+)"/.exec(command)?.[1] || "1";
				return { stdout: "PATHMASK_APP_PROFILES_OK 12345 " + committed + "\n" };
			}
		},
	} }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");

		// Reject non-ordinary UIDs such as 2000 (shell).
		page.$("#manualUidInput").value = "2000";
		page.$("#manualUidForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		assert(!page.$("#manualUidError").hidden, "non-ordinary UID shows validation error");
		assert(page.$("#appsPanel").classList.contains("active"), "stays on list on invalid UID");

		// Add ordinary multi-user/shared UID 99910234 -> opens detail editor.
		page.$("#manualUidInput").value = "99910234";
		page.$("#manualUidForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		assert(page.$("#appDetailPanel").classList.contains("active"), "valid UID opens detail editor");
		assertEqual(page.$("#detailAppName").textContent, "UID 99910234", "detail title shows UID");

		page.$("#draftEnabled").checked = true;
		fireChange(page, page.$("#draftEnabled"));
		page.$("#draftDirectoryFilter").checked = true;
		fireChange(page, page.$("#draftDirectoryFilter"));
		page.$("#draftPathInput").value = "/data/local/tmp/shared";
		page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		page.$("#saveAppDraftBtn").click();
		page.$("#directoryBackBtn").click();

		assertEqual(page.$$("#manualUidList .directoryRow").length, 1, "manual UID row rendered");
		assertEqual(page.$("#manualUidCount").textContent, "1", "manual UID badge count updated");

		// Removing a session-only UID leaves no row to focus; focus must not
		// land on the UID text input (that pops up the soft keyboard on phones).
		page.$("#manualUidInput").value = "99910235";
		page.$("#manualUidForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		assertEqual(page.$("#detailAppName").textContent, "UID 99910235", "second UID opens its editor");
		page.$("#removeManualUidBtn").click();
		await waitFor(page, () => page.$("#confirmModal").contains(page.window.document.activeElement), "session-only removal confirmation opens");
		page.$$("#confirmModalActions button").find(b => b.textContent === "删除").click();
		await waitFor(page, () => page.$("#appsPanel").classList.contains("active"), "back on the list after discarding");
		assert(page.$("#toast").textContent.includes("已删除 UID 99910235 的草稿"), "discard toast shown");
		assertEqual(page.$$("#manualUidList .directoryRow").length, 1, "discarded UID leaves the list");
		assert(page.window.document.activeElement !== page.$("#manualUidInput"), "focus avoids the UID input");
		assertEqual(page.window.document.activeElement, page.$("#blacklistUidPanel summary"), "focus lands on the section summary");

		// Apply to module (accepts deduplicated receipt count <= encoded pathCount).
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("内核已确认 1"), "manual UID applied");
		assert(stagedChunks.some(c => c.includes("uid 99910234 1 1") && c.includes("/data/local/tmp/shared")),
			"staged config includes manual uid rule");
		onDisk = initial + "uid 99910234 1 1\npath /data/local/tmp/shared\n";

		// Remove manual UID rule and apply again -> prunes uid block from staged config.
		page.$("#manualUidList .directoryRow").click();
		assert(!page.$("#removeManualUidBtn").hidden, "remove button visible for manual UID");
		page.$("#removeManualUidBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "removal asks for confirmation");
		assert(page.$("#confirmModalMessage").textContent.includes("应用到模块"), "confirmation explains removal needs Apply");
		page.$$("#confirmModalActions button").find(b => b.textContent === "取消").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === true, "cancel closes the confirmation");
		assert(page.$("#appDetailPanel").classList.contains("active"), "cancel stays on the UID detail");
		assert(page.$("#applyProfilesBtn").disabled, "cancel stages no removal draft");

		page.$("#removeManualUidBtn").click();
		await waitFor(page, () => page.$("#confirmModal").contains(page.window.document.activeElement), "removal confirmation reopens with focus");
		page.$$("#confirmModalActions button").find(b => b.textContent === "删除").click();
		await waitFor(page, () => page.$("#appsPanel").classList.contains("active"), "returns to list after marking UID for removal");
		const pendingRow = page.$("#manualUidList .directoryRow");
		assert(pendingRow.textContent.includes("待删除"), "shows pending removal badge");
		assert(pendingRow.classList.contains("pendingRemoval"), "pending removal row is styled");
		assert(page.$("#blacklistUidPanel").open, "manual UID section is expanded to show the change");
		assertEqual(page.window.document.activeElement, pendingRow, "focus lands on the pending row");
		assert(page.$("#toast").textContent.includes("UID 99910234 已标记为待删除"), "removal toast shown");
		assert(!page.$("#applyProfilesBtn").disabled, "apply button picks up the removal draft");

		// Undo restores the applied rule (no draft), then remove again for real.
		page.$("#toast .toastAction").click();
		assert(page.$("#toast").textContent.includes("已恢复 UID 99910234"), "undo toast shown");
		assert(!page.$("#manualUidList .directoryRow").textContent.includes("待删除"), "undo clears the pending badge");
		assert(page.$("#applyProfilesBtn").disabled, "undo leaves nothing to apply");
		page.$("#manualUidList .directoryRow").click();
		page.$("#removeManualUidBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "removal confirmation opens again");
		page.$$("#confirmModalActions button").find(b => b.textContent === "删除").click();
		await waitFor(page, () => page.$("#appsPanel").classList.contains("active"), "back on the list");

		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$$("#manualUidList .directoryRow").length === 0, "manual UID removed after apply");
		assert(!stagedChunks.some(c => c.includes("uid 99910234")), "pruned uid rule from staged config");
	} finally { await settle(page); page.close(); }
});

test("batch-by-path editor adds and removes paths across multiple apps and manual UIDs", async () => {
	const existing = "app 0 com.chunqiunativecheck 1 1\npath /data/local/tmp/reused\n";
	const page = await bootReady(await bootPage({ stub: profileBridge({ initial: existing }) }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");

		page.$("#openBatchPathsBtn").click();
		assert(page.$("#batchPathsPanel").classList.contains("active"), "opens batch-by-path subpage");
		assert(!page.$("#batchExistingPathsWrap").hidden, "shows existing paths for quick reuse");

		// Tap existing path chip + add a new path.
		const chip = page.$("#batchExistingPaths .batchChip");
		assertEqual(chip.textContent, "/data/local/tmp/reused", "lists existing path chip");
		chip.click();
		assertEqual(page.$("#batchExistingPaths .batchChip").getAttribute("aria-pressed"), "true", "chip toggles selected");

		page.$("#batchPathInput").value = "/data/local/tmp/batch-new";
		page.$("#batchPathForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		assertEqual(page.$$("#batchPathList code").length, 2, "two paths staged in batch panel");

		// Select two apps and add an extra manual UID.
		const cb1 = page.$('input[data-batch-key="0:com.eltavine.duckdetector"]');
		const cb2 = page.$('input[data-batch-key="0:luna.safe.luna"]');
		cb1.checked = true; fireChange(page, cb1);
		cb2.checked = true; fireChange(page, cb2);
		page.$("#batchExtraUidsInput").value = "99910234";
		page.$("#batchExtraUidsInput").dispatchEvent(new page.window.Event("input", { bubbles: true }));
		assert(!page.$("#batchWriteDraftBtn").disabled, "write batch draft enabled");

		page.$("#batchWriteDraftBtn").click();
		assert(page.$("#appsPanel").classList.contains("active"), "returns to app list after batch write");
		assert(page.$("#profileApplyState").textContent.includes("已为 3 个目标写入 2 条路径草稿"), "announces batch summary");
		assertEqual(page.$$("#manualUidList .directoryRow").length, 1, "extra manual UID appears in manual UID list");
		assert(!page.$("#applyProfilesBtn").disabled, "apply button enabled for batch drafts");

		// Inspect one app to verify both paths, enabled, and filterDirectory were set.
		page.$('.directoryRow[data-directory-key="0:luna.safe.luna"]').click();
		assert(page.$("#draftEnabled").checked && page.$("#draftDirectoryFilter").checked, "batch enabled rule and directory filter");
		const paths = page.$$("#draftPathList code").map(n => n.textContent);
		assert(paths.includes("/data/local/tmp/reused") && paths.includes("/data/local/tmp/batch-new"), "both batch paths added");
		page.$("#directoryBackBtn").click();

		// Batch remove /data/local/tmp/batch-new from luna.safe.luna.
		page.$("#openBatchPathsBtn").click();
		page.$("#batchPathInput").value = "/data/local/tmp/batch-new";
		const removeRadio = page.$('input[name="batchAction"][value="remove"]');
		removeRadio.checked = true; fireChange(page, removeRadio);
		assert(page.$("#batchAddOptions").hidden, "add-only options hide in remove mode");
		const cbLuna = page.$('input[data-batch-key="0:luna.safe.luna"]');
		cbLuna.checked = true; fireChange(page, cbLuna);
		page.$("#batchWriteDraftBtn").click();
		assert(page.$("#profileApplyState").textContent.includes("已从 1 个目标移除 1 条路径草稿"), "announces batch removal");

		page.$('.directoryRow[data-directory-key="0:luna.safe.luna"]').click();
		const remaining = page.$$("#draftPathList code").map(n => n.textContent);
		assertEqual(remaining.length, 1, "removed path is gone while other path stays");
		assertEqual(remaining[0], "/data/local/tmp/reused", "unremoved path preserved");
	} finally { await settle(page); page.close(); }
});

test("directory pins enabled and saved apps to top and keeps position when disabling until refresh", async () => {
	// Alphabetical labels: Duck Detector < Luna < Native Check.
	// Native Check is enabled, Luna has a disabled saved rule, Duck Detector is unconfigured.
	const initial = [
		"app 0 com.chunqiunativecheck 1 1",
		"path /data/local/tmp/native",
		"app 0 luna.safe.luna 0 0",
		"path /data/local/tmp/luna",
		"",
	].join("\n");
	const page = await bootReady(await bootPage({ stub: profileBridge({ initial }) }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		const order = () => page.$$("#directoryList .directoryRow").map(row => row.dataset.directoryKey);
		assertEqual(JSON.stringify(order()), JSON.stringify([
			"0:com.chunqiunativecheck",
			"0:luna.safe.luna",
			"0:com.eltavine.duckdetector",
		]), "pins enabled first, then saved-disabled, then unconfigured alphabetically");

		// Disable and clear Native Check, save draft, and return to main list -> position must NOT jump.
		page.$('.directoryRow[data-directory-key="0:com.chunqiunativecheck"]').click();
		page.$("#draftEnabled").checked = false;
		fireChange(page, page.$("#draftEnabled"));
		page.$("#draftDirectoryFilter").checked = false;
		fireChange(page, page.$("#draftDirectoryFilter"));
		page.$("#draftPathList button").click();
		page.$("#saveAppDraftBtn").click();
		page.$("#directoryBackBtn").click();
		assertEqual(JSON.stringify(order()), JSON.stringify([
			"0:com.chunqiunativecheck",
			"0:luna.safe.luna",
			"0:com.eltavine.duckdetector",
		]), "cancelling config preserves row position on return to list");

		// Next explicit list refresh re-sorts according to updated enabled/saved state.
		page.$("#refreshDirectoryBtn").click();
		await waitFor(page, () => order()[0] === "0:luna.safe.luna", "refresh updates list order");
		assertEqual(JSON.stringify(order()), JSON.stringify([
			"0:luna.safe.luna",
			"0:com.eltavine.duckdetector",
			"0:com.chunqiunativecheck",
		]), "cleared Native Check moves back to alphabetical unconfigured order after refresh");
	} finally { await settle(page); page.close(); }
});

test("log tabs publish their state as toggle buttons", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#statusText").textContent === "诊断已生成", "diagnostic populates logs");
		assertEqual(page.$(".logTabs").getAttribute("role"), "group", "log tabs are a group, not a tablist");
		page.$('.logTab[data-log="kernel"]').click();
		assertEqual(page.$('.logTab[data-log="kernel"]').getAttribute("aria-pressed"), "true", "pressed state follows the visible log");
		assertEqual(page.$('.logTab[data-log="status"]').getAttribute("aria-pressed"), "false", "only one log tab is pressed");
		assert(page.$("#logOutput").value.includes("pathmask"), "kernel log rendered into the viewer");
	} finally {
		await settle(page);
		page.close();
	}
});

test("app list uses the native package API and shows app labels", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#loadAppsBtn").click();
		await waitFor(page, () => page.$$("#appList .appRow").length > 0, "app rows");
		assertEqual(page.$$("#appList .appRow").length, 3, "listPackages('user') returns the three user apps");
		const labels = page.$$("#appList .pkgName").map((n) => n.textContent);
		assert(labels.includes("Duck Detector"), `app labels should be rendered, got: ${labels.join(", ")}`);
		const pkgs = page.$$("#appList .pkgLabel").map((n) => n.textContent);
		assert(pkgs.includes("com.eltavine.duckdetector"), `package names should be rendered as sublabels, got: ${pkgs.join(", ")}`);
		assert(!page.stub.calls.some((c) => c.startsWith("pm list packages")),
			"the native package API should make the pm subprocess unnecessary");
		assert(page.$("#appListCount").textContent.includes("3"), "result count is announced");

		// 系统应用 must actually reload; it had no listener at all before.
		page.$("#showSystemInput").checked = true;
		fireChange(page, page.$("#showSystemInput"));
		await waitFor(page, () => page.$$("#appList .appRow").length === 5, "system apps included");
		assertEqual(page.$$("#appList .appRow").length, 5, "listPackages('all') adds the two system apps");
	} finally {
		await settle(page);
		page.close();
	}
});

test("ticking an app updates its row in place", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#loadAppsBtn").click();
		await waitFor(page, () => page.$$("#appList .appRow").length > 0, "app rows");
		const before = page.$$("#appList .appRow");
		const target = before[1];
		const box = target.querySelector('input[type="checkbox"]');
		box.checked = true;
		fireChange(page, box);
		await sleep(20);

		const after = page.$$("#appList .appRow");
		assert(after.includes(target), "the row the user ticked must still be the same node (no rebuild)");
		assertEqual(after.indexOf(target), 1, "the row must not be re-sorted away from the pointer");
		assert(target.classList.contains("selected"), "row reflects the new selection");
		assertEqual(before.length, after.length, "no rows added or dropped by a toggle");
		assert(page.pm().lastSnapshot !== undefined, "state still reachable after toggle");
	} finally {
		await settle(page);
		page.close();
	}
});

test("search filters on package name, app label and uid", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#loadAppsBtn").click();
		await waitFor(page, () => page.$$("#appList .appRow").length > 0, "app rows");
		const search = async (term, expected) => {
			page.$("#searchInput").value = term;
			page.$("#searchInput").dispatchEvent(new page.window.Event("input", { bubbles: true }));
			await sleep(20);
			assertEqual(page.$$("#appList .appRow").length, expected, `search "${term}"`);
		};
		await search("duckdetector", 1);
		await search("Luna", 1);          // matches the app label, not the package
		await search("10123", 1);         // matches the uid column
		await search("", 3);
	} finally {
		await settle(page);
		page.close();
	}
});

test("modals trap focus and give it back on close", async () => {
	const page = await bootReady(await bootPage());
	try {
		const donateBtn = page.$("#donateBtn");
		donateBtn.focus();
		donateBtn.click();
		await sleep(20);
		assertEqual(page.$("#donateModal").hidden, false, "donate modal opens");
		assertEqual(page.document.activeElement, page.$('#donateModal [data-modal-close="donateModal"].iconButton'),
			"focus moves into the dialog");

		key(page, page.document.body, "Escape");
		assertEqual(page.$("#donateModal").hidden, true, "Escape closes the modal");
		assertEqual(page.document.activeElement, donateBtn, "focus returns to the control that opened it");

		// The history dialog has several focusable elements, so it can
		// actually exercise the wrap.
		page.$("#historyBtn").click();
		await waitFor(page, () => page.$("#historyModal").hidden === false, "history modal");
		await sleep(20);
		const focusable = page.$$("#historyModal a[href], #historyModal button:not([disabled]), #historyModal textarea:not([disabled]), #historyModal [tabindex]:not([tabindex='-1'])");
		assert(focusable.length >= 3, `expected several focusable elements, found ${focusable.length}`);
		const first = focusable[0];
		const last = focusable[focusable.length - 1];
		last.focus();
		const forward = key(page, last, "Tab");
		assert(forward.defaultPrevented, "Tab at the end of the dialog is trapped");
		assertEqual(page.document.activeElement, first, "Tab wraps to the first element");
		first.focus();
		const back = key(page, first, "Tab", { shiftKey: true });
		assert(back.defaultPrevented, "Shift+Tab at the start of the dialog is trapped");
		assertEqual(page.document.activeElement, last, "Shift+Tab wraps to the last element");
	} finally {
		await settle(page);
		page.close();
	}
});

test("toast is a live region so feedback is announced", async () => {
	const page = await bootReady(await bootPage());
	try {
		assertEqual(page.$("#toast").getAttribute("role"), "status", "toast role");
		assertEqual(page.$("#toast").getAttribute("aria-live"), "polite", "toast aria-live");
	} finally {
		await settle(page);
		page.close();
	}
});

test("switching language translates markup and already-rendered text", async () => {
	const page = await bootReady(await bootPage());
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && page.$("#verdictBox").hidden === false, "diagnostic renders verdict");
		page.$("#dock-settings").click();
		page.$('.langOption[data-lang="en"]').click();
		await sleep(30);
		assertEqual(page.document.documentElement.lang, "en", "<html lang> follows the switch");
		assertEqual(page.$("#saveBtn").textContent.trim(), "Save", "static button translated");
		assertEqual(page.$("#saveBtn").getAttribute("title"), "Save config", "static button title translated");
		assertEqual(page.$("#moduleState").textContent, "Loaded", "summary card translated");
		assertEqual(page.$("#tab-general").getAttribute("aria-selected"), "true", "tab state survives the switch");
		// The verdict box is built from JS strings; before the fix it was
		// simply not re-rendered on a language switch.
		assert(/running|PathMask/i.test(page.$("#verdictBox").textContent),
			`verdict should be re-translated, got: ${page.$("#verdictBox").textContent.slice(0, 80)}`);
		assert(!/[一-鿿]/.test(page.$("#verdictBox").textContent),
			"no Chinese left in the verdict box after switching to English");

		// Switching back must restore the original Chinese markup exactly,
		// including the inline <code> inside hints.
		page.$('.langOption[data-lang="zh"]').click();
		await sleep(30);
		assertEqual(page.$("#saveBtn").textContent.trim(), "保存", "switching back restores Chinese");
		assertEqual(page.$("#saveBtn").getAttribute("title"), "保存配置", "switching back restores Chinese title");
		assert(page.$(".switchRow .hint code") !== null, "inline <code> in a hint survives the round trip");
		assertEqual(page.$("#moduleState").textContent, "已加载", "dynamic text restored");
	} finally {
		await settle(page);
		page.close();
	}
});

test("write-policy toast is translated at call time, not frozen at load", async () => {
	const page = await bootReady(await bootPage());
	try {
		// Boot in Chinese, switch to English, then change the policy. The
		// label table used to be built with t() at module scope, so it
		// kept the boot language for the rest of the page's life.
		page.$('.langOption[data-lang="en"]').click();
		await sleep(30);
		// The boot diagnostic leaves its own toast on screen for 4.2s, so
		// waiting for "toast visible" would match the wrong one. Clear it
		// and wait for the action's own message instead.
		page.$("#toast").hidden = true;
		const radio = page.$('input[name="writePolicy"][value="eacces"]');
		radio.checked = true;
		fireChange(page, radio);
		await waitFor(page, () => !page.$("#toast").hidden, "the write-policy toast");
		await waitFor(page, () => page.pm().busy === false, "the reload to finish");
		const toast = page.$("#toast").textContent;
		assert(toast.includes("Pretend it does not exist"),
			`toast should carry the English label, got: ${toast}`);
		assert(!/[一-鿿]/.test(toast), `toast should contain no Chinese, got: ${toast}`);
	} finally {
		await settle(page);
		page.close();
	}
});

test("an unanswered exec times out, releases the busy lock, and recovers", async () => {
	// The bridge callback is the only thing that can settle an exec, so a
	// command the manager never answers used to pin busy=true forever and
	// leave every action button disabled for the life of the page. Wedge
	// a conf read (readFile goes straight through execShell, unlike the
	// safeExec probes which swallow their own failures), then unwedge it
	// and confirm the page still works.
	const page = await bootPage({
		stub: { swallow: "cat '/data/adb/pathmask/target_path.conf'" },
		execTimeoutMs: 40,
	});
	try {
		assertEqual(page.pm().EXEC_TIMEOUT_MS, 40, "the harness override reached app.js");
		await waitFor(page, () => !page.$("#toast").hidden, "the timeout to be reported");
		assert(/超时|timed out/.test(page.$("#toast").textContent),
			`toast should explain the timeout, got: ${page.$("#toast").textContent}`);
		await waitFor(page, () => page.pm().busy === false, "busy to be released");
		assertEqual(page.$("#saveBtn").disabled, true, "#saveBtn stays disabled on non-editor home page");
		for (const sel of ["#refreshBtn", "#reloadBtn", "#pauseBtn", "#runDiagnosticBtn"]) {
			assertEqual(page.$(sel).disabled, false, `${sel} must be usable again after a timeout`);
		}
		page.$("#dock-settings").click();
		assertEqual(page.$("#saveBtn").disabled, false, "#saveBtn is usable on general editor after timeout");
		page.$("#dock-home").click();
		assertEqual(page.stub.pending.length, 1, "exactly one command was left unanswered");

		// The abandoned command finishes late. The manager calls the
		// callback by name; that must land on a no-op, not raise a
		// ReferenceError that the error trap paints into #statusText.
		const late = page.stub.pending[0];
		assertEqual(typeof page.window[late], "function", "a late callback still has somewhere to land");
		const statusBefore = page.$("#statusText").textContent;
		page.window[late](0, "late output", "");
		assertEqual(page.window[late], undefined, "the no-op removes itself once called");
		assertEqual(page.$("#statusText").textContent, statusBefore, "a late answer must not touch the status line");

		// Unwedge: the same button must now complete normally.
		page.stub.state.swallow = null;
		page.$("#toast").hidden = true;
		page.$("#refreshBtn").click();
		await waitFor(page, () => page.$$("#pathList .pathRow").length === 3, "the page to recover");
		assertEqual(page.pm().busy, false, "not stuck busy after recovery");
	} finally {
		await settle(page);
		page.close();
	}
});

test("the app list falls back to pm when the native API is absent", async () => {
	const page = await bootReady(await bootPage({ stub: { withoutNativePackages: true } }));
	try {
		assertEqual(typeof page.window.ksu.listPackages, "undefined", "stub models an older manager");
		page.$("#loadAppsBtn").click();
		await waitFor(page, () => page.$$("#appList .appRow").length > 0, "app rows via the shell path");
		assert(page.stub.calls.some((c) => c.includes("pm list packages -U -3")),
			"the pm fallback should run");
		assertEqual(page.$$("#appList .pkgLabel").length, 0, "the shell path has no app labels");
	} finally {
		await settle(page);
		page.close();
	}
});

test("hide_dirents shows what service.sh will load the kernel with", async () => {
	// service.sh normalises this flag with `case 0|false|False|no|No) -> 0;
	// *) -> 1`. That is narrower than parseBoolish: "off" still loads with
	// hide_dirents=1. The toggle must show the value the kernel receives,
	// so it follows service.sh rather than the page's generic parser.
	const cases = [
		["0", false], ["false", false], ["False", false], ["no", false], ["No", false],
		["0\r\n", false], ["no\nignored", false],
		["1", true], ["", true], ["off", true], ["OFF", true], ["n", true], ["NO", true],
	];
	const page = await bootReady(await bootPage({
		stub: { conf: { "/data/adb/pathmask/rule_mode.conf": "global", "/data/adb/pathmask/global_hide_dirents.conf": "off" } },
	}));
	try {
		const { parseHideDirents } = page.pm();
		for (const [text, expected] of cases) {
			assertEqual(parseHideDirents(text), expected, `service.sh reads ${JSON.stringify(text)} as ${expected ? 1 : 0}`);
		}
		assertEqual(page.$("#hideDirentsInput").checked, true,
			"a hand-edited 'off' still loads with hide_dirents=1, so the toggle must stay on");
	} finally {
		await settle(page);
		page.close();
	}
	const offPage = await bootReady(await bootPage({
		stub: { conf: { "/data/adb/pathmask/rule_mode.conf": "global", "/data/adb/pathmask/global_hide_dirents.conf": "no" } },
	}));
	try {
		assertEqual(offPage.$("#hideDirentsInput").checked, false, "'no' is off in service.sh and in the toggle");
	} finally {
		await settle(offPage);
		offPage.close();
	}
});

test("the system-apps toggle snaps back when another action is running", async () => {
	// runAction() only toasts while busy, but by then the checkbox has
	// already flipped -- leaving it claiming a filter the list was not
	// loaded with.
	const page = await bootReady(await bootPage({ execTimeoutMs: 400 }));
	try {
		// Wedge only after boot, so the refresh below holds the lock.
		page.stub.state.swallow = "cat '/data/adb/pathmask/target_path.conf'";
		const toggle = page.$("#showSystemInput");
		const before = toggle.checked;
		page.$("#refreshBtn").click();
		await waitFor(page, () => page.pm().busy === true, "the refresh to hold the busy lock");
		const callsBefore = page.stub.calls.length;
		toggle.click();
		assertEqual(toggle.checked, before, "the toggle must not change while busy");
		assert(!page.stub.calls.slice(callsBefore).some((c) => c.includes("pm list packages")),
			"no app load while busy");
	} finally {
		await settle(page);
		page.close();
	}
});

test("blacklist wildcard and prefix rules validate and accept dynamic kernel receipts", async () => {
	const baseBridge = profileBridge();
	const conf = {
		...baseBridge.conf,
		"/data/adb/pathmask/boot_state": "state=loaded\nrule_mode=deny",
	};
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("#PM_PROFILE_PROBE")) {
					return { stdout: "GLOB_HIT\tdir:/dev/???/scene_mode_category\t2\nGLOB_EMPTY\t/data/local/tmp/nope_???/x\nOK\tany:g1:/data/local/tmp/ok\n" };
				}
				if (command.includes("PATHMASK_APP_PROFILES_OK $request")) {
					return { stdout: "PATHMASK_APP_PROFILES_OK 12345 0\n" };
				}
				return baseBridge.respond(command);
			},
		},
	}));
	try {
		const codec = page.window.PathMaskProfileDrafts;
		assert(codec.validPath("dir:/dev/???/scene_mode_category"), "accepts dir: + ??? wildcard");
		assert(codec.validPath("any:grp_1:dir:/dev/???/scene"), "accepts any:<group>:dir: + ???");
		assert(!codec.validPath("dir:any:grp_1:/dev/???/scene"), "rejects reversed prefix order");
		assert(!codec.validPath("dir:/top"), "rejects dir:/top collapsing to root");

		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "directory rows");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		const add = path => {
			page.$("#draftPathInput").value = path;
			page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		};
		add("dir:/dev/???/scene_mode_category");
		add("/data/local/tmp/nope_???/x");
		add("any:g1:/data/local/tmp/ok");
		page.$("#draftEnabled").click();
		await waitFor(page, () => page.$$("#draftPathList .pathProbeBadge").length === 3, "probe pills rendered");
		const pills = page.$$("#draftPathList .pathProbeBadge").map(n => n.textContent);
		assertEqual(JSON.stringify(pills), JSON.stringify(["匹配 2 项", "暂未匹配", "存在"]), "shows glob/empty/ok probe pills");

		page.$("#directoryBackBtn").click();
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("内核已确认 0"), "accepts dynamic 0-target receipt");
	} finally {
		await settle(page);
		page.close();
	}
});

function applyShellConfWrite(command, conf, stagedRef) {
	if (command.includes("mktemp -d '/data/adb/pathmask/.profile-write.XXXXXX'")) {
		stagedRef.value = "";
		return { stdout: "/data/adb/pathmask/.profile-write.mock00\n" };
	}
	if (command.includes(">> '/data/adb/pathmask/.profile-write.mock00/candidate'")) {
		const m = /printf '%s' '([\s\S]*)' >> '\/data\/adb\/pathmask\/\.profile-write\.mock00\/candidate'/.exec(command);
		if (m) stagedRef.value += m[1].replace(/'\\''/g, "'");
		return { stdout: "" };
	}
	const trunc = /: > '([^']+)'$/.exec(command);
	if (trunc) {
		conf[trunc[1]] = "";
		return { stdout: "" };
	}
	const writeMatch = /; printf '%s\\n' (.+) > '([^']+)'$/.exec(command);
	if (writeMatch) {
		const vals = [];
		const re = /'((?:[^']|'\\'')*)'/g;
		let item;
		while ((item = re.exec(writeMatch[1])) !== null) {
			vals.push(item[1].replace(/'\\''/g, "'"));
		}
		conf[writeMatch[2]] = vals.join("\n") + "\n";
		return { stdout: "" };
	}
	return null;
}

test("auto-saving drafts update pending state on change and submit from topbar reload", async () => {
	const initial = "app 0 luna.safe.luna 1 0\npath /data/local/tmp/existing-profile\n";
	const baseBridge = profileBridge({ initial });
	const page = await bootReady(await bootPage({
		stub: {
			conf: baseBridge.conf,
			respond(command) {
				if (command.includes("#PM_PROFILE_PROBE")) return { stdout: "OK\t/data/local/tmp/existing-profile\nOK\t/data/local/tmp/auto-saved\n" };
				return baseBridge.respond(command);
			},
		},
	}));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "directory loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		assertEqual(page.$("#detailDraftBadge").hidden, true, "saved app without edits hides draft badge");
		assertEqual(page.$("#profileOptionsTitle").textContent, "应用功能", "saved app without edits hides draft heading suffix");
		page.$("#draftPathInput").value = "/data/local/tmp/auto-saved";
		page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		assertEqual(page.$("#draftSaveState").textContent, "有未保存的更改（离开此页时自动暂存）", "detail view marks fresh edits");
		assertEqual(page.$("#detailDraftBadge").hidden, false, "edited app shows draft badge");
		assertEqual(page.$("#profileOptionsTitle").textContent, "应用功能（草稿）", "edited app shows draft heading suffix");
		// Go back WITHOUT clicking #saveAppDraftBtn — 2-layer auto-sync must retain draft.
		page.$("#directoryBackBtn").click();
		assert(!page.$("#directoryPendingBanner").hidden, "pending banner appears automatically on back");
		assert(page.$("#reloadBtn").classList.contains("hasPendingDot"), "topbar reload button shows pending dot");

		// Test #discardDraftChangesBtn inside detail panel reverts to stored paths.
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		assertEqual(page.$$("#draftPathList code").map(n => n.textContent).length, 2, "auto-staged path persists");
		assertEqual(page.$("#draftSaveState").textContent, "已保存草稿（未应用）", "re-opened staged draft reads as saved");
		assert(page.$("#saveAppDraftBtn").disabled, "nothing new to save on re-open");
		assert(!page.$("#discardDraftChangesBtn").disabled, "staged draft can still be discarded");
		page.$("#discardDraftChangesBtn").click();
		assertEqual(page.$$("#draftPathList code").map(n => n.textContent).length, 1, "discard reverts to stored path");
		assert(page.$("#toast").textContent.includes("已撤销更改"), "discard confirms with a toast");
		assert(page.$("#discardDraftChangesBtn").disabled, "discard disables itself once clean");
		assertEqual(page.$("#draftSaveState").textContent, "已应用到模块", "clean stored rule reads as applied");
		assertEqual(page.$("#detailDraftBadge").hidden, true, "discard hides draft badge again");
		assertEqual(page.$("#profileOptionsTitle").textContent, "应用功能", "discard removes draft heading suffix");
		page.$("#directoryBackBtn").click();
		assert(page.$("#directoryPendingBanner").hidden, "pending banner clears after discard");
		assert(!page.$("#reloadBtn").classList.contains("hasPendingDot"), "pending dot clears after discard");

		// Re-add path, go back, and submit directly via topbar #reloadBtn (armed from #appsPanel).
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		page.$("#draftPathInput").value = "/data/local/tmp/auto-saved";
		page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		page.$("#directoryBackBtn").click();
		page.$("#reloadBtn").click();
		await waitFor(page, () => page.$("#directoryPendingBanner").hidden === true && page.$("#profileApplyState").textContent.includes("内核已确认"), "topbar reload applies pending drafts directly");
	} finally {
		await settle(page);
		page.close();
	}
});

test("save draft confirms with a toast and a saved state, and jumps to Apply", async () => {
	const initial = "app 0 luna.safe.luna 1 0\npath /data/local/tmp/existing-profile\n";
	const page = await bootReady(await bootPage({ stub: profileBridge({ initial }) }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "directory loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		assert(page.$("#saveAppDraftBtn").disabled, "save disabled without edits");
		assert(page.$("#discardDraftChangesBtn").disabled, "discard disabled without edits");
		assertEqual(page.$("#saveAppDraftBtn").textContent, "保存草稿", "clean rule keeps the save label");

		page.$("#draftDirectoryFilter").click();
		assert(!page.$("#saveAppDraftBtn").disabled, "edit enables save");
		assert(!page.$("#discardDraftChangesBtn").disabled, "edit enables discard");
		assertEqual(page.$("#draftSaveState").textContent, "有未保存的更改（离开此页时自动暂存）", "fresh edit is flagged unsaved");

		page.$("#toast").hidden = true;
		page.$("#saveAppDraftBtn").click();
		assert(!page.$("#toast").hidden, "save shows a toast");
		assert(page.$("#toast").textContent.includes("草稿已保存，需「应用到模块」后生效"), "toast explains Apply is still needed");
		assert(page.$("#saveAppDraftBtn").disabled, "save disables itself after saving");
		assertEqual(page.$("#saveAppDraftBtn").textContent, "已保存", "save shows a saved state");
		assertEqual(page.$("#draftSaveState").textContent, "已保存草稿（未应用）", "status reads saved, not applied");
		assert(!page.$("#applyProfilesBtn").disabled, "apply button already counts the draft");

		page.$("#draftDirectoryFilter").click();
		page.$("#draftDirectoryFilter").click();
		assertEqual(page.$("#draftSaveState").textContent, "已保存草稿（未应用）", "editing back to the saved value is not unsaved");
		page.$("#draftEnabled").click();
		assert(!page.$("#saveAppDraftBtn").disabled, "further edit re-enables save");
		assertEqual(page.$("#saveAppDraftBtn").textContent, "保存草稿", "save label returns on edit");
		page.$("#saveAppDraftBtn").click();

		const action = page.$("#toast .toastAction");
		assertEqual(action?.textContent, "去应用", "save toast offers a jump to Apply");
		action.click();
		assert(page.$("#appsPanel").classList.contains("active"), "jump returns to the list");
		assertEqual(page.window.document.activeElement, page.$("#applyProfilesBtn"), "focus lands on Apply");
		assert(!page.$("#directoryPendingBanner").hidden, "pending banner reflects the draft");
	} finally { await settle(page); page.close(); }
});

test("pre-apply missing literal path dialog supports prune, disable, and cancel", async () => {
	const baseBridge = profileBridge();
	const page = await bootReady(await bootPage({
		stub: {
			conf: baseBridge.conf,
			respond(command) {
				if (command.includes("#PM_PROFILE_PROBE")) {
					return { stdout: "MISS\t/data/local/tmp/missing-one\nOK\t/data/local/tmp/still-here\n" };
				}
				return baseBridge.respond(command);
			},
		},
	}));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length === 3, "directory loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		const add = path => {
			page.$("#draftPathInput").value = path;
			page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		};
		add("/data/local/tmp/missing-one");
		add("/data/local/tmp/still-here");
		page.$("#draftEnabled").click();
		page.$("#directoryBackBtn").click();

		// 1. Cancel preserves draft untouched.
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "confirm modal opens for missing literal path");
		const cancelBtn = page.$$("#confirmModalActions button").find(b => b.textContent.includes("取消"));
		cancelBtn.click();
		await waitFor(page, () => page.$("#confirmModal").hidden === true && page.$("#profileApplyState").textContent.includes("已取消应用"), "cancel keeps drafts");

		// 2. Prune drops missing path and commits the remaining valid path.
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "confirm modal opens again");
		const pruneBtn = page.$$("#confirmModalActions button").find(b => b.textContent.includes("跳过失效路径"));
		pruneBtn.click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("内核已确认 1"), "prune strips missing path and commits 1 path");
	} finally {
		await settle(page);
		page.close();
	}
});

test("reset confirmation modal backs up config and undo restores it", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "rule_mode.conf"]: "global",
		[root + "global_target_path.conf"]: "/data/local/tmp/before-reset\n",
		[root + "boot_state"]: "state=loaded\nrule_mode=global",
	};
	const backup = {};
	const stagedRef = { value: "" };
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes(".last-reset-backup") && command.includes("cp ")) {
					if (command.includes('for f in "$bdir"/*.conf')) {
						for (const [k, v] of Object.entries(backup)) conf[k] = v;
						for (const k of Object.keys(backup)) delete backup[k];
						return { stdout: "OK\n" };
					}
					for (const [k, v] of Object.entries(conf)) {
						if (k.endsWith(".conf")) backup[k] = v;
					}
					return { stdout: "" };
				}
				if (command.includes("[ -d ") && command.includes(".last-reset-backup") && command.includes("echo yes")) {
					return { stdout: Object.keys(backup).length ? "yes\n" : "" };
				}
				const written = applyShellConfWrite(command, conf, stagedRef);
				if (written) return written;
			},
		},
	}));
	try {
		assertEqual(page.$("#undoResetBtn").hidden, true, "undo button hidden initially");
		page.$("#dock-settings").click();
		page.$('.tab[data-tab="diagnosis"]').click();

		// Cancel leaves config intact.
		page.$("#resetDefaultsBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "reset modal opens");
		assert(page.$("#confirmModalMessage").textContent.includes("全局（1 条路径）"), "modal counts affected global paths");
		page.$$("#confirmModalActions button").find(b => b.textContent.includes("取消")).click();
		await waitFor(page, () => page.$("#confirmModal").hidden === true, "reset modal closes");
		assert(conf[root + "global_target_path.conf"].includes("before-reset"), "cancel preserves global targets");

		// Confirm creates backup and clears config, showing undo button.
		page.$("#resetDefaultsBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "reset modal reopens");
		page.$$("#confirmModalActions button").find(b => b.textContent.includes("确认恢复")).click();
		await waitFor(page, () => page.$("#toast").textContent.includes("已恢复默认配置"), "defaults restored");
		assertEqual(conf[root + "rule_mode.conf"].trim(), "deny", "reset defaults rule_mode to deny");
		assertEqual(conf[root + "global_target_path.conf"].trim(), "", "reset clears global targets");
		assertEqual(page.$("#undoResetBtn").hidden, false, "undo button becomes visible");

		// Undo restores prior files.
		page.$("#undoResetBtn").click();
		await waitFor(page, () => page.$("#toast").textContent.includes("已还原上次恢复前"), "undo toast shown");
		assertEqual(conf[root + "rule_mode.conf"].trim(), "global", "undo restores rule_mode");
		assert(conf[root + "global_target_path.conf"].includes("before-reset"), "undo restores global target path");
		assertEqual(page.$("#undoResetBtn").hidden, true, "undo button hides after restore");
	} finally {
		await settle(page);
		page.close();
	}
});

test("prune stale configs removes uninstalled apps and missing paths while sparing globs and active global mode", async () => {
	const root = "/data/adb/pathmask/";
	let runningMode = "deny";
	const conf = {
		[root + "rule_mode.conf"]: "deny",
		[root + "boot_state"]: "state=loaded\nrule_mode=deny",
		[root + "app_profiles.conf"]: [
			"app 0 luna.safe.luna 1 0",
			"path /data/local/tmp/ok",
			"path /data/local/tmp/missing",
			"path dir:/dev/???/scene_mode_category",
			"app 0 com.uninstalled.app 1 0",
			"path /data/local/tmp/ok",
		].join("\n") + "\n",
		[root + "allow_packages.conf"]: "luna.safe.luna\ncom.uninstalled.allow\n",
		[root + "global_target_path.conf"]: "/data/local/tmp/global-miss\n",
	};
	const stagedRef = { value: "" };
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("/parameters/scope_mode")) return { stdout: runningMode + "\n" };
				if (command.includes("profile_snapshot || exit 22")) {
					const body = conf[root + "app_profiles.conf"] || "";
					return { stdout: "a".repeat(64) + "\n" + Buffer.from(body).toString("base64") };
				}
				if (command.includes("profile-write.mock00/candidate' '/data/adb/pathmask/app_profiles.conf'")) {
					conf[root + "app_profiles.conf"] = stagedRef.value;
					return { stdout: "" };
				}
				if (command.includes('mv "$candidate"') || command.includes("PATHMASK_APP_PROFILES_OK")) {
					conf[root + "app_profiles.conf"] = stagedRef.value;
					return { stdout: "PATHMASK_APP_PROFILES_OK 12345 1\n" };
				}
				if (command.includes("#PM_PROFILE_PROBE")) {
					return { stdout: "OK\t/data/local/tmp/ok\nMISS\t/data/local/tmp/missing\nMISS\t/data/local/tmp/global-miss\n" };
				}
				if (command.includes("list packages --user 0")) {
					return { stdout: "package:luna.safe.luna uid:10123\n" };
				}
				if (command.includes(".last-reset-backup") && command.includes("cp ")) {
					return { stdout: "" };
				}
				const written = applyShellConfWrite(command, conf, stagedRef);
				if (written) return written;
			},
		},
	}));
	try {
		page.$("#dock-settings").click();
		page.$('.tab[data-tab="diagnosis"]').click();
		page.$("#pruneStaleBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "prune modal opens");
		const listText = page.$("#confirmModalList").textContent;
		assert(listText.includes("com.uninstalled.app"), "flags uninstalled blacklist app");
		assert(listText.includes("com.uninstalled.allow"), "flags uninstalled whitelist app");
		assert(listText.includes("/data/local/tmp/missing"), "flags missing literal blacklist path");
		assert(listText.includes("/data/local/tmp/global-miss"), "flags missing global path when deny active");
		assert(!listText.includes("dir:/dev/???/scene_mode_category"), "spares wildcard rule");

		page.$$("#confirmModalActions button").find(b => b.textContent.includes("确认移除")).click();
		await waitFor(page, () => page.$("#toast").textContent.includes("已移除 2 个过时应用与 2 条失效路径"), "prune toast reports exact removals");
		assert(conf[root + "app_profiles.conf"].includes("luna.safe.luna"), "keeps installed app");
		assert(conf[root + "app_profiles.conf"].includes("dir:/dev/???/scene_mode_category"), "keeps wildcard path");
		assert(!conf[root + "app_profiles.conf"].includes("/data/local/tmp/missing"), "removes missing literal path");
		assert(!conf[root + "app_profiles.conf"].includes("com.uninstalled.app"), "removes uninstalled app");
		assertEqual(conf[root + "allow_packages.conf"].trim(), "luna.safe.luna", "removes uninstalled whitelist pkg");
		assertEqual(conf[root + "global_target_path.conf"].trim(), "", "removes missing global path");
	} finally {
		await settle(page);
		page.close();
	}
});

test("hot-reload failure automatically restores edited config", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "rule_mode.conf"]: "global",
		[root + "global_target_path.conf"]: "/data/local/tmp/good-path\n",
		[root + "global_hide_dirents.conf"]: "1\n",
		[root + "boot_state"]: "state=loaded\nrule_mode=global",
	};
	let loaded = true;
	const stagedRef = { value: "" };
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("PATHMASK_REQUIRE_RELOAD_RECEIPT=1")) {
					const hasBad = conf[root + "global_target_path.conf"].includes("/data/local/tmp/bad-path");
					loaded = !hasBad;
					return { stdout: hasBad ? "" : "PATHMASK_RELOAD_OK active\n" };
				}
				const written = applyShellConfWrite(command, conf, stagedRef);
				if (written) return written;
				if (command.includes("/parameters/scope_mode")) return { stdout: loaded ? "global" : "" };
				if (!loaded && (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules"))) return { stdout: "" };
			},
		},
	}));
	try {
		page.$("#dock-apps").click();
		page.$("#addPathBtn").click();
		const inputs = page.$$('#pathList .pathRow input[type="text"]');
		inputs[1].value = "/data/local/tmp/bad-path";
		page.$("#reloadBtn").click();
		await waitFor(page, () => page.$("#toast").textContent.includes("已自动回滚到上一份配置"), "auto-rollback toast shown");
		assert(!conf[root + "global_target_path.conf"].includes("/data/local/tmp/bad-path"), "edited global path rolled back");
		assert(conf[root + "global_target_path.conf"].includes("/data/local/tmp/good-path"), "previous global path intact");
	} finally {
		await settle(page);
		page.close();
	}
});

test("pause/resume toggle, mode preview banner, and home blacklist rule count stay in sync", async () => {
	const root = "/data/adb/pathmask/";
	let loaded = true;
	const conf = {
		[root + "rule_mode.conf"]: "deny",
		[root + "boot_state"]: "state=loaded\nrule_mode=deny",
		[root + "app_profiles.conf"]: "app 0 luna.safe.luna 1 0\npath /data/local/tmp/a\napp 0 app.two 0 0\npath /data/local/tmp/b\n",
		[root + "global_target_path.conf"]: "/data/local/tmp/g\n",
	};
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("PATHMASK_REQUIRE_RELOAD_RECEIPT=1")) {
					loaded = true;
					conf[root + "boot_state"] = "state=loaded\nrule_mode=deny";
					return { stdout: "PATHMASK_RELOAD_OK active\n" };
				}
				if (command.includes("state=paused")) {
					loaded = false;
					conf[root + "boot_state"] = "state=paused\nupdated=1\ndetail=paused via WebUI";
					return { stdout: "" };
				}
				if (command.includes("profile_snapshot || exit 22")) {
					return { stdout: "a".repeat(64) + "\n" + Buffer.from(conf[root + "app_profiles.conf"]).toString("base64") };
				}
				if (command.includes("/parameters/scope_mode")) return { stdout: loaded ? "deny" : "" };
				if (!loaded && (command.includes("grep '^pathmask '") || command.includes("cat /proc/modules"))) return { stdout: "" };
			},
		},
	}));
	try {
		assertEqual(page.$("#uidMetricLabel").textContent, "启用规则", "blacklist shows enabled rule label on home");
		assertEqual(page.$("#uidCount").textContent, "1", "counts 1 enabled rule in app_profiles.conf");
		assertEqual(page.$("#pauseBtn").dataset.paused, "0", "pause button initially active");

		// Preview global mode without applying -> shows #modePreviewBanner.
		page.$('input[name="scope"][value="global"]').click();
		page.$("#dock-apps").click();
		assertEqual(page.$("#modePreviewBanner").hidden, false, "preview banner shows when editing non-active mode");
		assert(page.$("#modePreviewText").textContent.includes("全局"), "preview banner mentions previewed mode");
		page.$('input[name="scope"][value="deny"]').click();
		page.$("#dock-apps").click();
		assertEqual(page.$("#modePreviewBanner").hidden, true, "preview banner hides when back on active mode");

		// Pause -> Resume toggle.
		page.$("#dock-home").click();
		page.$("#pauseBtn").click();
		await waitFor(page, () => page.$("#pauseBtn").dataset.paused === "1", "pause flips button to resume");
		assertEqual(page.$("#moduleState").textContent, "已暂停", "home summary shows Paused state");
		page.$("#pauseBtn").click();
		await waitFor(page, () => page.$("#pauseBtn").dataset.paused === "0", "resume restores pause button");
		assertEqual(page.$("#moduleState").textContent, "已加载", "home summary shows Loaded state after resume");
	} finally {
		await settle(page);
		page.close();
	}
});

test("v2.8.3 upgrade Scene status banner and pre-reboot global mode apply work cleanly", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "scope_mode.conf"]: "global",
		[root + "target_path.conf"]: "/dev/cpuset/scene-daemon\n",
		[root + "auto_scene_debugfs.conf"]: "1",
		[root + "rule_mode.conf"]: "deny",
		[root + "boot_state"]: "state=loaded\nrule_mode=deny",
	};
	const denyPage = await bootReady(await bootPage({ stub: { conf } }));
	try {
		assert(denyPage.$("#autoSceneDebugfsStatus").textContent.includes("黑名单模式不启用共享 Scene 自动识别"),
			"deny mode warns that shared Scene auto-discovery is inactive");
	} finally {
		await settle(denyPage);
		denyPage.close();
	}

	delete conf[root + "rule_mode.conf"];
	conf[root + "boot_state"] = "";
	const preBootPage = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("/parameters/scope_mode")) return { stdout: (conf[root + "rule_mode.conf"] || "global") + "\n" };
				if (command.includes('export PATHMASK_RULE_MODE_REQUEST="$mode"')) {
					assert(command.includes(`grep -Eq '^[[:space:]]*[^#[:space:]]' '/data/adb/pathmask/target_path.conf'`),
						"unmigrated global mode trial falls back to checking legacy target_path.conf before failing empty");
					conf[root + "rule_mode.conf"] = "global";
					conf[root + "boot_state"] = "state=loaded\nrule_mode=global";
					return { stdout: "PATHMASK_RULE_MODE_OK global\n" };
				}
			},
		},
	}));
	try {
		preBootPage.$("#applyRuleModeBtn").click();
		await waitFor(preBootPage, () => preBootPage.$("#ruleModeStatus").textContent.includes("已保存模式：全局"),
			"pre-reboot apply of v2.8.3 global mode succeeds with legacy target_path.conf");
	} finally {
		await settle(preBootPage);
		preBootPage.close();
	}
});

test("kallsyms recovery failure verdict avoids KMI/CRC false positive", async () => {
	const root = "/data/adb/pathmask/";
	const conf = {
		[root + "rule_mode.conf"]: "global",
		[root + "boot_state"]: "state=failed-insmod\ndetail=/data/adb/modules/pathmask/pathmask.ko",
		[root + "load_fail_count"]: "1",
		[root + "load_fail_reason"]: "insmod failed: /data/adb/modules/pathmask/pathmask.ko (No data available)",
	};
	const page = await bootReady(await bootPage({
		stub: {
			conf,
			respond(command) {
				if (command.includes("--- basic ---")) {
					return {
						stdout: [
							"--- basic ---",
							"Linux localhost 5.10.275-abogki-g799f9f70 #1 SMP PREEMPT aarch64",
							"--- modules ---",
							"--- module files ---",
							"-rw------- 1 root root 184320 2026-10-01 12:00 pathmask.ko",
							"--- sysfs parameters ---",
							"--- procguard parameters ---",
							"--- clockguard parameters ---",
							"--- load failure guard ---",
							"load_fail_count=1",
							"load_fail_reason=insmod failed: /data/adb/modules/pathmask/pathmask.ko (No data available)",
						].join("\n"),
					};
				}
				if (command.includes("grep '^pathmask '")) return { stdout: "" };
				if (command.includes("cat /proc/modules")) return { stdout: "procguard 20480 0 - Live 0xffffffffc0200000 (O)\n" };
				if (command.includes("uname -r")) return { stdout: "5.10.275-abogki-g799f9f70" };
				if (command.includes("dmesg 2>&1 | grep")) {
					return {
						stdout: [
							"[   60.533337] pathmask: offsets not found; retrying with 32 MiB scan window",
							"[   60.712307] pathmask: kallsyms recovery failed (reason=no-offsets)",
						].join("\n"),
					};
				}
			},
		},
	}));
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "kallsyms failure diagnostic");
		const report = page.$("#reportOutput").value;
		assert(report.includes("kallsyms"), "report diagnoses kallsyms failure");
		assert(report.includes("symres.conf"), "report suggests symres.conf probe fallback");
		assert(report.includes("[symbol resolution / kallsyms]"), "dmesg groups kallsyms lines");
		assert(!report.includes("多半是 KMI / OEM"), "does not misdiagnose as KMI/CRC mismatch");
		assert(!report.includes("多半就是这里不兼容"), "does not elevate OEM suffix to CRC mismatch");
	} finally {
		await settle(page);
		page.close();
	}
});

test("loaded module reports symres fallback status in key facts", async () => {
	const page = await bootReady(await bootPage({
		stub: {
			respond(command) {
				if (command.includes("--- basic ---")) {
					return {
						stdout: [
							"--- basic ---",
							"Mon Oct  5 12:00:00 UTC 2026",
							"Linux localhost 5.10.275-g799f9f70 #1 SMP PREEMPT aarch64",
							"15",
							"Xiaomi",
							"marble",
							"--- modules ---",
							"pathmask 163840 0 - Live 0xffffffffc0800000 (O)",
							"--- module files ---",
							"-rw------- 1 root root 184320 2026-10-01 12:00 pathmask.ko",
							"--- sysfs parameters ---",
							"target_paths=/dev/cpuset/scene-daemon",
							"resolved_count=1",
							"scope_mode=deny",
							"deny_uids=10123",
							"enable_syscall_hooks=Y",
							"syscall_hooks=newfstatat,statx,faccessat2,readlinkat,openat,openat2",
							"write_op_policy=passthrough",
							"symres=auto",
							"symres_method=probe",
							"kallrecon_status=no-offsets",
							"--- procguard parameters ---",
							"--- clockguard parameters ---",
							"--- load failure guard ---",
							"load_fail_count=0",
						].join("\n"),
					};
				}
			},
		},
	}));
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "symres key facts diagnostic");
		const report = page.$("#reportOutput").value;
		assert(report.includes("符号解析"), "report includes symbol resolution row");
		assert(report.includes("probe（symres=auto, kallrecon=no-offsets）（KallRecon 未就绪，已自动回退）"),
			"report shows fallback method and kallrecon status");
	} finally {
		await settle(page);
		page.close();
	}
});

test("diagnostics and stats expose vfs_hooks_active, pathmask missed, and clockguard hook_backend", async () => {
	const page = await bootReady(await bootPage({
		stub: {
			respond(command) {
				if (command.includes("--- basic ---")) {
					return {
						stdout: [
							"--- basic ---",
							"Mon Oct  5 12:00:00 UTC 2026",
							"Linux localhost 6.6.118-android15-8 #1 SMP PREEMPT aarch64",
							"15",
							"OnePlus",
							"PJZ110",
							"--- modules ---",
							"pathmask 200704 0 - Live 0xffffffffc0800000 (O)",
							"clockguard 163840 0 - Live 0xffffffffc0900000 (O)",
							"--- module files ---",
							"-rw------- 1 root root 184320 2026-10-01 12:00 pathmask.ko",
							"--- sysfs parameters ---",
							"target_paths=/dev/cpuset/scene-daemon",
							"resolved_count=1",
							"scope_mode=deny",
							"deny_uids=10123",
							"enable_syscall_hooks=Y",
							"syscall_hooks=newfstatat,statx,faccessat2,readlinkat,openat,openat2",
							"write_op_policy=passthrough",
							"vfs_hooks_active=2",
							"missed=3",
							"--- procguard parameters ---",
							"--- clockguard parameters ---",
							"hook_backend=posix_cpu",
							"--- load failure guard ---",
							"load_fail_count=0",
						].join("\n"),
					};
				}
				if (command.includes("grep '^clockguard '")) return { stdout: "clockguard 163840 0 - Live" };
				if (command.includes("/sys/module/clockguard/parameters/hooked_count")) return { stdout: "3" };
				if (command.includes("/sys/module/clockguard/parameters/hook_backend")) return { stdout: "posix_cpu" };
				if (command.includes("/sys/module/clockguard/parameters/action_mode")) return { stdout: "freeze" };
				if (command.includes("/sys/module/clockguard/parameters/frozen_hits")) return { stdout: "11" };
				if (command.includes("/sys/module/clockguard/parameters/frozen_slots")) return { stdout: "1" };
				if (command.includes("/sys/module/clockguard/parameters/missed")) return { stdout: "0" };
				if (command.includes("/sys/module/pathmask/parameters/missed")) return { stdout: "3" };
			},
		},
	}));
	try {
		assert(page.$("#clockguardStats").textContent.includes("后端=posix_cpu"),
			"clockguard stats includes hook_backend");
		const healthTitles = [...page.$$("#healthList .healthItem, #healthList li")].map((el) => el.textContent);
		assert(healthTitles.some((txt) => txt.includes("拦截后端") && txt.includes("vfs_hooks_active=2") && txt.includes("missed=3")),
			"health list includes interception backend status");
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "backend diagnostic");
		const report = page.$("#reportOutput").value;
		assert(report.includes("拦截后端") && report.includes("VFS（path_lookupat + do_filp_open，vfs_hooks_active=2）"),
			"report includes VFS backend row");
		assert(report.includes("探针丢弃") && report.includes("3 次（kretprobe maxactive 曾耗尽）"),
			"report flags nonzero pathmask missed count");
		assert(report.includes("hook_backend: posix_cpu"), "clockguard section includes hook_backend");
	} finally {
		await settle(page);
		page.close();
	}
});

test("diagnostic filters unrelated F2FS/dlkm lines and avoids abogki vendor mislabeling", async () => {
	const page = await bootReady(await bootPage({
		stub: {
			respond(command) {
				if (command.includes("--- basic ---")) {
					return {
						stdout: [
							"--- basic ---",
							"Linux localhost 6.12.23-android16-5-g6928909e3148-abogki444322847-4k #1 SMP PREEMPT aarch64",
							"--- modules ---",
							"pathmask 163840 0 - Live 0xffffffffc0800000 (O)",
							"--- module files ---",
							"-rw------- 1 root root 184320 2026-10-01 12:00 pathmask.ko",
							"--- sysfs parameters ---",
							"app_profiles=0 0",
							"--- procguard parameters ---",
							"--- clockguard parameters ---",
							"--- load failure guard ---",
							"load_fail_count=0",
						].join("\n"),
					};
				}
				if (command.includes("uname -r")) return { stdout: "6.12.23-android16-5-g6928909e3148-abogki444322847-4k" };
				if (command.includes("dmesg 2>&1 | grep")) {
					return {
						stdout: [
							"[    2.397188] fsck.f2fs: Info: checkpoint state = 46 :  crc compacted_summary orphan_inodes sudden-power-off",
							"[    1.481511] modprobe: Failed to load module /system_dlkm/lib/modules/6.12.23-android16-5-g6928909e3148-abogki444322847-4k/kernel/drivers/ptp/ptp_kvm.ko: Unknown symbol",
							"[   34.236600] pathmask: loaded -- 0 target(s) hidden, scope=deny, scope_uid_count=0 hide_isolated=1 enable_syscall_hooks=1 syscall_hooks=\"newfstatat,statx,faccessat2,readlinkat,openat,openat2\" write_op_policy=eacces symres=auto(kallrecon)",
						].join("\n"),
					};
				}
			},
		},
	}));
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "abogki f2fs diagnostic");
		const report = page.$("#reportOutput").value;
		assert(!report.includes("OnePlus / OPPO"), "abogki does not mislabel Xiaomi/Redmi OGKI kernels");
		assert(report.includes("OEM GKI (OGKI)"), "abogki reports generic OGKI label");
		assert(!report.includes("内核拒绝信号"), "ignores unrelated F2FS and system_dlkm lines");
	} finally {
		await settle(page);
		page.close();
	}
});

test("diagnostic still flags genuine pathmask symbol version mismatches", async () => {
	const page = await bootReady(await bootPage({
		stub: {
			conf: { "/data/adb/pathmask/rule_mode.conf": "global" },
			respond(command) {
				if (command.includes("--- basic ---")) {
					return {
						stdout: [
							"--- basic ---",
							"Linux localhost 6.12.23-android16-5-abogki #1 SMP PREEMPT aarch64",
							"--- modules ---",
							"--- module files ---",
							"-rw------- 1 root root 184320 2026-10-01 12:00 pathmask.ko",
							"--- sysfs parameters ---",
							"--- load failure guard ---",
							"load_fail_count=1",
						].join("\n"),
					};
				}
				if (command.includes("grep '^pathmask '")) return { stdout: "" };
				if (command.includes("uname -r")) return { stdout: "6.12.23-android16-5-abogki" };
				if (command.includes("dmesg 2>&1 | grep")) {
					return {
						stdout: "[   12.000000] pathmask: disagrees about version of symbol module_layout",
					};
				}
			},
		},
	}));
	try {
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "crc error diagnostic");
		const report = page.$("#reportOutput").value;
		assert(report.includes("内核拒绝信号"), "genuine pathmask module_layout error is flagged");
	} finally {
		await settle(page);
		page.close();
	}
});

test("failed per-app apply rolls back runtime rules and surfaces concise error", async () => {
	const page = await bootReady(await bootPage({
		stub: {
			conf: { "/data/adb/pathmask/rule_mode.conf": "deny" },
			respond(command) {
				if (command.includes("profile_snapshot || exit 22")) {
					return { stdout: "missing\n" };
				}
				if (command.includes("mktemp -d '/data/adb/pathmask/.profile-write.XXXXXX'")) {
					return { stdout: "/data/adb/pathmask/.profile-write.fail01\n" };
				}
				if (command.includes("PATHMASK_APP_PROFILES_OK $request")) {
					return {
						errno: 26,
						stderr: "printf: write: Operation not supported on transport endpoint\napp profiles: kernel did not accept path 1 (/storage/emulated/0/Android/data/com.byyoung.setting)\n",
					};
				}
			},
		},
	}));
	try {
		await saveNewProfile(page);
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("应用失败"), "failure state rendered");
		assert(page.$("#profileApplyState").textContent.includes("kernel did not accept path 1"), "shows concise failure line");
		const commit = page.stub.calls.find(c => c.includes("PATHMASK_APP_PROFILES_OK $request"));
		assert(commit.includes("unset PATHMASK_PROFILE_REQUEST PATHMASK_APP_PROFILES_STAGE"), "rolls back runtime rules on reload failure");
	} finally {
		await settle(page);
		page.close();
	}
});

test("shared-UID app drafts convert to a UID rule before apply", async () => {
	const base = profileBridge({ initial: "uid 10125 0 0\npath /data/local/tmp/uid-existing\n" });
	const page = await bootReady(await bootPage({
		stub: {
			conf: base.conf,
			respond(command) {
				if (command.includes("cmd package list packages --user 0 -U")) {
					return { stdout: "package:luna.safe.luna uid:10125\npackage:com.example.sharer uid:10125\npackage:com.eltavine.duckdetector uid:10124\n" };
				}
				// UID profiles use the ranged receipt check (1..N), not an exact count.
				if (command.includes("PATHMASK_APP_PROFILES_OK $request")) return { stdout: "PATHMASK_APP_PROFILES_OK 12345 2\n" };
				return base.respond(command);
			},
		},
	}));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$(".directoryRow").length >= 3, "directory loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		page.$("#draftPathInput").value = "/data/local/tmp/shared-path";
		page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		page.$("#draftEnabled").click();
		page.$("#draftDirectoryFilter").click();
		page.$("#directoryBackBtn").click();

		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "shared UID dialog opens");
		assert(page.$("#confirmModalTitle").textContent.includes("共用 UID"), "dialog explains the shared UID");
		assert(page.$("#confirmModalList").textContent.includes("com.example.sharer"), "dialog lists the other owner");
		page.$$("#confirmModalActions button").find(b => b.textContent.includes("取消")).click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("已取消应用"), "cancel keeps the app draft");
		assert(!page.stub.calls.some(c => c.includes("PATHMASK_APP_PROFILES_OK $request")), "cancel writes nothing");

		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#confirmModal").hidden === false, "shared UID dialog reopens");
		page.$$("#confirmModalActions button").find(b => b.textContent.includes("转换为 UID 规则")).click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("内核已确认 2"), "converted UID rule commits both paths");
		const staged = page.stub.calls.filter(c => c.includes(">> '/data/adb/pathmask/.profile-write.mock00/candidate'")).join("\n");
		assert(staged.includes("uid 10125 1 1"), "UID rule is enabled with the app's directory filter");
		assert(staged.includes("path /data/local/tmp/uid-existing") && staged.includes("path /data/local/tmp/shared-path"),
			"app paths merge into the existing UID rule");
		assert(!staged.includes("app 0 luna.safe.luna"), "the shared-UID app rule is dropped");
	} finally { await settle(page); page.close(); }
});

test("shared-UID apply failures are explained instead of shown raw", async () => {
	const base = profileBridge();
	const page = await bootReady(await bootPage({
		stub: {
			conf: base.conf,
			respond(command) {
				if (command.includes("PATHMASK_APP_PROFILES_OK $request")) {
					return { errno: 25, stderr: "app profiles: com.google.android.gms shares UID 10123 with com.google.android.gsf; use a UID rule (uid 10123) instead\n" };
				}
				return base.respond(command);
			},
		},
	}));
	try {
		await saveNewProfile(page);
		page.$("#applyProfilesBtn").click();
		page.$("#applyProfilesBtn").click();
		await waitFor(page, () => page.$("#profileApplyState").textContent.includes("应用失败"), "failure rendered");
		const text = page.$("#profileApplyState").textContent;
		assert(text.includes("com.google.android.gms 与 com.google.android.gsf 共用 UID 10123") && text.includes("手动黑名单 UID"),
			`shared UID failure is readable, got: ${text}`);
	} finally { await settle(page); page.close(); }
});

test("diagnostics report the package manager query and shared-UID app rules", async () => {
	const root = "/data/adb/pathmask/";
	const page = await bootReady(await bootPage({
		stub: {
			conf: {
				[root + "rule_mode.conf"]: "deny",
				[root + "app_profiles.conf"]: "app 0 com.google.android.gms 1 0\npath /data/local/tmp/gms\n",
			},
			respond(command) {
				if (command.includes("@@pm cmd")) {
					return { stdout: "@@pm cmd 0 0\npackage:com.google.android.gms uid:10123\npackage:com.google.android.gsf uid:10123\npackage:luna.safe.luna uid:10125\n" };
				}
			},
		},
	}));
	try {
		page.$("#dock-settings").click();
		page.$('.tab[data-tab="diagnosis"]').click();
		page.$("#runDiagnosticBtn").click();
		await waitFor(page, () => !page.pm().busy && !!page.pm().lastSnapshot.facts, "diagnostic");
		const report = page.$("#reportOutput").value;
		assert(report.includes("包管理器查询") && report.includes("cmd package list packages --user 0 -U：成功，3 条 package: 记录"),
			"report shows the package manager query result");
		assert(report.includes("共享 UID 的应用规则") && report.includes("0:com.google.android.gms -> uid 10123（共用：com.google.android.gsf）"),
			"report lists shared-UID app rules");
	} finally { await settle(page); page.close(); }
});

// A bridge whose app_profiles.conf follows the staged candidate after a
// confirmed apply, like the device does (mv "$candidate" "$cfg").
function liveProfileBridge(initial, { ack, extra } = {}) {
	const state = { onDisk: initial, staged: "", applied: [] };
	return {
		state,
		conf: {
			"/data/adb/pathmask/rule_mode.conf": "deny",
			"/data/adb/pathmask/boot_state": "state=loaded\nrule_mode=deny",
		},
		respond(command) {
			const custom = extra ? extra(command, state) : undefined;
			if (custom) return custom;
			if (command.includes("profile_snapshot || exit 22")) {
				return { stdout: state.onDisk === null ? "missing\n"
					: "c".repeat(64) + "\n" + Buffer.from(state.onDisk).toString("base64") };
			}
			if (command.includes("mktemp -d '/data/adb/pathmask/.profile-write.XXXXXX'")) {
				state.staged = "";
				return { stdout: "/data/adb/pathmask/.profile-write.live00\n" };
			}
			const chunk = /^printf '%s' '([\s\S]*)' >> '\/data\/adb\/pathmask\/\.profile-write\.live00\/candidate'$/.exec(command);
			if (chunk) {
				state.staged += chunk[1].replace(/'\\''/g, "'");
				return { stdout: "" };
			}
			if (command.includes("PATHMASK_APP_PROFILES_OK $request")) {
				const reply = ack ? ack(state.staged, command) : null;
				if (reply && (reply.errno || reply.stderr)) return reply;
				const count = (reply && reply.count !== undefined) ? reply.count
					: (state.staged.match(/^path /gm) || []).length;
				state.onDisk = state.staged;
				state.applied.push(state.staged);
				return { stdout: "PATHMASK_APP_PROFILES_OK 12345 " + count + "\n" + (reply?.stdout || "") };
			}
		},
	};
}

async function applyDrafts(page, expect) {
	page.$("#applyProfilesBtn").click();
	page.$("#applyProfilesBtn").click();
	await waitFor(page, () => !page.pm().busy && page.$("#profileApplyState").textContent.includes(expect), "apply: " + expect);
}

test("applied app and UID paths can be deleted in the detail editor and stay deleted after apply", async () => {
	const initial = [
		"app 0 luna.safe.luna 1 1",
		"path /data/local/tmp/keep",
		"path /data/local/tmp/drop",
		"uid 10571 1 1",
		"path /data/local/tmp/uid-keep",
		"path /data/local/tmp/uid-drop",
		"",
	].join("\n");
	const bridge = liveProfileBridge(initial);
	const page = await bootReady(await bootPage({ stub: bridge }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		const codes = () => page.$$("#draftPathList code").map(n => n.textContent);
		const removeButton = path => page.$$("#draftPathList li").find(li => li.querySelector("code").textContent === path)
			.querySelector("button");

		// App rule that exists on disk and has no session draft yet.
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		removeButton("/data/local/tmp/drop").click();
		assertEqual(JSON.stringify(codes()), JSON.stringify(["/data/local/tmp/keep"]), "app path removed from the editor");
		assertEqual(page.$("#draftSaveState").textContent, "有未保存的更改（离开此页时自动暂存）", "deletion counts as an edit");
		page.$("#directoryBackBtn").click();

		// UID rule.
		page.$("#manualUidList .directoryRow").click();
		removeButton("/data/local/tmp/uid-drop").click();
		assertEqual(JSON.stringify(codes()), JSON.stringify(["/data/local/tmp/uid-keep"]), "UID path removed from the editor");
		page.$("#directoryBackBtn").click();
		assert(!page.$("#applyProfilesBtn").disabled, "deletions are pending");

		await applyDrafts(page, "内核已确认 2");
		assert(!bridge.state.onDisk.includes("/data/local/tmp/drop"), "app path gone from app_profiles.conf");
		assert(!bridge.state.onDisk.includes("/data/local/tmp/uid-drop"), "UID path gone from app_profiles.conf");

		// A path added and applied in this session can be deleted again.
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		page.$("#draftPathInput").value = "/data/local/tmp/session";
		page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		page.$("#directoryBackBtn").click();
		await applyDrafts(page, "内核已确认 3");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		assertEqual(JSON.stringify(codes()), JSON.stringify(["/data/local/tmp/keep", "/data/local/tmp/session"]), "applied session path listed");
		removeButton("/data/local/tmp/session").click();
		assertEqual(JSON.stringify(codes()), JSON.stringify(["/data/local/tmp/keep"]), "applied session path removed");
		removeButton("/data/local/tmp/keep").click();
		assertEqual(codes().length, 0, "last path removed");
		page.$("#directoryBackBtn").click();
		await applyDrafts(page, "内核已确认 1");
		assert(!/\/data\/local\/tmp\/(keep|session)/.test(bridge.state.onDisk), "deleted paths stay deleted on disk");
		assert(!bridge.state.onDisk.includes("luna.safe.luna"), "an app left without paths is dropped, not kept as `app ... 1 1`");

		// Batch-written then applied paths are removable too.
		page.$("#openBatchPathsBtn").click();
		page.$("#batchPathInput").value = "/data/local/tmp/batch";
		page.$("#batchPathForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		const cb = page.$('input[data-batch-key="uid:10571"]');
		cb.checked = true; fireChange(page, cb);
		page.$("#batchWriteDraftBtn").click();
		await applyDrafts(page, "内核已确认 2");
		page.$("#manualUidList .directoryRow").click();
		removeButton("/data/local/tmp/batch").click();
		assertEqual(JSON.stringify(codes()), JSON.stringify(["/data/local/tmp/uid-keep"]), "batch path removed in the UID editor");
		page.$("#directoryBackBtn").click();
		await applyDrafts(page, "内核已确认 1");
		assert(!bridge.state.onDisk.includes("/data/local/tmp/batch"), "batch path gone from disk");
	} finally { await settle(page); page.close(); }
});

// #24: service.sh loads a hand-edited file with orphan / repeated path lines
// (ignored with a warning). The WebUI used to refuse that file, leaving
// `stored` null: "批量写入草稿" and "应用到模块" stayed grey with no reason.
test("batch-by-path works on a hand-edited config that service.sh accepts", async () => {
	const initial = [
		"path /data/local/tmp/orphan-a",
		"path /data/local/tmp/orphan-b",
		"app 0 luna.safe.luna 1 1",
		"uid 10135 1 1",
		"path /data/local/tmp/gms",
		"path /data/local/tmp/gms",
		"app 0 com.chunqiunativecheck 1 0",
		"path /data/local/tmp/native\r",
	].join("\n");
	const bridge = liveProfileBridge(initial);
	const page = await bootReady(await bootPage({ stub: bridge }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		const notice = page.$("#profileApplyState").textContent;
		assert(notice.includes("有 3 行被忽略") && notice.includes("第 1 行") && notice.includes("path 行前面没有 app / uid 行"),
			`ignored lines are reported, got: ${notice}`);

		page.$("#openBatchPathsBtn").click();
		page.$("#batchPathInput").value = "/data/local/tmp/welab";
		page.$("#batchPathForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		const cb = page.$('input[data-batch-key="0:luna.safe.luna"]');
		cb.checked = true; fireChange(page, cb);
		assert(!page.$("#batchWriteDraftBtn").disabled, "write batch draft enabled for an ordinary app");
		page.$("#batchWriteDraftBtn").click();
		assert(page.$("#profileApplyState").textContent.includes("已为 1 个目标写入 1 条路径草稿"), "batch draft written");
		assert(!page.$("#applyProfilesBtn").disabled, "apply enabled");
		await applyDrafts(page, "内核已确认 3");
		assert(bridge.state.onDisk.includes("app 0 luna.safe.luna 1 1\npath /data/local/tmp/welab\n"), "new path saved under the app");
		assert(!bridge.state.onDisk.includes("orphan") && bridge.state.onDisk.split("path /data/local/tmp/gms").length === 2
			&& !bridge.state.onDisk.includes("\r"), "applying rewrites a clean file");
	} finally { await settle(page); page.close(); }
});

test("batch write explains why it cannot run instead of staying grey", async () => {
	const bridge = liveProfileBridge("app 0 luna.safe.luna 1 1\nbogus line\n");
	const page = await bootReady(await bootPage({ stub: bridge }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		assert(page.$("#profileApplyState").textContent.includes("第 2 行无效"), "list page names the broken line");
		page.$("#openBatchPathsBtn").click();
		assert(!page.$("#batchWriteDraftBtn").disabled, "button is not silently disabled");
		page.$("#batchPathInput").value = "/data/local/tmp/x";
		page.$("#batchPathForm").dispatchEvent(new page.window.Event("submit", { cancelable: true }));
		const cb = page.$('input[data-batch-key="0:luna.safe.luna"]');
		cb.checked = true; fireChange(page, cb);
		page.$("#batchWriteDraftBtn").click();
		const text = page.$("#batchStatus").textContent;
		assert(text.includes("无法读取模块已有规则") && text.includes("app_profiles.conf 第 2 行无效") && text.includes("bogus line"),
			`unreadable config is explained on the batch page, got: ${text}`);
		assert(page.$("#batchPathsPanel").classList.contains("active"), "stays on the batch page");
	} finally { await settle(page); page.close(); }

	const clean = await bootReady(await bootPage({ stub: liveProfileBridge("app 0 luna.safe.luna 1 1\n") }));
	try {
		clean.$("#dock-apps").click();
		await waitFor(clean, () => clean.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		clean.$("#openBatchPathsBtn").click();
		clean.$("#batchWriteDraftBtn").click();
		assertEqual(clean.$("#batchStatus").textContent, "请先添加至少一条隐藏路径。", "missing path explained");
		clean.$("#batchPathInput").value = "/data/local/tmp/x";
		clean.$("#batchWriteDraftBtn").click();
		assertEqual(clean.$("#batchStatus").textContent, "请至少选择一个应用或填写一个手动 UID。", "missing target explained");
	} finally { await settle(clean); clean.close(); }
});

test("an unresolvable path is skipped and reported instead of rolling back the batch", async () => {
	const initial = "app 0 luna.safe.luna 1 1\npath /data/local/tmp/keep\n";
	const bridge = liveProfileBridge(initial, {
		ack: staged => staged.includes("/system/bin/su") ? { count: 1 } : null,
	});
	// The receipt lists the skipped path before the accepted count.
	const respond = bridge.respond;
	bridge.respond = (command) => {
		const reply = respond(command);
		if (reply && command.includes("PATHMASK_APP_PROFILES_OK $request") && bridge.state.onDisk.includes("/system/bin/su")) {
			assert(command.includes("PATHMASK_APP_PROFILES_SKIPPED") && command.includes("$((ack_count + skipped))"),
				"receipt check accounts for skipped paths");
			bridge.conf["/data/adb/pathmask/boot_state"] = "state=loaded\nrule_mode=deny\nprofile_skipped=10125 /system/bin/su\n";
			return { stdout: "PATHMASK_APP_PROFILES_SKIPPED 10125 /system/bin/su\n" + reply.stdout };
		}
		return reply;
	};
	const page = await bootReady(await bootPage({ stub: bridge }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		page.$("#draftPathInput").value = "/system/bin/su";
		page.$("#draftPathForm").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
		page.$("#directoryBackBtn").click();
		await applyDrafts(page, "内核已确认 1");
		const state = page.$("#profileApplyState").textContent;
		assert(state.includes("另有 1 条路径内核无法解析，已跳过") && state.includes("UID 10125 /system/bin/su"),
			`skipped path is reported, got: ${state}`);
		assert(bridge.state.onDisk.includes("path /system/bin/su"), "the rule itself is kept in app_profiles.conf");
		await waitFor(page, () => page.pm().lastSnapshot.bootState?.profileSkipped?.length === 1, "boot_state re-read");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		const row = page.$$("#draftPathList li").find(li => li.querySelector("code").textContent === "/system/bin/su");
		assert(row.textContent.includes("内核已跳过"), "detail marks the skipped path");
		page.$("#directoryBackBtn").click();
		page.$("#dock-home").click();
		const health = page.$$("#healthList li").map(li => li.textContent).join("\n");
		assert(health.includes("逐应用规则已加载，部分内容被跳过") && health.includes("UID 10125 /system/bin/su"),
			`home health lists skipped paths, got: ${health}`);
	} finally { await settle(page); page.close(); }
});

test("a rejected app_profiles.conf names the offending line on home and in English", async () => {
	for (const lang of ["zh", "en"]) {
		const page = await bootPage({ lang, stub: { conf: {
			"/data/adb/pathmask/rule_mode.conf": "deny",
			"/data/adb/pathmask/boot_state": "state=failed-app-profiles\nrule_mode=deny\n"
				+ "detail=invalid app profile configuration: line 42: invalid path: path relative/typo\n",
		} } });
		try {
			await waitFor(page, () => !page.pm().busy && page.$$("#healthList li").length > 0, "home health list");
			const health = page.$$("#healthList li").map(li => li.textContent).join("\n");
			const want = lang === "en"
				? ["Per-app rules failed to load", "app_profiles.conf line 42 is invalid", "path relative/typo"]
				: ["逐应用规则未能加载", "app_profiles.conf 第 42 行无效", "path relative/typo"];
			for (const piece of want) assert(health.includes(piece), `${lang}: health contains "${piece}", got: ${health}`);
		} finally { await settle(page); page.close(); }
	}
});

test("batch remove can select every target that holds the paths; overlapping rules are flagged", async () => {
	const initial = [
		"app 0 luna.safe.luna 1 1",
		"path /data/local/tmp/shared",
		"app 0 com.eltavine.duckdetector 1 1",
		"path /data/local/tmp/shared",
		"path /data/local/tmp/duck",
		"uid 10125 1 1",
		"path /data/local/tmp/shared",
		"",
	].join("\n");
	const bridge = liveProfileBridge(initial);
	const page = await bootReady(await bootPage({ stub: bridge }));
	try {
		page.$("#dock-apps").click();
		await waitFor(page, () => page.$$("#directoryList .directoryRow").length === 3, "directory loaded");
		page.$(".directoryRow[data-directory-key='0:luna.safe.luna']").click();
		const sharedRow = page.$$("#draftPathList li").find(li => li.querySelector("code").textContent === "/data/local/tmp/shared");
		assert(sharedRow.textContent.includes("也在 UID 10125 中生效"), "same-UID manual rule is flagged");
		page.$("#directoryBackBtn").click();

		page.$("#openBatchPathsBtn").click();
		const chip = page.$$("#batchExistingPaths .batchChip").find(c => c.textContent === "/data/local/tmp/shared");
		chip.click();
		const drop = page.$("#batchPathList button");
		assertEqual(drop.textContent, "移出", "the batch list button only drops the path from the batch");
		const removeRadio = page.$('input[name="batchAction"][value="remove"]');
		removeRadio.checked = true; fireChange(page, removeRadio);
		page.$("#batchSelectContainingBtn").click();
		assert(page.$("#batchStatus").textContent.includes("已选中 3 个"), "selects the three holders");
		page.$("#batchWriteDraftBtn").click();
		assert(page.$("#profileApplyState").textContent.includes("已从 3 个目标移除 1 条路径草稿"), "removal drafted");
		await applyDrafts(page, "内核已确认 1");
		assert(!bridge.state.onDisk.includes("/data/local/tmp/shared"), "removed from every rule on disk");
		assert(bridge.state.onDisk.includes("path /data/local/tmp/duck"), "other paths stay");
	} finally { await settle(page); page.close(); }
});

test("missing per-app paths at load timeout surface on home in both languages", async () => {
	for (const lang of ["zh", "en"]) {
		const page = await bootPage({ lang, stub: { conf: {
			"/data/adb/pathmask/rule_mode.conf": "deny",
			"/data/adb/pathmask/boot_state": "state=loaded\nrule_mode=deny\n"
				+ "profile_missing=10519 /storage/emulated/0/Documents/advanced\n"
				+ "profile_missing=10523 /storage/emulated/0/Documents/advanced\n",
		} } });
		try {
			await waitFor(page, () => !page.pm().busy && page.$$("#healthList li").length > 0, "home health list");
			const health = page.$$("#healthList li").map(li => li.textContent).join("\n");
			const want = lang === "en"
				? ["Per-app rules loaded, some entries skipped", "These 2 path(s) did not exist when loading", "UID 10519 /storage/emulated/0/Documents/advanced", "UID 10523 /storage/emulated/0/Documents/advanced"]
				: ["逐应用规则已加载，部分内容被跳过", "加载时以下 2 条路径不存在，已跳过", "UID 10519 /storage/emulated/0/Documents/advanced", "UID 10523 /storage/emulated/0/Documents/advanced"];
			for (const piece of want) assert(health.includes(piece), `${lang}: health contains "${piece}", got: ${health}`);
		} finally { await settle(page); page.close(); }
	}
});

/* ------------------------------------------------------------------ */

let failed = 0;
// SMOKE_FILTER=<substring> runs only the matching checks (local debugging).
const only = process.env.SMOKE_FILTER || "";
const selected = only ? results.filter(({ name }) => name.includes(only)) : results;
for (const { name, fn } of selected) {
	try {
		await fn();
		console.log(`  ok    ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  FAIL  ${name}`);
		console.error(`      ${error.message.split("\n").join("\n      ")}`);
	}
}

console.log(`\n${selected.length - failed}/${selected.length} WebUI smoke checks passed`);
process.exit(failed === 0 ? 0 : 1);
