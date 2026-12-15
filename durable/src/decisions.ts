// The global decision ledger: one append-only durable session document, committed in the same
// transaction as the action it describes (never limited by the per-ticket event cap). Redacted with
// secrets.ts before writing. GET /api/decisions and `ff ledger` search and export it as JSONL.
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { redact } from "./secrets.ts";

export type DecisionKind = "approve" | "revise" | "answer" | "steer" | "pause" | "resume" | "stop" | "model" | "route" | "repair" | "verdict" | "judge" | "merge" | "rule" | "retro" | "incident" | "settings";
export type DecisionEvidence = { file?: string | null; pr?: string | null; commit?: string | null; eventId?: string | null };
export type DecisionRecord = {
	at: number;
	id: string;
	ticket: string | null;
	run: string | null;
	step: string | null;
	phase: string | null;
	actor: string;
	kind: DecisionKind;
	decision: string;
	summary: string;
	evidence: DecisionEvidence;
	model?: string | null;
	promptHash?: string | null;
	skills?: string[] | null;
	lane?: string[] | null;
};
export type DecisionInput = Omit<DecisionRecord, "at" | "id"> & { at?: number };

export const DecisionsDoc = defineDoc<{ next: number; decisions: DecisionRecord[] }>({
	kind: "factory.decisions",
	version: 1,
	scope: "session",
	initial: () => ({ next: 1, decisions: [] }),
});

/** Append one decision in the caller's transaction; text is redacted before it is stored. */
export async function addDecision(tx: Tx, input: DecisionInput): Promise<DecisionRecord> {
	const doc = await tx.doc(DecisionsDoc);
	const record: DecisionRecord = {
		at: input.at ?? Date.now(),
		id: `D-${doc.next}`,
		ticket: input.ticket,
		run: input.run,
		step: input.step,
		phase: input.phase,
		actor: redact(input.actor).text,
		kind: input.kind,
		decision: redact(input.decision).text.slice(0, 200),
		summary: redact(input.summary).text.slice(0, 2000),
		evidence: {
			...(input.evidence.file ? { file: redact(input.evidence.file).text } : {}),
			...(input.evidence.pr ? { pr: redact(input.evidence.pr).text } : {}),
			...(input.evidence.commit ? { commit: redact(input.evidence.commit).text } : {}),
			...(input.evidence.eventId ? { eventId: input.evidence.eventId } : {}),
		},
		...(input.model !== undefined ? { model: input.model } : {}),
		...(input.promptHash !== undefined ? { promptHash: input.promptHash } : {}),
		...(input.skills !== undefined ? { skills: input.skills } : {}),
		...(input.lane !== undefined ? { lane: input.lane } : {}),
	};
	doc.next++;
	doc.decisions.push(record);
	return record;
}

/** Append a decision once per key (existing evidence.eventId), so a retried action or restart never doubles it. */
export async function addDecisionOnce(tx: Tx, input: DecisionInput, key: string): Promise<DecisionRecord | null> {
	const doc = await tx.doc(DecisionsDoc);
	if (doc.decisions.some((d) => d.evidence.eventId === key)) return null;
	return addDecision(tx, { ...input, evidence: { ...input.evidence, eventId: key } });
}

export type DecisionFilter = { ticket?: string; actor?: string; kind?: string; model?: string; from?: number; to?: number; q?: string; limit?: number; offset?: number };

/** Filter the ledger newest first; text search covers summary, decision, ticket, actor, step and evidence. */
export function filterDecisions(decisions: readonly DecisionRecord[], filter: DecisionFilter = {}): { records: DecisionRecord[]; total: number } {
	const q = (filter.q ?? "").trim().toLowerCase();
	const matched = decisions.filter((d) => {
		if (filter.ticket && d.ticket !== filter.ticket && d.id !== filter.ticket) return false;
		if (filter.actor && d.actor.toLowerCase() !== filter.actor.toLowerCase()) return false;
		if (filter.kind && d.kind.toLowerCase() !== filter.kind.toLowerCase()) return false;
		if (filter.model && (d.model ?? "").toLowerCase() !== filter.model.toLowerCase()) return false;
		if (filter.from !== undefined && d.at < filter.from) return false;
		if (filter.to !== undefined && d.at > filter.to) return false;
		if (q !== "") {
			const hay = `${d.summary} ${d.decision} ${d.ticket ?? ""} ${d.actor} ${d.kind} ${d.step ?? ""} ${d.phase ?? ""} ${d.model ?? ""} ${d.evidence.file ?? ""} ${d.evidence.pr ?? ""}`.toLowerCase();
			if (!hay.includes(q)) return false;
		}
		return true;
	});
	const newest = matched.slice().reverse();
	const offset = Math.max(0, filter.offset ?? 0);
	const limit = filter.limit === undefined ? 100 : Math.max(1, Math.min(500, filter.limit));
	return { records: newest.slice(offset, offset + limit), total: matched.length };
}

export const decisionsJsonl = (records: readonly DecisionRecord[]): string => records.map((d) => JSON.stringify(d)).join("\n") + (records.length > 0 ? "\n" : "");
