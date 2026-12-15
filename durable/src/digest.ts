// The factory digest: merged/closed work in a period (plus blocked/needs-decision items), rendered for
// each audience. The host writes state/digests/<period>.md and .json; a repeated run is idempotent.
export type Audience = "engineering" | "product" | "sales" | "support";
export type DigestTicket = {
	id: string; cid: string; title: string; url: string; pr: string | null; state: string;
	humanState: "MERGED" | "CLOSED" | "OPEN" | null; at: number; risk: string | null;
	summary: string[]; docs: string[]; judgeScore: number | null; reviewPass: boolean;
	blocked: string | null; needsDecision: boolean; spendUsd: number;
};
export type DigestSections = { shipped: string[]; docs: string[]; needsDecision: string[]; blocked: string[]; spend: string[] };
export type Digest = { from: string; to: string; audience: Audience; generatedAt: number; periodKey: string; hash: string; markdown: string; sections: DigestSections; ticketCount: number };

export const AUDIENCES: readonly Audience[] = ["engineering", "product", "sales", "support"];

/** Keep only bullets that are safe for external audiences (no internal code paths, risk or judge detail). */
function externalLine(line: string): boolean {
	return !/(?:\/src\/|\.(?:ts|java|kt|sql)\b|migration|auth\/|risk|judge|review round|P1|P2|stack trace|refactor)/i.test(line);
}

export function buildDigest(input: { from: string; to: string; audience: Audience; tickets: readonly DigestTicket[]; now?: number }): Digest {
	const { audience, tickets } = input;
	const shipped: string[] = [];
	const docs: string[] = [];
	const needsDecision: string[] = [];
	const blocked: string[] = [];
	const spend: string[] = [];
	let totalSpend = 0;
	for (const t of tickets) {
		const label = `${t.cid} ${t.title}`.trim();
		const links = [t.url ? `[ticket](${t.url})` : null, t.pr ? `[PR](${t.pr})` : null].filter(Boolean).join(" ");
		if (t.humanState === "MERGED" || t.humanState === "CLOSED") {
			const lines = t.summary.length > 0 ? t.summary : [t.title];
			for (const line of lines) {
				const text = line.replace(/^[-*]\s*/, "").trim();
				if (text === "") continue;
				if (audience === "product" || audience === "sales" || audience === "support") {
					if (!externalLine(text)) continue;
				}
				shipped.push(`- **${label}** (${t.humanState === "MERGED" ? "shipped" : "closed"}): ${text}${links ? ` ${links}` : ""}`);
			}
			if (audience === "engineering") {
				const bits = [t.risk ? `risk ${t.risk}` : null, t.judgeScore !== null ? `judge ${t.judgeScore}/5` : null, `review ${t.reviewPass ? "PASS" : "FIX"}`].filter(Boolean).join(", ");
				if (bits !== "") shipped.push(`  - Engineering: ${bits}`);
			}
			for (const d of t.docs) {
				const text = d.replace(/^[-*]\s*/, "").trim();
				if (text !== "" && (audience === "engineering" || externalLine(text))) docs.push(`- **${label}**: ${text}${links ? ` ${links}` : ""}`);
			}
		}
		if (t.needsDecision) needsDecision.push(`- **${label}**: ${t.blocked ?? "needs a decision"}${links ? ` ${links}` : ""}`);
		else if (t.blocked !== null) blocked.push(`- **${label}**: ${t.blocked}${links ? ` ${links}` : ""}`);
		totalSpend += t.spendUsd;
	}
	if (audience === "engineering" || audience === "product" || audience === "support") {
		spend.push(`- Total model spend in period: $${totalSpend.toFixed(2)}`);
	}
	const sections: DigestSections = { shipped, docs, needsDecision, blocked, spend };
	const lines: string[] = [`# Factory digest ${input.from} to ${input.to} (${audience})`, ""];
	const section = (title: string, items: string[]) => {
		if (items.length === 0) return;
		lines.push(`## ${title}`, "", ...items, "");
	};
	section("Shipped", shipped);
	section("Docs and enablement", docs);
	section("Needs a decision", needsDecision);
	section("Blocked", blocked);
	section(audience === "engineering" ? "Spend" : "Highlights", spend);
	const markdown = `${lines.join("\n").trimEnd()}\n`;
	const hash = (awaitHash(input.from + input.to + audience + markdown));
	return { from: input.from, to: input.to, audience, generatedAt: input.now ?? Date.now(), periodKey: `${input.from}_${input.to}_${audience}`, hash, markdown, sections, ticketCount: tickets.length };
}

function awaitHash(text: string): string {
	// Simple deterministic hash without crypto imports in the pure builder.
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
	return (h >>> 0).toString(16).padStart(8, "0");
}
