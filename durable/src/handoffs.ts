// The machine contract of every stage: a small JSON Schema per role and the sidecar JSON file each
// agent writes next to its human Markdown. The pipeline validates it before it moves on; the old
// Markdown parsers stay as a fallback for runs from before the sidecars.
export type JsonSchema = {
	type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
	enum?: readonly string[];
	required?: readonly string[];
	properties?: Record<string, JsonSchema>;
	items?: JsonSchema;
	default?: unknown;
	minimum?: number;
	maximum?: number;
	minLength?: number;
};

export type HandoffRole = "triage" | "spec" | "plan" | "test" | "code" | "docs" | "review" | "fix" | "judge" | "integrate";
export type Handoff = Record<string, unknown>;
export type Validation = { ok: true; value: Handoff } | { ok: false; faults: string[] };

const str: JsonSchema = { type: "string" };
const bool: JsonSchema = { type: "boolean" };
const strings: JsonSchema = { type: "array", items: str };
const stringsDefault: JsonSchema = { ...strings, default: [] };
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required });
const list = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "array", items: object(properties, required) });
const listDefault = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ ...list(properties, required), default: [] });

const commentsSchema = listDefault({ path: str, line: { type: "integer", minimum: 1 }, body: str, start_line: { type: "integer", minimum: 1 } }, ["path", "line", "body"]);

/** One schema per role (the work report is what the code role writes). */
export const HandoffSchemas: Record<string, JsonSchema> = {
	triage: object({ actionable: bool, kind: { enum: ["bug", "feature", "chore"] }, reason: str }, ["actionable", "kind", "reason"]),
	spec: object({ status: { enum: ["READY", "NEEDS_INPUT"] }, repos: strings, acIds: strings }, ["status", "repos", "acIds"]),
	plan: object({ files: strings, tests: strings, repos: strings, testCmd: { type: "string", default: "", minLength: 0 } }, ["files", "tests", "repos"]),
	test: object({ status: { enum: ["READY", "NEEDS_INPUT"] }, summary: str, tests: strings }, ["status", "summary", "tests"]),
	work: object({ status: { enum: ["DONE", "BLOCKED"] }, summary: str, filesChanged: strings, testsAdded: strings, testsPass: bool }, ["status", "summary", "filesChanged", "testsAdded", "testsPass"]),
	docs: object({ status: { enum: ["UPDATED", "NONE"] }, summary: str, filesChanged: strings }, ["status", "summary", "filesChanged"]),
	review: object({ verdict: { enum: ["PASS", "FIX"] }, findings: list({ severity: { enum: ["P1", "P2", "P3"] }, text: str }, ["severity", "text"]), comments: commentsSchema }, ["verdict", "findings"]),
	fix: object({ status: { enum: ["FIXED", "UNCHANGED"] }, summary: str, filesChanged: strings }, ["status", "summary", "filesChanged"]),
	judge: object({
		score: { type: "number", minimum: 1, maximum: 5 }, summary: str,
		criteria: listDefault({ id: str, text: str, status: str, evidence: str }, ["id", "status"]),
		spec_gaps: stringsDefault,
		hallucinations: listDefault({ claim: str, where: str, why: str }, ["claim", "why"]),
		out_of_scope: stringsDefault,
		prompt_suggestions: listDefault({ agent: str, problem: str, suggestion: str }, ["agent", "suggestion"]),
	}, ["score", "summary"]),
	integrate: object({ merged: bool, testsPass: bool, summary: str }, ["merged", "testsPass", "summary"]),
};

/** Which schema a role's report uses (the coder writes the work report). */
export const schemaFor = (role: HandoffRole): JsonSchema => HandoffSchemas[role === "code" ? "work" : role]!;

/** The sidecar file an agent writes in RUN_DIR (judge.json is the existing judge report). */
export const handoffFile = (role: HandoffRole): string => (role === "judge" ? "judge.json" : `${role}-report.json`);

const typeOk = (type: string, value: unknown): boolean => {
	if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
	if (type === "array") return Array.isArray(value);
	if (type === "integer") return Number.isInteger(value);
	if (type === "number") return typeof value === "number" && Number.isFinite(value);
	return typeof value === type;
};

