// Intake sources: prompt tickets with attachments through the pipeline, GitHub issues fetch and
// pagination, write-back comments/labels/close, intake lists and auto pickup.
import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import type { Ticket } from "../src/docs.ts";
import { Factory } from "../src/host.ts";
import { GitHubIssuesCli, SourcesTracker, type GitHubIssue, type GitHubIssuesApi } from "../src/sources.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

const messageText = (message: Message) => (typeof message.content === "string" ? message.content : message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));

class FakeGithub implements GitHubIssuesApi {
	issues = new Map<number, GitHubIssue>();
	comments: { repo: string; number: number; body: string }[] = [];
	labels: { repo: string; number: number; label: string }[] = [];
	closed: { repo: string; number: number }[] = [];
	filters: { repo: string; label?: string; assignee?: string }[] = [];
	async get(_repo: string, number: number): Promise<GitHubIssue> {
		const found = this.issues.get(number);
		if (found === undefined) throw new Error(`no GitHub issue ${number}`);
		return found;
	}
	async listOpen(repo: string, filters: { label?: string; assignee?: string }) {
		this.filters.push({ repo, ...filters });
		return [...this.issues.values()].filter((i) => i.state.toLowerCase() === "open"
			&& (filters.label === undefined || i.labels.includes(filters.label))
			&& (filters.assignee === undefined || i.assignee === filters.assignee));
	}
	async comment(repo: string, number: number, body: string) {
		this.comments.push({ repo, number, body });
	}
	async addLabel(repo: string, number: number, label: string) {
		this.labels.push({ repo, number, label });
	}
	async close(repo: string, number: number) {
		this.closed.push({ repo, number });
	}
}

const sampleIssue = (number: number, extra: Partial<GitHubIssue> = {}): GitHubIssue => ({
	number, title: `Issue ${number}`, body: `Body of issue ${number}`, url: `https://github.com/o/r/issues/${number}`,
	state: "OPEN", labels: ["factory"], assignee: "me", comments: [
		{ author: "alice", body: "First comment" }, { author: "bob", body: "Second comment" },
	], ...extra,
});

