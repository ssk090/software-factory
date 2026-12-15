// The cross-repo context pack: repo catalog loading, the multi-repo hybrid index, the
// code-review-graph MCP client, and the RUN_DIR/context.md written before the spec writer.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { writeTicketContext } from "../src/context.ts";
import { graphCrossRepoSearch } from "../src/graph.ts";
import { buildCatalogIndexes, readIndexCatalog, searchCatalog } from "../src/index/catalog.ts";
import { loadIndexOptions } from "../src/index/options.ts";
import { repoIdOf } from "../src/index/sync.ts";
import { loadRepoCatalog } from "../src/repos.ts";
import { buildPrompt } from "../src/roles.ts";
import { here, lanes, scratchRepo, testConfig } from "./support.ts";

async function catalogWorld() {
	const a = await scratchRepo();
	const b = await scratchRepo();
	await mkdir(join(a.repo, "src"), { recursive: true });
	await writeFile(join(a.repo, "src", "account.ts"), "export const accountInvoiceTotal = (cents: number) => cents / 100; // account invoice total\n");
	await mkdir(join(b.repo, "src"), { recursive: true });
	await writeFile(join(b.repo, "src", "AccountService.java"), "class AccountService { int accountInvoiceTotal(String account) { return 1; } } // invoice account balance\n");
	const catalog = {
		repos: [
			{ name: "chip1-webui", layer: "UI", language: "TypeScript", purpose: "Chip1 Web application", url: "https://example.test/webui.git", path: a.repo, source: "local" },
			{ name: "chip1-account", layer: "Backend", language: "Java", purpose: "Account service", url: "https://example.test/account.git", path: b.repo, source: "local" },
		],
	};
	const file = join(a.root, "repos.json");
	await writeFile(file, JSON.stringify(catalog));
	const indexDir = join(a.data, "state", "index");
	const options = loadIndexOptions({ INDEX_DIR: indexDir }, indexDir);
	return { ...a, b, catalog, file, options };
}

async function fakeGraph(dir: string): Promise<string> {
	const file = join(dir, "fake-code-review-graph");
	await writeFile(
		file,
		`#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"id":1'*) printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"0"}}}' ;;
    *'cross_repo_search_tool'*) printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\\"status\\":\\"ok\\",\\"summary\\":\\"Found 1 result across 2 repos\\",\\"results\\":[{\\"name\\":\\"accountInvoiceTotal\\",\\"kind\\":\\"Function\\",\\"file_path\\":\\"/checkout/account/src/AccountService.java\\",\\"repo_path\\":\\"/checkout/account\\",\\"line_start\\":12,\\"repo\\":\\"chip1-account\\"}]}"}]}}' ;;
  esac
done
`,
	);
	await chmod(file, 0o755);
	return file;
}

