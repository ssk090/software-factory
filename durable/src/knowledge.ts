// The team knowledge base: Markdown and plain text documents next to the code index. It reuses the
// code index's chunker, embedder and hybrid search (durable/src/index/) and lives under INDEX_DIR,
// so ticket containers already mount it read-only at the same path. Content is redacted with
// secrets.ts before it is stored or embedded, and secret paths are skipped on folder sync.
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Config } from "./config.ts";
import { loadIndexOptions } from "./index/options.ts";
import { searchIndex } from "./index/search.ts";
import { updateIndex } from "./index/sync.ts";
import { isSecretPath, readIndexedFile, walk } from "./index/walk.ts";
import { redact } from "./secrets.ts";

export type KnowledgeDoc = { id: string; path: string; title: string; source: string; updatedAt: number; bytes: number };
export type KnowledgeManifest = { version: 1; docs: Record<string, KnowledgeDoc>; synced: Record<string, { dir: string; updatedAt: number }> };
export type KnowledgeHit = { citation: string; source: string; title: string; heading: string; path: string; startLine: number; endLine: number; snippet: string; score: number };
export type KnowledgeSearch = { hits: KnowledgeHit[]; note: string | null };

const MANIFEST = "_manifest.json";
const TEXT_FILE = /\.(?:md|markdown|txt)$/i;
const MAX_DOC_BYTES = 512 * 1024;
const exists = (path: string) => readFile(path).then(() => true, () => false);

export const knowledgeRoot = (indexDir: string) => join(indexDir, "knowledge");
const manifestFile = (indexDir: string) => join(knowledgeRoot(indexDir), MANIFEST);

const emptyManifest = (): KnowledgeManifest => ({ version: 1, docs: {}, synced: {} });

export async function readKnowledgeManifest(indexDir: string): Promise<KnowledgeManifest> {
	try {
		const raw = JSON.parse(await readFile(manifestFile(indexDir), "utf8")) as Partial<KnowledgeManifest>;
		if (raw === null || typeof raw !== "object" || typeof raw.docs !== "object" || raw.docs === null) return emptyManifest();
		return { version: 1, docs: raw.docs as Record<string, KnowledgeDoc>, synced: raw.synced !== undefined && typeof raw.synced === "object" ? raw.synced : {} };
	} catch {
		return emptyManifest();
	}
}

async function writeManifest(indexDir: string, manifest: KnowledgeManifest): Promise<void> {
	await mkdir(knowledgeRoot(indexDir), { recursive: true });
	const file = manifestFile(indexDir);
	const tmp = `${file}.tmp`;
	await writeFile(tmp, `${JSON.stringify(manifest, null, "\t")}\n`);
	await rename(tmp, file);
}

/** Reindex the knowledge documents with the same hash/http embedder and store as the code index. */
export async function reindexKnowledge(indexDir: string, log: (line: string) => void = () => {}): Promise<{ files: number; chunks: number }> {
	const root = knowledgeRoot(indexDir);
	await mkdir(root, { recursive: true });
	const base = loadIndexOptions(process.env, indexDir);
	const options = { ...base, scope: "", exclude: [...base.exclude, MANIFEST] };
	const result = await updateIndex(options, root, log);
	return { files: result.files, chunks: result.chunks };
}

export const sanitizeDocId = (value: string): string => {
	const id = value.trim().replace(/\.[A-Za-z0-9]+$/, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80);
	if (id === "") throw new Error("document id is empty after cleanup");
	return id;
};

const titleOf = (text: string, fallback: string): string => /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? fallback;

export type AddInput = { id?: string; title?: string; content: string; source?: string; mustExist?: boolean };

/** Add or replace one document, redacted before it is stored and indexed. */
export async function addDocument(config: Pick<Config, "indexDir">, input: AddInput, log: (line: string) => void = () => {}): Promise<KnowledgeDoc> {
	const clean = redact(input.content).text;
	if (Buffer.byteLength(clean) > MAX_DOC_BYTES) throw new Error(`document is larger than ${MAX_DOC_BYTES} bytes`);
	const id = sanitizeDocId(input.id ?? input.title ?? "document");
	const manifest = await readKnowledgeManifest(config.indexDir);
	const existing = Object.values(manifest.docs).find((doc) => doc.id === id);
	if (input.mustExist === true && existing === undefined) throw new Error(`no knowledge document "${id}"`);
	const source = (input.source ?? existing?.source ?? "upload").trim() || "upload";
	let content = clean.trim();
	if (content === "") throw new Error("document content is empty");
	const title = (input.title ?? "").trim() || titleOf(content, id.replace(/[-_]+/g, " "));
	if (!/^#\s+/m.test(content)) content = `# ${title}\n\n${content}`;
	const relative = existing?.path ?? `${id}.md`;
	const file = join(knowledgeRoot(config.indexDir), relative);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, `${content}\n`);
	const doc: KnowledgeDoc = { id, path: relative, title, source, updatedAt: Date.now(), bytes: Buffer.byteLength(content) };
	manifest.docs[relative] = doc;
	await writeManifest(config.indexDir, manifest);
	await reindexKnowledge(config.indexDir, log);
	return doc;
}

