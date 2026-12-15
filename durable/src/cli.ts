// ff: the software factory's command line. `ff serve` is the factory: one process that owns the
// session, runs every ticket and serves the dashboard. Other commands talk to it over its API (one
// process owns a Pi Durable session). `ff run` hosts a one-shot run itself when nothing is serving.
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { TaskId } from "@earendil-works/pi-durable";
import { type Config, loadConfig } from "./config.ts";
import type { DecisionRecord } from "./decisions.ts";
import type { Ticket } from "./docs.ts";
import { git, gitIdentity, run, useOriginUrl } from "./git.ts";
import { GitHubCli } from "./github.ts";
import { context7Doctor } from "./context7.ts";
import { egressDoctor } from "./egress.ts";
import { Factory, type HostDeps, type Scoreboard } from "./host.ts";
import { integrate } from "./integrate.ts";
import { knowledgeCommand, knowledgeDoctor, listDocuments } from "./knowledge.ts";
import { mcpDoctor } from "./mcp.ts";

import { requestJson } from "./http.ts";
import { writeIndexCatalog } from "./index/catalog.ts";
import { indexCommand } from "./index/cli.ts";
import { loadIndexOptions } from "./index/options.ts";
import { scheduleIndexUpdate } from "./index/sync.ts";
import { chain, family, loadLanes, modelName, pickModel } from "./lanes.ts";
import { duration } from "./pipeline.ts";
import { learnedVerify, lessons } from "./lessons.ts";
import { SentryClient } from "./sentry.ts";
import { type ThrottleStatus, usd } from "./throttle.ts";
import { startServer } from "./server.ts";
import { addUser, loadUsers, removeUser, ROLES } from "./users.ts";
import { warmStatus } from "./warm.ts";
import { ClickUp } from "./tracker.ts";

const USAGE = `usage: ff <command>
  serve                      run the factory and its dashboard (DASH_HOST:DASH_PORT, default 127.0.0.1:8090)
  spec <ticket>              plan the spec, then wait for your approval (dashboard, ff approve, or S_APPROVED)
  run <ticket> [--fresh] [--gate] [--build] [--yes]
                             the whole pipeline without the spec gate (--gate: with it; --build: from an approved spec; --yes: accept triage)
  approve <ticket> [note]    approve a spec; the note goes to the coder
  budget <ticket> <usd>      set a ticket's model spend cap (0 = none); raising it resumes a paused ticket
  claims <ticket> [wait|warn]
                             set this ticket's file-claim overlap policy (default from CLAIMS)
  accept <ticket>            accept a READY triage report so the spec starts
  triggers [run <name>]      list scheduled triggers, or run one now

  steer <ticket> <message>   a message into the ticket's running agent step
  stop <ticket>              stop a ticket's pipeline (worktree and branch stay)
  pause <ticket>             pause a running ticket: it holds before its next phase and model request
  resume <ticket>            continue a paused ticket where it held
  status                     every ticket and what it is doing
  scoreboard                 quality numbers: judge scores, criteria, review rounds, repairs, cost, time
  show <ticket>              one ticket: steps, files, PR
  logs <ticket>              everything that happened to a ticket, oldest first
  lessons                    what the coordinator learned from failures (state/lessons.md)
  usage                      today's model spend and the rate limits
  ledger [--ticket T] [--actor A] [--kind K] [--model M] [--from MS] [--to MS] [--q TEXT] [--jsonl]
                             search the global decision ledger (or export JSONL)
  retro                      run a retro pass over recent runs (RETRO=1); opens one draft PR for skills/agents edits
  sentry [sync]              production issues, by Fix first (sync: ask Sentry now)
  fix <sentry issue id>      make a ticket from a Sentry issue and plan its spec
  sprint                     your tasks in the current ClickUp sprint
  issues [--all]             open GitHub issues assigned to you (--all: every matching open issue)
  index <command>            the codebase index: build, update, status, repos, search, map, bench, clean (--all / --repo NAME for the catalog)
  integrate [--into B] [--label L] [--pr N ...] [--include-drafts] [--fresh]
                             merge open factory PRs one by one into an integration branch (default integration/factory)
  docs <command>             knowledge base: list, search <query>, add <file>, update <id> <file>, remove <id>, sync [dir]

  gc [days]                  remove worktrees of merged or closed PRs, or idle ones
  answer <ticket> <qid> <key|text:...>   answer one structured question
  pair <ticket> [start|show|handback [note]|end]  pair mode workspace and hand back
  digest [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--audience engineering|product|sales|support]
  users list | add <name> <viewer|requester|approver|operator|admin> | remove <name>
  auto-merge [on|off|status] turn risk-gated auto-merge off (or on) at once, without a restart
  doctor                     check everything a run needs
  health                     exit 0 when the factory serves (container healthcheck)
  login [KEY]                save a key in config.env (hidden input) and show the model logins
  whoami                     your ClickUp user and team ids`;

const ticketArg = (args: string[]) => {
	const ref = args.find((a) => !a.startsWith("--"));
	if (!ref) fail(USAGE);
	return ref;
};

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function deps(config: Config, extra: Partial<HostDeps> = {}): Promise<HostDeps> {
	const lanesFile = process.env.LANES_FILE || join(config.here, "durable", "lanes.json");
	return loadLanes(lanesFile).then((lanes) => ({
		config,
		models: builtinModels(),
		lanes,
		lanesFile,
		tracker: new ClickUp(config),
		gitHost: new GitHubCli(),
		sentry: config.sentry.token && config.sentry.org ? new SentryClient(config.sentry) : null,
		...extra,
	}));
}

