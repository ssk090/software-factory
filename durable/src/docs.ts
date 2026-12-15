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
	/** run, phase, step, gate, verify, hook, tracker, git, pr, review, control, budget, test */
	kind: string;
	text: string;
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

export type TicketState =
	| "queued" // waiting for a free slot (MAX_PARALLEL)
	| "running"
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
	verify: { round: number; ok: boolean; log: string }[];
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
	/** Where the ticket came from, when the factory made it (a Sentry issue). */
	source: { kind: "sentry"; issueId: string; shortId: string; permalink: string } | null;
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
	/** Changes you asked for on the spec or the plan at the gate, oldest first. */
	revisions?: Revision[];
	/** The gate approves the spec and plan itself: the run goes from the ticket to the PR without you. */
	autoApprove?: boolean;
	/** Your model for a role on this ticket (role -> "<provider>/<model>"): first in that role's chain. */
	models?: Record<string, string>;
	/** Jev's routing for this ticket: where each chain starts, and what Jev said (null: no Jev). */
	route?: { start: number; jev: string | null } | null;
	/** The run waits at "Select models" until you confirm the models (the dashboard's switch). */
	pickModels?: boolean;
	/** You confirmed the models for this run. */
	modelsChosen?: boolean;
	/** What happened, oldest first (at most MAX_EVENTS). Tickets from before events have none. */
	events: TicketEvent[];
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
	triage: "new" | "dismissed" | "ticketed";
	ticketId: string | null;
	triaged: number | null;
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
