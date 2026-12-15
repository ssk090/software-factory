// Multiplayer: users and roles, audit actors, structured answers, pair mode and the digest.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { answersMarkdown, parseQuestions, validateAnswers } from "../src/answers.ts";
import { buildDigest, type DigestTicket } from "../src/digest.ts";
import type { Ticket } from "../src/docs.ts";
import { Factory, type HostDeps } from "../src/host.ts";
import { startServer } from "../src/server.ts";
import { addUser, atLeast, authenticate, hashToken, loadUsers, LOCAL_ACTOR, removeUser } from "../src/users.ts";
import { FakeGitHost, FakeTracker, fauxAgents, here, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

const context = BACKGROUND_CONTEXT;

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

describe("users and roles", () => {
	it("adds users with hashed tokens, authenticates and enforces role order", async () => {
		const dir = await mkdtemp(join(tmpdir(), "sf-users-"));
		try {
			const file = join(dir, "users.json");
			const alice = await addUser(file, "alice", "approver");
			const bob = await addUser(file, "bob", "viewer");
			assert.match(alice.token, /^[A-Za-z0-9_-]{20,}$/);
			const doc = await loadUsers(file);
			assert.equal(doc.users.length, 2);
			assert.ok(!JSON.stringify(doc).includes(alice.token), "only the token hash is stored");
			assert.equal(doc.users.find((u) => u.name === "alice")?.tokenHash, hashToken(alice.token));
			assert.deepEqual(await authenticate(file, alice.token), { name: "alice", role: "approver" });
			assert.equal(await authenticate(file, "wrong"), null);
			assert.equal(await authenticate(file, bob.token).then((a) => a?.role), "viewer");
			assert.equal(atLeast(alice.user, "approver"), true);
			assert.equal(atLeast(bob.user, "requester"), false);
			assert.equal(atLeast(LOCAL_ACTOR, "admin"), true);
			await assert.rejects(() => addUser(file, "alice", "admin"), /already exists/);
			await assert.rejects(() => addUser(file, "carol", "root"), /role must be/);
			assert.equal(await removeUser(file, "bob"), true);
			assert.equal(await authenticate(file, bob.token), null);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses non-admin actions in users auth mode and records the acting user", async () => {
		const w = await world({}, { AUTH_MODE: "users" });
		const file = join(w.data, "state", "users.json");
		const viewer = await addUser(file, "view", "viewer");
		const requester = await addUser(file, "requester", "requester");
		const admin = await addUser(file, "admin", "admin");
		const factory = await Factory.open(w.deps);
		const server = await startServer(factory, { dashboardFile: join(here, "durable", "dashboard", "index.html"), tokenFile: join(w.data, "state", "dash.token") });
		try {
			const get = (path: string, token: string) => fetch(`${server.url}${path}`, { headers: { "X-User-Token": token } });
			const post = (path: string, token: string, body: unknown = {}) => fetch(`${server.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-User-Token": token }, body: JSON.stringify(body) });
			assert.equal((await get("/api/me", "")).status, 401);
			const me = await (await get("/api/me", viewer.token)).json();
			assert.deepEqual(me.actor, { name: "view", role: "viewer" });
			assert.equal((await get("/api/setup", viewer.token)).status, 403);
			assert.equal((await get("/api/users", viewer.token)).status, 403);
			assert.equal((await get("/api/users", admin.token)).status, 200);
			assert.equal((await post("/api/gc", viewer.token)).status, 403);
			assert.equal((await post("/api/gc", admin.token)).status, 200);
			assert.equal((await post("/api/tickets/T-1/start", viewer.token, { gate: true })).status, 403);
			assert.notEqual((await post("/api/tickets/T-1/steer", requester.token, { text: "hi" })).status, 403);
		} finally {
			await server.server.close();
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("keeps the local single-user mode with the dash token", async () => {
		const w = await world();
		const factory = await Factory.open(w.deps);
		const server = await startServer(factory, { dashboardFile: join(here, "durable", "dashboard", "index.html"), tokenFile: join(w.data, "state", "dash.token") });
		try {
			const me = await (await fetch(`${server.url}/api/me`, { headers: { "X-Factory-Token": server.token } })).json();
			assert.equal(me.authMode, "local");
			assert.equal(me.actor.name, "local");
			assert.equal(me.actor.role, "admin");
		} finally {
			await server.server.close();
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("structured answers", () => {
	const valid = JSON.stringify([
		{ id: "q1", question: "Which database?", why: "It changes the plan", options: [{ key: "pg", label: "Postgres" }, { key: "sqlite", label: "SQLite" }], allowOther: true, defaultKey: "pg" },
		{ id: "q2", question: "Ship now?", options: [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }] },
	]);

	it("validates the question schema, options, other text, unknown ids and duplicates", () => {
		const parsed = parseQuestions(valid);
		assert.ok(parsed.ok);
		assert.equal(parsed.questions.length, 2);
		assert.equal(parsed.questions[0]?.defaultKey, "pg");
		const bad = parseQuestions(JSON.stringify([{ id: "q", question: "x", options: [{ key: "a", label: "A" }] }]));
		assert.ok(!bad.ok);
		assert.match(bad.faults.join(" "), /2 to 4 options/);
		assert.match(JSON.stringify(parseQuestions("not json")), /not valid JSON/);
		const qs = parsed.questions;
		assert.ok(validateAnswers(qs, [{ id: "q1", key: "pg" }], [], "alice", 10).ok);
		const chosen = validateAnswers(qs, [{ id: "q1", text: "MySQL" }], [], "alice", 10);
		assert.ok(chosen.ok);
		assert.equal(chosen.answers[0]?.text, "MySQL");
		const noOther = validateAnswers(qs, [{ id: "q2", text: "maybe" }], [], "alice");
		assert.ok(!noOther.ok);
		assert.ok(!validateAnswers(qs, [{ id: "nope", key: "x" }], [], "alice").ok);
		assert.ok(!validateAnswers(qs, [{ id: "q1", key: "bad" }], [], "alice").ok);
		const once = validateAnswers(qs, [{ id: "q1", key: "pg" }], [], "alice", 10);
		assert.ok(once.ok);
		assert.match(JSON.stringify(validateAnswers(qs, [{ id: "q1", key: "pg" }], once.answers, "bob")), /already answered/);
		assert.match(answersMarkdown(qs, once.answers), /Chosen: pg \(Postgres\)/);
	});

	it("blocks the spec on questions, accepts an option and other text once, survives restart and reaches the spec prompt", async () => {
		const questions = JSON.stringify([{ id: "q1", question: "Which colour?", options: [{ key: "red", label: "Red" }, { key: "blue", label: "Blue" }], allowOther: true }]);
		const seen: string[] = [];
		const w = await world({ specNeedsInput: questions, onSpec: (messages) => { const last = messages.at(-1); if (last?.role === "user") seen.push(JSON.stringify(last.content)); } });
		let factory = await Factory.open(w.deps);
		try {
			await factory.start("T-67", { gate: false });
			let t = await settle(factory, "T-67");
			assert.equal(t.state, "blocked");
			assert.equal(t.questions?.length, 1);
			assert.match(t.blocked ?? "", /1 open question/);
			await assert.rejects(() => factory.answer("T-67", [{ id: "nope", key: "x" }], "alice"), /unknown question id/);
			await assert.rejects(() => factory.answer("T-67", [{ id: "q1", key: "green" }], "alice"), /unknown option key/);
			await factory.answer("T-67", [{ id: "q1", key: "blue" }], "alice");
			await assert.rejects(() => factory.answer("T-67", [{ id: "q1", key: "red" }], "bob"), /already answered/);
			t = (await factory.ticket("T-67"))!;
			assert.deepEqual(t.answers?.map((a) => [a.id, a.key, a.by]), [["q1", "blue", "alice"]]);
			assert.ok(t.events.some((e) => e.kind === "answer" && e.actor === "alice"));
			const answersFile = JSON.parse(await readFile(join(t.run!, "answers.json"), "utf8")) as unknown[];
			assert.equal(answersFile.length, 1);
			assert.match(await readFile(join(t.run!, "answers.md"), "utf8"), /Chosen: blue \(Blue\)/);
			// The answer wakes the ticket; its next spec prompt carries the answers.
			const wakeDeadline = Date.now() + 20_000;
			while (Date.now() < wakeDeadline && !seen.some((p) => p.includes("Answers from the requester") && p.includes("Chosen: blue (Blue)"))) {
				await new Promise((r) => setTimeout(r, 100));
			}
			assert.ok(seen.some((p) => p.includes("Answers from the requester") && p.includes("Chosen: blue (Blue)")), "the answers reached the spec writer prompt");
			// Restart: the questions and answers survive in the durable ticket doc.
			await factory.stop("T-67", "test");
			await factory.close();
			factory = await Factory.open(w.deps);
			const afterRestart = (await factory.ticket("T-67"))!;
			assert.equal(afterRestart.answers?.[0]?.key, "blue");
			assert.equal(afterRestart.questions?.[0]?.id, "q1");
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("allows other text when allowOther is true", async () => {
		const questions = JSON.stringify([{ id: "q1", question: "Which colour?", options: [{ key: "red", label: "Red" }, { key: "blue", label: "Blue" }], allowOther: true }]);
		const w = await world({ specNeedsInput: questions });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-68", { gate: false });
			await settle(factory, "T-68");
			await factory.answer("T-68", [{ id: "q1", text: "teal please" }], "carol");
			const t = (await factory.ticket("T-68"))!;
			assert.equal(t.answers?.[0]?.text, "teal please");
			assert.equal(t.answers?.[0]?.by, "carol");
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("pair mode", () => {
	it("pauses, opens only the ticket workspace, hands back the diff and note, resumes and times out", async () => {
		const w = await world({ coderSleep: 2 });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-69", { gate: false });
			const deadline = Date.now() + 10_000;
			let ticket: Ticket | undefined;
			while (Date.now() < deadline) {
				ticket = await factory.ticket("T-69");
				if (ticket?.worktree && ticket.steps.some((s) => s.name === "code-1-1" && s.status === "running")) break;
				await new Promise((r) => setTimeout(r, 50));
			}
			assert.ok(ticket?.worktree, "ticket reached its worktree");
			const ws = await factory.pairStart("T-69", "alice");
			assert.equal(ws.worktree, ticket.worktree);
			assert.equal(ws.run, ticket.run);
			assert.match(ws.note, /worktree and run folder only/);
			await assert.rejects(() => factory.pairStart("T-69", "bob"), /already has a pair visitor/);
			const pausedTicket = (await factory.ticket("T-69"))!;
			assert.equal(pausedTicket.paused?.reason, "pair mode");
			// The person edits the workspace.
			await writeFile(join(ticket.worktree, "human.txt"), "from the pair\n");
			const back = await factory.pairHandback("T-69", { note: "renamed the helper" }, "alice");
			assert.match(back.handoff, /handoff-1\.md$/);
			assert.deepEqual(back.files, ["human.txt"]);
			const handoff = await readFile(back.handoff, "utf8");
			assert.match(handoff, /By: alice/);
			assert.match(handoff, /renamed the helper/);
			assert.match(handoff, /human\.txt/);
			assert.equal(back.resumed, true);
			const after = (await factory.ticket("T-69"))!;
			assert.equal(after.pair, null);
			assert.equal(after.pairHandoffs, 1);
			assert.ok(after.events.some((e) => e.kind === "pair" && e.actor === "alice" && /handed back pair mode/.test(e.text)));
			assert.match(await readFile(join(w.data, "state", "audit.jsonl"), "utf8"), /pair\.handback/);
			// Finish the run, then check timeout and stop close pair mode.
			await settle(factory, "T-69");
			await factory.pairStart("T-69", "alice");
			await (factory as unknown as { edit: (id: string, fn: (t: Ticket) => void) => Promise<void> }).edit("T-69", (t) => { if (t.pair) t.pair.lastSeen = Date.now() - 31 * 60_000; });
			const closed = await factory.checkPairTimeouts();
			assert.deepEqual(closed, ["T-69"]);
			const timedOut = (await factory.ticket("T-69"))!;
			assert.equal(timedOut.pair, null);
			assert.ok(timedOut.events.some((e) => /Pair mode closed after/.test(e.text)));
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("digest", () => {
	const base: DigestTicket = {
		id: "T-1", cid: "T-1", title: "Fix login", url: "https://example.test/t/T-1", pr: "https://example.test/pr/1", state: "in_review",
		humanState: "MERGED", at: 1000, risk: "low", summary: ["- Users can sign in again", "- Internal src/auth/login.ts refactor"], docs: ["- Updated the sign-in guide"],
		judgeScore: 4, reviewPass: true, blocked: null, needsDecision: false, spendUsd: 1.5,
	};

	it("filters by period, renders sections, filters audiences and redacts secrets", async () => {
		const eng = buildDigest({ from: "2026-01-01", to: "2026-01-02", audience: "engineering", tickets: [base], now: 5000 });
		assert.match(eng.markdown, /## Shipped/);
		assert.match(eng.markdown, /Internal src\/auth\/login\.ts refactor/);
		assert.match(eng.markdown, /Engineering: risk low, judge 4\/5, review PASS/);
		assert.match(eng.markdown, /## Docs and enablement/);
		assert.match(eng.markdown, /Total model spend in period: \$1\.50/);
		const product = buildDigest({ from: "2026-01-01", to: "2026-01-02", audience: "product", tickets: [base], now: 5000 });
		assert.doesNotMatch(product.markdown, /src\/auth\/login\.ts|risk low|judge/);
		assert.match(product.markdown, /Users can sign in again/);
		const support = buildDigest({ from: "2026-01-01", to: "2026-01-02", audience: "support", tickets: [base], now: 5000 });
		assert.match(support.markdown, /Updated the sign-in guide/);
		assert.doesNotMatch(support.markdown, /src\/auth\/login\.ts/);
		const decision = buildDigest({ from: "2026-01-01", to: "2026-01-02", audience: "engineering", tickets: [{ ...base, humanState: null, needsDecision: true, blocked: "needs your approval" }], now: 5000 });
		assert.match(decision.markdown, /## Needs a decision/);
		assert.match(decision.markdown, /needs your approval/);
	});

	it("stores a digest per period, is idempotent, writes nothing for an empty period and redacts secrets", async () => {
		const w = await world();
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-70", { gate: false });
			const t = await settle(factory, "T-70");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			await writeFile(join(t.run!, "pr-body.md"), `## Summary\n\n- Users can export reports\n- token ghp_${"a".repeat(36)} is gone\n\n## Changes\n\n- src/export.ts\n`);
			await writeFile(join(t.run!, "docs.md"), "- Added the export guide\n");
			const now = Date.now();
			const day = new Date(now).toISOString().slice(0, 10);
			await (factory as unknown as { edit: (id: string, fn: (t: Ticket) => void) => Promise<void> }).edit("T-70", (ticket) => {
				ticket.human = { at: now, state: "MERGED", comments: [] };
			});
			const first = await factory.runDigest({ from: day, to: day, audience: "product", now });
			assert.equal(first.created, true, JSON.stringify(first));
			assert.equal(first.duplicate, false);
			assert.ok(first.path !== null);
			const md = await readFile(first.path!, "utf8");
			assert.match(md, /## Shipped/);
			assert.match(md, /Users can export reports/);
			assert.match(md, /Added the export guide/);
			assert.doesNotMatch(md, /ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
			assert.match(md, /\[redacted\]/);
			const meta = JSON.parse(await readFile(first.path!.replace(/\.md$/, ".json"), "utf8")) as { messageId: string };
			assert.equal(meta.messageId, first.messageId);
			const again = await factory.runDigest({ from: day, to: day, audience: "product", now });
			assert.equal(again.created, false);
			assert.equal(again.duplicate, true);
			assert.equal(again.messageId, first.messageId);
			const empty = await factory.runDigest({ from: "2020-01-01", to: "2020-01-02", audience: "engineering", now });
			assert.equal(empty.empty, true);
			assert.equal(empty.path, null);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