/** The serving factory, if one is up: its URL and token (written by ff serve). */
async function server(config: Config): Promise<{ url: string; token: string } | null> {
	try {
		const pid = Number((await readFile(join(config.stateDir, "factory.pid"), "utf8")).trim());
		process.kill(pid, 0);
		const url = (await readFile(join(config.stateDir, "dash.url"), "utf8")).trim();
		const token = (await readFile(join(config.stateDir, "dash.token"), "utf8")).trim();
		return { url, token };
	} catch {
		return null;
	}
}

async function call<T>(config: Config, path: string, body?: unknown): Promise<T> {
	const up = await server(config);
	if (up === null) fail("no factory is serving: start it with ff serve");
	const headers: Record<string, string> = { "X-Factory-Token": up.token };
	if (process.env.FACTORY_USER_TOKEN) headers["X-User-Token"] = process.env.FACTORY_USER_TOKEN;
	if (config.dash.password) headers.Authorization = `Basic ${Buffer.from(`ff:${config.dash.password}`).toString("base64")}`;
	try {
		return (await requestJson<T>(body === undefined ? "GET" : "POST", `${up.url}${path}`, { headers, body, tries: 1, timeoutMs: 120_000 })).data;
	} catch (error) {
		fail(error instanceof Error ? error.message.replace(/^HTTP \d+ from \S+: /, "") : String(error));
	}
}

const line = (t: Ticket) => {
	const step = t.steps.findLast((s) => s.status === "running");
	const state = t.paused ? "paused" : t.state;
	return `${t.cid.padEnd(12)} ${state.padEnd(17)} ${t.phase.padEnd(12)} ${(step?.name ?? "").padEnd(16)} ${t.pr ?? ""}${t.blocked ? `  ${t.blocked}` : ""}`;
};

async function serve(config: Config) {
	const factory = await Factory.open(await deps(config));
	// The repo index warms up in the background (every ticket's own index seeds from it).
	// With REPOS_FILE, every catalog repo is indexed so ff index search --all covers the UI and backends.
	const indexOptions = loadIndexOptions(process.env, config.indexDir);
	if (config.repos.length > 0) {
		void writeIndexCatalog(indexOptions, config.repos, (line) => console.log(line)).catch((error) => console.log(`index catalog: ${error instanceof Error ? error.message : error}`));
		if (config.indexAuto) for (const repo of config.repos) scheduleIndexUpdate(indexOptions, repo.path, (line) => console.log(line));
	} else if (config.indexAuto) scheduleIndexUpdate(indexOptions, config.repo, (line) => console.log(line));
	const { server: http, url } = await startServer(factory, {
		dashboardFile: join(config.here, "durable", "dashboard", "index.html"),
		tokenFile: join(config.stateDir, "dash.token"),
	});
	await writeFile(join(config.stateDir, "dash.url"), url);
	console.log(`factory up: dashboard ${url}  (data ${config.dataDir}, sandbox ${config.sandbox}, up to ${config.maxParallel} tickets at once)`);
	let stopping = false;
	const stop = async (signal: string) => {
		if (stopping) process.exit(130);
		stopping = true;
		console.log(`${signal}: stopping; every ticket continues from its checkpoint on the next ff serve`);
		http.close();
		http.closeAllConnections();
		await factory.close();
		process.exit(0);
	};
	for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => void stop(s));
}

/** ff run / ff spec: through the serving factory, or hosted here until the ticket stops or waits. */
async function runTicket(config: Config, args: string[], gate: boolean) {
	const ref = ticketArg(args);
	const options = { gate: gate || args.includes("--gate"), build: args.includes("--build"), fresh: args.includes("--fresh"), yes: args.includes("--yes") };
	if ((await server(config)) !== null) {
		const r = await call<{ ticketId: string; started: boolean }>(config, `/api/tickets/${encodeURIComponent(ref)}/start`, options);
		console.log(r.started ? `started ${ref}: follow it on the dashboard or with ff show ${ref}` : `${ref} is already running`);
		return;
	}
	const factory = await Factory.open(await deps(config));
	let done = false;
	const stop = async () => {
		if (done) process.exit(130);
		done = true;
		console.log(`stopped. ff run ${ref} (or ff serve) continues where it stopped`);
		await factory.close();
		process.exit(130);
	};
	process.on("SIGINT", () => void stop());
	process.on("SIGTERM", () => void stop());
	try {
		const { ticketId } = await factory.start(ref, options);
		let last = "";
		for (;;) {
			const t = (await factory.ticket(ticketId))!;
			const now = line(t);
			if (now !== last) console.log(`${new Date().toISOString().slice(11, 19)} ${now}`);
			last = now;
			if (t.state === "waiting_approval") {
				console.log(`spec ready: ${t.run}/spec.md. Approve with: ff serve, then the dashboard or ff approve ${t.cid}`);
				break;
			}
			if (t.taskId !== null && (await factory.harness.getTask(t.taskId as TaskId, BACKGROUND_CONTEXT))?.state.status === "terminal") break;
			await new Promise((r) => setTimeout(r, 1000));
		}
	} finally {
		done = true;
		await factory.close();
	}
}