/** Remove a document by id or path, then reindex. */
export async function removeDocument(config: Pick<Config, "indexDir">, key: string, log: (line: string) => void = () => {}): Promise<boolean> {
	const manifest = await readKnowledgeManifest(config.indexDir);
	const path = Object.keys(manifest.docs).find((p) => manifest.docs[p]!.id === key || p === key);
	if (path === undefined) return false;
	await rm(join(knowledgeRoot(config.indexDir), path), { force: true });
	delete manifest.docs[path];
	await writeManifest(config.indexDir, manifest);
	await reindexKnowledge(config.indexDir, log);
	return true;
}

export async function listDocuments(indexDir: string): Promise<KnowledgeDoc[]> {
	const manifest = await readKnowledgeManifest(indexDir);
	return Object.values(manifest.docs).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export async function hasKnowledge(indexDir: string): Promise<boolean> {
	return (await listDocuments(indexDir)).length > 0;
}

/** Nearest Markdown heading above the hit's start line, for citations like `docs/policy.md#Refunds`. */
async function headingAbove(root: string, path: string, startLine: number): Promise<string> {
	const text = await readFile(join(root, ...path.split("/")), "utf8").catch(() => "");
	const lines = text.split("\n").slice(0, Math.max(0, startLine - 1));
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(lines[i] ?? "");
		if (m !== null) return m[1]!.trim();
	}
	return "";
}

export async function searchKnowledge(indexDir: string, query: string, hints: { k?: number } = {}): Promise<KnowledgeSearch> {
	const root = knowledgeRoot(indexDir);
	const options = loadIndexOptions(process.env, indexDir);
	const result = await searchIndex(options, root, query, { k: hints.k ?? 5 });
	const manifest = await readKnowledgeManifest(indexDir);
	const hits: KnowledgeHit[] = [];
	for (const hit of result.hits) {
		const doc = manifest.docs[hit.path];
		const heading = await headingAbove(root, hit.path, hit.startLine);
		const source = doc?.source ?? hit.path;
		hits.push({
			citation: `${source}#${heading === "" ? (doc?.title ?? "document") : heading}`,
			source,
			title: doc?.title ?? heading,
			heading,
			path: hit.path,
			startLine: hit.startLine,
			endLine: hit.endLine,
			snippet: redact(hit.snippet).text,
			score: hit.score,
		});
	}
	return { hits, note: result.meta.note };
}

/** Mirror the Markdown and text files of a folder (or repo docs directory) into the knowledge base. */
export async function syncKnowledgeDir(
	config: Pick<Config, "indexDir">,
	dir: string,
	log: (line: string) => void = () => {},
): Promise<{ slug: string; added: number; updated: number; removed: number; files: number }> {
	const sourceRoot = dir.trim();
	if (sourceRoot === "") throw new Error("no knowledge folder: pass a directory or set KNOWLEDGE_DIR");
	const info = await stat(sourceRoot).catch(() => null);
	if (info === null || !info.isDirectory()) throw new Error(`knowledge folder ${sourceRoot} is not a directory`);
	const slug = sanitizeDocId(basename(sourceRoot) || "docs");
	const root = knowledgeRoot(config.indexDir);
	const manifest = await readKnowledgeManifest(config.indexDir);
	const base = loadIndexOptions(process.env, config.indexDir);
	const walked = await walk(sourceRoot, { exclude: base.exclude, maxFileBytes: Math.min(base.maxFileBytes, MAX_DOC_BYTES), log });
	const prefix = `synced/${slug}`;
	const seen = new Set<string>();
	let added = 0;
	let updated = 0;
	for (const entry of walked) {
		if (!TEXT_FILE.test(entry.path) || isSecretPath(entry.path)) continue;
		const file = await readIndexedFile(join(sourceRoot, ...entry.path.split("/")), MAX_DOC_BYTES);
		if (file === null) continue;
		const clean = redact(file.text).text;
		const relative = `${prefix}/${entry.path}`;
		seen.add(relative);
		const target = join(root, ...relative.split("/"));
		const before = await readFile(target, "utf8").catch(() => null);
		if (before === clean) {
			if (manifest.docs[relative] === undefined) {
				manifest.docs[relative] = { id: relative, path: relative, title: titleOf(clean, entry.path), source: `${slug}/${entry.path}`, updatedAt: Date.now(), bytes: Buffer.byteLength(clean) };
				added++;
			}
			continue;
		}
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, clean);
		const existed = manifest.docs[relative] !== undefined || before !== null;
		manifest.docs[relative] = { id: relative, path: relative, title: titleOf(clean, entry.path), source: `${slug}/${entry.path}`, updatedAt: Date.now(), bytes: Buffer.byteLength(clean) };
		if (existed) updated++;
		else added++;
	}
	let removed = 0;
	for (const path of Object.keys(manifest.docs)) {
		if (!path.startsWith(`${prefix}/`) || seen.has(path)) continue;
		await rm(join(root, ...path.split("/")), { force: true });
		delete manifest.docs[path];
		removed++;
	}
	// Remove empty directories left by deleted synced files.
	const cleanDir = async (path: string): Promise<void> => {
		const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) if (entry.isDirectory() && entry.name !== "synced") await cleanDir(join(path, entry.name));
		const left = await readdir(path).catch(() => []);
		if (path !== join(root, "synced") && left.length === 0) await rm(path, { recursive: true, force: true });
	};
	await cleanDir(join(root, "synced"));
	manifest.synced[slug] = { dir: sourceRoot, updatedAt: Date.now() };
	await writeManifest(config.indexDir, manifest);
	await reindexKnowledge(config.indexDir, log);
	return { slug, added, updated, removed, files: seen.size };
}

