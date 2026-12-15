// The Work board: phase-to-column mapping, Done/Canceled rules, payload, PR review card sync,
// read-only PR review, new-commit re-review and merge closing.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { BOARD_COLUMNS, type BoardPr, buildBoard, columnForPhase, columnForTicket, PHASE_COLUMN } from "../src/board.ts";
import type { Ticket } from "../src/docs.ts";
import { Factory, type HostDeps } from "../src/host.ts";
import { PHASES } from "../src/pipeline.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

const context = BACKGROUND_CONTEXT;

function ticket(over: Partial<Ticket>): Ticket {
	return {
		id: "T-1", cid: "T-1", title: "A ticket", url: "https://example.test/t/T-1", mode: "full", state: "running", phase: "code", taskId: null,
		branch: null, worktree: null, run: null, slot: null, specStatus: null, approved: null, verify: [], reviews: [], pr: null, judge: null,
		blocked: null, steps: [], resume: null, source: null, paused: null, events: [], created: 1000, updated: 2000, ...over,
	};
}

async function world(behaviour: Behaviour = {}, extra: Record<string, string> = {}) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, extra);
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const deps: HostDeps = { config, models, lanes, tracker, gitHost, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 };
	return { ...scratch, config, tracker, gitHost, deps, models };
}

async function settle(factory: Factory, id: string): Promise<Ticket> {
	const ticket = (await factory.ticket(id))!;
	await factory.harness.waitForTask(ticket.taskId as TaskId, context);
	return (await factory.ticket(id))!;
}