function check(schema: JsonSchema, value: unknown, path: string, faults: string[]): unknown {
	if (value === undefined) {
		if (schema.default !== undefined) return structuredClone(schema.default);
		faults.push(`${path} is required`);
		return value;
	}
	if (schema.type !== undefined && !typeOk(schema.type, value)) {
		faults.push(`${path} must be ${schema.type === "array" || schema.type === "object" ? "an" : "a"} ${schema.type}${schema.enum ? ` (${schema.enum.join(", ")})` : ""}`);
		return value;
	}
	if (schema.enum !== undefined && (typeof value !== "string" || !schema.enum.includes(value))) {
		faults.push(`${path} must be one of ${schema.enum.join(", ")}`);
		return value;
	}
	if (typeof value === "number") {
		if (schema.minimum !== undefined && value < schema.minimum) faults.push(`${path} must be at least ${schema.minimum}`);
		if (schema.maximum !== undefined && value > schema.maximum) faults.push(`${path} must be at most ${schema.maximum}`);
	}
	if (typeof value === "string" && (schema.minLength ?? 1) > 0 && value.trim() === "") faults.push(`${path} must not be empty`);
	if (Array.isArray(value) && schema.items !== undefined) {
		for (const [i, item] of value.entries()) check(schema.items, item, `${path}[${i}]`, faults);
	}
	if (schema.properties !== undefined && typeof value === "object" && value !== null && !Array.isArray(value)) {
		const input = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		const required = new Set(schema.required ?? []);
		for (const [key, prop] of Object.entries(schema.properties)) {
			const present = input[key] !== undefined;
			if (!present && !required.has(key) && prop.default === undefined) continue;
			out[key] = check(prop, input[key], path === "" ? key : `${path}.${key}`, faults);
		}
		return out;
	}
	return value;
}

/** Validate a JSON value against a role's schema; extra keys are dropped. */
export function validateHandoffValue(role: HandoffRole, value: unknown, label = "the report"): Validation {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, faults: [`${label} must be a JSON object`] };
	const faults: string[] = [];
	const out = check(schemaFor(role), value, "", faults) as Handoff;
	return faults.length === 0 ? { ok: true, value: out } : { ok: false, faults };
}

/** Validate the text of a report file (a fenced JSON block is accepted, as for judge.json). */
export function validateHandoff(role: HandoffRole, text: string, label = "the report"): Validation {
	const body = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(text)?.[1] ?? text;
	if (body.trim() === "") return { ok: false, faults: [`${label} is empty`] };
	let raw: unknown;
	try {
		raw = JSON.parse(body);
	} catch (error) {
		return { ok: false, faults: [`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] };
	}
	return validateHandoffValue(role, raw, label);
}

/** One line for the timeline: the facts the next stage needs. */
export function handoffSummary(role: HandoffRole, value: Handoff): string {
	const count = (key: string) => (Array.isArray(value[key]) ? (value[key] as unknown[]).length : 0);
	const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : "");
	switch (role) {
		case "triage":
			return `${value.actionable === true ? "actionable" : "not actionable"}, kind ${text("kind")}: ${text("reason")}`;
		case "spec":
			return `${text("status")}, ${count("acIds")} AC(s), ${count("repos")} repo(s)`;
		case "plan":
			return `${count("files")} file(s), ${count("tests")} test(s), ${count("repos")} repo(s)${text("testCmd") ? `, TEST_CMD ${text("testCmd")}` : ""}`;
		case "test":
			return `${text("status")}, ${count("tests")} test(s): ${text("summary")}`;
		case "code":
			return `${text("status")}, ${count("filesChanged")} file(s), tests ${value.testsPass === true ? "pass" : "fail"}: ${text("summary")}`;
		case "docs":
			return `${text("status")}, ${count("filesChanged")} file(s): ${text("summary")}`;
		case "review": {
			const findings = (value.findings as { severity?: string }[] | undefined) ?? [];
			return `${text("verdict")}, ${findings.length} finding(s), ${count("comments")} inline comment(s)`;
		}
		case "fix":
			return `${text("status")}, ${count("filesChanged")} file(s): ${text("summary")}`;
		case "judge":
			return `${String(value.score ?? "?")}/5, ${count("criteria")} criteria, ${count("hallucinations")} hallucination(s)`;
		case "integrate":
			return `${value.merged === true ? "merged" : "not merged"}, tests ${value.testsPass === true ? "pass" : "fail"}: ${text("summary")}`;
	}
}
