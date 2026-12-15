// The lifecycle definition: phases with kinds, labels, gates and autonomy conditions, outcome
// transitions and source event rules. The built-in default is today's pipeline; LIFECYCLE_FILE (or
// lifecycle.json in the factory root) overrides it. A missing file uses the default; an invalid file
// is refused at startup and reported by ff doctor.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type PhaseKind = "resting" | "working" | "terminal";
export type RuleCondition = {
	readonly source?: string | readonly string[];
	readonly label?: string | readonly string[];
	readonly assignee?: string;
	readonly family?: string | readonly string[];
	readonly type?: string | readonly string[];
	readonly phase?: string | readonly string[];
	readonly minConsequence?: number;
	readonly maxComplexity?: number;
};
export type PhaseDef = {
	readonly key: string;
	readonly label: string;
	readonly kind: PhaseKind;
	readonly roles?: readonly string[];
	readonly gate?: boolean;
	readonly enabled?: boolean;
	readonly auto?: boolean;
	readonly conditions?: RuleCondition;
	readonly description?: string;
};
export type OutcomeDef = { readonly outcome: string; readonly next: string; readonly guard?: { readonly maxRounds?: number } };
export type EventKind = "issue.arrives" | "issue.closed" | "pr.opened" | "pr.updated" | "pr.merged" | "pr.closed" | "label.changed" | "assignee.changed";
export type EventAction = { readonly type: "start" | "move" | "notify" | "accept"; readonly phase?: string; readonly gate?: boolean; readonly message?: string };
export type EventRule = { readonly name?: string; readonly on: EventKind; readonly when?: RuleCondition; readonly action: EventAction };
export type Lifecycle = {
	readonly source: string;
	readonly phases: readonly PhaseDef[];
	readonly outcomes: Readonly<Record<string, readonly OutcomeDef[]>>;
	readonly rules: readonly EventRule[];
};

export const KNOWN_PHASES = [
	"start", "admit", "fetch", "models", "worktree", "triage", "spec", "plan", "post-spec", "gate", "setup", "verify-base",
	"test", "code", "verify-code", "docs", "runtime", "sync-base", "pr-summary", "pr", "review", "fix", "push-fix",
	"pr-summary-2", "judge", "report",
] as const;

const WORKING = new Set(["start", "admit", "fetch", "models", "worktree", "spec", "plan", "post-spec", "setup", "verify-base", "test", "code", "verify-code", "docs", "runtime", "sync-base", "pr-summary", "pr", "review", "fix", "push-fix", "pr-summary-2", "judge"]);

const DEFAULT_LABELS: Record<string, string> = {
	start: "Start", admit: "Wait for a free slot", fetch: "Fetch the ticket", models: "Select models", worktree: "Prepare the worktree",
	triage: "Triage", spec: "Write the spec", plan: "Plan", "post-spec": "Post the spec", gate: "Wait for your approval",
	setup: "Set up (SETUP_CMD)", "verify-base": "Check the base branch", test: "Write failing tests", code: "Write the code",
	"verify-code": "Verify the code", docs: "Docs", runtime: "Browser check", "sync-base": "Sync the base", "pr-summary": "PR summary",
	pr: "Open the PR", review: "Review", fix: "Fix review findings", "push-fix": "Push the fixes", "pr-summary-2": "Update the PR summary",
	judge: "Judge", report: "Report",
};

const defaultPhase = (key: string): PhaseDef => ({
	key,
	label: DEFAULT_LABELS[key] ?? key,
	kind: key === "report" ? "terminal" : key === "admit" || key === "gate" || key === "triage" ? "resting" : "working",
	auto: key !== "gate" && key !== "triage",
	...(key === "gate" || key === "triage" ? { gate: true } : {}),
	...(key === "triage" ? { enabled: false } : {}),
	...(key === "triage" ? { roles: ["triage"], conditions: { source: ["clickup", "prompt", "github"] } } : {}),
});

export const DEFAULT_LIFECYCLE: Lifecycle = {
	source: "built-in",
	phases: KNOWN_PHASES.map(defaultPhase),
	outcomes: {
		triage: [
			{ outcome: "READY", next: "spec" },
			{ outcome: "NEEDS_INPUT", next: "blocked" },
		],
		gate: [
			{ outcome: "approved", next: "setup" },
			{ outcome: "request-changes", next: "gate" },
		],
		review: [
			{ outcome: "PASS", next: "judge", guard: { maxRounds: 2 } },
			{ outcome: "FIX", next: "fix", guard: { maxRounds: 2 } },
		],
		report: [
			{ outcome: "ready", next: "done" },
			{ outcome: "draft", next: "done" },
		],
	},
	rules: [],
};

