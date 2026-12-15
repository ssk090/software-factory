// Scheduled triggers: named prompts on an interval or a five-field cron, run by a durable loop in
// host.ts. A trigger creates a factory ticket (ClickUp or the configured tracker), runs the pipeline
// with the trigger kind (chore by default skips the docs writer and the judge), and is capped and
// deduplicated per day so a sweep cannot spam the repo.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";

export type Trigger = {
	readonly name: string;
	readonly prompt: string;
	readonly intervalSeconds: number;
	readonly cron: string;
	readonly repo: string;
	readonly base: string;
	readonly skills: readonly string[];
	readonly budgetUsd: number;
	readonly kind: "chore" | "feature" | "bug";
	readonly skipGate: boolean;
	readonly maxPerDay: number;
	readonly enabled: boolean;
};
export type TriggersConfig = { readonly file: string; readonly triggers: readonly Trigger[] };

export type TriggerRunState = {
	lastRunAt: number;
	lastSlot: string;
	day: string;
	count: number;
	ticketIds: string[];
	lastResult: string;
	lastError: string | null;
};
export const TriggersDoc = defineDoc<{ runs: Record<string, TriggerRunState> }>({
	kind: "factory.triggers",
	version: 1,
	scope: "session",
	initial: () => ({ runs: {} }),
});

const parseCronField = (field: string, min: number, max: number, where: string): ((n: number) => boolean) => {
	const parts = field.split(",").map((p) => p.trim());
	if (parts.some((p) => p === "")) throw new Error(`${where}: empty cron field`);
	const tests: ((n: number) => boolean)[] = [];
	for (const part of parts) {
		const [range, stepRaw] = part.split("/");
		const step = stepRaw === undefined ? 1 : Number(stepRaw);
		if (!Number.isInteger(step) || step < 1) throw new Error(`${where}: bad cron step ${part}`);
		let lo = min;
		let hi = max;
		if (range !== "*") {
			const m = /^(\d+)(?:-(\d+))?$/.exec(range ?? "");
			if (m === null) throw new Error(`${where}: bad cron value ${part}`);
			lo = Number(m[1]);
			hi = m[2] === undefined ? lo : Number(m[2]);
			if (lo < min || hi > max || lo > hi) throw new Error(`${where}: cron value ${part} out of range ${min}-${max}`);
		}
		tests.push((n) => n >= lo && n <= hi && (n - lo) % step === 0);
	}
	return (n) => tests.some((t) => t(n));
};

/** A small five-field cron matcher (minute hour day-of-month month day-of-week). */
export function parseCron(expr: string): (date: Date) => boolean {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error(`cron must have five fields (minute hour day month weekday), got ${expr}`);
	const [minute, hour, day, month, dow] = fields as [string, string, string, string, string];
	const m = parseCronField(minute, 0, 59, "cron minute");
	const h = parseCronField(hour, 0, 23, "cron hour");
	const dom = parseCronField(day, 1, 31, "cron day");
	const mon = parseCronField(month, 1, 12, "cron month");
	const w = parseCronField(dow, 0, 7, "cron weekday");
	return (date) => m(date.getMinutes()) && h(date.getHours()) && dom(date.getDate()) && mon(date.getMonth() + 1) && (w(date.getDay()) || (date.getDay() === 0 && w(7)));
}

export function loadTriggers(env: NodeJS.ProcessEnv = process.env): TriggersConfig {
	const file = (env.TRIGGERS_FILE ?? "").trim();
	if (file === "") return { file, triggers: [] };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`TRIGGERS_FILE=${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const list = Array.isArray(raw) ? raw : (raw as { triggers?: unknown } | null)?.triggers;
	if (!Array.isArray(list)) throw new Error(`TRIGGERS_FILE=${file}: must be a JSON array or { "triggers": [...] }`);
	const names = new Set<string>();
	const triggers: Trigger[] = list.map((item, i) => {
		const where = `TRIGGERS_FILE=${file} trigger ${i + 1}`;
		if (typeof item !== "object" || item === null) throw new Error(`${where} must be an object`);
		const row = item as Record<string, unknown>;
		const name = typeof row.name === "string" ? row.name.trim() : "";
		if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(name)) throw new Error(`${where}: name must be lowercase letters, digits, dot, dash or underscore`);
		if (names.has(name)) throw new Error(`${where}: duplicate trigger name ${name}`);
		names.add(name);
		const prompt = typeof row.prompt === "string" ? row.prompt.trim() : "";
		if (prompt === "") throw new Error(`${where} (${name}): prompt is required`);
		const intervalSeconds = row.intervalSeconds === undefined ? 0 : Number(row.intervalSeconds);
		if (row.intervalSeconds !== undefined && (!Number.isInteger(intervalSeconds) || intervalSeconds < 1)) throw new Error(`${where} (${name}): intervalSeconds must be a positive integer`);
		const cron = typeof row.cron === "string" ? row.cron.trim() : "";
		if (cron !== "") parseCron(cron);
		if (intervalSeconds === 0 && cron === "") throw new Error(`${where} (${name}): set intervalSeconds or cron`);
		if (row.enabled !== undefined && typeof row.enabled !== "boolean") throw new Error(`${where} (${name}): enabled must be true or false`);
		const kind = row.kind === undefined ? "chore" : row.kind;
		if (kind !== "chore" && kind !== "feature" && kind !== "bug") throw new Error(`${where} (${name}): kind must be chore, feature or bug`);
		const maxPerDay = row.maxPerDay === undefined ? 1 : Number(row.maxPerDay);
		if (!Number.isInteger(maxPerDay) || maxPerDay < 1) throw new Error(`${where} (${name}): maxPerDay must be at least 1`);
		const budgetUsd = row.budgetUsd === undefined ? 0 : Number(row.budgetUsd);
		if (!Number.isFinite(budgetUsd) || budgetUsd < 0) throw new Error(`${where} (${name}): budgetUsd must be a number >= 0`);
		const skills = Array.isArray(row.skills) ? row.skills.filter((s): s is string => typeof s === "string") : [];
		return {
			name, prompt, intervalSeconds, cron,
			repo: typeof row.repo === "string" ? row.repo.trim() : "",
			base: typeof row.base === "string" ? row.base.trim() : "",
			skills, budgetUsd, kind,
			skipGate: row.skipGate === undefined ? kind === "chore" : row.skipGate === true,
			maxPerDay,
			enabled: row.enabled !== false,
		};
	});
	return { file, triggers };
}

export const dayKey = (at = Date.now()): string => new Date(at).toISOString().slice(0, 10);

/** Whether a trigger is due now, from its interval or cron slot and its last recorded run. */
export function triggerDue(trigger: Trigger, state: TriggerRunState | undefined, now = Date.now()): boolean {
	if (!trigger.enabled) return false;
	const last = state?.lastRunAt;
	if (trigger.intervalSeconds > 0) return last === undefined || now - last >= trigger.intervalSeconds * 1000;
	// Cron is evaluated in local time, matching the server's timezone.
	const local = new Date(now);
	const slot = `${local.getFullYear()}-${local.getMonth() + 1}-${local.getDate()} ${local.getHours()}:${local.getMinutes()}`;
	return parseCron(trigger.cron)(local) && state?.lastSlot !== slot;
}

/** A stable hash of the trigger template, for deduplicating identical runs. */
export const triggerPromptHash = (trigger: Trigger): string => createHash("sha1").update(trigger.prompt).digest("hex").slice(0, 12);
