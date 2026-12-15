// Agent execution routing: task types, low/medium/high model tiers, complexity signals (Jev,
// file count, repos, AC count), planning-to-implementation handoff, escalation and optional
// subscription near-limit skipping. The router adapts pi-jev-agent-router's tier and complexity
// rules to the factory's lanes; per-role lanes, per-ticket overrides and the family rule still apply.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseModel } from "./lanes.ts";

export type TierName = "low" | "medium" | "high";
export type TaskType = "spec" | "planning" | "orchestration" | "coding" | "debugging" | "review" | "pr-summary" | "docs";
export type Tiers = {
	readonly source: string;
	readonly tiers: Record<TierName, readonly string[]>;
	/** Task type -> default tier. */
	readonly tasks: Record<string, TierName>;
	/** Complexity score (0..4) -> tier. */
	readonly complexity: Record<string, TierName>;
	/** Optional subscription near-limit threshold per provider (percent, default 90). */
	readonly nearLimit: Record<string, number>;
};
export type RouteInput = { role: string; taskType?: string; jevComplexity?: number | null; consequence?: number | null; files?: number; repos?: number; acs?: number; round?: number };
export type Route = { tier: TierName; taskType: TaskType; complexity: number; start: number; reason: string };

const ORDER: readonly TierName[] = ["low", "medium", "high"];
const DEFAULT_COMPLEXITY: Record<string, TierName> = { "0": "low", "1": "low", "2": "medium", "3": "high", "4": "high" };
const DEFAULT_TASKS: Record<string, TierName> = {
	spec: "high", planning: "high", orchestration: "high", coding: "low", debugging: "medium", review: "medium", "pr-summary": "low", docs: "low",
};

const ROLE_TASK: Record<string, TaskType> = {
	spec: "spec", plan: "planning", triage: "spec", test: "coding", code: "coding", fix: "debugging", coordinate: "debugging",
	review: "review", judge: "review", runtime: "review", intent: "review", "pr-summary": "pr-summary", docs: "docs", integrate: "debugging",
};

export const taskTypeFor = (role: string): TaskType => ROLE_TASK[role] ?? "coding";

const defaultTiers = (): Tiers => ({
	source: "built-in",
	tiers: { low: ["opencode/deepseek-v4.1-flash"], medium: ["opencode/deepseek-v4.1-flash"], high: ["opencode/deepseek-v4.1-flash"] },
	tasks: { ...DEFAULT_TASKS },
	complexity: { ...DEFAULT_COMPLEXITY },
	nearLimit: { anthropic: 90, "openai-codex": 90 },
});

/** Validate and normalize a tiers definition; invalid input throws with the field name. */
export function parseTiers(raw: unknown, source = "tiers.json"): Tiers {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`tiers ${source}: must be a JSON object`);
	const body = raw as Record<string, unknown>;
	const base = defaultTiers();
	const tiers = { ...base.tiers } as Record<TierName, readonly string[]>;
	if (body.tiers !== undefined) {
		if (body.tiers === null || typeof body.tiers !== "object" || Array.isArray(body.tiers)) throw new Error(`tiers ${source}: tiers must be an object`);
		for (const name of ORDER) {
			const list = (body.tiers as Record<string, unknown>)[name];
			if (list === undefined) continue;
			if (!Array.isArray(list) || list.some((m) => typeof m !== "string" || parseModel(m) === null)) throw new Error(`tiers ${source}: tiers.${name} must be a list of "<provider>/<model>"`);
			tiers[name] = list as string[];
		}
	}
	const tasks: Record<string, TierName> = { ...base.tasks };
	if (body.tasks !== undefined) {
		if (body.tasks === null || typeof body.tasks !== "object" || Array.isArray(body.tasks)) throw new Error(`tiers ${source}: tasks must be an object`);
		for (const [task, tier] of Object.entries(body.tasks as Record<string, unknown>)) {
			if (tier !== "low" && tier !== "medium" && tier !== "high") throw new Error(`tiers ${source}: tasks.${task} must be low, medium or high`);
			tasks[task] = tier;
		}
	}
	const complexity: Record<string, TierName> = { ...base.complexity };
	if (body.complexity !== undefined) {
		if (body.complexity === null || typeof body.complexity !== "object" || Array.isArray(body.complexity)) throw new Error(`tiers ${source}: complexity must be an object`);
		for (const [score, tier] of Object.entries(body.complexity as Record<string, unknown>)) {
			if (!/^[0-4]$/.test(score)) throw new Error(`tiers ${source}: complexity key ${score} must be 0 to 4`);
			if (tier !== "low" && tier !== "medium" && tier !== "high") throw new Error(`tiers ${source}: complexity.${score} must be low, medium or high`);
			complexity[score] = tier;
		}
	}
	const nearLimit: Record<string, number> = { ...base.nearLimit };
	if (body.nearLimit !== undefined) {
		if (body.nearLimit === null || typeof body.nearLimit !== "object" || Array.isArray(body.nearLimit)) throw new Error(`tiers ${source}: nearLimit must be an object`);
		for (const [provider, value] of Object.entries(body.nearLimit as Record<string, unknown>)) {
			if (typeof value !== "number" || value < 1 || value > 100) throw new Error(`tiers ${source}: nearLimit.${provider} must be a percent 1..100`);
			nearLimit[provider] = value;
		}
	}
	return { source, tiers, tasks, complexity, nearLimit };
}

