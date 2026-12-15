// More places work comes from, next to ClickUp and Sentry: local prompt tickets and GitHub issues.
// `SourcesTracker` wraps the main tracker and routes `LOCAL-<n>` and `GH-<n>` ids to local prompt
// files or the GitHub issues API; every other id goes to ClickUp as before.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import type { TicketAttachment } from "./docs.ts";
import { run } from "./git.ts";
import { TicketGone, type GithubIssueSummary, type Sprint, type SprintTask, type TicketInfo, type Tracker } from "./tracker.ts";

export const isLocalId = (id: string): boolean => /^LOCAL-\d+$/.test(id);
export const isGithubId = (id: string): boolean => /^GH-\d+$/i.test(id);
export const localIdOf = (n: number): string => `LOCAL-${n}`;
export const githubIdOf = (n: number): string => `GH-${n}`;
export const githubNumber = (id: string): number => Number(/^GH-(\d+)$/i.exec(id)?.[1] ?? Number.NaN);

/** Accept GH-123, #123 or owner/repo#123 for the configured repo. */
export function parseGithubRef(ref: string, repo: string): number | null {
	const text = ref.trim();
	const short = /^(?:GH-|#)(\d+)$/i.exec(text);
	if (short !== null) return Number(short[1]);
	const full = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(text);
	if (full === null) return null;
	if (repo !== "" && full[1]!.toLowerCase() !== repo.toLowerCase()) throw new Error(`${full[1]} is not the configured GitHub issues repo (${repo})`);
	return Number(full[2]);
}

export type LocalPrompt = {
	id: string;
	title: string;
	text: string;
	requester: string;
	attachments: TicketAttachment[];
	created: number;
	status: string;
	clickupId?: string;
	clickupUrl?: string;
};

export const localPromptFile = (config: Pick<Config, "runsDir">, id: string) => join(config.runsDir, id, "prompt.json");

export async function readLocalPrompt(config: Pick<Config, "runsDir">, id: string): Promise<LocalPrompt> {
	const raw = await readFile(localPromptFile(config, id), "utf8").catch(() => null);
	if (raw === null) throw new TicketGone(id, "not found in the local prompt tickets");
	try {
		return JSON.parse(raw) as LocalPrompt;
	} catch {
		throw new Error(`local ticket ${id}: prompt.json is not valid JSON`);
	}
}

export async function writeLocalPrompt(config: Pick<Config, "runsDir">, prompt: LocalPrompt): Promise<void> {
	const file = localPromptFile(config, prompt.id);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, `${JSON.stringify(prompt, null, "\t")}\n`);
}

const localTicketMd = (prompt: LocalPrompt): string => {
	const lines = [`# ${prompt.id}: ${prompt.title}`, "", `URL: local://${prompt.id}`, `Requester: ${prompt.requester || "you"}`, "", prompt.text.trim(), ""];
	if (prompt.attachments.length > 0) {
		lines.push("## Attachments", "");
		for (const a of prompt.attachments) lines.push(`- ${a.path} (${a.kind}${a.mime ? `, ${a.mime}` : ""}, ${a.size} bytes): ${a.name}`);
		lines.push("", "Read attachments in RUN_DIR with the read tool (images return an image block when the model accepts images).", "");
	}
	if (prompt.clickupUrl) lines.push(`ClickUp mirror: ${prompt.clickupUrl}${prompt.clickupId ? ` (${prompt.clickupId})` : ""}`, "");
	return lines.join("\n");
};

export type GitHubIssueComment = { author: string; body: string; at?: string };
export type GitHubIssue = {
	number: number;
	title: string;
	body: string;
	url: string;
	state: string;
	labels: string[];
	assignee: string | null;
	author?: string;
	updated?: number;
	comments: GitHubIssueComment[];
};

export interface GitHubIssuesApi {
	get(repo: string, number: number): Promise<GitHubIssue>;
	listOpen(repo: string, filters: { label?: string; assignee?: string }): Promise<GitHubIssue[]>;
	comment(repo: string, number: number, body: string): Promise<void>;
	addLabel(repo: string, number: number, label: string): Promise<void>;
	close(repo: string, number: number): Promise<void>;
}

export type GhResult = { code: number; stdout: string; stderr: string };
export type GhRunner = (args: string[], input?: string) => Promise<GhResult>;

const defaultGh: GhRunner = (args, input) => run("gh", args, { cwd: process.cwd(), input, timeoutMs: 120_000 });

