// The factory's settings, read from the environment. bin/ff sources config.env (the one file for
// settings and secrets, as before) before it starts node, so shell syntax in it keeps working.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type BackendRepo, parseBackends } from "./backends.ts";
import { loadLifecycle, phaseDef, type Lifecycle } from "./lifecycle.ts";
import { type EgressConfig, parseEgressConfig } from "./egress.ts";
import { loadMcpConfig, type McpConfig } from "./mcp.ts";

import { type CatalogRepo, loadRepoCatalog } from "./repos.ts";
import { loadTiers, type Tiers } from "./router.ts";
import { loadTriggers, type TriggersConfig } from "./triggers.ts";

export type Statuses = {
	readonly todo: string;
	readonly specReview: string;
	readonly approved: string;
	readonly working: string;
	readonly inReview: string;
	readonly blocked: string;
};

export type Config = {
	readonly here: string;
	/** The config.env the factory reads (and the onboarding page writes). */
	readonly configFile: string;
	readonly dataDir: string;
	readonly stateDir: string;
	readonly runsDir: string;
	readonly treesDir: string;
	readonly repo: string;
	/** The URL the factory's git commands use for origin (empty: the checkout's own). */
	readonly originUrl: string;
	readonly base: string;
	readonly setupCmd: string;
	readonly verifyCmd: string;
	/** Run a browser check of UI changes before the review (RUNTIME_CHECK=1). */
	readonly runtimeCheck: boolean;
	/** More repos a ticket reads and changes next to REPO (BACKEND_REPOS="name=url ..."). */
	readonly backends: readonly BackendRepo[];
	/** Every repo the factory can search (REPOS_FILE), UI and backend with layer and purpose. */
	readonly repos: readonly CatalogRepo[];
	/** The resolved REPOS_FILE path (empty when no catalog is set). */
	readonly reposFile: string;
	/** GRAPH_CONTEXT=1: ask the code-review-graph MCP server for cross-repo context before the spec. */
	readonly graphContext: boolean;
	/** CODE_REVIEW_GRAPH_CMD: the code-review-graph executable (default: on PATH). */
	readonly graphCommand: string;
	/** Lifecycle definition: phases, autonomy conditions, outcomes and event rules. */
	readonly lifecycle: Lifecycle;
	/** Scheduled triggers (TRIGGERS_FILE). */
	readonly triggers: TriggersConfig;
	/** Optional triage phase before spec (TRIAGE=1 or enabled in the lifecycle definition). */
	readonly triage: boolean;
	/** Auto-accept a READY triage report without waiting for a person. */
	readonly triageAutoAccept: boolean;
	/** CONTEXT7=1: agents may call the host-side docs_search tool for current library docs. */
	readonly context7: boolean;
	/** CONTEXT7_API_KEY: stays on the factory host, never in a sandbox. */
	readonly context7Key: string;
	/** Queries allowed per ticket (default 5). */
	readonly context7MaxQueries: number;
	/** Context7 Search endpoint (CONTEXT7_URL, tests point it at a fake server). */
	readonly context7Url: string;

	readonly backendBase: string;
	/** Run in each changed backend repo before its push (empty: none). */
	readonly backendVerifyCmd: string;
	readonly statuses: Statuses;
	readonly specGate: boolean;
	readonly maxReviewRounds: number;
	/** AUTH_MODE=local keeps the single-user dash token; users requires per-user tokens from usersFile. */
	readonly authMode: "local" | "users";
	readonly usersFile: string;
	/** PAIR_TIMEOUT_MIN: pair mode closes after this many idle minutes. */
	readonly pairTimeoutMin: number;
	/** AUTO_MERGE=1: merge low-risk factory PRs once every gate passes (default off). */
	readonly autoMerge: boolean;
	readonly autoMergeMethod: "merge" | "squash";
	/** Follow-up loop on open factory PRs (human comments/reviews). */
	readonly followUp: boolean;
	readonly followUpMaxRounds: number;
	readonly followUpBudgetUsd: number;

	/** A judge score below this keeps the PR a draft (JUDGE_MIN_SCORE, 0: no score gate). */
	readonly judgeMinScore: number;
	readonly maxParallel: number;
	/** RETRO=1: allow the retro loop to propose skills/agents PRs. */
	readonly retro: boolean;
	readonly retroBudgetUsd: number;
	readonly retroMaxRuns: number;
	/** Router tiers and task types (durable/tiers.json or TIERS_FILE). */
	readonly tiers: Tiers;
	/** Per-ticket budget in USD (TICKET_BUDGET_USD; 0 = none); per-ticket override wins. */
	readonly ticketBudgetUsd: number;
	/** Sub-agent task graph mode: off, auto (complex tickets) or always. */
	readonly subagents: "off" | "auto" | "always";
	/** Parallel review lenses (REVIEW_LENSES); empty or one = the single reviewer. */
	readonly reviewLenses: readonly string[];
	/** Cross-ticket file claims policy: wait (default) or warn. */
	readonly claimsMode: "wait" | "warn";
	/** Watch origin/BASE for new commits and revalidate open tickets. */
	readonly baseWatch: boolean;
	readonly baseWatchSeconds: number;
	/** Most tickets revalidated in one base move. */
	readonly baseRevalidateMax: number;

	readonly slots: number;
	readonly cellPortStart: number;
	readonly cellPortSpan: number;
	readonly agentTimeoutMs: number;
	/** Coordinator repairs per phase and run before a failure blocks the ticket (0: no coordinator). */
	readonly maxRepairs: number;
	readonly prLabel: string;
	/** GitHub logins the factory assigns its PRs to (`@me`: the account gh is logged in as). Empty: nobody. */
	readonly prAssignees: readonly string[];
	readonly trackerComments: boolean;
	/** Attach the spec and plan to the ticket as .md files (default on). */
	readonly trackerAttach: boolean;
	readonly branchType: string;
	readonly skillsPath: readonly string[];
	readonly repoSkillDirs: readonly string[];
	readonly sandbox: "docker" | "none";
	/** Network egress policy for ticket containers (SANDBOX_NETWORK, SANDBOX_ALLOWED_DOMAINS). */
	readonly egress: EgressConfig;
	readonly sandboxImage: string;
	readonly sandboxArgs: readonly string[];
	readonly cacheVolume: string;
	/** WARM_SETUP=1: run SETUP_CMD once for the base commit and seed new ticket worktrees from it. */
	readonly warmSetup: boolean;
	/** Where the codebase indexes live (state/index, inside the data folder every sandbox sees). */
	readonly indexDir: string;
	/** KNOWLEDGE_DIR: a folder or repo docs directory mirrored into the knowledge base. */
	readonly knowledgeDir: string;
	/** KNOWLEDGE_AUTO=0: no background folder sync. */
	readonly knowledgeAuto: boolean;
	/** Seconds between knowledge folder syncs. */
	readonly knowledgeSyncSeconds: number;
	/** MCP connectors (MCP=1, MCP_SERVERS_FILE): allowlisted read-only external context. */
	readonly mcp: McpConfig;
	/** INDEX_AUTO=0: never refresh indexes in the background (the commands still work). */
	readonly indexAuto: boolean;
	readonly gcDays: number;
	readonly clickup: {
		readonly token: string;
		readonly teamId: string;
		readonly userId: string;
		readonly listId: string;
		readonly sprintListId: string;
		readonly sprintFolderId: string;
		/** The custom task id prefix (CHP): a bare number such as 7642 means CHP-7642. */
		readonly idPrefix: string;
		/** Where tickets made from Sentry issues go. */
		readonly sentryListId: string;
	};
	readonly githubIssues: {
		/** owner/name: GITHUB_ISSUES_REPO, else GH_REPO, else the origin remote when it is on GitHub. */
		readonly repo: string;
		readonly label: string;
		readonly assignee: string;
		readonly pollSeconds: number;
		readonly writeComments: boolean;
		/** Label added when a run reaches review (empty: no status label). */
		readonly statusLabel: string;
		readonly closeOnMerge: boolean;
	};
	readonly sentry: {
		readonly token: string;
		readonly org: string;
		readonly projects: readonly string[];
		readonly environment: string;
		readonly url: string;
		readonly query: string;
		readonly period: string;
		readonly maxPages: number;
		readonly pollSeconds: number;
	};
	readonly dash: {
		readonly host: string;
		readonly port: number;
		readonly password: string;
		readonly allowedHosts: readonly string[];
	};
	readonly autoPickup: boolean;
	/** PRE_PUSH=0: push without the repo's pre-push hook (it does not run anywhere). */
	readonly prePush: boolean;
	readonly pollSeconds: number;
	/** Model API use: per provider (one API key each), requests and tokens per minute; spend per day. 0 = no limit. */
	readonly limits: {
		readonly rpm: number;
		readonly tpm: number;
		readonly dailyBudgetUsd: number;
	};
};

