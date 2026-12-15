// The Work board: one place that maps pipeline phases to columns, and the payload the board renders.
// Work cards come from tickets; PR review cards come from the synced open PRs (host.syncBoardPrs).
import { defineDoc } from "@earendil-works/pi-durable";
import type { Ticket } from "./docs.ts";

export type BoardColumnId = "intake" | "triage" | "planning" | "building" | "review" | "done" | "canceled";

export const BOARD_COLUMNS: readonly { id: BoardColumnId; title: string; description: string }[] = [
	{ id: "intake", title: "Intake", description: "Queued work waits here until a slot or a person starts it" },
	{ id: "triage", title: "Triage", description: "Triage decides whether the work should start" },
	{ id: "planning", title: "Planning", description: "Planning turns the request into a spec and a plan" },
	{ id: "building", title: "Building", description: "Building writes the tests, code, docs and checks" },
	{ id: "review", title: "Review", description: "Review checks the PR and waits for a person" },
	{ id: "done", title: "Done", description: "Done: verified work ships and the issue closes" },
	{ id: "canceled", title: "Canceled", description: "Stopped or closed without merge" },
];

const COLUMN_PHASES: Record<Exclude<BoardColumnId, "done" | "canceled">, readonly string[]> = {
	intake: ["start", "admit", "queued"],
	triage: ["triage", "waiting_triage"],
	planning: ["fetch", "models", "worktree", "triage", "spec", "plan", "post-spec", "gate", "claims"],
	building: ["setup", "verify-base", "test", "subtasks", "code", "verify-code", "docs", "runtime", "sync-base", "pr-summary", "pr"],
	review: ["review", "fix", "push-fix", "pr-summary-2", "judge", "report"],
};

/** The column of one pipeline phase (the single mapping used by the server and the board). */
export function columnForPhase(phase: string): BoardColumnId | null {
	for (const [column, phases] of Object.entries(COLUMN_PHASES)) if (phases.includes(phase)) return column as BoardColumnId;
	return null;
}

/** Every phase the board knows, mapped to exactly one column (tests check PHASES against this). */
export const PHASE_COLUMN: Readonly<Record<string, BoardColumnId>> = Object.fromEntries(
	Object.entries(COLUMN_PHASES).flatMap(([column, phases]) => phases.map((phase) => [phase, column as BoardColumnId])),
);

/** Work card column rules: merged/closed -> Done, stopped -> Canceled, queued -> Intake, in_review -> Review, else phase map. */
export function columnForTicket(ticket: Ticket): BoardColumnId {
	if (ticket.human?.state === "MERGED" || ticket.human?.state === "CLOSED") return "done";
	if (ticket.state === "stopped") return "canceled";
	if (ticket.state === "queued") return "intake";
	if (ticket.state === "in_review") return "review";
	return columnForPhase(ticket.phase) ?? "planning";
}

export type BoardPr = {
	key: string;
	repo: string;
	number: number;
	url: string;
	title: string;
	author: string;
	branch: string;
	base: string;
	headSha: string;
	linkedTicket: string | null;
	age: number;
	state: "open" | "merged" | "closed";
	reviewState: "needs_review" | "reviewing" | "changes_requested" | "approved" | "merged" | "closed";
	reviewedSha: string | null;
	lastVerdict: "PASS" | "FIX" | null;
	rounds: number;
	spentUsd: number;
	checks: { pass: number; fail: number; pending: number; skipping: number };
	conversationId: number | null;
	updated: number;
};

export const BoardPrsDoc = defineDoc<{ items: Record<string, BoardPr> }>({
	kind: "factory.board.prs",
	version: 1,
	scope: "session",
	initial: () => ({ items: {} }),
});

export type BoardCard = {
	kind: "ticket" | "pr";
	id: string;
	key: string;
	column: BoardColumnId;
	title: string;
	source: "clickup" | "sentry" | "prompt" | "github" | "other";
	type: "Bug" | "Feature" | "Chore";
	assignee: string | null;
	requester: string | null;
	age: number;
	updated: number;
	state: string;
	statusLabel: string;
	phase: string;
	phaseLabel: string;
	phaseCount: { done: number; total: number };
	blocked: string | null;
	paused: boolean;
	waiting: boolean;
	pr: string | null;
	url: string | null;
	action: "plan" | "approve" | "run" | "resume" | "stop" | "open" | "review-pr" | "review" | "re-review";
	actionLabel: string;
	draft: boolean;
};

export type BoardPayload = {
	columns: { id: BoardColumnId; title: string; description: string; count: number; cards: BoardCard[] }[];
	phases: { phase: string; label: string }[];
	generatedAt: number;
};

export function cardType(ticket: Pick<Ticket, "type" | "title" | "source">): "Bug" | "Feature" | "Chore" {
	if (ticket.type === "bug") return "Bug";
	if (ticket.type === "feature") return "Feature";
	if (ticket.type === "chore") return "Chore";
	if (ticket.source?.kind === "sentry" || /\b(?:fix|bug|crash|error|broken)\b/i.test(ticket.title)) return "Bug";
	if (/\b(?:chore|refactor|rename|docs?|cleanup|deps|upgrade)\b/i.test(ticket.title)) return "Chore";
	return "Feature";
}