export function knowledgeDoctor(config: Pick<Config, "indexDir" | "knowledgeDir">, documents: number): { ok: boolean; text: string } {
	if (documents > 0) {
		return { ok: true, text: `knowledge base: ${documents} document(s) under ${knowledgeRoot(config.indexDir)}${config.knowledgeDir ? `; syncing ${config.knowledgeDir}` : ""}` };
	}
	if (config.knowledgeDir) return { ok: false, text: `knowledge base is empty: KNOWLEDGE_DIR=${config.knowledgeDir} has no Markdown or text documents yet` };
	return { ok: false, text: "knowledge base is empty (ff docs add <file> or set KNOWLEDGE_DIR)" };
}

const flagValue = (args: string[], name: string): string | undefined => {
	const at = args.indexOf(name);
	return at >= 0 && at + 1 < args.length ? args[at + 1] : undefined;
};
const withoutFlags = (args: string[]): string[] => {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i]!.startsWith("--")) {
			if (args[i] === "--k" || args[i] === "--id" || args[i] === "--title" || args[i] === "--source") i++;
			continue;
		}
		out.push(args[i]!);
	}
	return out;
};

/** `ff docs ...`: list, add, update, remove, sync and search the team knowledge base. */
export async function knowledgeCommand(config: Config, args: string[], out: (line: string) => void = console.log): Promise<void> {
	const [action, ...rest] = args;
	const positional = withoutFlags(rest);
	if (action === "list") {
		const docs = await listDocuments(config.indexDir);
		if (docs.length === 0) return out("no knowledge documents yet: ff docs add <file>");
		for (const doc of docs) out(`${doc.id.padEnd(28)} ${doc.title}  (${doc.source}, ${doc.bytes} bytes)`);
		return;
	}
	if (action === "search") {
		const query = positional.join(" ").trim();
		if (query === "") throw new Error("usage: ff docs search \"<query>\" [--k N]");
		const k = Number(flagValue(rest, "--k") ?? "5");
		const found = await searchKnowledge(config.indexDir, query, { k: Number.isFinite(k) && k > 0 ? k : 5 });
		if (found.hits.length === 0) return out(`no knowledge documents match "${query}"${found.note ? ` (${found.note})` : ""}`);
		found.hits.forEach((hit, i) => out(`${i + 1}. ${hit.citation} [${hit.path}:${hit.startLine}-${hit.endLine}]\n   ${hit.snippet.replace(/\s+/g, " ").trim().slice(0, 300)}`));
		if (found.note) out(`note: ${found.note}`);
		return;
	}
	if (action === "add" || action === "update") {
		if (action === "add") {
			const file = positional[0];
			if (!file) throw new Error("usage: ff docs add <file> [--id id] [--title title]");
			const content = await readFile(file, "utf8");
			const doc = await addDocument(config, { id: flagValue(rest, "--id"), title: flagValue(rest, "--title"), content, source: file });
			return out(`added ${doc.id}: ${doc.title}`);
		}
		const id = positional[0];
		const file = positional[1];
		if (!id || !file) throw new Error("usage: ff docs update <id> <file> [--title title]");
		const content = await readFile(file, "utf8");
		const doc = await addDocument(config, { id, title: flagValue(rest, "--title"), content, source: file, mustExist: true });
		return out(`updated ${doc.id}: ${doc.title}`);
	}
	if (action === "remove") {
		const id = positional[0];
		if (!id) throw new Error("usage: ff docs remove <id>");
		const removed = await removeDocument(config, id);
		return out(removed ? `removed ${id}` : `no knowledge document "${id}"`);
	}
	if (action === "sync") {
		const dir = positional[0] ?? config.knowledgeDir;
		const result = await syncKnowledgeDir(config, dir);
		return out(`synced ${result.slug}: ${result.added} added, ${result.updated} updated, ${result.removed} removed (${result.files} file(s))`);
	}
	throw new Error("usage: ff docs list | search <query> | add <file> | update <id> <file> | remove <id> | sync [dir]");
}
