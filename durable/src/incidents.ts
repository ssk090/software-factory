// Matching new or regressed Sentry issues to merged factory work: exact merge commit or release,
// stack/culprit file overlapping the PR's changed files, or an explicit PR/revert mention. The match
// is only a suggestion until a person confirms or dismisses it; nothing is auto-blamed.
import type { IncidentCandidate, IncidentMatch } from "./docs.ts";

type Frame = { filename?: string; absPath?: string; module?: string; function?: string; inApp?: boolean };
type ExceptionValue = { type?: string; value?: string; stacktrace?: { frames?: Frame[] } };

const frameFiles = (event: unknown): string[] => {
	const entries = (event as { entries?: { type?: string; data?: { values?: ExceptionValue[] } }[] } | null)?.entries ?? [];
	const values = entries.find((e) => e.type === "exception")?.data?.values ?? [];
	const out: string[] = [];
	for (const value of values) for (const frame of value.stacktrace?.frames ?? []) {
		const file = frame.filename ?? frame.absPath ?? frame.module ?? "";
		if (file !== "") out.push(file.replace(/\\/g, "/"));
	}
	const raw = event as { exception?: { values?: ExceptionValue[] } } | null;
	for (const value of raw?.exception?.values ?? []) for (const frame of value.stacktrace?.frames ?? []) {
		const file = frame.filename ?? frame.absPath ?? frame.module ?? "";
		if (file !== "") out.push(file.replace(/\\/g, "/"));
	}
	return [...new Set(out)];
};

const normalize = (file: string): string => file.replace(/^\.\//, "").replace(/^[a-z]+:\/\//i, "").replace(/\\/g, "/");
const overlaps = (issueFiles: readonly string[], changedFiles: readonly string[]): string[] => {
	const hits = new Set<string>();
	for (const issueFile of issueFiles) {
		const file = normalize(issueFile);
		for (const changed of changedFiles) {
			const c = normalize(changed);
			if (c === "" || file === "") continue;
			if (file === c || file.endsWith(`/${c}`) || c.endsWith(`/${file}`)) hits.add(c);
		}
	}
	return [...hits];
};

/** Match one issue against merged factory tickets; highest confidence wins (exact, file, text). */
export function matchIncident(
	issue: { title: string; culprit: string; release?: string | null; shortId?: string; permalink?: string },
	event: unknown,
	candidates: readonly IncidentCandidate[],
): { candidate: IncidentCandidate; match: IncidentMatch } | null {
	const text = `${issue.title} ${issue.culprit} ${issue.release ?? ""} ${issue.permalink ?? ""}`;
	const frames = frameFiles(event);
	const culpritFiles = issue.culprit.split(/[\s,()]+/).filter((part) => /\.[A-Za-z0-9]{1,8}(?::\d+)?$/.test(part));
	const issueFiles = [...new Set([...frames, ...culpritFiles])];
	const sorted = candidates.slice().sort((a, b) => (b.mergedAt ?? 0) - (a.mergedAt ?? 0));
	// 1. Exact commit / release.
	for (const candidate of sorted) {
		const commit = (candidate.mergeCommit ?? "").trim();
		if (commit === "") continue;
		const short = commit.slice(0, 7);
		if ((issue.release ?? "").includes(commit) || (issue.release ?? "").includes(short) || text.includes(commit) || (short.length >= 7 && text.includes(short))) {
			return { candidate, match: { confidence: "exact-commit", matcher: "merge commit or release", files: [], matched: commit } };
		}
	}
	// 2. Stack/culprit file overlapping the PR's changed files.
	for (const candidate of sorted) {
		const hits = overlaps(issueFiles, candidate.changedFiles);
		if (hits.length > 0) return { candidate, match: { confidence: "file-overlap", matcher: "stack or culprit file in PR", files: hits.slice(0, 10), matched: hits.join(", ") } };
	}
	// 3. Explicit PR/revert mention.
	for (const candidate of sorted) {
		if (candidate.pr === null || candidate.pr === "") continue;
		const number = /(?:\/pull\/|\/pr\/)(\d+)/.exec(candidate.pr)?.[1] ?? "";
		const mention = text.includes(candidate.pr) || (number !== "" && (new RegExp(`\\bPR\\s*#?${number}\\b`, "i").test(text) || new RegExp(`#${number}\\b`).test(text) || new RegExp(`\\brevert(?:s|ed)?\\s+#?${number}\\b`, "i").test(text)));
		if (mention) return { candidate, match: { confidence: "text-mention", matcher: "PR or revert mention", files: [], matched: candidate.pr } };
	}
	return null;
}

/** The short line shown on the Sentry card, ticket detail and board. */
export function incidentSummary(candidate: IncidentCandidate, match: IncidentMatch, now = Date.now()): string {
	const age = candidate.mergedAt === null || candidate.mergedAt === undefined ? "" : (() => {
		const hours = Math.max(0, (now - candidate.mergedAt) / 3_600_000);
		return hours < 1 ? "just now" : hours < 48 ? `${Math.round(hours)}h ago` : `${Math.round(hours / 24)}d ago`;
	})();
	const parts = [
		`likely caused by ${candidate.cid}${candidate.pr ? ` (${candidate.pr})` : ""}`,
		candidate.mergedAt ? `merged ${age}` : "",
		candidate.model ? `model ${candidate.model}` : "",
		candidate.skills.length > 0 ? `skills ${candidate.skills.join(", ")}` : "",
		candidate.reviewVerdict ? `review ${candidate.reviewVerdict}` : "",
		candidate.judgeScore !== null ? `judge ${candidate.judgeScore}/5` : "",
		match.files.length > 0 ? `files ${match.files.slice(0, 3).join(", ")}` : "",
	];
	return `${parts.filter(Boolean).join(", ")} (${match.confidence})`;
}
