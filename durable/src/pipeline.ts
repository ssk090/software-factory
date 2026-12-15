// The ticket pipeline as one durable task (examples 12-tasks, 13-recovery, 24-child-tasks): its
// stages are phases that each save a checkpoint. A restarted factory continues every
// ticket from its last checkpoint. Each agent step is a conversation owned by this task (examples
// 03-owned-conversations, 22-subagent-foreground, 23-subagent-background), created in the same commit
// as the checkpoint that records it, and its prompt is submitted with a request ID: a restart finds the
// same conversation and the same submission, and the agent continues mid-step.
//
//   start -> admit -> fetch -> worktree -> spec -> plan -> post-spec -> gate (you approve)
//   -> setup -> verify-base -> test -> code -> verify-code [-> code #2] -> docs -> runtime (UI) -> sync-base -> pr-summary
//   -> pr (backend PRs first, BACKEND_REPOS) -> review <-> fix -> pr-summary #2 -> judge -> report
//
// Effects outside the session are made safe to repeat: tracker statuses and pushes are idempotent,
// the PR is looked up before it is created, and comments are memoized before they are posted (a
// crash in between loses a comment rather than posting it twice).
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	configure,
	type JsonObject,
	defineExtension,
	defineTask,
	type ModelRef,
	ProviderDoc,
	type RunningTask,
	type TaskRuntime,
	type Tx,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { backendCache, type BackendPr, backendsDir, backendTree, commitsAhead, plannedRepos, prepareBackend, pushBackend, uncommitted } from "./backends.ts";
import type { Config } from "./config.ts";
import { budgetState, estimateTicket, ticketUsage } from "./budget.ts";
import { ClaimsDoc, extendClaims, findClaimConflicts, parseClaims, pathConflict, registerClaims, releaseClaims } from "./claims.ts";
import { writeTicketContext } from "./context.ts";
import { createContext7Extension } from "./context7.ts";
import { addDecisionOnce, type DecisionInput } from "./decisions.ts";
import { hasKnowledge } from "./knowledge.ts";
import { fetchMcpContext } from "./mcp.ts";
import { addEvent, type JudgeReport, type Revision, StepDoc, type StepRecord, type StepUsage, type Ticket, TicketDoc, type TicketEvent, TicketIndex } from "./docs.ts";
import { egressEnv, prepareEgress, removeEgress } from "./egress.ts";
import { containerName, type EnvFactory, ensureContainer, removeContainer } from "./env.ts";
import { branchName, cellEnv, currentBranch, type GitIdentity, freezeTests, git, gitOk, head, prepareWorktree, push, run, testsKept, writeGuardHooks } from "./git.ts";
import { writeIndexCatalog } from "./index/catalog.ts";
import { indexScope, loadIndexOptions } from "./index/options.ts";
import { scheduleIndexUpdate } from "./index/sync.ts";
import { phaseLabel } from "./lifecycle.ts";
import { learn, learnedVerify, learnVerify, readLessons } from "./lessons.ts";
import { mergeLensReviews } from "./reviews.ts";
import { escalateRoute, nearLimit, routeFor } from "./router.ts";
import { ownsPath, parseTaskGraph, shouldDecompose, validateTaskGraph } from "./subagents.ts";
import { handoffFile, handoffSummary, type Handoff, type HandoffRole, validateHandoff, validateHandoffValue } from "./handoffs.ts";
import { formatUnneeded, keptOnPurpose, notInPlan, unneededFiles } from "./scope.ts";
import { formatFindings, redact, scanBranch } from "./secrets.ts";
import { answersSection, parseQuestions } from "./answers.ts";
import { askingForChanges, resolveRisk, screenshotSection, withScreenshotSection, type RiskReport } from "./pr.ts";
import type { GitHost, InlineComment } from "./github.ts";
import { askJev, describe, startIndex } from "./jev.ts";
import { chain, family, type Lanes, modelName, parseModel, pickModel, plannedModels, withOverrides } from "./lanes.ts";
import { buildPrompt, hasRole, STEP_EXTENSIONS } from "./roles.ts";
import { steFaults, steRoles } from "./ste.ts";
import { usd } from "./throttle.ts";
import { seedWorktreeFromWarm } from "./warm.ts";
import { runFreshVerify } from "./verifier.ts";

import { TicketGone, type Tracker } from "./tracker.ts";

export type PipelineDeps = {
	readonly config: Config;
	readonly tracker: Tracker;
	readonly gitHost: GitHost;
	readonly lanes: Lanes;
	readonly models: Models;
	readonly envFor: EnvFactory;
	readonly identity: GitIdentity;
	readonly log: (line: string) => void;
	/** How often the gate checks for your approval (ms); the tracker is asked every 12th time. */
	readonly gatePollMs?: number;
	/** How often a queued ticket checks for a free slot (ms). */
	readonly admitPollMs?: number;
	/** Runtime override for AUTO_MERGE (ff auto-merge off turns it off without a restart). */
	readonly autoMerge?: () => boolean;
};

export type PipelineInput = {
	readonly ticketId: string;
	/** Wait for your approval of the spec before building. */
	readonly gate: boolean;
	/** Start with the build: the spec was approved in an earlier run. */
	readonly build: boolean;
	/** Start over: new worktree from the base branch, old outputs removed. */
	readonly fresh: boolean;
};

type Step = { role: string; round: number; attempt: number; conversationId: number; model: string; started: number; extra?: string };
type Phase =
	| "start" | "admit" | "fetch" | "models" | "worktree" | "triage" | "spec" | "plan" | "post-spec" | "gate" | "claims" | "setup" | "verify-base"
	| "test" | "subtasks" | "code" | "verify-code" | "docs" | "runtime" | "sync-base" | "pr-summary" | "pr" | "review" | "fix" | "push-fix" | "pr-summary-2" | "judge" | "report";
export type Checkpoint = {
	phase: Phase;
	/** The running agent step, or null between steps. */
	step: Step | null;
	/** HEAD when the phase's first attempt started: readers must leave it there. */
	stepHead: string | null;
	/** Review round (1-based) for review and fix; coder try for code (1 or 2). */
	round: number;
	fixed: boolean;
	verdict: "PASS" | "FIX" | null;
	baselineRed: boolean;
	frozen: Record<string, string>;
	/** Polls of a waiting phase (gate, admit): a waiting phase must commit a changed checkpoint. */
	polls: number;
	setupDone: boolean;
	freshDone: boolean;
	/** The coordinator is repairing a failure of this phase (its step is `coordinate-<n>`); the phase runs again after. */
	repair?: { n: number; phase: Phase; kind: string; resume?: Step | null } | null;
	/** Repairs so far in this run, per phase (MAX_REPAIRS each). */
	repairs?: Record<string, number>;
	/** Sequential sub-agent progress (task graph index and finished task ids). */
	subtasks?: { index: number; done: string[] };
	/** Parallel review lenses for the current round. */
	lensReviews?: { round: number; items: { lens: string; conversationId: number; model: string; done: boolean; error: string | null; name: string }[] } | null;
	/** The warm base key seeded into this ticket's worktree, so SETUP_CMD is skipped once. */
	warmSeed?: string | null;
	/** Schema retries used per step name (one per step). */
	handoffTries?: Record<string, number>;

};
export type PipelineResult = { outcome: "in_review" | "draft" | "waiting" | "needs_input" | "blocked"; pr: string | null; reason: string | null };

/** The phases in the order a run goes through them, with what each does (the dashboard's timeline). */
export const PHASES: readonly { phase: Phase; label: string }[] = [
	{ phase: "start", label: "Start" },
	{ phase: "admit", label: "Wait for a free slot" },
	{ phase: "fetch", label: "Fetch the ticket" },
	{ phase: "models", label: "Select models" },
	{ phase: "worktree", label: "Prepare the worktree" },
	{ phase: "triage", label: "Triage" },
	{ phase: "spec", label: "Write the spec" },
	{ phase: "plan", label: "Plan" },
	{ phase: "post-spec", label: "Post the spec" },
	{ phase: "gate", label: "Wait for your approval" },
	{ phase: "claims", label: "Claim files" },
	{ phase: "setup", label: "Set up (SETUP_CMD)" },
	{ phase: "verify-base", label: "Check the base branch" },
	{ phase: "test", label: "Write failing tests" },
	{ phase: "subtasks", label: "Sub-tasks" },
	{ phase: "code", label: "Write the code" },
	{ phase: "verify-code", label: "Verify the code" },
	{ phase: "docs", label: "Docs" },
	{ phase: "runtime", label: "Browser check" },
	{ phase: "sync-base", label: "Sync the base" },
	{ phase: "pr-summary", label: "PR summary" },
	{ phase: "pr", label: "Open the PR" },
	{ phase: "review", label: "Review" },
	{ phase: "fix", label: "Fix review findings" },
	{ phase: "push-fix", label: "Push the fixes" },
	{ phase: "pr-summary-2", label: "Update the PR summary" },
	{ phase: "judge", label: "Judge" },
	{ phase: "report", label: "Report" },
];
const label = (phase: string) => PHASES.find((p) => p.phase === phase)?.label ?? phase;

/** "2m 05s" */
export const duration = (ms: number) => {
	const s = Math.max(0, Math.round(ms / 1000));
	return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
};
type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
/** One step's model use (its conversation's pi.usage), summed over its models. */
export function sumUsage(state: { models: Record<string, UsageTotals> } | undefined): StepUsage | null {
	if (state === undefined) return null;
	const out: StepUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cost: 0 };
	for (const u of Object.values(state.models)) {
		out.input += u.input;
		out.output += u.output;
		out.cacheRead += u.cacheRead;
		out.cacheWrite += u.cacheWrite;
		out.tokens += u.totalTokens;
		out.cost += u.cost.total;
	}
	return out;
}
const usageText = (u: StepUsage | null) => (u === null || u.tokens === 0 ? "" : ` · ${u.tokens >= 1000 ? `${(u.tokens / 1000).toFixed(1)}k` : u.tokens} tokens · $${u.cost.toFixed(2)}`);

const initial = (): Checkpoint => ({
	phase: "start",
	step: null,
	stepHead: null,
	round: 1,
	fixed: false,
	verdict: null,
	baselineRed: false,
	frozen: {},
	polls: 0,
	setupDone: false,
	freshDone: false,
	repair: null,
	repairs: {},
	handoffTries: {},
});

/** Thrown inside a phase: the ticket is blocked with this reason (posted, status S_BLOCKED). */
class Blocked extends Error {}
/**
 * A failure a code change may fix (a check that fails on the branch, a refused push, a secret the
 * scan found): the coordinator gets it with `details`, then the phase runs again (MAX_REPAIRS).
 */
class Repairable extends Blocked {
	readonly kind: string;
	readonly details: string;
	constructor(kind: string, message: string, details: string) {
		super(message);
		this.kind = kind;
		this.details = details;
	}
}
/** A check that did not finish: killed by the system (out of memory) rather than failing. */
const KILLED = /\bSIGKILL\b|\bKilled\b|JavaScript heap out of memory|\bENOMEM\b|out of memory|exit code 137\b/i;

/** The reviewer's inline comments (RUN/review-N.comments.json): well-formed ones only, at most 10. */
async function inlineComments(file: string): Promise<InlineComment[]> {
	let data: unknown;
	try {
		data = JSON.parse(await readFile(file, "utf8"));
	} catch {
		return [];
	}
	if (!Array.isArray(data)) return [];
	const out: InlineComment[] = [];
	for (const c of data as Record<string, unknown>[]) {
		if (typeof c?.path !== "string" || !Number.isInteger(c.line) || (c.line as number) < 1 || typeof c.body !== "string" || c.body.trim() === "") continue;
		const start = Number.isInteger(c.start_line) && (c.start_line as number) >= 1 && (c.start_line as number) < (c.line as number) ? (c.start_line as number) : undefined;
		out.push({ path: c.path.replace(/^\.\//, ""), line: c.line as number, ...(start !== undefined ? { start_line: start } : {}), body: c.body });
	}
	return out.slice(0, 10);
}

const exists = (path: string) => stat(path).then(() => true, () => false);
const readText = (path: string) => readFile(path, "utf8").catch(() => "");
const lastLine = (text: string) => text.split("\n").map((l) => l.replace(/[ \t\r]+$/, "")).filter((l) => l !== "").at(-1) ?? "";
const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});

/** Files a step writes, cleared before the step starts (never when it continues after a restart). */
const OUTPUTS: Record<string, (round: number) => string[]> = {
	triage: () => ["triage.md"],
	spec: () => ["spec.md", "spec-report.json"],
	plan: () => ["plan.md", "plan-report.json", "claims.json", "task-graph.json"],
	test: () => ["test-report.json"],
	code: () => ["blocked.md", "code-report.json"],
	docs: () => ["docs-report.json"],

	"pr-summary": () => ["pr-title.txt", "pr-body.md"],
	review: (round) => [`review-${round}.md`, `review-${round}.comments.json`, "review-report.json"],
	fix: () => ["fix-report.json"],
	judge: () => ["judge.json"],
	coordinate: (round) => [`repair-${round}.md`, "blocked.md"],
};
/** Phases every run goes through before it continues where the last one stopped. */
const SETUP_PHASES = new Set<Phase>(["start", "admit", "fetch", "models", "worktree"]);
/** Everything a fresh run removes from the run folder. */
const RUN_OUTPUTS = [
	"triage.md", "spec.md", "plan.md", "claims.json", "task-graph.json", "tests.md", "test-changes.md", "blocked.md", "docs.md", "fix-notes.md", "pr-title.txt",
	"pr-body.md", "judge.json", "judge.txt", "verify-failed.md", "guard.log", "runtime.md", "test-red.log",
	"spec-report.json", "plan-report.json", "test-report.json", "code-report.json", "docs-report.json", "review-report.json", "fix-report.json",
];

/** A line that marks a P1 or P2 finding: a finding line, a heading, a table row, or a severity emoji. */
const BLOCKING = /^\s*(?:[|>]\s*|[-*+]\s|\d+\.\s|#+\s*)*(?:\*\*)?(?:🚨|🔴|🟡|P1\b|P2\b)/u;

const asText = (value: unknown) => (typeof value === "string" ? value : "");
const asList = (value: unknown): Record<string, unknown>[] =>
	Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null) : [];
const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** The judge's report with every list filled in, or null when it holds no score. */
function judgeReport(raw: unknown): JudgeReport | null {
	if (typeof raw !== "object" || raw === null) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.score !== "number") return null;
	return {
		score: r.score,
		summary: asText(r.summary),
		criteria: asList(r.criteria).map((c) => ({ id: asText(c.id), text: asText(c.text), status: asText(c.status), evidence: asText(c.evidence) })),
		specGaps: asStrings(r.spec_gaps),
		hallucinations: asList(r.hallucinations).map((h) => ({ claim: asText(h.claim), where: asText(h.where), why: asText(h.why) })),
		outOfScope: asStrings(r.out_of_scope),
		promptSuggestions: asList(r.prompt_suggestions).map((p) => ({ agent: asText(p.agent), problem: asText(p.problem), suggestion: asText(p.suggestion) })),
	};
}