export function loadTiers(file?: string, here?: string, env: NodeJS.ProcessEnv = process.env): Tiers {
	const chosen = (file ?? env.TIERS_FILE ?? "").trim() || (here ? join(here, "durable", "tiers.json") : "");
	if (chosen === "") return defaultTiers();
	try {
		const parsed = parseTiers(JSON.parse(readFileSync(chosen, "utf8")), chosen);
		return parsed;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && (file ?? env.TIERS_FILE ?? "").trim() === "") return defaultTiers();
		throw error;
	}
}

/** File-count signal like jev's detectComplexity, plus repos, AC count and Jev consequence. */
export function classifyComplexity(input: { jevComplexity?: number | null; consequence?: number | null; files?: number; repos?: number; acs?: number }): number {
	let score = typeof input.jevComplexity === "number" ? input.jevComplexity : 1;
	if ((input.consequence ?? 0) > 0.7) score += 1;
	if ((input.files ?? 0) > 12) score += 1;
	if ((input.repos ?? 0) > 1) score += 1;
	if ((input.acs ?? 0) > 8) score += 1;
	return Math.max(0, Math.min(4, Math.round(score)));
}

const rank = (tier: TierName): number => ORDER.indexOf(tier);
const tierAt = (n: number): TierName => ORDER[Math.max(0, Math.min(ORDER.length - 1, n))]!;
export const higherTier = (a: TierName, b: TierName): TierName => (rank(a) >= rank(b) ? a : b);
export const nextTier = (tier: TierName): TierName => tierAt(rank(tier) + 1);

/** The tier and start offset for a role, from its task type, complexity, round and consequence. */
export function routeFor(tiers: Tiers, input: RouteInput): Route {
	const taskType = (input.taskType as TaskType | undefined) ?? taskTypeFor(input.role);
	const complexity = classifyComplexity(input);
	const taskTier = tiers.tasks[taskType] ?? "low";
	const complexityTier = tiers.complexity[String(complexity)] ?? (complexity >= 3 ? "high" : complexity >= 2 ? "medium" : "low");
	let tier = higherTier(taskTier, complexityTier);
	if ((input.round ?? 1) > 1 && (taskType === "coding" || taskType === "debugging")) tier = nextTier(tier);
	const reason = `${taskType} default ${taskTier}, complexity ${complexity} (${complexityTier})${(input.round ?? 1) > 1 ? `, round ${input.round}` : ""}`;
	return { tier, taskType, complexity, start: rank(tier), reason };
}

/** Failure escalation: next tier, then wrap back to low (same-tier fallbacks live in the role lane). */
export function escalateRoute(route: Route, reason = "failure"): Route {
	const next = route.start + 1 <= 2 ? tierAt(route.start + 1) : "low";
	return { ...route, tier: next, start: rank(next), reason: `${reason}: escalated to ${next} tier` };
}

/**
 * Optional subscription near-limit check: PROVIDER_USAGE is a JSON map of provider -> remaining/used
 * percent, e.g. {"anthropic": 94}. At or above the tier threshold the provider is skipped before a
 * step starts (API keys still have the factory's own daily budget in throttle.ts).
 */
export function nearLimit(provider: string, tiers: Tiers, env: NodeJS.ProcessEnv = process.env): boolean {
	let usage: Record<string, unknown> = {};
	try {
		usage = JSON.parse(env.PROVIDER_USAGE ?? "{}") as Record<string, unknown>;
	} catch {
		return false;
	}
	const percent = Number(usage[provider]);
	const limit = tiers.nearLimit[provider];
	return Number.isFinite(percent) && limit !== undefined && percent >= limit;
}
