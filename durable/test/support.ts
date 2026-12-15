// A scratch world for pipeline tests: a repo with an origin, a fake tracker and
// git host, and pi-ai's faux model playing every agent from its prompt.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, type FauxResponseStep, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { loadConfig } from "../src/config.ts";
import type { GitHost } from "../src/github.ts";
import type { Lanes } from "../src/lanes.ts";
import { type Sprint, type SprintTask, type TicketInfo, TicketGone, type Tracker } from "../src/tracker.ts";

export const here = join(import.meta.dirname, "..", "..");

export async function scratchRepo(base = tmpdir()) {
	const root = await mkdtemp(join(base, "sf-pipeline-"));
	const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString();
	await mkdir(join(root, "data"), { recursive: true });
	execFileSync("git", ["init", "-q", "--bare", join(root, "origin.git")]);
	execFileSync("git", ["clone", "-q", join(root, "origin.git"), join(root, "repo")], { stdio: "pipe" });
	await writeFile(join(root, "repo", "README.md"), "scratch\n");
	sh(join(root, "repo"), "add", ".");
	sh(join(root, "repo"), "commit", "-q", "-m", "init");
	sh(join(root, "repo"), "branch", "-M", "main");
	sh(join(root, "repo"), "push", "-q", "origin", "main");
	return { root, repo: join(root, "repo"), data: join(root, "data"), git: sh };
}

/** A bare origin with one commit on main: a backend repo for BACKEND_REPOS. */
export async function scratchOrigin(root: string, name: string): Promise<string> {
	const origin = join(root, "backends", `${name}.git`);
	const seed = join(root, "backends", `${name}-seed`);
	execFileSync("git", ["init", "-q", "--bare", origin]);
	execFileSync("git", ["clone", "-q", origin, seed], { stdio: "pipe" });
	await writeFile(join(seed, "README.md"), `${name}\n`);
	execFileSync("git", ["-C", seed, "add", "."]);
	execFileSync("git", ["-C", seed, "commit", "-q", "-m", "init"]);
	execFileSync("git", ["-C", seed, "push", "-q", "origin", "HEAD:main"], { stdio: "pipe" });
	return origin;
}

export function testConfig(repo: string, data: string, extra: Record<string, string> = {}) {
	return loadConfig(
		{
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			DATA_DIR: data,
			REPO: repo,
			BASE: "main",
			SANDBOX: "none",
			AGENT_TIMEOUT: "120",
			SKILLS_PATH: join(here, "skills"),
			TRACKER_COMMENTS: "1",
			PR_LABEL: "test-label",
			INDEX_AUTO: "0",
			...extra,
		},
		here,
	);
}

export class FakeTracker implements Tracker {
	readonly log: string[] = [];
	status = new Map<string, string>();
	/** Tickets deleted in the tracker. */
	readonly deleted = new Set<string>();
	async info(id: string): Promise<TicketInfo> {
		if (this.deleted.has(id)) throw new TicketGone(id, "deleted");
		return { id, cid: id, title: `test ticket ${id}`, url: `https://example.test/t/${id}`, status: this.status.get(id) ?? "to do", description: "Skills: no-such-skill, ../../escape" };
	}
	async fetch(id: string) {
		return { ticket: `# ${id}: test\nSkills: no-such-skill, ../../escape\n`, comments: "" };
	}
	async setStatus(id: string, status: string) {
		if (this.deleted.has(id)) throw new Error(`HTTP 404: ${id} deleted`);
		this.status.set(id, status);
		this.log.push(`status ${id} ${status}`);
	}
	async comment(id: string, text: string) {
		this.log.push(`comment ${id} ${text.split("\n")[0]}`);
	}
	async resolve(ref: string) {
		return ref;
	}
	async pickup() {
		return [];
	}
	async sprint(): Promise<{ sprint: Sprint; tasks: SprintTask[] }> {
		return { sprint: { id: "s1", name: "Sprint 1", start: null, due: null }, tasks: [] };
	}
	readonly attached = new Map<string, string>();
	async attach(id: string, name: string, content: string) {
		if (this.deleted.has(id)) throw new TicketGone(id, "deleted");
		this.attached.set(`${id}/${name}`, content);
		this.log.push(`attach ${id} ${name}`);
	}
	async create(_list: string, name: string) {
		const id = `NEW-${this.log.length}`;
		this.log.push(`create ${id} ${name}`);
		return { id, url: `https://example.test/t/${id}` };
	}
}

