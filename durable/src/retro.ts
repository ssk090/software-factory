// The learning loop's retro pass: pick runs since the last retro that carry a signal (low judge
// score, repairs, human feedback/rework, confirmed incident, blocked), cap the batch, and keep the
// retro state (before/after quality metrics) in state/retro.json.
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Issue, Ticket } from "./docs.ts";

export type RetroMetrics = { tickets: number; avgJudge: number | null; reviewRounds: number | null; repairs: number; incidents: number };
export type RetroState = {
	lastRunAt: number;
	lastTicketIds: string[];
	last?: { at: number; branch: string; pr: string; before: RetroMetrics; after?: RetroMetrics; afterAt?: number } | null;
};

const stateFile = (stateDir: string) => join(stateDir, "retro.json");
export const emptyRetroState = (): RetroState => ({ lastRunAt: 0, lastTicketIds: [], last: null });

export async function loadRetroState(stateDir: string): Promise<RetroState> {
	try {
		const raw = JSON.parse(await readFile(stateFile(stateDir), "utf8")) as Partial<RetroState>;
		return { lastRunAt: raw.lastRunAt ?? 0, lastTicketIds: raw.lastTicketIds ?? [], last: raw.last ?? null };
	} catch {
		return emptyRetroState();
	}
}

export async function saveRetroState(stateDir: string, state: RetroState): Promise<void> {
	await mkdir(stateDir, { recursive: true });
	const file = stateFile(stateDir);
	await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, "\t")}\n`);
	await rename(`${file}.tmp`, file);
}

/** Runs with something to learn from since the last retro, newest first, capped. */
export function qualifyingRuns(tickets: readonly Ticket[], issues: readonly Issue[], since: number, options: { judgeMinScore: number; max: number }): Ticket[] {
	const incidentTickets = new Set(issues.filter((i) => i.incident?.status === "confirmed").map((i) => i.incident!.ticketId));
	return tickets
		.filter((t) => t.created > since || (t.human?.at ?? 0) > since || (t.judge !== null && t.updated > since))
		.filter((t) => {
			if (t.updated <= since && t.created <= since) return false;
			if (t.blocked !== null) return true;
			if (t.judge !== null && t.judge.score < options.judgeMinScore) return true;
			if (t.events.some((e) => e.kind === "repair")) return true;
			if ((t.human?.comments.length ?? 0) > 0 || t.human?.reworked === true) return true;
			if (incidentTickets.has(t.id)) return true;
			if (t.events.some((e) => e.kind === "review" && e.level === "error")) return true;
			return false;
		})
		.sort((a, b) => b.updated - a.updated)
		.slice(0, options.max);
}

/** A compact evidence line per run for the retro prompt. */
export function runEvidence(ticket: Ticket): string {
	const met = ticket.judge?.criteria.filter((c) => c.status === "met").length ?? 0;
	const total = ticket.judge?.criteria.length ?? 0;
	return [
		`- ${ticket.cid}: ${ticket.title} (${ticket.state})`,
		ticket.judge ? `judge ${ticket.judge.score}/5 (${met}/${total} criteria)` : "judge skipped",
		`reviews ${ticket.reviews.map((r) => r.verdict).join(">") || "none"}`,
		`repairs ${ticket.events.filter((e) => e.kind === "repair").length}`,
		ticket.human ? `human ${ticket.human.state}${ticket.human.reworked ? " (reworked)" : ""}: ${ticket.human.comments.slice(0, 2).join(" | ")}` : "",
		ticket.judge?.specGaps.length ? `spec gaps: ${ticket.judge.specGaps.join("; ")}` : "",
		ticket.run ? `run folder: ${ticket.run}` : "",
	].filter(Boolean).join("; ");
}
