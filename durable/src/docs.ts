// The factory's durable state, as Pi Durable documents (examples 01-documents, 03-owned-conversations,
// 11-extension-state). Every change is part of an atomic commit, so after a crash a ticket's state
// matches what its pipeline task and agents actually did. The dashboard watches these documents.
import { defineDoc, defineDocFamily, type JsonObject } from "@earendil-works/pi-durable";
import type { BackendPr } from "./backends.ts";

/** What one agent step was: a conversation owned by the ticket's pipeline task. */
export type StepRecord = {
	/** `<role>-<round>-<attempt>`, e.g. `code-2-1`. */
	name: string;
	role: string;
	round: number;
	attempt: number;
	model: string;
	/** A Pi Durable ConversationId (a number). */
	conversationId: number;
	/** The pipeline task (run) the step belongs to. */
	taskId: number;
	status: "running" | "done" | "failed";
	started: number;
	ended: number | null;
	error: string | null;
	/** The provider session of the step's conversation: the throttle finds the ticket by it. */
	sessionId?: string;
	/** Time the ticket was paused while this step ran: AGENT_TIMEOUT does not count it. */
	pausedMs?: number;
	/** The worktree's commit when the step started, and when it ended: its diff in the dashboard. */
	headBefore?: string;
	headAfter?: string;
	/** What the step's model requests used, from the conversation's pi.usage (once it ended). */
	usage?: StepUsage | null;
	/** A hash of the prompt the step got: a prompt change shows as a new hash. */
	promptHash?: string;
	/** The skills the step was offered (its agent file and the ticket). */
	skills?: string[];
	/** The role's model chain when the step started (lanes.json and the ticket's own choice). */
	lane?: string[];
};

export type StepUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; tokens: number; cost: number };

/** The judge's full report (RUN_DIR/judge.json), stored on the ticket. */
export type JudgeReport = {
	score: number;
	summary: string;
	criteria: { id: string; text: string; status: string; evidence: string }[];
	specGaps: string[];
	hallucinations: { claim: string; where: string; why: string }[];
	outOfScope: string[];
	promptSuggestions: { agent: string; problem: string; suggestion: string }[];
};

/** A change you asked for on the spec or the plan at the gate: the agent that wrote the file makes it. */
export type Revision = {
	id: string;
	file: "spec.md" | "plan.md";
	/** The text you selected. */
	quote: string;
	/** What you asked for. */
	comment: string;
	status: "queued" | "running" | "done" | "failed";
	at: number;
	ended: number | null;
	error: string | null;
};

/** One thing that happened to a ticket: the dashboard's timeline and log, committed with the change it describes. */
export type TicketEvent = {
	at: number;
	level: "info" | "warn" | "error";
	/** run, phase, step, gate, verify, hook, tracker, git, pr, review, control, budget, test, answer, pair, digest */
	kind: string;
	text: string;
	/** The person or process that acted (multiplayer audit). */
	actor?: string;
	/** The pipeline phase it happened in. */
	phase: string;
	/** The agent step it is about, if any. */
	step: string | null;
};

/** Events kept per ticket; older ones go first. */
export const MAX_EVENTS = 1000;

