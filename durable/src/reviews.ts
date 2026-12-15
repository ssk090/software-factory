// Parallel review lenses: N read-only reviewer conversations write review-<round>-<lens>.md; this
// merges them into one review-<round>.md, deduplicating findings by file and root cause, keeping the
// highest severity, listing each lens verdict and setting one final VERDICT (FIX when any P1/P2).
export type LensReview = { lens: string; text: string };

export type MergedFinding = { severity: "P1" | "P2" | "P3"; file: string | null; text: string; lenses: string[] };

const SEVERITY_ORDER = { P1: 0, P2: 1, P3: 2 } as const;
const FINDING = /^\s*(?:[-*+]|\d+\.|#+\s*)?\s*(?:🚨|🔴|🟡|🟢|\bP[123]\b)[\s:.)-]*(.+)$/u;
const LEADING_MARKERS = /^\s*(?:[-*+]|\d+\.|#+\s*)?\s*(?:🚨|🔴|🟡|🟢|\bP[123]\b)[\s:.)-]*/u;

function severityOf(line: string): "P1" | "P2" | "P3" | null {
	if (/🚨|🔴|\bP1\b/u.test(line)) return "P1";
	if (/🟡|\bP2\b/u.test(line)) return "P2";
	if (/🟢|\bP3\b/u.test(line)) return "P3";
	return null;
}

/** Strip a leading list marker and every leading severity marker (emoji and P1/P2/P3). */
function cleanFinding(line: string): string {
	let text = line.trim();
	for (let i = 0; i < 4 && LEADING_MARKERS.test(text); i++) text = text.replace(LEADING_MARKERS, "").trim();
	return text;
}

function verdictOf(text: string): "PASS" | "FIX" | null {
	const last = text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
	return /^VERDICT: (PASS|FIX)$/.exec(last)?.[1] as "PASS" | "FIX" | null;
}

/** Merge lens reports into one Markdown review with a single verdict. */
export function mergeLensReviews(round: number, reviews: readonly LensReview[]): string {
	const findings: MergedFinding[] = [];
	const byKey = new Map<string, MergedFinding>();
	const lensVerdicts: { lens: string; verdict: "PASS" | "FIX" | "unknown" }[] = [];
	let anyBlocking = false;
	for (const review of reviews) {
		const verdict = verdictOf(review.text) ?? "unknown";
		lensVerdicts.push({ lens: review.lens, verdict });
		for (const line of review.text.split("\n")) {
			const severity = severityOf(line);
			if (severity === null || !FINDING.test(line)) continue;
			if (severity === "P1" || severity === "P2") anyBlocking = true;
			const file = /((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]+)(?::\d+)?/.exec(line)?.[1] ?? null;
			// Root cause key: the file plus the normalized finding text (without its severity markers).
			const clean = cleanFinding(line);
			const body = clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
			const key = `${file ?? "general"}|${body}`;
			const existing = byKey.get(key);
			if (existing !== undefined) {
				if (SEVERITY_ORDER[severity] < SEVERITY_ORDER[existing.severity]) existing.severity = severity;
				if (!existing.lenses.includes(review.lens)) existing.lenses.push(review.lens);
				continue;
			}
			const entry: MergedFinding = { severity, file, text: clean, lenses: [review.lens] };
			byKey.set(key, entry);
			findings.push(entry);
		}
	}
	findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.text.localeCompare(b.text));
	const verdict = anyBlocking || lensVerdicts.some((v) => v.verdict === "FIX") ? "FIX" : "PASS";
	const lines: string[] = [`# Review round ${round}: parallel lenses`, "", "## Lens verdicts", ""];
	for (const item of lensVerdicts) lines.push(`- ${item.lens}: ${item.verdict}`);
	lines.push("", "## Merged findings", "");
	if (findings.length === 0) lines.push("No P1, P2 or P3 findings.");
	for (const f of findings) lines.push(`- ${f.severity}${f.file ? ` \`${f.file}\`` : ""}: ${f.text} (${f.lenses.join(", ")})`);
	lines.push("", `VERDICT: ${verdict}`, "");
	return lines.join("\n");
}