function ticketCard(ticket: Ticket, now: number, totalPhases: number): BoardCard {
	const column = columnForTicket(ticket);
	const merged = ticket.human?.state === "MERGED";
	const closed = ticket.human?.state === "CLOSED";
	const paused = ticket.paused !== null;
	const waiting = ticket.state === "waiting_approval";
	const blocked = ticket.blocked;
	const statusLabel = merged ? "Merged" : closed ? "Closed" : ticket.state === "stopped" ? "Stopped" : blocked ? "Blocked" : paused ? "Paused" : waiting ? "Spec ready" : ticket.state === "in_review" ? "PR ready" : ticket.state === "queued" ? "Queued" : "Running";
	let action: BoardCard["action"] = "open";
	let actionLabel = "Open session";
	if (column === "intake") { action = "plan"; actionLabel = "Plan spec"; }
	else if (ticket.state === "waiting_approval") { action = "approve"; actionLabel = "Approve and build"; }
	else if (ticket.state === "blocked" && ticket.resume !== null) { action = "resume"; actionLabel = "Resume"; }
	else if (ticket.state === "in_review" && ticket.pr !== null) { action = "review-pr"; actionLabel = "Review PR"; }
	else if (ticket.state === "running" || ticket.state === "queued") { action = paused ? "resume" : "stop"; actionLabel = paused ? "Resume" : "Stop"; }
	else if (column === "done" || column === "canceled") { action = "run"; actionLabel = merged || closed ? "Run again" : "Run"; }
	const phaseInfo = totalPhases > 0 ? Math.max(0, Math.min(totalPhases, Math.floor((ticket.steps.length / Math.max(1, ticket.steps.length)) * totalPhases))) : 0;
	return {
		kind: "ticket", id: ticket.id, key: ticket.cid, column, title: ticket.title || ticket.cid,
		source: ticket.origin === "sentry" || ticket.source?.kind === "sentry" ? "sentry" : ticket.origin === "prompt" ? "prompt" : ticket.origin === "github" ? "github" : ticket.origin === "clickup" ? "clickup" : "other",
		type: cardType(ticket), assignee: ticket.assignee ?? null, requester: ticket.requester ?? ticket.assignee ?? null,
		age: Math.max(0, now - (ticket.created || ticket.updated)), updated: ticket.updated, state: ticket.state,
		statusLabel, phase: ticket.phase, phaseLabel: ticket.phase, phaseCount: { done: Math.max(0, phaseInfo), total: totalPhases },
		blocked, paused, waiting, pr: ticket.pr, url: ticket.url || null, action, actionLabel, draft: ticket.pr !== null && ticket.state !== "in_review",
	};
}

function prCard(item: BoardPr, now: number): BoardCard {
	const state = item.reviewState;
	const statusLabel = state === "merged" ? "Merged" : state === "closed" ? "Closed" : state === "reviewing" ? "Reviewing" : state === "approved" ? "Approved" : state === "changes_requested" ? "Changes requested" : "Needs review";
	const column: BoardColumnId = item.state === "merged" ? "done" : item.state === "closed" ? "canceled" : "review";
	const canReview = item.state === "open" && state !== "reviewing";
	return {
		kind: "pr", id: item.key, key: `${item.repo}#${item.number}`, column, title: item.title,
		source: "github", type: "Feature", assignee: item.author, requester: item.author, age: Math.max(0, now - item.age), updated: item.updated,
		state: item.state, statusLabel, phase: item.reviewState, phaseLabel: `PR ${item.repo}#${item.number}`, phaseCount: { done: item.rounds, total: 0 },
		blocked: null, paused: false, waiting: state === "needs_review" || state === "changes_requested", pr: item.url, url: item.url,
		action: canReview ? (item.rounds > 0 ? "re-review" : "review") : "review-pr",
		actionLabel: canReview ? (item.rounds > 0 ? "Re-review" : "Review") : "Open PR", draft: false,
	};
}

/** The board payload: columns in order, cards grouped on the server (the client does not re-derive groups). */
export function buildBoard(input: { tickets: readonly Ticket[]; prs: readonly BoardPr[]; phases: readonly { phase: string; label: string }[]; includeTriage?: boolean; now?: number }): BoardPayload {
	const now = input.now ?? Date.now();
	const hasTriage = input.includeTriage === true || input.phases.some((p) => p.phase === "triage");
	const active = BOARD_COLUMNS.filter((c) => c.id !== "triage" || hasTriage);
	const cards: BoardCard[] = [
		...input.tickets.map((t) => ticketCard(t, now, input.phases.length)),
		...input.prs.map((p) => prCard(p, now)),
	];
	const columns = active.map((col) => {
		const list = cards.filter((c) => c.column === col.id).sort((a, b) => b.updated - a.updated);
		return { ...col, count: list.length, cards: list };
	});
	return { columns, phases: input.phases.map((p) => ({ phase: p.phase, label: p.label })), generatedAt: now };
}
