// Cross-ticket file claims (wait/warn, release, claim changes) and base-move revalidation (intent
// HOLDS/STALE, unrelated changes, verify failure, persistence).
import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { extendClaims, findClaimConflicts, parseClaims, pathConflict, registerClaims, releaseClaims } from "../src/claims.ts";
import type { Ticket } from "../src/docs.ts";
import { Factory, type HostDeps } from "../src/host.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

async function world(behaviour: Behaviour = {}, extra: Record<string, string> = {}) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, { VERIFY_CMD: "test -f README.md", ...extra });
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const deps: HostDeps = { config, models, lanes: structuredClone(lanes), tracker, gitHost, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 };
	const factory = await Factory.open(deps);
	return { ...scratch, config, tracker, gitHost, deps, factory };
}

async function settle(factory: Factory, id: string): Promise<Ticket> {
	const ticket = (await factory.ticket(id))!;
	await factory.harness.waitForTask(ticket.taskId as TaskId, BACKGROUND_CONTEXT);
	return (await factory.ticket(id))!;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 15_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${what}`);
}

const claim = (paths: string[], repo = "repo") => ({ claims: [{ repo, paths }] });

describe("file claims", { timeout: 180_000 }, () => {
	it("detects path, directory, glob and symbol overlaps, ignoring shared lockfiles and other repos", () => {
		assert.equal(pathConflict("src/a.ts", "src/a.ts"), true);
		assert.equal(pathConflict("src/utils/", "src/utils/x.ts"), true);
		assert.equal(pathConflict("src/utils", "src/utils/x.ts"), true);
		assert.equal(pathConflict("src/**/*.ts", "src/a.ts"), true);
		assert.equal(pathConflict("src/a.ts", "src/b.ts"), false);
		assert.equal(pathConflict("src/components/", "src/utils/x.ts"), false);
		const parsed = parseClaims(JSON.stringify(claim(["src/a.ts"], "repo")));
		assert.equal(parsed !== null && parsed.ok, true);
		const bad = parseClaims("{\"claims\":[{\"repo\":\"\",\"paths\":[\"/abs\",\"../up\"]}]}");
		assert.equal(bad !== null && !bad.ok, true);
		const doc = { entries: {} as Record<string, import("../src/claims.ts").ClaimEntry> };
		registerClaims({} as never, doc, "T-A", "T-A", [
			{ repo: "repo", paths: ["src/shared.ts", "package-lock.json"], symbols: ["total"] },
			{ repo: "api", paths: ["src/Api.java"] },
		]);
		assert.equal(findClaimConflicts(doc.entries, "T-B", [{ repo: "repo", paths: ["package-lock.json"] }]).length, 0, "shared lockfiles are ignored");
		assert.equal(findClaimConflicts(doc.entries, "T-B", [{ repo: "api", paths: ["src/Api.java"] }]).length, 1, "same path in a backend repo conflicts");
		assert.equal(findClaimConflicts(doc.entries, "T-B", [{ repo: "repo", paths: ["src/other/"], symbols: ["total"] }]).length, 1, "same symbol conflicts");
		assert.equal(findClaimConflicts(doc.entries, "T-B", [{ repo: "repo", paths: ["src/other/"] }]).length, 0);
		assert.deepEqual(extendClaims(doc, "T-A", "T-A", "repo", ["package.json", "src/extra.ts"]), ["src/extra.ts"]);
		assert.equal(releaseClaims({} as never, doc, "T-A"), 2);
		assert.deepEqual(doc.entries, {});
	});

	it("waits when another active ticket claims the same file, and non-overlapping tickets proceed", async () => {
		const same = await world({ claims: () => claim(["file.txt"]), coderSleep: 1 }, { MAX_PARALLEL: "2" });
		try {
			await same.factory.start("C-A", { gate: false });
			await waitFor(async () => (await same.factory.ticket("C-A"))?.claimsActive === true, "C-A claims");
			await same.factory.start("C-B", { gate: false });
			const [a, b] = await Promise.all([settle(same.factory, "C-A"), settle(same.factory, "C-B")]);
			assert.equal(a.state, "in_review", a.blocked ?? "");
			assert.equal(b.state, "in_review", b.blocked ?? "");
			assert.ok(b.events.some((e) => e.kind === "claim" && e.level === "warn" && /Waiting for claim: C-A/.test(e.text)), b.events.map((e) => e.text).join("\n"));
			assert.ok(!a.events.some((e) => /Waiting for claim/.test(e.text)));
			assert.deepEqual(await same.factory.claims(), [], "claims are released when the tickets finish");
		} finally {
			await same.factory.close();
			await rm(same.root, { recursive: true, force: true });
		}
		const disjoint = await world({
			claims: (id: string) => claim([id === "C-X" ? "src/x.txt" : "src/y.txt"]),
			coderCommit: (id: string) => (id === "C-X" ? "src/x.txt" : "src/y.txt"),
			coderSleep: 1,
		}, { MAX_PARALLEL: "2" });
		try {
			await disjoint.factory.start("C-X", { gate: false });
			await disjoint.factory.start("C-Y", { gate: false });
			const [x, y] = await Promise.all([settle(disjoint.factory, "C-X"), settle(disjoint.factory, "C-Y")]);
			assert.equal(x.state, "in_review");
			assert.equal(y.state, "in_review", y.blocked ?? "");
			assert.ok(!y.events.some((e) => /Waiting for claim/.test(e.text)), "non-overlapping claims do not wait");
			assert.deepEqual(await disjoint.factory.claims(), []);
		} finally {
			await disjoint.factory.close();
			await rm(disjoint.root, { recursive: true, force: true });
		}
	});

	it("proceeds with a warning in CLAIMS=warn mode", async () => {
		const w = await world({ claims: () => claim(["file.txt"]) }, { MAX_PARALLEL: "2", CLAIMS: "warn" });
		try {
			await w.factory.start("W-A", { gate: false });
			await waitFor(async () => (await w.factory.ticket("W-A"))?.claimsActive === true, "W-A claims");
			await w.factory.start("W-B", { gate: false });
			const b = await settle(w.factory, "W-B");
			assert.equal(b.state, "in_review", b.blocked ?? "");
			assert.ok(b.events.some((e) => e.kind === "claim" && e.level === "warn" && /proceeding with warning \(CLAIMS=warn\)/.test(e.text)), b.events.map((e) => e.text).join("\n"));
			assert.ok(!b.events.some((e) => /Waiting for claim/.test(e.text)));
			await settle(w.factory, "W-A");
			assert.deepEqual(await w.factory.claims(), []);
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("keeps waiting on a claim across a restart and continues when the blocker stops", async () => {
		const w = await world({ claims: () => claim(["file.txt"]) }, { MAX_PARALLEL: "2" });
		try {
			await w.factory.start("S-A", { gate: false });
			await waitFor(async () => (await w.factory.ticket("S-A"))?.claimsActive === true, "S-A claims");
			await w.factory.pause("S-A");
			await w.factory.start("S-B", { gate: false });
			await waitFor(async () => Boolean((await w.factory.ticket("S-B"))?.events.some((e) => /Waiting for claim: S-A/.test(e.text))), "S-B waiting on the claim");
			await w.factory.close();
			const reopened = await Factory.open(w.deps);
			try {
				const before = (await reopened.ticket("S-B"))!;
				assert.ok(before.events.some((e) => /Waiting for claim: S-A/.test(e.text)), "the waiting event survives the restart");
				await reopened.stop("S-A");
				await settle(reopened, "S-A");
				const b = await settle(reopened, "S-B");
				assert.equal(b.state, "in_review", b.blocked ?? "");
				assert.deepEqual(await reopened.claims(), []);
			} finally {
				await reopened.close();
			}
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("extends the claim for unplanned files and blocks a coder that enters another active claim", async () => {
		const single = await world({ claims: claim(["file.txt"]), coderFile: ["extra.txt", "extra\n"] });
		try {
			await single.factory.start("U-A", { gate: false });
			const t = await settle(single.factory, "U-A");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.ok(t.events.some((e) => e.kind === "claim" && /coder claim updated: .*extra\.txt/.test(e.text)), t.events.map((e) => e.text).join("\n"));
			assert.deepEqual(await single.factory.claims(), []);
		} finally {
			await single.factory.close();
			await rm(single.root, { recursive: true, force: true });
		}
		const conflict = await world({
			claims: (id: string) => claim(id === "K-A" ? ["shared.txt"] : ["file.txt"]),
			coderFile: ["shared.txt", "changed\n"],
		}, { MAX_PARALLEL: "2" });
		try {
			await conflict.factory.start("K-A", { gate: false });
			await waitFor(async () => (await conflict.factory.ticket("K-A"))?.claimsActive === true, "K-A claims");
			await conflict.factory.pause("K-A");
			await waitFor(async () => (await conflict.factory.ticket("K-A"))?.paused !== null && (await conflict.factory.ticket("K-A"))?.paused !== undefined, "K-A paused");
			await conflict.factory.start("K-B", { gate: false });
			const b = await settle(conflict.factory, "K-B");
			assert.equal(b.state, "blocked");
			assert.match(b.blocked ?? "", /claim conflict: coder changed shared\.txt claimed by K-A/);
			await conflict.factory.stop("K-A");
			await settle(conflict.factory, "K-A");
			assert.deepEqual(await conflict.factory.claims(), [], "stopped and blocked tickets release their claims");
		} finally {
			await conflict.factory.close();
			await rm(conflict.root, { recursive: true, force: true });
		}
	});
});

describe("base-move revalidation", { timeout: 180_000 }, () => {
	async function baseLib(w: Awaited<ReturnType<typeof scratchRepo>>, text = "export const total = (cents: number) => cents / 100;\n") {
		await writeFile(join(w.repo, "lib.ts"), text);
		w.git(w.repo, "add", "lib.ts");
		w.git(w.repo, "commit", "-qn", "-m", "lib");
		w.git(w.repo, "push", "-q", "origin", "main");
	}
	async function moveBase(w: Awaited<ReturnType<typeof scratchRepo>>, files: Record<string, string>, message = "base moved") {
		for (const [path, content] of Object.entries(files)) await writeFile(join(w.repo, path), content);
		w.git(w.repo, "add", "-A");
		w.git(w.repo, "commit", "-qn", "-m", message);
		w.git(w.repo, "push", "-q", "origin", "main");
		return w.git(w.repo, "rev-parse", "main").toString().trim();
	}

	it("revalidates only affected tickets: HOLDS merges, verifies, checks intent, pushes quietly and persists", async () => {
		const w = await world({ claims: claim(["lib.ts", "file.txt"]) });
		try {
			await baseLib(w);
			await w.factory.start("R-HOLD", { gate: false });
			const before = await settle(w.factory, "R-HOLD");
			assert.equal(before.state, "in_review", before.blocked ?? "");
			assert.ok(before.baseSha && before.checkedBaseSha === before.baseSha);
			const newSha = await moveBase(w, { "lib.ts": "export const total = (cents: number) => cents;\n" });
			const commentsBefore = w.gitHost.log.filter((l) => l.startsWith("comment ")).length;
			const result = await w.factory.revalidateBase();
			assert.equal(result.baseSha, newSha);
			assert.deepEqual(result.checked, ["R-HOLD"]);
			const after = (await w.factory.ticket("R-HOLD"))!;
			assert.equal(after.state, "in_review");
			assert.equal(after.checkedBaseSha, newSha);
			assert.equal(after.baseMoved, null);
			assert.equal(after.intentChecks, 1);
			assert.match(await readFile(join(after.run!, "intent-1.md"), "utf8"), /VERDICT: HOLDS/);
			assert.ok(after.events.some((e) => e.kind === "base" && /Base moved to .*merged and verified, intent HOLDS/.test(e.text)), after.events.map((e) => e.text).join("\n"));
			let contains = true;
			try {
				w.git(w.repo, "merge-base", "--is-ancestor", newSha, `origin/${after.branch}`);
			} catch {
				contains = false;
			}
			assert.equal(contains, true, "HOLDS pushes the base merge to the PR branch");
			assert.equal(w.gitHost.log.filter((l) => l.startsWith("comment ")).length, commentsBefore, "HOLDS adds no PR comment");
			await w.factory.close();
			const reopened = await Factory.open(w.deps);
			try {
				const persisted = (await reopened.ticket("R-HOLD"))!;
				assert.equal(persisted.checkedBaseSha, newSha);
				assert.equal(persisted.baseSha, before.baseSha);
				assert.equal(persisted.intentChecks, 1);
			} finally {
				await reopened.close();
			}
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("blocks on an intent STALE verdict or a base verify failure without pushing, and ignores unrelated base changes", async () => {
		const staleWorld = await world({ claims: claim(["lib.ts", "file.txt"]), intentVerdict: "STALE" });
		try {
			await baseLib(staleWorld);
			await staleWorld.factory.start("R-STALE", { gate: false });
			const before = await settle(staleWorld.factory, "R-STALE");
			const commentsBefore = staleWorld.gitHost.log.filter((l) => l.startsWith("comment ")).length;
			const newSha = await moveBase(staleWorld, { "lib.ts": "export const total = (cents: number) => cents / 100;\n// changed\n" });
			const result = await staleWorld.factory.revalidateBase();
			assert.deepEqual(result.stale, ["R-STALE"]);
			const t = (await staleWorld.factory.ticket("R-STALE"))!;
			assert.equal(t.state, "blocked");
			assert.equal(t.checkedBaseSha, before.checkedBaseSha, "a stale ticket keeps the old checked base");
			assert.equal(t.baseMoved?.stale, true);
			assert.equal(t.baseMoved?.sha, newSha);
			assert.match(t.blocked ?? "", /intent STALE after base move/);
			assert.match(await readFile(join(t.run!, "intent-1.md"), "utf8"), /VERDICT: STALE/);
			assert.equal(staleWorld.gitHost.log.filter((l) => l.startsWith("comment ")).length, commentsBefore + 1, "STALE comments on the PR");
		} finally {
			await staleWorld.factory.close();
			await rm(staleWorld.root, { recursive: true, force: true });
		}
		// A stale push check helper result: origin branch must not contain the new base commit.
		const staleCheck = await world({ claims: claim(["lib.ts", "file.txt"]), intentVerdict: "STALE" });
		try {
			await baseLib(staleCheck);
			await staleCheck.factory.start("R-CHECK", { gate: false });
			await settle(staleCheck.factory, "R-CHECK");
			const newSha = await moveBase(staleCheck, { "lib.ts": "export const total = (c: number) => c;\n" });
			await staleCheck.factory.revalidateBase();
			const t = (await staleCheck.factory.ticket("R-CHECK"))!;
			let contains = true;
			try {
				staleCheck.git(staleCheck.repo, "merge-base", "--is-ancestor", newSha, `origin/${t.branch}`);
			} catch {
				contains = false;
			}
			assert.equal(contains, false, "STALE is not pushed");
		} finally {
			await staleCheck.factory.close();
			await rm(staleCheck.root, { recursive: true, force: true });
		}

		const unrelated = await world({ claims: claim(["lib.ts", "file.txt"]) });
		try {
			await baseLib(unrelated);
			await unrelated.factory.start("R-UNREL", { gate: false });
			await settle(unrelated.factory, "R-UNREL");
			const newSha = await moveBase(unrelated, { "other.txt": "unrelated\n" });
			const result = await unrelated.factory.revalidateBase();
			assert.deepEqual(result.checked, []);
			assert.deepEqual(result.stale, []);
			const t = (await unrelated.factory.ticket("R-UNREL"))!;
			assert.equal(t.state, "in_review");
			assert.equal(await stat(join(t.run!, "intent-1.md")).then(() => true, () => false), false, "no intent check for an unrelated base move");
			assert.equal(t.checkedBaseSha, newSha, "the unrelated base move is recorded quietly");
			assert.equal(t.baseSha !== null, true);
		} finally {
			await unrelated.factory.close();
			await rm(unrelated.root, { recursive: true, force: true });
		}

		const failing = await world({ claims: claim(["lib.ts", "file.txt"]) }, { VERIFY_CMD: "test ! -f bad.txt" });
		try {
			await baseLib(failing);
			await failing.factory.start("R-VFAIL", { gate: false });
			const before = await settle(failing.factory, "R-VFAIL");
			const newSha = await moveBase(failing, { "bad.txt": "breaks the check\n", "lib.ts": "export const total = (c: number) => c;\n" });
			const result = await failing.factory.revalidateBase();
			assert.deepEqual(result.stale, ["R-VFAIL"]);
			const t = (await failing.factory.ticket("R-VFAIL"))!;
			assert.equal(t.state, "blocked");
			assert.match(t.blocked ?? "", /VERIFY_CMD failed after merging the base/);
			assert.equal(t.baseMoved?.stale, true);
			assert.equal(t.checkedBaseSha, before.checkedBaseSha);
			assert.match(await readFile(join(t.run!, `verify-base-${newSha.slice(0, 7)}.log`), "utf8").catch(() => ""), /^$/);
			let pushed = true;
			try {
				failing.git(failing.repo, "merge-base", "--is-ancestor", newSha, `origin/${t.branch}`);
			} catch {
				pushed = false;
			}
			assert.equal(pushed, false, "a failed base merge is not pushed");
		} finally {
			await failing.factory.close();
			await rm(failing.root, { recursive: true, force: true });
		}
	});
});