/** Read-only commands: through the serving factory, or by opening the session without running anything. */
async function readOnly<T>(config: Config, viaServer: () => Promise<T>, local: (factory: Factory) => Promise<T>): Promise<T> {
	if ((await server(config)) !== null) return viaServer();
	const factory = await Factory.open(await deps(config, { readOnly: true }));
	try {
		return await local(factory);
	} finally {
		await factory.close();
	}
}

/** One line of config.env, quoted for the shell that sources it. */
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function login(config: Config, key?: string) {
	const file = process.env.FACTORY_CONFIG || join(config.here, "config.env");
	if (key !== undefined) {
		if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) fail("key names look like ANTHROPIC_API_KEY");
		const value = await hiddenInput(`Value for ${key} (hidden): `);
		const old = await readFile(file, "utf8").catch(() => "");
		const kept = old.split("\n").filter((l) => !l.startsWith(`${key}=`) && l !== "");
		await writeFile(`${file}.tmp`, `${[...kept, `${key}=${shellQuote(value)}`].join("\n")}\n`, { mode: 0o600 });
		await rename(`${file}.tmp`, file);
		process.env[key] = value;
		console.log(`saved ${key} in ${file}`);
	}
	const lanes = await loadLanes(process.env.LANES_FILE || join(config.here, "durable", "lanes.json"));
	const models = builtinModels();
	const seen = new Set<string>();
	for (const entries of Object.values(lanes.lanes)) {
		for (const entry of entries) {
			const provider = entry.split("/")[0]!;
			if (seen.has(provider)) continue;
			seen.add(provider);
			console.log(`  ${provider.padEnd(12)} ${(await models.getAuth(provider)) ? "ready" : "no login"}`);
		}
	}
	console.log("  keys: the provider's API key, e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY (ff login <KEY>); also CLICKUP_TOKEN, SENTRY_AUTH_TOKEN, GH_TOKEN");
}

function hiddenInput(prompt: string): Promise<string> {
	return new Promise((resolve) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
		const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
		out._writeToOutput = (s: string) => {
			if (s.includes(prompt)) out.output.write(prompt);
		};
		rl.question(prompt, (answer) => {
			rl.close();
			process.stdout.write("\n");
			resolve(answer);
		});
	});
}