export function addEvent(ticket: Ticket, event: Pick<TicketEvent, "kind" | "text"> & Partial<TicketEvent>): void {
	// Read it back after `??=`: on a draft, the assigned array is not the one the draft keeps.
	ticket.events ??= [];
	const events = ticket.events;
	events.push({ at: Date.now(), level: "info", phase: ticket.phase, step: null, ...event });
	if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

/** A file or image attached to a prompt ticket, saved under RUN_DIR/attachments/. */
export type TicketAttachment = { name: string; path: string; kind: "image" | "text" | "file"; mime?: string; size: number };

/** Where a ticket came from. Sentry issues, prompt tickets and GitHub issues are recorded; ClickUp has none. */
export type TicketSource =
	| { kind: "sentry"; issueId: string; shortId: string; permalink: string }
	| { kind: "prompt"; requester?: string; clickupId?: string; clickupUrl?: string }
	| { kind: "github"; repo: string; number: number; url: string; labels?: string[]; assignee?: string | null };

export type TicketState =
	| "queued" // waiting for a free slot (MAX_PARALLEL)
	| "running"
	| "waiting_triage" // triage READY; you accept it before the spec starts
	| "waiting_approval" // spec posted; you approve on the dashboard or move the ticket to S_APPROVED
	| "blocked" // failed or needs answers; `blocked` says why
	| "in_review" // PR open for a human
	| "stopped"; // you stopped it

export type Ticket = {
	id: string;
	cid: string;
	title: string;
	url: string;
	/** What was asked: the full pipeline, the spec and plan only, or the build of an approved spec. */
	mode: "full" | "spec" | "build";
	state: TicketState;
	phase: string;
	/** The pipeline task (a Pi Durable TaskId, a number). */
	taskId: number | null;
	branch: string | null;
	worktree: string | null;
	run: string | null;
	slot: number | null;
	specStatus: "READY" | "NEEDS_INPUT" | null;
	approved: { at: number; note: string } | null;
	verify: { round: number; ok: boolean; log: string; ms?: number }[];
	reviews: { round: number; verdict: "PASS" | "FIX"; file: string }[];
	pr: string | null;
	/** The draft PRs the factory opened in backend repos (BACKEND_REPOS), by repo name. */
	backendPrs?: BackendPr[];
	judge: JudgeReport | null;
	blocked: string | null;
	steps: StepRecord[];
	/**
	 * Where the next run continues: the pipeline checkpoint as the last run entered its latest phase
	 * (null after a run that finished, or before any). A run that was stopped or blocked continues
	 * from it instead of starting over; `--fresh` starts over.
	 */
	resume: JsonObject | null;
	/** Where the ticket came from: a Sentry issue, a prompt ticket or a GitHub issue. */
	source: TicketSource | null;
	/** Files attached to a prompt ticket (local path under RUN_DIR). */
	attachments?: TicketAttachment[];
	/** Who asked for a prompt ticket, when known. */
	requester?: string;
	/** Board metadata: source kind, assignee and requester (old tickets may omit them). */
	origin?: "clickup" | "sentry" | "prompt" | "github" | null;
	assignee?: string | null;
	/** The approval (its time) whose spec.md and plan.md are attached to the tracker's ticket. */
	attachedApproval?: number | null;
	/** The approval (its time) whose note the spec writer and the planner applied. */
	noteApplied?: number | null;
	/** What people said on the PR after the run (read once the PR is merged or closed), with merge metadata. */
	human?: { at: number; state: "OPEN" | "MERGED" | "CLOSED"; comments: string[]; reworked?: boolean; mergeCommit?: string | null; prUrl?: string | null; branch?: string | null; mergedAt?: number | null; changedFiles?: string[] } | null;
	/** PR risk report from RUN_DIR/pr-summary.json plus deterministic path rules (fail safe high). */
	risk?: { level: "low" | "medium" | "high"; reasons: string[]; undo: string[]; changedRepos: string[]; apiChanges: string[]; thirdParty: string[]; screenshots: string[]; deterministic: "low" | "medium" | "high"; modelLevel: "low" | "medium" | "high" | null; failSafe: boolean } | null;
	/** Screenshot files found in RUN_DIR/screenshots and their uploaded PR asset URLs. */
	screenshots?: string[];
	screenshotUrls?: { name: string; url: string }[];
	/** Runtime checker verdict: PASS, FAIL, not run or skipped. */
	runtime?: { verdict: "PASS" | "FAIL" | "not run" | "skipped"; reason?: string } | null;
	/** Gate facts recorded for risk-gated auto-merge. */
	prePushPassed?: boolean;
	secretScanPassed?: boolean;
	baseSynced?: boolean;
	/** Post-PR follow-up state: handled human comments/head, rounds and spend (idempotent). */
	followUp?: { handled: string[]; head: string | null; rounds: number; spentUsd: number; lastAt: number; day?: string } | null;
	/** Who merged the PR and why (factory auto-merge or a human). */
	mergedBy?: { by: "factory" | "human"; reason: string; at: number } | null;
	/** The tracker no longer has the ticket (deleted): a run cannot go on until it is back or replaced. */
	gone?: boolean;
	/** Paused: the pipeline holds at its next phase and its model requests wait. `reason`: "you" or the budget. */
	paused: { at: number; reason: string } | null;
	/** Structured questions in RUN_DIR/questions.json, and the answers given (locked after submit). */
	questions?: { id: string; question: string; why?: string; options: { key: string; label: string; detail?: string }[]; allowOther?: boolean; defaultKey?: string }[];
	answers?: { id: string; key?: string; text?: string; by: string; at: number }[];
	/** Pair mode: one person holds the ticket's workspace until hand back, stop or timeout. */
	pair?: { at: number; by: string; lastSeen: number } | null;
	/** Number of pair handoff notes written (RUN_DIR/handoff-N.md). */
	pairHandoffs?: number;
	/** Changes you asked for on the spec or the plan at the gate, oldest first. */
	revisions?: Revision[];
	/** The gate approves the spec and plan itself: the run goes from the ticket to the PR without you. */
	autoApprove?: boolean;
	/** Your model for a role on this ticket (role -> "<provider>/<model>"): first in that role's chain. */
	models?: Record<string, string>;
	/** Jev's routing and the router's tier/task decision for this ticket. */
	route?: { start: number; jev: string | null; tier?: "low" | "medium" | "high"; taskType?: string; reason?: string | null; family?: string | null; consequence?: number | null; complexity?: number | null } | null;
	/** Ticket type from Jev or triage: bug, feature or chore (drives what phases apply). */
	type?: "bug" | "feature" | "chore" | null;
	/** Triage result, when the optional triage phase ran. */
	triage?: {
		status: "READY" | "NEEDS_INPUT" | null;
		type: "bug" | "feature" | "chore" | null;
		risk?: string | null;
		accepted?: { at: number; by: string } | null;
	} | null;
	/** The scheduled trigger that made this ticket, if any. */
	trigger?: { name: string; kind?: string; budgetUsd?: number; hash?: string; skipGate?: boolean } | null;
	/** Per-ticket budget in USD (0 or unset: TICKET_BUDGET_USD default). */
	budgetUsd?: number;
	/** Cost/token/time estimate after the spec and plan. */
	estimate?: { tokensMin: number; tokensMax: number; costMin: number; costMax: number; checkSeconds: number; reason: string; at: number } | null;
	/** Sub-agent task graph (RUN_DIR/task-graph.json) for complex tickets. */
	taskGraph?: { tasks: { id: string; title: string; acIds: string[]; files: string[]; dependencies?: string[]; doneCheck?: string; testFiles?: string[]; repos?: string[] }[] } | null;
	/** Parallel review lenses for the current round. */
	lensReviews?: { round: number; items: { lens: string; conversationId: number; model: string; done: boolean; error: string | null }[] } | null;
	/** Accept a READY triage report without waiting for a person (ff run --yes, config). */
	triageAutoAccept?: boolean;
	/** The run waits at "Select models" until you confirm the models (the dashboard's switch). */
	pickModels?: boolean;
	/** You confirmed the models for this run. */
	modelsChosen?: boolean;
	/** What happened, oldest first (at most MAX_EVENTS). Tickets from before events have none. */
	events: TicketEvent[];
	/** The planned file/symbol claims of this ticket (RUN_DIR/claims.json). */
	claims?: { claims: { repo: string; paths: string[]; symbols?: string[] }[] } | null;
	/** Per-ticket claim policy override (CLAIMS=wait|warn). */
	claimsMode?: "wait" | "warn" | null;
	/** Whether the ticket's claims are currently in the active registry. */
	claimsActive?: boolean;
	/** The base commit the ticket's worktree was cut from, and the last base checked for revalidation. */
	baseSha?: string | null;
	checkedBaseSha?: string | null;
	/** The latest base-move revalidation result for the board/dashboard. */
	baseMoved?: { sha: string; stale: boolean; files: string[]; reason: string; at: number } | null;
	/** Number of intent checks run for base moves. */
	intentChecks?: number;
	/** Context7 docs_search queries used by this ticket (capped by CONTEXT7_MAX_QUERIES). */
	docsQueries?: number;
	/** The validated machine report of each stage step, by step name (handoffs.ts). */
	handoffs?: Record<string, JsonObject>;
	created: number;
	updated: number;
};

export const newTicket = (id: string): Ticket => ({
	id,
	cid: id,
	title: "",
	url: "",
	mode: "full",
	state: "queued",
	phase: "queued",
	taskId: null,
	branch: null,
	worktree: null,
	run: null,
	slot: null,
	specStatus: null,
	approved: null,
	verify: [],
	reviews: [],
	pr: null,
	judge: null,
	blocked: null,
	steps: [],
	resume: null,
	source: null,
	type: null,
	triage: null,
	trigger: null,
	attachments: [],

	paused: null,
	events: [],
	created: 0,
	updated: 0,
});

/** One document per ticket, keyed by the tracker's ticket id. */
export const TicketDoc = defineDocFamily<Ticket, string>({
	kind: "factory.ticket",
	version: 1,
	scope: "session",
	family: true,
	initial: (id) => newTicket(id),
});

/** Every ticket the factory knows, newest first: the documents above cannot be listed. */
export const TicketIndex = defineDoc<{ ids: string[] }>({
	kind: "factory.tickets",
	version: 1,
	scope: "session",
	initial: () => ({ ids: [] }),
});

/** On every step conversation: which ticket and step it is. The environment and tools read it. */
export const StepDoc = defineDoc<{ ticketId: string; name: string; role: string; worktree: string; run: string; slot: number }>({
	kind: "factory.step",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ticketId: "", name: "", role: "", worktree: "", run: "", slot: 0 }),
});

