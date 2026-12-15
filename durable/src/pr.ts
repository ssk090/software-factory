// PR handoff: the structured risk report (RUN_DIR/pr-summary.json) next to the human pr-body.md,
// deterministic high-risk path rules with a fail-safe high default, screenshot sections for the PR
// body, and the human-comment classifier used by follow-up and risk-gated auto-merge.
import { redact } from "./secrets.ts";

export type RiskLevel = "low" | "medium" | "high";
export type RiskSummary = {
	level: RiskLevel;
	reasons: string[];
	undo: string[];
	changedRepos: string[];
	apiChanges: string[];
	thirdParty: string[];
	screenshots: string[];
};
export type RiskReport = RiskSummary & { deterministic: RiskLevel; deterministicReasons: string[]; modelLevel: RiskLevel | null; failSafe: boolean };

const ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };
export const maxRisk = (a: RiskLevel, b: RiskLevel): RiskLevel => (ORDER[a] >= ORDER[b] ? a : b);

type Rule = { id: string; re: RegExp; undo: string; medium?: boolean };
const RULES: Rule[] = [
	{ id: "auth", re: /(?:^|\/)(?:auth|oauth|login|logout|session|sessions|security|permission|permissions|rbac|acl|jwt|sso|saml|password|passwords)(?:\/|\.|-|_|$)/i, undo: "could lock users out, open access or break sign-in" },
	{ id: "migration", re: /(?:^|\/)(?:migrations?|migrate|alembic|flyway|liquibase)(?:\/|\.|$)|\.sql$|schema\.(?:prisma|graphql|sql)$/i, undo: "could corrupt or lose production data" },
	{ id: "api-contract", re: /(?:^|\/)(?:openapi|swagger|api\.(?:yaml|json|ya?ml)|.*\.proto|.*\.graphql|.*\.gql|dto|dtos|controllers?|resources?|routes?|endpoints?)(?:\/|\.|$)|(?:Controller|Resource|Dto|DTO|Request|Response)\.(?:java|kt|ts)$/i, undo: "could break API consumers or stored payload contracts" },
	{ id: "money", re: /(?:^|\/|[_-])(?:billing|payments?|invoices?|prices?|pricing|money|currency|stripe|refunds?|tax(?:es)?|ledger|accounting|checkout)(?:\/|\.|-|_|$)/i, undo: "could charge the wrong amount or lose money" },
	{ id: "infra", re: /(?:^|\/)(?:Dockerfile|docker-compose(?:\.[\w-]+)?\.ya?ml|\.github\/workflows\/|terraform|helm|k8s|kubernetes|deploy|infra|\.env|config\.env|secrets?|credentials)(?:\/|\.|-|_|$)|(?:^|\/)[^/]*\.tf$/i, undo: "could change production deployment, configuration or secrets" },
	{ id: "deletion", re: /(?:delete|destroy|purge|drop|truncate|wipe|erase)[^/]*(?:\/|\.|$)|(?:^|\/)[^/]*(?:delete|destroy|purge|drop|truncate|wipe|erase)[^/]*$/i, undo: "could delete data or resources" },
	{ id: "manifests", re: /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pom\.xml|build\.gradle(?:\.kts)?|Cargo\.toml|go\.mod|pyproject\.toml|requirements[^/]*\.txt)$/i, undo: "could change the dependency or build supply chain", medium: true },
];

/** Deterministic risk floor from the changed paths (auth, migrations, API contracts, money, deletion, infra). */
export function deterministicRisk(files: readonly string[]): { level: RiskLevel; reasons: string[]; undo: string[] } {
	let level: RiskLevel = "low";
	const reasons: string[] = [];
	const undo = new Set<string>();
	for (const raw of files) {
		const file = raw.replace(/^\.\//, "").replace(/\\/g, "/");
		for (const rule of RULES) {
			if (!rule.re.test(file)) continue;
			const hit = rule.medium === true ? "medium" : "high";
			level = maxRisk(level, hit);
			if (reasons.length < 12) reasons.push(`${rule.id}: ${file}`);
			undo.add(rule.undo);
		}
	}
	return { level, reasons, undo: [...undo] };
}

function stringList(value: unknown, field: string, faults: string[]): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
		faults.push(`${field} must be an array of non-empty strings`);
		return [];
	}
	return (value as string[]).map((v) => redact(v).text);
}