const EVENT_KINDS = new Set<string>(["issue.arrives", "issue.closed", "pr.opened", "pr.updated", "pr.merged", "pr.closed", "label.changed", "assignee.changed"]);

const stringOrList = (value: unknown, field: string): string | string[] | undefined => {
	if (value === undefined) return undefined;
	if (typeof value === "string" && value.trim() !== "") return value;
	if (Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "")) return value as string[];
	throw new Error(`${field} must be a string or an array of strings`);
};
const numberField = (value: unknown, field: string): number | undefined => {
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	throw new Error(`${field} must be a number`);
};
const conditionOf = (value: unknown, where: string): RuleCondition | undefined => {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} must be an object`);
	const raw = value as Record<string, unknown>;
	return {
		source: stringOrList(raw.source, `${where}.source`),
		label: stringOrList(raw.label, `${where}.label`),
		assignee: typeof raw.assignee === "string" ? raw.assignee : (raw.assignee === undefined ? undefined : (() => { throw new Error(`${where}.assignee must be a string`); })()),
		family: stringOrList(raw.family, `${where}.family`),
		type: stringOrList(raw.type, `${where}.type`),
		phase: stringOrList(raw.phase, `${where}.phase`),
		minConsequence: numberField(raw.minConsequence, `${where}.minConsequence`),
		maxComplexity: numberField(raw.maxComplexity, `${where}.maxComplexity`),
	};
};

/** Parse and validate a lifecycle definition; invalid input throws with the field name. */
export function parseLifecycle(raw: unknown, source: string): Lifecycle {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`lifecycle ${source}: must be a JSON object`);
	const body = raw as Record<string, unknown>;
	const known = new Set<string>(KNOWN_PHASES);
	const phases: PhaseDef[] = [];
	const seen = new Set<string>();
	if (body.phases !== undefined) {
		if (!Array.isArray(body.phases)) throw new Error(`lifecycle ${source}: phases must be an array`);
		for (const [i, item] of body.phases.entries()) {
			const where = `lifecycle ${source}: phases[${i}]`;
			if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`${where} must be an object`);
			const row = item as Record<string, unknown>;
			const key = typeof row.key === "string" ? row.key : "";
			if (!known.has(key)) throw new Error(`${where}.key must be one of the pipeline phases, got ${key || "(missing)"}`);
			if (seen.has(key)) throw new Error(`${where}.key ${key} is listed twice`);
			seen.add(key);
			const kind = row.kind === undefined ? defaultPhase(key).kind : row.kind;
			if (kind !== "resting" && kind !== "working" && kind !== "terminal") throw new Error(`${where}.kind must be resting, working or terminal`);
			const label = row.label === undefined ? DEFAULT_LABELS[key] ?? key : row.label;
			if (typeof label !== "string" || label.trim() === "") throw new Error(`${where}.label must not be empty`);
			if (row.roles !== undefined && (!Array.isArray(row.roles) || !row.roles.every((r) => typeof r === "string"))) throw new Error(`${where}.roles must be an array of strings`);
			if (row.auto !== undefined && typeof row.auto !== "boolean") throw new Error(`${where}.auto must be true or false`);
			if (row.gate !== undefined && typeof row.gate !== "boolean") throw new Error(`${where}.gate must be true or false`);
			if (row.enabled !== undefined && typeof row.enabled !== "boolean") throw new Error(`${where}.enabled must be true or false`);
			phases.push({
				key, label, kind,
				...(row.roles !== undefined ? { roles: row.roles as string[] } : {}),
				...(row.gate !== undefined ? { gate: row.gate as boolean } : {}),
				...(row.enabled !== undefined ? { enabled: row.enabled as boolean } : {}),
				...(row.auto !== undefined ? { auto: row.auto as boolean } : {}),
				...(row.conditions !== undefined ? { conditions: conditionOf(row.conditions, `${where}.conditions`) } : {}),
				...(typeof row.description === "string" ? { description: row.description } : {}),
			});
		}
	}
	for (const key of KNOWN_PHASES) if (!seen.has(key)) phases.push(defaultPhase(key));
	if (phases.length === 0) throw new Error(`lifecycle ${source}: no phases`);
	const outcomes: Record<string, OutcomeDef[]> = {};
	if (body.outcomes !== undefined) {
		if (typeof body.outcomes !== "object" || body.outcomes === null || Array.isArray(body.outcomes)) throw new Error(`lifecycle ${source}: outcomes must be an object`);
		for (const [phase, list] of Object.entries(body.outcomes as Record<string, unknown>)) {
			if (!known.has(phase)) throw new Error(`lifecycle ${source}: outcomes has unknown phase ${phase}`);
			if (!Array.isArray(list)) throw new Error(`lifecycle ${source}: outcomes.${phase} must be an array`);
			outcomes[phase] = list.map((item, i) => {
				const where = `lifecycle ${source}: outcomes.${phase}[${i}]`;
				if (typeof item !== "object" || item === null) throw new Error(`${where} must be an object`);
				const row = item as Record<string, unknown>;
				const outcome = typeof row.outcome === "string" && row.outcome.trim() !== "" ? row.outcome.trim() : (() => { throw new Error(`${where}.outcome must not be empty`); })();
				const next = typeof row.next === "string" ? row.next : "";
				if (next !== "blocked" && next !== "done" && !known.has(next)) throw new Error(`${where}.next must be a phase, blocked or done, got ${next || "(missing)"}`);
				const guard = row.guard === undefined ? undefined : (() => {
					const g = row.guard as Record<string, unknown>;
					const maxRounds = numberField(g.maxRounds, `${where}.guard.maxRounds`);
					if (maxRounds !== undefined && maxRounds < 1) throw new Error(`${where}.guard.maxRounds must be at least 1`);
					return maxRounds === undefined ? undefined : { maxRounds };
				})();
				return { outcome, next, ...(guard ? { guard } : {}) };
			});
		}
	}
	const rules: EventRule[] = [];
	if (body.rules !== undefined) {
		if (!Array.isArray(body.rules)) throw new Error(`lifecycle ${source}: rules must be an array`);
		for (const [i, item] of body.rules.entries()) {
			const where = `lifecycle ${source}: rules[${i}]`;
			if (typeof item !== "object" || item === null) throw new Error(`${where} must be an object`);
			const row = item as Record<string, unknown>;
			const on = typeof row.on === "string" ? row.on : "";
			if (!EVENT_KINDS.has(on)) throw new Error(`${where}.on must be one of ${[...EVENT_KINDS].join(", ")}`);
			const action = row.action as Record<string, unknown> | undefined;
			if (typeof action !== "object" || action === null) throw new Error(`${where}.action must be an object`);
			const type = action.type;
			if (type !== "start" && type !== "move" && type !== "notify" && type !== "accept") throw new Error(`${where}.action.type must be start, move, notify or accept`);
			if ((type === "move" || type === "accept") && (typeof action.phase !== "string" || !known.has(action.phase))) throw new Error(`${where}.action.phase must be a known phase`);
			if (action.gate !== undefined && typeof action.gate !== "boolean") throw new Error(`${where}.action.gate must be true or false`);
			if (action.message !== undefined && typeof action.message !== "string") throw new Error(`${where}.action.message must be a string`);
			rules.push({
				...(typeof row.name === "string" && row.name.trim() !== "" ? { name: row.name.trim() } : {}),
				on: on as EventKind,
				...(row.when !== undefined ? { when: conditionOf(row.when, `${where}.when`) } : {}),
				action: { type, ...(typeof action.phase === "string" ? { phase: action.phase } : {}), ...(typeof action.gate === "boolean" ? { gate: action.gate } : {}), ...(typeof action.message === "string" ? { message: action.message } : {}) },
			});
		}
	}
	const result: Lifecycle = { source, phases, outcomes, rules };
	validateLifecycle(result);
	return result;
}

export function validateLifecycle(lifecycle: Lifecycle): void {
	const keys = new Set(lifecycle.phases.map((p) => p.key));
	for (const phase of lifecycle.phases) {
		if (!keys.has(phase.key)) throw new Error(`lifecycle ${lifecycle.source}: phase ${phase.key} is missing`);
	}
}

/** Load LIFECYCLE_FILE, or lifecycle.json in the factory root, or the built-in default. */
export function loadLifecycle(file?: string, here?: string): Lifecycle {
	const chosen = (file ?? "").trim() || (here ? join(here, "lifecycle.json") : "");
	if (chosen === "") return DEFAULT_LIFECYCLE;
	let text: string;
	try {
		text = readFileSync(chosen, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && (file ?? "").trim() === "") return DEFAULT_LIFECYCLE;
		throw new Error(`lifecycle ${chosen}: cannot read: ${error instanceof Error ? error.message : String(error)}`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`lifecycle ${chosen}: not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parseLifecycle(raw, chosen);
}