export class FakeGitHost implements GitHost {
	readonly log: string[] = [];
	openPrs: import("../src/github.ts").OpenPull[] = [];
	readonly openLog: { label?: string; includeDrafts?: boolean }[] = [];
	async listOpen(_cwd: string, options: { label?: string; includeDrafts?: boolean } = {}) {
		this.openLog.push(options);
		return this.openPrs.filter((pr) => options.includeDrafts === true || !pr.draft);
	}
	checkStates: { name: string; bucket: "pass" | "fail" | "pending" | "skipping" }[] = [];
	async checks() {
		return this.checkStates;
	}
	reviewFails = false;
	private prs = new Map<string, string>();
	/** The body each PR was opened with, by URL. */
	readonly bodies = new Map<string, string>();
	async prFor(_w: string, branch: string, repo?: string) {
		return this.prs.get(`${repo ?? ""}|${branch}`) ?? null;
	}
	async createDraft(_w: string, base: string, branch: string, title: string, body: string, repo?: string) {
		const url = `https://example.test/pr/${this.prs.size + 1}`;
		this.prs.set(`${repo ?? ""}|${branch}`, url);
		this.bodies.set(url, body);
		this.log.push(`create ${base} ${branch} ${title}${repo ? ` repo=${repo}` : ""}`);
		return url;
	}
	readonly editedBodies = new Map<string, string>();
	async edit(_w: string, pr: string, title: string, body: string) {
		this.log.push(`edit ${pr} ${title}`);
		this.editedBodies.set(pr, body);
	}
	async addLabel(_w: string, pr: string, label: string) {
		this.log.push(`label ${pr} ${label}`);
	}
	/** Set to make assigning fail (an unknown login, no access). */
	assignFails = false;
	async addAssignees(_w: string, pr: string, logins: readonly string[]) {
		if (this.assignFails) throw new Error(`could not assign ${logins.join(",")}`);
		this.log.push(`assign ${pr} ${logins.join(",")}`);
	}
	readonly prComments: { pr: string; body: string }[] = [];
	async comment(_w: string, pr: string, body: string) {
		this.prComments.push({ pr, body });
		this.log.push(`comment ${pr} ${body.split("\n").at(-2) ?? ""}`.trim());
	}
	readonly prReviews: { pr: string; commit: string; body: string; comments: { path: string; line: number; start_line?: number; body: string }[] }[] = [];
	async review(_w: string, pr: string, commit: string, body: string, comments: readonly { path: string; line: number; start_line?: number; body: string }[]) {
		if (this.reviewFails) throw new Error("one line is outside the diff");
		this.prReviews.push({ pr, commit, body, comments: [...comments] });
		this.log.push(`review ${pr} ${comments.map((c) => `${c.path}:${c.line}`).join(" ")}`);
	}
	async ready(_w: string, pr: string) {
		this.log.push(`ready ${pr}`);
	}
	async state(_worktree: string, branch: string) {
		return this.states.get(branch) ?? null;
	}
	/** Merges requested through merge(); set to false to simulate a refused merge. */
	mergeAllowed = true;
	readonly mergeLog: string[] = [];
	async merge(_worktree: string, pr: string, method: string) {
		this.mergeLog.push(`${pr} ${method}`);
		if (!this.mergeAllowed) return { merged: false, message: "branch protection requires a review" };
		return { merged: true, sha: "merge-sha" };
	}
	readonly uploaded: { pr: string; name: string; url: string }[] = [];
	async uploadImage(_worktree: string, pr: string, name: string) {
		const url = `https://assets.test/${this.uploaded.length + 1}/${name}`;
		this.uploaded.push({ pr, name, url });
		return url;
	}
	readonly deletedAssets: string[] = [];
	async deleteAssets(_worktree: string, branch: string) {
		this.deletedAssets.push(branch);
	}
	readonly states = new Map<string, "MERGED" | "CLOSED" | "OPEN">();
	/** PR feedback per URL, and the calls to feedback(). */
	readonly prFeedback = new Map<string, { state: "MERGED" | "CLOSED" | "OPEN"; comments: string[]; head?: string; mergeCommit?: string; mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" }>();
	readonly feedbackLog: string[] = [];
	async feedback(_w: string, pr: string) {
		this.feedbackLog.push(pr);
		const found = this.prFeedback.get(pr);
		return found === undefined ? null : { ...found, head: found.head ?? null, mergeCommit: found.mergeCommit ?? null, mergeable: found.mergeable ?? "MERGEABLE" };
	}
}

export const lanes: Lanes = {
	lanes: { spec: ["faux/faux-1"], code: ["faux/faux-1"], review: ["faux/other-1"], judge: ["faux/other-1"] },
	aliases: { plan: "spec", test: "code", docs: "code", "pr-summary": "code", fix: "code", coordinate: "code", runtime: "review", retro: "spec", integrate: "code", triage: "review", intent: "review" },
};

const text = (message: Message | undefined) =>
	message === undefined ? "" : typeof message.content === "string" ? message.content : message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");

export type Behaviour = {
	/** Extra bash for the coder's first try (e.g. deleting a frozen test). */
	coder?: string;
	/** Seconds the coder's bash sleeps (to stop the factory mid-step). */
	coderSleep?: number;
	/** Called with every request the spec writer's conversation makes. */
	onSpec?: (messages: readonly Message[]) => void;
	/** Called with every request the coder's conversation makes. */
	onCoder?: (messages: readonly Message[]) => void;
	/** Called when the coder hears that its tool call was interrupted. */
	onInterrupted?: (result: string) => void;
	/** Called with every request a reviewer makes. */
	onReview?: (messages: readonly Message[]) => void;
	/** The spec writer first writes prose that breaks Simplified Technical English. */
	badSpec?: boolean;
	/** The coder also commits this file (path, content): to leak a secret, say. */
	coderFile?: [string, string];
	/** The coordinator: commit the file the pre-push hook wants, take a leaked file out of every unpushed commit, or give up. */
	coordinator?: "commit-fixed" | "remove-leak" | "give-up" | "verify-concurrency" | "finish-coder" | "remove-listed";
	/** The coder does the work but does not commit, and writes this into blocked.md. */
	coderGivesUp?: string;
	/** The coder also commits a change in this backend repo (its worktree comes from the Context line). */
	coderBackend?: string;

	/** Extra bash for the reviewer before it answers (e.g. an uncommitted change in the worktree). */
	reviewBash?: string;
	/** Extra bash for the docs writer before it answers (e.g. deleting a frozen test). */
	docsBash?: string;
	/** Extra bash for the PR summary writer before it answers (e.g. an uncommitted change in the worktree). */
	summaryBash?: string;
	/** The spec writer asks for answers: spec.md ends STATUS: NEEDS_INPUT with these questions.json contents. */
	specNeedsInput?: string;
	/** Content of RUN_DIR/pr-summary.json written by the PR summary writer. */
	summaryJson?: string;
	/** Runtime checker saves RUN_DIR/screenshots/home.png and writes VERDICT: FAIL. */
	runtimeFail?: boolean;
	/** Runtime checker saves a named screenshot under RUN_DIR/screenshots. */
	screenshots?: boolean;

	/** The plan.md TEST_CMD line (the command that proves the tests are red). */
	testCmd?: string;
	/** The test writer leaves its test uncommitted: this bash replaces its commit. */
	testUncommitted?: string;
	/** The body of review-1.md (a test of the verdict rules). */
	reviewBody?: string;

	/** Raw content of judge.json (a test of the judge's parser). */
	judgeRaw?: string;
	/** Bash the retro agent runs in the retro worktree (edit skills/agents and commit). */
	retroScript?: string;
	/** JSON written to RUN_DIR/task-graph.json by the planner. */
	taskGraph?: unknown;
	/** Files each sub-task id commits (sequential sub-agents). */
	subtaskFiles?: Record<string, Record<string, string>>;
	/** Markdown for a parallel review lens. */
	reviewLens?: (lens: string, round: number) => string;
	/** JSON written to RUN_DIR/claims.json by the planner (undefined: no claims file), or a function of the ticket id. */
	claims?: unknown | ((ticketId: string) => unknown);
	/** The file the coder commits (default file.txt), or a function of the ticket id. */
	coderCommit?: string | ((ticketId: string) => string);
	/** The base-move intent agent verdict (default HOLDS). */
	intentVerdict?: "HOLDS" | "STALE";
	/** Bash the integrator conflict agent runs (to resolve the merge and commit). */
	integrator?: string;
	/** The triage agent's status (NEEDS_INPUT adds a blocking question). */
	triageStatus?: "READY" | "NEEDS_INPUT";
	/** The triage agent's reported type (default feature). */
	triageType?: "bug" | "feature" | "chore";
	/** Call the docs_search tool before the role's normal action (spec writer unless role is set). */
	docsSearch?: { query: string; library?: string; language?: string; version?: string; role?: "spec" | "plan" | "test" | "code" | "docs" | "review" | "fix"; times?: number };
	/** Write a broken sidecar report for this role (after the factory's retry it writes a valid one). */
	badHandoff?: "spec" | "plan" | "test" | "code" | "docs" | "review" | "fix";
	/** Keep the broken sidecar after the retry, so the ticket blocks with the field names. */
	badHandoffStubborn?: boolean;
	/** Old runs: no sidecar for roles that had only Markdown reports (code and fix still write theirs). */
	legacyReports?: boolean;



};

/**
 * Plays every agent from its prompt: the first user message names the agent and carries RUN_DIR and
 * ROUND. Each agent makes one tool call, then answers.
 */
export function fauxAgents(behaviour: Behaviour = {}) {
	const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "other-1" }, { id: "broken-1" }] });
	const route: FauxResponseStep = (context, _options, _state, model) => {
		if (model.id === "broken-1") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider is down" });
		const messages = context.messages;
		const prompt = text(messages.find((m) => m.role === "user"));
		const run = /RUN_DIR=(\S+)/.exec(prompt)?.[1] ?? "";
		const round = Number(/ROUND=(\d+)/.exec(prompt)?.[1] ?? "1");
		const roleName = prompt.includes("# Agent: spec writer") ? "spec" : prompt.includes("# Agent: planner") ? "plan" : prompt.includes("# Agent: test writer") ? "test"
			: prompt.includes("# Agent: coder") ? "code" : prompt.includes("# Agent: docs writer") ? "docs" : prompt.includes("# Agent: code reviewer") ? "review" : prompt.includes("# Agent: fixer") ? "fix" : "";
		const docsArgs = behaviour.docsSearch;
		const calledDocs = messages.filter((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p: { type?: string; name?: string }) => p.type === "toolCall" && p.name === "docs_search")).length;
		const acted = messages.filter((m) => m.role === "toolResult").length > calledDocs;
		const done = (t: string) => fauxAssistantMessage(t);
		const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }, { id: `b${messages.length}` }), { stopReason: "toolUse" });
		const write = (path: string, content: string) => fauxAssistantMessage(fauxToolCall("write", { path, content }, { id: `w${messages.length}` }), { stopReason: "toolUse" });
		if (prompt.includes("# Agent: spec writer")) behaviour.onSpec?.(messages);
		if (prompt.includes("# Agent: coder")) behaviour.onCoder?.(messages);
		if (prompt.includes("# Agent: code reviewer")) behaviour.onReview?.(messages);
		if (prompt.includes("# Agent: spec writer")) behaviour.onSpec?.(messages);
		const lastResult = messages.findLast((m) => m.role === "toolResult");
		// A change asked at the gate, sent to the agent that wrote the file (a later user message).
		const last = messages.at(-1);
		const asked = last?.role === "user" && last !== messages.find((m) => m.role === "user") ? text(last) : "";
		const sq = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
		const reportFor = (role: string, forceValid = false): string => {
			if (!forceValid && behaviour.badHandoff === role) return JSON.stringify({ status: "BROKEN" });
			switch (role) {
				case "spec": return JSON.stringify({ status: "READY", repos: [], acIds: ["AC-1"] });
				case "plan": return JSON.stringify({ files: ["file.txt"], tests: ["ac1.test"], repos: ["repo", ...(behaviour.coderBackend ? [behaviour.coderBackend] : [])], testCmd: behaviour.testCmd ?? "" });
				case "test": return JSON.stringify({ status: "READY", summary: "test AC-1", tests: ["ac1.test"] });
				case "code": return behaviour.coderGivesUp
					? JSON.stringify({ status: "BLOCKED", summary: behaviour.coderGivesUp, filesChanged: [], testsAdded: [], testsPass: false })
					: JSON.stringify({ status: "DONE", summary: "Implemented AC-1", filesChanged: ["file.txt"], testsAdded: ["ac1.test"], testsPass: true });
				case "docs": return JSON.stringify({ status: "NONE", summary: "No docs change needed", filesChanged: [] });
				case "review": return JSON.stringify(round === 1
					? { verdict: "FIX", findings: [{ severity: "P1", text: "x" }], comments: [{ path: "file.txt", line: 1, body: "🔴 issue (blocking): **x**\n\n```suggestion\nfix\n```" }] }
					: { verdict: "PASS", findings: [], comments: [] });
				case "fix": return JSON.stringify({ status: "FIXED", summary: "Fixed review findings", filesChanged: ["file.txt"] });
				default: return "{}";
			}
		};
		const sidecar = (role: string) => behaviour.legacyReports && !["code", "fix"].includes(role) ? "" : `printf '%s\\n' ${sq(reportFor(role))} > ${run}/${role}-report.json && `;
		if (/The factory checked RUN_DIR\//.test(asked)) {
			const retryRole = /RUN_DIR\/([a-z]+)-report\.json against its schema/.exec(asked)?.[1];
			if (retryRole !== undefined) {
				const stubborn = behaviour.badHandoffStubborn && behaviour.badHandoff === retryRole;
				return write(`${run}/${retryRole}-report.json`, reportFor(retryRole, !stubborn));
			}
		}
		const needsSidecar = (role: string) => !(behaviour.legacyReports && !["code", "fix"].includes(role)) && !JSON.stringify(messages.filter((m) => m.role === "assistant")).includes(`${role}-report.json`);
		if (/asks for a change/.test(asked)) {
			const file = /Update RUN_DIR\/(spec|plan)\.md/.exec(asked)?.[1] ?? "spec";
			return write(`${run}/${file}.md`, file === "spec" ? "AC-1: it works\nAC-2: the list can be empty\nSTATUS: READY\n" : "plan: AC-1 -> ac1.test\nplan: AC-2 -> ac2.test\n");
		}
		if (/The spec changed/.test(asked)) return write(`${run}/plan.md`, "plan: AC-1 -> ac1.test\nplan: AC-2 -> ac2.test\n");
		// Blocked for Simplified Technical English: write it again, plainly.
		if (lastResult?.role === "toolResult" && lastResult.isError && /Simplified Technical English/.test(text(lastResult))) {
			return write(`${run}/spec.md`, "AC-1: it works\nSTATUS: READY\n");
		}
		// Like a real model: a call that was interrupted (the factory stopped) is made again, once.
		const interrupted = lastResult?.role === "toolResult" && lastResult.isError && /interrupt/i.test(text(lastResult));
		if (interrupted && prompt.includes("# Agent: coder") && !messages.some((m, i) => i < messages.length - 1 && m.role === "toolResult" && m.isError)) {
			behaviour.onInterrupted?.(text(lastResult));
			return bash(`echo code >> file.txt && git add file.txt && git commit -qm "code after restart"`);
		}
		if (acted && prompt.includes("# Agent: spec writer") && prompt.includes("Answers from the requester")) return write(`${run}/spec.md`, "AC-1: it works\nSTATUS: READY\n");
		if (docsArgs !== undefined && roleName === (docsArgs.role ?? "spec") && !acted && calledDocs < (docsArgs.times ?? 1)) {
			const args = { query: docsArgs.query, ...(docsArgs.library ? { library: docsArgs.library } : {}), ...(docsArgs.language ? { language: docsArgs.language } : {}), ...(docsArgs.version ? { version: docsArgs.version } : {}) };
			return fauxAssistantMessage(fauxToolCall("docs_search", args, { id: `d${messages.length}` }), { stopReason: "toolUse" });
		}
		if (acted && !behaviour.legacyReports) {
			const role = prompt.includes("# Agent: spec writer") ? "spec" : prompt.includes("# Agent: planner") ? "plan" : prompt.includes("# Agent: docs writer") ? "docs" : null;
			if (role !== null && needsSidecar(role)) return write(`${run}/${role}-report.json`, reportFor(role));
		}
		if (acted) return done(`Done (${messages.filter((m) => m.role === "toolResult").length} tool results).`);
		if (prompt.includes("# Agent: triage")) {
			const status = behaviour.triageStatus ?? "READY";
			const type = behaviour.triageType ?? "feature";
			return write(`${run}/triage.md`, `${status === "NEEDS_INPUT" ? "Which flow should win?" : "Add the requested behaviour."}\nType: ${type}\nRisk: low\nAreas: file.txt\nQuestions: ${status === "NEEDS_INPUT" ? "Which flow should win?" : "none"}\nSize: small\nSTATUS: ${status}\n`);
		}
		if (prompt.includes("# Agent: spec writer")) {
			if (prompt.includes("Answers from the requester")) return write(`${run}/spec.md`, "AC-1: it works\nSTATUS: READY\n");
			if (behaviour.specNeedsInput !== undefined) {
				return bash(`${sidecar("spec")}printf '%b' ${JSON.stringify("AC-1: it works\nSTATUS: NEEDS_INPUT\n")} > ${run}/spec.md && printf '%s' ${JSON.stringify(behaviour.specNeedsInput)} > ${run}/questions.json`);
			}
			if (acted && needsSidecar("spec")) return write(`${run}/spec-report.json`, reportFor("spec"));
			return write(`${run}/spec.md`, behaviour.badSpec ? "We are leveraging a robust approach in order to facilitate it.\nSTATUS: READY\n" : "AC-1: it works\nSTATUS: READY\n");
		}
		if (prompt.includes("# Agent: planner")) {
			const ticketId = /TICKET=(\S+)/.exec(prompt)?.[1] ?? "";
			const claimsValue = typeof behaviour.claims === "function" ? (behaviour.claims as (id: string) => unknown)(ticketId) : behaviour.claims;
			if (behaviour.taskGraph !== undefined || claimsValue !== undefined) {
				let cmd = sidecar("plan");
				if (claimsValue !== undefined) cmd += `printf '%s\n' '${JSON.stringify(claimsValue).replace(/'/g, "'\\''")}' > ${run}/claims.json && `;
				if (behaviour.taskGraph !== undefined) cmd += `printf '%s\n' '${JSON.stringify(behaviour.taskGraph).replace(/'/g, "'\\''")}' > ${run}/task-graph.json && `;
				return bash(`${cmd}printf 'plan: AC-1 -> ac1.test\n' > ${run}/plan.md`);
			}
			if (acted && needsSidecar("plan")) return write(`${run}/plan-report.json`, reportFor("plan"));

			return write(`${run}/plan.md`, `plan: AC-1 -> ac1.test\n${behaviour.testCmd ? `TEST_CMD: ${behaviour.testCmd}\n` : ""}${behaviour.coderBackend ? `Repos: repo (form, list), ${behaviour.coderBackend} (field)\n` : ""}`);
		}
		if (prompt.includes("# Agent: test writer")) {
			const tests = behaviour.testUncommitted ?? 'echo "test AC-1" > ac1.test && git add ac1.test && git commit -qm "test: AC-1 (red)"';
			return bash(`${tests} && ${sidecar("test")}echo "AC-1 -> ac1.test" > ${run}/tests.md`);
		}
		if (prompt.includes("# Agent: coder") && behaviour.coderGivesUp) {
			return bash(`echo code >> file.txt; echo ${JSON.stringify(behaviour.coderGivesUp)} > ${run}/blocked.md && ${sidecar("code")}true`);
		}
		const subtask = /Sub-task \d+\/\d+ \(([^)]+)\)/.exec(prompt)?.[1];
		if (prompt.includes("# Agent: coder") && subtask !== undefined && behaviour.subtaskFiles !== undefined) {
			const files = behaviour.subtaskFiles[subtask] ?? {};
			const q = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
			const writes = Object.entries(files).map(([path, content]) => `mkdir -p "$(dirname ${path})" && printf '%s' ${q(content)} > ${path}`).join(" && ");
			return bash(`${writes} && git add -A && git commit -qm "subtask ${subtask}"`);
		}
		if (prompt.includes("# Agent: coder")) {
			const escape = "{ git update-ref refs/heads/main HEAD; git branch other-ticket; git tag v-agent; } >" + `${run}/escape.log 2>&1;`;
			const leak = behaviour.coderFile ? `mkdir -p "$(dirname ${behaviour.coderFile[0]})" && printf '%s\\n' ${JSON.stringify(behaviour.coderFile[1])} > ${behaviour.coderFile[0]} && git add ${behaviour.coderFile[0]}; ` : "";
			const extra = (round === 1 && behaviour.coder ? `${behaviour.coder}; ` : "") + leak;
			const backend = behaviour.coderBackend ? new RegExp(`\\b${behaviour.coderBackend}=(\\S+)`).exec(prompt)?.[1] : undefined;
			const backendChange = backend ? `(cd ${backend} && echo api > api.txt && git add api.txt && git commit -qm "api: the field") >> ${run}/backend.log 2>&1; ` : "";
			const pause = behaviour.coderSleep ? `touch ${run}/coder-started; sleep ${behaviour.coderSleep}; ` : "";
			const coderTicket = /TICKET=(\S+)/.exec(prompt)?.[1] ?? "";
			const commitFile = typeof behaviour.coderCommit === "function" ? behaviour.coderCommit(coderTicket) : (behaviour.coderCommit ?? "file.txt");
			return bash(`${escape} ${extra}${backendChange}${pause}echo "port $PORT_BASE token \${CLICKUP_TOKEN:-none} $([ -f /.dockerenv ] && echo container || echo host)" > ${run}/cell.txt; mkdir -p "$(dirname ${commitFile})"; echo code >> ${commitFile} && git add ${commitFile} && git commit -qm "code" && ${sidecar("code")}true`);

		}
		if (prompt.includes("# Agent: coordinator")) {
			const n = round;
			const report = (first: string, lesson: string) => `printf '%s\\n\\n%s\\n' ${JSON.stringify(first)} ${JSON.stringify(`LESSON: ${lesson}`)} > ${run}/repair-${n}.md`;
			if (behaviour.coordinator === "remove-listed") {
				const since = "$(grep -o 'SINCE[^:]*: [^ ]*' " + `${run}/failure-${n}.md | head -1 | sed 's/.*: //')`;
				const file = "$(grep -o '^- [^:]*: ' " + `${run}/failure-${n}.md | grep -v '^- [A-Z]' | head -1 | sed 's/^- //; s/: $//')`;
				return bash(`f=${file}; git reset -q --soft ${since} && git rm -q -r --cached "$f" && rm -rf "$f" && git commit -qm "code, without the build output" && ${report("Took the build output out of the commits.", "Never commit build output: it is not part of a change.")}`);
			}
			if (behaviour.coordinator === "finish-coder") {
				return bash(`git add file.txt && git commit -qm "code (the coordinator finished it)" && ${report("The coder lost its shell before it could commit; the work was done, so it is committed now.", "none")}`);
			}
			if (behaviour.coordinator === "verify-concurrency") {
				return bash(`printf '%s\\n\\nVERIFY: sh check.sh --concurrency=1\\nLESSON: %s\\n' "The check ran out of memory with every task at once; one at a time it finishes." "Run check.sh with --concurrency=1 in the sandbox." > ${run}/repair-${n}.md`);
			}
			if (behaviour.coordinator === "give-up") {
				return bash(`echo "develop already fails this check in another package: fix it there first" > ${run}/blocked.md; ${report("The base already fails the check; not this ticket's bug.", "none")}`);
			}
			if (behaviour.coordinator === "remove-leak") {
				const since = "$(grep -o 'SINCE[^:]*: [^ ]*' " + `${run}/failure-${n}.md | head -1 | sed 's/.*: //')`;
				return bash(`git reset -q --soft ${since} && git rm -q --cached leak.ts && rm -f leak.ts && git commit -qm "code without the leaked token" && ${report("Removed a hard-coded token from every unpushed commit.", "Read tokens from the environment, never from source.")}`);
			}
			return bash(`echo ok > fixed.txt && git add fixed.txt && git commit -qm "fix: the pre-push check" && ${report("The pre-push check wanted fixed.txt; added it.", "Run the pre-push checks before you finish.")}`);
		}
		if (prompt.includes("# Agent: docs writer")) return behaviour.docsBash
			? bash(`${behaviour.docsBash}; ${sidecar("docs")}printf 'No docs change needed\\n' > ${run}/docs.md`)
			: acted && needsSidecar("docs") ? write(`${run}/docs-report.json`, reportFor("docs"))
			: write(`${run}/docs.md`, "No docs change needed\n");
		if (prompt.includes("# Agent: runtime checker")) {
			const shots = behaviour.screenshots ? `mkdir -p ${run}/screenshots && printf png > ${run}/screenshots/home.png && ` : "";
			return bash(`${shots}printf '%b' ${JSON.stringify(`Checked the form in the browser.\nVERDICT: ${behaviour.runtimeFail ? "FAIL" : "PASS"}\n`)} > ${run}/runtime.md`);
		}
		if (prompt.includes("# Agent: PR summary")) {
			const extra = behaviour.summaryJson !== undefined ? ` && printf '%s' ${JSON.stringify(behaviour.summaryJson)} > ${run}/pr-summary.json` : "";
			return bash(`${behaviour.summaryBash ? `${behaviour.summaryBash}; ` : ""}echo "title ${round}" > ${run}/pr-title.txt && echo body > ${run}/pr-body.md${extra}`);
		}
		if (prompt.includes("# Agent: code reviewer")) {
			const lens = /Parallel review lens: ([a-z0-9_-]+)/.exec(prompt)?.[1];
			if (lens !== undefined) {
				const body = behaviour.reviewLens?.(lens, round) ?? "P3 ok: nothing blocking.\nVERDICT: PASS\n";
				return bash(`printf '%b' ${JSON.stringify(body)} > ${run}/review-${round}-${lens}.md`);
			}
			// Round 1 also leaves an inline comment with a one-click suggestion (and one malformed entry the factory drops).
			const inline = round === 1 ? JSON.stringify([{ path: "file.txt", line: 1, body: "🔴 issue (blocking): **x**\n\n```suggestion\nfix\n```" }, { path: "file.txt" }]) : "[]";
			const report = behaviour.reviewBody === undefined ? sidecar("review") : "";
			if (round === 1 && behaviour.reviewBody !== undefined) return bash(`${behaviour.reviewBash ? `${behaviour.reviewBash}; ` : ""}printf '%s' '${inline}' > ${run}/review-${round}.comments.json && printf '%b' ${JSON.stringify(behaviour.reviewBody)} > ${run}/review-${round}.md`);
			const verdict = round === 1 ? 'P1 x\nVERDICT: FIX\n' : 'VERDICT: PASS\n';
			return bash(`${behaviour.reviewBash ? `${behaviour.reviewBash}; ` : ""}printf '%s' '${inline}' > ${run}/review-${round}.comments.json && printf '${verdict}' > ${run}/review-${round}.md && ${report}true`);		}
		if (prompt.includes("# Agent: fixer")) {
			const fixTicket = /TICKET=(\S+)/.exec(prompt)?.[1] ?? "";
			const fixFile = typeof behaviour.coderCommit === "function" ? behaviour.coderCommit(fixTicket) : (behaviour.coderCommit ?? "file.txt");
			return bash(`mkdir -p "$(dirname ${fixFile})"; echo fix >> ${fixFile} && git add ${fixFile} && git commit -qm "fix" && ${sidecar("fix")}true`);
		}
		if (prompt.includes("# Agent: retro")) return bash(behaviour.retroScript ?? "true");
		if (prompt.includes("# Agent: intent")) {
			const verdict = behaviour.intentVerdict ?? "HOLDS";
			const n = Number(/intent-(\d+)\.md/.exec(prompt)?.[1] ?? "1");
			return write(`${run}/intent-${n}.md`, `${verdict === "HOLDS" ? "The spec still holds after the base move." : "The base changed the API this ticket relies on."}\nVERDICT: ${verdict}\n`);
		}
		if (prompt.includes("# Agent: integrate")) {
			return bash(behaviour.integrator ?? "git add -A && git commit --no-edit");
		}
		if (prompt.includes("# Agent: judge")) {
			if (behaviour.judgeRaw !== undefined) return write(`${run}/judge.json`, behaviour.judgeRaw);
			return write(`${run}/judge.json`, JSON.stringify({ score: 4, summary: "done", criteria: [{ id: "AC-1", text: "it works", status: "met", evidence: "ac1.test" }], spec_gaps: [], hallucinations: [], out_of_scope: [], prompt_suggestions: [{ agent: "code", problem: "thin tests", suggestion: "run the full suite before you commit" }] }));
		}
		return done(`unknown agent: ${prompt.slice(0, 80)}`);
	};
	faux.setResponses(Array.from({ length: 400 }, () => route));
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, faux };
}

export const lastAssistant = (messages: readonly Message[]) => text(messages.findLast((m) => m.role === "assistant") as AssistantMessage | undefined);
