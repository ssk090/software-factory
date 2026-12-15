// Lifecycle definition, triage phase, outcome/condition rules and scheduled triggers.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import type { Ticket } from "../src/docs.ts";
import { Factory, type HostDeps } from "../src/host.ts";
import { DEFAULT_LIFECYCLE, evaluateRules, loadLifecycle, matchesCondition, outcomeNext, parseLifecycle, phaseLabel, shouldAutoStart } from "../src/lifecycle.ts";
import { loadTriggers, parseCron, triggerDue, type Trigger } from "../src/triggers.ts";
import { here, FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

async function world(behaviour: Behaviour = {}, extra: Record<string, string> | ((root: string) => Promise<Record<string, string>>) = {}) {
	const scratch = await scratchRepo();
	const extraValues = typeof extra === "function" ? await extra(scratch.root) : extra;
	const config = testConfig(scratch.repo, scratch.data, extraValues);
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const deps: HostDeps = { config, models, lanes: structuredClone(lanes), tracker, gitHost, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 };
	return { ...scratch, config, tracker, gitHost, deps, models };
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

describe("lifecycle definition", () => {
	it("ships the current pipeline as the default, with labels for every phase", () => {
		const built = loadLifecycle();
		assert.equal(built.source, "built-in");
		assert.equal(built.phases.length, 26);
		assert.equal(phaseLabel(built, "gate"), "Wait for your approval");
		assert.equal(phaseLabel(built, "triage"), "Triage");
		assert.equal(built.rules.length, 0);
		assert.equal(built.outcomes.triage?.find((o) => o.outcome === "READY")?.next, "spec");
		assert.equal(shouldAutoStart(built, "spec", {}), true);
		assert.equal(shouldAutoStart(built, "gate", {}), false);
	});

	it("refuses invalid definitions and trigger configs with the field name", () => {
		const bad = (raw: unknown, pattern: RegExp) => assert.throws(() => parseLifecycle(raw, "test.json"), pattern);
		bad({ phases: [{ key: "nope", kind: "working" }] }, /must be one of the pipeline phases/);
		bad({ phases: [{ key: "spec", kind: "working" }, { key: "spec", kind: "working" }] }, /listed twice/);
		bad({ phases: [{ key: "spec", kind: "sleeping" }] }, /kind must be resting, working or terminal/);
		bad({ phases: [{ key: "spec", label: "" }] }, /label must not be empty/);
		bad({ outcomes: { spec: [{ outcome: "ok", next: "nowhere" }] } }, /next must be a phase, blocked or done/);
		bad({ rules: [{ on: "issue.arrives", action: { type: "explode" } }] }, /action.type must be start, move, notify or accept/);
		bad({ rules: [{ on: "nope", action: { type: "notify" } }] }, /on must be one of/);
		bad({ rules: [{ on: "pr.merged", action: { type: "move", phase: "nope" } }] }, /action.phase must be a known phase/);
		const dir = join("/tmp", `sf-lc-${process.pid}`);
		return (async () => {
			await mkdir(dir, { recursive: true });
			const file = join(dir, "triggers.json");
			try {
				const badTrigger = async (raw: unknown, pattern: RegExp) => {
					await writeFile(file, JSON.stringify({ triggers: raw }));
					assert.throws(() => loadTriggers({ TRIGGERS_FILE: file }), pattern);
				};
				await badTrigger([{ name: "x", prompt: "p" }], /set intervalSeconds or cron/);
				await badTrigger([{ name: "x", prompt: "", cron: "* * * * *" }], /prompt is required/);
				await badTrigger([{ name: "x", prompt: "p", cron: "bad" }], /five fields/);
				await badTrigger([{ name: "x", prompt: "p", intervalSeconds: 5, maxPerDay: 0 }], /maxPerDay must be at least 1/);
				await badTrigger([{ name: "BAD NAME", prompt: "p", intervalSeconds: 5 }], /name must be lowercase/);
				await badTrigger([{ name: "x", prompt: "p", intervalSeconds: 5 }, { name: "x", prompt: "q", intervalSeconds: 5 }], /duplicate trigger name/);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		})();
	});

	it("matches conditions, outcomes with guards, event rules and cron/interval schedules", () => {
		const condition = { source: "github", label: ["ready", "urgent"], family: "implement", minConsequence: 0.5, type: "feature" };
		assert.equal(matchesCondition(condition, { source: "github", labels: ["ready"], family: "implement", consequence: 0.8, type: "feature" }), true);
		assert.equal(matchesCondition(condition, { source: "github", labels: ["other"], family: "implement", consequence: 0.8, type: "feature" }), false);
		assert.equal(matchesCondition(condition, { source: "clickup", labels: ["ready"], family: "implement", consequence: 0.8, type: "feature" }), false);
		assert.equal(matchesCondition(condition, { source: "github", labels: ["ready"], family: "implement", consequence: 0.2, type: "feature" }), false);
		const lc = parseLifecycle({
			phases: [{ key: "spec", auto: false, conditions: { label: "ready" } }],
			outcomes: { review: [{ outcome: "FIX", next: "fix", guard: { maxRounds: 2 } }] },
			rules: [{ name: "ready issue", on: "issue.arrives", when: { label: "ready" }, action: { type: "notify", message: "Ready work arrived" } }],
		}, "test.json");
		assert.equal(shouldAutoStart(lc, "spec", { labels: ["ready"] }), false, "auto:false waits for a person");
		assert.equal(outcomeNext(lc, "review", "FIX", { round: 2 }), "fix");
		assert.equal(outcomeNext(lc, "review", "FIX", { round: 3 }), null, "guard maxRounds blocks the transition");
		const decisions = evaluateRules(lc, "issue.arrives", { source: "clickup", labels: ["ready"] });
		assert.equal(decisions.length, 1);
		assert.match(decisions[0]!.text, /Rule "ready issue" matched issue\.arrives: notify: Ready work arrived/);
		assert.equal(evaluateRules(lc, "issue.arrives", { labels: ["other"] }).length, 0);
		assert.equal(DEFAULT_LIFECYCLE.outcomes.gate?.some((o) => o.next === "setup"), true);
		assert.equal(parseCron("*/5 * * * *")(new Date(2026, 0, 2, 3, 10)), true);
		assert.equal(parseCron("*/5 * * * *")(new Date(2026, 0, 2, 3, 11)), false);
		assert.equal(parseCron("0 9 * * 1-5")(new Date(2026, 0, 5, 9, 0)), true, "Monday 09:00");
		assert.equal(parseCron("0 9 * * 1-5")(new Date(2026, 0, 4, 9, 0)), false, "Sunday");
		const trigger: Trigger = { name: "sweep", prompt: "p", intervalSeconds: 60, cron: "", repo: "", base: "", skills: [], budgetUsd: 0, kind: "chore", skipGate: true, maxPerDay: 1, enabled: true };
		assert.equal(triggerDue(trigger, undefined, 1_000_000), true);
		assert.equal(triggerDue(trigger, { lastRunAt: 1_000_000, lastSlot: "", day: "x", count: 1, ticketIds: [], lastResult: "", lastError: null }, 1_030_000), false);
		assert.equal(triggerDue(trigger, { lastRunAt: 1_000_000, lastSlot: "", day: "x", count: 1, ticketIds: [], lastResult: "", lastError: null }, 1_061_000), true);
		const cronTrigger: Trigger = { ...trigger, intervalSeconds: 0, cron: "* * * * *" };
		const at = new Date(2026, 0, 2, 3, 4, 20).getTime();
		assert.equal(triggerDue(cronTrigger, undefined, at), true);
		assert.equal(triggerDue(cronTrigger, { lastRunAt: at, lastSlot: "2026-1-2 3:4", day: "2026-01-02", count: 1, ticketIds: [], lastResult: "", lastError: null }, at), false);
	});
});

describe("triage phase", { timeout: 120_000 }, () => {
	it("waits for acceptance after READY, then starts the spec and goes to the PR", async () => {
		const w = await world({ triageStatus: "READY", triageType: "feature" }, { TRIAGE: "1", VERIFY_CMD: "test -f README.md" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-TR", { gate: false });
			await waitFor(async () => (await factory.ticket("T-TR"))?.state === "waiting_triage", "triage ready");
			let t = (await factory.ticket("T-TR"))!;
			assert.equal(t.triage?.status, "READY");
			assert.equal(t.triage?.type, "feature");
			assert.equal(t.slot, null, "a waiting triage gives the cell back");
			assert.match(await readFile(join(t.run!, "triage.md"), "utf8"), /STATUS: READY/);
			assert.ok(t.events.some((e) => e.kind === "triage" && /Triage READY \(feature\): accept it/.test(e.text)));
			await factory.acceptTriage("T-TR", "alice");
			t = await settle(factory, "T-TR");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.triage?.accepted?.by, "alice");
			assert.equal(t.steps.some((s) => s.role === "triage"), true);
			assert.equal(t.steps.some((s) => s.role === "spec"), true);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("auto accepts with TRIAGE_AUTO_ACCEPT or --yes, and blocks NEEDS_INPUT with the questions", async () => {
		const auto = await world({ triageStatus: "READY" }, { TRIAGE: "1", TRIAGE_AUTO_ACCEPT: "1", VERIFY_CMD: "test -f README.md" });
		const autoFactory = await Factory.open(auto.deps);
		try {
			await autoFactory.start("T-AUTO", { gate: false });
			const t = await settle(autoFactory, "T-AUTO");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.triage?.accepted?.by, "auto");
			assert.ok(t.events.some((e) => e.kind === "triage" && /accepted automatically/.test(e.text)));
		} finally {
			await autoFactory.close();
			await rm(auto.root, { recursive: true, force: true });
		}
		const needs = await world({ triageStatus: "NEEDS_INPUT" }, { TRIAGE: "1" });
		const needsFactory = await Factory.open(needs.deps);
		try {
			await needsFactory.start("T-NEED", { gate: false });
			const t = await settle(needsFactory, "T-NEED");
			assert.equal(t.state, "blocked");
			assert.equal(t.triage?.status, "NEEDS_INPUT");
			assert.match(t.blocked ?? "", /triage has open questions/);
			assert.ok(needs.tracker.log.some((l) => l.startsWith("comment T-NEED Triage needs input")), needs.tracker.log.join("\n"));
			assert.equal(t.steps.some((s) => s.role === "spec"), false);
		} finally {
			await needsFactory.close();
			await rm(needs.root, { recursive: true, force: true });
		}
	});

	it("--yes accepts triage and a chore family skips triage, docs and the judge", async () => {
		const w = await world({ triageStatus: "READY" }, { TRIAGE: "1", VERIFY_CMD: "test -f README.md" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-YES", { gate: false, yes: true });
			const t = await settle(factory, "T-YES");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.triage?.accepted?.by, "auto");
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
		const chore = await world({}, async (root) => {
			const fixture = join(root, "jev.json");
			await writeFile(fixture, JSON.stringify({ answers: { family: { choice: "chore" }, complexity: { score: 1, confidence: 0.9 }, consequence: { noul: 0.1 } } }));
			process.env.JEV_FIXTURE = fixture;
			return { TRIAGE: "1", JEV_FIXTURE: fixture, SPEC_GATE: "0", VERIFY_CMD: "test -f README.md" };
		});
		const choreFactory = await Factory.open(chore.deps);
		try {
			await choreFactory.start("T-CHORE", { gate: false });
			const t = await settle(choreFactory, "T-CHORE");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.type, "chore");
			const roles = t.steps.map((s) => s.role);
			assert.equal(roles.includes("triage"), false, "chore skips triage");
			assert.equal(roles.includes("docs"), false, "chore skips docs");
			assert.equal(roles.includes("judge"), false, "chore skips judge");
			assert.ok(t.events.some((e) => e.kind === "triage" && /Triage skipped/.test(e.text)));
			assert.ok(t.events.some((e) => e.kind === "docs" && /Docs writer skipped/.test(e.text)));
			assert.ok(t.events.some((e) => e.kind === "review" && /Judge skipped \(best effort: chore ticket/.test(e.text)));
		} finally {
			delete process.env.JEV_FIXTURE;
			await choreFactory.close();
			await rm(chore.root, { recursive: true, force: true });
		}
	});
});

describe("scheduled triggers and event rules", { timeout: 180_000 }, () => {
	it("runs a trigger as a chore ticket once per day, caps it, and logs the rule/trigger state", async () => {
		const w = await world({}, async (root) => {
			const file = join(root, "triggers.json");
			await writeFile(file, JSON.stringify({ triggers: [{ name: "sweep", intervalSeconds: 3600, prompt: "Review dead code and open one cleanup PR.", kind: "chore", enabled: false, maxPerDay: 1, budgetUsd: 5 }] }));
			return { TRIGGERS_FILE: file, VERIFY_CMD: "test -f README.md" };
		});
		const factory = await Factory.open(w.deps);
		try {
			const started = await factory.runTrigger("sweep", "test");
			assert.match(started.ticketId, /^NEW-/);
			assert.ok(w.tracker.log.some((l) => l.startsWith("create ") && l.includes("[sweep] chore sweep")), w.tracker.log.join("\n"));
			const t = await settle(factory, started.ticketId);
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.trigger?.name, "sweep");
			assert.equal(t.type, "chore");
			assert.equal(t.budgetUsd, 5);
			assert.equal(t.steps.some((s) => s.role === "docs" || s.role === "judge"), false, "a chore trigger skips docs and judge");
			assert.ok(t.events.some((e) => /Trigger sweep started/.test(e.text)));
			await assert.rejects(() => factory.runTrigger("sweep"), /maxPerDay=1/);
			const view = await factory.lifecycleView();
			assert.equal(view.triage.enabled, false);
			assert.equal(view.triggers.length, 1);
			assert.equal(view.triggers[0]!.state?.count, 1);
			assert.match(view.triggers[0]!.state?.lastResult ?? "", /started NEW-/);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("fires an interval trigger from the durable loop and keeps its schedule and state across a restart", async () => {
		const w = await world({}, async (root) => {
			const file = join(root, "triggers.json");
			await writeFile(file, JSON.stringify({ triggers: [{ name: "tick", intervalSeconds: 1, prompt: "Quick audit.", kind: "chore", enabled: true, maxPerDay: 1 }] }));
			return { TRIGGERS_FILE: file, VERIFY_CMD: "test -f README.md" };
		});
		const factory = await Factory.open(w.deps);
		try {
			await waitFor(async () => w.tracker.log.some((l) => l.startsWith("create ") && l.includes("[tick]")), "the interval trigger to fire", 10_000);
			const created = w.tracker.log.filter((l) => l.startsWith("create ") && l.includes("[tick]"));
			assert.equal(created.length, 1);
			const view = await factory.lifecycleView();
			const state = view.triggers[0]!.state!;
			assert.equal(state.count, 1);
			assert.ok(state.lastRunAt > 0);
			await factory.close();
			const reopened = await Factory.open({ ...w.deps, tracker: new FakeTracker() });
			try {
				const before = await reopened.lifecycleView();
				assert.equal(before.triggers[0]!.state!.count, 1, "the durable trigger state survives the restart");
				await new Promise((r) => setTimeout(r, 1300));
				const after = await reopened.lifecycleView();
				assert.equal(after.triggers[0]!.state!.count, 1, "the per-day cap survives the restart");
			} finally {
				await reopened.close();
			}
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("matches and logs lifecycle event rules on ticket events", async () => {
		const w = await world({}, async (root) => {
			const file = join(root, "lifecycle.json");
			await writeFile(file, JSON.stringify({
				rules: [
					{ name: "ready issue", on: "issue.arrives", when: { label: "ready" }, action: { type: "notify", message: "Ready work arrived" } },
					{ name: "merged note", on: "pr.merged", action: { type: "move", phase: "report" } },
				],
			}));
			return { LIFECYCLE_FILE: file, VERIFY_CMD: "test -f README.md" };
		});
		assert.equal(w.config.lifecycle.source.endsWith("lifecycle.json"), true);
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-RULE", { gate: true });
			await waitFor(async () => (await factory.ticket("T-RULE"))?.state === "waiting_approval", "the gate");
			let t = (await factory.ticket("T-RULE"))!;
			const none = await factory.applyEventRules("issue.arrives", t, { labels: ["other"] });
			assert.equal(none.length, 0);
			const matched = await factory.applyEventRules("issue.arrives", t, { labels: ["ready"] });
			assert.equal(matched.length, 1);
			t = (await factory.ticket("T-RULE"))!;
			assert.ok(t.events.some((e) => e.kind === "rule" && e.text === 'Rule "ready issue" matched issue.arrives: notify: Ready work arrived'));
			assert.ok(t.events.some((e) => e.kind === "rule" && e.level === "warn" && e.text === "Ready work arrived"));
			await factory.applyEventRules("pr.merged", t);
			t = (await factory.ticket("T-RULE"))!;
			assert.ok(t.events.some((e) => e.kind === "rule" && e.text.includes("move card to report")));
			await factory.stop("T-RULE");
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