describe("cross-repo context", { timeout: 120_000 }, () => {
	it("loads the repo catalog and resolves paths; rejects duplicates and bad names", async () => {
		const root = await mkdtemp(join(tmpdir(), "sf-catalog-"));
		try {
			const file = join(root, "repos.json");
			await writeFile(file, JSON.stringify({ repos: [{ name: "ui", layer: "UI", language: "TypeScript", purpose: "App", url: "u", path: "ui" }] }));
			const repos = loadRepoCatalog(file, root);
			assert.equal(repos.length, 1);
			assert.equal(repos[0]!.path, join(root, "ui"));
			assert.equal(repos[0]!.source, "local");
			await writeFile(file, JSON.stringify({ repos: [{ name: "ui" }, { name: "ui" }] }));
			assert.throws(() => loadRepoCatalog(file, root), /listed twice/);
			await writeFile(file, JSON.stringify({ repos: [{ name: "../escape" }] }));
			assert.throws(() => loadRepoCatalog(file, root), /not a plain name/);
			assert.throws(() => loadRepoCatalog(join(root, "missing.json"), root), /cannot read REPOS_FILE/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("builds and searches an index for every repo in the catalog", async () => {
		const w = await catalogWorld();
		try {
			const repos = loadRepoCatalog(w.file, w.root);
			const results = await buildCatalogIndexes(w.options, repos, () => {});
			assert.equal(results.length, 2);
			const catalog = await readIndexCatalog(w.options);
			assert.equal(catalog?.repos.length, 2);
			assert.deepEqual(catalog!.repos.map((r) => r.name), ["chip1-webui", "chip1-account"]);
			const found = await searchCatalog(w.options, "account invoice total", { k: 2 });
			assert.equal(found.searched, 2);
			assert.deepEqual(found.repos.map((r) => r.name).sort(), ["chip1-account", "chip1-webui"]);
			assert.ok(found.repos.every((r) => r.hits.length > 0));
			const one = await searchCatalog(w.options, "account invoice total", { k: 2, repos: ["chip1-account"] });
			assert.equal(one.searched, 1);
			assert.equal(one.repos[0]?.name, "chip1-account");
		} finally {
			await rm(w.root, { recursive: true, force: true });
			await rm(w.b.root, { recursive: true, force: true });
		}
	});

	it("repoIdOf does not let ORIGIN_URL rename another repository", async () => {
		const w = await scratchRepo();
		const old = process.env.GIT_CONFIG_PARAMETERS;
		try {
			const before = await repoIdOf(w.repo);
			process.env.GIT_CONFIG_PARAMETERS = "'remote.origin.url=git@example.test:other/repo.git'";
			assert.equal(await repoIdOf(w.repo), before);
		} finally {
			if (old === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
			else process.env.GIT_CONFIG_PARAMETERS = old;
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("asks code-review-graph over MCP and maps hits to repo-relative paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "sf-graph-"));
		try {
			const fake = await fakeGraph(root);
			const result = await graphCrossRepoSearch({ command: fake, query: "account invoice total", repos: ["chip1-account"], timeoutMs: 5_000 });
			assert.equal(result.error, null);
			assert.equal(result.summary, "Found 1 result across 2 repos");
			assert.deepEqual(result.hits, [{ repo: "chip1-account", name: "accountInvoiceTotal", kind: "Function", path: "src/AccountService.java", line: 12 }]);
			const missing = await graphCrossRepoSearch({ command: join(root, "nope"), query: "x", timeoutMs: 2_000 });
			assert.ok((missing.error ?? "") !== "");
			assert.equal(missing.hits.length, 0);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("writes context.md with the repo map, hybrid hits and graph leads", async () => {
		const w = await catalogWorld();
		try {
			const repos = loadRepoCatalog(w.file, w.root);
			await buildCatalogIndexes(w.options, repos, () => {});
			const fake = await fakeGraph(w.root);
			const config = testConfig(w.repo, w.data, {
				REPOS_FILE: w.file,
				REPOS_DIR: w.root,
				GRAPH_CONTEXT: "1",
				CODE_REVIEW_GRAPH_CMD: fake,
			});
			const run = join(w.data, "runs", "T-1");
			await mkdir(run, { recursive: true });
			await writeFile(join(run, "ticket.md"), "# T-1: Account invoice total is wrong\n\nThe account invoice total shows dollars instead of cents.\n");
			const file = await writeTicketContext({ config, cid: "T-1", title: "Account invoice total is wrong", run, worktree: w.repo, backends: [], log: () => {} });
			assert.equal(file, join(run, "context.md"));
			const text = await readFile(file!, "utf8");
			assert.match(text, /\| chip1-webui \| UI \| TypeScript \| Chip1 Web application \| ticket worktree \(primary\) \|/);
			assert.match(text, /\| chip1-account \| Backend \| Java \| Account service \| indexed, read-only for this ticket \|/);
			assert.match(text, /src\/account\.ts/);
			assert.match(text, /accountInvoiceTotal/);
			assert.match(text, /ff index search --all/);
			// The prompt points agents at the multi-repo index and the context file.
			await mkdir(join(run, "skills"), { recursive: true });
			const prompt = await buildPrompt({
				here, role: "spec", round: 1, cid: "T-1", branch: "feature/T-1", base: "main", run, worktree: w.repo, pr: null,
				verifyCmd: "", portBase: 20000, portSpan: 100, repoSkillDirs: [], skillsPath: [join(here, "skills")],
				index: true, repos, context: true, log: () => {},
			});
			assert.match(prompt.prompt, /ff index search --all/);
			assert.match(prompt.prompt, /Read RUN_DIR\/context\.md first/);
			assert.match(prompt.prompt, /chip1-account \(Backend, Java\)/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
			await rm(w.b.root, { recursive: true, force: true });
		}
	});

	it("leaves tests without a REPOS_FILE without a catalog", () => {
		const config = testConfig("/tmp/repo", "/tmp/data");
		assert.deepEqual(config.repos, []);
		assert.equal(config.reposFile, "");
		assert.equal(config.graphContext, false);
		assert.ok(Array.isArray(lanes.lanes.spec));
	});
});
