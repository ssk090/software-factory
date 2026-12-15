// The git host: GitHub through the gh CLI (as before). `GitHost` is the seam: tests pass a fake.
import { run } from "./git.ts";

/** A review comment on a line of the PR's new code (a range when `start_line` is set); its body may hold a `suggestion` block. */
export type InlineComment = { path: string; line: number; start_line?: number; body: string };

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
	/** The PR's state, merge commit, head and the review and comment bodies (what people said), or null. */
	feedback(worktree: string, pr: string): Promise<{ state: "MERGED" | "CLOSED" | "OPEN"; comments: string[]; head: string | null; mergeCommit?: string | null } | null>;
	/** Open PRs for the integrator, oldest first, filtered by label and (optionally) drafts. */
	listOpen?(cwd: string, options?: { label?: string; includeDrafts?: boolean }): Promise<OpenPull[]>;
}

export type OpenPull = { number: number; url: string; branch: string; base: string; title: string; draft: boolean; createdAt: string };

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
	async state(worktree: string, branch: string) {
		const r = await run("gh", ["pr", "view", branch, "--json", "state", "-q", ".state"], { cwd: worktree, timeoutMs: 120_000 });
		const s = r.stdout.trim();
		return r.code === 0 && (s === "MERGED" || s === "CLOSED" || s === "OPEN") ? s : null;
	}
	async listOpen(cwd: string, options: { label?: string; includeDrafts?: boolean } = {}): Promise<OpenPull[]> {
		const args = ["pr", "list", "--state", "open", "--limit", "100", "--json", "number,url,headRefName,baseRefName,isDraft,createdAt,title"];
		if (options.label) args.push("--label", options.label);
		const out = await gh(cwd, args);
		let rows: { number: number; url: string; headRefName: string; baseRefName: string; isDraft?: boolean; createdAt?: string; title?: string }[];
		try {
			rows = JSON.parse(out === "" ? "[]" : out) as typeof rows;
		} catch {
			throw new Error("gh pr list returned invalid JSON");
		}
		return rows
			.filter((row) => options.includeDrafts === true || row.isDraft !== true)
			.map((row) => ({ number: row.number, url: row.url, branch: row.headRefName, base: row.baseRefName, title: row.title ?? `PR #${row.number}`, draft: row.isDraft === true, createdAt: row.createdAt ?? "" }))
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number);
	}
	async feedback(worktree: string, pr: string) {
		const r = await run("gh", ["pr", "view", pr, "--json", "state,comments,reviews,headRefOid,mergeCommit"], { cwd: worktree, timeoutMs: 120_000 });
		if (r.code !== 0) return null;
		let data: { state?: string; headRefOid?: string; mergeCommit?: { oid?: string } | null; comments?: { body?: string }[]; reviews?: { body?: string }[] };
		try { data = JSON.parse(r.stdout) as typeof data; } catch { return null; }
		const raw = data.state;
		const state: "OPEN" | "MERGED" | "CLOSED" | null = raw === "OPEN" || raw === "MERGED" || raw === "CLOSED" ? raw : null;
		if (state === null) return null;
		const comments = [...(data.comments ?? []), ...(data.reviews ?? [])].map((c) => c.body ?? "").filter((b) => b.trim() !== "");
		return { state, comments, head: data.headRefOid ?? null, mergeCommit: data.mergeCommit?.oid ?? null };
	}
}