/** GitHub issues through the gh CLI (or an injected runner in tests): paginated comments, open list, comments, labels and close. */
export class GitHubIssuesCli implements GitHubIssuesApi {
	private readonly runGh: GhRunner;
	constructor(runGh: GhRunner = defaultGh) {
		this.runGh = runGh;
	}
	private async gh(args: string[], input?: string): Promise<string> {
		const result = await this.runGh(args, input);
		if (result.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${(result.stderr || result.stdout).trim().slice(0, 1000)}`);
		return result.stdout.trim();
	}
	async get(repo: string, number: number): Promise<GitHubIssue> {
		const raw = await this.runGh(["api", `repos/${repo}/issues/${number}`]);
		if (raw.code !== 0) {
			if (/HTTP 404|Not Found/i.test(`${raw.stderr}${raw.stdout}`)) throw new TicketGone(githubIdOf(number), "not found");
			throw new Error(`gh api repos/${repo}/issues/${number}: ${(raw.stderr || raw.stdout).trim().slice(0, 1000)}`);
		}
		const issue = JSON.parse(raw.stdout) as { number?: number; title?: string; body?: string | null; html_url?: string; state?: string; labels?: { name?: string }[]; assignees?: { login?: string }[]; user?: { login?: string }; updated_at?: string };
		let comments: GitHubIssueComment[] = [];
		const pages = await this.runGh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/comments?per_page=100`]);
		if (pages.code === 0 && pages.stdout.trim() !== "") {
			try {
				const parsed = JSON.parse(pages.stdout) as unknown;
				const flat = Array.isArray(parsed) && Array.isArray(parsed[0]) ? (parsed as unknown[][]).flat() : (Array.isArray(parsed) ? parsed : []);
				comments = flat.filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null).map((c) => ({
					author: String((c.user as { login?: string } | undefined)?.login ?? "?"),
					body: String(c.body ?? ""),
					...(typeof c.created_at === "string" ? { at: c.created_at } : {}),
				}));
			} catch {
				comments = [];
			}
		}
		const updated = issue.updated_at === undefined ? undefined : Date.parse(issue.updated_at);
		return {
			number: issue.number ?? number,
			title: issue.title ?? "",
			body: issue.body ?? "",
			url: issue.html_url ?? `https://github.com/${repo}/issues/${number}`,
			state: (issue.state ?? "open").toUpperCase(),
			labels: (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
			assignee: issue.assignees?.[0]?.login ?? null,
			...(issue.user?.login ? { author: issue.user.login } : {}),
			...(Number.isFinite(updated) ? { updated } : {}),
			comments,
		};
	}

	async listOpen(repo: string, filters: { label?: string; assignee?: string }): Promise<GitHubIssue[]> {
		const args = ["issue", "list", "--repo", repo, "--state", "open", "--limit", "200", "--json", "number,title,body,url,state,labels,assignees,updatedAt"];
		if (filters.label) args.push("--label", filters.label);
		if (filters.assignee) args.push("--assignee", filters.assignee);
		const out = await this.gh(args);
		const rows = JSON.parse(out === "" ? "[]" : out) as { number: number; title: string; body?: string; url: string; state?: string; labels?: { name?: string }[]; assignees?: { login?: string }[]; updatedAt?: string }[];
		return rows.map((row) => {
			const updated = row.updatedAt === undefined ? undefined : Date.parse(row.updatedAt);
			return {
				number: row.number, title: row.title, body: row.body ?? "", url: row.url, state: (row.state ?? "open").toUpperCase(),
				labels: (row.labels ?? []).map((l) => l.name ?? "").filter(Boolean), assignee: row.assignees?.[0]?.login ?? null,
				...(Number.isFinite(updated) ? { updated } : {}), comments: [],
			};
		});
	}

	async comment(repo: string, number: number, body: string) {
		await this.gh(["issue", "comment", String(number), "--repo", repo, "--body-file", "-"], body);
	}
	async addLabel(repo: string, number: number, label: string) {
		await this.gh(["issue", "edit", String(number), "--repo", repo, "--add-label", label]);
	}
	async close(repo: string, number: number) {
		await this.gh(["issue", "close", String(number), "--repo", repo]);
	}
}

/** Routes LOCAL-<n> prompt tickets and GH-<n> GitHub issues, delegating everything else to the base tracker. */
export class SourcesTracker implements Tracker {
	readonly config: Config;
	readonly base: Tracker;
	readonly github: GitHubIssuesApi | null;

	constructor(config: Config, base: Tracker, github: GitHubIssuesApi | null = null) {
		this.config = config;
		this.base = base;
		this.github = github;
	}

	private githubNumber(id: string): number {
		const number = githubNumber(id);
		if (!Number.isInteger(number) || number < 1) throw new Error(`not a GitHub issue id: ${id}`);
		const repo = this.config.githubIssues.repo;
		if (repo === "" || this.github === null) throw new Error("GitHub issues are not configured: set GITHUB_ISSUES_REPO (or GH_REPO / a GitHub origin)");
		return number;
	}

	async resolve(ref: string): Promise<string> {
		const text = ref.trim();
		if (isLocalId(text)) return text;
		if (isGithubId(text)) return githubIdOf(this.githubNumber(text));
		const number = parseGithubRef(text, this.config.githubIssues.repo);
		if (number !== null) {
			if (this.config.githubIssues.repo === "" || this.github === null) throw new Error("GitHub issues are not configured: set GITHUB_ISSUES_REPO (or GH_REPO / a GitHub origin)");
			return githubIdOf(number);
		}
		return this.base.resolve(ref);
	}

