// PR handoff (risk report and deterministic high-risk paths), screenshots on the PR body,
// risk-gated auto-merge and the post-PR follow-up loop.
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import type { Ticket } from "../src/docs.ts";
import { Factory, type HostDeps } from "../src/host.ts";
import { askingForChanges, deterministicRisk, parsePrSummary, resolveRisk, screenshotSection, withScreenshotSection } from "../src/pr.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

const context = BACKGROUND_CONTEXT;

async function world(behaviour: Behaviour = {}, extra: Record<string, string> = {}) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, { RUNTIME_CHECK: "1", ...extra });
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

describe("pr handoff and risk", () => {
	it("parses the structured pr-summary.json and fails safe to high", () => {
		const ok = parsePrSummary(JSON.stringify({ risk: "low", reasons: ["small"], undo: ["nothing"], changedRepos: ["repo"], apiChanges: [], thirdParty: [] }));
		assert.ok(ok && ok.ok);
		assert.equal(ok.summary.level, "low");
		assert.equal(parsePrSummary(""), null);
		const bad = parsePrSummary(JSON.stringify({ risk: "medium", reasons: "not a list" }));
		assert.ok(bad && !bad.ok);
		assert.throws(() => JSON.parse("{"));
		const missing = resolveRisk({ files: ["src/app.ts"], summaryText: "" });
		assert.equal(missing.level, "high");
		assert.equal(missing.failSafe, true);
		const invalid = resolveRisk({ files: ["src/app.ts"], summaryText: "not json" });
		assert.equal(invalid.level, "high");
		assert.equal(invalid.failSafe, true);
	});

	it("forces high risk for auth, migrations, API contracts, money, deletion and infra paths", () => {
		for (const file of ["src/auth/login.ts", "migrations/001.sql", "api/openapi.yaml", "src/billing/invoice.ts", "infra/terraform/main.tf", "src/delete-account.ts"]) {
			const risk = deterministicRisk([file]);
			assert.equal(risk.level, "high", `${file} should floor high`);
			assert.ok(risk.reasons.length > 0);
		}
		assert.equal(deterministicRisk(["package.json"]).level, "medium");
		const raised = resolveRisk({ files: ["src/auth/login.ts"], summaryText: JSON.stringify({ risk: "low" }) });
		assert.equal(raised.level, "high");
		assert.ok(raised.reasons.some((r) => /raised low risk to high/.test(r)));
		const clean = resolveRisk({ files: ["src/app.ts"], summaryText: JSON.stringify({ risk: "low", reasons: ["text only"] }) });
		assert.equal(clean.level, "low");
		assert.equal(clean.modelLevel, "low");
	});

	it("formats the screenshot section without claiming a missing screenshot passed", () => {
		const withUrl = screenshotSection([{ name: "home.png", url: "https://assets.test/1/home.png" }], null);
		assert.match(withUrl, /## Screenshots/);
		assert.match(withUrl, /home\.png: https:\/\/assets\.test\/1\/home\.png/);
		const missing = screenshotSection([], "Screenshots: not run (the browser check did not run).");
		assert.match(missing, /not run/);
		const body = withScreenshotSection("body\n\n## Screenshots\n\nold\n", missing);
		assert.equal(body.match(/## Screenshots/g)?.length, 1);
		assert.match(body, /not run/);
		assert.equal(askingForChanges(["Please rename this helper"]), true);
		assert.equal(askingForChanges(["looks good"]), false);
	});
});

describe("pr pipeline", { timeout: 180_000 }, () => {
	it("records the risk report, uploads screenshots and appends the PR body sections", async () => {
		const low = JSON.stringify({ risk: "low", reasons: ["plain code"], undo: ["small"], changedRepos: ["repo"], apiChanges: [], thirdParty: [] });
		const w = await world({ coderFile: ["app.tsx", "export const x = 1;\n"], screenshots: true, summaryJson: low }, { VERIFY_CMD: "test -f README.md" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-101", { gate: false });
			const t = await settle(factory, "T-101");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.risk?.level, "low");
			assert.equal(t.runtime?.verdict, "PASS");
			assert.deepEqual(t.screenshots, ["home.png"]);
			assert.equal(t.screenshotUrls?.length, 1);
			assert.equal(w.gitHost.uploaded.length, 1);
			const body = w.gitHost.editedBodies.get(t.pr!) ?? "";
			assert.match(body, /## Risk/);
			assert.match(body, /## Screenshots/);
			assert.match(body, /home\.png: https:\/\/assets\.test\/1\/home\.png/);
			assert.ok(w.gitHost.log.some((l) => l.includes("create")));
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("fails safe high when pr-summary.json is missing and says screenshots are missing", async () => {
		const w = await world({ coderFile: ["app.tsx", "export const x = 1;\n"] }, { VERIFY_CMD: "test -f README.md" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-102", { gate: false });
			const t = await settle(factory, "T-102");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.risk?.level, "high");
			assert.equal(t.risk?.failSafe, true);
			const body = w.gitHost.editedBodies.get(t.pr!) ?? "";
			assert.match(body, /## Risk/);
			assert.match(body, /Screenshots: missing/);
			assert.match(body, /not a pass/);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("auto-merges only a low-risk PR with every gate green", async () => {
		const low = JSON.stringify({ risk: "low", reasons: ["plain"], undo: ["small"] });
		const w = await world({ summaryJson: low }, { VERIFY_CMD: "test -f README.md", AUTO_MERGE: "1" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-103", { gate: false });
			const t = await settle(factory, "T-103");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.deepEqual(w.gitHost.mergeLog, [`${t.pr} merge`]);
			assert.equal(t.mergedBy?.by, "factory");
			assert.equal(t.human?.state, "MERGED");
			assert.equal(t.human?.mergeCommit, "merge-sha");
			// The public PR comment records why it merged.
			assert.ok(w.gitHost.prComments.some((c) => c.body.includes("Merged automatically by the factory")), JSON.stringify(w.gitHost.prComments));
			assert.equal(factory.autoMergeStatus().enabled, true);
			assert.equal(factory.setAutoMerge(false).enabled, false);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("refuses auto-merge for high-risk diffs and pending CI checks", async () => {
		const low = JSON.stringify({ risk: "low", reasons: ["plain"], undo: ["small"] });
		const w = await world({ coderFile: ["src/auth/login.ts", "export const token = 1;\n"], summaryJson: low }, { VERIFY_CMD: "test -f README.md", AUTO_MERGE: "1" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-104", { gate: false });
			const t = await settle(factory, "T-104");
			assert.equal(t.risk?.level, "high");
			assert.equal(w.gitHost.mergeLog.length, 0);
			assert.equal(t.mergedBy, null);
			assert.ok(t.events.some((e) => e.kind === "pr" && /Auto-merge refused/.test(e.text) && /risk is high/.test(e.text)), t.events.map((e) => e.text).join("\n"));
			assert.ok(w.gitHost.prComments.some((c) => c.body.includes("Auto-merge refused")), JSON.stringify(w.gitHost.prComments));
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
		const clean = JSON.stringify({ risk: "low", reasons: ["plain"], undo: ["small"] });
		const w2 = await world({ summaryJson: clean }, { VERIFY_CMD: "test -f README.md", AUTO_MERGE: "1" });
		const factory2 = await Factory.open(w2.deps);
		try {
			w2.gitHost.checkStates = [{ name: "ci", bucket: "pending" }];
			await factory2.start("T-105", { gate: false });
			const t = await settle(factory2, "T-105");
			assert.equal(w2.gitHost.mergeLog.length, 0);
			assert.ok(t.events.some((e) => /CI checks not green: ci \(pending\)/.test(e.text)), t.events.map((e) => e.text).join("\n"));
		} finally {
			await factory2.close();
			await rm(w2.root, { recursive: true, force: true });
		}
	});

	it("handles a new human PR comment once (fix, verify, push, reply) and is restart safe", async () => {
		const w = await world({}, { VERIFY_CMD: "test -f README.md" });
		const factory = await Factory.open(w.deps);
		try {
			await factory.start("T-106", { gate: false });
			const t = await settle(factory, "T-106");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			const sweep = async () => {
				(factory as unknown as { feedbackAt: number }).feedbackAt = 0;
				await (factory as unknown as { edit: (id: string, fn: (t: Ticket) => void) => Promise<void> }).edit("T-106", (t) => {
					if (t.human) t.human.at = 0;
				});
				await factory.checkHumanFeedback();
			};
			w.gitHost.prFeedback.set(t.pr!, { state: "OPEN", comments: ["Please fix the naming in the helper."], head: "abc" });
			await sweep();
			const after = (await factory.ticket("T-106"))!;
			assert.equal(after.followUp?.rounds, 1);
			assert.deepEqual(after.followUp?.handled, ["Please fix the naming in the helper."]);
			assert.equal(after.steps.filter((s) => s.name.startsWith("followup-")).length, 1);
			assert.ok(after.steps.some((s) => s.name === "followup-1-1" && s.status === "done"));
			assert.ok(w.gitHost.prComments.some((c) => c.body.includes("Follow-up addressed the PR comment(s)")), `${w.gitHost.log.join("\n")}\n${after.events.map((e) => e.text).join("\n")}\n${JSON.stringify(w.gitHost.prComments)}`);
			const fix = after.steps.find((s) => s.name === "followup-1-1")!;
			assert.ok((fix.headAfter ?? "") !== "" && (fix.headAfter ?? "") === after.followUp?.head, "the follow-up commit is recorded");
			assert.equal(w.git(after.worktree!, "log", "-1", "--pretty=%s").toString().trim(), "fix");
			assert.match(w.gitHost.prComments.find((c) => c.body.includes("Follow-up addressed"))?.body ?? "", /file\.txt/);
			// A base conflict goes to the coordinator, who fixes, verifies and pushes, then is recorded once.
			await writeFile(join(w.repo, "file.txt"), "base change\n");
			w.git(w.repo, "add", "file.txt");
			w.git(w.repo, "commit", "-q", "-m", "base change");
			w.git(w.repo, "push", "-q", "origin", "main");
			w.gitHost.prFeedback.set(t.pr!, { state: "OPEN", comments: [], head: "abc", mergeable: "CONFLICTING" });
			await sweep();
			const conflicted = (await factory.ticket("T-106"))!;
			assert.ok(conflicted.steps.some((s) => s.name === "followup-2-1" && s.role === "coordinate"), conflicted.events.map((e) => `${e.kind}:${e.text}`).join("\n"));
			assert.ok(conflicted.followUp?.handled.includes("conflict:abc"));
			// Restart: a second sweep with the same comment does not repeat the work.
			await sweep();
			const again = (await factory.ticket("T-106"))!;
			assert.equal(again.followUp?.rounds, 2);
			assert.equal(again.steps.filter((s) => s.name.startsWith("followup-")).length, 2);
		} finally {
			await factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
