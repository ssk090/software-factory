// The stage handoff schemas: valid and invalid reports for every role, defaults and summaries.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handoffFile, handoffSummary, type HandoffRole, validateHandoff, validateHandoffValue } from "../src/handoffs.ts";

const valid: Record<HandoffRole, unknown> = {
	triage: { actionable: true, kind: "bug", reason: "reproduced" },
	spec: { status: "READY", repos: ["repo"], acIds: ["AC-1", "AC-2"] },
	plan: { files: ["a.ts"], tests: ["a.test.ts"], repos: ["repo"], testCmd: "npm test" },
	test: { status: "READY", summary: "red tests", tests: ["a.test.ts"] },
	code: { status: "DONE", summary: "implemented", filesChanged: ["a.ts"], testsAdded: ["a.test.ts"], testsPass: true },
	docs: { status: "UPDATED", summary: "README updated", filesChanged: ["README.md"] },
	review: { verdict: "FIX", findings: [{ severity: "P1", text: "a bug" }], comments: [{ path: "a.ts", line: 2, body: "fix it" }] },
	fix: { status: "FIXED", summary: "fixed the bug", filesChanged: ["a.ts"] },
	judge: {
		score: 4, summary: "good", criteria: [{ id: "AC-1", text: "works", status: "met", evidence: "a.test.ts" }],
		spec_gaps: [], hallucinations: [], out_of_scope: [], prompt_suggestions: [],
	},
	integrate: { merged: true, testsPass: true, summary: "merged PR #1" },
};

describe("handoffs", () => {
	for (const role of Object.keys(valid) as HandoffRole[]) {
		it(`accepts a valid ${role} report`, () => {
			const result = validateHandoffValue(role, valid[role]);
			assert.equal(result.ok, true, result.ok ? "" : result.faults.join("; "));
		});
		it(`rejects a broken ${role} report with field names`, () => {
			const result = validateHandoffValue(role, { wrong: true });
			assert.equal(result.ok, false);
			assert.ok(!result.ok && result.faults.some((f) => /is required|must be/.test(f)), result.ok ? "" : result.faults.join("; "));
		});
	}

	it("applies defaults for truly optional fields", () => {
		const result = validateHandoffValue("plan", { files: [], tests: [], repos: [] });
		assert.equal(result.ok, true, result.ok ? "" : result.faults.join("; "));
		assert.ok(result.ok && result.value.testCmd === "");
	});

	it("rejects bad enum values and wrong types", () => {
		const spec = validateHandoff("spec", JSON.stringify({ status: "MAYBE", repos: [], acIds: [] }), "spec-report.json");
		assert.equal(spec.ok, false);
		assert.match(spec.ok ? "" : spec.faults.join("; "), /spec-report\.json?\.?status? must be one of READY, NEEDS_INPUT|status must be one of READY, NEEDS_INPUT/);
		const plan = validateHandoff("plan", JSON.stringify({ files: "a.ts", tests: [], repos: [] }), "plan-report.json");
		assert.equal(plan.ok, false);
		assert.match(plan.ok ? "" : plan.faults.join("; "), /files must be an array/);
		const review = validateHandoff("review", JSON.stringify({ verdict: "PASS", findings: [{ severity: "P0", text: "x" }] }), "review-report.json");
		assert.equal(review.ok, false);
		assert.match(review.ok ? "" : review.faults.join("; "), /severity must be one of P1, P2, P3/);
	});

	it("accepts a fenced JSON block and reports invalid JSON by file name", () => {
		const fenced = validateHandoff("triage", "```json\n{\"actionable\":true,\"kind\":\"chore\",\"reason\":\"audit\"}\n```\n", "triage-report.json");
		assert.equal(fenced.ok, true);
		const bad = validateHandoff("triage", "not json", "triage-report.json");
		assert.equal(bad.ok, false);
		assert.match(bad.ok ? "" : bad.faults.join("; "), /triage-report\.json is not valid JSON/);
	});

	it("names the sidecar file and summarizes the facts", () => {
		assert.equal(handoffFile("judge"), "judge.json");
		assert.equal(handoffFile("code"), "code-report.json");
		assert.equal(handoffSummary("spec", { status: "READY", repos: ["r"], acIds: ["AC-1", "AC-2"] }), "READY, 2 AC(s), 1 repo(s)");
		assert.match(handoffSummary("code", valid.code as Record<string, unknown>), /^DONE, 1 file\(s\), tests pass/);
		assert.match(handoffSummary("review", valid.review as Record<string, unknown>), /^FIX, 1 finding\(s\), 1 inline comment/);
	});
});