async function doctor(config: Config) {
	let bad = false;
	const ok = (s: string) => console.log(`  ok    ${s}`);
	const no = (s: string) => {
		console.log(`  FAIL  ${s}`);
		bad = true;
	};
	const warn = (s: string) => console.log(`  warn  ${s}`);
	for (const bin of ["git", "gh"]) ((await run(bin, ["--version"])).code === 0 ? ok(bin) : no(`${bin} not installed`));
	const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
	major > 22 || (major === 22 && minor >= 19) ? ok(`node ${process.versions.node}`) : no(`node ${process.versions.node}: Pi Durable needs 22.19 or newer`);
	if ((await git(config.repo, "rev-parse", "--git-dir")).code === 0) {
		ok(`REPO ${config.repo}`);
		(await git(config.repo, "ls-remote", "-q", "--exit-code", "origin", `refs/heads/${config.base}`)).code === 0
			? ok(`origin has branch ${config.base}`)
			: no(`origin has no branch ${config.base} (BASE), or origin is unreachable`);
	} else no(`REPO ${config.repo} is not a git repository`);
	const v = (await run("git", ["version"])).stdout.match(/(\d+)\.(\d+)/);
	const shadows = (await git(config.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/origin/")).stdout.trim();
	if (shadows) warn(`local branches named like remote ones (${shadows.split("\n").join(", ")}): they make origin/<branch> ambiguous; delete them once merged (git branch -d <name>)`);
	v && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 31)) ? ok(`git ${v[0]} (ticket guard hooks)`) : no("the ticket guard needs git 2.31 or newer");
	(await run("gh", ["auth", "status"])).code === 0 ? ok("gh logged in") : no("gh not logged in (gh auth login, or GH_TOKEN)");
	try {
		await requestJson("GET", "https://api.clickup.com/api/v2/user", { headers: { Authorization: config.clickup.token }, tries: 1 });
		ok("ClickUp reachable");
	} catch (error) {
		no(`ClickUp: ${error instanceof Error ? error.message : error} (CLICKUP_TOKEN)`);
	}
	if (config.clickup.sprintListId || config.clickup.sprintFolderId) {
		try {
			const s = await new ClickUp(config).currentSprint();
			ok(`sprint: ${s.name}`);
		} catch (error) {
			no(`sprint: ${error instanceof Error ? error.message : error}`);
		}
	} else warn("no sprint set (CLICKUP_SPRINT_FOLDER_ID or CLICKUP_SPRINT_LIST_ID): the dashboard's sprint tab is empty");
	if (config.sentry.token && config.sentry.org) {
		try {
			const { issues } = await new SentryClient({ ...config.sentry, maxPages: 1 }).issues();
			ok(`Sentry: ${issues.length} ${config.sentry.environment} issue(s) on the first page`);
		} catch (error) {
			no(`Sentry: ${error instanceof Error ? error.message : error}`);
		}
	} else warn("Sentry not set up (SENTRY_AUTH_TOKEN, SENTRY_ORG): no production issues on the dashboard");
	const warm = await warmStatus(config);
	warm.ok ? ok(warm.text) : warn(warm.text);
	if (config.sandbox === "docker") {
		(await run("docker", ["info"])).code === 0 ? ok("docker") : no("Docker is not running (or set SANDBOX=none)");
		(await run("docker", ["image", "inspect", config.sandboxImage])).code === 0 ? ok(`sandbox image ${config.sandboxImage}`) : no(`no image ${config.sandboxImage}: docker build -t ${config.sandboxImage} .`);
	} else warn("SANDBOX=none: agents' commands run unconfined on this machine");
	const egress = egressDoctor(config);
	egress.ok ? ok(egress.text) : warn(egress.text);
	const lanes = await loadLanes(process.env.LANES_FILE || join(config.here, "durable", "lanes.json"));
	const models = builtinModels();
	let coder: string | null = null;
	let reviewer: string | null = null;
	for (const role of ["spec", "plan", "test", "code", "review", "fix", "judge"]) {
		const { model } = await pickModel({ lanes, models, role, attempt: 1, avoidFamily: null, skip: () => null });
		if (model === null) {
			no(`${role}: no usable model in ${chain(lanes, role).map(modelName).join(", ") || "its lane"} (ff login)`);
			continue;
		}
		if (role === "code") coder = family(model);
		// The reviewer stays off the coder's family, and the judge stays off the reviewer's.
		const avoid = role === "judge" ? reviewer : role === "review" ? coder : null;
		const other = avoid === null ? model : (await pickModel({ lanes, models, role, attempt: 1, avoidFamily: avoid, skip: () => null })).model;
		if (other === null) warn(`${role}: only ${modelName(model)} has a login, the same family as the ${role === "judge" ? "reviewer" : "coder"} (${avoid}): set another provider's key`);
		else {
			ok(`${role}: ${modelName(other)}`);
			if (role === "review") reviewer = family(other);
		}
	}
	const learned = config.verifyCmd ? await learnedVerify(config.stateDir, config.verifyCmd) : null;
	if (learned) ok(`VERIFY_CMD runs as: ${learned} (learned by the coordinator, state/verify.json)`);
	const { rpm, tpm, dailyBudgetUsd } = config.limits;
	const limits = `model limits per provider: ${rpm || "no"} requests/min, ${tpm || "no"} tokens/min; daily budget ${dailyBudgetUsd > 0 ? usd(dailyBudgetUsd) : "none"}`;
	dailyBudgetUsd > 0 ? ok(limits) : warn(`${limits} (set DAILY_BUDGET_USD to cap spend)`);
	if (config.dash.host !== "127.0.0.1" && config.dash.host !== "localhost" && !config.dash.password) no(`DASH_HOST=${config.dash.host} needs DASH_PASSWORD`);
	if (config.reposFile !== "") ok(`${config.repos.length} repo(s) in REPOS_FILE ${config.reposFile}${config.repos.every((r) => r.path !== "") ? "" : " (some have no path)"}`);
	else warn("no REPOS_FILE: agents only see REPO and BACKEND_REPOS (set REPOS_FILE=config/repos.json for the full UI and backend catalog)");
	if (config.graphContext) {
		const graph = await run(config.graphCommand, ["-v"]);
		graph.code === 0 ? ok(`code-review-graph ${config.graphCommand}`) : warn(`GRAPH_CONTEXT=1 but ${config.graphCommand} did not answer (the hybrid index still works)`);
	} else warn("GRAPH_CONTEXT=0: the spec gets hybrid-index context only, no code-review-graph MCP leads");
	const gh = config.githubIssues;
	if (gh.repo !== "") ok(`GitHub issues: ${gh.repo}${gh.label ? ` label=${gh.label}` : ""}${gh.assignee ? ` assignee=${gh.assignee}` : ""} (comments ${gh.writeComments ? "on" : "off"}, close on merge ${gh.closeOnMerge ? "on" : "off"})`);
	else warn("GitHub issues off (set GITHUB_ISSUES_REPO or a GitHub origin for the issues source)");
	const kb = knowledgeDoctor(config, (await listDocuments(config.indexDir)).length);
	kb.ok ? ok(kb.text) : warn(kb.text);
	for (const line of mcpDoctor(config)) line.ok ? ok(line.text) : warn(line.text);
	const docs = context7Doctor(config);
	docs.ok ? ok(docs.text) : warn(docs.text);

	const file = process.env.FACTORY_CONFIG || join(config.here, "config.env");
	const mode = await stat(file).then((s) => s.mode & 0o077, () => 0);
	if (mode !== 0) warn(`${file} holds secrets but others can read it (chmod 600)`);
	return bad ? 1 : 0;
}