/** A production issue from Sentry and what you decided about it. Sentry owns the issue fields. */
export type Issue = {
	id: string;
	shortId: string;
	project: string;
	title: string;
	culprit: string;
	level: string;
	status: string;
	substatus: string;
	priority: string;
	unhandled: boolean;
	events: number;
	users: number;
	firstSeen: string;
	lastSeen: string;
	permalink: string;
	/** The last complete sync no longer listed it: resolved, ignored or archived in Sentry. */
	gone: boolean;
	/** The Sentry release (or last release) the issue was seen in, when Sentry gives it. */
	release?: string;
	/** A suggested factory-caused incident link: a person confirms or dismisses it (never auto-blamed). */
	incident?: IncidentLink | null;
	triage: "new" | "dismissed" | "ticketed";
	ticketId: string | null;
	triaged: number | null;
};

export type IncidentCandidate = {
	ticketId: string;
	cid: string;
	pr: string | null;
	branch: string | null;
	mergeCommit: string | null;
	mergedAt: number | null;
	model: string | null;
	skills: string[];
	promptHash: string | null;
	lane: string[];
	reviewVerdict: "PASS" | "FIX" | null;
	judgeScore: number | null;
	changedFiles: string[];
	reworked: boolean;
	specGaps: string[];
};
export type IncidentMatch = { confidence: "exact-commit" | "file-overlap" | "text-mention"; matcher: string; files: string[]; matched: string };
export type IncidentLink = {
	ticketId: string;
	cid: string;
	pr: string | null;
	confidence: IncidentMatch["confidence"];
	matcher: string;
	files: string[];
	matched: string;
	summary: string;
	report: IncidentCandidate;
	at: number;
	status: "suggested" | "confirmed" | "dismissed";
	decidedBy?: string;
	decidedAt?: number;
};

export const SentryInbox = defineDoc<{
	issues: Record<string, Issue>;
	environment: string;
	lastSync: number | null;
	lastError: string | null;
}>({
	kind: "factory.sentry",
	version: 1,
	scope: "session",
	initial: () => ({ issues: {}, environment: "", lastSync: null, lastError: null }),
});