	async info(id: string): Promise<TicketInfo> {
		if (isLocalId(id)) {
			const prompt = await readLocalPrompt(this.config, id);
			return { id, cid: id, title: prompt.title, url: `local://${id}`, status: prompt.status || "to do", description: prompt.text };
		}
		if (isGithubId(id)) {
			const number = this.githubNumber(id);
			const repo = this.config.githubIssues.repo;
			const issue = await this.github!.get(repo, number);
			return { id: githubIdOf(number), cid: githubIdOf(number), title: issue.title, url: issue.url, status: issue.state, description: issue.body };
		}
		return this.base.info(id);
	}

	async fetch(id: string): Promise<{ ticket: string; comments: string }> {
		if (isLocalId(id)) {
			const prompt = await readLocalPrompt(this.config, id);
			const comments = await readFile(join(this.config.runsDir, id, "comments.md"), "utf8").catch(() => "");
			return { ticket: localTicketMd(prompt), comments };
		}
		if (isGithubId(id)) {
			const number = this.githubNumber(id);
			const repo = this.config.githubIssues.repo;
			const issue = await this.github!.get(repo, number);
			const ticket = [
				`# ${githubIdOf(number)}: ${issue.title}`, "",
				`URL: ${issue.url}`, `Repo: ${repo}`, `State: ${issue.state}`,
				`Labels: ${issue.labels.length === 0 ? "none" : issue.labels.join(", ")}`,
				`Assignee: ${issue.assignee ?? "none"}`, "",
				issue.body, "",
			].join("\n");
			const comments = issue.comments.map((c) => `[${c.author}] ${c.body}\n`).join("\n");
			return { ticket, comments };
		}
		return this.base.fetch(id);
	}

	async setStatus(id: string, status: string): Promise<void> {
		if (isLocalId(id)) {
			const prompt = await readLocalPrompt(this.config, id);
			await writeLocalPrompt(this.config, { ...prompt, status });
			return;
		}
		if (isGithubId(id)) {
			const number = this.githubNumber(id);
			const repo = this.config.githubIssues.repo;
			const label = this.config.githubIssues.statusLabel;
			if (label !== "" && status.toLowerCase() === this.config.statuses.inReview.toLowerCase()) {
				await this.github!.addLabel(repo, number, label);
			}
			return;
		}
		return this.base.setStatus(id, status);
	}

	async comment(id: string, text: string): Promise<void> {
		if (isLocalId(id)) {
			const file = join(this.config.runsDir, id, "comments.md");
			await mkdir(dirname(file), { recursive: true });
			const before = await readFile(file, "utf8").catch(() => "");
			await writeFile(file, `${before}[factory] ${text}\n`);
			return;
		}
		if (isGithubId(id)) {
			if (!this.config.githubIssues.writeComments) return;
			await this.github!.comment(this.config.githubIssues.repo, this.githubNumber(id), text);
			return;
		}
		return this.base.comment(id, text);
	}

	async attach(id: string, name: string, content: string): Promise<void> {
		if (isLocalId(id)) {
			const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_") || "attachment";
			const file = join(this.config.runsDir, id, "attachments", safe);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, content);
			return;
		}
		if (isGithubId(id)) return;
		return this.base.attach(id, name, content);
	}

	async pickup(): Promise<{ id: string; status: string }[]> {
		const out = this.config.clickup.token !== "" ? await this.base.pickup() : [];
		const { repo, label, assignee } = this.config.githubIssues;
		if (this.github !== null && repo !== "" && (label !== "" || assignee !== "")) {
			const issues = await this.github.listOpen(repo, { ...(label ? { label } : {}), ...(assignee ? { assignee } : {}) }).catch(() => []);
			for (const issue of issues) out.push({ id: githubIdOf(issue.number), status: issue.state.toLowerCase() });
		}
		return out;
	}

	async sprint(): Promise<{ sprint: Sprint; tasks: SprintTask[] }> {
		return this.base.sprint();
	}

	async create(listId: string, name: string, markdown: string, tags: string[]) {
		return this.base.create(listId, name, markdown, tags);
	}

	async githubIssues(mine: boolean): Promise<GithubIssueSummary[]> {
		const { repo, label, assignee } = this.config.githubIssues;
		if (this.github === null || repo === "") return [];
		const who = mine ? assignee || "@me" : assignee;
		const issues = await this.github.listOpen(repo, { ...(label ? { label } : {}), ...(who ? { assignee: who } : {}) });
		return issues.map((issue) => ({
			id: githubIdOf(issue.number), number: issue.number, repo, title: issue.title, url: issue.url, state: issue.state,
			labels: issue.labels, assignee: issue.assignee, ...(issue.updated !== undefined ? { updated: issue.updated } : {}),
		}));
	}

	async closeIssue(id: string): Promise<void> {
		if (!isGithubId(id)) return;
		await this.github?.close(this.config.githubIssues.repo, this.githubNumber(id));
	}
}
