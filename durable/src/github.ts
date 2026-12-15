// The git host: GitHub through the gh CLI (as before). `GitHost` is the seam: tests pass a fake.
import { run } from "./git.ts";

/** A review comment on a line of the PR's new code (a range when `start_line` is set); its body may hold a `suggestion` block. */
export type InlineComment = { path: string; line: number; start_line?: number; body: string };
export type MergeMethod = "merge" | "squash";
export type MergeResult = { merged: boolean; sha?: string; message?: string };

export type OpenPull = {
	repo?: string;
	number: number;
	url: string;
	title: string;
	author?: string;
	branch: string;
	base: string;
	headSha?: string;
	age?: number;
	draft: boolean;
	reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
	createdAt?: string;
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
	/** Open PRs for the Work board and integrator, oldest first, optionally filtered by repo, label and drafts. */
	listOpen?(cwd: string, options?: { repo?: string; label?: string; includeDrafts?: boolean }): Promise<OpenPull[]>;
	/** CI checks for a PR review card and risk-gated auto-merge. */
	checks?(worktree: string, pr: string): Promise<CheckState[]>;
	/** The PR's state, merge commit, mergeability, head and review/comment bodies, or null. */
	feedback(worktree: string, pr: string): Promise<{ state: "MERGED" | "CLOSED" | "OPEN"; comments: string[]; head: string | null; mergeCommit?: string | null; mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" } | null>;
	/** Merge a PR (never force): merge or squash; branch protection and required checks still apply. */
	merge(worktree: string, pr: string, method: MergeMethod): Promise<MergeResult>;
	/** Upload one image for the PR body (assets branch, separate from the PR branch) and return its URL. */
	uploadImage?(worktree: string, pr: string, name: string, contentBase64: string, baseBranch: string): Promise<string | null>;
	/** Remove uploaded screenshot assets when a PR is merged or closed. */
	deleteAssets?(worktree: string, branch: string): Promise<void>;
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
	async merge(worktree: string, pr: string, method: MergeMethod): Promise<MergeResult> {
		const r = await run("gh", ["pr", "merge", pr, method === "squash" ? "--squash" : "--merge"], { cwd: worktree, timeoutMs: 120_000 });
		if (r.code === 0) return { merged: true };
		return { merged: false, message: (r.stderr || r.stdout).trim().slice(0, 500) || "gh pr merge failed" };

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
	async uploadImage(worktree: string, pr: string, name: string, contentBase64: string, baseBranch: string): Promise<string | null> {
		const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(pr);
		if (m === null) return null;
		const owner = m[1]!, repo = m[2]!, number = m[3]!;
		const branch = `factory-assets/${number}`;
		const ref = await run("gh", ["api", `repos/${owner}/${repo}/git/ref/heads/${branch}`], { cwd: worktree, timeoutMs: 120_000 });
		if (ref.code !== 0) {
			const base = await run("gh", ["api", `repos/${owner}/${repo}/git/ref/heads/${baseBranch}`], { cwd: worktree, timeoutMs: 120_000 });
			let sha = "";
			try { sha = (JSON.parse(base.stdout) as { object?: { sha?: string } }).object?.sha ?? ""; } catch { sha = ""; }
			if (base.code !== 0 || sha === "") return null;
			const made = await run("gh", ["api", "-X", "POST", `repos/${owner}/${repo}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${sha}`], { cwd: worktree, timeoutMs: 120_000 });
			if (made.code !== 0) return null;
		}
		const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-") || "screenshot.png";
		const path = `screenshots/${number}/${safe}`;
		const put = await run("gh", ["api", "-X", "PUT", `repos/${owner}/${repo}/contents/${path}`, "-f", `message=Add screenshot ${safe}`, "-f", `content=${contentBase64}`, "-f", `branch=${branch}`], { cwd: worktree, timeoutMs: 120_000 });
		if (put.code !== 0) return null;
		return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${path}`;
	}
	async deleteAssets(worktree: string, branch: string): Promise<void> {
		const m = /factory-assets\/(\d+)/.exec(branch);
		if (m === null) return;
		await run("git", ["-C", worktree, "push", "origin", "--delete", `factory-assets/${m[1]}`], { timeoutMs: 120_000 });
	}

	async state(worktree: string, branch: string) {
		const r = await run("gh", ["pr", "view", branch, "--json", "state", "-q", ".state"], { cwd: worktree, timeoutMs: 120_000 });
		const s = r.stdout.trim();
		return r.code === 0 && (s === "MERGED" || s === "CLOSED" || s === "OPEN") ? s : null;
	}
	async feedback(worktree: string, pr: string) {
		const r = await run("gh", ["pr", "view", pr, "--json", "state,comments,reviews,headRefOid,mergeCommit,mergeable"], { cwd: worktree, timeoutMs: 120_000 });
		if (r.code !== 0) return null;
		let data: { state?: string; headRefOid?: string; mergeCommit?: { oid?: string } | null; mergeable?: string; comments?: { body?: string }[]; reviews?: { body?: string }[] };

		try { data = JSON.parse(r.stdout) as typeof data; } catch { return null; }
		const raw = data.state;
		const state: "OPEN" | "MERGED" | "CLOSED" | null = raw === "OPEN" || raw === "MERGED" || raw === "CLOSED" ? raw : null;
		if (state === null) return null;
		const comments = [...(data.comments ?? []), ...(data.reviews ?? [])].map((c) => c.body ?? "").filter((b) => b.trim() !== "");
		const mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" = data.mergeable === "CONFLICTING" ? "CONFLICTING" : data.mergeable === "MERGEABLE" ? "MERGEABLE" : "UNKNOWN";
		return { state, comments, head: data.headRefOid ?? null, mergeCommit: data.mergeCommit?.oid ?? null, mergeable };

	}
}
