// The integrator stage: clean merges, conflict resolution with the integrate agent, verify and secret
// scan after every merge, no push on failure, base untouched, and safe reruns.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { integrate, type IntegrateDeps } from "../src/integrate.ts";
import { FakeGitHost, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

const originOf = (root: string) => join(root, "origin.git");

function depsFor(w: Awaited<ReturnType<typeof scratchRepo>>, gitHost: FakeGitHost, behaviour: Behaviour = {}, extra: Record<string, string> = {}): IntegrateDeps {
	const config = testConfig(w.repo, w.data, { BASE: "main", VERIFY_CMD: "true", PR_LABEL: "test-label", ...extra });
	return { config, gitHost, models: fauxAgents(behaviour).models, lanes: structuredClone(lanes), log: () => {} };
}

async function branch(w: Awaited<ReturnType<typeof scratchRepo>>, name: string, files: Record<string, string>, base = "origin/main") {
	w.git(w.repo, "fetch", "-q", "origin");
	w.git(w.repo, "checkout", "-q", "-B", name, base);
	for (const [path, content] of Object.entries(files)) await writeFile(join(w.repo, path), content);
	w.git(w.repo, "add", "-A");
	w.git(w.repo, "commit", "-qn", "-m", `change on ${name}`);
	w.git(w.repo, "push", "-q", "origin", name);
	w.git(w.repo, "checkout", "-q", "main");
}

const pr = (number: number, name: string, day: number) => ({ number, url: `https://example.test/pull/${number}`, branch: name, base: "main", title: `PR ${number}`, draft: false, createdAt: `2026-01-${String(day).padStart(2, "0")}T00:00:00Z` });

describe("integrator", { timeout: 120_000 }, () => {
	it("merges clean PRs oldest first, verifies after each, pushes, keeps BASE untouched, and reruns skip integrated ones", async () => {
		const w = await scratchRepo();
		const gitHost = new FakeGitHost();
		try {
			await branch(w, "feat/a", { "a.txt": "A\n" });
			await branch(w, "feat/b", { "b.txt": "B\n" });
			gitHost.openPrs = [pr(2, "feat/b", 2), pr(1, "feat/a", 1)];
			const deps = depsFor(w, gitHost);
			const baseBefore = w.git(w.repo, "rev-parse", "origin/main").toString().trim();
			const first = await integrate(deps, { into: "integration/test" });
			assert.equal(first.ok, true, JSON.stringify(first.blocked));
			assert.deepEqual(first.merged.map((m) => m.pr), [1, 2], "oldest first");
			assert.deepEqual(first.skipped, []);
			assert.deepEqual(gitHost.openLog.at(-1), { label: "test-label", includeDrafts: false });
			const origin = originOf(w.root);
			const tree = w.git(origin, "ls-tree", "-r", "--name-only", "refs/heads/integration/test").toString();
			assert.match(tree, /a\.txt/);
			assert.match(tree, /b\.txt/);
			assert.equal(w.git(w.repo, "rev-parse", "origin/main").toString().trim(), baseBefore, "BASE stayed untouched");
			assert.match(await readFile(join(first.logs, "integrate.log"), "utf8"), /MERGED #1 feat\/a -> integration\/test[\s\S]*MERGED #2 feat\/b/);
			assert.match(await readFile(join(first.logs, "verify-1.log"), "utf8"), /^$/);
			assert.equal(await stat(join(first.logs, "verify-2.log")).then(() => true, () => false), true, "verify ran after each merged PR");
			assert.equal(await stat(first.worktree).then(() => true, () => false), false, "the worktree is removed after a clean run");
			assert.equal(JSON.parse(await readFile(join(first.logs, "report.json"), "utf8")).ok, true);

			// Rerun after another PR lands: already integrated PRs are skipped, only the new one merges.
			await branch(w, "feat/c", { "c.txt": "C\n" });
			gitHost.openPrs = [pr(1, "feat/a", 1), pr(2, "feat/b", 2), pr(3, "feat/c", 3)];
			const again = await integrate(deps, { into: "integration/test" });
			assert.equal(again.ok, true, JSON.stringify(again.blocked));
			assert.deepEqual(again.merged.map((m) => m.pr), [3]);
			assert.deepEqual(again.skipped.map((s) => s.pr), [1, 2]);
			assert.ok(again.skipped.every((s) => s.reason === "already integrated"));
			assert.match(w.git(origin, "ls-tree", "-r", "--name-only", "refs/heads/integration/test").toString(), /c\.txt/);
			assert.equal(w.git(w.repo, "rev-parse", "origin/main").toString().trim(), baseBefore);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("resolves a conflict with the integrate agent, keeping both sides, and verifies the result", async () => {
		const w = await scratchRepo();
		const gitHost = new FakeGitHost();
		try {
			await writeFile(join(w.repo, "shared.txt"), "base\n");
			w.git(w.repo, "add", "shared.txt");
			w.git(w.repo, "commit", "-qn", "-m", "base shared");
			w.git(w.repo, "push", "-q", "origin", "main");
			await branch(w, "feat/a", { "shared.txt": "base\nA\n", "a-test.txt": "A test\n" });
			await branch(w, "feat/b", { "shared.txt": "base\nB\n", "b-test.txt": "B test\n" });
			gitHost.openPrs = [pr(1, "feat/a", 1), pr(2, "feat/b", 2)];
			const deps = depsFor(w, gitHost, { integrator: "printf 'base\\nA\\nB\\n' > shared.txt && git add -A && git commit --no-edit" }, { VERIFY_CMD: "grep -q A shared.txt" });
			const report = await integrate(deps, { into: "integration/conflict" });
			assert.equal(report.ok, true, JSON.stringify(report.blocked));
			assert.deepEqual(report.merged.map((m) => m.pr), [1, 2]);
			const origin = originOf(w.root);
			assert.equal(w.git(origin, "show", "refs/heads/integration/conflict:shared.txt").toString(), "base\nA\nB\n", "both sides kept");
			assert.match(w.git(origin, "ls-tree", "-r", "--name-only", "refs/heads/integration/conflict").toString(), /a-test\.txt[\s\S]*b-test\.txt/);
			assert.match(await readFile(join(report.logs, "conflict-2.log"), "utf8"), /shared\.txt/);
			assert.match(await readFile(join(report.logs, "integrate.log"), "utf8"), /CONFLICT #2: shared\.txt: calling the integrate agent[\s\S]*MERGED #2/);
			assert.equal(await stat(join(report.logs, "verify-2.log")).then(() => true, () => false), true);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("stops without pushing on a failed verify or a secret finding, and leaves the worktree and logs", async () => {
		const w = await scratchRepo();
		const gitHost = new FakeGitHost();
		try {
			await branch(w, "feat/bad", { "bad.txt": "breaks the check\n" });
			gitHost.openPrs = [pr(4, "feat/bad", 1)];
			const failed = await integrate(depsFor(w, gitHost, {}, { VERIFY_CMD: "test ! -f bad.txt" }), { into: "integration/bad" });
			assert.equal(failed.ok, false);
			assert.equal(failed.merged.length, 0);
			assert.equal(failed.blocked[0]?.pr, 4);
			assert.match(failed.blocked[0]?.reason ?? "", /VERIFY_CMD failed after #4/);
			const origin = originOf(w.root);
			assert.equal(w.git(w.repo, "ls-remote", "--heads", "origin", "integration/bad").toString().trim(), "", "the failed merge was not pushed");
			assert.equal(w.git(w.repo, "rev-parse", "origin/main").toString().trim(), w.git(w.repo, "rev-parse", "main").toString().trim());
			assert.equal(await stat(failed.worktree).then((s) => s.isDirectory(), () => false), true, "the worktree stays for inspection");
			assert.match(await readFile(join(failed.logs, "verify-4.log"), "utf8"), /^$/);
			assert.match(await readFile(join(failed.logs, "integrate.log"), "utf8"), /BLOCKED #4: VERIFY_CMD failed/);

			await branch(w, "feat/secret", { "leak.txt": "token: ghp_123456789012345678901234567890123456\n" });
			gitHost.openPrs = [pr(5, "feat/secret", 2)];
			const leaked = await integrate(depsFor(w, gitHost, {}, { VERIFY_CMD: "true" }), { into: "integration/secret" });
			assert.equal(leaked.ok, false);
			assert.match(leaked.blocked[0]?.reason ?? "", /secret scan found 1 possible secret/);
			assert.equal(w.git(w.repo, "ls-remote", "--heads", "origin", "integration/secret").toString().trim(), "", "a secret finding is not pushed");
			assert.match(await readFile(join(leaked.logs, "secrets-5.log"), "utf8"), /leak\.txt/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("reports nothing to integrate, filters by --pr and --label, refuses BASE as --into", async () => {
		const w = await scratchRepo();
		const gitHost = new FakeGitHost();
		try {
			await branch(w, "feat/x", { "x.txt": "X\n" });
			await branch(w, "feat/y", { "y.txt": "Y\n" });
			const deps = depsFor(w, gitHost);
			await assert.rejects(() => integrate(deps, { into: "main" }), /--into cannot be BASE/);
			gitHost.openPrs = [];
			const empty = await integrate(deps, { into: "integration/empty" });
			assert.equal(empty.ok, true);
			assert.deepEqual(empty.merged, []);
			assert.match(await readFile(join(empty.logs, "integrate.log"), "utf8"), /nothing to integrate/);
			gitHost.openPrs = [pr(10, "feat/x", 1), pr(11, "feat/y", 2)];
			const one = await integrate(deps, { into: "integration/pick", prs: [11], label: "custom-label", includeDrafts: true });
			assert.equal(one.ok, true, JSON.stringify(one.blocked));
			assert.deepEqual(one.merged.map((m) => m.pr), [11]);
			assert.deepEqual(gitHost.openLog.at(-1), { label: "custom-label", includeDrafts: true });
			await assert.rejects(() => integrate(deps, { into: "integration/missing", prs: [99] }), /not open factory PR\(s\): #99/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("merges a clean PR inside the Docker sandbox when Docker and the image are available", { skip: (() => {
		try {
			execFileSync("docker", ["info"], { stdio: "ignore" });
			execFileSync("docker", ["image", "inspect", process.env.SANDBOX_TEST_IMAGE || "software-factory"], { stdio: "ignore" });
			return false;
		} catch {
			return "Docker or the software-factory image is not available";
		}
	})() }, async () => {
		const w = await scratchRepo(homedir());
		const gitHost = new FakeGitHost();
		try {
			await branch(w, "feat/docker", { "docker.txt": "inside container\n" });
			gitHost.openPrs = [pr(20, "feat/docker", 1)];
			const image = process.env.SANDBOX_TEST_IMAGE || "software-factory";
			const report = await integrate(depsFor(w, gitHost, {}, { SANDBOX: "docker", SANDBOX_IMAGE: image, CACHE_VOLUME: "", VERIFY_CMD: "test -f docker.txt" }), { into: "integration/docker" });
			assert.equal(report.ok, true, JSON.stringify(report.blocked));
			assert.deepEqual(report.merged.map((m) => m.pr), [20]);
			assert.match(w.git(originOf(w.root), "ls-tree", "-r", "--name-only", "refs/heads/integration/docker").toString(), /docker\.txt/);
			assert.throws(() => execFileSync("docker", ["inspect", "factory-integrate-integration-docker"], { stdio: "ignore" }), "the integration container is removed");
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
