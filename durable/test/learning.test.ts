// Learning loop: the decision ledger, Sentry incident matching/decisions and quality counts, and the
// retro pass that opens one PR for agents/skills edits and records before/after metrics.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import type { Issue, Ticket } from "../src/docs.ts";
import { Factory, type HostDeps } from "../src/host.ts";
import { decisionsJsonl, filterDecisions } from "../src/decisions.ts";
import { matchIncident } from "../src/incidents.ts";
import type { SentryApi, SentryIssue } from "../src/sentry.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

async function world(behaviour: Behaviour = {}, extra: Record<string, string> = {}, sentry: SentryApi | null = null) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, { VERIFY_CMD: "test -f README.md", ...extra });
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const deps: HostDeps = { config, models, lanes: structuredClone(lanes), tracker, gitHost, sentry, log: () => {}, gatePollMs: 50, admitPollMs: 50 };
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

class FakeSentry implements SentryApi {
	issuesList: SentryIssue[] = [];
	events = new Map<string, unknown>();
	async issues() {
		return { issues: this.issuesList, complete: true };
	}
	async latestEvent(id: string) {
		return this.events.get(id) ?? null;
	}
}

const finding = (line: string) => ({ content: [{ type: "text", text: line }] });

describe("decision ledger", { timeout: 120_000 }, () => {
	it("records decisions in one commit per action, redacts secrets, supports filters and survives a restart", async () => {
		const w = await world();
		const token = "ghp_123456789012345678901234567890123456";
		try {
			await w.factory.start("T-DEC", { gate: true });
			await waitFor(async () => (await w.factory.ticket("T-DEC"))?.state === "waiting_approval", "the gate");
			await w.factory.approve("T-DEC", `use pnpm ${token}`);
			let t = await settle(w.factory, "T-DEC");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			const all = await w.factory.decisions({ ticket: "T-DEC" });
			const kinds = all.records.map((d) => d.kind);
			assert.ok(kinds.includes("route"), kinds.join(" "));
			assert.ok(kinds.includes("model"));
			assert.ok(kinds.includes("approve"));
			assert.ok(kinds.includes("verdict"));
			assert.ok(kinds.includes("judge"));
			assert.ok(kinds.includes("merge"));
			assert.equal(all.records.filter((d) => d.kind === "approve").length, 1);
			assert.equal(all.records.filter((d) => d.kind === "judge").length, 1);
			assert.equal(all.records.filter((d) => d.kind === "verdict").length, 2);
			assert.equal(all.records.filter((d) => d.kind === "route").length, 1);
			const approve = all.records.find((d) => d.kind === "approve")!;
			assert.equal(approve.actor, "you");
			assert.match(approve.summary, /\[redacted\]/);
			assert.ok(!JSON.stringify(all.records).includes(token), "the ledger never holds the raw secret");
			const model = all.records.find((d) => d.kind === "model")!;
			assert.equal(model.run, t.run, "a decision keeps the run folder");
			assert.ok(model.promptHash !== undefined && model.promptHash !== null, "model decisions carry the prompt hash");
			assert.ok((model.lane ?? []).length > 0, "model decisions carry the lane");
			// Filters and text search.
			assert.equal((await w.factory.decisions({ kind: "verdict" })).total, 2);
			assert.ok((await w.factory.decisions({ actor: "you" })).records.every((d) => d.actor === "you"));
			assert.ok((await w.factory.decisions({ model: model.model ?? "" })).total >= 1);
			assert.ok((await w.factory.decisions({ q: "use pnpm" })).records.some((d) => d.kind === "approve"));
			assert.equal((await w.factory.decisions({ from: Date.now() + 60_000 })).total, 0);
			assert.equal((await w.factory.decisions({ limit: 2 })).records.length, 2);
			const jsonl = await w.factory.decisionsJsonl({ ticket: "T-DEC" });
			assert.equal(jsonl.trim().split("\n").length, all.total);
			assert.ok(!jsonl.includes(token));
			assert.equal(decisionsJsonl(filterDecisions(all.records).records).trim().split("\n").length, all.records.length);

			// Closing and reopening keeps the ledger and the run id.
			await w.factory.close();
			const reopened = await Factory.open(w.deps);
			try {
				const again = await reopened.decisions({ ticket: "T-DEC" });
				assert.equal(again.total, all.total);
				assert.equal(again.records.find((d) => d.kind === "model")?.run, t.run);
			} finally {
				await reopened.close();
			}
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("stores PR merge metadata and records a human-rework decision", async () => {
		const w = await world();
		try {
			await w.factory.start("T-MRG", { gate: false });
			const t = await settle(w.factory, "T-MRG");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			w.gitHost.prFeedback.set(t.pr!, { state: "MERGED", comments: ["please rename it"], head: "another-commit", mergeCommit: "deadbeef123456" });
			await w.factory.checkHumanFeedback();
			const after = (await w.factory.ticket("T-MRG"))!;
			assert.equal(after.human?.mergeCommit, "deadbeef123456");
			assert.equal(after.human?.reworked, true);
			assert.ok((after.human?.changedFiles ?? []).length > 0, "changed files are stored with the merge");
			assert.ok(after.human?.mergedAt !== null && after.human?.mergedAt !== undefined);
			const decisions = await w.factory.decisions({ ticket: "T-MRG", kind: "merge" });
			assert.ok(decisions.records.some((d) => d.decision === "MERGED" && d.evidence.commit === "deadbeef123456"));
			assert.ok((await w.factory.decisions({ ticket: "T-MRG", kind: "rule" })).records.some((d) => d.decision === "human-rework"));
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("agent incidents", { timeout: 120_000 }, () => {
	it("matches exact commit, file overlap and text mention candidates, and keeps the highest confidence", () => {
		const candidate = { ticketId: "T-1", cid: "T-1", pr: "https://github.com/o/r/pull/12", branch: "feature/x", mergeCommit: "abcdef1234567890", mergedAt: Date.now() - 3_600_000, model: "faux/faux-1", skills: ["tdd"], promptHash: "hash", lane: ["faux/faux-1"], reviewVerdict: "PASS" as const, judgeScore: 4, changedFiles: ["file.txt", "src/a.ts"], reworked: false, specGaps: [] };
		const exact = matchIncident({ title: "TypeError", culprit: "file.txt", release: "abcdef1234567890" }, null, [candidate]);
		assert.equal(exact?.match.confidence, "exact-commit");
		const file = matchIncident({ title: "Crash", culprit: "crash in src/a.ts" }, null, [candidate]);
		assert.equal(file?.match.confidence, "file-overlap");
		assert.deepEqual(file?.match.files, ["src/a.ts"]);
		const event = { entries: [{ type: "exception", data: { values: [{ stacktrace: { frames: [{ filename: "./file.txt", inApp: true }] } }] } }] };
		const byFrame = matchIncident({ title: "Crash", culprit: "unknown" }, event, [candidate]);
		assert.equal(byFrame?.match.confidence, "file-overlap");
		const mention = matchIncident({ title: "Regression from #12", culprit: "unknown" }, null, [candidate]);
		assert.equal(mention?.match.confidence, "text-mention");
		const revert = matchIncident({ title: "Revert PR #12", culprit: "unknown" }, null, [candidate]);
		assert.equal(revert?.match.confidence, "text-mention");
		assert.equal(matchIncident({ title: "Something else", culprit: "other.ts" }, null, [candidate]), null);
	});

	it("suggests incident links on sync without duplicates, and confirm/dismiss records the decision, lesson and quality count", async () => {
		const sentry = new FakeSentry();
		const w = await world({}, {}, sentry);
		try {
			await w.factory.start("T-INC", { gate: false });
			const t = await settle(w.factory, "T-INC");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			w.gitHost.prFeedback.set(t.pr!, { state: "MERGED", comments: [], mergeCommit: "deadbeef123456" });
			await w.factory.checkHumanFeedback();
			const merged = (await w.factory.ticket("T-INC"))!;
			assert.equal(merged.human?.mergeCommit, "deadbeef123456");
			const prNumber = /\/pr\/(\d+)$/.exec(t.pr!)?.[1] ?? "1";
			sentry.issuesList = [
				{ id: "1", shortId: "S-1", title: "TypeError in checkout", culprit: "x", release: "deadbeef123456", level: "error", status: "unresolved", substatus: "new", permalink: "https://sentry.test/1" },
				{ id: "2", shortId: "S-2", title: "Crash in file", culprit: "crash at file.txt", level: "error", status: "unresolved", substatus: "new", permalink: "https://sentry.test/2" },
				{ id: "3", shortId: "S-3", title: "Unrelated", culprit: "other.ts", level: "warning", status: "unresolved", substatus: "new", permalink: "https://sentry.test/3" },
				{ id: "4", shortId: "S-4", title: `Regression from #${prNumber}`, culprit: "unknown", level: "error", status: "unresolved", substatus: "new", permalink: "https://sentry.test/4" },
			];
			sentry.events.set("2", finding("file.txt"));
			await w.factory.syncSentry();
			let inbox = await w.factory.inbox();
			assert.equal(inbox.issues["1"]?.incident?.confidence, "exact-commit");
			assert.equal(inbox.issues["1"]?.incident?.ticketId, "T-INC");
			assert.equal(inbox.issues["2"]?.incident?.confidence, "file-overlap");
			assert.equal(inbox.issues["3"]?.incident, undefined);
			assert.equal(inbox.issues["4"]?.incident?.confidence, "text-mention");
			assert.match(inbox.issues["1"]?.incident?.summary ?? "", /likely caused by T-INC/);
			assert.match(inbox.issues["1"]?.incident?.summary ?? "", /model faux\/(?:faux|other)-1/);
			assert.match(inbox.issues["1"]?.incident?.summary ?? "", /review PASS/);
			const firstAt = inbox.issues["1"]!.incident!.at;
			await w.factory.syncSentry();
			inbox = await w.factory.inbox();
			assert.equal(inbox.issues["1"]?.incident?.at, firstAt, "duplicate sync keeps the same link");
			assert.equal(inbox.issues["1"]?.incident?.status, "suggested");

			const confirmed = await w.factory.confirmIncident("1", "bob");
			assert.equal(confirmed.incident?.status, "confirmed");
			assert.equal(confirmed.incident?.decidedBy, "bob");
			const lessons = await readFile(join(w.config.stateDir, "lessons.md"), "utf8");
			assert.match(lessons, /Incident S-1 \(exact-commit\): likely caused by T-INC/);
			const decisions = await w.factory.decisions({ kind: "incident" });
			assert.ok(decisions.records.some((d) => d.actor === "bob" && d.decision === "confirmed"));
			const dismissed = await w.factory.dismissIncident("2", "alice");
			assert.equal(dismissed.incident?.status, "dismissed");
			assert.ok((await w.factory.decisions({ kind: "incident" })).records.some((d) => d.actor === "alice" && d.decision === "dismissed"));
			const board = await w.factory.scoreboard();
			assert.equal(board.incidents, 1);
			assert.equal(board.rows.find((r) => r.cid === "T-INC")?.incidents, 1);
			assert.ok((board.incidentsByModel["faux/other-1"] ?? 0) >= 1 || (board.incidentsByModel["faux/faux-1"] ?? 0) >= 1);
			await assert.rejects(() => w.factory.confirmIncident("9", "bob"), /no Sentry issue/);
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("retro loop", { timeout: 180_000 }, () => {
	it("opens one PR for agents/skills edits, skips when nothing is new, and records after metrics once merged", async () => {
		const w = await world({
			judgeRaw: JSON.stringify({ score: 2, summary: "thin", criteria: [{ id: "AC-1", text: "it works", status: "met", evidence: "ac1.test" }], spec_gaps: ["missing edge case"] }),
			retroScript: "printf '\\n- extra rule\\n' >> agents/code.md && git add -A && git commit -qm 'retro: tighten coder prompt'",
		}, { RETRO: "1", RETRO_BUDGET_USD: "100", VERIFY_CMD: "test -f README.md" });
		try {
			await mkdir(join(w.repo, "agents"), { recursive: true });
			await writeFile(join(w.repo, "agents", "code.md"), "# Agent: coder\n");
			w.git(w.repo, "add", "agents/code.md");
			w.git(w.repo, "commit", "-qn", "-m", "factory agents");
			w.git(w.repo, "push", "-q", "origin", "main");
			const none = await w.factory.runRetro();
			assert.equal(none.skipped, true, "no qualifying run yet");
			await w.factory.start("T-RET", { gate: false });
			const t = await settle(w.factory, "T-RET");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.judge?.score, 2);
			const retro = await w.factory.runRetro();
			assert.equal(retro.skipped, false, retro.reason ?? "");
			assert.match(retro.pr ?? "", /^https:\/\/example\.test\/pr\//);
			assert.match(retro.branch ?? "", /^retro\//);
			assert.deepEqual(retro.tickets, ["T-RET"]);
			assert.deepEqual(retro.changedFiles, ["agents/code.md"]);
			assert.ok(w.gitHost.log.some((l) => l.startsWith("create main retro/")), w.gitHost.log.join("\n"));
			assert.ok(w.gitHost.log.some((l) => l.startsWith(`label ${retro.pr} test-label`)));
			const remote = w.git(w.root + "/origin.git", "show", `refs/heads/${retro.branch}:agents/code.md`).toString();
			assert.match(remote, /extra rule/);
			const state = JSON.parse(await readFile(join(w.config.stateDir, "retro.json"), "utf8")) as { last: { pr: string; branch: string; before: { avgJudge: number | null }; after?: { avgJudge: number | null } } };
			assert.equal(state.last.pr, retro.pr);
			assert.equal(state.last.before.avgJudge, 2);
			assert.equal(state.last.after, undefined);
			assert.ok((await w.factory.decisions({ kind: "retro" })).records.some((d) => d.decision === "pr-opened" && d.evidence.pr === retro.pr));

			const again = await w.factory.runRetro();
			assert.equal(again.skipped, true);
			assert.match(again.reason ?? "", /no new failure, low score, incident or human feedback/);

			// When the retro PR merges, the next pass records after metrics (and still skips a new PR).
			w.gitHost.states.set(state.last.branch, "MERGED");
			const after = await w.factory.runRetro();
			assert.equal(after.skipped, true);
			const updated = JSON.parse(await readFile(join(w.config.stateDir, "retro.json"), "utf8")) as { last: { after?: { avgJudge: number | null } } };
			assert.equal(updated.last.after?.avgJudge, 2);
			assert.ok((await w.factory.decisions({ kind: "retro" })).records.some((d) => d.decision === "metrics-after"));
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("skips without RETRO=1 and when the retro agent proposes no changes", async () => {
		const off = await world();
		try {
			const r = await off.factory.runRetro();
			assert.equal(r.skipped, true);
			assert.match(r.reason ?? "", /RETRO=0/);
		} finally {
			await off.factory.close();
			await rm(off.root, { recursive: true, force: true });
		}
		const noop = await world({ judgeRaw: JSON.stringify({ score: 1, summary: "bad" }), retroScript: "true" }, { RETRO: "1", VERIFY_CMD: "test -f README.md" });
		try {
			await mkdir(join(noop.repo, "agents"), { recursive: true });
			await writeFile(join(noop.repo, "agents", "code.md"), "# Agent: coder\n");
			noop.git(noop.repo, "add", "agents/code.md");
			noop.git(noop.repo, "commit", "-qn", "-m", "agents");
			noop.git(noop.repo, "push", "-q", "origin", "main");
			await noop.factory.start("T-NOP", { gate: false });
			await settle(noop.factory, "T-NOP");
			const r = await noop.factory.runRetro();
			assert.equal(r.skipped, true);
			assert.match(r.reason ?? "", /proposed no changes/);
			assert.ok(!noop.gitHost.log.some((l) => l.startsWith("create main retro/")));
		} finally {
			await noop.factory.close();
			await rm(noop.root, { recursive: true, force: true });
		}
	});
});
