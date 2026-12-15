// The git host: GitHub through the gh CLI (as before). `GitHost` is the seam: tests pass a fake.
import { run } from "./git.ts";

/** A review comment on a line of the PR's new code (a range when `start_line` is set); its body may hold a `suggestion` block. */
export type InlineComment = { path: string; line: number; start_line?: number; body: string };

export type OpenPull = {
	repo: string;
	number: number;
	url: string;
	title: string;
	author: string;
	branch: string;
	base: string;
	headSha: string;
	age: number;
	draft: boolean;
	reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
};
export type PrReview = { verdict: "PASS" | "FIX"; body: string; comments: { path: string; line: number; start_line?: number; body: string }[]; headSha: string };
export type CheckState = { name: string; bucket: "pass" | "fail" | "pending" | "skipping" };

export interface GitHost {
	/** The open PR of a branch, or null. `repo` (owner/name) when it is not the worktree's own repo. */
	prFor(worktree: string, branch: string, repo?: string): Promise<string | null>;
	createDraft(worktree: string, base: string, branch: string, title: string, body: string, repo?: string): Promise<string>;
	edit(worktree: string, pr: string, title: string, body: string): Promise<void>;
	addLabel(worktree: string, pr: string, label: string): Promise<void>;
	addAssignees(worktree: string, pr: string, logins: readonly string[]): Promise<void>;
	comment(worktree: string, pr: string, body: string): Promise<void>;
	/** One PR review (a comment, never an approval) with its inline comments, on `commit`. */
	review(worktree: string, pr: string, commit: string, body: string, comments: readonly InlineComment[]): Promise<void>;
	ready(worktree: string, pr: string): Promise<void>;
	/** merged, closed or open, for gc. */
	state(worktree: string, branch: string): Promise<"MERGED" | "CLOSED" | "OPEN" | null>;
	/** Open PRs in a repo for the Work board's PR review cards. */
	listOpen?(worktree: string, options?: { repo?: string }): Promise<OpenPull[]>;
	/** CI checks for a PR review card's checks summary. */
	checks?(worktree: string, pr: string): Promise<CheckState[]>;
	/** The PR's state and the review and comment bodies (what people said), or null. */
	feedback(worktree: string, pr: string): Promise<{ state: "MERGED" | "CLOSED" | "OPEN"; comments: string[]; head: string | null } | null>;
}