describe("work board", () => {
	it("maps every pipeline phase to exactly one board column", () => {
		const seen = new Map<string, string>();
		for (const p of PHASES) {
			const col = columnForPhase(p.phase);
			assert.ok(col !== null, `${p.phase} belongs to a column`);
			assert.equal(seen.has(p.phase), false, `${p.phase} appears once`);
			seen.set(p.phase, col!);
		}
		for (const col of BOARD_COLUMNS) assert.ok(typeof col.title === "string" && col.description.length > 0);
		assert.equal(PHASE_COLUMN.gate, "planning");
		assert.equal(PHASE_COLUMN.pr, "building");
		assert.equal(PHASE_COLUMN.review, "review");
		assert.equal(columnForPhase("triage"), "triage");
	});

	it("applies Done, Canceled, Intake and Review rules to work cards", () => {
		assert.equal(columnForTicket(ticket({ state: "queued", phase: "start" })), "intake");
		assert.equal(columnForTicket(ticket({ state: "running", phase: "spec" })), "planning");
		assert.equal(columnForTicket(ticket({ state: "running", phase: "code" })), "building");
		assert.equal(columnForTicket(ticket({ state: "in_review", phase: "report" })), "review");
		assert.equal(columnForTicket(ticket({ state: "in_review", phase: "report", human: { at: 1, state: "MERGED", comments: [] } })), "done");
		assert.equal(columnForTicket(ticket({ state: "in_review", phase: "report", human: { at: 1, state: "CLOSED", comments: [] } })), "done");
		assert.equal(columnForTicket(ticket({ state: "stopped", phase: "code" })), "canceled");
		const board = buildBoard({ tickets: [ticket({ id: "T-2", cid: "T-2", state: "queued", phase: "start" }), ticket({ id: "T-3", cid: "T-3", state: "in_review", phase: "report", human: { at: 1, state: "MERGED", comments: [] } })], prs: [], phases: PHASES.filter((p) => p.phase !== "triage"), now: 5000 });
		assert.equal(board.columns.some((c) => c.id === "triage"), false, "Triage hides when there is no triage phase");
		assert.equal(board.columns.find((c) => c.id === "intake")?.cards[0]?.action, "plan");
		assert.equal(board.columns.find((c) => c.id === "done")?.cards[0]?.statusLabel, "Merged");
		const withTriage = buildBoard({ tickets: [], prs: [], phases: [...PHASES, { phase: "triage", label: "Triage" }], now: 1 });
		assert.ok(withTriage.columns.some((c) => c.id === "triage"));
	});

	it("syncs external PRs, runs a read-only review, re-reviews a new commit and closes on merge", async () => {
		const w = await world();
		const factory = await Factory.open(w.deps);
		try {
			const pr = { repo: "acme/app", number: 7, url: "https://github.com/acme/app/pull/7", title: "Fix the form", author: "alice", branch: "fix/form", base: "main", headSha: "sha1", age: Date.now() - 3_600_000, draft: false };
			w.gitHost.openPrs.push(pr);
			w.gitHost.checkStates = [{ name: "ci", bucket: "pass" }, { name: "lint", bucket: "pending" }];
			const synced = await factory.syncBoardPrs();
			assert.equal(synced.prs, 1);
			assert.equal(synced.upserted, 1);
			let board = await factory.board();
			const card = board.columns.find((c) => c.id === "review")?.cards.find((c) => c.kind === "pr");
			assert.equal(card?.key, "acme/app#7");
			assert.equal(card?.statusLabel, "Needs review");
			assert.equal(card?.assignee, "alice");
			assert.equal(card?.action, "review");
			assert.equal(card?.actionLabel, "Review");
			const item = (await factory.harness.snapshot(await import("../src/board.ts").then((m) => m.BoardPrsDoc), context))!.items["acme/app#7"]!;
			assert.deepEqual(item.checks, { pass: 1, fail: 0, pending: 1, skipping: 0 });
			// Review: round 1 finds P1 and FIX.
			const reviewed = await factory.reviewBoardPr("acme/app#7");
			assert.equal(reviewed.rounds, 1);
			assert.equal(reviewed.reviewState, "changes_requested");
			assert.equal(reviewed.reviewedSha, "sha1");
			assert.equal(w.gitHost.prReviews.length, 1);
			assert.equal(w.gitHost.prReviews[0]?.pr, pr.url);
			// A new commit marks the card for re-review.
			pr.headSha = "sha2";
			await factory.syncBoardPrs();
			board = await factory.board();
			const re = board.columns.find((c) => c.id === "review")?.cards.find((c) => c.kind === "pr");
			assert.equal(re?.statusLabel, "Needs review");
			assert.equal(re?.actionLabel, "Re-review");
			const reviewed2 = await factory.reviewBoardPr("acme/app#7");
			assert.equal(reviewed2.rounds, 2);
			assert.equal(reviewed2.reviewState, "approved");
			assert.equal(reviewed2.lastVerdict, "PASS");
			// Merge closes the review card and moves it to Done.
			w.gitHost.openPrs.length = 0;
			w.gitHost.prFeedback.set(pr.url, { state: "MERGED", comments: [], head: "sha2" });
			await factory.syncBoardPrs();
			board = await factory.board();
			const merged = board.columns.find((c) => c.id === "done")?.cards.find((c) => c.kind === "pr");
			assert.equal(merged?.key, "acme/app#7");
			assert.equal(merged?.statusLabel, "Merged");
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("links a ticket PR card, falls back to a comment when an inline line is outside the diff, and closes a closed PR", async () => {
		const w = await world();
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-68", { gate: false });
			const t = await settle(factory, "T-68");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			w.gitHost.openPrs.push({ repo: "acme/repo", number: 1, url: t.pr!, title: t.title, author: "factory", branch: t.branch!, base: "main", headSha: "abc", age: Date.now(), draft: false });
			await factory.syncBoardPrs();
			const snapshot = await factory.harness.snapshot((await import("../src/board.ts")).BoardPrsDoc, context);
			assert.equal(snapshot?.items["acme/repo#1"]?.linkedTicket, "T-68");
			w.gitHost.reviewFails = true;
			await factory.reviewBoardPr("acme/repo#1");
			assert.ok(w.gitHost.prComments.some((c) => c.body.includes("## Inline comments") && c.body.includes("file.txt:1")), JSON.stringify(w.gitHost.prComments));
			w.gitHost.openPrs.length = 0;
			w.gitHost.prFeedback.set(t.pr!, { state: "CLOSED", comments: [], head: "abc" });
			await factory.syncBoardPrs();
			const after = (await factory.ticket("T-68"))!;
			assert.equal(after.human?.state, "CLOSED");
			const board = await factory.board();
			assert.ok(board.columns.find((c) => c.id === "canceled")?.cards.some((c) => c.kind === "pr" && c.statusLabel === "Closed"));
			assert.ok(board.columns.find((c) => c.id === "done")?.cards.some((c) => c.kind === "ticket"));
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
