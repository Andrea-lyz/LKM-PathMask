(() => {
	"use strict";

	const maxProfiles = 1024;
	const maxPaths = 256;
	const maxConfigBytes = 131072;
	const maxUser = 21474;
	const maxUid = 2147483647;
	const packagePattern = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)*$/;

	function byteLength(text) {
		let count = 0;
		for (const ch of text) {
			const code = ch.codePointAt(0);
			if (code >= 0xd800 && code <= 0xdfff) return Infinity;
			count += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
		}
		return count;
	}

	function stripPathPrefixes(path) {
		let inner = String(path || "");
		if (/^any:[A-Za-z0-9_-]+:/.test(inner)) inner = inner.replace(/^any:[A-Za-z0-9_-]+:/, "");
		if (inner.startsWith("dir:")) inner = inner.slice(4);
		return inner;
	}

	function isDynamicPath(path) {
		if (typeof path !== "string") return false;
		if (/^(?:any:[A-Za-z0-9_-]+:|dir:)/.test(path)) return true;
		return /\?\?\?|[*?[]/.test(path);
	}

	function validPath(path) {
		if (typeof path !== "string" || path !== path.trim() || path.length > 255
			|| /[,;\x00-\x1f\x7f]/.test(path) || byteLength(path) > 255) return false;
		const noGroup = path.replace(/^any:[A-Za-z0-9_-]+:/, "");
		const hasDir = noGroup.startsWith("dir:");
		const inner = hasDir ? noGroup.slice(4) : noGroup;
		if (!inner.startsWith("/") || /^\/+$/u.test(inner)) return false;
		if (hasDir) {
			const trimmed = inner.replace(/\/+$/u, "");
			if (trimmed.lastIndexOf("/") <= 0) return false;
		}
		return true;
	}

	function validAppUid(value) {
		const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value)
			: typeof value === "string" ? value.trim() : "";
		if (!/^[1-9][0-9]*$/.test(text)) return null;
		const uid = Number(text);
		if (!Number.isSafeInteger(uid) || uid > maxUid) return null;
		const appId = uid % 100000;
		return appId >= 10000 && appId <= 19999 ? uid : null;
	}

	const uidKey = uid => "uid:" + uid;
	const isUidKey = key => typeof key === "string" && key.startsWith("uid:") && validAppUid(key.slice(4)) !== null;
	const uidFromKey = key => typeof key === "string" && key.startsWith("uid:") ? validAppUid(key.slice(4)) : null;

	function appKey(app) {
		const uid = /^\d+$/.test(app.uid) ? Number(app.uid) : NaN;
		const user = Number.isSafeInteger(uid) ? Math.floor(uid / 100000) : "?";
		return user + ":" + app.pkg;
	}

	const keyOf = row => row.uid !== undefined ? uidKey(row.uid) : (row.userId ?? "?") + ":" + row.packageName;
	const record = value => !!value && typeof value === "object" && !Array.isArray(value);
	function cleanFlagsAndPaths(row) {
		if (!record(row) || typeof row.enabled !== "boolean" || typeof row.filterDirectory !== "boolean"
			|| !Array.isArray(row.paths) || row.paths.length > maxPaths
			|| !row.paths.every(validPath) || new Set(row.paths).size !== row.paths.length) return null;
		return { enabled: row.enabled, filterDirectory: row.filterDirectory, paths: row.paths.slice() };
	}
	function cleanProfile(row) {
		const base = cleanFlagsAndPaths(row);
		if (!base) return null;
		if (row.uid !== undefined) {
			const uid = validAppUid(row.uid);
			return uid === null ? null : { uid, ...base };
		}
		if (typeof row.packageName !== "string" || row.packageName.length > 255
			|| !packagePattern.test(row.packageName)
			|| !(row.userId === null || Number.isSafeInteger(row.userId) && row.userId >= 0 && row.userId <= maxUser)) return null;
		return { packageName: row.packageName, userId: row.userId, ...base };
	}

	// Same reading as pm_parse_app_profiles in app-profiles.sh: a `path` line
	// before any app/uid line and a repeated path of one rule are ignored with
	// a warning; anything else that is malformed rejects the whole text.
	// Returns { profiles, warnings: [{ line, reason, text }], error } where
	// profiles is null exactly when error is set.
	function decodeRulesReport(text) {
		const warnings = [];
		const fail = (line, reason, raw) => ({ profiles: null, warnings, error: { line, reason, text: shown(raw) } });
		if (typeof text !== "string") return fail(0, "unreadable configuration", "");
		if (text.length > maxConfigBytes || byteLength(text) > maxConfigBytes)
			return fail(0, "configuration exceeds " + maxConfigBytes + " bytes", "");
		const profiles = new Map();
		let current = null;
		const lines = text.split("\n");
		if (lines.length && lines[lines.length - 1] === "") lines.pop();
		for (let index = 0; index < lines.length; index += 1) {
			const number = index + 1;
			const line = lines[index].replace(/\r$/, "");
			if (/^ *$|^#/.test(line)) continue;
			const header = /^app +(0|[1-9][0-9]*) +([^ ]+) +([01]) +([01]) *$/.exec(line);
			const uidHeader = header ? null : /^uid +([1-9][0-9]*) +([01]) +([01]) *$/.exec(line);
			if (header || uidHeader) {
				const profile = header
					? cleanProfile({ userId: Number(header[1]), packageName: header[2],
						enabled: header[3] === "1", filterDirectory: header[4] === "1", paths: [] })
					: cleanProfile({ uid: uidHeader[1],
						enabled: uidHeader[2] === "1", filterDirectory: uidHeader[3] === "1", paths: [] });
				if (!profile) return fail(number, header ? "invalid app line" : "invalid uid line", line);
				if (profiles.size >= maxProfiles) return fail(number, "more than " + maxProfiles + " app/uid entries", line);
				if (profiles.has(keyOf(profile))) return fail(number, header ? "duplicate app entry" : "duplicate uid entry", line);
				current = { enabled: profile.enabled, filterDirectory: profile.filterDirectory, paths: [] };
				profiles.set(keyOf(profile), current);
			} else if (line.startsWith("path ")) {
				const path = line.slice(5);
				if (!validPath(path)) return fail(number, "invalid path", line);
				if (!current) warnings.push({ line: number, reason: "path without a preceding app/uid line", text: shown(line) });
				else if (current.paths.includes(path)) warnings.push({ line: number, reason: "duplicate path", text: shown(line) });
				else if (current.paths.length >= maxPaths) return fail(number, "more than " + maxPaths + " paths in one entry", line);
				else current.paths.push(path);
			} else if (/^(?:app|uid) /.test(line)) {
				return fail(number, line.startsWith("app ") ? "invalid app line" : "invalid uid line", line);
			} else return fail(number, "unrecognized line", line);
		}
		return { profiles, warnings, error: null };
	}

	// Printable, bounded copy of a configuration line for reports.
	function shown(line) {
		const text = String(line || "").replace(/[\x00-\x1f\x7f]/g, "?");
		return text.length > 96 ? text.slice(0, 96) + "..." : text;
	}

	function decodeRules(text) {
		return decodeRulesReport(text).profiles;
	}

	function encodeRules(profiles) {
		if (profiles.size > maxProfiles) return null;
		const out = [];
		let pathCount = 0;
		for (const [key, value] of [...profiles].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
			const uid = uidFromKey(key);
			let row = null;
			if (uid !== null) {
				row = cleanProfile({ ...value, uid });
			} else {
				const match = /^(0|[1-9][0-9]*):(.+)$/.exec(key);
				if (match) row = cleanProfile({ ...value, userId: Number(match[1]), packageName: match[2] });
			}
			if (!row) return null;
			if (row.enabled) pathCount += row.paths.length;
			if (pathCount > maxPaths) return null;
			out.push(row.uid !== undefined
				? "uid " + row.uid + " " + Number(row.enabled) + " " + Number(row.filterDirectory)
				: "app " + row.userId + " " + row.packageName + " " + Number(row.enabled) + " " + Number(row.filterDirectory));
			for (const path of row.paths) out.push("path " + path);
		}
		const text = out.length ? out.join("\n") + "\n" : "";
		return byteLength(text) <= maxConfigBytes ? { text, pathCount } : null;
	}

	// `cmd package list packages --user N -U` output -> Map(uid -> [package]).
	// Same record filter as pm_resolve_profile_uid in app-profiles.sh.
	function parseUidOwners(text) {
		const owners = new Map();
		for (const line of String(text || "").split(/\r?\n/)) {
			const match = /^package:([A-Za-z0-9_.]+) uid:([0-9]+)$/.exec(line.trim());
			if (!match) continue;
			const uid = Number(match[2]);
			if (!Number.isSafeInteger(uid)) continue;
			const list = owners.get(uid) || [];
			if (!list.includes(match[1])) list.push(match[1]);
			owners.set(uid, list);
		}
		return owners;
	}

	// Enabled app profiles with paths whose package shares its ordinary app
	// UID (sharedUserId) with other packages. service.sh refuses these, so
	// they have to become `uid` rules. ownersByUser: Map(user -> parseUidOwners()).
	function sharedUidConflicts(profiles, ownersByUser) {
		const out = [];
		if (!(profiles instanceof Map) || !(ownersByUser instanceof Map)) return out;
		for (const [key, rule] of profiles) {
			if (!rule?.enabled || !rule.paths?.length) continue;
			const match = /^(0|[1-9][0-9]*):(.+)$/.exec(key);
			if (!match) continue;
			const userId = Number(match[1]);
			const owners = ownersByUser.get(userId);
			if (!owners) continue;
			const hits = [...owners].filter(([, pkgs]) => pkgs.includes(match[2]));
			if (hits.length !== 1) continue;
			const [uid, pkgs] = hits[0];
			if (pkgs.length < 2 || validAppUid(uid) === null || Math.floor(uid / 100000) !== userId) continue;
			out.push({ key, userId, packageName: match[2], uid, others: pkgs.filter(pkg => pkg !== match[2]) });
		}
		return out;
	}

	window.PathMaskProfileDrafts = Object.freeze({
		validPath, stripPathPrefixes, isDynamicPath, validAppUid, appKey, uidKey, isUidKey, uidFromKey,
		decodeRules, decodeRulesReport, encodeRules, byteLength, maxPaths, maxConfigBytes, parseUidOwners, sharedUidConflicts,
	});
})();
