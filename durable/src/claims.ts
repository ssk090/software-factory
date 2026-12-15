// File and symbol claims across parallel tickets: a ticket's plan declares what it will touch
// (claims.json next to plan.md); the registry lives in a durable session doc while the ticket is
// active; overlapping claims make the second ticket wait (or warn with CLAIMS=warn) and a coder's
// unplanned files re-check and update the claim. Shared manifests/lockfiles are ignored.
import { defineDoc } from "@earendil-works/pi-durable";
import type { Tx } from "@earendil-works/pi-durable";

export type Claim = { repo: string; paths: string[]; symbols?: string[] };
export type PlanClaims = { claims: Claim[] };
export type ClaimEntry = { ticketId: string; cid: string; repo: string; paths: string[]; symbols: string[]; updatedAt: number };
export type ClaimConflict = { ticketId: string; cid: string; repo: string; path?: string; symbol?: string };

export const ClaimsDoc = defineDoc<{ entries: Record<string, ClaimEntry> }>({
	kind: "factory.claims",
	version: 1,
	scope: "session",
	initial: () => ({ entries: {} }),
});

const SHARED_PATH = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|\.npmrc|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|poetry\.lock|uv\.lock|pyproject\.toml|requirements[^/]*\.txt|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties)$/i;
export const isSharedPath = (path: string): boolean => SHARED_PATH.test(path.replace(/^\.\//, ""));
export const claimKey = (ticketId: string, repo: string) => `${ticketId}\u0000${repo}`;

const normalizePath = (path: string): string => path.trim().replace(/^\.\//, "").replace(/\\/g, "/").replace(/\/+$/, "");
const isDirectory = (path: string, original: string): boolean => original.trim().endsWith("/") || !/\.[A-Za-z0-9]+$/.test(path);

const globRe = (pattern: string): RegExp => {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*\//g, "\u0000")
		.replace(/\*\*/g, "\u0001")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/\u0000/g, "(?:.*/)?")
		.replace(/\u0001/g, ".*");
	return new RegExp(`^${escaped}$`);
};

/** Whether two claimed paths conflict: same path, a path inside a directory, or a glob match. */
export function pathConflict(aRaw: string, bRaw: string): boolean {
	const a = normalizePath(aRaw);
	const b = normalizePath(bRaw);
	if (a === "" || b === "") return false;
	if (a === b) return true;
	const aGlob = /[*?]/.test(a);
	const bGlob = /[*?]/.test(b);
	if (aGlob && !bGlob && globRe(a).test(b)) return true;
	if (bGlob && !aGlob && globRe(b).test(a)) return true;
	if (aGlob && bGlob && a === b) return true;
	if (isDirectory(a, aRaw) && b.startsWith(`${a}/`)) return true;
	if (isDirectory(b, bRaw) && a.startsWith(`${b}/`)) return true;
	return false;
}

/** Conflicts between a ticket's planned claims and the active claims of other tickets. */
export function findClaimConflicts(entries: Record<string, ClaimEntry>, ticketId: string, claims: readonly Claim[]): ClaimConflict[] {
	const conflicts: ClaimConflict[] = [];
	const others = Object.values(entries).filter((entry) => entry.ticketId !== ticketId);
	for (const claim of claims) {
		const repo = claim.repo.toLowerCase();
		const paths = claim.paths.filter((p) => !isSharedPath(p));
		const symbols = claim.symbols ?? [];
		for (const other of others) {
			if (other.repo.toLowerCase() !== repo) continue;
			for (const mine of paths) {
				const hit = other.paths.filter((p) => !isSharedPath(p)).find((theirs) => pathConflict(mine, theirs));
				if (hit !== undefined) {
					conflicts.push({ ticketId: other.ticketId, cid: other.cid, repo: other.repo, path: `${mine} overlaps ${hit}` });
					break;
				}
			}
			for (const symbol of symbols) {
				if (other.symbols.includes(symbol)) conflicts.push({ ticketId: other.ticketId, cid: other.cid, repo: other.repo, symbol });
			}
		}
	}
	const seen = new Set<string>();
	return conflicts.filter((c) => {
		const key = `${c.ticketId}|${c.path ?? ""}|${c.symbol ?? ""}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Parse and validate RUN_DIR/claims.json; missing returns null (older runs have no claims). */
export function parseClaims(text: string, label = "claims.json"): { ok: true; claims: Claim[] } | { ok: false; faults: string[] } | null {
	if (text.trim() === "") return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, faults: [`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] };
	}
	const list = Array.isArray(raw) ? raw : (raw as { claims?: unknown } | null)?.claims;
	if (!Array.isArray(list)) return { ok: false, faults: [`${label} must be an array or { "claims": [...] }`] };
	const faults: string[] = [];
	const claims: Claim[] = [];
	for (const [i, item] of list.entries()) {
		if (typeof item !== "object" || item === null) {
			faults.push(`claims[${i}] must be an object`);
			continue;
		}
		const row = item as Record<string, unknown>;
		const repo = typeof row.repo === "string" ? row.repo.trim() : "";
		if (repo === "") faults.push(`claims[${i}].repo is required`);
		const rawPaths = row.paths ?? row.dirs ?? [];
		if (!Array.isArray(rawPaths) || rawPaths.some((p) => typeof p !== "string" || p.trim() === "")) {
			faults.push(`claims[${i}].paths must be an array of non-empty strings`);
			continue;
		}
		const paths = (rawPaths as string[]).map((p) => p.trim());
		const bad = paths.find((p) => p.startsWith("/") || p.split("/").includes(".."));
		if (bad !== undefined) faults.push(`claims[${i}].paths entry ${bad} must be repo-relative`);
		const symbols = Array.isArray(row.symbols) ? row.symbols.filter((s): s is string => typeof s === "string" && s.trim() !== "") : [];
		if (row.symbols !== undefined && !Array.isArray(row.symbols)) faults.push(`claims[${i}].symbols must be an array of strings`);
		if (paths.length === 0 && symbols.length === 0) faults.push(`claims[${i}] must claim at least one path or symbol`);
		if (faults.length === 0) claims.push({ repo, paths, ...(symbols.length > 0 ? { symbols } : {}) });
	}
	if (faults.length > 0) return { ok: false, faults };
	return { ok: true, claims };
}

/** Replace a ticket's entries in the registry with its current claims. */
export function registerClaims(tx: Tx, doc: { entries: Record<string, ClaimEntry> }, ticketId: string, cid: string, claims: readonly Claim[], now = Date.now()): void {
	for (const key of Object.keys(doc.entries)) if (doc.entries[key]!.ticketId === ticketId) delete doc.entries[key];
	for (const claim of claims) {
		const paths = claim.paths.filter((p) => !isSharedPath(p));
		const symbols = (claim.symbols ?? []).slice();
		if (paths.length === 0 && symbols.length === 0) continue;
		doc.entries[claimKey(ticketId, claim.repo)] = { ticketId, cid, repo: claim.repo, paths, symbols, updatedAt: now };
	}
}

/** Remove every active claim of a ticket (finish, stop, block, forget). */
export function releaseClaims(_tx: Tx, doc: { entries: Record<string, ClaimEntry> }, ticketId: string): number {
	let removed = 0;
	for (const key of Object.keys(doc.entries)) {
		if (doc.entries[key]!.ticketId !== ticketId) continue;
		delete doc.entries[key];
		removed++;
	}
	return removed;
}

/** Add newly changed files to a ticket's existing claims (or create a claim for the primary repo). */
export function extendClaims(doc: { entries: Record<string, ClaimEntry> }, ticketId: string, cid: string, repo: string, extra: readonly string[], now = Date.now()): string[] {
	const key = claimKey(ticketId, repo);
	const existing = doc.entries[key];
	const added: string[] = [];
	for (const raw of extra) {
		if (isSharedPath(raw)) continue;
		const path = normalizePath(raw);
		if (path === "") continue;
		const covered = existing?.paths.some((p) => pathConflict(path, p)) || false;
		if (covered) continue;
		added.push(path);
	}
	if (added.length === 0) return [];
	const entry: ClaimEntry = existing ?? { ticketId, cid, repo, paths: [], symbols: [], updatedAt: now };
	entry.paths = [...entry.paths, ...added];
	entry.updatedAt = now;
	doc.entries[key] = entry;
	return added;
}
