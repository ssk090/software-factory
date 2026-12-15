// Knowledge base: add/update/remove, folder sync with secret filtering, redaction, search with
// source#heading citations, CLI commands and the read-only-safe layout under INDEX_DIR.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	addDocument,
	knowledgeCommand,
	knowledgeDoctor,
	knowledgeRoot,
	listDocuments,
	readKnowledgeManifest,
	removeDocument,
	searchKnowledge,
	syncKnowledgeDir,
} from "../src/knowledge.ts";
import { buildPrompt } from "../src/roles.ts";
import { here, scratchRepo, testConfig } from "./support.ts";

describe("knowledge base", () => {
	it("adds, updates and removes a document, redacts secrets, and searches with source#heading citations", async () => {
		const w = await scratchRepo();
		try {
			const config = testConfig(w.repo, w.data);
			const token = "ghp_123456789012345678901234567890123456";
			const padding = Array.from({ length: 80 }, (_, i) => `padding line ${i + 1}`).join("\n");
			const content = `# Refund policy\n\n## Refund window\n\n${padding}\n\nThe refund window is thirty days for damaged parts ${token}.\n`;
			const added = await addDocument(config, { id: "refund-policy", content, source: "docs/refund.md" });
			assert.equal(added.id, "refund-policy");
			assert.equal(added.title, "Refund policy");
			const stored = await readFile(join(knowledgeRoot(config.indexDir), "refund-policy.md"), "utf8");
			assert.ok(!stored.includes(token), "secret-shaped text is redacted before storage");
			assert.match(stored, /\[redacted\]/);
			assert.ok(knowledgeRoot(config.indexDir).startsWith(config.indexDir), "documents live under INDEX_DIR (mounted read-only in sandboxes)");
			assert.ok((await readdir(config.indexDir)).some((name) => name.startsWith("knowledge-")), "the index store sits next to the code indexes");

			const found = await searchKnowledge(config.indexDir, "damaged parts thirty", { k: 3 });
			assert.ok(found.hits.length > 0, found.note ?? "no hits");
			const hit = found.hits[0]!;
			assert.equal(hit.source, "docs/refund.md");
			assert.equal(hit.citation, "docs/refund.md#Refund window");
			assert.ok(!hit.snippet.includes(token), "snippets never carry the raw secret");
			assert.ok(hit.snippet.toLowerCase().includes("refund") || hit.snippet.toLowerCase().includes("thirty"));

			const updated = await addDocument(config, { id: "refund-policy", title: "Refund policy v2", content: "# Refund policy v2\n\nThe refund window is sixty days for defective batteries.\n", mustExist: true });
			assert.equal(updated.title, "Refund policy v2");
			const oldHits = await searchKnowledge(config.indexDir, "thirty damaged parts", { k: 3 });
			assert.equal(oldHits.hits.length, 0, "old content is gone from the index");
			const newHits = await searchKnowledge(config.indexDir, "sixty defective batteries", { k: 3 });
			assert.ok(newHits.hits.length > 0);
			assert.equal(newHits.hits[0]!.citation, "docs/refund.md#Refund policy v2");

			const docs: string[] = [];
			await knowledgeCommand(config, ["list"], (line) => docs.push(line));
			assert.match(docs.join("\n"), /refund-policy\s+Refund policy v2/);
			const searched: string[] = [];
			await knowledgeCommand(config, ["search", "defective batteries"], (line) => searched.push(line));
			assert.match(searched.join("\n"), /1\. docs\/refund\.md#Refund policy v2/);

			assert.equal(await removeDocument(config, "refund-policy"), true);
			assert.equal(await removeDocument(config, "refund-policy"), false);
			assert.deepEqual(await listDocuments(config.indexDir), []);
			assert.equal(await stat(join(knowledgeRoot(config.indexDir), "refund-policy.md")).then(() => true, () => false), false);
			assert.equal((await searchKnowledge(config.indexDir, "defective batteries")).hits.length, 0);
			await assert.rejects(() => addDocument(config, { id: "missing", content: "x", mustExist: true }), /no knowledge document/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("syncs a folder: only Markdown/text files, secret paths skipped, redacted, updates and removals applied", async () => {
		const w = await scratchRepo();
		try {
			const config = testConfig(w.repo, w.data);
			const docs = join(w.root, "docs");
			await mkdir(join(docs, "guides"), { recursive: true });
			const token = "ghp_123456789012345678901234567890123456";
			await writeFile(join(docs, "policy.md"), `# Returns\n\nParts can be returned within 14 days ${token}.\n`);
			await writeFile(join(docs, "guides", "setup.txt"), "Setup steps for the zephyr widget.\n");
			await writeFile(join(docs, "data.json"), "{\"ignored\": true}\n");
			await writeFile(join(docs, ".env"), "SECRET=must-not-enter\n");
			await writeFile(join(docs, "config.env"), "CLICKUP_TOKEN=must-not-enter\n");
			const first = await syncKnowledgeDir(config, docs);
			assert.equal(first.slug, "docs");
			assert.equal(first.files, 2);
			const root = knowledgeRoot(config.indexDir);
			assert.match(await readFile(join(root, "synced", "docs", "policy.md"), "utf8"), /\[redacted\]/);
			assert.match(await readFile(join(root, "synced", "docs", "guides", "setup.txt"), "utf8"), /zephyr widget/);
			assert.equal(await stat(join(root, "synced", "docs", ".env")).then(() => true, () => false), false);
			assert.equal(await stat(join(root, "synced", "docs", "config.env")).then(() => true, () => false), false);
			assert.equal(await stat(join(root, "synced", "docs", "data.json")).then(() => true, () => false), false);
			const manifest = await readKnowledgeManifest(config.indexDir);
			assert.deepEqual(Object.keys(manifest.docs).sort(), ["synced/docs/guides/setup.txt", "synced/docs/policy.md"]);
			assert.ok(manifest.synced.docs?.updatedAt);

			await writeFile(join(docs, "policy.md"), "# Returns v2\n\nParts can be returned within 30 days.\n");
			await rm(join(docs, "guides", "setup.txt"));
			const second = await syncKnowledgeDir(config, docs);
			assert.equal(second.updated, 1);
			assert.equal(second.removed, 1);
			const hits = await searchKnowledge(config.indexDir, "returned within thirty days", { k: 3 });
			assert.ok(hits.hits.length > 0, hits.note ?? "no hits");
			assert.equal(hits.hits[0]!.citation, "docs/policy.md#Returns v2");
			assert.equal(await stat(join(root, "synced", "docs", "guides", "setup.txt")).then(() => true, () => false), false);
			// CLI sync through knowledgeCommand.
			const out: string[] = [];
			await knowledgeCommand(config, ["sync", docs], (line) => out.push(line));
			assert.match(out.join("\n"), /synced docs:/);
			// Doctor line.
			const line = knowledgeDoctor({ indexDir: config.indexDir, knowledgeDir: docs }, (await listDocuments(config.indexDir)).length);
			assert.equal(line.ok, true);
			assert.match(line.text, /knowledge base: 1 document\(s\)/);
			assert.match(line.text, /syncing/);
			const empty = knowledgeDoctor({ indexDir: config.indexDir, knowledgeDir: "" }, 0);
			assert.equal(empty.ok, false);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("tells agents to search the knowledge base and cite sources in the step prompt", async () => {
		const w = await scratchRepo();
		try {
			const config = testConfig(w.repo, w.data);
			const run = join(w.root, "run");
			await mkdir(run, { recursive: true });
			const prompt = await buildPrompt({
				here, role: "spec", round: 1, cid: "T-KB", branch: "feature/T-KB", base: "main", run, worktree: w.repo, pr: null,
				verifyCmd: "", portBase: 20000, portSpan: 100, repoSkillDirs: [], skillsPath: [join(here, "skills")],
				index: true, knowledge: true, mcp: true, log: () => {},
			});
			assert.match(prompt.prompt, /ff docs search "<what you need>"/);
			assert.match(prompt.prompt, /Cite the document source in spec\.md and plan\.md/);
			assert.match(prompt.prompt, /RUN_DIR\/context\//);
			assert.match(prompt.prompt, /cite the source/);
			void config;
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