async function gh(cwd: string, args: string[], input?: string): Promise<string> {
	const r = await run("gh", args, { cwd, input, timeoutMs: 120_000 });
	if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim().slice(0, 1000)}`);
	return r.stdout.trim();
}

export class GitHubCli implements GitHost {
	async prFor(worktree: string, branch: string, repo?: string) {
		const r = await run("gh", ["pr", "view", branch, ...(repo ? ["--repo", repo] : []), "--json", "url,state", "-q", 'select(.state == "OPEN") | .url'], { cwd: worktree, timeoutMs: 120_000 });
		return r.code === 0 && r.stdout.trim() !== "" ? r.stdout.trim() : null;
	}
	createDraft(worktree: string, base: string, branch: string, title: string, body: string, repo?: string) {
		// --repo wins over GH_REPO, which names REPO.
		return gh(worktree, ["pr", "create", ...(repo ? ["--repo", repo] : []), "--draft", "--base", base, "--head", branch, "--title", title, "--body-file", "-"], body);
	}
	async edit(worktree: string, pr: string, title: string, body: string) {
		await gh(worktree, ["pr", "edit", pr, "--title", title, "--body-file", "-"], body);
	}
	async addLabel(worktree: string, pr: string, label: string) {
		await run("gh", ["label", "create", label, "--color", "5319E7", "--description", "Pull request opened by the software factory"], { cwd: worktree });
		await gh(worktree, ["pr", "edit", pr, "--add-label", label]);
	}
	async addAssignees(worktree: string, pr: string, logins: readonly string[]) {
		await gh(worktree, ["pr", "edit", pr, "--add-assignee", logins.join(",")]);
	}
	async comment(worktree: string, pr: string, body: string) {
		await gh(worktree, ["pr", "comment", pr, "--body-file", "-"], body);
	}
	async review(worktree: string, pr: string, commit: string, body: string, comments: readonly InlineComment[]) {
		const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(pr);
		if (m === null) throw new Error(`not a GitHub PR URL: ${pr}`);
		const payload = {
			commit_id: commit,
			event: "COMMENT",
			body,
			comments: comments.map((c) => ({
				path: c.path, line: c.line, side: "RIGHT",
				...(c.start_line !== undefined && c.start_line < c.line ? { start_line: c.start_line, start_side: "RIGHT" } : {}),
				body: c.body,
			})),
		};
		await gh(worktree, ["api", "--method", "POST", `repos/${m[1]}/${m[2]}/pulls/${m[3]}/reviews`, "--input", "-"], JSON.stringify(payload));
	}
	async ready(worktree: string, pr: string) {
		await gh(worktree, ["pr", "ready", pr]);
	}
	async listOpen(worktree: string, options: { repo?: string } = {}): Promise<OpenPull[]> {
		const r = await run("gh", ["pr", "list", ...(options.repo ? ["--repo", options.repo] : []), "--state", "open", "--limit", "100", "--json", "number,url,title,author,headRefName,baseRefName,headRefOid,createdAt,isDraft,reviewDecision"], { cwd: worktree, timeoutMs: 120_000 });
		if (r.code !== 0) throw new Error(`gh pr list: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
		const rows = JSON.parse(r.stdout || "[]") as { number: number; url: string; title: string; author?: { login?: string }; headRefName?: string; baseRefName?: string; headRefOid?: string; createdAt?: string; isDraft?: boolean; reviewDecision?: string }[];
		const repo = options.repo ?? /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec((await run("git", ["-C", worktree, "remote", "get-url", "origin"])).stdout.trim())?.[1] ?? "repo";
		return rows.map((row) => ({
			repo, number: row.number, url: row.url, title: row.title, author: row.author?.login ?? "unknown", branch: row.headRefName ?? "", base: row.baseRefName ?? "main",
			headSha: row.headRefOid ?? "", age: row.createdAt ? Date.parse(row.createdAt) : Date.now(), draft: row.isDraft === true,
			reviewDecision: row.reviewDecision === "APPROVED" || row.reviewDecision === "CHANGES_REQUESTED" || row.reviewDecision === "REVIEW_REQUIRED" ? row.reviewDecision : null,
		}));
	}
	async checks(worktree: string, pr: string): Promise<CheckState[]> {
		const r = await run("gh", ["pr", "checks", pr, "--json", "name,bucket,state"], { cwd: worktree, timeoutMs: 120_000 });
		if (r.stdout.trim() === "") return [];
		try {
			const rows = JSON.parse(r.stdout) as { name?: string; bucket?: string; state?: string }[];
			return rows.map((row) => ({
				name: row.name ?? "check",
				bucket: row.bucket === "pass" || row.bucket === "fail" || row.bucket === "pending" || row.bucket === "skipping" ? row.bucket : /SUCCESS|NEUTRAL/i.test(row.state ?? "") ? "pass" : /FAIL|ERROR/i.test(row.state ?? "") ? "fail" : "pending",
			}));
		} catch {
			return [];
		}
	}
	async state(worktree: string, branch: string) {
		const r = await run("gh", ["pr", "view", branch, "--json", "state", "-q", ".state"], { cwd: worktree, timeoutMs: 120_000 });
		const s = r.stdout.trim();
		return r.code === 0 && (s === "MERGED" || s === "CLOSED" || s === "OPEN") ? s : null;
	}
	async feedback(worktree: string, pr: string) {
		const r = await run("gh", ["pr", "view", pr, "--json", "state,comments,reviews,headRefOid"], { cwd: worktree, timeoutMs: 120_000 });
		if (r.code !== 0) return null;
		let data: { state?: string; headRefOid?: string; comments?: { body?: string }[]; reviews?: { body?: string }[] };
		try { data = JSON.parse(r.stdout) as typeof data; } catch { return null; }
		const raw = data.state;
		const state: "OPEN" | "MERGED" | "CLOSED" | null = raw === "OPEN" || raw === "MERGED" || raw === "CLOSED" ? raw : null;
		if (state === null) return null;
		const comments = [...(data.comments ?? []), ...(data.reviews ?? [])].map((c) => c.body ?? "").filter((b) => b.trim() !== "");
		return { state, comments, head: data.headRefOid ?? null };
	}
}