export function createPipeline(deps: PipelineDeps) {
	const { config, tracker, gitHost, lanes, models } = deps;
	const label = (phase: string) => phaseLabel(config.lifecycle, phase);
	const stepExtensions = [...STEP_EXTENSIONS, createContext7Extension(config, deps.log)];
	const gatePollMs = deps.gatePollMs ?? 5000;
	// A waiting phase (the gate, a pause, the queue) sleeps until its next poll or until it is woken:
	// an approval, a continue or a free slot takes effect at once, not at the next poll.
	const wakers = new Map<string, Set<() => void>>();
	const wake = (ticketId?: string) => {
		for (const [id, set] of wakers) if (ticketId === undefined || id === ticketId) for (const done of [...set]) done();
	};
	const nap = (ms: number, signal: AbortSignal, ticketId: string) =>
		new Promise<void>((resolve) => {
			const set = wakers.get(ticketId) ?? new Set<() => void>();
			wakers.set(ticketId, set);
			const done = () => {
				clearTimeout(timer);
				set.delete(done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
			set.add(done);
		});
	const admitPollMs = deps.admitPollMs ?? 10_000;

	type R = TaskRuntime<PipelineInput, Checkpoint, PipelineResult, object>;
	type T = RunningTask<PipelineInput, Checkpoint, PipelineResult>;
	type Edit = (ticket: Ticket) => void;

	const editTicket = async (tx: Tx, id: string, edit: Edit) => {
		const ticket = (await tx.doc(TicketDoc, id, id)) as Ticket;
		edit(ticket);
		ticket.updated = Date.now();
	};
	/** Commit the next checkpoint (merged over the current one), with ticket changes, atomically. */
	const advance = (task: T, runtime: R, context: Context, next: Partial<Checkpoint>, edit?: Edit, decision?: { key: string; input: (ticket: Ticket) => Omit<DecisionInput, "ticket" | "run" | "phase"> }) =>
		runtime.commit(async (tx, current) => {
			const was = current.state.checkpoint;
			const checkpoint = { ...was, ...next };
			// A new phase starts without a step (and so does a new round of the same agent).
			const entering = checkpoint.phase !== was.phase || checkpoint.round !== was.round;
			if (entering) Object.assign(checkpoint, { step: null, stepHead: null });
			let snapshot = null as Ticket | null;
			await editTicket(tx, task.input.ticketId, (ticket) => {
				ticket.phase = checkpoint.phase;
				// Where a later run continues if this one is stopped or blocked.
				if (entering && !SETUP_PHASES.has(checkpoint.phase)) ticket.resume = { ...checkpoint, polls: 0 } as unknown as JsonObject;
				const rounds = checkpoint.round > 1 && (checkpoint.phase === "review" || checkpoint.phase === "fix" || checkpoint.phase === "code");
				if (entering) addEvent(ticket, { kind: "phase", text: `${label(checkpoint.phase)}${rounds ? ` (round ${checkpoint.round})` : ""}` });
				edit?.(ticket);
				snapshot = ticket;
			});
			if (decision !== undefined && snapshot !== null) {
				const snap = snapshot as Ticket;
				await addDecisionOnce(tx, { ticket: snap.id, run: snap.run, phase: snap.phase, ...decision.input(snap) }, decision.key);
			}
			return { status: "running", checkpoint };
		}, context);
	const finish = async (task: T, runtime: R, context: Context, result: PipelineResult, edit: Edit) => {
		// The ticket's sandbox container goes with its run (a later run makes a new one).
		const endedTicket = await ticketOf(task, runtime, context);
		const name = container(endedTicket);
		if (name !== null) await removeContainer(name);
		await removeEgress(config, endedTicket.cid);
		await runtime.commit(async (tx) => {
			releaseClaims(tx, await tx.doc(ClaimsDoc), task.input.ticketId);
			await editTicket(tx, task.input.ticketId, (ticket) => {
				edit(ticket);
				ticket.slot = null;
				ticket.paused = null;
				if (result.outcome === "in_review" || result.outcome === "draft") ticket.resume = null;
				const ended: Record<PipelineResult["outcome"], Pick<TicketEvent, "level" | "text">> = {
					in_review: { level: "info", text: `Done: PR ready for human review${result.pr ? ` (${result.pr})` : ""}` },
					draft: { level: "warn", text: "Done: the PR stays a draft, review findings remain" },
					waiting: { level: "info", text: "Waiting" },
					needs_input: { level: "warn", text: "Stopped: the spec has open questions" },
					blocked: { level: "error", text: `Blocked: ${result.reason ?? ""}` },
				};
				addEvent(ticket, { kind: "run", ...ended[result.outcome] });
			});
			return { status: "terminal", outcome: { status: "completed", result } };
		}, context);
		// The slot is free in the committed state now: a queued ticket looks at once, not at its next poll.
		wake();
	};

	const ticketOf = async (task: T, runtime: R, context: Context): Promise<Ticket> =>
		(await runtime.snapshot(TicketDoc, task.input.ticketId, context)) as Ticket;
	const paths = (ticket: Ticket) => ({ run: ticket.run!, worktree: ticket.worktree!, branch: ticket.branch! });
	const log = (ticket: Ticket, line: string) => deps.log(`${ticket.cid} ${line}`);
	const container = (ticket: Ticket) => containerName(config, ticket.cid);
	const cell = (ticket: Ticket) => ({
		...cellEnv({ cid: ticket.cid, slot: ticket.slot ?? 0, hooksDir: join(ticket.run!, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity: deps.identity }),
		...egressEnv(config.egress, config.dataDir),
	});

	/** Record an event on the ticket in a commit of its own (for effects outside the session). */
	const note = (runtime: R, context: Context, ticketId: string, event: Pick<TicketEvent, "kind" | "text"> & Partial<TicketEvent>) =>
		runtime.commit(async (tx) => {
			await editTicket(tx, ticketId, (t) => addEvent(t, event));
			return undefined;
		}, context);
	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

	/** Text the factory posts outside (PR, tracker): every secret it holds becomes [redacted], and the log says so. */
	const scrub = async (runtime: R, context: Context, ticket: Ticket, label: string, text: string): Promise<string> => {
		const out = redact(text);
		if (out.count > 0) await note(runtime, context, ticket.id, { kind: "guard", level: "warn", text: `Redacted ${out.count} possible secret(s) from ${label} before posting it` });
		return out.text;
	};
	/**
	 * Push the ticket's branch, with the guardrails: first the secret scan of everything the push would
	 * send (new lines, new files, commit messages), then git push, which runs the repo's pre-push hooks.
	 * Either failure goes to the coordinator.
	 */
	const pushSafely = async (ticket: Ticket, runtime: R, context: Context) => {
		const tracking = `refs/remotes/origin/${ticket.branch}`;
		const since = (await git(ticket.worktree!, "rev-parse", "-q", "--verify", tracking)).code === 0 ? tracking : `refs/remotes/origin/${config.base}`;
		// Only what the ticket needs: no build output, caches, logs or stray lockfile changes.
		const unneeded = await unneededFiles(ticket.worktree!, since, await keptOnPurpose(ticket.run!));
		if (unneeded.length > 0) {
			throw new Repairable("scope", `the push stopped: ${unneeded.length} file(s) the ticket does not need`, `SINCE=${since}\n\n${formatUnneeded(unneeded)}`);
		}
		const extra = await notInPlan(ticket.worktree!, since, ticket.run!);
		if (extra.length > 0) await note(runtime, context, ticket.id, { kind: "guard", level: "warn", text: `Pushed files the plan does not name: ${extra.slice(0, 12).join(", ")}${extra.length > 12 ? ` and ${extra.length - 12} more` : ""}` });
		const findings = await scanBranch(ticket.worktree!, since);
		if (findings.length > 0) {
			throw new Repairable("secrets", `the push stopped: the secret scan found ${findings.length} possible secret(s) in what it would send`, `SINCE=${since}\n\n${formatFindings(findings)}`);
		}
		// The repo's pre-push hook runs in the sandbox, where the dependencies were installed (their
		// native binaries are built for it, not for this machine). Then this machine pushes, without
		// running the hook again here.
		let verified = false;
		if (!config.prePush) {
			// PRE_PUSH=0: the hook is turned off for this factory; the push goes without it.
			await note(runtime, context, ticket.id, { kind: "hook", step: "pre-push", level: "warn", text: "Pre-push hook skipped (PRE_PUSH=0)" });
			verified = true;
		} else if (container(ticket) !== null) {
			const sha = await head(ticket.worktree!);
			const remote = (await git(ticket.worktree!, "rev-parse", "-q", "--verify", tracking)).stdout.trim() || "0".repeat(40);
			await writeFile(join(ticket.run!, "pre-push.stdin"), `refs/heads/${ticket.branch} ${sha} refs/heads/${ticket.branch} ${remote}\n`);
			const hook = [
				'dir=$(GIT_CONFIG_COUNT=0 git config core.hooksPath)',
				'[ -n "$dir" ] || dir="$(git rev-parse --git-common-dir)/hooks"',
				'case $dir in /*) ;; *) dir="$(git rev-parse --show-toplevel)/$dir" ;; esac',
				'[ -x "$dir/pre-push" ] || { echo "no pre-push hook"; exit 0; }',
				`"$dir/pre-push" origin ${JSON.stringify(config.originUrl || "origin")} < ${JSON.stringify(join(ticket.run!, "pre-push.stdin"))}`,
			].join("; ");
			const hookLog = join(ticket.run!, "pre-push.log");
			// Each run of the hook is a row on the timeline: its start, then how it ended (the dashboard pairs them).
			const runHook = async () => {
				const started = Date.now();
				await note(runtime, context, ticket.id, { kind: "hook", step: "pre-push", text: "Pre-push hook running in the sandbox (pre-push.log)" });
				const code = await exec(ticket, hook, "pre-push.log", context);
				const text = await readText(hookLog);
				const took = duration(Date.now() - started);
				const killed = code !== 0 && KILLED.test(text);
				await note(runtime, context, ticket.id, code === 0
					? { kind: "hook", step: "pre-push", text: lastLine(text) === "no pre-push hook" ? "The repo has no pre-push hook" : `Pre-push hook passed in ${took}` }
					: { kind: "hook", step: "pre-push", level: "error", text: killed ? `Pre-push hook was killed after ${took} (out of memory or SIGKILL)` : `Pre-push hook failed after ${took} (exit ${code})` });
				return { code, killed };
			};
			let { code, killed } = await runHook();
			// Killed (out of memory, SIGKILL) is no result: once more, then it is the sandbox's memory,
			// which the coordinator cannot fix on the branch.
			if (killed) ({ code, killed } = await runHook());
			if (code !== 0) {
				const tail = (await readText(hookLog)).split("\n").slice(-120).join("\n");
				if (killed) throw new Blocked(`the repo's pre-push hook was killed twice in the sandbox (out of memory or SIGKILL, pre-push.log): ${KILLED_HELP}`);
				throw new Repairable("push", "the repo's pre-push hook failed (it ran in the sandbox, see pre-push.log)", tail);
			}
			verified = true;
		}
		try {
			await push(ticket.worktree!, ticket.branch!, { verify: !verified });
		} catch (error) {
			throw new Repairable("push", verified ? `git push was refused by the remote (${config.prePush ? "the pre-push hook passed in the sandbox" : "the pre-push hook is off, PRE_PUSH=0"})` : "git push was refused (the repo's pre-push hooks, or the remote)", message(error));
		}
		return { hookPassed: config.prePush };
	};
	/** Files changed on the ticket branch vs the base branch. */
	const changedFiles = async (worktree: string): Promise<string[]> =>
		(await gitOk(worktree, "diff", "--name-only", `origin/${config.base}...HEAD`)).split("\n").map((f) => f.trim()).filter((f) => f !== "");
	/** The risk report: deterministic path rules plus RUN_DIR/pr-summary.json (missing/invalid fails safe high). */
	const riskOf = async (ticket: Ticket): Promise<RiskReport> => {
		const summaryText = await readText(join(ticket.run!, "pr-summary.json")).catch(() => "");
		return resolveRisk({ files: await changedFiles(ticket.worktree!), summaryText });
	};
	const riskSection = (risk: RiskReport): string => {
		const lines = ["", "## Risk", "", `Level: ${risk.level}`, ""];
		for (const r of risk.reasons.slice(0, 8)) lines.push(`- ${r}`);
		for (const u of risk.undo.slice(0, 4)) lines.push(`- If this is wrong: ${u}`);
		if (risk.apiChanges.length > 0) lines.push(`- API changes: ${risk.apiChanges.join("; ")}`);
		if (risk.thirdParty.length > 0) lines.push(`- Third-party impact: ${risk.thirdParty.join("; ")}`);
		lines.push("");
		return lines.join("\n");
	};
	const withRiskSection = (body: string, risk: RiskReport): string => {
		if (/^##\s+Risk\b/m.test(body)) return body;
		return `${body.trimEnd()}\n${riskSection(risk)}`;
	};
	const screenshotMissing = (ticket: Ticket): string | null => {
		if (ticket.runtime?.verdict === "PASS") return "Screenshots: missing (the runtime check passed without saving any screenshot). A missing screenshot is not a pass.";
		if (ticket.runtime?.verdict === "FAIL") return "Screenshots: not run (the runtime check failed). A missing screenshot is not a pass.";
		if (ticket.runtime?.verdict === "not run") return "Screenshots: not run (the runtime check ran no check). A missing screenshot is not a pass.";
		return "Screenshots: not run (the browser check did not run). A missing screenshot is not a pass.";
	};
	const prBodyWithScreenshots = (ticket: Ticket, body: string): string =>
		withScreenshotSection(body, screenshotSection(ticket.screenshotUrls ?? [], (ticket.screenshotUrls ?? []).length > 0 ? null : screenshotMissing(ticket)));

	/**
	 * Post a review on the PR: the review file as its body and the reviewer's inline comments at their
	 * lines. GitHub refuses the whole review when one line is outside the diff, so then the comments go
	 * into the body instead. Returns what the timeline says about it.
	 */
	const postReview = async (runtime: R, context: Context, ticket: Ticket, round: number, review: string, inline: InlineComment[]): Promise<string> => {
		const body = await scrub(runtime, context, ticket, `review ${round}`, review);
		const said = (e: unknown) => log(ticket, `review comment: ${message(e)}`);
		if (inline.length === 0) {
			await gitHost.comment(ticket.worktree!, ticket.pr!, body).catch(said);
			return "";
		}
		const comments: InlineComment[] = [];
		for (const c of inline) comments.push({ ...c, body: await scrub(runtime, context, ticket, `an inline comment on ${c.path}`, c.body) });
		const commit = await head(ticket.worktree!);
		const anchored = await gitHost.review(ticket.worktree!, ticket.pr!, commit, body, comments).then(() => null, (e: unknown) => message(e));
		if (anchored === null) return ` with ${comments.length} inline comment(s)`;
		log(ticket, `inline review comments refused (${anchored}): posted in the review body`);
		const listed = comments.map((c) => `**\`${c.path}:${c.start_line !== undefined ? `${c.start_line}-` : ""}${c.line}\`**\n\n${c.body}`).join("\n\n---\n\n");
		await gitHost.comment(ticket.worktree!, ticket.pr!, `${body}\n\n## Inline comments\n\n${listed}`).catch(said);
		return ` (GitHub refused the ${comments.length} inline comment(s), so they are in the review body)`;
	};

	/** A comment on the ticket, at most once per key (memo first: a crash loses it, never doubles it). */
	/** One comment on the PR (memoized like the tracker comments, so a retry does not post it twice). */
	const prCommentOnce = async (runtime: R, context: Context, ticket: Ticket, key: string, text: string) => {
		if (ticket.pr === null) return;
		if ((await runtime.memo<boolean>(`pr-comment:${key}`, context)) !== undefined) return;
		await runtime.memo(`pr-comment:${key}`, true, context);
		await gitHost.comment(ticket.worktree!, ticket.pr, await scrub(runtime, context, ticket, "a PR comment", text)).catch(() => undefined);
	};
	const commentOnce = async (runtime: R, context: Context, ticket: Ticket, key: string, text: string, always = false) => {
		if (!(always || config.trackerComments)) return;
		if ((await runtime.memo<boolean>(`comment:${key}`, context)) !== undefined) return;
		await runtime.memo(`comment:${key}`, true, context);
		const clean = await scrub(runtime, context, ticket, "a ticket comment", text);
		const failed = await tracker.comment(ticket.id, clean.slice(0, 30_000)).then(() => null, (error: unknown) => message(error));
		if (failed !== null) log(ticket, `comment failed: ${failed}`);
		const first = text.split("\n")[0]!.slice(0, 120);
		await note(runtime, context, ticket.id, failed === null ? { kind: "tracker", text: `Comment posted on the ticket: ${first}` } : { kind: "tracker", level: "warn", text: `Comment failed: ${failed}` });
	};
	/** A run-folder file attached to the ticket as `<ticket>-<file>`, once per run (memo first, as comments). Best effort. */
	const attachOnce = async (runtime: R, context: Context, ticket: Ticket, file: string, content: string, version = "") => {
		if (!config.trackerAttach || content.trim() === "") return;
		const key = `attach:${file}${version ? `:${version}` : ""}`;
		if ((await runtime.memo<boolean>(key, context)) !== undefined) return;
		await runtime.memo(key, true, context);
		const name = `${ticket.cid}-${file}`;
		const clean = await scrub(runtime, context, ticket, name, content);
		const failed = await tracker.attach(ticket.id, name, clean).then(() => null, (error: unknown) => message(error));
		if (failed !== null) log(ticket, `attach ${name} failed: ${failed}`);
		await note(runtime, context, ticket.id, failed === null ? { kind: "tracker", text: `Attached ${name} to the ticket` } : { kind: "tracker", level: "warn", text: `Attaching ${name} failed: ${failed}` });
	};
	const setStatus = async (runtime: R, context: Context, ticket: Ticket, status: string) => {
		const failed = await tracker.setStatus(ticket.id, status).then(() => null, (error: unknown) => message(error));
		if (failed !== null) log(ticket, `status ${status} failed: ${failed}`);
		await note(runtime, context, ticket.id, failed === null ? { kind: "tracker", text: `Ticket status: ${status}` } : { kind: "tracker", level: "warn", text: `Ticket status ${status} failed: ${failed}` });
	};

	/** Run a command in the ticket's environment (its container in docker mode); output to RUN/<logName>. */
	const exec = async (ticket: Ticket, command: string, logName: string, context: Context, cwd = ticket.worktree!): Promise<number> => {
		const env = deps.envFor({ worktree: ticket.worktree!, run: ticket.run!, cell: cell(ticket), container: container(ticket) });
		const file = join(ticket.run!, logName);
		await writeFile(file, "");
		let pending = Promise.resolve();
		const result = await env.exec(command, {
			cwd,
			timeout: Math.max(1, Math.round(config.agentTimeoutMs / 1000)),
			onOutput: (text) => {
				pending = pending.then(() => appendFile(file, text));
			},
		}, context);
		await pending;
		if (!result.ok) {
			await appendFile(file, `\n[factory] ${result.error.code}: ${result.error.message}\n`);
			return 124;
		}
		return result.value.exitCode;
	};

	/**
	 * verify <round>: the factory runs VERIFY_CMD itself and does not take an agent's word. Round 1 is
	 * the untouched base branch. When that already fails, the gate only reports.
	 */
	const verify = async (ticket: Ticket, round: number, baselineRed: boolean, context: Context, logName = `verify-${round}.log`, retry = 0, fresh = false): Promise<{ ok: boolean; killed: boolean; tail: string; retried: boolean; ms: number; freshLog: string | null }> => {
		if (!config.verifyCmd) return { ok: true, killed: false, tail: "", retried: false, ms: 0, freshLog: null };
		const freshLog = fresh ? (round === 0 ? "verify-fresh-sync.log" : `verify-fresh-${round}.log`) : null;
		const runOnce = async () => {
			const started = Date.now();
			if (!fresh || freshLog === null) {
				const code = await exec(ticket, await verifyCommand(), logName, context);
				const text = await readText(join(ticket.run!, logName));
				const tailText = text.split("\n").slice(-120).join("\n");
				// Killed (out of memory, SIGKILL) is no result at all: never a red base, and not the code's fault.
				return { code, text, tail: tailText, killed: code !== 0 && KILLED.test(tailText), ms: Date.now() - started };
			}
			const result = await runFreshVerify({ config, ticket, round, command: await verifyCommand(), context, identity: deps.identity, logName: freshLog });
			if (result.setupFailed) throw new Blocked(`fresh verifier SETUP_CMD failed (exit ${result.code}, ${result.setupLog ?? freshLog}): ${result.tail.slice(0, 500)}`);
			const text = await readText(join(ticket.run!, freshLog));
			// Keep the usual verify-N.log name as the copy the pipeline and reviewer read.
			await writeFile(join(ticket.run!, logName), text);
			return { code: result.code, text, tail: result.tail, killed: result.killed, ms: result.ms };
		};
		let result = await runOnce();
		let retried = false;
		let totalMs = result.ms;
		// A check that fails once and passes on a retry is flaky: it must not send the coder back, and the
		// coordinator hears only about the failures that stay. A killed run has no result, so no retry.
		if (result.code !== 0 && !result.killed && retry > 0) {
			retried = true;
			const first = result;
			result = await runOnce();
			totalMs += result.ms;
			const head = `[factory] VERIFY_CMD failed once (exit ${first.code}). Its last lines:\n${first.text.split("\n").slice(-60).join("\n")}\n\n[factory] the retry:\n`;
			await writeFile(join(ticket.run!, logName), `${head}${result.text}`);
			result.tail = (await readText(join(ticket.run!, logName))).split("\n").slice(-120).join("\n");
		}
		const ok = result.code === 0;
		const failed = join(ticket.run!, "verify-failed.md");
		// The branch's failure is always a file, even when the base already fails: the reviewer must see
		// what this ticket broke, next to the failure that was there before it.
		if (ok || result.killed || round === 1) await rm(failed, { force: true });
		else {
			const fenced = (text: string) => `\`\`\`\n${text}\n\`\`\``;
			const base = baselineRed ? (await readText(join(ticket.run!, "verify-1.log"))).split("\n").slice(-80).join("\n").trim() : "";
			const lines = [
				`The factory ran VERIFY_CMD (${config.verifyCmd}) on HEAD ${(await head(ticket.worktree!)).slice(0, 12)} and it failed (exit ${result.code}). Last lines:`,
				"",
				fenced(result.tail.split("\n").slice(-80).join("\n")),
			];
			if (baselineRed) lines.push("", `The same command also fails on ${config.base} before this ticket (verify-1.log). A failure that ${config.base} does not have, such as a new failing test or a new type error, is this ticket's bug: the reviewer counts it as a P1. Last lines on ${config.base}:`, "", base === "" ? "(no output)" : fenced(base));
			await writeFile(failed, `${lines.join("\n")}\n`);
		}
		return { ok, killed: result.killed, tail: result.tail, retried, ms: totalMs, freshLog };
	};
	const KILLED_HELP = `give the sandbox more memory (SANDBOX_ARGS="--memory 8g", and Docker's own memory limit) or lower the check's parallelism, then Run again`;
	/** VERIFY_CMD, or the way to run it that the coordinator found fits this machine. */
	const verifyCommand = async () => (await learnedVerify(config.stateDir, config.verifyCmd)) ?? config.verifyCmd;
	/** The coordinator can still take a failure of this phase. */
	const canRepair = async (task: T, phase: Phase) => config.maxRepairs > 0 && ((task.state.checkpoint.repairs ?? {})[phase] ?? 0) < config.maxRepairs && (await hasRole(config.here, "coordinate"));

	/**
	 * Start the next attempt of a step: pick its model (the first usable one in the role's lane that
	 * has not failed this step), clear its outputs, and create its conversation in the same commit
	 * that records it in the checkpoint. Throws Blocked when no model is left.
	 */
	const startStep = async (task: T, runtime: R, context: Context, role: string, round: number, extra = ""): Promise<void> => {
		const cp = task.state.checkpoint;
		const ticket = await ticketOf(task, runtime, context);
		const { run, worktree } = paths(ticket);
		// The code the run generated so far reaches the index before the next agent looks for it:
		// the ticket's own index (seeded from the repo's once, so only its changes are embedded).
		if (config.indexAuto) {
			const options = { ...loadIndexOptions(process.env, config.indexDir), scope: indexScope(ticket.cid) };
			scheduleIndexUpdate(options, worktree, (line) => log(ticket, line), { seedRoot: config.repo });
		}
		const earlier = ticket.steps.filter((s) => s.role === role && s.round === round);
		const attempt = earlier.length + 1;
		const coder = ticket.steps.findLast((s) => s.role === "code" && s.status === "done");
		const reviewer = ticket.steps.findLast((s) => s.role === "review" && s.status === "done");
		// The reviewer stays off the coder's family, and the judge stays off the reviewer's: the judge
		// does not grade the work of the model that just reviewed it.
		const avoid = role === "judge" ? (reviewer ? family(parseModel(reviewer.model)!) : coder ? family(parseModel(coder.model)!) : null)
			: role === "review" && coder ? family(parseModel(coder.model)!) : null;
		// A model that failed this step in this run is skipped; a later run tries it again.
		const failed = new Set(earlier.filter((s) => s.status === "failed" && s.taskId === task.id).map((s) => s.model));
		const skip = (m: ModelRef) => (failed.has(modelName(m)) ? "failed earlier in this step" : nearLimit(m.provider, config.tiers) ? "provider near subscription limit" : null);
		// Your model for this role on this ticket comes first. Else route by task type, Jev complexity,
		// consequence, plan size, repos, AC count and round.
		const plan = await readText(join(run, "plan.md"));
		const spec = await readText(join(run, "spec.md"));
		const files = new Set([...plan.matchAll(/(?:^|[\s`])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]+)(?:`|\b)/g)].map((m) => m[1]!)).size;
		const acs = [...spec.matchAll(/^\s*(?:[-*]\s*)?(AC-\d+)\b/gim)].length;
		const repos = Math.max(1, new Set([...plan.matchAll(/^Repos:\s*(.+)$/gim)].flatMap((m) => m[1]!.split(",").map((x) => x.trim().split(/\s+/)[0]!)).filter(Boolean)).size);
		const routed = routeFor(config.tiers, { role, jevComplexity: ticket.route?.complexity ?? null, consequence: ticket.route?.consequence ?? null, files, repos, acs, round });
		const own = ticket.models?.[role] !== undefined;
		const route = { lanes: withOverrides(lanes, ticket.models), models, role, attempt: 1, skip, start: own ? 0 : (ticket.route === null || ticket.route === undefined ? 0 : routed.start) };
		let { model, skipped } = await pickModel({ ...route, avoidFamily: avoid });
		if (model === null && avoid !== null) {
			// No other model family has a login: a reviewer of the coder's family beats no review.
			const same = await pickModel({ ...route, avoidFamily: null });
			if (same.model !== null) {
				model = same.model;
				skipped = [...skipped, `no other model family has a login, so ${modelName(same.model)} reviews code of its own family (${avoid})`];
				log(ticket, `${role}-${round}: ${skipped.at(-1)}`);
			}
		}
		if (skipped.length > 0) {
			await appendFile(join(run, "route.log"), `${new Date().toISOString()} ${role}-${round}-${attempt}: ${skipped.join("; ")}\n`);
			await note(runtime, context, ticket.id, { kind: "step", level: "warn", step: `${role}-${round}-${attempt}`, text: `Models skipped: ${skipped.join("; ")}` });
		}
		await appendFile(join(run, "route.log"), `${new Date().toISOString()} ${role}-${round}-${attempt}: tier ${own ? "override" : routed.tier} task ${routed.taskType} start ${route.start} (${routed.reason})\n`);
		if (model === null) throw new Blocked(`no model left for the ${role} agent: every model in its lane failed or has no login (see route.log)`);
		// A new attempt starts clean: its old outputs go, so a missing output is this attempt's fault.
		for (const file of OUTPUTS[role]?.(round) ?? []) await rm(join(run, file), { force: true });
		const now = await head(worktree);
		const stepHead = cp.stepHead ?? now;
		const name = `${role}-${round}-${attempt}`;
		await runtime.commit(async (tx, current) => {
			const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
			await configure(tx, conversation.id, { model, cwd: worktree, extensions: stepExtensions, tools: null, modelTools: null });
			Object.assign(await tx.doc(StepDoc, conversation.id), { ticketId: ticket.id, name, role, worktree, run, slot: ticket.slot ?? 0 });
			// The provider session id the step's requests carry: the throttle holds a paused ticket's requests by it.
			const { sessionId } = await tx.doc(ProviderDoc, conversation.id);
			const record: StepRecord = {
				name, role, round, attempt, model: modelName(model), conversationId: conversation.id, taskId: task.id,
				status: "running", started: Date.now(), ended: null, error: null, sessionId, pausedMs: 0, usage: null, headBefore: now,
				lane: chain(withOverrides(lanes, ticket.models), role).map(modelName),
			};
			await editTicket(tx, ticket.id, (t) => {
				t.steps.push(record);
				addEvent(t, { kind: "step", step: name, text: `${name} started on ${modelName(model)}` });
			});
			const step: Step = { role, round, attempt, conversationId: conversation.id, model: modelName(model), started: record.started, ...(extra !== "" ? { extra } : {}) };
			return { status: "running", checkpoint: { ...current.state.checkpoint, step, stepHead } };
		}, context);
		log(ticket, `${name} on ${modelName(model)}`);
	};

	/**
	 * Submit the recorded step's prompt under its request ID and wait for the answer. After a restart
	 * the same request ID finds the same submission, so the agent continues where it stopped.
	 * AGENT_TIMEOUT bounds the step: the conversation is stopped and the attempt fails.
	 */
	const awaitStep = async (task: T, runtime: R, context: Context, step: Step): Promise<boolean> => {
		const ticket = await ticketOf(task, runtime, context);
		const { run, worktree, branch } = paths(ticket);
		const name = `${step.role}-${step.round}-${step.attempt}`;
		const handle = await runtime.conversation(step.conversationId as ConversationId, context);
		if (handle === undefined) throw new Blocked(`the conversation of step ${name} is gone`);
		const builtPrompt = await buildPrompt({
			here: config.here, role: step.role, round: step.round, cid: ticket.cid, branch, base: config.base, run, worktree, pr: ticket.pr,
			verifyCmd: config.verifyCmd, portBase: config.cellPortStart + (ticket.slot ?? 0) * config.cellPortSpan,
			portSpan: config.cellPortSpan, repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath,
			lessons: await readLessons(config.stateDir, step.role),
			index: config.indexAuto,
			knowledge: await hasKnowledge(config.indexDir),
			mcp: config.mcp.enabled && config.mcp.servers.length > 0,
			backends: await backendsOf(ticket),
			backendBase: config.backendBase,
			repos: config.repos,
			context: config.repos.length > 0,
			attachments: ticket.attachments ?? [],
			context7: config.context7,

			log: (line) => log(ticket, line),
		});
		const { skills } = builtPrompt;
		const prompt = `${builtPrompt.prompt}${answersSection(ticket.answers ?? [], ticket.questions ?? [])}`;
		const fullPrompt = step.extra === undefined ? prompt : `${prompt}\n\n${step.extra}`;
		// What the step got, for the scoreboard: a prompt or model change is then a different attempt.
		const promptHash = createHash("sha256").update(fullPrompt).digest("hex").slice(0, 12);
		await runtime.commit(async (tx) => {
			let laneNames: string[] = [];
			await editTicket(tx, ticket.id, (t) => {
				const record = t.steps.find((s) => s.name === name);
				if (record !== undefined) Object.assign(record, { promptHash, skills });
				laneNames = record?.lane ?? [];
			});
			await addDecisionOnce(tx, { ticket: ticket.id, run: ticket.run, step: name, phase: ticket.phase, actor: `agent:${step.role}`, kind: "model", decision: step.model, summary: `${name} on ${step.model} (${promptHash})`, evidence: { file: `steps/${name}` }, model: step.model, promptHash, skills, lane: laneNames }, `model:${ticket.id}:${name}`);
			return undefined;
		}, context);
		const submission = await handle.submit({ type: "input", content: fullPrompt, requestId: `step:${name}` }, context);
		// AGENT_TIMEOUT counts the step's own time: time the ticket spent paused moves the deadline.
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let watching = true;
		const deadline = async () => {
			const t = await ticketOf(task, runtime, context);
			const record = t.steps.find((s) => s.name === name);
			return step.started + config.agentTimeoutMs + (record?.pausedMs ?? 0) + (t.paused ? Date.now() - t.paused.at : 0);
		};
		const watch = (ms: number) => {
			timer = setTimeout(async () => {
				if (!watching) return;
				const left = (await deadline().catch(() => Date.now() + 30_000)) - Date.now();
				if (!watching) return;
				if (left > 0) return watch(Math.min(left, 30_000));
				timedOut = true;
				void handle.abort(context).catch(() => undefined);
			}, ms);
		};
		watch(Math.max(1000, Math.min((await deadline()) - Date.now(), 30_000)));
		let settled;
		try {
			settled = await submission.wait(context);
		} finally {
			watching = false;
			clearTimeout(timer);
		}
		const ok = settled.status === "done";
		const error = ok ? null : timedOut ? `timed out after ${Math.round(config.agentTimeoutMs / 1000)}s` : (settled.reason ?? "failed");
		if (!ok) log(ticket, `${name} on ${step.model} failed: ${error}`);
		const usage = sumUsage(await runtime.snapshot(UsageDoc, step.conversationId as ConversationId, context).catch(() => undefined));
		const headAfter = await head(worktree).catch(() => undefined);
		await runtime.commit(async (tx) => {
			await editTicket(tx, ticket.id, (t) => {
				const record = t.steps.find((s) => s.name === name);
				if (record === undefined || record.status !== "running") return;
				Object.assign(record, { status: ok ? "done" : "failed", ended: Date.now(), error, usage, ...(headAfter ? { headAfter } : {}) });
				const took = duration(Date.now() - record.started - (record.pausedMs ?? 0));
				addEvent(t, ok
					? { kind: "step", step: name, text: `${name} done in ${took}${usageText(usage)}` }
					: { kind: "step", step: name, level: "error", text: `${name} failed after ${took}: ${error}${usageText(usage)}` });
			});
			return undefined;
		}, context);
		return ok;
	};

	/**
	 * The phase's agent step. Returns true once it answered: the phase then checks its outputs and
	 * moves on. Returns false after starting an attempt (the first, or the next after a failure): the
	 * phase runs again from that checkpoint and waits for it.
	 */
	const runAgent = async (task: T, runtime: R, context: Context, role: string, round: number, extra = ""): Promise<boolean> => {
		const step = task.state.checkpoint.step;
		if (step !== null && step.role === role && step.round === round && (await awaitStep(task, runtime, context, step))) return true;
		await startStep(task, runtime, context, role, round, extra);
		return false;
	};

	/**
	 * Send `content` to a step's conversation (one that already answered) and wait for the answer.
	 * The request ID makes it safe to repeat: after a restart the same submission is found.
	 */
	const ask = async (runtime: R, context: Context, conversationId: number, content: string, requestId: string): Promise<string | null> => {
		const handle = await runtime.conversation(conversationId as ConversationId, context);
		if (handle === undefined) return "its conversation is gone";
		const submission = await handle.submit({ type: "input", content, requestId }, context);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
		const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
		if (settled === "timeout") {
			await handle.abort(context).catch(() => undefined);
			return `timed out after ${Math.round(config.agentTimeoutMs / 1000)}s`;
		}
		return settled.status === "done" ? null : (settled.reason ?? "failed");
	};
	/** A step's usage again (its conversation answered more since it ended). */
	const refreshUsage = async (runtime: R, context: Context, ticketId: string, step: StepRecord) => {
		const usage = sumUsage(await runtime.snapshot(UsageDoc, step.conversationId as ConversationId, context).catch(() => undefined));
		await runtime.commit(async (tx) => {
			await editTicket(tx, ticketId, (t) => {
				const record = t.steps.find((s) => s.name === step.name);
				if (record) record.usage = usage;
			});
			return undefined;
		}, context);
	};
	/**
	 * Simplified Technical English: lint a file a role in STE_ROLES wrote. Hard faults go back to its
	 * author once (a write through bash is not gated by the hook); what still fails is logged, not blocked.
	 */
	const steCheck = async (runtime: R, context: Context, ticket: Ticket, file: string, step: StepRecord, tag: string) => {
		if (!steRoles().has(step.role)) return;
		const path = join(ticket.run!, file);
		let faults = steFaults(path, await readText(path));
		if (faults.hard === 0) return;
		await note(runtime, context, ticket.id, { kind: "ste", level: "warn", step: step.name, text: `${file} breaks ${faults.hard} Simplified Technical English rule(s): ${step.name} fixes them` });
		const failed = await ask(runtime, context, step.conversationId, `${faults.reason}\n\nThe factory checked RUN_DIR/${file}. Rewrite the sentences named above in RUN_DIR/${file}, with the write or edit tool. Keep the meaning. Change nothing else. Reply with one short line.`, `ste:${tag}`);
		faults = steFaults(path, await readText(path));
		await note(runtime, context, ticket.id, faults.hard === 0
			? { kind: "ste", step: step.name, text: `${file} now follows Simplified Technical English` }
			: { kind: "ste", level: "warn", step: step.name, text: `${file} still breaks ${faults.hard} rule(s)${failed ? ` (${failed})` : ""}: see the log of ${step.name}` });
	};
	const latestDone = (ticket: Ticket, role: string) => ticket.steps.findLast((s) => s.role === role && s.status === "done");
	const stepFor = (ticket: Ticket, role: string, round: number) => ticket.steps.findLast((s) => s.role === role && s.round === round && s.status === "done");
	/** The validated handoff of a role's latest finished step (from the ticket), or null. */
	const latestHandoff = (ticket: Ticket, role: HandoffRole): Handoff | null => {
		const step = ticket.steps.findLast((s) => s.role === role && s.status === "done");
		const value = step ? ticket.handoffs?.[step.name] : undefined;
		return value === undefined ? null : (value as Handoff);
	};
	/** Repos the plan names, from its validated handoff when there is one. */
	const plannedReposOf = async (ticket: Ticket) => {
		const plan = latestHandoff(ticket, "plan");
		const repos = plan?.repos;
		return Array.isArray(repos) ? repos.filter((r): r is string => typeof r === "string") : plannedRepos(await readText(join(ticket.run!, "plan.md")));
	};
	/**
	 * An older run's report, parsed from its Markdown, when the sidecar JSON is absent. The schemas
	 * stay enforced; a role with no old report file (code, fix) has no fallback.
	 */
	const legacyHandoff = async (role: HandoffRole, ticket: Ticket, round: number): Promise<unknown | null> => {
		const file = (name: string) => readText(join(ticket.run!, name));
		switch (role) {
			case "spec": {
				const spec = await file("spec.md");
				if (spec.trim() === "") return null;
				const acIds = [...new Set([...spec.matchAll(/^\s*(?:[-*]\s*)?(AC-\d+)\b/gim)].map((m) => m[1]!.toUpperCase()))];
				const repos = [...new Set([...spec.matchAll(/`([a-z0-9][a-z0-9._-]*)`/gi)].map((m) => m[1]!))].filter((r) => config.repos.some((x) => x.name === r) || config.backends.some((b) => b.name === r));
				return { status: lastLine(spec) === "STATUS: NEEDS_INPUT" ? "NEEDS_INPUT" : "READY", repos, acIds };
			}
			case "plan": {
				const plan = await file("plan.md");
				if (plan.trim() === "") return null;
				return { files: [], tests: [], repos: plannedRepos(plan), testCmd: planTestCmd(plan) };
			}
			case "test": {
				const tests = await file("tests.md");
				if (tests.trim() === "") return null;
				return { status: "READY", summary: tests.split("\n").find((l) => l.trim() !== "")?.trim().slice(0, 240) ?? "tests written", tests: [] };
			}
			case "docs": {
				const docs = await file("docs.md");
				if (docs.trim() === "") return null;
				const none = /^No docs change needed/im.test(docs.trim());
				const names = [...docs.matchAll(/(?:^|[\s`])((?:docs?|README|CHANGELOG)[\w./-]*\.(?:md|txt|rst))/gim)].map((m) => m[1]!);
				return { status: none ? "NONE" : "UPDATED", summary: docs.split("\n").find((l) => l.trim() !== "")?.trim().slice(0, 240) ?? "", filesChanged: [...new Set(names)] };
			}
			case "review": {
				const review = await file(`review-${round}.md`);
				if (review.trim() === "") return null;
				const declared = /^VERDICT: (PASS|FIX)$/.exec(lastLine(review))?.[1] ?? null;
				const blocking = review.split("\n").find((l) => BLOCKING.test(l))?.trim() ?? null;
				return { verdict: declared === "PASS" && blocking === null ? "PASS" : "FIX", findings: blocking === null ? [] : [{ severity: "P1", text: blocking.slice(0, 500) }], comments: await inlineComments(join(ticket.run!, `review-${round}.comments.json`)) };
			}
			case "fix": {
				const notes = await file("fix-notes.md");
				if (notes.trim() === "") return null;
				return { status: "FIXED", summary: notes.split("\n").find((l) => l.trim() !== "")?.trim().slice(0, 240) ?? "", filesChanged: [] };
			}
			default:
				return null;
		}
	};
	/** Record a validated handoff on the ticket, once per step, and show it on the timeline. */
	const recordHandoff = async (runtime: R, context: Context, ticket: Ticket, role: HandoffRole, step: StepRecord, value: Handoff) => {
		const summary = handoffSummary(role, value);
		await runtime.commit(async (tx) => {
			await editTicket(tx, ticket.id, (t) => {
				t.handoffs ??= {};
				const handoffs = t.handoffs;
				if (handoffs[step.name] !== undefined) return;
				handoffs[step.name] = value as JsonObject;
				addEvent(t, { kind: "handoff", step: step.name, text: `${role} handoff: ${summary}`.slice(0, 400) });
			});
			return undefined;
		}, context);
	};
	/**
	 * Validate a step's sidecar report before the phase advances. A missing sidecar falls back to
	 * the old Markdown parser; an invalid report goes back to the same agent once with the exact
	 * fault list, then blocks the ticket with the field names.
	 */
	const requireHandoff = async (task: T, runtime: R, context: Context, role: HandoffRole, round: number, step: StepRecord): Promise<Handoff> => {
		const ticket = await ticketOf(task, runtime, context);
		const file = handoffFile(role);
		const check = async () => {
			const text = await readText(join(ticket.run!, file));
			if (text.trim() !== "") return validateHandoff(role, text, file);
			const legacy = await legacyHandoff(role, ticket, round);
			return legacy === null ? { ok: false as const, faults: [`${file} is missing`] } : validateHandoffValue(role, legacy, file);
		};
		let result = await check();
		if (result.ok) {
			await recordHandoff(runtime, context, ticket, role, step, result.value);
			return result.value;
		}
		const tries = task.state.checkpoint.handoffTries?.[step.name] ?? 0;
		if (tries >= 1) throw new Blocked(`${role} report is not valid (${file}): ${result.faults.join("; ")}`);
		await runtime.commit(async (_tx, current) => ({
			status: "running",
			checkpoint: { ...current.state.checkpoint, handoffTries: { ...(current.state.checkpoint.handoffTries ?? {}), [step.name]: tries + 1 } },
		}), context);
		await note(runtime, context, ticket.id, { kind: "handoff", level: "warn", step: step.name, text: `${step.name}: ${file} has schema faults, so the agent fixes it once: ${result.faults.join("; ")}`.slice(0, 500) });
		const failed = await ask(runtime, context, step.conversationId, `The factory checked RUN_DIR/${file} against its schema and found these faults:\n- ${result.faults.join("\n- ")}\n\nRewrite RUN_DIR/${file} with the write tool: valid JSON only, with the fields your instructions name. Change nothing else. Reply with one short line.`, `handoff:${step.name}`);
		if (failed !== null) throw new Blocked(`${role} report is not valid (${file}): ${result.faults.join("; ")} (the retry failed: ${failed})`);
		await refreshUsage(runtime, context, ticket.id, step);
		result = await check();
		if (!result.ok) throw new Blocked(`${role} report is not valid (${file}): ${result.faults.join("; ")}`);
		await recordHandoff(runtime, context, ticket, role, step, result.value);
		return result.value;
	};
	/**
	 * Ask the agent that wrote a file to change it, in its own conversation, and lint its prose.
	 * Returns the failure, or null when the file changed.
	 */
	const reviseFile = async (runtime: R, context: Context, ticket: Ticket, file: "spec.md" | "plan.md", prompt: string, tag: string): Promise<string | null> => {
		const step = latestDone(ticket, file === "spec.md" ? "spec" : "plan");
		if (step === undefined) return `no ${file === "spec.md" ? "spec writer" : "planner"} step to ask`;
		const failed = await ask(runtime, context, step.conversationId, prompt, tag);
		await refreshUsage(runtime, context, ticket.id, step);
		if (failed !== null) return `${step.name}: ${failed}`;
		await steCheck(runtime, context, ticket, file, step, tag);
		return null;
	};
	/** A change you asked for at the gate: the spec writer (or the planner) makes it; a spec change then goes to the planner. */
	const revise = async (task: T, runtime: R, context: Context, ticket: Ticket, rev: Revision) => {
		const mark = (change: (r: Revision, t: Ticket) => void) =>
			runtime.commit(async (tx) => {
				await editTicket(tx, ticket.id, (t) => {
					const r = t.revisions?.find((x) => x.id === rev.id);
					if (r) change(r, t);
				});
				return undefined;
			}, context);
		if (rev.status === "queued") await mark((r, t) => {
			r.status = "running";
			addEvent(t, { kind: "gate", text: `Revising ${rev.file}: ${rev.comment.slice(0, 200)}` });
		});
		const before = await head(ticket.worktree!);
		const files: ("spec.md" | "plan.md")[] = rev.file === "spec.md" ? ["spec.md", "plan.md"] : ["plan.md"];
		const quote = rev.quote.trim() ? `The part they selected:\n${rev.quote.trim().split("\n").map((l) => `> ${l}`).join("\n")}\n\n` : "";
		let error: string | null = null;
		for (const file of files) {
			const prompt = file === rev.file
				? `A person reviewing ${file} before they approve it asks for a change.\n\n${quote}Their request:\n${rev.comment.trim()}\n\nUpdate RUN_DIR/${file} with the write or edit tool: make this change, and keep the rest unless the change needs more. Keep the format your first instructions give (also the Diagram section${file === "spec.md" ? " and the last STATUS line" : ""}). Reply with one short line that says what you changed.`
				: `The spec changed (RUN_DIR/spec.md). The change they asked for: ${rev.comment.trim()}\n\nRead spec.md again and update RUN_DIR/plan.md so it matches it: the tests and files for new or changed acceptance criteria, and the Diagram. Change nothing else. Reply with one short line.`;
			error = await reviseFile(runtime, context, ticket, file, prompt, `revise:${rev.id}:${file}`);
			if (error !== null) break;
		}
		if (error === null && (await head(ticket.worktree!)) !== before) error = "an agent committed to the branch, but it may only read";
		await mark((r, t) => {
			Object.assign(r, { status: error === null ? "done" : "failed", ended: Date.now(), error });
			addEvent(t, error === null
				? { kind: "gate", text: `${rev.file} revised${rev.file === "spec.md" ? ", and plan.md updated to match" : ""}` }
				: { kind: "gate", level: "error", text: `The change to ${rev.file} failed: ${error}` });
		});
	};


	/**
	 * The approval note is the person's last word on the spec: the spec writer and the planner take it
	 * in before the build, so the reviewer can map the diff to the spec. Once per approval.
	 */
	const applyApprovalNote = async (runtime: R, context: Context, ticket: Ticket): Promise<void> => {
		const note = ticket.approved?.note.trim() ?? "";
		if (note === "" || ticket.noteApplied === ticket.approved?.at) return;
		const before = await head(ticket.worktree!);
		const at = ticket.approved!.at;
		const spec = `A person approved this spec with a note that asks for a change.\n\nTheir note:\n${note}\n\nUpdate RUN_DIR/spec.md with the write or edit tool: make this change, and keep the rest unless the change needs more. Keep the format your first instructions give (also the Diagram section and the last STATUS line). Reply with one short line that says what you changed.`;
		const plan = `The spec changed (RUN_DIR/spec.md). The approval note changed it: ${note}\n\nRead spec.md again and update RUN_DIR/plan.md so it matches it: the tests and files for new or changed acceptance criteria, and the Diagram. Change nothing else. Reply with one short line.`;
		const error = (await reviseFile(runtime, context, ticket, "spec.md", spec, `note:${at}:spec.md`))
			?? (await reviseFile(runtime, context, ticket, "plan.md", plan, `note:${at}:plan.md`))
			?? ((await head(ticket.worktree!)) !== before ? "an agent committed to the branch, but it may only read" : null);
		if (error !== null) throw new Blocked(`the approval note did not reach spec.md: ${error}`);
		await runtime.commit(async (tx) => {
			await editTicket(tx, ticket.id, (t) => {
				t.noteApplied = at;
				addEvent(t, { kind: "gate", text: "The approval note changed spec.md, and plan.md follows it" });
			});
			return undefined;
		}, context);
	};


	/** A reader only reads: HEAD must not move, and the worktree must hold only committed work. */
	/** Give the ticket's cell back: the gate and Select models wait for a person, not for the machine. */
	const releaseSlot = async (runtime: R, context: Context, ticket: Ticket) => {
		if (ticket.slot === null) return;
		await runtime.commit(async (tx) => {
			await editTicket(tx, ticket.id, (t) => {
				t.slot = null;
			});
			return undefined;
		}, context);
	};
	const readOnly = async (ticket: Ticket, stepHead: string | null, label: string) => {
		if (stepHead !== null && (await head(ticket.worktree!)) !== stepHead) throw new Blocked(`${label} committed to ${ticket.branch}, but it may only read`);
		// The file-tool guard does not see a write through bash: the worktree itself is the proof.
		const dirty = (await gitOk(ticket.worktree!, "status", "--porcelain")).split("\n").map((l) => l.trim()).filter((l) => l !== "");
		if (dirty.length > 0) throw new Blocked(`${label} changed the worktree, but it may only read: ${dirty.slice(0, 10).join(", ")}`);
	};
	/** The ticket's backend worktrees that exist (a repo that could not be cloned has none). */
	const backendsOf = async (ticket: Ticket) => {
		const out: { name: string; path: string; base: string }[] = [];
		for (const b of config.backends) {
			const path = backendTree(ticket.worktree!, b.name);
			if (await exists(path)) out.push({ name: b.name, path, base: b.base ?? config.backendBase });
		}
		return out;
	};
	/** The frontend PR body, with a link to every backend PR it needs. */
	const withBackendPrs = (body: string, prs: readonly BackendPr[]) =>
		prs.length === 0 ? body : `${body.trimEnd()}\n\nDepends on:\n${prs.map((p) => `- ${p.repo}: ${p.pr}`).join("\n")}\n`;
	/**
	 * Push every backend repo the ticket changed, and open its draft PR (or find the open one). The same
	 * guardrails as REPO: its branch only, the secret scan, and BACKEND_VERIFY_CMD in the sandbox.
	 */
	const pushBackends = async (ticket: Ticket, runtime: R, context: Context): Promise<BackendPr[]> => {
		const prs: BackendPr[] = [];
		const planned = await plannedReposOf(ticket);
		for (const b of config.backends) {
			const tree = backendTree(ticket.worktree!, b.name);
			if (!(await exists(tree))) continue;
			if (await uncommitted(tree)) await note(runtime, context, ticket.id, { kind: "git", level: "warn", text: `Backend repo ${b.name} has changes that are not committed: the factory pushes commits only` });
			const base = b.base ?? config.backendBase;
			if ((await commitsAhead(tree, base)) === 0) continue;
			if ((await currentBranch(tree)) !== ticket.branch) throw new Blocked(`the ${b.name} worktree left branch ${ticket.branch}`);
			if (!planned.includes(b.name)) await note(runtime, context, ticket.id, { kind: "guard", level: "warn", text: `Backend repo ${b.name} changed, but plan.md does not name it on its Repos: line` });
			const tracking = `refs/remotes/origin/${ticket.branch}`;
			const since = (await git(tree, "rev-parse", "-q", "--verify", tracking)).code === 0 ? tracking : `refs/remotes/origin/${base}`;
			const unneeded = await unneededFiles(tree, since, await keptOnPurpose(ticket.run!));
			if (unneeded.length > 0) {
				throw new Repairable("scope", `the push of ${b.name} stopped: ${unneeded.length} file(s) the ticket does not need`, `REPO=${tree}\nSINCE=${since}\n\n${formatUnneeded(unneeded)}`);
			}
			const findings = await scanBranch(tree, since);
			if (findings.length > 0) {
				throw new Repairable("secrets", `the push of ${b.name} stopped: the secret scan found ${findings.length} possible secret(s)`, `REPO=${tree}\nSINCE=${since}\n\n${formatFindings(findings)}`);
			}
			if (config.backendVerifyCmd) {
				const logName = `verify-${b.name}.log`;
				const code = await exec(ticket, config.backendVerifyCmd, logName, context, tree);
				const tail = (await readText(join(ticket.run!, logName))).split("\n").slice(-120).join("\n");
				if (code !== 0) throw new Repairable("verify", `BACKEND_VERIFY_CMD fails in ${b.name} (exit ${code}), see ${logName}`, `$ cd ${tree} && ${config.backendVerifyCmd}\n${tail}`);
			}
			await pushBackend(tree, ticket.branch!);
			let pr = await gitHost.prFor(tree, ticket.branch!, b.slug);
			if (pr === null) {
				const title = await scrub(runtime, context, ticket, "the backend PR title", (await readText(join(ticket.run!, "pr-title.txt"))).trim() || ticket.title);
				const body = await scrub(runtime, context, ticket, "the backend PR body", `The ${b.name} part of ${ticket.cid}: ${ticket.url}\n\n${await readText(join(ticket.run!, "pr-body.md"))}`);
				pr = await gitHost.createDraft(tree, base, ticket.branch!, title, body, b.slug);
				if (config.prLabel) await gitHost.addLabel(tree, pr, config.prLabel).catch((e) => log(ticket, `label: ${message(e)}`));
			}
			prs.push({ repo: b.name, pr });
		}
		const known = ticket.backendPrs ?? [];
		const fresh = prs.filter((p) => !known.some((k) => k.repo === p.repo && k.pr === p.pr));
		if (fresh.length > 0) {
			await runtime.commit(async (tx) => {
				await editTicket(tx, ticket.id, (t) => {
					t.backendPrs = [...(t.backendPrs ?? []).filter((k) => !fresh.some((p) => p.repo === k.repo)), ...fresh];
					for (const p of fresh) addEvent(t, { kind: "pr", text: `Backend PR for ${p.repo}: ${p.pr}` });
				});
				return undefined;
			}, context);
		}
		return [...known.filter((k) => !fresh.some((p) => p.repo === k.repo)), ...fresh];
	};
	/** A frontend PR that existed before a backend PR did: its body gets the link too. */
	const linkBackendPrs = async (runtime: R, context: Context, ticket: Ticket, pr: string, before: readonly BackendPr[], after: readonly BackendPr[]) => {
		if (after.every((p) => before.some((k) => k.repo === p.repo && k.pr === p.pr))) return;
		const title = (await readText(join(ticket.run!, "pr-title.txt"))).trim();
		const body = withBackendPrs(await readText(join(ticket.run!, "pr-body.md")), after);
		if (title) await gitHost.edit(ticket.worktree!, pr, title, await scrub(runtime, context, ticket, "the PR body", body)).catch((e) => log(ticket, `PR edit: ${message(e)}`));
	};
	/** Files whose change can change what a browser sees. */
	const UI_FILES = /\.(?:tsx|jsx|css|scss|sass|less|html)$/i;
	const touchesUi = async (worktree: string) =>
		(await gitOk(worktree, "diff", "--name-only", `origin/${config.base}...HEAD`)).split("\n").some((file) => UI_FILES.test(file));
	/** Files changed in the worktree that are not committed: a step that must leave a clean tree finds them here. */
	const dirtyFiles = async (worktree: string) =>
		(await gitOk(worktree, "status", "--porcelain")).split("\n").map((l) => l.trim()).filter((l) => l !== "");
	/** plan.md's machine-readable test command (`TEST_CMD: <command>`), or "". */
	const planTestCmd = (plan: string) => (/^\s*TEST_CMD:\s*(.+)$/im.exec(plan)?.[1] ?? "").trim().replace(/^`|`$/g, "");
	const onBranch = async (ticket: Ticket, label: string) => {
		if ((await currentBranch(ticket.worktree!)) !== ticket.branch) throw new Blocked(`${label} left branch ${ticket.branch}`);
	};
	const keptTests = async (ticket: Ticket, frozen: Record<string, string>, label: string) => {
		const { gone, changed } = await testsKept(ticket.worktree!, frozen, await readText(join(ticket.run!, "test-changes.md")));
		if (gone.length > 0) throw new Blocked(`${label} deleted tests written from the spec: ${gone.join(" ")}`);
		if (changed.length > 0) throw new Blocked(`${label} changed tests written from the spec without naming them in test-changes.md: ${changed.join(" ")}`);
	};

	const budgetOverEstimate = (t: Ticket): boolean => {
		const limit = t.budgetUsd ?? config.ticketBudgetUsd;
		if (limit <= 0) return false;
		return ticketUsage(t).cost + (t.estimate?.costMax ?? 0) > limit;
	};
	/** Re-route after the plan, a FIX review, a failed verify or a steer: ask Jev again or escalate a tier. */
	const reroute = async (runtime: R, context: Context, ticket: Ticket, round: number, reason: string, text: string) => {
		const plan = await readText(join(ticket.run!, "plan.md"));
		const spec = await readText(join(ticket.run!, "spec.md"));
		const files = new Set([...plan.matchAll(/(?:^|[\s`])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]+)(?:`|\b)/g)].map((m) => m[1]!)).size;
		const acs = [...spec.matchAll(/^\s*(?:[-*]\s*)?(AC-\d+)\b/gim)].length;
		const answers = await askJev(text.slice(0, 40_000));
		const complexity = typeof answers?.complexity?.score === "number" ? answers.complexity.score : (ticket.route?.complexity ?? null);
		const consequence = typeof answers?.consequence?.noul === "number" ? answers.consequence.noul : (ticket.route?.consequence ?? null);
		const routed = answers === null
			? escalateRoute({ tier: ticket.route?.tier ?? "low", taskType: "coding", complexity: ticket.route?.complexity ?? 1, start: ticket.route?.start ?? 0, reason: "" }, reason)
			: routeFor(config.tiers, { role: "coding", jevComplexity: complexity, consequence, files, repos: config.backends.length + 1, acs, round });
		const jev = answers === null ? ticket.route?.jev ?? null : describe(answers);
		await runtime.commit(async (tx) => {
			await editTicket(tx, ticket.id, (t) => {
				t.route = { ...(t.route ?? { start: 0, jev: null }), start: routed.start, jev, tier: routed.tier, taskType: routed.taskType, reason: `${reason}: ${routed.reason}`, complexity, consequence };
				addEvent(t, { kind: "models", text: `Route after ${reason}: ${routed.tier} tier (${routed.reason})${answers === null ? ", escalated" : " (Jev asked again)"}` });
			});
			return undefined;
		}, context);
		await appendFile(join(ticket.run!, "route.log"), `${new Date().toISOString()} reroute (${reason}): ${jev ?? "no Jev"}, tier ${routed.tier} (${routed.taskType}, ${routed.reason}), start ${routed.start}\n`);
	};
	/** Parallel review lenses: N read-only reviewers write review-<round>-<lens>.md, merged into one review. */
	const runLensReview = async (task: T, runtime: R, context: Context, round: number): Promise<boolean> => {
		let ticket = await ticketOf(task, runtime, context);
		const { worktree, run } = paths(ticket);
		let lens = task.state.checkpoint.lensReviews ?? null;
		if (lens === null || lens.round !== round) {
			const coder = ticket.steps.findLast((s) => s.role === "code" && s.status === "done");
			const avoid = coder === undefined ? null : family(parseModel(coder.model)!);
			const created: { lens: string; conversationId: number; model: string; done: boolean; error: string | null; name: string }[] = [];
			await runtime.commit(async (tx, current) => {
				for (const lensName of config.reviewLenses) {
					let picked = await pickModel({ lanes, models, role: "review", attempt: 1, avoidFamily: avoid, skip: () => null });
					if (picked.model === null && avoid !== null) picked = await pickModel({ lanes, models, role: "review", attempt: 1, avoidFamily: null, skip: () => null });
					const model = picked.model;
					if (model === null) throw new Blocked(`no model left for review lens ${lensName}: ${picked.skipped.join("; ") || "no login"}`);
					const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
					await configure(tx, conversation.id, { model, cwd: worktree, extensions: STEP_EXTENSIONS, tools: null, modelTools: null });
					const name = `review-${round}-${lensName}-1`;
					Object.assign(await tx.doc(StepDoc, conversation.id), { ticketId: ticket.id, name, role: "review", worktree, run, slot: ticket.slot ?? 0 });
					const { sessionId } = await tx.doc(ProviderDoc, conversation.id);
					const record: StepRecord = {
						name, role: "review", round, attempt: 1, model: modelName(model), conversationId: conversation.id, taskId: task.id,
						status: "running", started: Date.now(), ended: null, error: null, sessionId, pausedMs: 0, usage: null, headBefore: await head(worktree),
						lane: chain(withOverrides(lanes, ticket.models), "review").map(modelName),
					};
					await editTicket(tx, ticket.id, (t) => {
						t.steps.push(record);
						addEvent(t, { kind: "step", step: name, text: `${name} (${lensName} lens) started on ${modelName(model)}` });
					});
					created.push({ lens: lensName, conversationId: conversation.id, model: modelName(model), done: false, error: null, name });
				}
				await editTicket(tx, ticket.id, (t) => { t.lensReviews = { round, items: created.map((x) => ({ ...x })) }; });
				return { status: "running", checkpoint: { ...current.state.checkpoint, lensReviews: { round, items: created.map((x) => ({ ...x })) } } };
			}, context);
			lens = { round, items: created };
			ticket = await ticketOf(task, runtime, context);
		}
		const pending = lens.items.filter((item) => !item.done);
		if (pending.length > 0) {
			const base = await buildPrompt({
				here: config.here, role: "review", round, cid: ticket.cid, branch: ticket.branch!, base: config.base, run, worktree, pr: ticket.pr,
				verifyCmd: config.verifyCmd, portBase: config.cellPortStart + (ticket.slot ?? 0) * config.cellPortSpan, portSpan: config.cellPortSpan,
				repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath, lessons: await readLessons(config.stateDir, "review"), index: config.indexAuto, log: (line) => log(ticket, line),
			});
			await Promise.all(pending.map(async (item) => {
				let error: string | null = null;
				const handle = await runtime.conversation(item.conversationId as ConversationId, context);
				if (handle === undefined) error = "the lens conversation is gone";
				else {
					const prompt = `${base.prompt}\n\nParallel review lens: ${item.lens}. Focus this review on ${item.lens} behaviour and risks. Write your review to RUN_DIR/review-${round}-${item.lens}.md (instead of review-${round}.md), ending with VERDICT: PASS or VERDICT: FIX. Do not write review-${round}.md or review-${round}.comments.json; the factory merges the lenses.`;
					const submission = await handle.submit({ type: "input", content: prompt, requestId: `review-lens:${round}:${item.lens}` }, context);
					let timer: ReturnType<typeof setTimeout> | undefined;
					const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
					const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
					if (settled === "timeout") { await handle.abort(context).catch(() => undefined); error = `timed out after ${Math.round(config.agentTimeoutMs / 1000)}s`; }
					else if (settled.status !== "done") error = settled.reason ?? "failed";
				}
				const usage = sumUsage(await runtime.snapshot(UsageDoc, item.conversationId as ConversationId, context).catch(() => undefined));
				const headAfter = await head(worktree).catch(() => undefined);
				await runtime.commit(async (tx) => {
					await editTicket(tx, ticket.id, (t) => {
						const record = t.steps.find((s) => s.name === item.name);
						if (record !== undefined) Object.assign(record, { status: error === null ? "done" : "failed", ended: Date.now(), error, usage, ...(headAfter !== undefined ? { headAfter } : {}) });
						addEvent(t, { kind: "step", step: item.name, level: error === null ? "info" : "error", text: `${item.name} (${item.lens} lens) ${error === null ? "done" : `failed: ${error}`}${usageText(usage)}` });
						const lr = t.lensReviews;
						const row = lr?.round === round ? lr.items.find((x) => x.lens === item.lens) : undefined;
						if (row !== undefined) { row.done = true; row.error = error; }
					});
					return undefined;
				}, context);
				item.done = true;
				item.error = error;
			}));
		}
		const latest = (await ticketOf(task, runtime, context)).lensReviews;
		const failed = latest?.round === round ? latest.items.find((x) => x.error !== null) : undefined;
		if (failed !== undefined) throw new Blocked(`review lens ${failed.lens} failed: ${failed.error}`);
		const reviews = [];
		for (const item of config.reviewLenses) {
			const text = await readText(join(run, `review-${round}-${item}.md`));
			if (text.trim() === "") throw new Blocked(`review lens ${item} wrote no review-${round}-${item}.md`);
			reviews.push({ lens: item, text });
		}
		await writeFile(join(run, `review-${round}.md`), mergeLensReviews(round, reviews));
		await writeFile(join(run, `review-${round}.comments.json`), "[]");
		await note(runtime, context, ticket.id, { kind: "review", text: `Parallel review (${config.reviewLenses.join(", ")}): merged into review-${round}.md` });
		return true;

	};
	/**
	 * Coder/fixer changed files outside the plan's claims: extend the claim, or block when another
	 * active ticket owns the area (no silent editing of someone else's area).
	 */
	const updateClaimsFromChanges = async (runtime: R, context: Context, ticket: Ticket, label: string, exclude: readonly string[] = []) => {
		const claims = ticket.claims?.claims ?? [];
		if (claims.length === 0) return;
		const changed = (await gitOk(ticket.worktree!, "diff", "--name-only", "refs/remotes/origin/" + config.base + "...HEAD")).split("\n").filter((file) => file !== "" && !exclude.includes(file));
		const repo = claims[0]!.repo;
		const extra = changed.filter((file) => !claims.some((c) => c.paths.some((p) => pathConflict(file, p))));
		if (extra.length === 0) return;
		let conflicts: ReturnType<typeof findClaimConflicts> = [];
		let added: string[] = [];
		await runtime.commit(async (tx) => {
			const doc = await tx.doc(ClaimsDoc);
			const proposed = { repo, paths: extra };
			conflicts = findClaimConflicts(doc.entries, ticket.id, [proposed]);
			if (conflicts.length > 0) return undefined;
			added = extendClaims(doc, ticket.id, ticket.cid, repo, extra);
			if (added.length > 0) {
				await editTicket(tx, ticket.id, (t) => {
					const claim = t.claims?.claims.find((c) => c.repo === repo);
					if (claim !== undefined) claim.paths = [...claim.paths, ...added];
					addEvent(t, { kind: "claim", text: `${label} claim updated: +${added.join(", ")}` });
				});
			}
			return undefined;
		}, context);
		if (conflicts.length > 0) {
			throw new Blocked(`claim conflict: ${label} changed ${extra.join(", ")} claimed by ${conflicts.map((c) => `${c.cid} (${c.repo}:${c.path ?? c.symbol ?? ""})`).join("; ")}: update the plan/claims or ask for arbitration`);
		}
		if (added.length > 0) log(ticket, `${label} claim updated: +${added.join(", ")}`);

	};
	type Handler = (task: T, runtime: R, context: Context) => Promise<void>;
	const phases: Record<Phase, Handler> = {
		start: async (task, runtime, context) => {
			const info = await tracker.info(task.input.ticketId);
			const run = join(config.runsDir, info.cid);
			await mkdir(run, { recursive: true });
			const old = await ticketOf(task, runtime, context);
			const fresh = task.input.fresh && !task.state.checkpoint.freshDone;
			if (fresh) for (const file of RUN_OUTPUTS) await rm(join(run, file), { force: true });
			const branch = !fresh && old.branch ? old.branch : await freeBranch(config.repo, branchName(info.cid, info.title, config.branchType), old.branch !== null);
			await advance(task, runtime, context, { phase: "admit", freshDone: true }, (t) => {
				Object.assign(t, { cid: info.cid, title: info.title, url: info.url, branch, run, worktree: join(config.treesDir, info.cid), blocked: null });
				t.state = "queued";
				if (fresh) Object.assign(t, { specStatus: null, approved: null, noteApplied: null, verify: [], reviews: [], pr: null, backendPrs: [], judge: null, resume: null });
				if (task.input.build) t.mode = "build";
			});
		},
		admit: async (task, runtime, context) => {
			// MAX_PARALLEL tickets at once, each with its own cell slot (ports). Decided in one commit.
			let admitted = false;
			await runtime.commit(async (tx, current) => {
				const index = await tx.doc(TicketIndex);
				const busy = new Set<number>();
				let running = 0;
				for (const id of index.ids) {
					if (id === task.input.ticketId) continue;
					const other = (await tx.doc(TicketDoc, id, id)) as Ticket;
					if (other.slot !== null) {
						busy.add(other.slot);
						running++;
					}
				}
				const free = Array.from({ length: config.slots }, (_, i) => i).find((i) => !busy.has(i));
				const checkpoint = current.state.checkpoint;
				if (running >= config.maxParallel || free === undefined) {
					return { status: "running", checkpoint: { ...checkpoint, polls: checkpoint.polls + 1 } };
				}
				admitted = true;
				await editTicket(tx, task.input.ticketId, (t) => {
					t.slot = free;
					t.state = "running";
					t.phase = "fetch";
					addEvent(t, { kind: "phase", text: `${label("fetch")} (cell slot ${free})` });
				});
				return { status: "running", checkpoint: { ...checkpoint, phase: "fetch", polls: 0 } };
			}, context);
			if (!admitted) await nap(admitPollMs, runtime.signal, task.input.ticketId);
		},
		fetch: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			await setStatus(runtime, context, ticket, config.statuses.working);
			const { ticket: md, comments } = await tracker.fetch(ticket.id);
			await writeFile(join(ticket.run!, "ticket.md"), md);
			await writeFile(join(ticket.run!, "comments.md"), comments);
			await advance(task, runtime, context, { phase: "models", polls: 0 });
		},
		models: async (task, runtime, context) => {
			// Jev routes the ticket once a run. Then, with "Choose models" on, the run waits for you.
			let ticket = await ticketOf(task, runtime, context);
			const polls = task.state.checkpoint.polls;
			if (polls === 0 && ticket.route == null) {
				const answers = await askJev(`${ticket.title}\n\n${await readText(join(ticket.run!, "ticket.md"))}`);
				const jev = answers === null ? null : describe(answers);
				const complexity = typeof answers?.complexity?.score === "number" ? answers.complexity.score : null;
				const consequence = typeof answers?.consequence?.noul === "number" ? answers.consequence.noul : null;
				const family = typeof answers?.family?.choice === "string" ? answers.family.choice : null;
				const kind = family === "debug" ? "bug" : family === "chore" ? "chore" : family === "plan" || family === "implement" ? "feature" : null;
				const routed = routeFor(config.tiers, { role: "spec", jevComplexity: complexity, consequence, files: 0, repos: config.backends.length + 1, acs: 0 });
				const start = answers === null ? 0 : routed.start;
				const planned = await plannedModels({ lanes, models, overrides: ticket.models, start });
				const list = planned.map((p) => `${p.role} ${p.model ?? "none"}${p.source === "you" ? " (yours)" : ""}`).join(", ");
				await runtime.commit(async (tx) => {
					await editTicket(tx, ticket.id, (t) => {
						t.route = { start, jev, tier: routed.tier, taskType: routed.taskType, reason: routed.reason, family, consequence, complexity };
						if (kind !== null) t.type = kind;
						addEvent(t, { kind: "models", text: `${jev === null ? "Default models (no Jev)" : `Jev: ${jev}, so each chain starts at entry ${start}`}. ${list}` });
					});
					await addDecisionOnce(tx, { ticket: ticket.id, run: ticket.run, step: null, phase: "models", actor: "factory", kind: "route", decision: `start ${start}`, summary: `${jev === null ? "No Jev" : `Jev: ${jev}`}, start ${start}: ${list}`, evidence: { file: "route.log" } }, `route:${ticket.id}`);
					return undefined;
				}, context);
				await appendFile(join(ticket.run!, "route.log"), `${new Date().toISOString()} models: ${jev ?? "no Jev"}, tier ${routed.tier} (${routed.taskType}, ${routed.reason}), start ${start}: ${list}\n`);
				ticket = await ticketOf(task, runtime, context);
			}
			if (ticket.pickModels === true && ticket.modelsChosen !== true) {
				// A person chooses the models: the cell goes back to the queue while it waits.
				await releaseSlot(runtime, context, ticket);
				await advance(task, runtime, context, { polls: polls + 1 });
				await nap(gatePollMs, runtime.signal, ticket.id);
				return;
			}
			// It waited without a cell: take one again before a step runs commands in it.
			if (ticket.slot === null) {
				await advance(task, runtime, context, { phase: "admit", polls: 0 });
				return;
			}
			await advance(task, runtime, context, { phase: "worktree" });
		},
		worktree: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			// Fresh: cut again from the base. If this phase runs twice (a crash before its checkpoint),
			// nothing has happened in the new worktree yet, so cutting it again is harmless.
			const how = await prepareWorktree(config.repo, config.base, ticket.branch!, ticket.worktree!, task.input.fresh);
			const baseSha = (await git(config.repo, "rev-parse", "--verify", `refs/remotes/origin/${config.base}`)).stdout.trim();
			let warmKey: string | null = null;
			if (config.warmSetup && how === "new") {
				const seed = await seedWorktreeFromWarm(config, ticket.worktree!, (line) => log(ticket, line));
				if (seed !== null) {
					warmKey = seed.key;
					await note(runtime, context, ticket.id, { kind: "setup", text: `Warm base ${seed.key.slice(0, 10)} seeded this worktree: SETUP_CMD will be skipped` });
				} else {
					await note(runtime, context, ticket.id, { kind: "setup", level: "warn", text: "Warm base not used: normal SETUP_CMD will run" });
				}
			}

			// Each backend repo on the same branch. One that cannot be cloned (no access, a typo) is skipped
			// and said: a ticket that needs only REPO still runs.
			const caches: string[] = [];
			for (const b of config.backends) {
				const cache = backendCache(config.dataDir, b.name);
				try {
					await prepareBackend({ cache, url: b.url, base: b.base ?? config.backendBase, branch: ticket.branch!, tree: backendTree(ticket.worktree!, b.name), fresh: task.input.fresh });
					caches.push(cache);
				} catch (error) {
					await note(runtime, context, ticket.id, { kind: "git", level: "warn", text: `Backend repo ${b.name} skipped: ${message(error)}` });
				}
			}
			await writeGuardHooks(config.repo, ticket.run!, ticket.cid, ticket.branch!, caches);
			const name = container(ticket);
			if (name !== null) {
				// Backend worktrees and their clones, at the same paths inside (their .git files point into the clones).
				const backendMounts = caches.length === 0 ? [] : [backendsDir(ticket.worktree!), ...caches].flatMap((dir) => ["-v", `${dir}:${dir}`]);
				const egress = await prepareEgress(config, ticket.cid, (line) => log(ticket, line));
				await ensureContainer({
					name, image: config.sandboxImage, worktree: ticket.worktree!, run: ticket.run!,
					gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
					cacheVolume: config.cacheVolume, extraArgs: [...backendMounts, ...config.sandboxArgs],
					...(egress ? { network: egress.network, env: egress.env } : {}),
					index: { dir: config.indexDir, scope: indexScope(ticket.cid) },
				});
			}
			log(ticket, `worktree ${how} on ${ticket.branch}`);
			// The repo's own index (the code every ticket is cut from), refreshed in the background: the
			// fetch above may have moved the base branch. Ticket indexes seed from it (step start).
			// With REPOS_FILE, refresh every catalog repo and its catalog.json so agents can search
			// the UI and backend repos together (ff index search --all).
			const indexOptions = loadIndexOptions(process.env, config.indexDir);
			if (config.repos.length > 0) {
				await writeIndexCatalog(indexOptions, config.repos, (line) => deps.log(line)).catch((error) => deps.log(`index catalog: ${message(error)}`));
				if (config.indexAuto) for (const repo of config.repos) scheduleIndexUpdate(indexOptions, repo.path, (line) => deps.log(line));
			} else if (config.indexAuto) scheduleIndexUpdate(indexOptions, config.repo, (line) => deps.log(line));
			await note(runtime, context, ticket.id, { kind: "git", text: `Worktree ${how} on ${ticket.branch}` });
			// A run after one that was stopped or blocked continues where that one was.
			if (ticket.resume !== null && !task.input.fresh) {
				const resume = ticket.resume as unknown as Checkpoint;
				// A worktree that is new or attached again lost what SETUP_CMD installed (node_modules, say):
				// the resumed phase needs it, so the setup runs again before the jump.
				if (how !== "kept" && config.setupCmd && resume.setupDone) {
					if (warmKey !== null) {
						await note(runtime, context, ticket.id, { kind: "run", text: `The worktree is ${how} again: warmed from ${warmKey.slice(0, 10)}, so SETUP_CMD is skipped` });
					} else {
						await note(runtime, context, ticket.id, { kind: "run", text: `The worktree is ${how} again: SETUP_CMD runs again before the run continues` });
						const code = await exec(ticket, config.setupCmd, "setup.log", context);
						if (code !== 0) throw new Blocked(`SETUP_CMD failed (exit ${code}), see setup.log`);
					}
				}
				log(ticket, `continues at ${resume.phase} (round ${resume.round}), where the last run stopped`);
				await note(runtime, context, ticket.id, { kind: "run", text: `Continues at "${label(resume.phase)}", where the last run stopped` });
				await advance(task, runtime, context, { ...resume, step: null, stepHead: null, polls: 0, freshDone: true, ...(how === "kept" ? {} : { warmSeed: warmKey }) }, (t) => {
					if (how !== "kept" && baseSha !== "") {
						t.baseSha = baseSha;
						t.checkedBaseSha = baseSha;
					}
				});
				return;
			}
			const build = task.input.build || ticket.approved !== null;
			if (build && !(await exists(join(ticket.run!, "spec.md")))) throw new Blocked("no spec.md in the run folder: run the spec stage first");
			await advance(task, runtime, context, { phase: build ? "setup" : config.triage ? "triage" : "spec", polls: 0, warmSeed: warmKey }, (t) => {
				if (baseSha !== "") {
					t.baseSha = baseSha;
					t.checkedBaseSha = baseSha;
				}
			});
		},
		triage: async (task, runtime, context) => {
			let ticket = await ticketOf(task, runtime, context);
			const skipTriage = !config.triage || ticket.source?.kind === "sentry" || ticket.type === "chore" || ticket.trigger?.kind === "chore";
			if (skipTriage && ticket.triage?.accepted == null) {
				await advance(task, runtime, context, { phase: "spec", step: null, polls: 0 }, (t) => {
					if (config.triage && ticket.source?.kind !== "sentry") addEvent(t, { kind: "triage", text: `Triage skipped (${ticket.type === "chore" || ticket.trigger?.kind === "chore" ? "chore ticket" : "no triage needed"})` });
				});
				return;
			}
			if (ticket.triage?.accepted != null) {
				if (ticket.slot === null) {
					await advance(task, runtime, context, { phase: "admit", polls: 0 });
					return;
				}
				await advance(task, runtime, context, { phase: "spec", step: null, polls: 0 });
				return;
			}
			if (!(await runAgent(task, runtime, context, "triage", 1))) return;
			ticket = await ticketOf(task, runtime, context);
			const report = await readText(join(ticket.run!, "triage.md"));
			if (report.trim() === "") throw new Blocked("triage agent wrote no triage.md");
			await readOnly(ticket, task.state.checkpoint.stepHead, "triage agent");
			const status = lastLine(report) === "STATUS: NEEDS_INPUT" ? "NEEDS_INPUT" : "READY";
			const declared = /^Type:\s*(bug|feature|chore)\b/im.exec(report)?.[1]?.toLowerCase() as "bug" | "feature" | "chore" | undefined;
			const type = declared ?? ticket.type ?? null;
			const risk = /^Risk:\s*(.+)$/im.exec(report)?.[1]?.trim() ?? null;
			if (status === "NEEDS_INPUT") {
				await commentOnce(runtime, context, ticket, "triage-needs-input", `Triage needs input before coding:\n\n${report}`, true);
				await setStatus(runtime, context, ticket, config.statuses.blocked);
				await finish(task, runtime, context, { outcome: "needs_input", pr: null, reason: "triage needs answers" }, (t) => {
					Object.assign(t, { type, state: "blocked", blocked: "triage has open questions: answer them in the ticket, then run it again", phase: "triage" });
					t.triage = { status, type, risk, accepted: null };
				});
				return;
			}
			const auto = ticket.triageAutoAccept === true || config.triageAutoAccept;
			if (ticket.triage?.accepted == null && auto) {
				await runtime.commit(async (tx) => {
					await editTicket(tx, ticket.id, (t) => {
						t.triage = { status: "READY", type, risk, accepted: { at: Date.now(), by: "auto" } };
						t.type = type;
						addEvent(t, { kind: "triage", text: "Triage accepted automatically (TRIAGE_AUTO_ACCEPT)" });
					});
					return undefined;
				}, context);
				ticket = await ticketOf(task, runtime, context);
			}
			if (ticket.triage?.accepted == null) {
				await releaseSlot(runtime, context, ticket);
				await advance(task, runtime, context, { polls: task.state.checkpoint.polls + 1 }, (t) => {
					t.state = "waiting_triage";
					t.triage = { status: "READY", type, risk, accepted: null };
					addEvent(t, { kind: "triage", text: `Triage READY (${type ?? "untyped"}): accept it to start the spec` });
				});
				await nap(gatePollMs, runtime.signal, ticket.id);
				return;
			}
			await advance(task, runtime, context, { phase: ticket.slot === null ? "admit" : "spec", step: null, polls: 0 }, (t) => {
				t.type = type;
				t.triage = { status: "READY", type, risk, accepted: t.triage?.accepted ?? null };
			});


		},
		spec: async (task, runtime, context) => {
			const before = await ticketOf(task, runtime, context);
			if (config.mcp.enabled && config.mcp.servers.length > 0 && !(await exists(join(before.run!, "context", ".done")))) {
				await mkdir(join(before.run!, "context"), { recursive: true });
				const mcp = await fetchMcpContext({
					config, cid: before.cid, title: before.title, ticketMd: await readText(join(before.run!, "ticket.md")), run: before.run!,
					onEvent: (e) => note(runtime, context, before.id, { kind: "mcp", level: e.level, text: e.text }),
					log: (line) => log(before, line),
				}).catch((error) => {
					log(before, `MCP context: ${message(error)}`);
					return { used: [], skipped: ["error"] };
				});
				await writeFile(join(before.run!, "context", ".done"), `${Date.now()}\n`);
				if (mcp.used.length > 0 || mcp.skipped.length > 0) {
					await note(runtime, context, before.id, { kind: "mcp", level: mcp.used.length > 0 ? "info" : "warn", text: `MCP context: ${mcp.used.length} source(s) fetched${mcp.used.length > 0 ? ` (${mcp.used.map((u) => u.server).join(", ")})` : ""}${mcp.skipped.length > 0 ? `, ${mcp.skipped.length} skipped` : ""}` });
				}
			}
			if (config.repos.length > 0) {
				try {
					const { run, worktree } = paths(before);
					await writeTicketContext({ config, cid: before.cid, title: before.title, run, worktree, backends: await backendsOf(before), log: (line) => log(before, line) });
				} catch (error) {
					log(before, `context: ${message(error)}`);
				}
			}
			if (!(await runAgent(task, runtime, context, "spec", 1))) return;
			let ticket = await ticketOf(task, runtime, context);
			await steCheck(runtime, context, ticket, "spec.md", latestDone(ticket, "spec")!, "spec");
			ticket = await ticketOf(task, runtime, context);
			await readOnly(ticket, task.state.checkpoint.stepHead, "spec writer");
			const spec = await readText(join(ticket.run!, "spec.md"));
			if (spec.trim() === "") throw new Blocked("spec writer wrote no spec.md");
			const report = await requireHandoff(task, runtime, context, "spec", 1, stepFor(ticket, "spec", 1)!);
			const questionsText = await readText(join(ticket.run!, "questions.json")).catch(() => "");
			const parsedQuestions = parseQuestions(questionsText);
			if (!parsedQuestions.ok) throw new Blocked(`questions.json is invalid: ${parsedQuestions.faults.join("; ")}`);
			const questions = parsedQuestions.questions;
			const status = lastLine(spec) === "STATUS: NEEDS_INPUT" || questions.length > 0 || report.status === "NEEDS_INPUT" ? "NEEDS_INPUT" : "READY";
			if (status === "NEEDS_INPUT") {
				const asked = questions.length > 0 ? `\n\nQuestions:\n${questions.map((q) => `- ${q.id}: ${q.question} (${q.options.map((o) => `${o.key}=${o.label}`).join(", ")}${q.allowOther ? ", or other" : ""})`).join("\n")}` : "";
				await commentOnce(runtime, context, ticket, "needs-input", `Spec needs input before coding:\n\n${spec}${asked}`, true);
				await setStatus(runtime, context, ticket, config.statuses.blocked);
				await finish(task, runtime, context, { outcome: "needs_input", pr: null, reason: "the spec writer needs answers" }, (t) => {
					Object.assign(t, { specStatus: status, questions, state: "blocked", blocked: questions.length > 0 ? `the spec has ${questions.length} open question(s): answer them in the ticket, then run it again` : "the spec has open questions: answer them in the ticket, then run it again", phase: "spec" });
				});
				return;
			}
			await advance(task, runtime, context, { phase: "plan", step: null }, (t) => {
				t.specStatus = status;
			});
		},
		plan: async (task, runtime, context) => {
			if (!(await runAgent(task, runtime, context, "plan", 1))) return;
			const ticket = await ticketOf(task, runtime, context);
			await steCheck(runtime, context, ticket, "plan.md", latestDone(ticket, "plan")!, "plan");
			await readOnly(ticket, task.state.checkpoint.stepHead, "planner");
			if ((await readText(join(ticket.run!, "plan.md"))).trim() === "") throw new Blocked("planner wrote no plan.md");
			await requireHandoff(task, runtime, context, "plan", 1, stepFor(ticket, "plan", 1)!);
			const parsedClaims = parseClaims(await readText(join(ticket.run!, "claims.json")), "claims.json");
			if (parsedClaims !== null && !parsedClaims.ok) throw new Blocked(`planner claims.json is not valid: ${parsedClaims.faults.join("; ")}`);
			const claims = parsedClaims?.ok ? parsedClaims.claims : null;
			const parsedGraph = parseTaskGraph(await readText(join(ticket.run!, "task-graph.json")));
			if (parsedGraph !== null && !parsedGraph.ok) throw new Blocked(`planner task-graph.json is not valid: ${parsedGraph.faults.join("; ")}`);
			const specText = await readText(join(ticket.run!, "spec.md"));
			const acIds = [...specText.matchAll(/^\s*(?:[-*]\s*)?(AC-\d+)\b/gim)].map((m) => m[1]!);
			const graph = parsedGraph?.ok ? parsedGraph.graph : null;
			if (graph !== null && acIds.length > 0) {
				const faults = validateTaskGraph(graph, acIds);
				if (faults.length > 0) throw new Blocked(`planner task-graph.json is not valid: ${faults.join("; ")}`);
			}
			await advance(task, runtime, context, { phase: "post-spec", step: null }, (t) => {
				t.claims = claims === null ? null : { claims };
				if (claims !== null) addEvent(t, { kind: "claim", text: `Planned claims: ${claims.length} repo(s), ${claims.reduce((n, c) => n + c.paths.length, 0)} path(s) (claims.json)` });
				t.taskGraph = graph === null ? null : { tasks: graph.tasks.map((x) => ({ id: x.id, title: x.title, acIds: [...x.acIds], files: [...x.files], ...(x.dependencies ? { dependencies: [...x.dependencies] } : {}), ...(x.doneCheck ? { doneCheck: x.doneCheck } : {}), ...(x.testFiles ? { testFiles: [...x.testFiles] } : {}), ...(x.repos ? { repos: [...x.repos] } : {}) })) };
				if (graph !== null) addEvent(t, { kind: "subtask", text: `Task graph: ${graph.tasks.length} task(s) (task-graph.json)` });
			});
		},
		"post-spec": async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			const spec = await readText(join(ticket.run!, "spec.md"));
			const plan = await readText(join(ticket.run!, "plan.md"));
			const estimate = estimateTicket({ ticket, plan, spec, lanes });
			const wantGate = (task.input.gate || ticket.autoApprove === true || (ticket.route?.consequence ?? 0) > 0.7) && ticket.trigger?.kind !== "chore";
			const overBudget = (() => {
				const limit = ticket.budgetUsd ?? config.ticketBudgetUsd;
				if (limit <= 0) return false;
				return ticketUsage(ticket).cost + estimate.costMax > limit;
			})();
			const estimateText = `Spec ready. Estimated cost ${usd(estimate.costMin)} to ${usd(estimate.costMax)} (${estimate.tokensMin}-${estimate.tokensMax} tokens, ~${estimate.checkSeconds}s checks) for ${estimate.reason}.`;
			// With the gate, the versions you approve are attached (setup); without it, these are final.
			if (!wantGate) {
				await attachOnce(runtime, context, ticket, "spec.md", spec);
				await attachOnce(runtime, context, ticket, "plan.md", plan);
			}
			await commentOnce(runtime, context, ticket, "spec", `SPEC\n\n${spec}\n\nPLAN\n\n${plan}`);
			if (wantGate || overBudget) {
				await setStatus(runtime, context, ticket, config.statuses.specReview);
				await advance(task, runtime, context, { phase: "gate", polls: 0 }, (t) => {
					t.state = "waiting_approval";
					t.estimate = estimate;
					addEvent(t, { kind: "budget", text: estimateText });
					if (overBudget) addEvent(t, { kind: "budget", level: "warn", text: `Estimated cost exceeds the ticket budget (${usd(t.budgetUsd ?? config.ticketBudgetUsd)}; spent ${usd(ticketUsage(t).cost)}): waiting for a person` });
				});
			} else {
				await setStatus(runtime, context, ticket, config.statuses.approved);
				await advance(task, runtime, context, { phase: "claims", polls: 0 }, (t) => {
					t.estimate = estimate;
					addEvent(t, { kind: "budget", text: estimateText });
				});
			}
		},
		gate: async (task, runtime, context) => {
			// Waits durably for you: Approve on the dashboard (`ff approve`), or move the ticket to S_APPROVED.
			// With auto-approve on, it approves itself.
			let ticket = await ticketOf(task, runtime, context);
			// The gate waits for a person: the cell goes back to the queue while it waits.
			if (ticket.approved === null) await releaseSlot(runtime, context, ticket);
			const polls = task.state.checkpoint.polls;
			// A change you asked for on the spec or the plan comes before your approval.
			const pending = (ticket.revisions ?? []).find((r) => r.status === "queued" || r.status === "running");
			if (pending !== undefined) {
				await revise(task, runtime, context, ticket, pending);
				await advance(task, runtime, context, { polls: polls + 1 });
				return;
			}
			if (ticket.approved === null && ticket.autoApprove === true && !budgetOverEstimate(ticket)) {
				await runtime.commit(async (tx) => {
					let at = Date.now();
					await editTicket(tx, ticket.id, (t) => {
						t.approved ??= { at, note: "" };
						at = t.approved.at;
						addEvent(t, { kind: "gate", text: "Spec approved automatically (auto-approve is on)" });
					});
					await addDecisionOnce(tx, { ticket: ticket.id, run: ticket.run, step: null, phase: "gate", actor: "factory", kind: "approve", decision: "approved", summary: "Spec approved automatically (auto-approve)", evidence: { file: "spec.md" } }, `approve:${ticket.id}:${at}`);
					return undefined;
				}, context);
				ticket = await ticketOf(task, runtime, context);
			}
			if (ticket.approved === null && polls % 12 === 0) {
				const status = await tracker.info(ticket.id).then((i) => i.status, () => "");
				if (status.toLowerCase() === config.statuses.approved.toLowerCase()) {
					await runtime.commit(async (tx) => {
						let at = Date.now();
						await editTicket(tx, ticket.id, (t) => {
							t.approved ??= { at, note: "" };
							at = t.approved.at;
							addEvent(t, { kind: "gate", text: `Spec approved: the ticket was moved to ${config.statuses.approved}` });
						});
						await addDecisionOnce(tx, { ticket: ticket.id, run: ticket.run, step: null, phase: "gate", actor: "tracker", kind: "approve", decision: "approved", summary: `Ticket moved to ${config.statuses.approved}`, evidence: { file: "spec.md" } }, `approve:${ticket.id}:${at}`);
						return undefined;
					}, context);
					ticket = await ticketOf(task, runtime, context);
				}
			}
			if (ticket.approved === null) {
				await advance(task, runtime, context, { polls: polls + 1 });
				await nap(gatePollMs, runtime.signal, ticket.id);
				return;
			}
			await commentOnce(runtime, context, ticket, "gate-approved", `Spec approved; building now.${ticket.approved.note ? `\n\nNote: ${ticket.approved.note}` : ""}`);
			// Your comments go to the coder: fetch them again.
			const { ticket: md, comments } = await tracker.fetch(ticket.id);
			await writeFile(join(ticket.run!, "ticket.md"), md);
			await writeFile(join(ticket.run!, "comments.md"), ticket.approved.note ? `${comments}\n[approval note] ${ticket.approved.note}\n` : comments);
			// A note that changes behaviour must reach spec.md and plan.md before the build.
			await applyApprovalNote(runtime, context, ticket);
			await setStatus(runtime, context, ticket, config.statuses.working);
			// It held no cell while it waited: take one again, then the build goes on from setup.
			await advance(task, runtime, context, { phase: ticket.slot === null ? "admit" : "claims", polls: 0 }, (t) => {
				t.state = "running";
			});
		},
		claims: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			const claims = ticket.claims?.claims ?? [];
			if (claims.length === 0) {
				await advance(task, runtime, context, { phase: ticket.slot === null ? "admit" : "setup", step: null, polls: 0 });
				return;
			}
			const mode = ticket.claimsMode ?? config.claimsMode;
			const polls = task.state.checkpoint.polls;
			let conflicts: ReturnType<typeof findClaimConflicts> = [];
			let already = Boolean(ticket.claimsActive);
			await runtime.commit(async (tx) => {
				const doc = await tx.doc(ClaimsDoc);
				conflicts = findClaimConflicts(doc.entries, ticket.id, claims);
				already = Object.values(doc.entries).some((e) => e.ticketId === ticket.id);
				if (conflicts.length > 0 && mode === "wait") return undefined;
				if (!already || conflicts.length > 0) registerClaims(tx, doc, ticket.id, ticket.cid, claims);
				if (!already) await editTicket(tx, ticket.id, (t) => {
					t.claimsActive = true;
					addEvent(t, conflicts.length === 0
						? { kind: "claim", text: `Claims registered: ${claims.length} repo(s), ${claims.reduce((n, c) => n + c.paths.length, 0)} path(s)` }
						: { kind: "claim", level: "warn", text: `Claim overlap with ${conflicts.map((c) => c.cid).join(", ")} (${conflicts.map((c) => `${c.repo}:${c.path ?? c.symbol ?? ""}`).slice(0, 4).join("; ")}): proceeding with warning (CLAIMS=warn)` });
				});
				return undefined;
			}, context);
			if (conflicts.length > 0 && mode === "wait") {
				if (polls === 0) {
					await note(runtime, context, ticket.id, { kind: "claim", level: "warn", text: `Waiting for claim: ${conflicts.map((c) => `${c.cid} (${c.repo}:${c.path ?? c.symbol ?? ""})`).slice(0, 4).join("; ")}` });
				}
				await advance(task, runtime, context, { polls: polls + 1 });
				await nap(gatePollMs, runtime.signal, ticket.id);
				return;
			}
			await advance(task, runtime, context, { phase: "setup", step: null, polls: 0 });
		},
		setup: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			// Every way of approving (dashboard, ff approve, the tracker's status, approving an ended run)
			// passes here: the spec and plan you approved go onto the ticket, once per approval.
			if (ticket.approved !== null && ticket.attachedApproval !== ticket.approved.at) {
				for (const file of ["spec.md", "plan.md"]) await attachOnce(runtime, context, ticket, file, await readText(join(ticket.run!, file)), `approved-${ticket.approved.at}`);
				const at = ticket.approved.at;
				await runtime.commit(async (tx) => {
					await editTicket(tx, ticket.id, (t) => {
						t.attachedApproval = at;
					});
					return undefined;
				}, context);
			}
			if (config.setupCmd && !task.state.checkpoint.setupDone) {
				const warmSeed = task.state.checkpoint.warmSeed ?? null;
				if (warmSeed !== null) {
					await note(runtime, context, ticket.id, { kind: "setup", text: `SETUP_CMD skipped: warm base ${warmSeed.slice(0, 10)} seeded this worktree` });
				} else {
					const code = await exec(ticket, config.setupCmd, "setup.log", context);
					if (code !== 0) throw new Blocked(`SETUP_CMD failed (exit ${code}), see setup.log`);
				}
			}
			await advance(task, runtime, context, { phase: "verify-base", setupDone: true });
		},
		"verify-base": async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			const { ok, killed, tail, retried, ms: baseMs } = await verify(ticket, 1, false, context, "verify-1.log", 1, false);
			// Killed (out of memory): the coordinator finds a way to run the same check that fits.
			if (killed && (await canRepair(task, "verify-base"))) {
				throw new Repairable("killed", `VERIFY_CMD was killed on ${config.base} (out of memory or SIGKILL)`, `$ ${await verifyCommand()}\n${tail}`);
			}
			// Only a real failure makes the base red; a killed run says nothing, so the gate stays on.
			const red = !ok && !killed;
			if (red) log(ticket, `origin/${config.base} already fails VERIFY_CMD twice (verify-1.log): the verify gate will report, not block`);
			await advance(task, runtime, context, { phase: "test", baselineRed: red }, (t) => {
				if (!config.verifyCmd) return;
				t.verify.push({ round: 1, ok, log: "verify-1.log", ms: baseMs });
				addEvent(t, ok ? { kind: "verify", text: retried ? `VERIFY_CMD failed once on ${config.base} and passed on the second run (verify-1.log): the gate stays on` : `VERIFY_CMD passes on ${config.base}` }
					: killed ? { kind: "verify", level: "warn", text: `VERIFY_CMD was killed on ${config.base} (out of memory or SIGKILL, verify-1.log): no result, so the gate stays on. To fix: ${KILLED_HELP}` }
					: { kind: "verify", level: "warn", text: `${config.base} already fails VERIFY_CMD (verify-1.log): the verify gate will report, not block` });
			});
		},
		test: async (task, runtime, context) => {
			if (!(await runAgent(task, runtime, context, "test", 1))) return;
			const ticket = await ticketOf(task, runtime, context);
			if ((await readText(join(ticket.run!, "tests.md"))).trim() === "") throw new Blocked("test writer wrote no tests.md");
			await requireHandoff(task, runtime, context, "test", 1, stepFor(ticket, "test", 1)!);
			await onBranch(ticket, "test writer");
			// An uncommitted test is not frozen, and the coder sees it as its own work.
			const dirty = await dirtyFiles(ticket.worktree!);
			if (dirty.length > 0) throw new Blocked(`test writer left changes that are not committed: ${dirty.slice(0, 10).join(", ")}`);
			const plan = await readText(join(ticket.run!, "plan.md"));
			const planReport = latestHandoff(ticket, "plan");
			// The new tests must be red: a test that already passes proves nothing about the spec.
			const command = planReport !== null && typeof planReport.testCmd === "string" ? planReport.testCmd : planTestCmd(plan);
			if (command === "") {
				await note(runtime, context, ticket.id, { kind: "test", level: "warn", text: "plan.md has no TEST_CMD line: the factory cannot check that the new tests are red" });
			} else {
				const code = await exec(ticket, command, "test-red.log", context);
				if (code === 126 || code === 127) throw new Blocked(`TEST_CMD did not run (exit ${code}), see test-red.log`);
				if (code === 0) throw new Blocked("TEST_CMD passed before the spec was implemented (test-red.log): the new tests do not prove the spec");
				await note(runtime, context, ticket.id, { kind: "test", text: "TEST_CMD fails as it should before the code (test-red.log)" });
			}
			// Only the test files are frozen: a config or a helper the test writer changed stays free for the coder.
			const frozen = await freezeTests(ticket.worktree!, config.base, plan);
			await writeFile(join(ticket.run!, "test-files.sha256"), Object.entries(frozen).map(([f, h]) => `${h} ${f}\n`).join(""));
			const runSubs = shouldDecompose(config.subagents, ticket.taskGraph ?? null, ticket.route?.complexity ?? 0, ticket.route?.consequence ?? null);
			await advance(task, runtime, context, { phase: runSubs ? "subtasks" : "code", step: null, round: 1, frozen, ...(runSubs ? { subtasks: { index: 0, done: [] } } : {}) });
		},
		subtasks: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			const tasks = ticket.taskGraph?.tasks ?? [];
			const sub = task.state.checkpoint.subtasks ?? { index: 0, done: [] };
			if (tasks.length === 0 || sub.index >= tasks.length) {
				await advance(task, runtime, context, { phase: "verify-code", step: null });
				return;
			}
			const tdef = tasks[sub.index]!;
			const round = 100 + sub.index;
			const extra = [
				`Sub-task ${sub.index + 1}/${tasks.length} (${tdef.id}): ${tdef.title}`,
				`Acceptance criteria: ${tdef.acIds.join(", ")}`,
				`Owned write paths (do not edit any other file): ${tdef.files.join(", ")}`,
				...(tdef.testFiles?.length ? [`Owned tests: ${tdef.testFiles.join(", ")}`] : []),
				...(tdef.doneCheck ? [`Done check: ${tdef.doneCheck}`] : []),
				"Implement only this sub-task and commit it. Reply with one short line when done.",
			].join("\n");
			if (!(await runAgent(task, runtime, context, "code", round, extra))) return;
			const after = await ticketOf(task, runtime, context);
			const blocked = await readText(join(after.run!, "blocked.md"));
			if (blocked.trim() !== "") throw new Repairable("blocked", `sub-task ${tdef.id} blocked: ${blocked.slice(0, 1500)}`, blocked);
			await onBranch(after, `sub-task ${tdef.id}`);
			await keptTests(after, task.state.checkpoint.frozen, `sub-task ${tdef.id}`);
			const step = after.steps.findLast((s) => s.role === "code" && s.round === round && s.status === "done");
			const owned = [...tdef.files, ...(tdef.testFiles ?? [])];
			if (step?.headBefore !== undefined && step.headAfter !== undefined) {
				const changed = (await git(after.worktree!, "diff", "--name-only", step.headBefore, step.headAfter)).stdout.split("\n").filter(Boolean);
				const outside = changed.filter((file) => !ownsPath(owned, file));
				if (outside.length > 0) throw new Blocked(`sub-task ${tdef.id} changed files outside its ownership: ${outside.join(", ")}: revise task-graph.json`);
			}
			const check = tdef.doneCheck ?? config.verifyCmd;
			if (check !== "") {
				const code = await exec(after, check, `subtask-${tdef.id}.log`, context);
				if (code !== 0) {
					const tail = (await readText(join(after.run!, `subtask-${tdef.id}.log`))).split("\n").slice(-80).join("\n");
					throw new Repairable("verify", `sub-task ${tdef.id} done check failed (exit ${code}, subtask-${tdef.id}.log)`, `$ ${check}\n${tail}`);
				}
			}
			await advance(task, runtime, context, { subtasks: { index: sub.index + 1, done: [...sub.done, tdef.id] }, step: null }, (t) => {
				addEvent(t, { kind: "subtask", text: `Sub-task ${tdef.id} done (${sub.index + 1}/${tasks.length}): ${tdef.title}` });
			});
		},
		code: async (task, runtime, context) => {
			const round = task.state.checkpoint.round;
			if (!(await runAgent(task, runtime, context, "code", round))) return;
			const ticket = await ticketOf(task, runtime, context);
			await requireHandoff(task, runtime, context, "code", round, stepFor(ticket, "code", round)!);
			const blocked = await readText(join(ticket.run!, "blocked.md"));
			// The coordinator looks first: a tool or the sandbox that failed works again, and it finishes the
			// job; a real question about the spec stays a stop.
			if (blocked.trim() !== "") throw new Repairable("blocked", `coder blocked: ${blocked.slice(0, 1500)}`, blocked);
			await onBranch(ticket, "coder");
			await keptTests(ticket, task.state.checkpoint.frozen, "coder");
			if ((await gitOk(ticket.worktree!, "rev-list", "--count", `refs/remotes/origin/${config.base}..HEAD`)) === "0") throw new Blocked("coder made no commits");
			await updateClaimsFromChanges(runtime, context, ticket, "coder", Object.keys(task.state.checkpoint.frozen));
			await advance(task, runtime, context, { phase: "verify-code", step: null });
		},
		"verify-code": async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			const cp = task.state.checkpoint;
			const round = cp.round === 1 ? 2 : 3;
			const { ok, killed, tail, retried, ms } = await verify(ticket, round, cp.baselineRed, context, `verify-${round}.log`, 1, true);
			if (killed && (await canRepair(task, "verify-code"))) throw new Repairable("killed", `VERIFY_CMD was killed (out of memory or SIGKILL, verify-${round}.log)`, `$ ${await verifyCommand()}\n${tail}`);
			if (killed) throw new Blocked(`VERIFY_CMD was killed (out of memory or SIGKILL, verify-${round}.log): ${KILLED_HELP}`);
			const record = (t: Ticket) => {
				if (!config.verifyCmd) return;
				t.verify.push({ round, ok, log: `verify-${round}.log`, ms });
				addEvent(t, { kind: "verify", level: ok ? "info" : cp.baselineRed ? "warn" : "error", text: `VERIFY_CMD ${ok ? "passes" : "fails"}${retried && ok ? " (flaky: it failed once)" : ""} after the coder's ${cp.round === 1 ? "first" : "second"} try (verify-${round}.log)` });
				addEvent(t, { kind: "verify", level: ok ? "info" : "warn", text: `Fresh verifier ${ok ? "passed" : "failed"} in ${duration(ms)} (verify-fresh-${round}.log; fresh worktree and container)` });
			};
			if (!ok && !killed) await reroute(runtime, context, ticket, cp.round + 1, "failed verify", `VERIFY_CMD failed:\n${tail.slice(-3000)}`);
			if (ok || cp.baselineRed) {
				await advance(task, runtime, context, { phase: "docs", round: 1 }, record);
			} else if (cp.round === 1) {
				// The coder gets one more fresh session with the failure (verify-failed.md).
				await advance(task, runtime, context, { phase: "code", round: 2 }, record);
			} else {
				throw new Repairable("verify", "VERIFY_CMD still fails after the coder's second try, see verify-3.log", `$ ${config.verifyCmd}\n${tail}`);
			}
		},
		docs: async (task, runtime, context) => {
			const docTicket = await ticketOf(task, runtime, context);
			if (docTicket.type === "chore" || docTicket.trigger?.kind === "chore") {
				await advance(task, runtime, context, { phase: "runtime", step: null }, (t) => addEvent(t, { kind: "docs", text: "Docs writer skipped (chore ticket)" }));
				return;
			}
			if (await hasRole(config.here, "docs")) {
				if (!(await runAgent(task, runtime, context, "docs", 1))) return;
				const after = await ticketOf(task, runtime, context);
				await requireHandoff(task, runtime, context, "docs", 1, stepFor(after, "docs", 1)!);
				await onBranch(after, "docs writer");
				await keptTests(after, task.state.checkpoint.frozen, "docs writer");
			}
			await advance(task, runtime, context, { phase: "runtime", step: null });
		},
		runtime: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			// shortcut: one browser check per run, before the first review. A fix round that changes UI
			// reuses the result; make this a per-round check when that matters.
			const why = !config.runtimeCheck
				? "RUNTIME_CHECK is off"
				: !(await hasRole(config.here, "runtime"))
					? "there is no runtime agent (agents/runtime.md)"
					: !(await touchesUi(ticket.worktree!))
						? "the change touches no UI file"
						: null;
			if (why !== null) {
				await advance(task, runtime, context, { phase: "sync-base", step: null }, (t) => {
					t.runtime = { verdict: "skipped", reason: why };
					if (config.runtimeCheck) addEvent(t, { kind: "runtime", text: `Browser check skipped: ${why}` });
				});
				return;
			}
			if (!(await runAgent(task, runtime, context, "runtime", 1))) return;
			const after = await ticketOf(task, runtime, context);
			await readOnly(after, task.state.checkpoint.stepHead, "runtime checker");
			const check = await readText(join(after.run!, "runtime.md"));
			if (check.trim() === "") throw new Blocked("runtime checker wrote no runtime.md");
			const verdict = /^VERDICT: FAIL$/m.test(check) ? "FAIL" : /^VERDICT: PASS$/m.test(check) ? "PASS" : "not run";
			// Named screenshots saved under RUN_DIR/screenshots: these are uploaded after the PR opens.
			const shots = (await readdir(join(after.run!, "screenshots")).catch(() => [] as string[]))
				.filter((f) => /\.(?:png|jpe?g|webp|gif)$/i.test(f)).sort();
			await advance(task, runtime, context, { phase: "sync-base", step: null }, (t) => {
				t.runtime = { verdict };
				t.screenshots = shots;
				addEvent(t, { kind: "runtime", level: verdict === "FAIL" ? "warn" : "info", text: `Browser check: ${verdict} (runtime.md${shots.length > 0 ? `, ${shots.length} screenshot(s)` : ""})` });
			});
		},
		"sync-base": async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			// The base may move during a long run: bring it in before the review, or the PR conflicts.
			const fetched = await git(ticket.worktree!, "fetch", "-q", "origin", config.base);
			if (fetched.code !== 0) throw new Blocked(`git fetch origin ${config.base}: ${fetched.stderr.trim()}`);
			const merged = await git(ticket.worktree!, "merge", "--no-edit", `refs/remotes/origin/${config.base}`);
			if (merged.code !== 0) {
				// A conflict is the coordinator's job: it knows both intents. Abort here, so the worktree is clean.
				const conflicts = (await gitOk(ticket.worktree!, "status", "--porcelain")).split("\n").map((l) => l.slice(3).trim()).filter((f) => f !== "");
				await git(ticket.worktree!, "merge", "--abort");
				throw new Repairable("conflict", `the base moved and origin/${config.base} conflicts with ${ticket.branch}: ${conflicts.join(", ") || "unknown files"}`, `$ git merge origin/${config.base}\n\n${merged.stdout}\n${merged.stderr}\n\nConflicting files:\n${conflicts.join("\n")}`);
			}
			const moved = !/Already up to date/i.test(merged.stdout);
			// The base's own changes can break this branch: the check runs on the merge.
			const { ok, killed, tail, ms: syncMs } = await verify(ticket, 0, task.state.checkpoint.baselineRed, context, "verify-sync.log", 1, true);
			if (killed && (await canRepair(task, "sync-base"))) throw new Repairable("killed", "VERIFY_CMD was killed after the base merge (out of memory or SIGKILL)", `$ ${await verifyCommand()}\n${tail}`);
			if (killed) throw new Blocked(`VERIFY_CMD was killed after the base merge (out of memory or SIGKILL, verify-sync.log): ${KILLED_HELP}`);
			if (!ok && !task.state.checkpoint.baselineRed) throw new Repairable("verify", "VERIFY_CMD fails after the base merge (verify-sync.log)", `$ ${await verifyCommand()}\n${tail}`);
			const syncedBaseSha = (await git(ticket.worktree!, "rev-parse", `refs/remotes/origin/${config.base}`)).stdout.trim();
			await advance(task, runtime, context, { phase: "pr-summary", step: null }, (t) => {
				t.baseSynced = true;
				if (syncedBaseSha !== "") t.checkedBaseSha = syncedBaseSha;
				addEvent(t, { kind: "git", text: moved ? `Merged origin/${config.base} into ${t.branch}` : `The base did not move: origin/${config.base} is already in ${t.branch}` });
				if (config.verifyCmd) {
					addEvent(t, { kind: "verify", level: ok ? "info" : "warn", text: `VERIFY_CMD ${ok ? "passes" : "fails"} after the base merge (verify-sync.log)` });
					addEvent(t, { kind: "verify", level: ok ? "info" : "warn", text: `Fresh verifier ${ok ? "passed" : "failed"} in ${duration(syncMs)} (verify-fresh-sync.log; fresh worktree and container)` });
				}
			});
		},
		"pr-summary": async (task, runtime, context) => {
			if (!(await runAgent(task, runtime, context, "pr-summary", 1))) return;
			const ticket = await ticketOf(task, runtime, context);
			await readOnly(ticket, task.state.checkpoint.stepHead, "PR summary writer");
			if (!(await readText(join(ticket.run!, "pr-title.txt"))).trim() || !(await readText(join(ticket.run!, "pr-body.md"))).trim()) {
				throw new Blocked("PR summary writer wrote no title or body");
			}
			const risk = await riskOf(ticket);
			const body = withRiskSection(await readText(join(ticket.run!, "pr-body.md")), risk);
			await writeFile(join(ticket.run!, "pr-body.md"), body);
			await advance(task, runtime, context, { phase: "pr", step: null }, (t) => {
				t.risk = risk;
				addEvent(t, { kind: "pr", level: risk.level === "high" ? "warn" : "info", text: `Risk: ${risk.level}${risk.failSafe ? " (fail safe high)" : ""}${risk.reasons.length > 0 ? `: ${risk.reasons.slice(0, 3).join("; ")}` : ""}`.slice(0, 400) });
			});
		},
		pr: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			// The backend PRs go first: the frontend PR links them.
			const backendPrs = await pushBackends(ticket, runtime, context);
			const pushed = await pushSafely(ticket, runtime, context);
			let pr = ticket.pr ?? (await gitHost.prFor(ticket.worktree!, ticket.branch!));
			let assigned = "";
			const title = await scrub(runtime, context, ticket, "the PR title", (await readText(join(ticket.run!, "pr-title.txt"))).trim());
			if (pr !== null) await linkBackendPrs(runtime, context, ticket, pr, ticket.backendPrs ?? [], backendPrs);
			if (pr === null) {
				const body = await scrub(runtime, context, ticket, "the PR body", withBackendPrs(await readText(join(ticket.run!, "pr-body.md")), backendPrs));
				pr = await gitHost.createDraft(ticket.worktree!, config.base, ticket.branch!, title, body);
				if (config.prLabel) await gitHost.addLabel(ticket.worktree!, pr, config.prLabel).catch((e) => log(ticket, `label: ${e instanceof Error ? e.message : e}`));
				// Only a PR the factory opens; a failure is said, and the run goes on.
				const who = config.prAssignees.join(", ");
				if (who) {
					assigned = await gitHost.addAssignees(ticket.worktree!, pr, config.prAssignees).then(
						() => `PR assigned to ${who}`,
						(e) => `Could not assign the PR to ${who}: ${e instanceof Error ? e.message : e}`,
					);
					log(ticket, assigned);
				}
			}
			// Upload named screenshots to the PR's assets branch (never the PR branch), redacting names.
			const urls = [...(ticket.screenshotUrls ?? [])];
			for (const name of ticket.screenshots ?? []) {
				if (urls.some((u) => u.name === name)) continue;
				if (gitHost.uploadImage === undefined) break;
				const content = await readFile(join(ticket.run!, "screenshots", name)).catch(() => null);
				if (content === null) continue;
				const url = await gitHost.uploadImage(ticket.worktree!, pr, name, content.toString("base64"), config.base).catch(() => null);
				if (url !== null) urls.push({ name: redact(name).text, url });
			}
			if (title) {
				const body = withBackendPrs(await readText(join(ticket.run!, "pr-body.md")), backendPrs);
				const withShots = prBodyWithScreenshots({ ...ticket, screenshotUrls: urls }, body);
				await gitHost.edit(ticket.worktree!, pr, title, await scrub(runtime, context, ticket, "the PR body", withShots)).catch((e) => log(ticket, `PR edit: ${e instanceof Error ? e.message : e}`));
			}
			log(ticket, `PR ${pr}`);
			// The PR is up: the ticket waits on engineers from here (review and judge only add to the PR).
			await setStatus(runtime, context, ticket, config.statuses.inReview);
			await advance(task, runtime, context, { phase: "review", round: 1 }, (t) => {
				addEvent(t, { kind: "pr", text: `${t.pr === null ? "Draft PR opened" : "PR"}: ${pr} (branch ${t.branch} pushed)` });
				if (assigned) addEvent(t, { kind: "pr", text: assigned, ...(assigned.startsWith("Could not") ? { level: "warn" as const } : {}) });
				t.pr = pr;
				t.screenshotUrls = urls;
				t.prePushPassed = pushed.hookPassed;
				t.secretScanPassed = true;
			}, { key: `pr:${ticket.id}:${pr}`, input: () => ({ step: null, actor: "factory", kind: "merge", decision: "opened", summary: `Draft PR ${pr} opened on ${ticket.branch}`, evidence: { pr } }) });
		},
			review: async (task, runtime, context) => {
			const round = task.state.checkpoint.round;
			if (config.reviewLenses.length > 1) {
				if (!(await runLensReview(task, runtime, context, round))) return;
			} else if (!(await runAgent(task, runtime, context, "review", round))) return;
			const ticket = await ticketOf(task, runtime, context);
			await readOnly(ticket, task.state.checkpoint.stepHead, "reviewer");
			const file = `review-${round}.md`;
			const review = await readText(join(ticket.run!, file));
			if (review.trim() === "") throw new Blocked(`reviewer wrote no ${file}`);
			const report = await requireHandoff(task, runtime, context, "review", round, stepFor(ticket, "review", round)!);
			// The verdict comes from the validated handoff, and a P1 or P2 in the body wins over it: a model
			// can write PASS under a finding it just made.
			const lastLine = review.split("\n").map((l) => l.trim()).filter((l) => l !== "").at(-1) ?? "";
			const declared = /^VERDICT: (PASS|FIX)$/.exec(lastLine)?.[1] ?? null;
			const bodyBlocking = review.split("\n").find((l) => BLOCKING.test(l))?.trim() ?? null;
			const findings = Array.isArray(report.findings) ? (report.findings as { severity?: string; text?: string }[]) : [];
			const reportBlocking = findings.find((f) => f.severity === "P1" || f.severity === "P2");
			const blocking = bodyBlocking ?? (reportBlocking === undefined ? null : `${reportBlocking.severity ?? "P1"} ${reportBlocking.text ?? ""}`.trim());
			const verdict = report.verdict === "PASS" && blocking === null ? "PASS" : "FIX";
			const conflict = declared === "PASS" && blocking !== null
				? `the VERDICT line says PASS, but this finding is P1 or P2: ${blocking.slice(0, 200)}`
				: declared === null ? `the last line is not VERDICT: PASS or VERDICT: FIX: ${lastLine.slice(0, 200)}` : null;
			const inline = (Array.isArray(report.comments) ? report.comments : []).flatMap((c): InlineComment[] => {
				const x = c as Record<string, unknown>;
				if (typeof x.path !== "string" || !Number.isInteger(x.line) || typeof x.body !== "string" || x.body.trim() === "") return [];
				const start = Number.isInteger(x.start_line) && (x.start_line as number) >= 1 && (x.start_line as number) < (x.line as number) ? (x.start_line as number) : undefined;
				return [{ path: x.path.replace(/^\.\//, ""), line: x.line as number, ...(start !== undefined ? { start_line: start } : {}), body: x.body }];
			}).slice(0, 10);
			let posted = "";
			if ((await runtime.memo<boolean>(`pr-comment:review-${round}`, context)) === undefined) {
				await runtime.memo(`pr-comment:review-${round}`, true, context);
				posted = await postReview(runtime, context, ticket, round, review, inline);
			}
			const last = verdict === "PASS" || round >= config.maxReviewRounds;
			if (verdict === "FIX" && !last) await reroute(runtime, context, ticket, round + 1, "FIX review", `${review}\n${await readText(join(ticket.run!, "verify-failed.md"))}`);
			await advance(task, runtime, context, { phase: last ? (task.state.checkpoint.fixed ? "pr-summary-2" : "judge") : "fix", step: null, verdict }, (t) => {
				t.reviews.push({ round, verdict, file });
				const end = verdict === "FIX" && last ? ` (no rounds left: MAX_REVIEW_ROUNDS=${config.maxReviewRounds})` : "";
				addEvent(t, { kind: "review", level: verdict === "PASS" ? "info" : "warn", text: `Review ${round}: ${verdict}${end}; posted on the PR${posted}` });
				if (conflict !== null) addEvent(t, { kind: "review", level: "warn", text: `Review ${round}: ${conflict}` });
			}, { key: `verdict:${ticket.id}:${round}`, input: (t) => ({ step: latestDone(t, "review")?.name ?? null, actor: "agent:review", kind: "verdict", decision: verdict, summary: (conflict ? `${verdict}: ${conflict}` : review.split("\n").find((l) => l.trim() !== "") ?? `Review ${round}: ${verdict}`).slice(0, 400), evidence: { file, pr: t.pr }, model: latestDone(t, "review")?.model ?? null }) });
		},
		fix: async (task, runtime, context) => {
			const round = task.state.checkpoint.round;
			if (!(await runAgent(task, runtime, context, "fix", round))) return;
			const ticket = await ticketOf(task, runtime, context);
			await requireHandoff(task, runtime, context, "fix", round, stepFor(ticket, "fix", round)!);
			await onBranch(ticket, "fixer");
			await keptTests(ticket, task.state.checkpoint.frozen, "fixer");
			await updateClaimsFromChanges(runtime, context, ticket, "fixer", Object.keys(task.state.checkpoint.frozen));
			// A failure goes to the next reviewer as verify-failed.md, who must count it as a P1.
			const { ok, retried, ms: fixMs } = await verify(ticket, 3 + round, task.state.checkpoint.baselineRed, context, `verify-${3 + round}.log`, 1, true);
			await advance(task, runtime, context, { phase: "push-fix", step: null, fixed: true }, (t) => {
				if (!config.verifyCmd) return;
				t.verify.push({ round: 3 + round, ok, log: `verify-${3 + round}.log`, ms: fixMs });
				addEvent(t, { kind: "verify", level: ok ? "info" : "warn", text: `VERIFY_CMD ${ok ? "passes" : "fails"}${retried && ok ? " (flaky: it failed once)" : ""} after fix ${round} (verify-${3 + round}.log)` });
				addEvent(t, { kind: "verify", level: ok ? "info" : "warn", text: `Fresh verifier ${ok ? "passed" : "failed"} in ${duration(fixMs)} (verify-fresh-${3 + round}.log; fresh worktree and container)` });
			});
		},
		"push-fix": async (task, runtime, context) => {
			// Its own phase: a refused push goes to the coordinator, and only the push runs again.
			const ticket = await ticketOf(task, runtime, context);
			const backendPrs = await pushBackends(ticket, runtime, context);
			const pushed = await pushSafely(ticket, runtime, context);
			// A fix that first touched a backend repo: the frontend PR links its new PR too.
			if (ticket.pr) await linkBackendPrs(runtime, context, ticket, ticket.pr, ticket.backendPrs ?? [], backendPrs);
			await advance(task, runtime, context, { phase: "review", round: task.state.checkpoint.round + 1, step: null }, (t) => {
				t.prePushPassed = pushed.hookPassed;
				t.secretScanPassed = true;
				addEvent(t, { kind: "git", text: `Fixes pushed to ${ticket.branch}` });
			});
		},
		"pr-summary-2": async (task, runtime, context) => {
			// The code changed since the first summary.
			if (!(await runAgent(task, runtime, context, "pr-summary", 2))) return;
			const ticket = await ticketOf(task, runtime, context);
			await readOnly(ticket, task.state.checkpoint.stepHead, "PR summary writer");
			const risk = await riskOf(ticket);
			const title = (await readText(join(ticket.run!, "pr-title.txt"))).trim();
			const body = withRiskSection(withBackendPrs(await readText(join(ticket.run!, "pr-body.md")), ticket.backendPrs ?? []), risk);
			if (title && body.trim()) {
				const [t, b] = [await scrub(runtime, context, ticket, "the PR title", title), await scrub(runtime, context, ticket, "the PR body", prBodyWithScreenshots(ticket, body))];
				await gitHost.edit(ticket.worktree!, ticket.pr!, t, b).catch((e) => log(ticket, `PR edit: ${e instanceof Error ? e.message : e}`));
			}
			await advance(task, runtime, context, { phase: "judge", step: null }, (t) => {
				t.risk = risk;
			});
		},
		judge: async (task, runtime, context) => {
			// Best effort: a failed judge is logged and the ticket carries on.
			let judge: JudgeReport | null = null;
			let ticket: Ticket | null = null;
			let skipped = "";
			try {
				const judgedTicket = await ticketOf(task, runtime, context);
				if (judgedTicket.type === "chore" || judgedTicket.trigger?.kind === "chore") {
					skipped = "chore ticket: judge skipped";
					ticket = judgedTicket;
				} else {
					if (!(await runAgent(task, runtime, context, "judge", 1))) return;
				ticket = await ticketOf(task, runtime, context);
				const parsed = validateHandoff("judge", await readText(join(ticket.run!, "judge.json")), "judge.json");
				if (!parsed.ok) throw new Blocked(parsed.faults.join("; "));
				const report = judgeReport(parsed.value);
				if (report !== null) {
					await recordHandoff(runtime, context, ticket, "judge", stepFor(ticket, "judge", 1)!, parsed.value);
					judge = report;
					const met = report.criteria.filter((c) => c.status === "met").length;
					const text = `Judge: ${report.score}/5. ${report.summary}\nCriteria met: ${met}/${report.criteria.length}. Hallucinations: ${report.hallucinations.length}.\n`;
					await writeFile(join(ticket.run!, "judge.txt"), text);
					// A prompt fix becomes a lesson for the role it names, so the next run reads it.
					for (const s of report.promptSuggestions) if (s.suggestion.trim() !== "") await learn(config.stateDir, `${s.agent}: ${s.suggestion}`, ticket.cid);
					if ((await runtime.memo<boolean>("pr-comment:judge", context)) === undefined) {
						await runtime.memo("pr-comment:judge", true, context);
						await gitHost.comment(ticket.worktree!, ticket.pr!, await scrub(runtime, context, ticket, "the judge's comment", text)).catch(() => undefined);
					}
				}
				}
			} catch (error) {
				if (error instanceof Blocked) skipped = error.message;
				else if (error instanceof SyntaxError) skipped = `judge.json is not valid JSON: ${error.message}`;
				else throw error;
			}
			if (skipped !== "") deps.log(`judge skipped: ${skipped}`);
			// A dirty worktree is not a failed judge: the ticket stops, the same as every other reader.
			if (ticket !== null) await readOnly(ticket, task.state.checkpoint.stepHead, "judge");
			await advance(task, runtime, context, { phase: "report", step: null }, (t) => {
				t.judge = judge;
				addEvent(t, judge ? { kind: "review", text: `Judge: ${judge.score}/5. ${judge.summary}`.slice(0, 400) } : { kind: "review", level: "warn", text: `Judge skipped (best effort${skipped === "" ? "" : `: ${skipped.slice(0, 300)}`})` });
			}, { key: `judge:${ticket?.id ?? task.input.ticketId}`, input: (t) => ({ step: latestDone(t, "judge")?.name ?? null, actor: "agent:judge", kind: "judge", decision: judge ? String(judge.score) : "skipped", summary: judge ? `${judge.score}/5: ${judge.summary}` : `Judge skipped: ${skipped || "no report"}`, evidence: { file: "judge.txt" }, model: latestDone(t, "judge")?.model ?? null }) });
		},
		report: async (task, runtime, context) => {
			const ticket = await ticketOf(task, runtime, context);
			const judged = ticket.judge;
			const unmet = judged?.criteria.filter((c) => c.status === "not_met") ?? [];
			// The judge can keep the PR a draft: an unmet criterion or a low score is not a pass.
			const why = task.state.checkpoint.verdict !== "PASS"
				? `AI review still has P1/P2 findings after ${config.maxReviewRounds} rounds.`
				: unmet.length > 0
					? `The judge found ${unmet.length} acceptance criterion(s) not met: ${unmet.map((c) => c.id || c.text).join(", ")}.`
					: judged !== null && judged.score < config.judgeMinScore
						? `The judge scored the run ${judged.score}/5, below JUDGE_MIN_SCORE=${config.judgeMinScore}.`
						: "";
			const pass = why === "";
			const graded = judged ? ` Judge score: ${judged.score}/5.` : "";
			if (pass) await gitHost.ready(ticket.worktree!, ticket.pr!).catch(() => undefined);
			let mergedFiles: string[] = [];
			let mergeNote = "";
			let mergedSha: string | null = null;
			let refusal = "";
			const autoOn = deps.autoMerge?.() ?? config.autoMerge;
			if (pass && autoOn && ticket.pr !== null) {
				const reasons: string[] = [];
				if ((ticket.risk?.level ?? "high") !== "low") reasons.push(`risk is ${ticket.risk?.level ?? "missing"} (only low risk auto-merges)`);
				if ((ticket.reviews.at(-1)?.verdict ?? "FIX") !== "PASS") reasons.push("AI review did not pass");
				if (ticket.judge === null || ticket.judge.score < config.judgeMinScore) reasons.push(`judge score ${ticket.judge?.score ?? "missing"} is below JUDGE_MIN_SCORE=${config.judgeMinScore}`);
				const lastVerify = ticket.verify.at(-1);
				if (config.verifyCmd && (lastVerify === undefined || !lastVerify.ok)) reasons.push("VERIFY_CMD did not pass");
				if (ticket.prePushPassed !== true) reasons.push("pre-push hook did not pass");
				if (ticket.secretScanPassed !== true) reasons.push("secret scan did not pass");
				if (ticket.baseSynced !== true) reasons.push("base branch was not synced");
				if (ticket.human?.state === "OPEN" && askingForChanges(ticket.human.comments)) reasons.push("a human comment asks for changes");
				const checks = await gitHost.checks?.(ticket.worktree!, ticket.pr).catch(() => []);
				const badChecks = (checks ?? []).filter((c) => c.bucket !== "pass" && c.bucket !== "skipping");
				if (badChecks.length > 0) reasons.push(`CI checks not green: ${badChecks.map((c) => `${c.name} (${c.bucket})`).join(", ")}`);
				if (reasons.length > 0) {
					refusal = reasons.join("; ");
					mergeNote = `Auto-merge refused: ${refusal}`;
					await prCommentOnce(runtime, context, ticket, "auto-merge", `Auto-merge refused: ${refusal}. This PR needs a human reviewer.`);
					log(ticket, mergeNote);
				} else {
					const result: { merged: boolean; sha?: string; message?: string } = await gitHost.merge(ticket.worktree!, ticket.pr, config.autoMergeMethod).catch((e: unknown) => ({ merged: false, message: message(e) }));
					if (result.merged) {
						mergedSha = result.sha ?? null;
						mergedFiles = await changedFiles(ticket.worktree!).catch(() => []);
						const allowed = `low risk, review PASS, judge ${ticket.judge?.score ?? "?"}/5, VERIFY_CMD passed, pre-push passed, secret scan clean, base synced, CI green, no blocking human comment`;
						mergeNote = `Auto-merged by the factory (${config.autoMergeMethod}): ${allowed}`;
						await prCommentOnce(runtime, context, ticket, "auto-merge", `Merged automatically by the factory: ${allowed}.`);
						log(ticket, mergeNote);
					} else {
						refusal = result.message ?? "merge was refused";
						mergeNote = `Auto-merge refused by GitHub: ${refusal}`;
						await prCommentOnce(runtime, context, ticket, "auto-merge", `Auto-merge refused by GitHub: ${refusal}. This PR needs a human.`);
						log(ticket, mergeNote);
					}
				}
			}
			await commentOnce(runtime, context, ticket, "report", pass
				? `PR ready for human review: ${ticket.pr}\nAI review passed (no P1/P2).${graded}`
				: `PR (draft): ${ticket.pr}\n${why} Needs a human. See PR comments.${graded}`);
			await setStatus(runtime, context, ticket, config.statuses.inReview);
			await finish(task, runtime, context, { outcome: pass ? "in_review" : "draft", pr: ticket.pr, reason: null }, (t) => {
				t.state = "in_review";
				t.phase = "report";
				if (!pass) addEvent(t, { kind: "review", level: "warn", text: `PR stays a draft: ${why}` });
				if (mergeNote !== "") addEvent(t, { kind: "pr", level: mergedSha ? "info" : "warn", text: mergeNote.slice(0, 500) });
				if (mergedSha !== null) {
					t.human = { at: Date.now(), state: "MERGED", comments: [], mergeCommit: mergedSha, prUrl: ticket.pr, branch: ticket.branch, mergedAt: Date.now(), changedFiles: mergedFiles };
					t.mergedBy = { by: "factory", reason: mergeNote, at: Date.now() };
				} else if (refusal !== "") {
					t.mergedBy = null;
				}
			});
		},
	};

	/**
	 * Call the coordinator for a Repairable failure: the failure goes to RUN_DIR/failure-<n>.md, and the
	 * checkpoint records the repair. False when MAX_REPAIRS for this phase are used (the ticket blocks).
	 */
	const startRepair = async (task: T, runtime: R, context: Context, phase: Phase, error: Repairable): Promise<boolean> => {
		if (config.maxRepairs <= 0 || !(await hasRole(config.here, "coordinate"))) return false;
		const cp = task.state.checkpoint;
		const repairs = cp.repairs ?? {};
		const tries = (repairs[phase] ?? 0) + 1;
		if (tries > config.maxRepairs) return false;
		const n = Object.values(repairs).reduce((a, b) => a + b, 0) + 1;
		const ticket = await ticketOf(task, runtime, context);
		const base = ticket.verify.find((v) => v.round === 1);
		const baseCheck = !config.verifyCmd ? "no VERIFY_CMD is set"
			: base === undefined ? "not run yet"
			: base.ok ? `VERIFY_CMD (${config.verifyCmd}) passed on ${config.base}`
			: cp.baselineRed ? `VERIFY_CMD (${config.verifyCmd}) already failed on ${config.base} before this ticket (verify-1.log)`
			: `VERIFY_CMD (${config.verifyCmd}) did not finish on ${config.base} (killed, verify-1.log): no result`;
		const did = error.kind === "push" ? `git push origin HEAD:refs/heads/${ticket.branch}${container(ticket) !== null ? ". The repo's pre-push hook runs in the sandbox first (pre-push.log), where the dependencies were installed" : " (this runs the repo's pre-push hooks on the branch)"}`
			: error.kind === "scope" ? "the factory's check that the push holds only what the ticket needs (no build output, caches, logs, editor files, run-folder files, or a lockfile changed without a package.json)"
			: error.kind === "secrets" ? "the factory's secret scan of everything the push would send: added lines, added files, commit messages"
			: error.kind === "conflict" ? `git merge origin/${config.base} in the ticket's worktree. The merge stopped on a conflict and was aborted. The files are in the output`
			: error.kind === "blocked" ? `the coder (${cp.step ? `${cp.step.role}-${cp.step.round}-${cp.step.attempt}` : "the step"}) stopped and wrote blocked.md (below). Its work, committed or not, is in the worktree`
			: error.kind === "killed" ? `VERIFY_CMD in the sandbox: ${await verifyCommand()}${config.verifyCmd !== (await verifyCommand()) ? ` (the learned way to run ${config.verifyCmd})` : ""}. It was killed by the system before it finished: no result. The sandbox has the memory Docker gives it${config.sandboxArgs.length ? ` (SANDBOX_ARGS: ${config.sandboxArgs.join(" ")})` : " (no SANDBOX_ARGS limit)"}`
			: `VERIFY_CMD: ${await verifyCommand()}`;
		const earlier = Array.from({ length: n - 1 }, (_, i) => `failure-${i + 1}.md, repair-${i + 1}.md`).join("; ") || "none";
		const tracking = `refs/remotes/origin/${ticket.branch}`;
		const since = (await git(ticket.worktree!, "rev-parse", "-q", "--verify", tracking)).code === 0 ? tracking : `refs/remotes/origin/${config.base}`;
		const output = redact(error.details).text.split("\n").slice(-200).join("\n");
		// The memory the sandbox really has: a heap limit (--max-old-space-size) must stay well below it.
		const name = container(ticket);
		let memory = "";
		if (name !== null && (error.kind === "killed" || error.kind === "blocked" || error.kind === "verify")) {
			const limit = Number((await run("docker", ["inspect", "-f", "{{.HostConfig.Memory}}", name])).stdout.trim()) || 0;
			const total = Number((await run("docker", ["info", "--format", "{{.MemTotal}}"])).stdout.trim()) || 0;
			const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
			if (limit || total) memory = `- Sandbox memory: ${limit ? gb(limit) : `no limit of its own; Docker has ${gb(total)} for everything`}. Keep any Node heap (--max-old-space-size) well below it.`;
		}
		await writeFile(join(ticket.run!, `failure-${n}.md`), [
			`# Failure ${n}: ${label(phase)}`,
			"",
			`- Kind: ${error.kind}`,
			`- Phase: ${phase} (${label(phase)}); this is try ${tries} of ${config.maxRepairs} for it`,
			`- What failed: ${error.message}`,
			`- What the factory ran: ${did}`,
			`- Ticket: ${ticket.cid}, branch ${ticket.branch}, HEAD ${(await head(ticket.worktree!)).slice(0, 12)}`,
			`- BASE: refs/remotes/origin/${config.base}`,
			`- SINCE (what the remote already has): ${since}`,
			`- The base before this ticket: ${baseCheck}`,
			`- Earlier repairs in this run: ${earlier}`,
			...(memory ? [memory] : []),
			"",
			"## Output",
			"",
			"```",
			output,
			"```",
			"",
		].join("\n"));
		// The phase's own finished step (the coder's) is kept: after the repair it is not run again.
		await advance(task, runtime, context, { repair: { n, phase, kind: error.kind, resume: cp.step }, repairs: { ...repairs, [phase]: tries }, step: null }, (t) => {
			addEvent(t, { kind: "repair", level: "warn", text: `Coordinator called (${tries}/${config.maxRepairs} for "${label(phase)}"): ${error.message}` });
		}, { key: `repair:${ticket.id}:${n}`, input: () => ({ step: `coordinate-${n}`, actor: "factory", kind: "repair", decision: error.kind, summary: error.message, evidence: { file: `failure-${n}.md` } }) });
		return true;
	};
	/** The coordinator's step, then its checks; the failed phase runs again after it. */
	const coordinate = async (task: T, runtime: R, context: Context) => {
		const rep = task.state.checkpoint.repair!;
		if (!(await runAgent(task, runtime, context, "coordinate", rep.n))) return;
		const ticket = await ticketOf(task, runtime, context);
		await onBranch(ticket, "coordinator");
		if (Object.keys(task.state.checkpoint.frozen ?? {}).length > 0) await keptTests(ticket, task.state.checkpoint.frozen, "coordinator");
		const report = await readText(join(ticket.run!, `repair-${rep.n}.md`));
		const lesson = report.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("LESSON:")).at(-1)?.slice(7).trim() ?? "";
		if (lesson !== "" && !/^none\.?$/i.test(lesson)) {
			const kept = await learn(config.stateDir, lesson, ticket.cid);
			if (kept !== null) await note(runtime, context, ticket.id, { kind: "lesson", text: `Lesson for the next agents: ${kept}` });
		}
		// A killed check: the coordinator names a way to run the same check that fits (VERIFY: <command>).
		const proposed = report.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("VERIFY:")).at(-1)?.slice(7).trim().replace(/^`|`$/g, "") ?? "";
		if (proposed !== "" && config.verifyCmd) {
			const problem = await learnVerify(config.stateDir, config.verifyCmd, proposed, ticket.cid);
			await note(runtime, context, ticket.id, problem === null
				? { kind: "lesson", text: `VERIFY_CMD now runs as: ${proposed} (learned by the coordinator; state/verify.json, delete it to go back)` }
				: { kind: "guard", level: "warn", text: `The coordinator's way to run VERIFY_CMD was refused: ${problem}` });
		}
		const blocked = (await readText(join(ticket.run!, "blocked.md"))).trim();
		if (blocked !== "") throw new Blocked(`the coordinator could not fix it: ${redact(blocked).text.slice(0, 1500)}`);
		const summary = (report.split("\n").find((l) => l.trim() !== "")?.trim() ?? "no report").replace(/[.\s]+$/, "");
		await advance(task, runtime, context, { repair: null, step: rep.resume ?? null }, (t) => {
			addEvent(t, { kind: "repair", text: `Coordinator: ${redact(summary).text.slice(0, 300)}. "${label(rep.phase)}" runs again` });
		}, { key: `coordinator:${ticket.id}:${rep.n}`, input: () => ({ step: `coordinate-${rep.n}`, actor: "agent:coordinate", kind: "repair", decision: lesson === "" || /^none\.?$/i.test(lesson) ? "no-lesson" : "lesson", summary: redact(summary).text.slice(0, 500), evidence: { file: `repair-${rep.n}.md` } }) });
	};

	/** Every phase: a Blocked error (or any other failure) blocks the ticket instead of faulting the task. */
	const guarded = (phase: Phase): Handler => async (task, runtime, context) => {
		const budgetTicket = await ticketOf(task, runtime, context);
		const budget = budgetState(budgetTicket, config.ticketBudgetUsd);
		if (budget.exceeded && !budgetTicket.paused) {
			await runtime.commit(async (tx) => {
				await editTicket(tx, budgetTicket.id, (t) => {
					if (t.paused) return;
					t.paused = { at: Date.now(), reason: "ticket budget" };
					addEvent(t, { kind: "budget", level: "warn", text: `Paused: ticket budget reached (${usd(budget.spent)} of ${usd(budget.limit)}); raise it with ff budget ${t.cid} <usd>` });
				});
				return { status: "running", checkpoint: { ...task.state.checkpoint, polls: task.state.checkpoint.polls + 1 } };
			}, context);
			await nap(gatePollMs, runtime.signal, task.input.ticketId);
			return;

		}
		// Paused: hold before the phase (a waiting phase must commit a changed checkpoint).
		if ((await ticketOf(task, runtime, context)).paused) {
			await runtime.commit(async (_tx, current) => ({ status: "running", checkpoint: { ...current.state.checkpoint, polls: current.state.checkpoint.polls + 1 } }), context);
			await nap(gatePollMs, runtime.signal, task.input.ticketId);
			return;
		}
		const repairing = Boolean(task.state.checkpoint.repair);
		try {
			if (repairing) await coordinate(task, runtime, context);
			else await phases[phase](task, runtime, context);
		} catch (error) {
			if (runtime.signal.aborted) throw error; // stopping or closing: the abort handler or the next run decides
			// A failure code may fix goes to the coordinator first (never a failure of the coordinator itself).
			if (error instanceof Repairable && !repairing && (await startRepair(task, runtime, context, phase, error))) return;
			const ticket = await ticketOf(task, runtime, context);
			// A deleted ticket: say so plainly, and do not post to it (every call would fail the same way).
			const gone = error instanceof TicketGone;
			const reason = gone
				? `${error.message}${ticket.source?.kind === "sentry" ? ": make a new one with New ClickUp ticket (or Fix this on the Sentry issue)" : ticket.source?.kind === "prompt" ? ": create a new prompt ticket, or Remove it from the runs list" : ticket.source?.kind === "github" ? ": reopen the issue, or Remove it from the runs list" : ": restore it in ClickUp, then Run again, or Remove it"}`
				: error instanceof Error ? error.message : String(error);
			deps.log(`${ticket.cid} FAIL in ${phase}: ${reason}`);
			if (!gone) {
				await commentOnce(runtime, context, ticket, `fail:${phase}`, `Factory stopped: ${reason}\nLogs: ${ticket.run}\nTo retry: ff run ${ticket.cid}`);
				await setStatus(runtime, context, ticket, config.statuses.blocked);
			}
			await finish(task, runtime, context, { outcome: "blocked", pr: ticket.pr, reason }, (t) => {
				t.state = "blocked";
				t.phase = phase;
				t.blocked = `${phase}: ${reason}`;
				t.gone = gone;
			});
		}
	};

	const Pipeline = defineTask<PipelineInput, Checkpoint, PipelineResult>({
		name: "factory.pipeline",
		version: 1,
		initial,
		phases: Object.fromEntries((Object.keys(phases) as Phase[]).map((p) => [p, guarded(p)])) as never,
		// Stop (ff stop, or the dashboard): owned step conversations are aborted first, bottom-up.
		abort: async (task, runtime, context) => {
			wake(); // a slot is free: queued tickets look now
		const abortedTicket = await ticketOf(task as T, runtime as R, context);
		const container_ = container(abortedTicket);
			if (container_ !== null) await removeContainer(container_);
			await removeEgress(config, abortedTicket.cid);
			await runtime.commit(async (tx) => {
				let stopSnapshot = null as Ticket | null;
				releaseClaims(tx, await tx.doc(ClaimsDoc), task.input.ticketId);
				await editTicket(tx, task.input.ticketId, (t) => {
					t.state = "stopped";
					t.slot = null;
					t.paused = null;
					addEvent(t, { kind: "control", level: "warn", text: "Stopped" });
					stopSnapshot = t;
				});
				const snap = stopSnapshot as Ticket | null;
				if (snap !== null) await addDecisionOnce(tx, { ticket: snap.id, run: snap.run, step: snap.steps.findLast((s) => s.status === "running")?.name ?? null, phase: snap.phase, actor: "you", kind: "stop", decision: "stopped", summary: "Ticket stopped", evidence: {} }, `stop:${snap.id}:${task.id}`);
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});

	return { Pipeline, extension: defineExtension({ name: "factory-pipeline", tasks: [Pipeline] }), wake };
}

/**
 * A fresh run never rewrites a branch that was pushed (the factory never force-pushes): when the
 * ticket's branch is on origin, it gets the next free name, `<branch>-2`, `-3`, ... A branch that
 * was never pushed is cut again from the base.
 */
async function freeBranch(repo: string, name: string, ranBefore: boolean): Promise<string> {
	if (!ranBefore) return name;
	const remote = await git(repo, "ls-remote", "--heads", "origin");
	if (remote.code !== 0) throw new Blocked(`git ls-remote origin: ${remote.stderr.trim()}`);
	const heads = new Set(remote.stdout.split("\n").map((line) => line.split("\t")[1]).filter(Boolean));
	for (let n = 1; n < 100; n++) {
		const candidate = n === 1 ? name : `${name}-${n}`;
		if (!heads.has(`refs/heads/${candidate}`)) return candidate;
	}
	throw new Blocked(`no free branch name for ${name}`);
}

export const _test = { lastLine, initial };
export { git };
