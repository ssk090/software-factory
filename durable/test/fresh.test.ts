// The fresh verifier: branch gates run in a clean temporary worktree and a fresh container (or a
// clean host folder with SANDBOX=none), never in the worker's environment; a tampered worker cannot
// make a broken branch pass. Verify time is recorded and the temporary worktree is removed.
import assert from "node:assert/strict";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { Factory } from "../src/host.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

async function world(behaviour: Behaviour = {}, extra: Record<string, string> = {}) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, { VERIFY_CMD: "test -f README.md", ...extra });
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const factory = await Factory.open({ config, models, lanes, tracker, gitHost, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
	return { ...scratch, config, tracker, gitHost, factory };
}

async function settle(factory: Factory, id: string) {
	const ticket = (await factory.ticket(id))!;
	await factory.harness.waitForTask(ticket.taskId as TaskId, BACKGROUND_CONTEXT);
	return (await factory.ticket(id))!;
}

describe("fresh verifier", { timeout: 120_000 }, () => {
	it("runs the branch gate in a fresh worktree, ignoring the coder's tampered test runner and node_modules", async () => {
		// Real check: no forbidden.txt. SETUP_CMD recreates it in the fresh verifier. The coder commits
		// forbidden.txt but overwrites check.sh (untracked) in the worker worktree to always pass.
		const w = await world({
			coder: "printf '#!/bin/sh\\nexit 0\\n' > check.sh",
			coderFile: ["forbidden.txt", "bad\n"],
		}, { VERIFY_CMD: "sh check.sh", MAX_REPAIRS: "0" });
		try {
			const { writeFile } = await import("node:fs/promises");
			await writeFile(join(w.repo, "check.sh"), "#!/bin/sh\n! test -f forbidden.txt\n");
			w.git(w.repo, "add", "check.sh");
			w.git(w.repo, "commit", "-qm", "base check");
			w.git(w.repo, "push", "-q", "origin", "main");
			await w.factory.start("T-FRESH", { gate: false });
			const t = await settle(w.factory, "T-FRESH");
			assert.equal(t.state, "blocked");
			assert.match(t.blocked ?? "", /VERIFY_CMD still fails after the coder's second try/);
			assert.match(await readFile(join(t.worktree!, "check.sh"), "utf8"), /exit 0/, "the worker worktree was tampered");
			for (const round of [2, 3]) {
				assert.equal(await stat(join(t.run!, `verify-fresh-${round}.log`)).then(() => true, () => false), true);
				assert.match(await readFile(join(t.run!, `verify-${round}.log`), "utf8"), /VERIFY_CMD failed once \(exit 1\)/);
			}
			assert.ok(t.verify.some((v) => v.round === 2 && v.ok === false && typeof v.ms === "number"));
			assert.ok(t.events.some((e) => e.kind === "verify" && /Fresh verifier failed in .*verify-fresh-2\.log/.test(e.text)), t.events.map((e) => e.text).join("\n"));
			const trees = await readdir(w.config.treesDir).catch(() => []);
			assert.equal(trees.some((name) => name.includes("-fresh-")), false, "the temporary verifier worktree was removed");
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("passes a clean branch, records verify time, and removes the temporary worktree", async () => {
		const w = await world();
		try {
			await w.factory.start("T-CLEAN", { gate: false });
			const t = await settle(w.factory, "T-CLEAN");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.ok(t.events.some((e) => e.kind === "verify" && e.text.startsWith("Fresh verifier passed in ")), t.events.map((e) => e.text).join("\n"));
			assert.deepEqual(t.verify.map((v) => [v.round, v.ok]), [[1, true], [2, true], [4, true]]);
			assert.ok(t.verify.every((v) => typeof v.ms === "number" && (v.ms as number) >= 0), "verify time is recorded on the ticket");
			assert.equal(await stat(join(t.run!, "verify-fresh-2.log")).then(() => true, () => false), true);
			const trees: string[] = await readdir(w.config.treesDir).catch(() => []);
			assert.equal(trees.some((name) => name.includes("-fresh-")), false, "the temporary verifier worktree was removed");
			assert.ok(trees.includes(t.cid!), "the ticket's own worktree stays");
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("fails closed when the fresh verifier SETUP_CMD fails, without counting it as a pass", async () => {
		const w = await world({}, { SETUP_CMD: "case \"$PWD\" in *-fresh-*) echo fresh-setup-broken >&2; exit 7;; esac", VERIFY_CMD: "test -f README.md", MAX_REPAIRS: "0" });
		try {
			await w.factory.start("T-SETUP-FAIL", { gate: false });
			const t = await settle(w.factory, "T-SETUP-FAIL");
			assert.equal(t.state, "blocked");
			assert.match(t.blocked ?? "", /fresh verifier SETUP_CMD failed \(exit 7/);
			assert.match(await readFile(join(t.run!, "verify-fresh-2-setup.log"), "utf8"), /fresh-setup-broken/);
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
