(() => {
	"use strict";

	const pageSize = 80;
	const svgNS = "http://www.w3.org/2000/svg";
	const node = (tag, cls, text) => {
		const el = document.createElement(tag);
		if (cls) el.className = cls;
		if (text !== undefined) el.textContent = text;
		return el;
	};

	function setIcon(host, pkg) {
		const svg = document.createElementNS(svgNS, "svg");
		svg.setAttribute("viewBox", "0 0 24 24");
		svg.setAttribute("fill", "none");
		svg.setAttribute("stroke", "currentColor");
		svg.setAttribute("stroke-width", "1.8");
		const path = document.createElementNS(svgNS, "path");
		path.setAttribute("d", "M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z");
		svg.append(path);
		host.replaceChildren(svg);
		if (!/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/.test(pkg)) return;
		const image = node("img");
		image.alt = "";
		image.loading = "lazy";
		image.decoding = "async";
		image.addEventListener("load", () => { image.classList.add("loaded"); svg.remove(); }, { once: true });
		image.addEventListener("error", () => image.remove(), { once: true });
		image.src = "ksu://icon/" + encodeURIComponent(pkg);
		host.append(image);
	}

	const emptyDraft = () => ({ enabled: false, filterDirectory: false, paths: [] });
	const copyDraft = draft => ({ ...draft, paths: draft.paths.slice() });
	const equal = (a, b) => a.enabled === b.enabled && a.filterDirectory === b.filterDirectory
		&& a.paths.length === b.paths.length && a.paths.every((path, i) => path === b.paths[i]);
	const isEmptyDraft = draft => !draft.enabled && !draft.filterDirectory && !draft.paths.length;

	function mount({ t, readApps, matches, navigate, readProfiles, applyProfiles, canApplyProfiles, probePaths, readUidOwners, confirmDialog, onDraftChange, kernelSkipped }) {
		const by = id => document.getElementById(id);
		const codec = window.PathMaskProfileDrafts;
		if (!codec?.decodeRules || !by("directoryList") || !by("applyProfilesBtn")) return null;
		const draftKey = codec.appKey;
		const list = by("directoryList"), status = by("directoryStatus"), search = by("directorySearch");
		const includeSystem = by("directorySystemInput"), more = by("directoryMoreBtn");
		const enable = by("draftEnabled"), filter = by("draftDirectoryFilter"), input = by("draftPathInput");
		const save = by("saveAppDraftBtn"), discard = by("discardDraftChangesBtn");
		const removeManualUidBtn = by("removeManualUidBtn");
		const errorNode = by("draftPathError");
		const pathList = by("draftPathList"), appName = by("detailAppName");
		const manualUidList = by("manualUidList"), manualUidInput = by("manualUidInput");
		const manualUidError = by("manualUidError"), manualUidEmpty = by("manualUidEmpty");
		const manualUidCount = by("manualUidCount");
		const batchPathInput = by("batchPathInput"), batchPathError = by("batchPathError");
		const batchPathList = by("batchPathList"), batchPathCount = by("batchPathCount");
		const batchPathEmpty = by("batchPathEmpty"), batchExistingWrap = by("batchExistingPathsWrap");
		const batchExisting = by("batchExistingPaths"), batchTargetSearch = by("batchTargetSearch");
		const batchSystemInput = by("batchSystemInput"), batchTargetList = by("batchTargetList");
		const batchTargetStatus = by("batchTargetStatus"), batchMore = by("batchMoreBtn");
		const batchExtraUids = by("batchExtraUidsInput"), batchStatus = by("batchStatus");
		const batchSelectedCount = by("batchSelectedCount"), batchWriteBtn = by("batchWriteDraftBtn");
		const batchEnableTarget = by("batchEnableTarget"), batchFilterDir = by("batchFilterDir");
		const batchAddOptions = by("batchAddOptions");
		const capacityBadge = by("directoryCapacity");
		const pendingBanner = by("directoryPendingBanner");
		// Optional toast hook: notify(message, { actionLabel, onAction }).
		const notify = typeof arguments[0]?.notify === "function" ? arguments[0].notify : () => {};
		// Detail-page value as of opening / last "保存草稿", so the footer can
		// tell fresh edits apart from a draft that is already staged.
		let detailBaseline = null;

		// Session-only drafts. Every edit in detail view auto-syncs into `saved`.
		const editing = new Map(), saved = new Map();
		const manualSessionUids = new Set();
		let state = "idle", entries = [], request = 0, limit = pageSize;
		let current = null, selectedKey = null, previousScroll = 0, pathError = "";
		let manualErrorText = "";
		let detailProbeToken = 0;
		let detailProbes = new Map();
		let batchPaths = [], batchSelected = new Set(), batchLimit = pageSize, batchErrorCode = "";
		const applyState = by("profileApplyState");
		const applyButton = by("applyProfilesBtn");
		let stored = null;
		// Why `stored` is null (unreadable app_profiles.conf), and the lines
		// of a readable one that were ignored (orphan / repeated paths).
		let storedError = "";
		let storedWarnings = [];
		let storedRequest = 0;
		let applying = false;
		let armed = false;
		let armTimer = 0;
		const fromDisk = key => stored?.get(key) ?? emptyDraft();
		const lastSaved = key => saved.get(key) ?? fromDisk(key);

		function profileSummary(usePending = true) {
			if (!stored) return { enabledProfiles: 0, activePaths: 0 };
			const keys = new Set(stored.keys());
			if (usePending) for (const key of saved.keys()) keys.add(key);
			let enabledProfiles = 0;
			let activePaths = 0;
			for (const key of keys) {
				const rule = (usePending ? saved.get(key) : null) ?? stored.get(key);
				if (rule?.enabled) {
					if (rule.paths.length) enabledProfiles += 1;
					activePaths += rule.paths.length;
				}
			}
			return { enabledProfiles, activePaths };
		}

		function updateApplyButton() {
			const modeReady = canApplyProfiles();
			by("profileModeNotice").hidden = modeReady;
			applyButton.disabled = applying || !modeReady || !stored || !saved.size;
			applyButton.classList.toggle("hasPendingDot", !applyButton.disabled);
			if (capacityBadge) {
				if (stored) {
					const summary = profileSummary(true);
					capacityBadge.hidden = false;
					capacityBadge.textContent = t("已启用 {0} 个 · {1}/256 路径", [summary.enabledProfiles, summary.activePaths]);
				} else {
					capacityBadge.hidden = true;
				}
			}
			if (pendingBanner) {
				pendingBanner.hidden = !saved.size;
				if (saved.size) {
					pendingBanner.textContent = t("有 {0} 个应用或 UID 存在未应用草稿，点击「应用到模块」或顶部「热重载」生效。", [saved.size]);
				}
			}
			if (typeof onDraftChange === "function") onDraftChange();
		}

		function disarm() {
			if (armed) applyState.textContent = "";
			armed = false;
			clearTimeout(armTimer);
			armTimer = 0;
		}

		function syncDraftToSaved() {
			if (!current || !selectedKey) return;
			const value = draft();
			if (!value) return;
			if (equal(value, fromDisk(selectedKey))) saved.delete(selectedKey);
			else saved.set(selectedKey, copyDraft(value));
			updateApplyButton();
		}

		async function refreshDetailPathProbes() {
			if (!current || typeof probePaths !== "function") return;
			const key = selectedKey;
			const paths = draft()?.paths?.slice() || [];
			const token = ++detailProbeToken;
			if (!paths.length) {
				detailProbes = new Map();
				paintPaths();
				return;
			}
			try {
				const res = await probePaths(paths);
				if (token !== detailProbeToken || !current || selectedKey !== key) return;
				detailProbes = res instanceof Map ? res : new Map();
				paintPaths();
			} catch (_) {
				// Best-effort badge; never block editing on a probe error.
			}
		}

		async function loadStoredRules({ force = false } = {}) {
			if (applying || (stored && !force)) return;
			const token = ++storedRequest;
			try {
				const result = await readProfiles();
				if (token !== storedRequest || applying) return;
				const incoming = result instanceof Map ? result : result.profiles;
				storedWarnings = result instanceof Map ? [] : (result.warnings || []);
				storedError = "";
				const previous = stored;
				for (const [key, value] of editing) {
					if (!saved.has(key) && equal(value, previous?.get(key) ?? emptyDraft()))
						editing.set(key, copyDraft(incoming.get(key) ?? emptyDraft()));
				}
				for (const [key, value] of saved) {
					if (equal(value, incoming.get(key) ?? emptyDraft())) saved.delete(key);
				}
				stored = incoming;
				if (!armed) applyState.textContent = storedWarningText();
			} catch (error) {
				if (token !== storedRequest || applying) return;
				stored = null;
				storedWarnings = [];
				storedError = error && error.message ? error.message : String(error || "");
				disarm();
				applyState.textContent = storedErrorText();
			}
			updateApplyButton();
		}

		function storedErrorText() {
			return storedError
				? t("无法读取模块已有规则，不能写入或应用草稿：{0}", [storedError])
				: t("无法读取模块已有规则，不能应用草稿。可刷新后重试。");
		}

		function storedWarningText() {
			if (!storedWarnings.length) return "";
			return t("app_profiles.conf 中有 {0} 行被忽略，其余规则照常生效；下次「应用到模块」会把它们从文件中移除。{1}",
				[storedWarnings.length, storedWarnings.slice(0, 3).join("\n")]);
		}

		async function resolveMissingPathsBeforeApply(changes) {
			if (typeof probePaths !== "function" || typeof confirmDialog !== "function") return true;
			const merged = new Map();
			for (const [key, rule] of stored) merged.set(key, copyDraft(rule));
			for (const [key, rule] of changes) {
				if (codec.isUidKey(key) && isEmptyDraft(rule)) merged.delete(key);
				else merged.set(key, copyDraft(rule));
			}
			const literalSet = new Set();
			for (const [, rule] of merged) {
				if (!rule.enabled) continue;
				for (const p of rule.paths) {
					if (!codec.isDynamicPath(p)) literalSet.add(p);
				}
			}
			if (!literalSet.size) return true;
			let probes;
			try {
				probes = await probePaths([...literalSet]);
			} catch (_) {
				return true;
			}
			if (!(probes instanceof Map)) return true;

			const missingByKey = new Map();
			for (const [key, rule] of merged) {
				if (!rule.enabled) continue;
				const miss = rule.paths.filter(p => !codec.isDynamicPath(p) && probes.get(p)?.status === "miss");
				if (miss.length) missingByKey.set(key, miss);
			}
			if (!missingByKey.size) return true;

			const items = [...missingByKey.entries()].map(([key, miss]) => {
				const uidMatch = /^uid:(\d+)$/.exec(key);
				const label = uidMatch ? `UID ${uidMatch[1]}` : key.replace(/^\d+:/, "");
				return { level: "warn", title: label, body: miss.join("\n") };
			});
			const choice = await confirmDialog({
				title: t("发现不存在的隐藏路径"),
				message: t("以下已启用应用包含当前不存在的静态路径，直接应用会导致整批黑名单校验失败。请选择处理方式："),
				items,
				actions: [
					{ id: "prune", label: t("跳过失效路径并应用"), cls: "primary" },
					{ id: "disable", label: t("停用相关应用并应用"), cls: "tonal" },
					{ id: "cancel", label: t("取消"), cls: "textButton" },
				],
			});
			if (choice !== "prune" && choice !== "disable") return false;

			for (const [key, miss] of missingByKey) {
				const updated = copyDraft(merged.get(key));
				if (choice === "prune") {
					updated.paths = updated.paths.filter(p => !miss.includes(p));
					if (!updated.paths.length) updated.enabled = false;
				} else {
					updated.enabled = false;
				}
				changes.set(key, updated);
				editing.set(key, copyDraft(updated));
				if (equal(updated, fromDisk(key))) saved.delete(key);
				else saved.set(key, copyDraft(updated));
			}
			return true;
		}

		// service.sh refuses an `app` rule whose UID is shared (sharedUserId,
		// e.g. com.google.android.gms + gsf): hiding by UID would cover every
		// sharer, so it only accepts an explicit `uid` rule. Detect that before
		// the whole batch gets rejected and offer to move the rule over.
		async function resolveSharedUidsBeforeApply(changes) {
			if (typeof readUidOwners !== "function" || typeof confirmDialog !== "function") return true;
			const merged = new Map();
			for (const [key, rule] of stored) merged.set(key, rule);
			for (const [key, rule] of changes) merged.set(key, rule);
			const users = new Set();
			for (const [key, rule] of merged) {
				const match = /^(0|[1-9][0-9]*):/.exec(key);
				if (match && rule.enabled && rule.paths.length) users.add(Number(match[1]));
			}
			if (!users.size) return true;
			let owners;
			try {
				owners = await readUidOwners([...users]);
			} catch (_) {
				// The backend check still refuses shared UIDs with a readable error.
				return true;
			}
			const conflicts = codec.sharedUidConflicts(merged, owners);
			if (!conflicts.length) return true;
			const items = conflicts.map(item => ({
				level: "warn",
				title: item.userId ? t("{0}（用户 {1}）", [item.packageName, item.userId]) : item.packageName,
				body: t("UID {0} · 同时属于：{1}", [item.uid, item.others.join(", ")]),
			}));
			const choice = await confirmDialog({
				title: t("应用与其他应用共用 UID"),
				message: t("以下应用通过 sharedUserId 与其他应用共用同一个 UID。内核按 UID 生效，无法只对其中一个应用隐藏，按应用规则应用会被整批拒绝。可以把规则转换为手动黑名单 UID 规则，它会同时作用于共用该 UID 的所有应用："),
				items,
				actions: [
					{ id: "convert", label: t("转换为 UID 规则并应用"), cls: "primary" },
					{ id: "cancel", label: t("取消"), cls: "textButton" },
				],
			});
			if (choice !== "convert") return false;
		
			const next = new Map(changes);
			for (const item of conflicts) {
				const appRule = merged.get(item.key);
				const uidKey = codec.uidKey(item.uid);
				const target = copyDraft(next.get(uidKey) ?? lastSaved(uidKey));
				target.enabled = true;
				target.filterDirectory = target.filterDirectory || appRule.filterDirectory;
				for (const path of appRule.paths) if (!target.paths.includes(path)) target.paths.push(path);
				if (target.paths.length > codec.maxPaths)
					throw new Error(t("UID {0} 合并后的路径超过 {1} 条上限，未转换。", [item.uid, codec.maxPaths]));
				next.set(uidKey, target);
				next.set(item.key, emptyDraft());
			}
			for (const [key, rule] of next) {
				if (changes.has(key) && equal(changes.get(key), rule)) continue;
				if (codec.isUidKey(key)) manualSessionUids.add(key);
				editing.set(key, copyDraft(rule));
				if (equal(rule, fromDisk(key))) {
					saved.delete(key);
					changes.delete(key);
				} else {
					saved.set(key, copyDraft(rule));
					changes.set(key, copyDraft(rule));
				}
			}
			renderList();
			if (current) paintDetail();
			return true;
		}
		
		async function applySavedDrafts() {
			if (applyButton.disabled || typeof applyProfiles !== "function") return;
			const changes = new Map([...saved].filter(([key]) => !key.startsWith("?:")));
			const skipped = saved.size - changes.size;
			if (!changes.size) {
				applyState.textContent = t("没有可应用的草稿；无法确定 Android 用户的草稿未写入。");
				return;
			}
			++storedRequest;
			applying = true;
			updateApplyButton();
			applyState.textContent = t("正在校验并应用逐应用规则...");
			try {
				const proceed = await resolveSharedUidsBeforeApply(changes)
					&& await resolveMissingPathsBeforeApply(changes);
				if (!proceed) {
					applyState.textContent = t("已取消应用，草稿仍保留。");
					renderList();
					if (current) paintDetail();
					return;
				}
				if (!changes.size) {
					applyState.textContent = t("没有需要应用的更改。");
					renderList();
					if (current) paintDetail();
					return;
				}
				const result = await applyProfiles(changes, stored);
				const previous = stored;
				stored = result.profiles;
				for (const [key, value] of changes) {
					if (saved.has(key) && equal(saved.get(key), value)) saved.delete(key);
					if (codec.isUidKey(key) && !stored.has(key)) {
						manualSessionUids.delete(key);
						editing.delete(key);
					}
				}
				for (const [key, value] of editing) {
					if (!saved.has(key) && equal(value, previous.get(key) ?? emptyDraft()))
						editing.set(key, copyDraft(fromDisk(key)));
				}
				const kernelSkippedText = result.skipped?.length
					? t("另有 {0} 条路径内核无法解析，已跳过（对应应用本来就看不到它们）：{1}", [
						result.skipped.length,
						result.skipped.map(item => `UID ${item.uid} ${item.path}`).join("；"),
					])
					: "";
				applyState.textContent = (skipped
					? t("已确认 {0} 条逐应用路径；{1} 个草稿的 Android 用户未知，未写入。", [result.pathCount, skipped])
					: t("内核已确认 {0} 条逐应用路径，配置已保存。", [result.pathCount]))
					+ (kernelSkippedText ? "\n" + kernelSkippedText : "");
				storedWarnings = [];
				if (current && draft()) detailBaseline = copyDraft(draft());
				renderList();
				if (current) paintDetail();
			} catch (error) {
				applyState.textContent = t("应用失败：{0}", [error && error.message ? error.message : String(error)]);
			} finally {
				applying = false;
				updateApplyButton();
			}
		}

		const uidText = app => "UID " + (app.uid || t("未知"));
		const draft = () => editing.get(selectedKey);
		const findAppByUid = uid => entries.find(app => String(app.uid) === String(uid)) || null;
		const makeUidEntry = uid => ({
			isUid: true,
			uid: String(uid),
			pkg: "",
			label: "UID " + uid,
			system: false,
		});

		function hasDraft(key) {
			return saved.has(key) || (stored !== null && editing.has(key) && !equal(editing.get(key), fromDisk(key)));
		}

		function manualUidKeys() {
			const keys = new Set();
			if (stored) {
				for (const key of stored.keys()) if (codec.isUidKey(key)) keys.add(key);
			}
			for (const key of saved.keys()) if (codec.isUidKey(key)) keys.add(key);
			for (const key of manualSessionUids) if (codec.isUidKey(key)) keys.add(key);
			return [...keys].sort((a, b) => codec.uidFromKey(a) - codec.uidFromKey(b));
		}

		function manualUidSubtitle(uid) {
			const user = Math.floor(uid / 100000);
			const matched = findAppByUid(uid);
			return matched
				? t("用户 {0} · 对应 {1}", [user, matched.label || matched.pkg])
				: t("用户 {0} · 手动黑名单 UID", [user]);
		}

		function badgeForKey(key) {
			if (codec.isUidKey(key) && stored?.has(key) && saved.has(key) && isEmptyDraft(saved.get(key)))
				return t("待删除");
			if (hasDraft(key)) return t("有草稿");
			if (stored?.has(key)) return t("模块已有规则");
			return "";
		}

		function row(app) {
			const key = draftKey(app);
			const li = node("li");
			const button = node("button", "directoryRow");
			button.type = "button";
			button.dataset.directoryKey = key;
			const icon = node("span", "directoryIcon");
			icon.setAttribute("aria-hidden", "true");
			setIcon(icon, app.pkg);
			const info = node("span", "directoryInfo");
			info.append(node("strong", "", app.label || app.pkg), node("span", "hint", app.pkg));
			if (app.system) info.append(node("span", "hint", t("系统应用")));
			const meta = node("span", "directoryMeta");
			meta.append(node("span", "uid", uidText(app)));
			const badge = badgeForKey(key);
			if (badge) meta.append(node("span", "directoryBadge", badge));
			button.append(icon, info, meta);
			button.addEventListener("click", () => showDetail(app));
			li.append(button);
			return li;
		}

		function uidRow(key) {
			const uid = codec.uidFromKey(key);
			const li = node("li");
			const button = node("button", "directoryRow");
			button.type = "button";
			button.dataset.directoryKey = key;
			const icon = node("span", "directoryIcon");
			icon.setAttribute("aria-hidden", "true");
			setIcon(icon, "");
			const info = node("span", "directoryInfo");
			const currentRule = lastSaved(key);
			info.append(
				node("strong", "", "UID " + uid),
				node("span", "hint", manualUidSubtitle(uid)),
			);
			const meta = node("span", "directoryMeta");
			meta.append(node("span", "uid", t("{0} 条路径", [currentRule.paths.length])));
			const badge = badgeForKey(key);
			if (badge) meta.append(node("span", "directoryBadge", badge));
			if (badge === t("待删除")) button.classList.add("pendingRemoval");
			button.append(icon, info, meta);
			button.addEventListener("click", () => showDetail(makeUidEntry(uid)));
			li.append(button);
			return li;
		}

		function updateManualUidError() {
			if (!manualUidInput || !manualUidError) return;
			manualUidInput.setAttribute("aria-invalid", String(!!manualErrorText));
			manualUidError.hidden = !manualErrorText;
			manualUidError.textContent = manualErrorText;
		}

		function renderManualUids() {
			if (!manualUidList) return;
			const keys = manualUidKeys();
			const fragment = document.createDocumentFragment();
			for (const key of keys) fragment.append(uidRow(key));
			manualUidList.replaceChildren(fragment);
			manualUidList.hidden = !keys.length;
			if (manualUidEmpty) manualUidEmpty.hidden = !!keys.length;
			if (manualUidCount) {
				manualUidCount.hidden = !keys.length;
				manualUidCount.textContent = String(keys.length);
			}
			updateManualUidError();
		}

		function renderList() {
			const query = search.value.trim().toLowerCase();
			const results = state === "ready" ? entries.filter(app => matches(app, query)) : [];
			const shown = results.slice(0, limit);
			const fragment = document.createDocumentFragment();
			for (const app of shown) fragment.append(row(app));
			list.replaceChildren(fragment);
			list.hidden = !shown.length;
			more.hidden = shown.length === results.length;
			by("refreshDirectoryBtn").disabled = state === "loading";
			renderManualUids();
			updateApplyButton();
			if (state === "loading") status.textContent = t("正在加载应用...");
			else if (state === "error") status.textContent = t("无法读取应用列表，请确认已在 KernelSU WebUI 中打开后重试。");
			else if (state === "ready") {
				if (!results.length) status.textContent = t("没有匹配的应用");
				else if (!more.hidden) status.textContent = t("已显示 {0} 个，共匹配 {1} 个应用", [shown.length, results.length]);
				else status.textContent = t("共 {0} 个应用", [results.length]);
			}
		}

		function entrySortRank(app) {
			const rule = lastSaved(draftKey(app));
			if (rule.enabled) return 0;
			if (!isEmptyDraft(rule)) return 1;
			return 2;
		}

		function sortEntries() {
			entries.sort((a, b) => entrySortRank(a) - entrySortRank(b)
				|| (a.label || a.pkg).localeCompare(b.label || b.pkg)
				|| a.pkg.localeCompare(b.pkg));
		}

		async function refresh({ reloadStored = false } = {}) {
			const token = ++request;
			state = "loading";
			limit = pageSize;
			renderList();
			renderBatchPanel();
			try {
				const [apps] = await Promise.all([readApps(includeSystem.checked), loadStoredRules({ force: reloadStored })]);
				if (token !== request) return;
				const unique = new Map(apps.map(app => [draftKey(app), app]));
				entries = [...unique.values()];
				sortEntries();
				state = "ready";
			} catch (_) {
				if (token !== request) return;
				state = "error";
			}
			renderList();
			renderBatchPanel();
		}

		async function reloadStored() {
			if (applying || (state === "idle" && stored === null)) return;
			disarm();
			await loadStoredRules({ force: true });
			sortEntries();
			renderList();
			if (current) paintDetail();
			renderBatchPanel();
		}

		function pathErrorMessage(code) {
			return code === "duplicate" ? t("这条路径已经添加。")
				: code === "invalid" ? t("请输入有效路径或通配规则（支持 ??? / dir: / any:<组>:，不超过 255 字节且不含逗号分号）。")
				: code === "full" ? t("此草稿的路径数量已达上限。") : "";
		}

		function updatePathError() {
			input.setAttribute("aria-invalid", String(!!pathError));
			errorNode.hidden = !pathError;
			errorNode.textContent = pathErrorMessage(pathError);
		}

		function paintDraft() {
			const value = draft();
			const dirty = !equal(value, fromDisk(selectedKey));
			const unsaved = dirty && !!detailBaseline && !equal(value, detailBaseline);
			save.disabled = !unsaved;
			discard.disabled = !dirty;
			save.textContent = dirty && !unsaved ? t("已保存") : t("保存草稿");
			const badge = by("detailDraftBadge");
			if (badge) badge.hidden = !dirty;
			const optionsTitle = by("profileOptionsTitle");
			if (optionsTitle) optionsTitle.textContent = dirty ? t("应用功能（草稿）") : t("应用功能");
			if (removeManualUidBtn) {
				removeManualUidBtn.hidden = !(current?.isUid && (stored?.has(selectedKey) || saved.has(selectedKey) || manualSessionUids.has(selectedKey)));
			}
			by("draftSaveState").textContent = unsaved ? t("有未保存的更改（离开此页时自动暂存）")
				: dirty ? t("已保存草稿（未应用）")
				: stored?.has(selectedKey) ? t("已应用到模块") : "";
		}

		function paintPathBadge(path) {
			const info = detailProbes.get(path);
			if (!info) return null;
			if (info.status === "ok") return node("span", "pathProbeBadge ok", t("存在"));
			if (info.status === "miss") return node("span", "pathProbeBadge miss", t("不存在"));
			if (info.status === "glob-hit") return node("span", "pathProbeBadge glob", t("匹配 {0} 项", [info.count || 1]));
			if (info.status === "glob-empty") return node("span", "pathProbeBadge glob", t("暂未匹配"));
			return null;
		}

		// UID the detail rule applies to, or null (unknown Android user).
		function currentRuleUid() {
			const uid = Number(current?.uid);
			return Number.isSafeInteger(uid) && uid > 0 ? uid : null;
		}

		function keyRuleUid(key) {
			if (codec.isUidKey(key)) return codec.uidFromKey(key);
			const app = entries.find(entry => draftKey(entry) === key);
			const uid = Number(app?.uid);
			return Number.isSafeInteger(uid) && uid > 0 ? uid : null;
		}

		// Other enabled rules (app or manual UID) that hide the same path for
		// the same UID: deleting it here alone does not unhide it.
		function otherRulesWithPath(path) {
			const uid = currentRuleUid();
			if (uid === null) return [];
			const keys = new Set([...(stored ? stored.keys() : []), ...saved.keys()]);
			const labels = [];
			for (const key of keys) {
				if (key === selectedKey || keyRuleUid(key) !== uid) continue;
				const rule = lastSaved(key);
				if (!rule.enabled || !rule.paths.includes(path)) continue;
				if (codec.isUidKey(key)) labels.push("UID " + uid);
				else {
					const app = entries.find(entry => draftKey(entry) === key);
					labels.push(app?.label || key.replace(/^\d+:/, ""));
				}
			}
			return labels;
		}

		// Paths the kernel could not resolve at the last load/apply.
		function kernelSkippedPath(path) {
			const uid = currentRuleUid();
			if (uid === null || typeof kernelSkipped !== "function") return false;
			const normalized = path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
			return (kernelSkipped() || []).some(item => item.uid === uid && item.path === normalized);
		}

		function paintPaths() {
			const { paths } = draft();
			const fragment = document.createDocumentFragment();
			paths.forEach((path, index) => {
				const li = node("li");
				const main = node("span", "directoryPathRowMain");
				main.append(node("code", "", path));
				const badge = paintPathBadge(path);
				if (badge) main.append(badge);
				if (kernelSkippedPath(path)) {
					const skippedBadge = node("span", "pathProbeBadge miss", t("内核已跳过"));
					skippedBadge.title = t("内核无法解析此路径，加载时已跳过；对应应用本来就看不到它。");
					main.append(skippedBadge);
				}
				const others = otherRulesWithPath(path);
				if (others.length) main.append(node("span", "pathProbeBadge glob", t("也在 {0} 中生效", [others.join(", ")])));
				const remove = node("button", "textButton", t("删"));
				remove.type = "button";
				remove.setAttribute("aria-label", t("删除路径") + ": " + path);
				remove.addEventListener("click", () => {
					draft().paths.splice(index, 1);
					syncDraftToSaved();
					paintPaths();
					paintDraft();
					(pathList.querySelectorAll("button")[index] || input).focus();
				});
				li.append(main, remove);
				fragment.append(li);
			});
			pathList.replaceChildren(fragment);
			by("draftPathCount").textContent = String(paths.length);
			by("draftPathEmpty").hidden = !!paths.length;
		}

		function paintDetail() {
			if (current.isUid) {
				const uid = Number(current.uid);
				appName.textContent = "UID " + uid;
				by("detailAppPackage").textContent = manualUidSubtitle(uid);
				by("detailAppUid").textContent = t("普通应用 UID（{0}）", [uid]);
			} else {
				appName.textContent = current.label || current.pkg;
				by("detailAppPackage").textContent = current.pkg;
				// Best-effort hint from the loaded list; Apply re-checks every user.
				const sharers = current.uid
					? entries.filter(app => app.pkg !== current.pkg && String(app.uid) === String(current.uid))
					: [];
				by("detailAppUid").textContent = uidText(current) + (current.system ? " · " + t("系统应用") : "")
					+ (sharers.length ? " · " + t("与 {0} 共用此 UID，应用时会提示转换为 UID 规则", [sharers.map(app => app.pkg).join(", ")]) : "");
			}
			enable.checked = draft().enabled;
			filter.checked = draft().filterDirectory;
			updatePathError();
			paintPaths();
			paintDraft();
		}

		function showDetail(app) {
			disarm();
			previousScroll = document.scrollingElement?.scrollTop || 0;
			current = app;
			selectedKey = app.isUid ? codec.uidKey(app.uid) : draftKey(app);
			if (!editing.has(selectedKey)) editing.set(selectedKey, copyDraft(lastSaved(selectedKey)));
			detailBaseline = copyDraft(draft());
			input.value = "";
			pathError = "";
			detailProbes = new Map();
			setIcon(by("detailAppIcon"), app.isUid ? "" : app.pkg);
			paintDetail();
			navigate("appDetail");
			appName.focus({ preventScroll: true });
			void refreshDetailPathProbes();
		}

		/* ---- Batch assign by path ---- */
		function batchAction() {
			const checked = document.querySelector('input[name="batchAction"]:checked');
			return checked?.value === "remove" ? "remove" : "add";
		}

		function parseExtraUids(raw) {
			const tokens = String(raw || "").split(/[\s,，;；]+/).map(s => s.trim()).filter(Boolean);
			const uids = [];
			const seen = new Set();
			for (const tok of tokens) {
				const uid = codec.validAppUid(tok);
				if (uid === null) return { uids: [], invalid: tok };
				if (!seen.has(uid)) {
					seen.add(uid);
					uids.push(uid);
				}
			}
			return { uids, invalid: "" };
		}

		function collectExistingPaths() {
			const paths = new Set();
			const keys = new Set([...(stored ? stored.keys() : []), ...saved.keys()]);
			for (const key of keys) {
				for (const path of lastSaved(key).paths) paths.add(path);
			}
			return [...paths].sort();
		}

		function updateBatchPathError() {
			if (!batchPathInput || !batchPathError) return;
			batchPathInput.setAttribute("aria-invalid", String(!!batchErrorCode));
			batchPathError.hidden = !batchErrorCode;
			batchPathError.textContent = pathErrorMessage(batchErrorCode);
		}

		function updateBatchWriteButton() {
			if (!batchWriteBtn) return;
			const extra = parseExtraUids(batchExtraUids?.value || "");
			const targetTotal = new Set([...batchSelected, ...extra.uids.map(codec.uidKey)]).size;
			if (batchSelectedCount) batchSelectedCount.textContent = t("已选 {0} 个", [targetTotal]);
			// Never grey out silently: a click explains what is missing
			// (paths, targets, or an unreadable app_profiles.conf).
			batchWriteBtn.disabled = applying;
		}

		function renderBatchExistingPaths() {
			if (!batchExistingWrap || !batchExisting) return;
			const existing = collectExistingPaths();
			batchExistingWrap.hidden = !existing.length;
			const fragment = document.createDocumentFragment();
			for (const path of existing) {
				const chip = node("button", "batchChip", path);
				chip.type = "button";
				const active = batchPaths.includes(path);
				chip.setAttribute("aria-pressed", String(active));
				chip.addEventListener("click", () => {
					batchErrorCode = "";
					const idx = batchPaths.indexOf(path);
					if (idx >= 0) batchPaths.splice(idx, 1);
					else if (batchPaths.length < codec.maxPaths) batchPaths.push(path);
					else batchErrorCode = "full";
					renderBatchPaths();
					renderBatchTargets();
				});
				fragment.append(chip);
			}
			batchExisting.replaceChildren(fragment);
		}

		function renderBatchPaths() {
			if (!batchPathList) return;
			const fragment = document.createDocumentFragment();
			batchPaths.forEach((path, index) => {
				const li = node("li");
				// Only drops the path from this batch; rules change through
				// "从所选目标移除" + "批量写入草稿".
				const remove = node("button", "textButton", t("移出"));
				remove.type = "button";
				remove.setAttribute("aria-label", t("从本次批量操作中移出路径") + ": " + path);
				remove.addEventListener("click", () => {
					batchPaths.splice(index, 1);
					renderBatchPaths();
					renderBatchTargets();
					(batchPathList.querySelectorAll("button")[index] || batchPathInput).focus();
				});
				li.append(node("code", "", path), remove);
				fragment.append(li);
			});
			batchPathList.replaceChildren(fragment);
			if (batchPathCount) batchPathCount.textContent = String(batchPaths.length);
			if (batchPathEmpty) batchPathEmpty.hidden = !!batchPaths.length;
			renderBatchExistingPaths();
			updateBatchPathError();
			updateBatchWriteButton();
		}

		function batchTargetCandidates() {
			const query = (batchTargetSearch?.value || "").trim().toLowerCase();
			const out = [];
			for (const key of manualUidKeys()) {
				const uid = codec.uidFromKey(key);
				const subtitle = manualUidSubtitle(uid);
				if (!query || String(uid).includes(query) || subtitle.toLowerCase().includes(query)) {
					out.push({ key, isUid: true, uid: String(uid), label: "UID " + uid, subtitle, system: false });
				}
			}
			if (state === "ready") {
				for (const app of entries) {
					const key = draftKey(app);
					if (key.startsWith("?:")) continue;
					if (!matches(app, query)) continue;
					out.push({ key, isUid: false, uid: app.uid, label: app.label || app.pkg, subtitle: app.pkg, system: !!app.system });
				}
			}
			return out;
		}

		function renderBatchTargets() {
			if (!batchTargetList) return;
			const all = batchTargetCandidates();
			const shown = all.slice(0, batchLimit);
			const fragment = document.createDocumentFragment();
			for (const item of shown) {
				const li = node("li");
				const label = node("label", "batchTargetRow");
				const cb = document.createElement("input");
				cb.type = "checkbox";
				cb.checked = batchSelected.has(item.key);
				cb.dataset.batchKey = item.key;
				cb.addEventListener("change", () => {
					if (cb.checked) batchSelected.add(item.key);
					else batchSelected.delete(item.key);
					updateBatchWriteButton();
				});
				const info = node("span", "directoryInfo");
				info.append(node("strong", "", item.label), node("span", "hint", item.subtitle));
				if (item.system) info.append(node("span", "hint", t("系统应用")));
				const meta = node("span", "directoryMeta");
				meta.append(node("span", "uid", item.isUid ? t("手动 UID") : uidText(item)));
				const existingPaths = lastSaved(item.key).paths;
				if (batchPaths.length) {
					const matchedCount = batchPaths.filter(p => existingPaths.includes(p)).length;
					if (matchedCount === batchPaths.length) meta.append(node("span", "directoryBadge", t("已包含")));
					else if (matchedCount > 0) meta.append(node("span", "directoryBadge", t("包含 {0}/{1}", [matchedCount, batchPaths.length])));
				} else {
					const badge = badgeForKey(item.key);
					if (badge) meta.append(node("span", "directoryBadge", badge));
				}
				label.append(cb, info, meta);
				li.append(label);
				fragment.append(li);
			}
			batchTargetList.replaceChildren(fragment);
			batchTargetList.hidden = !shown.length;
			if (!stored && storedError && batchStatus) batchStatus.textContent = storedErrorText();
			if (batchMore) batchMore.hidden = shown.length === all.length;
			if (batchTargetStatus) {
				if (state === "loading") batchTargetStatus.textContent = t("正在加载应用...");
				else if (state === "error" && !all.length) batchTargetStatus.textContent = t("无法读取应用列表，请确认已在 KernelSU WebUI 中打开后重试。");
				else if (!all.length) batchTargetStatus.textContent = t("没有匹配的目标");
				else if (shown.length < all.length) batchTargetStatus.textContent = t("已显示 {0} 个，共匹配 {1} 个目标", [shown.length, all.length]);
				else batchTargetStatus.textContent = t("共 {0} 个可选目标", [all.length]);
			}
			updateBatchWriteButton();
		}

		function renderBatchPanel() {
			if (!batchPathList) return;
			if (batchAddOptions) batchAddOptions.hidden = batchAction() !== "add";
			renderBatchPaths();
			renderBatchTargets();
		}

		function openBatchPanel() {
			disarm();
			previousScroll = document.scrollingElement?.scrollTop || 0;
			batchPaths = [];
			batchSelected = new Set();
			batchLimit = pageSize;
			batchErrorCode = "";
			if (batchPathInput) batchPathInput.value = "";
			if (batchExtraUids) batchExtraUids.value = "";
			if (batchTargetSearch) batchTargetSearch.value = "";
			if (batchStatus) batchStatus.textContent = "";
			if (batchSystemInput) batchSystemInput.checked = includeSystem.checked;
			const addRadio = document.querySelector('input[name="batchAction"][value="add"]');
			if (addRadio) addRadio.checked = true;
			if (batchEnableTarget) batchEnableTarget.checked = true;
			if (batchFilterDir) batchFilterDir.checked = true;
			if (state === "idle") void refresh();
			renderBatchPanel();
			navigate("batchPaths");
			by("batchPathsTitle")?.focus({ preventScroll: true });
		}

		// Paths of this batch, including one typed but not yet added.
		function pendingBatchPaths() {
			const paths = batchPaths.slice();
			const typed = batchPathInput ? batchPathInput.value.trim() : "";
			if (typed && codec.validPath(typed) && !paths.includes(typed)) paths.push(typed);
			return paths;
		}

		function commitBatchDrafts() {
			if (applying) return;
			batchStatus.textContent = "";
			if (!stored) {
				batchStatus.textContent = storedError ? storedErrorText()
					: t("正在读取模块已有规则，请稍后再试；如持续出现请点列表页的刷新。");
				return;
			}
			const paths = batchPaths.slice();
			const pendingPath = batchPathInput ? batchPathInput.value.trim() : "";
			if (pendingPath) {
				if (!codec.validPath(pendingPath)) {
					batchErrorCode = "invalid";
					updateBatchPathError();
					batchPathInput.focus();
					return;
				}
				if (!paths.includes(pendingPath)) paths.push(pendingPath);
			}
			if (!paths.length) {
				batchStatus.textContent = t("请先添加至少一条隐藏路径。");
				return;
			}
			const extra = parseExtraUids(batchExtraUids?.value || "");
			if (extra.invalid) {
				batchStatus.textContent = t("无效的普通应用 UID：{0}（尾号须在 10000–19999）。", [extra.invalid]);
				batchExtraUids?.focus();
				return;
			}
			const targets = new Set([...batchSelected, ...extra.uids.map(codec.uidKey)]);
			if (!targets.size) {
				batchStatus.textContent = t("请至少选择一个应用或填写一个手动 UID。");
				return;
			}

			const action = batchAction();
			const enableTarget = !!batchEnableTarget?.checked;
			const filterDir = !!batchFilterDir?.checked;
			const proposed = new Map();
			for (const key of targets) {
				const next = copyDraft(lastSaved(key));
				if (action === "add") {
					for (const path of paths) {
						if (!next.paths.includes(path)) next.paths.push(path);
					}
					if (next.paths.length > codec.maxPaths) {
						batchStatus.textContent = t("单个目标的路径数超过 {0} 条上限，未写入草稿。", [codec.maxPaths]);
						return;
					}
					if (enableTarget) next.enabled = true;
					if (filterDir) next.filterDirectory = true;
				} else {
					next.paths = next.paths.filter(path => !paths.includes(path));
				}
				proposed.set(key, next);
			}

			// Verify combined active path count against the kernel limit before mutating saved drafts.
			const mergedKeys = new Set([...stored.keys(), ...saved.keys(), ...proposed.keys()]);
			let totalActive = 0;
			for (const key of mergedKeys) {
				const rule = proposed.get(key) ?? saved.get(key) ?? stored.get(key);
				if (rule && rule.enabled) totalActive += rule.paths.length;
			}
			if (totalActive > codec.maxPaths) {
				batchStatus.textContent = t("合并后启用的路径总数为 {0} 条，超过 {1} 条上限，未写入草稿。", [totalActive, codec.maxPaths]);
				return;
			}

			disarm();
			for (const uid of extra.uids) manualSessionUids.add(codec.uidKey(uid));
			for (const [key, next] of proposed) {
				editing.set(key, copyDraft(next));
				if (equal(next, fromDisk(key))) saved.delete(key);
				else saved.set(key, copyDraft(next));
			}
			navigate("apps");
			renderList();
			applyState.textContent = action === "add"
				? t("已为 {0} 个目标写入 {1} 条路径草稿，点击「应用到模块」生效。", [targets.size, paths.length])
				: t("已从 {0} 个目标移除 {1} 条路径草稿，点击「应用到模块」生效。", [targets.size, paths.length]);
			document.scrollingElement?.scrollTo?.(0, previousScroll);
		}

		by("directoryBackBtn").addEventListener("click", () => {
			syncDraftToSaved();
			navigate("apps");
			renderList();
			const prev = [...document.querySelectorAll("#directoryList button, #manualUidList button")].find(button => button.dataset.directoryKey === selectedKey);
			(prev || search).focus({ preventScroll: true });
			document.scrollingElement?.scrollTo?.(0, previousScroll);
		});
		by("openBatchPathsBtn")?.addEventListener("click", openBatchPanel);
		by("batchBackBtn")?.addEventListener("click", () => {
			navigate("apps");
			by("openBatchPathsBtn")?.focus({ preventScroll: true });
			document.scrollingElement?.scrollTo?.(0, previousScroll);
		});
		applyButton.addEventListener("click", () => {
			if (applyButton.disabled) return;
			// Applying changes what the module does, so the first click only
			// arms the action and the second one within five seconds runs it.
			if (!armed) {
				armed = true;
				applyState.textContent = t("再点一次「应用到模块」确认；规则会写入模块并热重载。");
				clearTimeout(armTimer);
				armTimer = setTimeout(disarm, 5000);
				return;
			}
			disarm();
			void applySavedDrafts();
		});
		search.addEventListener("input", () => { limit = pageSize; renderList(); });
		includeSystem.addEventListener("change", () => {
			if (batchSystemInput) batchSystemInput.checked = includeSystem.checked;
			void refresh();
		});
		by("refreshDirectoryBtn").addEventListener("click", () => {
			disarm();
			void refresh({ reloadStored: true });
		});
		more.addEventListener("click", () => { limit += pageSize; renderList(); });

		manualUidInput?.addEventListener("input", () => { manualErrorText = ""; updateManualUidError(); });
		by("manualUidForm")?.addEventListener("submit", event => {
			event.preventDefault();
			const uid = codec.validAppUid(manualUidInput.value);
			if (uid === null) {
				manualErrorText = t("请输入有效的普通应用 UID（尾号 10000–19999，例如 10519 或 99910234）。");
				updateManualUidError();
				manualUidInput.focus();
				return;
			}
			manualErrorText = "";
			manualUidInput.value = "";
			updateManualUidError();
			const key = codec.uidKey(uid);
			manualSessionUids.add(key);
			renderManualUids();
			showDetail(makeUidEntry(uid));
		});

		input.addEventListener("input", () => { pathError = ""; updatePathError(); });
		enable.addEventListener("change", () => {
			if (!current) return;
			draft().enabled = enable.checked;
			syncDraftToSaved();
			paintDraft();
		});
		filter.addEventListener("change", () => {
			if (!current) return;
			draft().filterDirectory = filter.checked;
			syncDraftToSaved();
			paintDraft();
		});
		by("draftPathForm").addEventListener("submit", event => {
			event.preventDefault();
			if (!current) return;
			const path = input.value.trim();
			if (!codec.validPath(path)) pathError = "invalid";
			else if (draft().paths.includes(path)) pathError = "duplicate";
			else if (draft().paths.length >= codec.maxPaths) pathError = "full";
			else {
				pathError = "";
				draft().paths.push(path);
				input.value = "";
				syncDraftToSaved();
				paintPaths();
				paintDraft();
				void refreshDetailPathProbes();
			}
			updatePathError();
			input.focus();
		});
		save.addEventListener("click", () => {
			if (!current || save.disabled) return;
			disarm();
			syncDraftToSaved();
			detailBaseline = copyDraft(draft());
			paintDraft();
			const canApply = !!stored && canApplyProfiles();
			notify(t("草稿已保存，需「应用到模块」后生效。"), canApply ? {
				actionLabel: t("去应用"),
				onAction: () => {
					syncDraftToSaved();
					navigate("apps");
					renderList();
					applyButton.focus({ preventScroll: true });
				},
			} : {});
		});
		discard.addEventListener("click", () => {
			if (!current || discard.disabled) return;
			editing.set(selectedKey, copyDraft(fromDisk(selectedKey)));
			saved.delete(selectedKey);
			detailBaseline = copyDraft(draft());
			input.value = "";
			pathError = "";
			updateApplyButton();
			paintDetail();
			void refreshDetailPathProbes();
			enable.focus();
			notify(t("已撤销更改，恢复为模块当前规则。"));
		});

		// Bring the manual UID section into view after leaving the detail page,
		// so a removal (or its undo) is visible instead of landing at the top.
		function revealManualUid(key) {
			const panel = by("blacklistUidPanel");
			if (panel) panel.open = true;
			const rowButton = [...(manualUidList?.querySelectorAll("button") || [])].find(button => button.dataset.directoryKey === key);
			// Without a row (a discarded session-only UID), focus the section
			// summary: focusing the UID text input pops up the soft keyboard.
			const target = rowButton || panel?.querySelector("summary");
			target?.focus({ preventScroll: true });
			(rowButton || panel)?.scrollIntoView?.({ block: "center" });
		}

		removeManualUidBtn?.addEventListener("click", async () => {
			if (!current?.isUid || typeof confirmDialog !== "function") return;
			const key = selectedKey;
			const uid = codec.uidFromKey(key);
			const onDisk = !!stored?.has(key);
			const choice = await confirmDialog({
				title: t("删除 UID {0} 的规则？", [uid]),
				message: onDisk
					? t("将删除此 UID 的全部隐藏路径与开关。删除会先记为草稿，点击「应用到模块」后才会从模块中移除。")
					: t("此 UID 尚未应用到模块，删除后会丢弃它的草稿。"),
				actions: [
					{ id: "remove", label: t("删除"), cls: "primary dangerFill" },
					{ id: "cancel", label: t("取消"), cls: "textButton" },
				],
			});
			if (choice !== "remove" || selectedKey !== key) return;
			disarm();
			// Snapshot for Undo: restores the draft exactly as it was.
			const before = {
				editing: editing.has(key) ? copyDraft(editing.get(key)) : null,
				saved: saved.has(key) ? copyDraft(saved.get(key)) : null,
				session: manualSessionUids.has(key),
			};
			if (onDisk) {
				editing.set(key, emptyDraft());
				saved.set(key, emptyDraft());
			} else {
				editing.delete(key);
				saved.delete(key);
				manualSessionUids.delete(key);
			}
			current = null;
			updateApplyButton();
			navigate("apps");
			renderList();
			revealManualUid(key);
			notify(onDisk
				? t("UID {0} 已标记为待删除，点击「应用到模块」后生效。", [uid])
				: t("已删除 UID {0} 的草稿。", [uid]), {
				actionLabel: t("撤销"),
				onAction: () => {
					// Re-derive the draft against the current disk state, which
					// may have changed if Apply ran before Undo was pressed.
					const restored = before.saved ?? before.editing;
					if (restored) {
						editing.set(key, copyDraft(restored));
						if (equal(restored, fromDisk(key))) saved.delete(key);
						else saved.set(key, copyDraft(restored));
					} else {
						editing.delete(key);
						saved.delete(key);
					}
					if (before.session || (restored && !stored?.has(key))) manualSessionUids.add(key);
					updateApplyButton();
					renderList();
					if (by("appsPanel")?.classList.contains("active")) revealManualUid(key);
					notify(t("已恢复 UID {0}。", [uid]));
				},
			});
		});

		batchPathInput?.addEventListener("input", () => {
			batchErrorCode = "";
			updateBatchPathError();
			updateBatchWriteButton();
		});
		by("batchPathForm")?.addEventListener("submit", event => {
			event.preventDefault();
			const path = batchPathInput.value.trim();
			if (!codec.validPath(path)) batchErrorCode = "invalid";
			else if (batchPaths.includes(path)) batchErrorCode = "duplicate";
			else if (batchPaths.length >= codec.maxPaths) batchErrorCode = "full";
			else {
				batchErrorCode = "";
				batchPaths.push(path);
				batchPathInput.value = "";
				renderBatchPaths();
				renderBatchTargets();
			}
			updateBatchPathError();
			batchPathInput.focus();
		});
		for (const radio of document.querySelectorAll('input[name="batchAction"]')) {
			radio.addEventListener("change", () => {
				if (batchAddOptions) batchAddOptions.hidden = batchAction() !== "add";
			});
		}
		batchTargetSearch?.addEventListener("input", () => { batchLimit = pageSize; renderBatchTargets(); });
		batchSystemInput?.addEventListener("change", () => {
			includeSystem.checked = batchSystemInput.checked;
			void refresh();
		});
		batchExtraUids?.addEventListener("input", () => {
			batchStatus.textContent = "";
			updateBatchWriteButton();
		});
		by("batchSelectVisibleBtn")?.addEventListener("click", () => {
			for (const item of batchTargetCandidates()) batchSelected.add(item.key);
			renderBatchTargets();
		});
		// Removing applied paths: tick every target whose rule already has them.
		by("batchSelectContainingBtn")?.addEventListener("click", () => {
			const paths = pendingBatchPaths();
			batchStatus.textContent = "";
			if (!paths.length) {
				batchStatus.textContent = t("请先添加至少一条隐藏路径。");
				return;
			}
			let count = 0;
			for (const item of batchTargetCandidates()) {
				if (lastSaved(item.key).paths.some(path => paths.includes(path))) {
					batchSelected.add(item.key);
					count += 1;
				}
			}
			renderBatchTargets();
			batchStatus.textContent = count
				? t("已选中 {0} 个包含这些路径的目标。", [count])
				: t("当前结果中没有包含这些路径的目标。");
		});
		by("batchClearTargetsBtn")?.addEventListener("click", () => {
			batchSelected.clear();
			if (batchExtraUids) batchExtraUids.value = "";
			renderBatchTargets();
		});
		batchMore?.addEventListener("click", () => { batchLimit += pageSize; renderBatchTargets(); });
		batchWriteBtn?.addEventListener("click", commitBatchDrafts);

		window.addEventListener("beforeunload", event => {
			if (saved.size > 0) {
				event.preventDefault();
				event.returnValue = "";
			}
		});

		updateApplyButton();
		return {
			showList() { if (state === "idle") void refresh(); else renderList(); },
			reloadStored,
			refreshText() { renderList(); if (current) paintDetail(); renderBatchPanel(); },
			hasPendingDrafts() { return saved.size > 0; },
			applyPendingDrafts() { disarm(); return applySavedDrafts(); },
			getProfileSummary() { return profileSummary(false); },
		};
	}

	window.PathMaskAppDirectory = { mount, setIcon };
})();
