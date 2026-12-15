// Agent execution: router tiers and complexity, sub-agent task graph validation and sequential
// execution, parallel review lenses and merging, per-ticket spend/estimate and budgets.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { budgetState, estimateTicket, ticketUsage } from "../src/budget.ts";
import { TicketDoc, type Ticket } from "../src/docs.ts";
import { Factory } from "../src/host.ts";
import { mergeLensReviews } from "../src/reviews.ts";
import { classifyComplexity, escalateRoute, loadTiers, nearLimit, parseTiers, routeFor, taskTypeFor } from "../src/router.ts";
import { parseTaskGraph, shouldDecompose, validateTaskGraph } from "../src/subagents.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

async function world(behaviour: Behaviour = {}, extra: Record<string, string> = {}) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, { VERIFY_CMD: "test -f README.md", ...extra });
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const factory = await Factory.open({ config, models, lanes: structuredClone(lanes), tracker, gitHost, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
	return { ...scratch, config, tracker, gitHost, factory };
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

describe("router", () => {
	it("parses tiers strictly, classifies complexity and routes task types with escalation", () => {
		const tiers = parseTiers({
			tiers: { low: ["faux/faux-1"], medium: ["faux/other-1"], high: ["faux/faux-1"] },
			tasks: { coding: "low", debugging: "medium", spec: "high", review: "medium" },
			nearLimit: { anthropic: 90 },
		}, "test.json");
		assert.equal(taskTypeFor("spec"), "spec");
		assert.equal(taskTypeFor("code"), "coding");
		assert.equal(taskTypeFor("fix"), "debugging");
		assert.equal(taskTypeFor("review"), "review");
		assert.equal(classifyComplexity({ jevComplexity: 0 }), 0);
		assert.equal(classifyComplexity({ jevComplexity: 2, consequence: 0.9, files: 20, repos: 2, acs: 9 }), 4);
		const spec = routeFor(tiers, { role: "spec", jevComplexity: 1, files: 1, repos: 1, acs: 2 });
		assert.equal(spec.tier, "high");
		assert.equal(spec.start, 2);
		const simple = routeFor(tiers, { role: "code", jevComplexity: 1, files: 3, repos: 1, acs: 2, round: 1 });
		assert.equal(simple.tier, "low");
		assert.equal(simple.start, 0);
		const retry = routeFor(tiers, { role: "code", jevComplexity: 1, files: 3, repos: 1, acs: 2, round: 2 });
		assert.equal(retry.tier, "medium");
		const fix = routeFor(tiers, { role: "fix", jevComplexity: 1, files: 3, repos: 1, acs: 2, round: 1 });
		assert.equal(fix.tier, "medium");
		const complex = routeFor(tiers, { role: "code", jevComplexity: 3, consequence: 0.8, files: 20, repos: 2, acs: 10, round: 1 });
		assert.equal(complex.tier, "high");
		const esc1 = escalateRoute(simple, "failed verify");
		assert.equal(esc1.tier, "medium");
		const esc2 = escalateRoute(esc1, "failed verify");
		assert.equal(esc2.tier, "high");
		const esc3 = escalateRoute(esc2, "failed verify");
		assert.equal(esc3.tier, "low");
		assert.equal(nearLimit("anthropic", tiers, { PROVIDER_USAGE: JSON.stringify({ anthropic: 94 }) }), true);
		assert.equal(nearLimit("anthropic", tiers, { PROVIDER_USAGE: JSON.stringify({ anthropic: 50 }) }), false);
		assert.equal(nearLimit("openai", tiers, { PROVIDER_USAGE: JSON.stringify({ openai: 99 }) }), false, "a provider without a threshold is not skipped");
		assert.throws(() => parseTiers({ tiers: { low: ["bad"] } }, "t"), /tiers\.low must be a list/);
		assert.throws(() => parseTiers({ tasks: { coding: "huge" } }, "t"), /tasks\.coding must be low, medium or high/);
		assert.throws(() => parseTiers({ complexity: { "9": "high" } }, "t"), /complexity key 9/);
		assert.throws(() => parseTiers({ nearLimit: { anthropic: 200 } }, "t"), /nearLimit\.anthropic/);
		assert.equal(loadTiers(undefined, "/no/such/repo").source, "built-in");
	});

	it("replays Jev fixture answers into routing without a network call", async () => {
		const dir = await mkdtemp(join(tmpdir(), "sf-router-"));
		try {
			const file = join(dir, "jev.json");
			await writeFile(file, JSON.stringify({ answers: { family: { choice: "implement" }, complexity: { score: 3, confidence: 0.9 }, consequence: { noul: 0.2 } } }));
			const { askJev } = await import("../src/jev.ts");
			const answers = await askJev("ticket", { JEV_FIXTURE: file });
			assert.ok(answers !== null);
			const tiers = loadTiers(undefined, "/no/such/repo");
			const route = routeFor(tiers, { role: "code", jevComplexity: answers.complexity?.score ?? null, consequence: answers.consequence?.noul ?? null, files: 2, repos: 1, acs: 2 });
			assert.equal(route.tier, "high");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("sub-agent task graph", () => {
	it("validates AC coverage, disjoint write paths, acyclic dependencies and a test or done check", () => {
		const valid = parseTaskGraph(JSON.stringify({ tasks: [
			{ id: "t1", title: "first", acIds: ["AC-1"], files: ["src/a.ts"], testFiles: ["a.test.ts"] },
			{ id: "t2", title: "second", acIds: ["AC-2"], files: ["src/b.ts"], dependencies: ["t1"], doneCheck: "test -f src/b.ts" },
		] }));
		assert.equal(valid !== null && valid.ok, true);
		const faults = (raw: unknown, acs?: string[]) => {
			const parsed = parseTaskGraph(JSON.stringify(raw));
			if (parsed === null) return ["null"];
			if (!parsed.ok) return parsed.faults;
			return validateTaskGraph(parsed.graph, acs);
		};
		assert.ok(faults({ tasks: [{ id: "t1", title: "a", acIds: ["AC-1"], files: ["a"], doneCheck: "true" }] }, ["AC-1", "AC-2"]).some((f) => /AC-2 is not covered/.test(f)));
		assert.ok(faults({ tasks: [
			{ id: "t1", title: "a", acIds: ["AC-1"], files: ["src/"], doneCheck: "true" },
			{ id: "t2", title: "b", acIds: ["AC-1"], files: ["src/a.ts"], doneCheck: "true" },
		] }).some((f) => /both own src/.test(f)));
		assert.ok(faults({ tasks: [
			{ id: "t1", title: "a", acIds: ["AC-1"], files: ["a"], dependencies: ["t2"], doneCheck: "true" },
			{ id: "t2", title: "b", acIds: ["AC-1"], files: ["b"], dependencies: ["t1"], doneCheck: "true" },
		] }).some((f) => /cycle/.test(f)));
		assert.ok(faults({ tasks: [{ id: "t1", title: "a", acIds: ["AC-1"], files: ["a"] }] }).some((f) => /needs a testFiles entry or a doneCheck/.test(f)));
		const graph = valid !== null && valid.ok ? valid.graph : { tasks: [] };
		assert.equal(shouldDecompose("off", graph, 4, 0.9), false);
		assert.equal(shouldDecompose("always", graph, 0, 0), true);
		assert.equal(shouldDecompose("auto", graph, 2, 0.2), false);
		assert.equal(shouldDecompose("auto", graph, 3, 0.2), true);
	});

	it("runs sub-tasks sequentially with fresh conversations, ownership checks and done checks", async () => {
		const w = await world({
			taskGraph: { tasks: [
				{ id: "t1", title: "first part", acIds: ["AC-1"], files: ["a.txt"], testFiles: ["ac1.test"], doneCheck: "test -f a.txt" },
				{ id: "t2", title: "second part", acIds: ["AC-1"], files: ["b.txt"], dependencies: ["t1"], doneCheck: "test -f b.txt" },
			] },
			subtaskFiles: { t1: { "a.txt": "A\n" }, t2: { "b.txt": "B\n" } },
		}, { SUBAGENTS: "always", VERIFY_CMD: "test -f a.txt && test -f b.txt" });
		try {
			await w.factory.start("T-SUB", { gate: false });
			const t = await settle(w.factory, "T-SUB");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			const names = t.steps.map((s) => s.name);
			assert.ok(names.includes("code-100-1") && names.includes("code-101-1"), names.join(" "));
			assert.ok(!names.includes("code-1-1"), "the single coder did not run");
			assert.ok(t.events.some((e) => e.kind === "subtask" && /Task graph: 2 task\(s\)/.test(e.text)));
			assert.ok(t.events.some((e) => e.kind === "subtask" && /Sub-task t1 done \(1\/2\)/.test(e.text)));
			assert.ok(t.events.some((e) => e.kind === "subtask" && /Sub-task t2 done \(2\/2\)/.test(e.text)));
			assert.match(await readFile(join(t.run!, "subtask-t1.log"), "utf8"), /^$/);
			const tree = w.git(w.repo, "ls-tree", "-r", "--name-only", `origin/${t.branch}`).toString();
			assert.match(tree, /a\.txt/);
			assert.match(tree, /b\.txt/);
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("blocks a sub-task that edits a file outside its owned paths or fails its done check", async () => {
		const w = await world({
			taskGraph: { tasks: [{ id: "t1", title: "first", acIds: ["AC-1"], files: ["a.txt"], doneCheck: "test -f a.txt" }] },
			subtaskFiles: { t1: { "a.txt": "A\n", "other.txt": "X\n" } },
		}, { SUBAGENTS: "always", VERIFY_CMD: "true", MAX_REPAIRS: "0" });
		try {
			await w.factory.start("T-OWN", { gate: false });
			const t = await settle(w.factory, "T-OWN");
			assert.equal(t.state, "blocked");
			assert.match(t.blocked ?? "", /sub-task t1 changed files outside its ownership: other\.txt/);
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("parallel review lenses", () => {
	it("merges lens findings, deduplicates by file and root cause and keeps the highest severity", () => {
		const merged = mergeLensReviews(1, [
			{ lens: "security", text: "🔴 P1 shared.ts:2: unsanitized input\nP2 slow.ts:4: quadratic loop\nVERDICT: FIX\n" },
			{ lens: "performance", text: "P3 shared.ts:2: unsanitized input\nP2 slow.ts:4: quadratic loop\nP2 other.ts:8: a third bug\nVERDICT: FIX\n" },
		]);
		assert.match(merged, /- security: FIX/);
		assert.match(merged, /- performance: FIX/);
		assert.equal((merged.match(/unsanitized input/g) ?? []).length, 1, "same file and root cause appears once");
		assert.equal((merged.match(/quadratic loop/g) ?? []).length, 1);
		assert.match(merged, /- P1 `shared\.ts`: .*unsanitized input \(security, performance\)/);
		assert.match(merged, /- P2 `slow\.ts`/);
		assert.match(merged, /- P2 `other\.ts`/);
		assert.match(merged, /VERDICT: FIX\s*$/);
		const clean = mergeLensReviews(2, [
			{ lens: "security", text: "P3 nit\nVERDICT: PASS\n" },
			{ lens: "performance", text: "No P1, P2 or P3 findings.\nVERDICT: PASS\n" },
		]);
		assert.match(clean, /VERDICT: PASS\s*$/);
	});

	it("runs two reviewer lenses in parallel, merges into review-1.md and runs the fix loop", async () => {
		const w = await world({
			reviewLens: (lens, round) => round === 1
				? lens === "security" ? "🔴 P1 shared.ts:2: unsanitized input\nVERDICT: FIX\n" : "🟡 P2 perf.ts:5: slow loop\nP3 shared.ts:2: unsanitized input\nVERDICT: FIX\n"
				: "P3 ok\nVERDICT: PASS\n",
		}, { REVIEW_LENSES: "security,performance", VERIFY_CMD: "test -f README.md" });
		try {
			await w.factory.start("T-LENS", { gate: false });
			const t = await settle(w.factory, "T-LENS");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			const names = t.steps.map((s) => s.name);
			for (const n of ["review-1-security-1", "review-1-performance-1", "review-2-security-1", "review-2-performance-1"]) assert.ok(names.includes(n), names.join(" "));
			const first = await readFile(join(t.run!, "review-1.md"), "utf8");
			assert.match(first, /Lens verdicts/);
			assert.match(first, /security: FIX/);
			assert.match(first, /performance: FIX/);
			assert.equal((first.match(/unsanitized input/g) ?? []).length, 1, "duplicate lens finding merged once");
			assert.match(first, /- P1 `shared\.ts`: .*unsanitized input/);
			assert.match(first, /- P2 `perf\.ts`/);
			assert.match(first, /VERDICT: FIX\s*$/);
			const second = await readFile(join(t.run!, "review-2.md"), "utf8");
			assert.match(second, /VERDICT: PASS\s*$/);
			assert.equal(t.reviews.map((r) => r.verdict).join(","), "FIX,PASS");
			assert.ok(t.steps.some((s) => s.name === "fix-1-1"), "the fixer ran after a FIX verdict");
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("per-ticket budget", { timeout: 120_000 }, () => {
	it("rolls up spend/tokens/model time/check time and estimates from the plan", () => {
		const ticket = {
			verify: [{ round: 1, ok: true, log: "v.log", ms: 1200 }],
			steps: [
				{ name: "spec-1-1", role: "spec", round: 1, attempt: 1, model: "faux/faux-1", conversationId: 1, taskId: 1, status: "done", started: 1000, ended: 4000, error: null, pausedMs: 500, usage: { tokens: 1000, cost: 0.2, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
			],
		} as unknown as Ticket;
		const usage = ticketUsage(ticket);
		assert.deepEqual([usage.tokens, usage.cost, usage.modelMs, usage.checkMs], [1000, 0.2, 2500, 1200]);
		const estimate = estimateTicket({ ticket, spec: "AC-1: a\nAC-2: b", plan: "Files: src/a.ts, src/b.ts\nRepos: repo (x)\n", lanes });
		assert.ok(estimate.tokensMin > 0 && estimate.tokensMax >= estimate.tokensMin);
		assert.ok(estimate.costMax >= estimate.costMin);
		assert.ok(estimate.checkSeconds > 0);
		assert.match(estimate.reason, /2 planned file\(s\), 2 AC\(s\)/);
		const state = budgetState({ ...ticket, budgetUsd: 1 }, 0);
		assert.deepEqual([state.limit, state.spent, state.exceeded], [1, 0.2, false]);
		assert.equal(budgetState({ ...ticket, budgetUsd: 0.1 }, 0).exceeded, true);
	});

	it("waits at the gate when the estimate exceeds the budget, and raising or pausing resumes the ticket", async () => {
		const w = await world({}, { TICKET_BUDGET_USD: "0.001", VERIFY_CMD: "test -f README.md" });
		try {
			await w.factory.start("T-BUD", { gate: false });
			await waitFor(async () => (await w.factory.ticket("T-BUD"))?.state === "waiting_approval", "budget gate wait");
			let t = (await w.factory.ticket("T-BUD"))!;
			assert.ok(t.estimate !== null && t.estimate !== undefined);
			assert.ok(t.events.some((e) => e.kind === "budget" && e.level === "warn" && /Estimated cost exceeds the ticket budget/.test(e.text)));
			await w.factory.setBudget("T-BUD", 1000);
			t = (await w.factory.ticket("T-BUD"))!;
			assert.equal(t.budgetUsd, 1000);
			assert.ok(t.events.some((e) => e.kind === "budget" && /Ticket budget set to \$1000/.test(e.text)));
			await w.factory.approve("T-BUD");
			t = await settle(w.factory, "T-BUD");
			assert.equal(t.state, "in_review", t.blocked ?? "");
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("pauses a running ticket at its budget while raising the budget continues it", async () => {
		const w = await world({}, { VERIFY_CMD: "test -f README.md" });
		try {
			await w.factory.start("T-PAUSE", { gate: true });
			await waitFor(async () => (await w.factory.ticket("T-PAUSE"))?.state === "waiting_approval", "the gate");
			// Simulate spend from the first step and a tight budget before the build continues.
			await w.factory.root.commit(async (tx) => {
				const ticket = (await tx.doc(TicketDoc, "T-PAUSE", "T-PAUSE")) as Ticket;
				ticket.budgetUsd = 1;
				if (ticket.steps[0] !== undefined) ticket.steps[0].usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, tokens: 1000, cost: 2 };
			}, BACKGROUND_CONTEXT);
			await w.factory.approve("T-PAUSE");
			await waitFor(async () => (await w.factory.ticket("T-PAUSE"))?.paused?.reason === "ticket budget", "ticket budget pause");
			let t = (await w.factory.ticket("T-PAUSE"))!;
			assert.equal(t.paused?.reason, "ticket budget");
			assert.ok(t.events.some((e) => e.kind === "budget" && e.level === "warn" && /Paused: ticket budget reached/.test(e.text)));
			await w.factory.setBudget("T-PAUSE", 5);
			t = (await w.factory.ticket("T-PAUSE"))!;
			assert.equal(t.paused, null);
			assert.ok(t.events.some((e) => e.kind === "budget" && /Continued: ticket budget raised/.test(e.text)));
			t = await settle(w.factory, "T-PAUSE");
			assert.equal(t.state, "in_review", t.blocked ?? "");
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