export const phaseDef = (lifecycle: Lifecycle, key: string): PhaseDef | undefined => lifecycle.phases.find((p) => p.key === key);
export const phaseLabel = (lifecycle: Lifecycle, key: string): string => phaseDef(lifecycle, key)?.label ?? DEFAULT_LABELS[key] ?? key;

export type RuleContext = {
	readonly source?: string | null;
	readonly labels?: readonly string[];
	readonly assignee?: string | null;
	readonly family?: string | null;
	readonly type?: string | null;
	readonly phase?: string | null;
	readonly consequence?: number | null;
	readonly complexity?: number | null;
};

const oneOf = (value: string, allowed: string | readonly string[] | undefined): boolean => {
	if (allowed === undefined) return true;
	const list = typeof allowed === "string" ? [allowed] : allowed;
	return list.some((a) => a.toLowerCase() === value.toLowerCase());
};

/** Whether a rule condition matches the given context (all present fields must match). */
export function matchesCondition(condition: RuleCondition | undefined, context: RuleContext): boolean {
	if (condition === undefined) return true;
	if (condition.source !== undefined && !oneOf(context.source ?? "clickup", condition.source)) return false;
	if (condition.label !== undefined) {
		const wanted = typeof condition.label === "string" ? [condition.label] : [...condition.label];
		const have = (context.labels ?? []).map((l) => l.toLowerCase());
		if (!wanted.some((l) => have.includes(l.toLowerCase()))) return false;
	}
	if (condition.assignee !== undefined && (context.assignee ?? "").toLowerCase() !== condition.assignee.toLowerCase()) return false;
	if (condition.family !== undefined && !oneOf(context.family ?? "", condition.family)) return false;
	if (condition.type !== undefined && !oneOf(context.type ?? "", condition.type)) return false;
	if (condition.phase !== undefined && !oneOf(context.phase ?? "", condition.phase)) return false;
	if (condition.minConsequence !== undefined && (context.consequence ?? 0) < condition.minConsequence) return false;
	if (condition.maxComplexity !== undefined && (context.complexity ?? 0) > condition.maxComplexity) return false;
	return true;
}