async function main() {
	const [command, ...args] = process.argv.slice(2);
	const config = loadConfig();
	useOriginUrl(config.originUrl);
	switch (command) {
		case "serve":
			return serve(config);
		case "spec":
			return runTicket(config, args, true);
		case "run":
			return runTicket(config, args, false);
		case "approve": {
			const ref = ticketArg(args);
			const t = await call<Ticket>(config, `/api/tickets/${encodeURIComponent(ref)}/approve`, { note: args.slice(1).join(" ") });
			return console.log(`approved ${t.cid}: the build continues`);
		}
		case "steer": {
			const ref = ticketArg(args);
			const text = args.slice(1).join(" ");
			if (!text.trim()) fail("usage: ff steer <ticket> <message>");
			const r = await call<{ step: string }>(config, `/api/tickets/${encodeURIComponent(ref)}/steer`, { text });
			return console.log(`sent to ${r.step}`);
		}
		case "budget": {
			const ref = ticketArg(args);
			const value = Number(args.filter((a) => a !== ref).at(-1));
			if (!Number.isFinite(value) || value < 0) fail("usage: ff budget <ticket> <usd>");
			const t = await call<Ticket>(config, `/api/tickets/${encodeURIComponent(ref)}/budget`, { usd: value });
			return console.log(`budget for ${t.cid}: ${value > 0 ? `$${value.toFixed(2)}` : "none"}`);
		}
		case "claims": {
			const ref = ticketArg(args);
			const mode = (args.find((a) => a === "wait" || a === "warn") ?? config.claimsMode) as "wait" | "warn";
			const t = await call<Ticket>(config, `/api/tickets/${encodeURIComponent(ref)}/claims`, { mode });
			return console.log(`claims policy for ${t.cid}: ${mode}`);
		}
		case "accept": {
			const ref = ticketArg(args);
			const t = await call<Ticket>(config, `/api/tickets/${encodeURIComponent(ref)}/accept-triage`, { by: "you" });
			return console.log(`triage accepted for ${t.cid}: the spec starts`);
		}
		case "triggers": {
			if (args[0] === "run") {
				const name = args[1];
				if (!name) fail("usage: ff triggers [run <name>]");
				const r = await call<{ ticketId: string; url: string }>(config, `/api/triggers/${encodeURIComponent(name)}/run`, {});
				return console.log(`trigger ${name} started ticket ${r.ticketId}: ${r.url}`);
			}
			const view = await readOnly(config, () => call<{ triggers: { name: string; kind: string; enabled: boolean; intervalSeconds: number; cron: string; maxPerDay: number; prompt: string; state: { lastRunAt: number; lastResult: string; lastError: string | null; day: string; count: number } | null }[] }>(config, "/api/lifecycle"), async (f) => f.lifecycleView());
			if (view.triggers.length === 0) return console.log(`no triggers configured (set TRIGGERS_FILE)`);
			for (const t of view.triggers) console.log(`  ${t.name.padEnd(18)} ${t.enabled ? "on " : "off"} ${t.kind.padEnd(7)} ${t.cron || `${t.intervalSeconds}s`}  cap ${t.maxPerDay}/day  ${t.state ? `${t.state.lastResult} (${t.state.day}, ${t.state.count})` : "never"}`);
			return;

		}
		case "stop": {
			const ref = ticketArg(args);
			await call(config, `/api/tickets/${encodeURIComponent(ref)}/stop`, {});
			return console.log(`stopping ${ref}`);
		}
		case "pause":
		case "resume": {
			const ref = ticketArg(args);
			const t = await call<Ticket>(config, `/api/tickets/${encodeURIComponent(ref)}/${command}`, {});
			return console.log(command === "pause" ? `paused ${t.cid}: ff resume ${t.cid} continues it` : `${t.cid} continues`);
		}
		case "logs": {
			const ref = ticketArg(args);
			const data = await readOnly(config, () => call<{ ticket: Ticket }>(config, `/api/tickets/${encodeURIComponent(ref)}`), async (f) => ({ ticket: (await f.ticket(ref)) ?? fail(`unknown ticket ${ref}`) }));
			for (const e of data.ticket.events ?? []) {
				const when = new Date(e.at).toISOString().replace("T", " ").slice(0, 19);
				console.log(`${when}  ${e.level.padEnd(5)} ${e.kind.padEnd(8)} ${(e.step ?? e.phase).padEnd(14)} ${e.text}`);
			}
			return;
		}
		case "lessons": {
			const all = await lessons(config.stateDir);
			if (all.length === 0) return console.log("no lessons yet: the coordinator adds one when it repairs a failure");
			for (const l of all) console.log(`- ${l}`);
			return console.log(`(${join(config.stateDir, "lessons.md")}: edit or delete a line freely)`);
		}
		case "usage": {
			const u = (await call<{ usage: ThrottleStatus }>(config, "/api/overview")).usage;
			const budget = u.limits.dailyBudgetUsd > 0 ? ` of ${usd(u.limits.dailyBudgetUsd)}${u.budgetReached ? " (reached: tickets are paused)" : ""}` : " (no daily budget)";
			console.log(`today ${u.today.day}: ${usd(u.today.total.cost)}${budget}, ${u.today.total.requests} requests, ${u.today.total.tokens} tokens`);
			for (const [p, x] of Object.entries(u.today.providers)) console.log(`  ${p.padEnd(12)} ${usd(x.cost).padStart(8)} ${String(x.requests).padStart(6)} requests ${String(x.tokens).padStart(10)} tokens`);
			console.log(`limits per provider: ${u.limits.rpm || "no"} requests/min, ${u.limits.tpm || "no"} tokens/min`);
			for (const w of u.waiting) console.log(`  waiting: ${w.provider}: ${w.reason}`);
			return;
		}
		case "scoreboard": {
			const board = await readOnly(config, () => call<Scoreboard>(config, "/api/scoreboard"), (f) => f.scoreboard());
			const avg = (v: number | null, digits = 1) => (v === null ? "–" : v.toFixed(digits));
			console.log(`${board.tickets} runs, ${board.judged} judged, judge ${avg(board.avgScore)}/5, criteria met ${board.criteriaMet}/${board.criteriaTotal}`);
			console.log(`review rounds to PASS ${avg(board.reviewRounds)}, repairs ${board.repairs}, failed checks ${board.verifyFailures}, human comments ${board.humanComments}, human rework ${board.humanRework}`);
			console.log(`cost ${usd(board.cost)}, agent time ${duration(board.ms)}`);
			for (const r of board.rows) {
				const judge = r.judge === null ? "–" : `${r.judge}/5`;
				console.log(`  ${r.cid.padEnd(12)} ${judge.padEnd(5)} ${`${r.met}/${r.criteria}`.padEnd(6)} reviews ${String(r.reviews).padEnd(2)}${r.pass ? "PASS" : "    "} repairs ${r.repairs}  checks ${r.verifies}  human ${r.human}`);
			}
			return;
		}
		case "status": {
			const tickets = await readOnly(config, async () => (await call<{ tickets: Ticket[] }>(config, "/api/overview")).tickets, (f) => f.tickets());
			const up = await server(config);
			console.log(up ? `factory serving at ${up.url}` : "no factory is serving (ff serve)");
			for (const t of tickets) console.log(`  ${line(t)}`);
			return;
		}
		case "show": {
			const ref = ticketArg(args);
			const data = await readOnly(config, () => call<{ ticket: Ticket }>(config, `/api/tickets/${encodeURIComponent(ref)}`), async (f) => ({ ticket: (await f.ticket(ref)) ?? fail(`unknown ticket ${ref}`) }));
			const t = data.ticket;
			console.log(line(t));
			console.log(`  branch ${t.branch}  worktree ${t.worktree}  run ${t.run}`);
			for (const s of t.steps) console.log(`  ${s.name.padEnd(16)} ${s.status.padEnd(8)} ${s.model}${s.error ? `  ${s.error}` : ""}`);
			return;
		}
		case "ledger": {
			const value = (name: string) => {
				const found = args.find((a) => a.startsWith(`${name}=`));
				if (found !== undefined) return found.slice(name.length + 1);
				const at = args.indexOf(name);
				return at >= 0 ? args[at + 1] : undefined;
			};
			const query = new URLSearchParams();
			for (const [param, flagName] of [["ticket", "--ticket"], ["actor", "--actor"], ["kind", "--kind"], ["model", "--model"], ["from", "--from"], ["to", "--to"], ["q", "--q"], ["limit", "--limit"]] as const) {
				const v = value(flagName);
				if (v !== undefined && v !== "") query.set(param, v);
			}
			const jsonl = args.includes("--jsonl");
			if (jsonl) query.set("format", "jsonl");
			if (jsonl) {
				const up = await server(config);
				if (up === null) fail("no factory is serving: start it with ff serve");
				const r = await fetch(`${up.url}/api/decisions?${query}`, { headers: { "X-Factory-Token": up.token } });
				if (!r.ok) fail(`ledger: HTTP ${r.status}`);
				process.stdout.write(await r.text());
				return;
			}
			const data = await readOnly(config, () => call<{ records: DecisionRecord[]; total: number }>(config, `/api/decisions?${query}`), (f) => f.decisions({ ticket: query.get("ticket") ?? undefined, actor: query.get("actor") ?? undefined, kind: query.get("kind") ?? undefined, model: query.get("model") ?? undefined, q: query.get("q") ?? undefined, from: Number(query.get("from")) || undefined, to: Number(query.get("to")) || undefined, limit: Number(query.get("limit")) || undefined }));
			for (const d of data.records) console.log(`${new Date(d.at).toISOString().replace("T", " ").slice(0, 19)} ${(d.ticket ?? "-").padEnd(10)} ${d.actor.padEnd(16)} ${d.kind.padEnd(8)} ${d.decision.padEnd(14)} ${d.summary}`);
			console.log(`${data.records.length} of ${data.total} decision(s)`);
			return;
		}
		case "retro": {
			const r = await call<{ skipped: boolean; reason?: string; pr?: string; branch?: string; tickets?: string[]; changedFiles?: string[] }>(config, "/api/retro", {});
			if (r.skipped) return console.log(`retro skipped: ${r.reason ?? "nothing to learn"}`);
			return console.log(`retro PR ${r.pr} (${r.branch}) from ${r.tickets?.join(", ")}; ${r.changedFiles?.length ?? 0} file(s): ${r.changedFiles?.join(", ")}`);
		}
		case "sentry": {
			if (args[0] === "sync") {
				const r = await call<{ issues: number; complete: boolean }>(config, "/api/sentry/sync", {});
				return console.log(`synced ${r.issues} issue(s)${r.complete ? "" : " (more than SENTRY_MAX_PAGES pages: the rest wait for the next sync)"}`);
			}
			const o = await call<{ sentry: { issues: { id: string; shortId: string; title: string; score: number; events: number; users: number; triage: string; gone: boolean }[]; lastSync: number | null } }>(config, "/api/overview");
			for (const i of o.sentry.issues.filter((x) => !x.gone && x.triage === "new")) {
				console.log(`  ${i.score.toFixed(1).padStart(6)}  ${i.shortId.padEnd(16)} ${String(i.events).padStart(7)} ev ${String(i.users).padStart(5)} users  ${i.title}  (ff fix ${i.id})`);
			}
			return;
		}
		case "fix": {
			const id = ticketArg(args);
			const r = await call<{ ticketId: string }>(config, `/api/sentry/${encodeURIComponent(id)}/fix`, {});
			return console.log(`ticket ${r.ticketId} created, its spec is being planned`);
		}
		case "issues": {
			const mine = !args.includes("--all");
			const data = await call<{ configured: boolean; repo: string; issues: { id: string; title: string; assignee: string | null; labels: string[]; url: string; factory: Ticket | null }[] }>(config, `/api/github/issues?mine=${mine ? "1" : "0"}`);
			if (!data.configured) fail("GitHub issues are not configured: set GITHUB_ISSUES_REPO (or GH_REPO / a GitHub origin)");
			for (const issue of data.issues) console.log(`  ${issue.id.padEnd(8)} ${(issue.factory?.state ?? "-").padEnd(12)} ${issue.assignee ?? "-"}  ${issue.title}  ${issue.url}`);
			return;
		}
		case "sprint": {
			const s = await call<{ sprint?: { name: string }; tasks?: { cid: string; title: string; status: string; factory: Ticket | null }[]; error?: string }>(config, "/api/sprint?refresh=1");
			if (s.error) fail(s.error);
			console.log(`sprint ${s.sprint!.name}`);
			for (const t of s.tasks!) console.log(`  ${t.cid.padEnd(12)} ${t.status.padEnd(14)} ${(t.factory?.state ?? "-").padEnd(17)} ${t.title}`);
			return;
		}
		case "index":
			return indexCommand(config, args);
		case "users": {
			const sub = args[0] ?? "list";
			if (sub === "list") {
				const doc = await loadUsers(config.usersFile);
				for (const u of doc.users) console.log(`${u.name.padEnd(20)} ${u.role.padEnd(10)} created ${new Date(u.created).toISOString()}`);
				if (doc.users.length === 0) console.log("no users: AUTH_MODE=local keeps the single-user mode (use ff users add <name> <role>)");
				return;
			}
			if (sub === "add") {
				const name = args[1], role = args[2];
				if (!name || !role) fail("usage: ff users add <name> <viewer|requester|approver|operator|admin>");
				const made = await addUser(config.usersFile, name, role);
				return console.log(`user ${made.user.name} (${made.user.role}) added. Token (shown once, store it now):\n${made.token}`);
			}
			if (sub === "remove") {
				if (!args[1]) fail("usage: ff users remove <name>");
				const gone = await removeUser(config.usersFile, args[1]);
				if (!gone) fail(`no user ${args[1]}`);
				return console.log(`user ${args[1]} removed`);
			}
			fail(`unknown users subcommand ${sub}; use list, add or remove (roles: ${ROLES.join(", ")})`);
		}
		case "answer": {
			const [ref, qid, value] = args;
			if (!ref || !qid || value === undefined) fail("usage: ff answer <ticket> <question-id> <key|text:...>");
			const detail = await call<{ ticket: Ticket }>(config, `/api/tickets/${encodeURIComponent(ref)}`);
			const question = (detail.ticket.questions ?? []).find((q) => q.id === qid);
			const input = value.startsWith("text:") ? { id: qid, text: value.slice(5) } : question?.options.some((o) => o.key === value) ? { id: qid, key: value } : { id: qid, text: value };
			const t = await call<Ticket>(config, `/api/tickets/${encodeURIComponent(ref)}/answers`, { answers: [input] });
			return console.log(`answered ${qid} on ${t.cid}: ${value}`);
		}
		case "pair": {
			const [ref, sub = "start", ...rest] = args;
			if (!ref) fail("usage: ff pair <ticket> [start|show|handback [note]|end]");
			if (sub === "handback") {
				const r = await call<{ handoff: string; files: string[]; resumed: boolean }>(config, `/api/tickets/${encodeURIComponent(ref)}/pair`, { pairAction: "handback", note: rest.join(" ") });
				return console.log(`handback written: ${r.handoff} (${r.files.length} file(s)${r.resumed ? ", ticket resumed" : ""})`);
			}
			if (sub === "end") {
				await call(config, `/api/tickets/${encodeURIComponent(ref)}/pair`, { pairAction: "end" });
				return console.log(`pair mode closed on ${ref}`);
			}
			const kind = sub === "show" ? "show" : "start";
			const w = await call<{ worktree: string; run: string; by: string; expiresAt: number; note: string }>(config, `/api/tickets/${encodeURIComponent(ref)}/pair`, { pairAction: kind });
			return console.log(`pair workspace (${w.by}, until ${new Date(w.expiresAt).toISOString()}):\n  worktree: ${w.worktree}\n  run: ${w.run}\n  ${w.note}`);
		}
		case "digest": {
			let from = "", to = "", audience = "engineering";
			for (let i = 0; i < args.length; i++) {
				if (args[i] === "--from" && args[i + 1]) from = args[++i]!;
				else if (args[i] === "--to" && args[i + 1]) to = args[++i]!;
				else if (args[i] === "--audience" && args[i + 1]) audience = args[++i]!;
				else fail("usage: ff digest [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--audience engineering|product|sales|support]");
			}
			if (!from) from = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
			if (!to) to = new Date().toISOString().slice(0, 10);
			if ((await server(config)) !== null) {
				const r = await call<{ path: string | null; created: boolean; duplicate: boolean; empty: boolean; messageId: string | null; digest: { markdown: string } }>(config, `/api/digest?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&audience=${encodeURIComponent(audience)}`);
				if (r.empty) return console.log(`no digest: nothing merged or blocked from ${from} to ${to}`);
				return console.log(`${r.created ? "digest stored" : r.duplicate ? "digest already exists (not posted twice)" : "digest"}: ${r.path}${r.messageId ? ` (${r.messageId})` : ""}\n\n${r.digest.markdown}`);
			}
			const factory = await Factory.open(await deps(config, { readOnly: true }));
			try {
				const r = await factory.runDigest({ from, to, audience: audience === "product" || audience === "sales" || audience === "support" || audience === "engineering" ? audience : "engineering" });
				if (r.empty) return console.log(`no digest: nothing merged or blocked from ${from} to ${to}`);
				return console.log(`${r.created ? "digest stored" : r.duplicate ? "digest already exists (not posted twice)" : "digest"}: ${r.path}${r.messageId ? ` (${r.messageId})` : ""}\n\n${r.digest.markdown}`);
			} finally { await factory.close(); }
		}
		case "auto-merge": {
			const want = args[0] ?? "status";
			if (want !== "status" && want !== "on" && want !== "off") fail("usage: ff auto-merge [on|off|status]");
			if ((await server(config)) !== null) {
				if (want === "status") return console.log(JSON.stringify(await call(config, "/api/auto-merge")));
				const r = await call<{ enabled: boolean; method: string }>(config, "/api/auto-merge", { enabled: want === "on" });
				return console.log(`auto-merge: ${r.enabled ? "on" : "off"} (${r.method})`);
			}
			if (want === "status") return console.log(`auto-merge: ${config.autoMerge ? "on" : "off"} (${config.autoMergeMethod}; AUTO_MERGE env controls a restart)`);
			fail("auto-merge on/off needs the factory serving (ff serve)");
		}
		case "integrate": {
			let into: string | undefined;
			let label: string | undefined;
			let includeDrafts = false;
			let fresh = false;
			const prs: number[] = [];
			for (let i = 0; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--into") into = args[++i];
				else if (arg === "--label") label = args[++i];
				else if (arg === "--include-drafts") includeDrafts = true;
				else if (arg === "--fresh") fresh = true;
				else if (arg === "--pr") {
					for (const part of (args[++i] ?? "").split(",")) {
						const n = Number(part);
						if (!Number.isInteger(n) || n < 1) fail("usage: ff integrate [--pr N ...]");
						prs.push(n);
					}
				} else if (arg.startsWith("--into=")) into = arg.slice(7);
				else if (arg.startsWith("--label=")) label = arg.slice(8);
				else if (arg.startsWith("--pr=")) {
					for (const part of arg.slice(5).split(",")) {
						const n = Number(part);
						if (!Number.isInteger(n) || n < 1) fail("usage: ff integrate [--pr N ...]");
						prs.push(n);
					}
				} else fail(`unknown option ${arg}\n${USAGE}`);
			}
			const lanes = await loadLanes(process.env.LANES_FILE || join(config.here, "durable", "lanes.json"));
			const identity = await gitIdentity(config.repo);
			const report = await integrate({ config, gitHost: new GitHubCli(), models: builtinModels(), lanes, identity, log: (line) => console.log(line) }, { into, label, includeDrafts, fresh, prs });
			console.log(`integrate ${report.into}: ${report.merged.length} merged, ${report.skipped.length} skipped, ${report.blocked.length} blocked (logs ${report.logs})`);
			if (!report.ok) process.exitCode = 1;
			return;
		}
		case "docs":
			try {
				return await knowledgeCommand(config, args);
			} catch (error) {
				fail(error instanceof Error ? error.message : String(error));
			}


		case "gc": {
			if ((await server(config)) !== null) {
				const r = await call<{ removed: string[] }>(config, "/api/gc", {});
				return console.log([...r.removed, `gc: ${r.removed.length} worktree(s) removed`].join("\n"));
			}
			const days = args[0] === undefined ? config.gcDays : Number(args[0]);
			if (!Number.isInteger(days) || days < 0) fail("usage: ff gc [days]");
			const factory = await Factory.open(await deps(config, { readOnly: true }));
			try {
				const removed = await factory.gc(days);
				return console.log([...removed, `gc: ${removed.length} worktree(s) removed`].join("\n"));
			} finally {
				await factory.close();
			}
		}
		case "doctor": {
			const lifecycle = config.lifecycle;
			console.log(`  ok    lifecycle: ${lifecycle.source} (${lifecycle.phases.length} phase(s), ${lifecycle.rules.length} rule(s))${config.triage ? ", triage on" : ""}`);
			if (config.triggers.triggers.length > 0) console.log(`  ok    triggers: ${config.triggers.triggers.filter((t) => t.enabled).length} enabled of ${config.triggers.triggers.length} (${config.triggers.file})`);
			else console.log("  warn  no triggers configured (set TRIGGERS_FILE)");
			process.exitCode = await doctor(config);
			return;
		}
			return;
		case "health": {
			// The container healthcheck: the factory serves and answers.
			const up = await server(config);
			if (up === null) fail("no factory is serving");
			await call(config, "/api/overview");
			return console.log("ok");
		}
		case "login":
			return login(config, args[0]);
		case "whoami": {
			const headers = { Authorization: config.clickup.token };
			const user = await requestJson<{ user: { id: number; username: string } }>("GET", "https://api.clickup.com/api/v2/user", { headers });
			const teams = await requestJson<{ teams: { id: string; name: string }[] }>("GET", "https://api.clickup.com/api/v2/team", { headers });
			console.log(`CLICKUP_USER_ID=${user.data.user.id}  (${user.data.user.username})`);
			for (const t of teams.data.teams) console.log(`CLICKUP_TEAM_ID=${t.id}  (${t.name})`);
			return;
		}
		default:
			console.log(USAGE);
			process.exitCode = command === undefined || command === "help" || command === "--help" ? 0 : 1;
	}
}

await main();
