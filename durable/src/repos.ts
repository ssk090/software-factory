// The repository catalog (REPOS_FILE): every Chip1 repo the factory reasons about, UI and backend,
// with its layer, language, purpose and local checkout. Agents search the code index and context
// across all of them, so a ticket that mentions accounts can find whether the change belongs in
// chip1-webui, chip1-account, chip1-api-hub, chip1-transaction or a DB change.
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export type CatalogRepo = {
	readonly name: string;
	/** UI, Backend, Backend (shared), Backend (DB), Infra/tooling, Other. */
	readonly layer: string;
	readonly language: string;
	readonly purpose: string;
	readonly url: string;
	/** The local checkout path (resolved from REPOS_DIR). */
	readonly path: string;
	/** Where the entry was found: local checkout, changelog-services config, or the GitHub org. */
	readonly source: string;
	/** Optional base branch override for this backend repo (empty: BACKEND_BASE). */
	readonly base: string;
};

type RawRepo = Partial<Record<keyof CatalogRepo, unknown>>;

/** Parse a catalog file. A bad file fails loudly: a typo must not silently shrink every search. */
export function loadRepoCatalog(file: string, reposDir: string): CatalogRepo[] {
	let parsed: { repos?: unknown };
	try {
		parsed = JSON.parse(readFileSync(file, "utf8")) as { repos?: unknown };
	} catch (error) {
		throw new Error(`${file}: cannot read REPOS_FILE: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!Array.isArray(parsed.repos)) throw new Error(`${file}: repos must be an array`);
	const seen = new Set<string>();
	const out: CatalogRepo[] = [];
	for (const raw of parsed.repos as RawRepo[]) {
		const name = typeof raw?.name === "string" ? raw.name.trim() : "";
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`${file}: repo name "${String(raw?.name)}" is not a plain name`);
		if (seen.has(name)) throw new Error(`${file}: repo "${name}" is listed twice`);
		seen.add(name);
		const path = typeof raw.path === "string" && raw.path.trim() !== "" ? raw.path.trim() : name;
		out.push({
			name,
			layer: typeof raw.layer === "string" ? raw.layer : "Other",
			language: typeof raw.language === "string" ? raw.language : "",
			purpose: typeof raw.purpose === "string" ? raw.purpose : "",
			url: typeof raw.url === "string" ? raw.url : "",
			path: isAbsolute(path) ? path : resolve(reposDir, path),
			source: typeof raw.source === "string" ? raw.source : "local",
			base: typeof raw.base === "string" ? raw.base.trim() : "",
		});
	}
	return out;
}

/** The repo map line a prompt or a context file uses: "chip1-webui (UI, TypeScript), ...". */
export const repoMap = (repos: readonly CatalogRepo[]): string =>
	repos.map((r) => `${r.name} (${[r.layer, r.language].filter(Boolean).join(", ")})`).join(", ");