/** Whether a phase starts on its own for this context (a phase with auto:false waits for a person). */
export function shouldAutoStart(lifecycle: Lifecycle, phase: string, context: RuleContext): boolean {
	const def = phaseDef(lifecycle, phase);
	if (def === undefined) return true;
	if (def.auto === false) return false;
	return matchesCondition(def.conditions, context);
}

export function outcomeNext(lifecycle: Lifecycle, phase: string, outcome: string, state: { round?: number } = {}): string | null {
	const list = lifecycle.outcomes[phase] ?? DEFAULT_LIFECYCLE.outcomes[phase] ?? [];
	const found = list.find((o) => o.outcome.toLowerCase() === outcome.toLowerCase());
	if (found === undefined) return null;
	if (found.guard?.maxRounds !== undefined && state.round !== undefined && state.round > found.guard.maxRounds) return null;
	return found.next;
}

export type RuleDecision = { rule: EventRule; name: string; text: string };

/** The event rules that match; the caller applies the action and logs the text on the ticket. */
export function evaluateRules(lifecycle: Lifecycle, event: EventKind, context: RuleContext): RuleDecision[] {
	return lifecycle.rules.filter((rule) => rule.on === event && matchesCondition(rule.when, context)).map((rule, i) => {
		const name = rule.name ?? `${rule.on}#${i + 1}`;
		const target = rule.action.phase ? ` -> ${rule.action.phase}` : "";
		const message = rule.action.message ? `: ${rule.action.message}` : "";
		return { rule, name, text: `Rule "${name}" matched ${event}: ${rule.action.type}${target}${message}` };
	});
}