export function parsePrSummary(text: string, label = "pr-summary.json"): { ok: true; summary: RiskSummary } | { ok: false; faults: string[] } | null {
	if (text.trim() === "") return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, faults: [`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, faults: [`${label} must be a JSON object`] };
	const body = raw as Record<string, unknown>;
	const faults: string[] = [];
	const level = body.risk;
	if (level !== "low" && level !== "medium" && level !== "high") faults.push(`${label}: risk must be low, medium or high`);
	const reasons = stringList(body.reasons, `${label}: reasons`, faults);
	const undo = stringList(body.undo, `${label}: undo`, faults);
	const changedRepos = stringList(body.changedRepos ?? body.repos, `${label}: changedRepos`, faults);
	const apiChanges = stringList(body.apiChanges, `${label}: apiChanges`, faults);
	const thirdParty = stringList(body.thirdParty, `${label}: thirdParty`, faults);
	const screenshots = stringList(body.screenshots, `${label}: screenshots`, faults);
	if (faults.length > 0) return { ok: false, faults };
	return { ok: true, summary: { level: level as RiskLevel, reasons, undo, changedRepos, apiChanges, thirdParty, screenshots } };
}

/**
 * Combine the model's risk summary with deterministic path rules. Missing or invalid structured
 * summary fails safe to high. A deterministic high floor always wins over a lower model level.
 */
export function resolveRisk(input: { files: readonly string[]; summaryText: string; defaultRepos?: readonly string[] }): RiskReport {
	const floor = deterministicRisk(input.files);
	const parsed = parsePrSummary(input.summaryText);
	let modelLevel: RiskLevel | null = null;
	let failSafe = false;
	const reasons = [...floor.reasons];
	const undo = new Set(floor.undo);
	let changedRepos = [...(input.defaultRepos ?? [])];
	let apiChanges: string[] = [];
	let thirdParty: string[] = [];
	let screenshots: string[] = [];
	if (parsed === null) {
		failSafe = true;
		reasons.unshift("no pr-summary.json: fail safe to high");
		undo.add("the change could be risky because the risk report is missing");
	} else if (!parsed.ok) {
		failSafe = true;
		reasons.unshift(...parsed.faults.map((f) => `risk report fault: ${f}`));
		undo.add("the change could be risky because the risk report is invalid");
	} else {
		modelLevel = parsed.summary.level;
		reasons.push(...parsed.summary.reasons);
		for (const u of parsed.summary.undo) undo.add(u);
		changedRepos = parsed.summary.changedRepos.length > 0 ? parsed.summary.changedRepos : changedRepos;
		apiChanges = parsed.summary.apiChanges;
		thirdParty = parsed.summary.thirdParty;
		screenshots = parsed.summary.screenshots;
	}
	const level = maxRisk(floor.level, modelLevel ?? "high");
	if (modelLevel !== null && ORDER[modelLevel] < ORDER[level]) reasons.push(`deterministic path rules raised ${modelLevel} risk to ${level}`);
	return {
		level, reasons: [...new Set(reasons)].slice(0, 20), undo: [...undo], changedRepos, apiChanges, thirdParty, screenshots,
		deterministic: floor.level, deterministicReasons: floor.reasons, modelLevel, failSafe,
	};
}

/** Append the screenshots section to a PR body: uploaded links, or the truthful missing/not-run note. */
export function screenshotSection(urls: readonly { name: string; url: string }[], missing: string | null): string {
	const lines = ["", "## Screenshots", ""];
	if (urls.length > 0) {
		for (const item of urls) lines.push(`- ${item.name}: ${item.url}`);
	} else if (missing !== null) {
		lines.push(missing);
	} else {
		lines.push("Screenshots: not run (the browser check did not run). A missing screenshot is not a pass.");
	}
	lines.push("");
	return lines.join("\n");
}

/** Remove any old Screenshots section before appending the current one. */
export function withScreenshotSection(body: string, section: string): string {
	const cleaned = body.replace(/\n## Screenshots\n[\s\S]*?(?=\n## |\s*$)/, "").trimEnd();
	return `${cleaned}${section.startsWith("\n") ? "" : "\n"}${section}`.trimEnd() + "\n";
}

/** Whether a human comment asks for a change (used by follow-up and auto-merge refusal). */
export function askingForChanges(comments: readonly string[]): boolean {
	return comments.some((c) => /\b(please|change|fix|should|wrong|nit|request(?:ed|ing)?|rename|update|remove|add|missing|broken|revert)\b/i.test(c));
}
