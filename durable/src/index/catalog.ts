// The multi-repo index catalog: every repo in REPOS_FILE gets its own store in state/index/<repoId>,
// and state/index/catalog.json records name -> repoId so sandboxed agents can search all of them
// without seeing host paths. buildCatalogIndexes runs on the host; catalog search works anywhere the
// index directory is mounted, including inside a ticket container.
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CatalogRepo } from "../repos.ts";
import type { IndexOptions } from "./options.ts";
import { searchIndexById, type Hit, type SearchMeta } from "./search.ts";
import { IndexStore } from "./store.ts";
import { indexStoreFor, repoIdOf, updateIndex, type UpdateResult } from "./sync.ts";

export type IndexCatalogEntry = {
	readonly name: string;
	readonly layer: string;
	readonly language: string;
	readonly purpose: string;
	readonly repoId: string;
};
export type IndexCatalog = { readonly updatedAt: number; readonly repos: readonly IndexCatalogEntry[] };

export const indexCatalogFile = (options: IndexOptions): string => join(options.dir, "catalog.json");

export async function readIndexCatalog(options: IndexOptions): Promise<IndexCatalog | null> {
	try {
		const parsed = JSON.parse(await readFile(indexCatalogFile(options), "utf8")) as Partial<IndexCatalog>;
		if (!Array.isArray(parsed.repos)) return null;
		return { updatedAt: Number(parsed.updatedAt ?? 0), repos: parsed.repos.filter((r): r is IndexCatalogEntry => typeof r?.name === "string" && typeof r?.repoId === "string") };
	} catch {
		return null;
	}
}

/** Write catalog.json for the repos with a local checkout; a missing checkout is skipped and named. */
export async function writeIndexCatalog(options: IndexOptions, repos: readonly CatalogRepo[], log: (line: string) => void = () => undefined): Promise<IndexCatalog> {
	const entries: IndexCatalogEntry[] = [];
	for (const repo of repos) {
		const ok = await stat(repo.path).then((s) => s.isDirectory(), () => false);
		if (!ok) {
			log(`index catalog: ${repo.name} has no checkout at ${repo.path}`);
			continue;
		}
		entries.push({ name: repo.name, layer: repo.layer, language: repo.language, purpose: repo.purpose, repoId: await repoIdOf(repo.path) });
	}
	const catalog: IndexCatalog = { updatedAt: Date.now(), repos: entries };
	await mkdir(options.dir, { recursive: true });
	await writeFile(`${indexCatalogFile(options)}.tmp`, `${JSON.stringify(catalog, null, 2)}\n`);
	await rename(`${indexCatalogFile(options)}.tmp`, indexCatalogFile(options));
	return catalog;
}

/** Build or update the index of every catalog repo that has a checkout, then refresh catalog.json. */
export async function buildCatalogIndexes(
	options: IndexOptions,
	repos: readonly CatalogRepo[],
	log: (line: string) => void,
	flags: { full?: boolean } = {},
): Promise<UpdateResult[]> {
	const out: UpdateResult[] = [];
	for (const repo of repos) {
		const ok = await stat(repo.path).then((s) => s.isDirectory(), () => false);
		if (!ok) {
			log(`index: ${repo.name} has no checkout at ${repo.path}, skipped`);
			continue;
		}
		try {
			const result = await updateIndex(options, repo.path, (line) => log(`${repo.name}: ${line}`), flags);
			out.push(result);
			log(`${repo.name}: ${result.status}, ${result.files} files, ${result.chunks} chunks${result.message ? ` (${result.message})` : ""}`);
		} catch (error) {
			log(`${repo.name}: index failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	await writeIndexCatalog(options, repos, log);
	return out;
}

export type CatalogRepoResult = {
	readonly name: string;
	readonly layer: string;
	readonly language: string;
	readonly purpose: string;
	readonly hits: readonly Hit[];
	readonly meta: SearchMeta;
};
export type CatalogSearch = {
	readonly query: string;
	readonly searched: number;
	readonly repos: readonly CatalogRepoResult[];
};

/** Search every indexed repository in the catalog (or the named ones) and keep the repos with hits. */
export async function searchCatalog(
	options: IndexOptions,
	query: string,
	hints: { k?: number; path?: string; repos?: readonly string[] } = {},
): Promise<CatalogSearch> {
	const catalog = await readIndexCatalog(options);
	if (catalog === null) return { query, searched: 0, repos: [] };
	const wanted = hints.repos === undefined ? null : new Set(hints.repos);
	const out: CatalogRepoResult[] = [];
	let searched = 0;
	for (const entry of catalog.repos) {
		if (wanted !== null && !wanted.has(entry.name)) continue;
		searched += 1;
		const result = await searchIndexById(options, entry.repoId, query, { k: hints.k ?? 3, path: hints.path ?? "" });
		if (result.hits.length === 0) continue;
		out.push({ name: entry.name, layer: entry.layer, language: entry.language, purpose: entry.purpose, hits: result.hits, meta: result.meta });
	}
	return { query, searched, repos: out };
}

/** The code map of one catalog repo or all of them, keyed by repo name. */
export async function catalogMaps(options: IndexOptions, names?: readonly string[]): Promise<Record<string, string | null>> {
	const catalog = await readIndexCatalog(options);
	if (catalog === null) return {};
	const wanted = names === undefined ? null : new Set(names);
	const out: Record<string, string | null> = {};
	for (const entry of catalog.repos) {
		if (wanted !== null && !wanted.has(entry.name)) continue;
		const { store } = await indexStoreFor(options, entry.repoId);
		out[entry.name] = (await store.description()) ?? null;
	}
	return out;
}

/** Store stats for every catalog repo, for `ff index repos` and `ff index status --all`. */
export async function catalogStatus(options: IndexOptions, names?: readonly string[]): Promise<Record<string, { repoId: string; layer: string; language: string; purpose: string; files: number; chunks: number; updatedAt: number | null; source: string | null; error?: string }>> {
	const catalog = await readIndexCatalog(options);
	if (catalog === null) return {};
	const wanted = names === undefined ? null : new Set(names);
	const out: Record<string, { repoId: string; layer: string; language: string; purpose: string; files: number; chunks: number; updatedAt: number | null; source: string | null; error?: string }> = {};
	for (const entry of catalog.repos) {
		if (wanted !== null && !wanted.has(entry.name)) continue;
		const store = new IndexStore(join(options.dir, entry.repoId));
		const meta = await store.readMeta();
		out[entry.name] = {
			repoId: entry.repoId,
			layer: entry.layer,
			language: entry.language,
			purpose: entry.purpose,
			files: meta?.files ?? 0,
			chunks: meta?.chunks ?? 0,
			updatedAt: meta?.updatedAt ?? null,
			source: meta?.source?.mode === "ref" ? `${meta.source.ref}` : meta?.source?.branch ?? null,
		};
	}
	return out;
}

export type { IndexOptions };
