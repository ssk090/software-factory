// Per-ticket spend and budget: roll up model cost, tokens, model time and check time from the
// ticket's steps and verify logs; estimate a range after the plan; measure against TICKET_BUDGET_USD
// or a per-ticket budget. The throttle/host enforces it so other tickets keep running.
import type { Ticket } from "./docs.ts";
import type { Lanes } from "./lanes.ts";

export type TicketUsage = { tokens: number; cost: number; modelMs: number; checkMs: number };
export type TicketEstimate = { tokensMin: number; tokensMax: number; costMin: number; costMax: number; checkSeconds: number; reason: string; at: number };
export type BudgetState = { limit: number; spent: number; remaining: number | null; tokens: number; modelMs: number; checkMs: number; estimate: TicketEstimate | null; exceeded: boolean };

export function ticketUsage(ticket: Ticket): TicketUsage {
	let tokens = 0;
	let cost = 0;
	let modelMs = 0;
	for (const step of ticket.steps) {
		tokens += step.usage?.tokens ?? 0;
		cost += step.usage?.cost ?? 0;
		if (step.ended !== null) modelMs += Math.max(0, step.ended - step.started - (step.pausedMs ?? 0));
	}
	const checkMs = ticket.verify.reduce((sum, v) => sum + ((v as { ms?: number }).ms ?? 0), 0);
	return { tokens, cost, modelMs, checkMs };
}

/** Estimate a ticket after the spec and plan from plan size, AC count and history when available. */
export function estimateTicket(input: { ticket: Ticket; plan: string; spec: string; lanes?: Lanes; history?: readonly Ticket[] }): TicketEstimate {
	const files = new Set([...input.plan.matchAll(/(?:^|[\s`])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]+)(?:`|\b)/g)].map((m) => m[1]!)).size;
	const acs = [...input.spec.matchAll(/^\s*(?:[-*]\s*)?(AC-\d+)\b/gim)].length;
	const repos = new Set([...input.plan.matchAll(/^Repos:\s*(.+)$/gim)].flatMap((m) => m[1]!.split(",").map((s) => s.trim().split(/\s+/)[0]!)).filter(Boolean)).size;
	const complexity = (input.ticket.route?.complexity ?? 1) + (files > 12 ? 1 : 0) + (repos > 1 ? 1 : 0);
	const base = 40_000 + files * 9_000 + acs * 12_000 + complexity * 20_000;
	const history = (input.history ?? []).filter((t) => t.steps.some((s) => s.usage !== null && (s.usage?.tokens ?? 0) > 0));
	const histTokens = history.length === 0 ? null : history.reduce((sum, t) => sum + ticketUsage(t).tokens, 0) / history.length;
	const histCost = history.length === 0 ? null : history.reduce((sum, t) => sum + ticketUsage(t).cost, 0) / history.length;
	const tokensMin = Math.round(Math.min(base, histTokens ?? base));
	const tokensMax = Math.round(Math.max(base * 2.2, histTokens !== null ? histTokens * 1.4 : 0));
	// Conservative list price range when no history cost is known (about $3 per million tokens, plus cache).
	const costMin = histCost !== null && histCost > 0 ? Math.min(histCost, (tokensMin / 1_000_000) * 3) : (tokensMin / 1_000_000) * 2;
	const costMax = histCost !== null && histCost > 0 ? Math.max(histCost * 1.5, (tokensMax / 1_000_000) * 6) : (tokensMax / 1_000_000) * 6;
	const checkSeconds = 30 + files * 4 + repos * 15;
	return {
		tokensMin, tokensMax, costMin, costMax, checkSeconds,
		reason: `${files} planned file(s), ${acs} AC(s), ${repos || 1} repo(s), complexity ${complexity}${history.length > 0 ? `, ${history.length} similar run(s)` : ""}`,
		at: Date.now(),
	};
}

export function budgetState(ticket: Ticket, defaultBudgetUsd: number): BudgetState {
	const limit = ticket.budgetUsd !== undefined ? ticket.budgetUsd : defaultBudgetUsd;
	const usage = ticketUsage(ticket);
	const remaining = limit > 0 ? Math.max(0, limit - usage.cost) : null;
	return {
		limit, spent: usage.cost, remaining, tokens: usage.tokens, modelMs: usage.modelMs, checkMs: usage.checkMs,
		estimate: (ticket as { estimate?: TicketEstimate | null }).estimate ?? null,
		exceeded: limit > 0 && usage.cost >= limit,
	};
}