async function settle(factory: Factory, id: string): Promise<Ticket> {
	const ticket = (await factory.ticket(id))!;
	await factory.harness.waitForTask(ticket.taskId as TaskId, BACKGROUND_CONTEXT);
	return (await factory.ticket(id))!;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 20_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function world(behaviour: Behaviour, extra: Record<string, string> = {}, github: GitHubIssuesApi | null = null) {
	const scratch = await scratchRepo();
	const config = testConfig(scratch.repo, scratch.data, extra);
	const tracker = new FakeTracker();
	const gitHost = new FakeGitHost();
	const { models } = fauxAgents(behaviour);
	const factory = await Factory.open({ config, models, lanes, tracker, gitHost, githubIssues: github, sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
	return { ...scratch, config, tracker, gitHost, factory };
}

describe("prompt tickets", { timeout: 120_000 }, () => {
	it("runs a local prompt ticket with image and file attachments through the pipeline and reaches the spec writer", async () => {
		let prompt = "";
		const w = await world({ onSpec: (messages) => { const first = messages.find((m) => m.role === "user"); if (first !== undefined && prompt === "") prompt = messageText(first); } }, { VERIFY_CMD: "test -f README.md" });
		try {
			const started = await w.factory.startPrompt({
				title: "Fix the submit button",
				text: "The submit button does nothing on mobile.",
				requester: "alice",
				attachments: [
					{ name: "screen.png", mime: "image/png", contentBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64") },
					{ name: "notes.txt", mime: "text/plain", contentBase64: Buffer.from("QA notes\n").toString("base64") },
				],
			}, { gate: false });
			assert.match(started.ticketId, /^LOCAL-\d+$/);
			const t = await settle(w.factory, started.ticketId);
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.source?.kind, "prompt");
			assert.equal(t.source?.kind === "prompt" ? t.source.requester : "", "alice");
			assert.equal(t.attachments?.length, 2);
			assert.deepEqual(t.attachments?.map((a) => [a.name, a.kind, a.path]), [["screen.png", "image", "attachments/screen.png"], ["notes.txt", "text", "attachments/notes.txt"]]);
			assert.equal(await readFile(join(t.run!, "attachments", "screen.png")).then((b) => b.byteLength, () => -1), 7);
			assert.match(await readFile(join(t.run!, "attachments", "notes.txt"), "utf8"), /QA notes/);
			const ticketMd = await readFile(join(t.run!, "ticket.md"), "utf8");
			assert.match(ticketMd, /URL: local:\/\/LOCAL-1/);
			assert.match(ticketMd, /- attachments\/screen\.png \(image, image\/png, 7 bytes\): screen\.png/);
			assert.match(ticketMd, /The submit button does nothing on mobile\./);
			assert.match(prompt, /Attachments: RUN_DIR\/attachments\/screen\.png \(image\), RUN_DIR\/attachments\/notes\.txt \(text\)/);
			assert.ok(t.events.some((e) => e.kind === "pr" && e.text.startsWith("Draft PR opened")));
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("approves, pauses and stops a local prompt ticket like any other, and can create a ClickUp mirror", async () => {
		const w = await world({}, { VERIFY_CMD: "test -f README.md", SPEC_GATE: "1" });
		try {
			const { ticketId } = await w.factory.startPrompt({ text: "Add a dark mode switch.", title: "Dark mode" }, { gate: true, pickModels: false });
			await waitFor(async () => (await w.factory.ticket(ticketId))?.state === "waiting_approval", "the local ticket's gate");
			const paused = await w.factory.pause(ticketId);
			assert.equal(paused.paused?.reason, "you");
			await w.factory.resume(ticketId);
			await w.factory.approve(ticketId, "keep it small");
			const t = await settle(w.factory, ticketId);
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.equal(t.approved?.note, "keep it small");

			const mirror = await w.factory.startPrompt({ text: "Second prompt", createClickUp: true }, { gate: false });
			const local = await settle(w.factory, mirror.ticketId);
			assert.equal(local.state, "in_review", local.blocked ?? "");
			assert.equal(local.source?.kind, "prompt");
			assert.ok(local.source?.kind === "prompt" && local.source.clickupUrl?.startsWith("https://example.test/"), JSON.stringify(local.source));
			assert.ok(w.tracker.log.some((l) => l.startsWith("create ") && l.includes("Second prompt")), w.tracker.log.join("\n"));
			assert.ok(local.events.some((e) => e.kind === "tracker" && e.text.startsWith("Also created ClickUp ticket")));
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

describe("github issues", { timeout: 180_000 }, () => {
	it("reads paginated comments, ticket info and open lists through the gh runner", async () => {
		const calls: string[][] = [];
		const cli = new GitHubIssuesCli(async (args) => {
			calls.push(args);
			if (args[0] === "api" && args[1] === "repos/o/r/issues/12") {
				return { code: 0, stdout: JSON.stringify({ number: 12, title: "Chart is wrong", body: "Details", html_url: "https://github.com/o/r/issues/12", state: "open", labels: [{ name: "bug" }], assignees: [{ login: "me" }], updated_at: "2026-01-02T03:04:05Z" }), stderr: "" };
			}
			if (args[0] === "api" && args.includes("--paginate")) {
				return { code: 0, stdout: JSON.stringify([[{ user: { login: "a" }, body: "one" }, { user: { login: "b" }, body: "two" }], [{ user: { login: "c" }, body: "three" }]]), stderr: "" };
			}
			if (args[0] === "issue" && args[1] === "list") {
				return { code: 0, stdout: JSON.stringify([{ number: 12, title: "Chart is wrong", body: "Details", url: "https://github.com/o/r/issues/12", state: "OPEN", labels: [{ name: "bug" }], assignees: [{ login: "me" }], updatedAt: "2026-01-02T03:04:05Z" }]), stderr: "" };
			}
			return { code: 0, stdout: "[]", stderr: "" };
		});
		const issue = await cli.get("o/r", 12);
		assert.equal(issue.title, "Chart is wrong");
		assert.deepEqual(issue.comments.map((c) => `${c.author}:${c.body}`), ["a:one", "b:two", "c:three"]);
		assert.equal(issue.labels[0], "bug");
		assert.equal(issue.assignee, "me");
		assert.ok(calls.some((a) => a.includes("--paginate") && a.includes("--slurp")), "comments are fetched paginated");
		const list = await cli.listOpen("o/r", { label: "factory", assignee: "@me" });
		assert.equal(list.length, 1);
		const listCall = calls.find((a) => a[0] === "issue" && a[1] === "list")!;
		assert.ok(listCall.includes("--label") && listCall.includes("factory"));
		assert.ok(listCall.includes("--assignee") && listCall.includes("@me"));
		await cli.comment("o/r", 12, "hello");
		await cli.addLabel("o/r", 12, "in-review");
		await cli.close("o/r", 12);
		assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "comment" && a.includes("hello") === false && a.includes("12")));
		assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "edit" && a.includes("in-review")));
		assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "close"));
	});

	it("parses ticket ids and reads and writes back GitHub issues", async () => {
		assert.throws(() => testConfig("/tmp/repo", "/tmp/data", { GITHUB_ISSUES_REPO: "not a repo" }), /must be owner\/name/);
		const github = new FakeGithub();
		github.issues.set(12, sampleIssue(12));
		let prompt = "";
		const w = await world({ onSpec: (messages) => { const first = messages.find((m) => m.role === "user"); if (first !== undefined && prompt === "") prompt = messageText(first); } }, {
			VERIFY_CMD: "test -f README.md",
			GITHUB_ISSUES_REPO: "o/r",
			GITHUB_ISSUES_COMMENTS: "1",
			GITHUB_ISSUES_STATUS_LABEL: "in-review",
			GITHUB_ISSUES_LABEL: "factory",
			GITHUB_ISSUES_ASSIGNEE: "me",
			GITHUB_ISSUES_CLOSE_ON_MERGE: "1",
		}, github);
		try {
			const sources = w.factory.deps.tracker as SourcesTracker;
			assert.equal(await sources.resolve("GH-12"), "GH-12");
			assert.equal(await sources.resolve("#12"), "GH-12");
			assert.equal(await sources.resolve("o/r#12"), "GH-12");
			assert.equal(await sources.resolve("LOCAL-3"), "LOCAL-3");
			await assert.rejects(() => sources.resolve("other/repo#12"), /not the configured GitHub issues repo/);

			await w.factory.start("GH-12", { gate: true });
			await waitFor(async () => (await w.factory.ticket("GH-12"))?.state === "waiting_approval", "the GitHub ticket's gate");
			let t = (await w.factory.ticket("GH-12"))!;
			assert.equal(t.source?.kind, "github");
			assert.deepEqual(t.source?.kind === "github" ? [t.source.repo, t.source.number, t.source.url] : [], ["o/r", 12, "https://github.com/o/r/issues/12"]);
			assert.match(await readFile(join(t.run!, "ticket.md"), "utf8"), /URL: https:\/\/github\.com\/o\/r\/issues\/12/);
			assert.match(await readFile(join(t.run!, "comments.md"), "utf8"), /\[alice\] First comment[\s\S]*\[bob\] Second comment/);
			await w.factory.approve("GH-12");
			t = await settle(w.factory, "GH-12");
			assert.equal(t.state, "in_review", t.blocked ?? "");
			const texts = github.comments.filter((c) => c.number === 12).map((c) => c.body);
			assert.ok(texts.some((b) => b.startsWith("SPEC")), texts.join("\n"));
			assert.ok(texts.some((b) => /Spec approved; building now/.test(b)), texts.join("\n"));
			assert.ok(texts.some((b) => /PR ready for human review/.test(b)), texts.join("\n"));
			assert.ok(github.labels.some((l) => l.number === 12 && l.label === "in-review"), "status label written at in review");
			const intake = await w.factory.githubIssues(true);
			assert.equal(intake.length, 1);
			assert.equal(intake[0]!.id, "GH-12");
			assert.equal(intake[0]!.factory?.id, "GH-12", "the intake list links the running ticket");
			assert.ok(github.filters.some((f) => f.assignee === "me" && f.label === "factory"), JSON.stringify(github.filters));

			w.gitHost.prFeedback.set(t.pr!, { state: "MERGED", comments: [] });
			await w.factory.checkHumanFeedback();
			const after = (await w.factory.ticket("GH-12"))!;
			assert.equal(after.human?.state, "MERGED");
			assert.ok(github.closed.some((c) => c.number === 12), "close on merge when configured");
			assert.ok(after.events.some((e) => e.text === "Closed GitHub issue GH-12 on merge"));
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("keeps write-back off by default and still reports a blocked ticket comment in the allowed way", async () => {
		const github = new FakeGithub();
		github.issues.set(13, sampleIssue(13));
		const off = await world({}, { VERIFY_CMD: "test -f README.md", GITHUB_ISSUES_REPO: "o/r" }, github);
		try {
			const sources = off.factory.deps.tracker as SourcesTracker;
			await sources.comment("GH-13", "should not be posted");
			await sources.setStatus("GH-13", "in review");
			assert.equal(github.comments.length, 0);
			assert.equal(github.labels.length, 0);
		} finally {
			await off.factory.close();
			await rm(off.root, { recursive: true, force: true });
		}
		const on = await world({ coderGivesUp: "The sandbox stopped." }, { GITHUB_ISSUES_REPO: "o/r", GITHUB_ISSUES_COMMENTS: "1", MAX_REPAIRS: "0" }, github);
		try {
			await on.factory.start("GH-13", { gate: false });
			const t = await settle(on.factory, "GH-13");
			assert.equal(t.state, "blocked");
			assert.ok(github.comments.some((c) => c.number === 13 && /Factory stopped:.*coder blocked/.test(c.body)), github.comments.map((c) => c.body).join("\n"));
		} finally {
			await on.factory.close();
			await rm(on.root, { recursive: true, force: true });
		}
	});

	it("auto picks up open GitHub issues with the chosen label or assignee", async () => {
		const github = new FakeGithub();
		github.issues.set(21, sampleIssue(21));
		github.issues.set(22, sampleIssue(22, { assignee: "someone-else" }));
		const w = await world({}, {
			AUTO_PICKUP: "1", GITHUB_ISSUES_REPO: "o/r", GITHUB_ISSUES_LABEL: "factory", GITHUB_ISSUES_ASSIGNEE: "me", SPEC_GATE: "1",
		}, github);
		try {
			await waitFor(async () => (await w.factory.ticket("GH-21"))?.taskId !== null && (await w.factory.ticket("GH-21"))?.taskId !== undefined, "auto pickup of GH-21");
			await waitFor(async () => (await w.factory.ticket("GH-21"))?.state === "waiting_approval", "GH-21 to reach the gate");
			assert.equal((await w.factory.ticket("GH-22")), undefined, "an issue with another assignee is not picked up");
			assert.ok(github.filters.some((f) => f.label === "factory" && f.assignee === "me"));
			await w.factory.stop("GH-21");
		} finally {
			await w.factory.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