const num = (value: string | undefined, fallback: number, name: string): number => {
	if (value === undefined || value.trim() === "") return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) throw new Error(`${name}=${value} is not a number`);
	return n;
};
const flag = (value: string | undefined, fallback: boolean): boolean =>
	value === undefined || value.trim() === "" ? fallback : value.trim() === "1" || value.trim().toLowerCase() === "true";
const list = (value: string | undefined, separator: string | RegExp): string[] =>
	(value ?? "").split(separator).map((part) => part.trim()).filter((part) => part !== "");

const githubRepoFromUrl = (url: string): string => {
	const match = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
	return match?.[1] ?? "";
};
const originGithubRepo = (repo: string): string => {
	try {
		return githubRepoFromUrl(execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
	} catch {
		return "";
	}
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env, here = resolve(import.meta.dirname, "..", "..")): Config {
	const dataDir = resolve(env.DATA_DIR || here);
	const repo = resolve(env.REPO || process.cwd());
	const home = homedir();
	const sandbox = (env.SANDBOX || "docker").trim();
	if (sandbox !== "docker" && sandbox !== "none") throw new Error(`SANDBOX must be docker or none, got ${sandbox}`);
	const egress = parseEgressConfig(env, sandbox);
	const reposDir = resolve(env.REPOS_DIR || join(home, "Documents/work"));
	const reposFile = (env.REPOS_FILE ?? "").trim();
	const lifecycle = loadLifecycle(env.LIFECYCLE_FILE, here);
	const triggers = loadTriggers(env);
	const context7Url = (env.CONTEXT7_URL || "https://context7.com/api/v3/search").trim();
	try {
		new URL(context7Url);
	} catch {
		throw new Error(`CONTEXT7_URL=${context7Url} is not a URL`);
	}

	const repos = reposFile === "" ? [] : loadRepoCatalog(resolve(here, reposFile), reposDir);
	const githubRepo = (env.GITHUB_ISSUES_REPO || env.GH_REPO || "").trim() || originGithubRepo(repo);
	if (githubRepo !== "" && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(githubRepo)) throw new Error(`GITHUB_ISSUES_REPO=${githubRepo} must be owner/name`);
	const clickup = {
		token: env.CLICKUP_TOKEN ?? "",
		teamId: env.CLICKUP_TEAM_ID ?? "",
		userId: env.CLICKUP_USER_ID ?? "",
		listId: env.CLICKUP_LIST_ID ?? "",
		sprintListId: env.CLICKUP_SPRINT_LIST_ID ?? "",
		sprintFolderId: env.CLICKUP_SPRINT_FOLDER_ID ?? "",
		idPrefix: (env.CLICKUP_ID_PREFIX ?? "").trim().replace(/-$/, "").toUpperCase(),
		sentryListId: env.SENTRY_CLICKUP_LIST_ID || env.CLICKUP_LIST_ID || "",
	};
	return {
		here,
		configFile: env.FACTORY_CONFIG || join(here, "config.env"),
		dataDir,
		stateDir: join(dataDir, "state"),
		runsDir: join(dataDir, "runs"),
		treesDir: join(dataDir, "worktrees"),
		repo,
		originUrl: (env.ORIGIN_URL ?? "").trim(),
		base: env.BASE || "develop",
		setupCmd: env.SETUP_CMD ?? "",
		verifyCmd: env.VERIFY_CMD ?? "",
		runtimeCheck: flag(env.RUNTIME_CHECK, false),
		backends: parseBackends(env.BACKEND_REPOS).map((b) => {
			const base = repos.find((r) => r.name === b.name)?.base ?? "";
			return base === "" ? b : { ...b, base };
		}),
		repos,
		reposFile: reposFile === "" ? "" : resolve(here, reposFile),
		graphContext: flag(env.GRAPH_CONTEXT, false),
		graphCommand: (env.CODE_REVIEW_GRAPH_CMD || "code-review-graph").trim(),
		lifecycle,
		triggers,
		triage: flag(env.TRIAGE, false) || phaseDef(lifecycle, "triage")?.enabled === true,
		triageAutoAccept: flag(env.TRIAGE_AUTO_ACCEPT, false),
		context7: flag(env.CONTEXT7, false),
		context7Key: env.CONTEXT7_API_KEY ?? "",
		context7MaxQueries: Math.max(0, Math.floor(num(env.CONTEXT7_MAX_QUERIES, 5, "CONTEXT7_MAX_QUERIES"))),
		context7Url,

		backendBase: env.BACKEND_BASE || "develop",
		backendVerifyCmd: env.BACKEND_VERIFY_CMD ?? "",
		statuses: {
			todo: env.S_TODO || "to do",
			specReview: env.S_SPEC_REVIEW || "spec review",
			approved: env.S_APPROVED || "approved",
			working: env.S_WORKING || "in progress",
			inReview: env.S_IN_REVIEW || "in review",
			blocked: env.S_BLOCKED || "blocked",
		},
		specGate: flag(env.SPEC_GATE, true),
		maxReviewRounds: Math.max(1, num(env.MAX_REVIEW_ROUNDS, 2, "MAX_REVIEW_ROUNDS")),
		authMode: env.AUTH_MODE === "users" ? "users" : "local",
		usersFile: env.USERS_FILE || join(dataDir, "state", "users.json"),
		pairTimeoutMin: Math.max(1, num(env.PAIR_TIMEOUT_MIN, 30, "PAIR_TIMEOUT_MIN")),
		autoMerge: flag(env.AUTO_MERGE, false),
		autoMergeMethod: (() => {
			const method = (env.AUTO_MERGE_METHOD ?? "merge").trim().toLowerCase();
			if (method !== "merge" && method !== "squash") throw new Error(`AUTO_MERGE_METHOD must be merge or squash, got ${method}`);
			return method as "merge" | "squash";
		})(),
		followUp: flag(env.FOLLOW_UP, true),
		followUpMaxRounds: Math.max(0, Math.floor(num(env.FOLLOW_UP_MAX_ROUNDS, 2, "FOLLOW_UP_MAX_ROUNDS"))),
		followUpBudgetUsd: num(env.FOLLOW_UP_BUDGET_USD, 1, "FOLLOW_UP_BUDGET_USD"),

		judgeMinScore: num(env.JUDGE_MIN_SCORE, 3, "JUDGE_MIN_SCORE"),
		maxParallel: Math.max(1, num(env.MAX_PARALLEL, 1, "MAX_PARALLEL")),
		retro: flag(env.RETRO, false),
		retroBudgetUsd: num(env.RETRO_BUDGET_USD, 1, "RETRO_BUDGET_USD"),
		retroMaxRuns: Math.max(1, Math.floor(num(env.RETRO_MAX_RUNS, 20, "RETRO_MAX_RUNS"))),
		tiers: loadTiers(env.TIERS_FILE, here, env),
		ticketBudgetUsd: num(env.TICKET_BUDGET_USD, 0, "TICKET_BUDGET_USD"),
		subagents: (() => {
			const mode = (env.SUBAGENTS ?? "off").trim().toLowerCase();
			if (mode !== "off" && mode !== "auto" && mode !== "always") throw new Error(`SUBAGENTS must be off, auto or always, got ${mode}`);
			return mode as "off" | "auto" | "always";
		})(),
		reviewLenses: list(env.REVIEW_LENSES, ",").slice(0, 4),
		claimsMode: (() => {
			const mode = (env.CLAIMS ?? "wait").trim().toLowerCase();
			if (mode !== "wait" && mode !== "warn") throw new Error(`CLAIMS must be wait or warn, got ${mode}`);
			return mode as "wait" | "warn";
		})(),
		baseWatch: flag(env.BASE_WATCH, true),
		baseWatchSeconds: Math.max(1, num(env.BASE_WATCH_INTERVAL, 900, "BASE_WATCH_INTERVAL")),
		baseRevalidateMax: Math.max(1, Math.floor(num(env.BASE_REVALIDATE_MAX, 5, "BASE_REVALIDATE_MAX"))),

		slots: Math.max(1, num(env.SLOTS, 8, "SLOTS")),
		cellPortStart: num(env.CELL_PORT_START, 20000, "CELL_PORT_START"),
		cellPortSpan: Math.max(1, num(env.CELL_PORT_SPAN, 100, "CELL_PORT_SPAN")),
		agentTimeoutMs: num(env.AGENT_TIMEOUT, 3600, "AGENT_TIMEOUT") * 1000,
		maxRepairs: num(env.MAX_REPAIRS, 2, "MAX_REPAIRS"),
		prLabel: env.PR_LABEL ?? "",
		prAssignees: (env.PR_ASSIGNEES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
		trackerComments: flag(env.TRACKER_COMMENTS, false),
		trackerAttach: flag(env.TRACKER_ATTACH, true),
		branchType: env.BRANCH_TYPE ?? "",
		skillsPath: list(
			env.SKILLS_PATH ||
				[join(here, "skills"), join(home, ".agents/skills"), join(home, ".claude/skills"), join(home, ".codex/skills"), join(home, ".pi/agent/skills"), join(home, ".pi/agent/git")].join(":"),
			":",
		),
		repoSkillDirs: list(
			env.REPO_SKILL_DIRS ||
				".claude/skills .agents/skills .codex/skills .cursor/skills .opencode/skills .claude/commands .codex/prompts .cursor/commands .opencode/command",
			/\s+/,
		),
		sandbox,
		egress,
		sandboxImage: env.SANDBOX_IMAGE || "software-factory",
		sandboxArgs: list(env.SANDBOX_ARGS, /\s+/),
		cacheVolume: env.CACHE_VOLUME ?? "factory-cache",
		warmSetup: flag(env.WARM_SETUP, false),
		indexDir: resolve(env.INDEX_DIR || join(dataDir, "state", "index")),
		indexAuto: flag(env.INDEX_AUTO, true),
		knowledgeDir: (env.KNOWLEDGE_DIR ?? "").trim() === "" ? "" : resolve(here, (env.KNOWLEDGE_DIR ?? "").trim()),
		knowledgeAuto: flag(env.KNOWLEDGE_AUTO, true),
		knowledgeSyncSeconds: Math.max(60, num(env.KNOWLEDGE_SYNC_INTERVAL, 300, "KNOWLEDGE_SYNC_INTERVAL")),
		mcp: loadMcpConfig(env),
		gcDays: num(env.GC_DAYS, 14, "GC_DAYS"),
		clickup,
		githubIssues: {
			repo: githubRepo,
			label: (env.GITHUB_ISSUES_LABEL ?? "").trim(),
			assignee: (env.GITHUB_ISSUES_ASSIGNEE ?? "").trim(),
			pollSeconds: Math.max(60, num(env.GITHUB_ISSUES_POLL_INTERVAL, 900, "GITHUB_ISSUES_POLL_INTERVAL")),
			writeComments: flag(env.GITHUB_ISSUES_COMMENTS, false),
			statusLabel: (env.GITHUB_ISSUES_STATUS_LABEL ?? "").trim(),
			closeOnMerge: flag(env.GITHUB_ISSUES_CLOSE_ON_MERGE, false),
		},
		sentry: {
			token: env.SENTRY_AUTH_TOKEN ?? "",
			org: env.SENTRY_ORG ?? "",
			projects: list(env.SENTRY_PROJECTS, ","),
			environment: env.SENTRY_ENVIRONMENT || "production",
			url: (env.SENTRY_URL || "https://sentry.io").replace(/\/+$/, ""),
			query: env.SENTRY_QUERY ?? "is:unresolved",
			period: env.SENTRY_PERIOD || "14d",
			maxPages: Math.max(1, num(env.SENTRY_MAX_PAGES, 5, "SENTRY_MAX_PAGES")),
			pollSeconds: Math.max(60, num(env.SENTRY_POLL_INTERVAL, 900, "SENTRY_POLL_INTERVAL")),
		},
		dash: {
			host: env.DASH_HOST || "127.0.0.1",
			port: num(env.DASH_PORT, 8090, "DASH_PORT"),
			password: env.DASH_PASSWORD ?? "",
			allowedHosts: list(env.DASH_ALLOWED_HOSTS, ","),
		},
		autoPickup: flag(env.AUTO_PICKUP, false),
		prePush: flag(env.PRE_PUSH, true),
		pollSeconds: Math.max(60, num(env.POLL_INTERVAL, 3600, "POLL_INTERVAL")),
		limits: {
			rpm: num(env.RATE_LIMIT_RPM, 50, "RATE_LIMIT_RPM"),
			tpm: num(env.RATE_LIMIT_TPM, 0, "RATE_LIMIT_TPM"),
			dailyBudgetUsd: num(env.DAILY_BUDGET_USD, 0, "DAILY_BUDGET_USD"),
		},
	};
}
