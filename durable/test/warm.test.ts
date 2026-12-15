// Warm base: SETUP_CMD runs once for a base commit, tickets are seeded from the snapshot, a base or
// manifest or SETUP_CMD change invalidates it, a broken seed falls back, ff doctor reports freshness
// and ff gc removes stale/idle snapshots.
import assert from "node:assert/strict";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { Factory } from "../src/host.ts";
import { ensureWarmBase, gcWarm, warmStatus } from "../src/warm.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig } from "./support.ts";

async function settle(factory: Factory, id: string) {
	const ticket = (await factory.ticket(id))!;
	await factory.harness.waitForTask(ticket.taskId as TaskId, BACKGROUND_CONTEXT);
	return (await factory.ticket(id))!;
}

function factoryFor(config: ReturnType<typeof testConfig>) {
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents();
	return Factory.open({ config, models, lanes: structuredClone(lanes), tracker, gitHost, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
}

const setupCmd = (root: string, file = "setup-count", dep = "dep.txt") =>
	`mkdir -p node_modules && echo ${dep} > node_modules/${dep} && case "$PWD" in *-fresh-*) ;; *) echo setup >> ${join(root, file)};; esac`;

async function ignoreNodeModules(w: Awaited<ReturnType<typeof scratchRepo>>) {
	await writeFile(join(w.repo, ".gitignore"), "node_modules\n");
	w.git(w.repo, "add", ".gitignore");
	w.git(w.repo, "commit", "-qn", "-m", "ignore node_modules");
	w.git(w.repo, "push", "-q", "origin", "main");
}

describe("warm sandbox base", { timeout: 120_000 }, () => {
	it("runs SETUP_CMD once, seeds tickets from the snapshot and skips their setup", async () => {
		const w = await scratchRepo();
		const count = join(w.root, "setup-count");
		const config = testConfig(w.repo, w.data, { WARM_SETUP: "1", SETUP_CMD: setupCmd(w.root), VERIFY_CMD: "test -f README.md" });
		const factory = await factoryFor(config);
		try {
			await ignoreNodeModules(w);
			await factory.start("T-W1", { gate: false });
			const one = await settle(factory, "T-W1");
			assert.equal(one.state, "in_review", one.blocked ?? "");
			assert.match(await readFile(join(one.worktree!, "node_modules", "dep.txt"), "utf8"), /dep\.txt/);
			assert.ok(one.events.some((e) => e.kind === "setup" && /Warm base .* seeded this worktree: SETUP_CMD will be skipped/.test(e.text)), one.events.map((e) => e.text).join("\n"));
			assert.ok(one.events.some((e) => e.kind === "setup" && /SETUP_CMD skipped: warm base/.test(e.text)));
			assert.equal((await readFile(count, "utf8")).trim().split("\n").length, 1, "SETUP_CMD ran once for the warm base");

			await factory.start("T-W2", { gate: false });
			const two = await settle(factory, "T-W2");
			assert.equal(two.state, "in_review", two.blocked ?? "");
			assert.match(await readFile(join(two.worktree!, "node_modules", "dep.txt"), "utf8"), /dep\.txt/);
			assert.equal((await readFile(count, "utf8")).trim().split("\n").length, 1, "the second ticket reused the warm base");
			const state = JSON.parse(await readFile(join(config.stateDir, "warm.json"), "utf8")) as { entries: Record<string, { dir: string }> };
			const entries = Object.values(state.entries);
			assert.equal(entries.length, 1);
			assert.equal(await stat(join(entries[0]!.dir, ".warm-ready")).then(() => true, () => false), true);
			const trees = await readdir(config.treesDir).catch(() => []);
			assert.equal(trees.some((name) => name.startsWith("_warm-")), false, "the warm preparation worktree was removed");
			const ready = await warmStatus(config);
			assert.equal(ready.ok, true);
			assert.match(ready.text, /warm base: ready for main @ /);
			const off = await warmStatus({ ...config, warmSetup: false });
			assert.equal(off.ok, false);
			assert.match(off.text, /warm base off/);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("invalidates the snapshot when the base manifest or SETUP_CMD changes, and gc removes stale seeds", async () => {
		const w = await scratchRepo();
		const config = testConfig(w.repo, w.data, { WARM_SETUP: "1", SETUP_CMD: setupCmd(w.root), VERIFY_CMD: "test -f README.md" });
		const factory = await factoryFor(config);
		try {
			const first = await ensureWarmBase(config, () => {});
			assert.ok(first !== null);
			assert.equal((await readFile(join(w.root, "setup-count"), "utf8")).trim().split("\n").length, 1);

			await writeFile(join(w.repo, "package.json"), "{\"name\":\"changed-lockfile\"}\n");
			w.git(w.repo, "add", "package.json");
			w.git(w.repo, "commit", "-qn", "-m", "manifest change");
			w.git(w.repo, "push", "-q", "origin", "main");
			w.git(w.repo, "fetch", "-q", "origin", "main");
			const stale = await warmStatus(config);
			assert.equal(stale.ok, false);
			assert.match(stale.text, /warm base: stale for main @ /);
			const removedStale = await gcWarm(config, 14);
			assert.ok(removedStale.some((line) => /stale base or lockfile/.test(line)), removedStale.join("\n"));
			assert.equal(await stat(first!.dir).then(() => true, () => false), false);

			const second = await ensureWarmBase(config, () => {});
			assert.ok(second !== null);
			assert.notEqual(second!.key, first!.key);
			assert.equal((await readFile(join(w.root, "setup-count"), "utf8")).trim().split("\n").length, 2, "the new base ran SETUP_CMD once");
			const other = testConfig(w.repo, w.data, { WARM_SETUP: "1", SETUP_CMD: setupCmd(w.root, "setup-count-2", "dep2.txt") });
			const third = await ensureWarmBase(other, () => {});
			assert.ok(third !== null);
			assert.notEqual(third!.key, second!.key, "a changed SETUP_CMD invalidates the seed");
			assert.equal(await stat(second!.dir).then(() => true, () => false), false, "the old seed is removed (one per repo)");
			const state = JSON.parse(await readFile(join(config.stateDir, "warm.json"), "utf8")) as { entries: Record<string, { lastUsedAt: number }> };
			const keys = Object.keys(state.entries);
			assert.equal(keys.length, 1);
			// Idle cleanup.
			const entry = state.entries[keys[0]!]!;
			entry.lastUsedAt = Date.now() - 20 * 86_400_000;
			await writeFile(join(config.stateDir, "warm.json"), JSON.stringify(state));
			const removedIdle = await gcWarm(other, 14);
			assert.ok(removedIdle.some((line) => /idle more than 14 days/.test(line)), removedIdle.join("\n"));
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("falls back to the normal SETUP_CMD when building the warm base fails", async () => {
		const w = await scratchRepo();
		const count = join(w.root, "setup-count");
		// Fail only inside the warm preparation worktree (_warm-...), succeed in the ticket worktree.
		const cmd = `case "$PWD" in *_warm-*) echo broken-warm >&2; exit 9;; esac; mkdir -p node_modules && echo ticket-dep > node_modules/dep.txt && case "$PWD" in *-fresh-*) ;; *) echo setup >> ${count};; esac`;
		const config = testConfig(w.repo, w.data, { WARM_SETUP: "1", SETUP_CMD: cmd, VERIFY_CMD: "test -f README.md" });
		const factory = await factoryFor(config);
		try {
			await ignoreNodeModules(w);
			await factory.start("T-FALLBACK", { gate: false });
			const t = await settle(factory, "T-FALLBACK");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.match(await readFile(join(t.worktree!, "node_modules", "dep.txt"), "utf8"), /ticket-dep/);
			assert.equal((await readFile(count, "utf8")).trim().split("\n").length, 1, "normal SETUP_CMD ran in the ticket worktree");
			assert.ok(t.events.some((e) => e.kind === "setup" && e.level === "warn" && /Warm base not used: normal SETUP_CMD will run/.test(e.text)));
			const state = JSON.parse(await readFile(join(config.stateDir, "warm.json"), "utf8").catch(() => "{\"entries\":{}}")) as { entries: Record<string, unknown> };
			assert.deepEqual(state.entries, {}, "a failed warm base does not leave a snapshot entry");
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
