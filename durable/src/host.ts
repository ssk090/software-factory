// The factory host: one process owns the factory's Pi Durable session (state/factory.sqlite) and runs
// everything in it (examples 06-harness, 13-recovery, 31-reload-and-restart): the ticket pipelines,
// their agent steps, the Sentry sync and the tracker pickup. Opening it resumes all of them where the
// last process stopped. Other clients (the CLI, the dashboard) talk to this process, never to the file.
import { appendFile, copyFile, link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationId,
	configure,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	Harness,
	MemoryStorage,
	type TaskId,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { backendCache, backendsDir, backendTree, removeBackendTree } from "./backends.ts";
import { BoardPrsDoc, type BoardPr, type BoardPayload, buildBoard } from "./board.ts";
import type { Config } from "./config.ts";
import { budgetState, ticketUsage } from "./budget.ts";
import { createContext7Extension } from "./context7.ts";
import { addDecision, addDecisionOnce, decisionsJsonl, DecisionsDoc, filterDecisions, type DecisionFilter, type DecisionInput, type DecisionRecord } from "./decisions.ts";
import { addEvent, type IncidentCandidate, type IncidentLink, type Issue, SentryInbox, type StepRecord, StepDoc, type StepUsage, type Ticket, type TicketAttachment, TicketDoc, TicketIndex } from "./docs.ts";
import { ClaimsDoc, isSharedPath, pathConflict, releaseClaims } from "./claims.ts";
import { egressEnv, removeEgress } from "./egress.ts";
import { containerName, dockerEnv, ensureContainer, type EnvFactory, nodeEnvWith, reapOrphans, removeContainer } from "./env.ts";
import { cellEnv, currentBranch, git, gitIdentity, gitOk, head, push, removeWorktree, repoLocked, useOriginUrl, writeGuardHooks } from "./git.ts";
import type { GitHost, OpenPull } from "./github.ts";
import { chain, family, type Lanes, modelName, parseModel, pickModel, plannedModels, roles, saveLanes, setModel, withOverrides } from "./lanes.ts";
import { indexScope } from "./index/options.ts";
import { incidentSummary, matchIncident } from "./incidents.ts";
import { evaluateRules, type EventKind, type RuleContext } from "./lifecycle.ts";
import { syncKnowledgeDir } from "./knowledge.ts";
import { learn, readLessons } from "./lessons.ts";
import { loadRetroState, qualifyingRuns, runEvidence, saveRetroState, type RetroMetrics, type RetroState } from "./retro.ts";
import { createPipeline, duration, type PipelineInput, PHASES, sumUsage } from "./pipeline.ts";
import { escalateRoute, type TaskType } from "./router.ts";
import { buildPrompt, FactoryAgent, hasRole, STEP_EXTENSIONS } from "./roles.ts";
import { formatFindings, redact, scanBranch } from "./secrets.ts";
import { createSentrySync, mergeSync, type SentryApi, ticketFor } from "./sentry.ts";
import { gcWarm } from "./warm.ts";
import { GitHubIssuesCli, SourcesTracker, githubNumber, isGithubId, localIdOf, writeLocalPrompt, type GitHubIssuesApi, type LocalPrompt } from "./sources.ts";
import { Throttle, type ThrottleStatus, usd } from "./throttle.ts";
import { validateAnswers, answersMarkdown, type AnswerInput } from "./answers.ts";
import { buildDigest, type Audience, type Digest, type DigestTicket } from "./digest.ts";
import { TicketGone, type Tracker } from "./tracker.ts";
import { dayKey, TriggersDoc, triggerDue, triggerPromptHash, type Trigger, type TriggerRunState } from "./triggers.ts";

const context = BACKGROUND_CONTEXT;
export const STEER_PREFIX = "Steer from the person watching this run (follow it; where it conflicts with earlier instructions, it wins):";

/** The background loops this factory runs, so a restart does not start a second one. */
const Loops = defineDoc<{ sentry: number | null; pickup: number | null; baseWatch: number | null; triggers: number | null }>({
	kind: "factory.loops",
	version: 1,
	scope: "session",
	initial: () => ({ sentry: null, pickup: null, baseWatch: null, triggers: null }),

});

export type HostDeps = {
	readonly config: Config;
	readonly models: Models;
	/** Changed in place when you save a model in Settings: the next step uses it. */
	readonly lanes: Lanes;
	/** Where Settings saves the lanes (LANES_FILE). None: the change lasts until a restart. */
	readonly lanesFile?: string;
	readonly tracker: Tracker;
	/** GitHub issues API for the intake source and write-back; tests pass a fake. */
	readonly githubIssues?: GitHubIssuesApi | null;
	readonly gitHost: GitHost;
	readonly sentry: SentryApi | null;
	readonly envFor?: EnvFactory;
	/** Tests: keep the session in memory. */
	readonly memory?: boolean;
	readonly log?: (line: string) => void;
	readonly gatePollMs?: number;
	readonly admitPollMs?: number;
	/** Model request retries before a step's model counts as failed (default 3). */
	readonly retries?: number;
	/** Open to read only: nothing is resumed or started (ff status without a running factory). */
	readonly readOnly?: boolean;
};

export type StartOptions = { gate?: boolean; build?: boolean; fresh?: boolean; autoApprove?: boolean; pickModels?: boolean; yes?: boolean };

/** The factory's own quality numbers, over every ticket it ran. */
export type Scoreboard = {
	tickets: number;
	judged: number;
	avgScore: number | null;
	criteriaMet: number;
	criteriaTotal: number;
	/** Reviews to the last PASS, averaged over the runs that got one. */
	reviewRounds: number | null;
	repairs: number;
	verifyFailures: number;
	humanComments: number;
	humanRework: number;
	incidents: number;
	incidentsByModel: Record<string, number>;
	incidentsBySkill: Record<string, number>;
	cost: number;
	ms: number;
	rows: {
		cid: string; title: string; state: string;
		judge: number | null; met: number; criteria: number;
		reviews: number; pass: boolean; repairs: number; verifies: number; human: number; rework: boolean; incidents: number;
		cost: number; ms: number;
	}[];
};

/** The pause reason the factory sets when the daily budget runs out; it continues them when it is back. */
const BUDGET = "daily budget";

export class Factory {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly deps: HostDeps;
	readonly throttle: Throttle;
	private readonly Pipeline: ReturnType<typeof createPipeline>["Pipeline"];
	/** Wake a ticket's waiting phase (the gate, a pause, the queue) now. */
	private readonly wake: (ticketId?: string) => void;
	private readonly lock: string | null;
	private budgetTimer: ReturnType<typeof setInterval> | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private feedbackTimer: ReturnType<typeof setInterval> | null = null;
	private prTimer: ReturnType<typeof setInterval> | null = null;
	private knowledgeTimer: ReturnType<typeof setInterval> | null = null;
	/** When the last human-feedback sweep ran (POLL_INTERVAL between sweeps). */
	private feedbackAt = 0;
	/** Runtime AUTO_MERGE switch (ff auto-merge off turns it off at once). */
	private autoMergeOn: boolean;
	/** Provider session id -> ticket id, for the throttle (filled as steps are looked up). */
	private readonly sessions = new Map<string, string>();

	private constructor(harness: Harness, root: Conversation, deps: HostDeps, Pipeline: Factory["Pipeline"], lock: string | null, throttle: Throttle, wake: (ticketId?: string) => void) {
		this.wake = wake;
		this.harness = harness;
		this.root = root;
		this.deps = deps;
		this.Pipeline = Pipeline;
		this.lock = lock;
		this.throttle = throttle;
		this.autoMergeOn = deps.config.autoMerge;
	}

	static async open(deps: HostDeps): Promise<Factory> {
		const { config } = deps;
		const log = deps.log ?? ((line: string) => console.log(`${new Date().toISOString().slice(0, 19).replace("T", " ")} ${line}`));
		await mkdir(config.stateDir, { recursive: true });
		await mkdir(config.runsDir, { recursive: true });
		await mkdir(config.treesDir, { recursive: true });
		// One process owns the session: Pi Durable has no cross-process locking.
		const lock = deps.memory ? null : await takeLock(join(config.stateDir, "factory.pid"));
		useOriginUrl(config.originUrl);
		const envFor = deps.envFor ?? (config.sandbox === "docker" ? dockerEnv : nodeEnvWith(config.indexDir));
		const identity = await gitIdentity(config.repo);
		const tracker = deps.tracker instanceof SourcesTracker ? deps.tracker : new SourcesTracker(config, deps.tracker, deps.githubIssues ?? new GitHubIssuesCli());
		// Every model request goes through the throttle: rate limits, the daily budget, paused tickets.
		let factory: Factory | undefined;
		const throttle = await Throttle.open(config.limits, {
			file: deps.memory ? null : join(config.stateDir, "usage.json"),
			hold: (sessionId) => factory?.holdReason(sessionId) ?? Promise.resolve(null),
		});
		const models = throttle.wrap(deps.models);
		const { Pipeline, extension, wake } = createPipeline({
			config, tracker, gitHost: deps.gitHost, lanes: deps.lanes, models, envFor, identity, log,
			gatePollMs: deps.gatePollMs, admitPollMs: deps.admitPollMs,
			autoMerge: () => factory?.autoMergeOn ?? config.autoMerge,
		});
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(FactoryAgent);
		registry.install(createContext7Extension(config, log));
		registry.install(extension);
		const SentrySync = deps.sentry === null ? null : createSentrySync({ config, api: deps.sentry, log });
		if (SentrySync !== null) registry.install(defineExtension({ name: "factory-sentry", tasks: [SentrySync] }));
		const Pickup = createPickup(config, tracker, log);
		registry.install(defineExtension({ name: "factory-pickup", tasks: [Pickup] }));
		const BaseWatch = config.baseWatch ? createBaseWatch(config, log, () => (factory as Factory).revalidateBase()) : null;
		if (BaseWatch !== null) registry.install(defineExtension({ name: "factory-base-watch", tasks: [BaseWatch] }));
		const TriggerSync = config.triggers.triggers.some((t) => t.enabled) ? createTriggerSync(config, log, () => (factory as Factory).triggerTick()) : null;
		if (TriggerSync !== null) registry.install(defineExtension({ name: "factory-triggers", tasks: [TriggerSync] }));

		const storage = deps.memory ? new MemoryStorage() : await openNodeSqliteStorage(join(config.stateDir, "factory.sqlite"));
		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				// The root conversation runs nothing itself; step conversations select their extensions.
				settings: { extensions: [], retry: { maxRetries: deps.retries ?? 3 } },
				// Every tool call of a step runs in its ticket's worktree (example 29-sandbox-per-conversation).
				env: async ({ conversationId, read }, envContext) => {
					const step = await read.snapshot(StepDoc, conversationId, envContext);
					if (step === undefined || step.worktree === "") return undefined;
					const ticket = await read.snapshot(TicketDoc, step.ticketId, envContext);
					const cid = ticket?.cid ?? step.ticketId;
					const cell = cellEnv({ cid, slot: step.slot, hooksDir: join(step.run, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity });
					return envFor({ worktree: step.worktree, run: step.run, cell, container: containerName(config, cid), env: egressEnv(config.egress, config.dataDir) });
				},
				onReport: (error) => log(`pi-durable: ${error instanceof Error ? error.message : String(error)}`),
			},
			context,
		);
		const root = await harness.root(context);
		factory = new Factory(harness, root, { ...deps, tracker }, Pipeline, lock, throttle, wake);
		if (!deps.readOnly) {
			// Commands a crashed factory left running would race the resumed agents: end them first.
			for (const ticket of await factory.tickets()) {
				if (ticket.run === null || ticket.taskId === null) continue;
				if ((await harness.getTask(ticket.taskId as TaskId, context))?.state.status === "terminal") continue;
				const killed = await reapOrphans(ticket.run, containerName(config, ticket.cid));
				if (killed > 0) log(`${ticket.cid}: ended ${killed} command(s) left running by the last factory`);
			}
			// The factory was off: that time is not the running agents' own time (AGENT_TIMEOUT).
			await factory.accountForDowntime();
			await factory.ensureLoops(config.sentry.token !== "" && config.sentry.org !== "" ? SentrySync : null, config.autoPickup ? Pickup : null, BaseWatch, TriggerSync);

			harness.resume(); // every pipeline, step and loop continues where the last process stopped
			const watched = factory;
			watched.budgetTimer = setInterval(() => void watched.watchBudget().catch((e) => log(`budget: ${e instanceof Error ? e.message : e}`)), 15_000);
			watched.budgetTimer.unref();
			// Once a minute: if a served PR merged or closed, read what people said and learn from it.
			watched.feedbackTimer = setInterval(() => void watched.checkHumanFeedback().catch((e) => log(`feedback: ${e instanceof Error ? e.message : e}`)), 60_000);
			watched.prTimer = setInterval(() => void watched.syncBoardPrs().catch((e) => log(`board pr sync: ${e instanceof Error ? e.message : e}`)), config.pollSeconds * 1000);
			watched.feedbackTimer.unref();
			if (config.knowledgeDir && config.knowledgeAuto) {
				const sync = () => syncKnowledgeDir(config, config.knowledgeDir, (line) => log(`knowledge: ${line}`))
					.then((r) => log(`knowledge: synced ${r.slug}: ${r.files} file(s) (${r.added} added, ${r.updated} updated, ${r.removed} removed)`))
					.catch((e) => log(`knowledge sync: ${e instanceof Error ? e.message : e}`));
				void sync();
				watched.knowledgeTimer = setInterval(() => void sync(), config.knowledgeSyncSeconds * 1000);
				watched.knowledgeTimer.unref();
			}
		}
		return factory;
	}

	/**
	 * The time between the last heartbeat and now is the factory's own downtime. Add it to every
	 * running step, or a long outage eats the step's AGENT_TIMEOUT and aborts it at once on resume.
	 */
	private async accountForDowntime(): Promise<void> {
		const file = join(this.deps.config.stateDir, "factory.heartbeat");
		const last = Number((await readFile(file, "utf8").catch(() => "")).trim());
		const now = Date.now();
		const down = Number.isFinite(last) && last > 0 ? Math.max(0, now - last) : 0;
		if (down > 0) {
			for (const ticket of await this.tickets()) {
				if (!ticket.steps.some((s) => s.status === "running")) continue;
				await this.edit(ticket.id, (t) => {
					for (const step of t.steps) if (step.status === "running") step.pausedMs = (step.pausedMs ?? 0) + down;
					addEvent(t, { kind: "run", level: "warn", text: `The factory was off for ${duration(down)}, so the running step gets that time back` });
				});
			}
		}
		await this.heartbeat(file);
	}

	/** Write the heartbeat now, and keep it fresh while this factory runs. */
	private async heartbeat(file: string): Promise<void> {
		const beat = () => writeFile(file, String(Date.now())).catch(() => undefined);
		await beat();
		if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = setInterval(() => void beat(), 30_000);
		this.heartbeatTimer.unref();
	}

	/** Start the Sentry sync and the pickup loop once; after a restart the stored ones continue. */
	private async ensureLoops(sentry: ReturnType<typeof createSentrySync> | null, pickup: ReturnType<typeof createPickup> | null, baseWatch: ReturnType<typeof createBaseWatch> | null = null, triggers: ReturnType<typeof createTriggerSync> | null = null) {

		await this.root.commit(async (tx) => {
			const loops = await tx.doc(Loops);
			const live = async (id: number | null) => id !== null && (await tx.task(id as TaskId))?.state.status !== "terminal";
			const background = { ownership: { kind: "conversation" }, background: true } as const;
			if (sentry !== null && !(await live(loops.sentry))) loops.sentry = await tx.createTask(sentry, null, background);
			if (pickup !== null && !(await live(loops.pickup))) loops.pickup = await tx.createTask(pickup, null, background);
			if (baseWatch !== null && !(await live(loops.baseWatch))) loops.baseWatch = await tx.createTask(baseWatch, null, background);
			if (triggers !== null && !(await live(loops.triggers))) loops.triggers = await tx.createTask(triggers, null, background);

		}, context);
	}

	/** Start a ticket's pipeline, or return the one already running for it. */
	async start(ref: string, options: StartOptions = {}): Promise<{ ticketId: string; taskId: number; started: boolean }> {
		const ticketId = await this.deps.tracker.resolve(ref);
		// A ticket the factory has not run yet must exist in the tracker: no row for a typo.
		const known = await this.ticket(ticketId);
		let info: Awaited<ReturnType<Tracker["info"]>> | null = null;
		if (!known || known.created === 0) info = await this.deps.tracker.info(ticketId);
		const input: PipelineInput = {
			ticketId,
			gate: options.gate ?? this.deps.config.specGate,
			build: options.build ?? false,
			fresh: options.fresh ?? false,
		};
		const Pipeline = this.Pipeline;
		const result = await this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			if (ticket.taskId !== null && (await tx.task(ticket.taskId as TaskId))?.state.status !== "terminal") {
				return { ticketId, taskId: ticket.taskId, started: false };
			}
			// A ticket whose last run finished (its PR is in review) starts over.
			const run = ticket.state === "in_review" ? { ...input, fresh: true } : input;
			const taskId = await tx.createTask(Pipeline, run, { ownership: { kind: "conversation" }, background: true });
			const autoApprove = options.autoApprove ?? false;
			Object.assign(ticket, { taskId, state: "queued", phase: "queued", blocked: null, paused: null, gone: false, mode: input.build ? "build" : "full", autoApprove, pickModels: options.pickModels ?? false, modelsChosen: false, triageAutoAccept: options.yes === true || this.deps.config.triageAutoAccept });
			Object.assign(ticket, { taskId, state: "queued", phase: "queued", blocked: null, paused: null, gone: false, mode: input.build ? "build" : "full", autoApprove, pickModels: options.pickModels ?? false, modelsChosen: false });
			if (isGithubId(ticketId) && ticket.source?.kind !== "github") {
				const repo = this.deps.config.githubIssues.repo;
				ticket.source = { kind: "github", repo, number: githubNumber(ticketId), url: info?.url ?? `https://github.com/${repo}/issues/${githubNumber(ticketId)}` };
			}

			const gated = input.gate ? (autoApprove ? "spec, approved automatically" : "spec, then your approval") : "the whole pipeline";
			const how = [input.build ? "build of the approved spec" : gated, run.fresh ? "fresh" : ""].filter(Boolean).join(", ");
			addEvent(ticket, { kind: "run", phase: "start", text: `Run started: ${how}` });
			if (ticket.created === 0) ticket.created = Date.now();
			ticket.updated = Date.now();
			const index = await tx.doc(TicketIndex);
			const at = index.ids.indexOf(ticketId);
			if (at >= 0) index.ids.splice(at, 1);
			index.ids.unshift(ticketId);
			return { ticketId, taskId, started: true };
		}, context);
		const startedTicket = await this.ticket(ticketId);
		if (startedTicket !== undefined) await this.applyEventRules("issue.arrives", startedTicket);
		return result;
	}

	/** Accept a READY triage report: the spec starts (it does not approve the plan). */
	async acceptTriage(ref: string, by = "you"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		if (ticket.triage?.status !== "READY") throw new Error(`ticket ${ticketId} has no READY triage report to accept`);
		await this.edit(ticketId, (t) => {
			if (t.triage === null || t.triage === undefined) return;
			t.triage = { ...t.triage, accepted: { at: Date.now(), by } };
			addEvent(t, { kind: "triage", text: `Triage accepted by ${by}${t.type ? ` (${t.type})` : ""}: the spec starts` });
		});
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
	}

	/** Log and apply any lifecycle event rules matching this event (the default definition has none). */
	async applyEventRules(event: EventKind, ticket: Ticket, extra: RuleContext = {}) {
		const context: RuleContext = {
			source: ticket.source?.kind ?? "clickup",
			type: ticket.type ?? null,
			phase: ticket.phase,
			family: ticket.route?.family ?? null,
			consequence: ticket.route?.consequence ?? null,
			complexity: ticket.route?.complexity ?? null,
			...extra,
		};
		const decisions = evaluateRules(this.deps.config.lifecycle, event, context);
		for (const decision of decisions) {
			await this.edit(ticket.id, (t) => {
				addEvent(t, { kind: "rule", text: decision.text });
				const action = decision.rule.action;
				if (action.type === "notify" && action.message) addEvent(t, { kind: "rule", level: "warn", text: action.message });
				if (action.type === "move" && action.phase) addEvent(t, { kind: "rule", text: `Rule action: move card to ${action.phase}` });
				if (action.type === "start" && action.gate !== undefined) t.autoApprove = action.gate === false;
			});
			if (decision.rule.action.type === "accept" && ticket.triage?.status === "READY") {
				await this.acceptTriage(ticket.id, `rule ${decision.name}`).catch((e) => this.deps.log?.(`rule accept: ${e instanceof Error ? e.message : e}`));
			}
		}
		return decisions;
	}

	/** Run one scheduled trigger now (CLI, dashboard Run now, or the durable trigger loop). */
	async runTrigger(name: string, by = "trigger"): Promise<{ ticketId: string; url: string }> {
		const trigger = this.deps.config.triggers.triggers.find((t) => t.name === name);
		if (trigger === undefined) throw new Error(`no trigger "${name}" in ${this.deps.config.triggers.file || "TRIGGERS_FILE"}`);
		const now = Date.now();
		const day = dayKey(now);
		const state = (await this.harness.snapshot(TriggersDoc, context))?.runs[name];
		const count = state?.day === day ? state.count : 0;
		if (count >= trigger.maxPerDay) throw new Error(`trigger ${name} already reached maxPerDay=${trigger.maxPerDay} for ${day}`);
		const title = `[${name}] ${trigger.kind} sweep ${day}`;
		const markdown = [
			`# Trigger: ${name}`, "",
			`Kind: ${trigger.kind}`, `Day: ${day}`, "",
			trigger.prompt, "",
			...(trigger.skills.length > 0 ? [`Skills: ${trigger.skills.join(", ")}`, ""] : []),
			...(trigger.repo ? [`Repo: ${trigger.repo}`, ""] : []),
			...(trigger.base ? [`Base: ${trigger.base}`, ""] : []),
		].join("\n");
		const list = this.deps.config.clickup.listId || this.deps.config.clickup.sentryListId;
		const created = await this.deps.tracker.create(list, title, markdown, ["trigger", name]);
		const ticketId = await this.deps.tracker.resolve(created.id).catch(() => created.id);
		await this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			Object.assign(ticket, {
				id: ticketId, cid: ticketId, title, url: created.url, mode: "full", state: "queued", phase: "queued",
				type: trigger.kind, trigger: { name, kind: trigger.kind, budgetUsd: trigger.budgetUsd, hash: triggerPromptHash(trigger), skipGate: trigger.skipGate },
				budgetUsd: trigger.budgetUsd > 0 ? trigger.budgetUsd : ticket.budgetUsd,
				created: ticket.created || now, updated: now,
			});
			addEvent(ticket, { kind: "run", phase: "start", text: `Trigger ${name} started (${by}, ${trigger.kind})` });
			const index = await tx.doc(TicketIndex);
			if (!index.ids.includes(ticketId)) index.ids.unshift(ticketId);
		}, context);
		await this.start(ticketId, { gate: !trigger.skipGate, build: false, fresh: false });
		const prev = (await this.harness.snapshot(TriggersDoc, context))?.runs[name];
		await this.root.commit(async (tx) => {
			const doc = await tx.doc(TriggersDoc);
			const before = prev?.day === day ? prev : undefined;
			const slotDate = new Date(now);
			const slot = `${slotDate.getFullYear()}-${slotDate.getMonth() + 1}-${slotDate.getDate()} ${slotDate.getHours()}:${slotDate.getMinutes()}`;
			doc.runs[name] = {
				lastRunAt: now, lastSlot: slot, day,
				count: (before?.count ?? 0) + 1,
				ticketIds: [...(before?.ticketIds ?? []), ticketId],
				lastResult: `started ${ticketId}`, lastError: null,
			};
		}, context);
		return { ticketId, url: created.url };
	}

	/** One pass of the durable trigger loop: run every enabled trigger that is due and under its day cap. */
	async triggerTick(): Promise<void> {
		const now = Date.now();
		const day = dayKey(now);
		const triggers = this.deps.config.triggers.triggers.filter((t) => t.enabled);
		for (const trigger of triggers) {
			const doc = await this.harness.snapshot(TriggersDoc, context);
			const state = doc?.runs[trigger.name];
			if (!triggerDue(trigger, state, now)) continue;
			const count = state?.day === day ? state.count : 0;
			const slotDate = new Date(now);
			const slot = `${slotDate.getFullYear()}-${slotDate.getMonth() + 1}-${slotDate.getDate()} ${slotDate.getHours()}:${slotDate.getMinutes()}`;
			if (count >= trigger.maxPerDay) {
				await this.root.commit(async (tx) => {
					const doc = await tx.doc(TriggersDoc);
					const current = doc.runs[trigger.name];
					doc.runs[trigger.name] = { lastRunAt: current?.lastRunAt ?? 0, lastSlot: slot, day, count, ticketIds: current?.ticketIds ?? [], lastResult: `capped at ${trigger.maxPerDay} per day`, lastError: null };
				}, context);
				continue;
			}
			try {
				await this.runTrigger(trigger.name, "schedule");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.deps.log?.(`trigger ${trigger.name} failed: ${message}`);
				await this.root.commit(async (tx) => {
					const doc = await tx.doc(TriggersDoc);
					const current = doc.runs[trigger.name];
					doc.runs[trigger.name] = { lastRunAt: now, lastSlot: slot, day, count, ticketIds: current?.ticketIds ?? [], lastResult: current?.lastResult ?? "", lastError: message };
				}, context);
			}
		}
	}

	/** Read-only lifecycle view for the dashboard and ff doctor. */
	async lifecycleView() {
		const config = this.deps.config;
		const doc = await this.harness.snapshot(TriggersDoc, context);
		const stateOf = (name: string): TriggerRunState | null => doc?.runs[name] ?? null;
		return {
			source: config.lifecycle.source,
			phases: config.lifecycle.phases,
			outcomes: config.lifecycle.outcomes,
			rules: config.lifecycle.rules,
			triage: { enabled: config.triage, autoAccept: config.triageAutoAccept },
			triggers: config.triggers.triggers.map((t: Trigger) => ({ ...t, state: stateOf(t.name) })),
		};
	}

	/**
	 * A prompt ticket from the dashboard: text, optional title and attachments. The ticket runs
	 * factory-local (LOCAL-<n>); with createClickUp on, a ClickUp ticket is created as a mirror.
	 */
	async startPrompt(
		input: {
			text: string;
			title?: string;
			attachments?: readonly { name: string; mime?: string; contentBase64?: string; content?: string }[];
			createClickUp?: boolean;
			requester?: string;
		},
		options: StartOptions = {},
	): Promise<{ ticketId: string; taskId: number; started: boolean }> {
		const { config } = this.deps;
		const text = input.text.trim();
		if (text === "") throw new Error("prompt text is required");
		if (text.length > 20_000) throw new Error("prompt text is too long (20,000 characters max)");
		const ids = (await this.tickets()).map((t) => Number(/^LOCAL-(\d+)$/.exec(t.id)?.[1] ?? 0));
		const id = localIdOf(Math.max(0, ...ids) + 1);
		const run = join(config.runsDir, id);
		await mkdir(join(run, "attachments"), { recursive: true });
		const title = (input.title ?? "").trim() || text.split("\n")[0]!.trim().slice(0, 80) || "Prompt ticket";
		const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;
		const TEXT_EXT = /\.(?:txt|md|markdown|json|csv|log|ya?ml|xml|html?)$/i;
		const attachments: TicketAttachment[] = [];
		const seen = new Set<string>();
		let total = 0;
		for (const [index, raw] of (input.attachments ?? []).entries()) {
			let name = (raw.name ?? "").replace(/^.*[\\/]/, "").replace(/[^A-Za-z0-9._-]+/g, "_");
			if (name === "" || name === "." || name === "..") name = `attachment-${index + 1}`;
			const base = name;
			for (let n = 2; seen.has(name); n++) name = `${base}-${n}`;
			seen.add(name);
			const data = typeof raw.contentBase64 === "string" ? Buffer.from(raw.contentBase64, "base64") : Buffer.from(raw.content ?? "", "utf8");
			total += data.byteLength;
			if (data.byteLength > 8 * 1024 * 1024 || total > 8 * 1024 * 1024) throw new Error("attachments are too large (8 MiB total max)");
			const mime = (raw.mime ?? "").trim();
			const kind: TicketAttachment["kind"] = mime.startsWith("image/") || IMAGE_EXT.test(name) ? "image" : mime.startsWith("text/") || TEXT_EXT.test(name) ? "text" : "file";
			await writeFile(join(run, "attachments", name), data);
			attachments.push({ name, path: `attachments/${name}`, kind, ...(mime !== "" ? { mime } : {}), size: data.byteLength });
		}
		const requester = (input.requester ?? "").trim() || config.clickup.userId || "";
		const prompt: LocalPrompt = { id, title, text, requester, attachments, created: Date.now(), status: "to do" };
		let mirror: { id: string; url: string } | null = null;
		if (input.createClickUp === true) {
			const markdown = [`# ${title}`, "", text, "", ...attachments.map((a) => `- Attachment: ${a.name} (${a.kind}, ${a.size} bytes)`), ""].join("\n");
			const list = config.clickup.sentryListId || config.clickup.listId;
			mirror = await this.deps.tracker.create(list, title, markdown, ["prompt"]);
			Object.assign(prompt, { clickupId: mirror.id, clickupUrl: mirror.url });
		}
		await writeLocalPrompt(config, prompt);
		await this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, id, id)) as Ticket;
			Object.assign(ticket, {
				id, cid: id, title, url: `local://${id}`, mode: "full", state: "queued", phase: "queued",
				source: { kind: "prompt", ...(requester ? { requester } : {}), ...(mirror ? { clickupId: mirror.id, clickupUrl: mirror.url } : {}) },
				attachments, requester, created: Date.now(), updated: Date.now(),
			});
			if (mirror) addEvent(ticket, { kind: "tracker", text: `Also created ClickUp ticket: ${mirror.url}` });
			const index = await tx.doc(TicketIndex);
			if (!index.ids.includes(id)) index.ids.unshift(id);
		}, context);
		return this.start(id, options);
	}

	/** Open GitHub issues for intake, each with the factory ticket that already runs it (or null). */
	async githubIssues(mine = false): Promise<(Awaited<ReturnType<NonNullable<Tracker["githubIssues"]>>>[number] & { factory: Ticket | null })[]> {
		const list = (await this.deps.tracker.githubIssues?.(mine)) ?? [];
		const out = [];
		for (const issue of list) out.push({ ...issue, factory: (await this.ticket(issue.id)) ?? null });
		return out;
	}

	/** Approve the spec of a ticket waiting at the gate. A note goes to the coder (and to the ticket). */
	async approve(ref: string, note = "", actor = "local"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const before = await this.ticket(ticketId);
		if (before === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		if (note.trim() !== "") await this.deps.tracker.comment(ticketId, `Approved: ${note.trim()}`);
		await this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			ticket.approved = { at: Date.now(), note: note.trim() };
			ticket.updated = Date.now();
			addEvent(ticket, { kind: "gate", actor, text: `Spec approved by ${actor}${note.trim() ? `, with a note for the coder: ${note.trim().slice(0, 200)}` : ""}` });
			await addDecision(tx, { ticket: ticketId, run: ticket.run, step: null, phase: "gate", actor: actor === "local" ? "you" : actor, kind: "approve", decision: "approved", summary: `Spec approved${note.trim() ? ` with note: ${note.trim().slice(0, 400)}` : ""}`, evidence: { file: "spec.md" } });
		}, context);
		this.wake(ticketId); // the gate sees it now, not at its next poll
		await this.recordAudit(actor, "ticket.approve", ticketId);
		await this.deps.tracker.setStatus(ticketId, this.deps.config.statuses.approved).catch(() => undefined);
		const after = (await this.ticket(ticketId))!;
		// An approval for a ticket that is not waiting (its run ended at the gate earlier): build it now.
		if (after.taskId === null || (await this.harness.getTask(after.taskId as TaskId, context))?.state.status === "terminal") {
			await this.start(ticketId, { build: true, gate: false });
		}
		return (await this.ticket(ticketId))!;
	}

	/**
	 * Turn auto-approve on or off for a running ticket. On, the gate approves the spec and plan itself
	 * (after any change you asked for), so the run continues to the PR; a ticket waiting there goes on now.
	 */
	async setAutoApprove(ref: string, on: boolean, actor = "local"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (!(await this.live(ticket))) throw new Error(`ticket ${ref} is not running`);
		await this.edit(ticketId, (t) => {
			t.autoApprove = on;
			addEvent(t, { kind: "gate", actor, text: on ? `Auto-approve on by ${actor}: the spec and plan are approved without you` : `Auto-approve off by ${actor}: the build waits for your approval` });
		}, { actor: actor === "local" ? "you" : actor, kind: "rule", step: null, decision: on ? "auto-approve-on" : "auto-approve-off", summary: on ? "Auto-approve on" : "Auto-approve off", evidence: {} });
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
	}

	/** The model lanes, the roles, and each model pi-ai knows with whether its provider has a login. */
	async lanesView() {
		const { models, lanes } = this.deps;
		const login = new Map<string, boolean>();
		const catalog = [];
		for (const m of models.getModels()) {
			if (!login.has(m.provider)) login.set(m.provider, (await models.getAuth(m.provider)) !== undefined);
			catalog.push({ id: `${m.provider}/${m.id}`, name: m.name, login: login.get(m.provider)!, images: Array.isArray(m.input) && m.input.includes("image") });
		}
		return { lanes: lanes.lanes, aliases: lanes.aliases, roles: roles(lanes), catalog };
	}

	/**
	 * Settings: put `model` first in the role's chain for every ticket, from the next step on. `model`
	 * null: the role goes back to `resetTo`'s lane. Saved to LANES_FILE.
	 */
	async setLaneModel(role: string, model: string | null, resetTo?: string, actor = "local") {
		const { lanes } = this.deps;
		if (!roles(lanes).includes(role)) throw new Error(`no role "${role}"`);
		if (model !== null) this.knownModel(model);
		const before = chain(lanes, role).map(modelName)[0] ?? "none";
		const next = setModel(lanes, role, model, resetTo);
		if (this.deps.lanesFile) await saveLanes(this.deps.lanesFile, next);
		Object.assign(lanes, next);
		this.deps.log?.(`settings: ${role} ${before} -> ${model ?? `same as ${resetTo}`}`);
		await this.recordAudit(actor, "settings.lane", `${role} ${before} -> ${model ?? `same as ${resetTo}`}`);
		await this.root.commit(async (tx) => {
			await addDecision(tx, { ticket: null, run: null, step: null, phase: null, actor: actor === "local" ? "you" : actor, kind: "model", decision: model ?? `same as ${resetTo}`, summary: `Settings: ${role} ${before} -> ${model ?? `same as ${resetTo}`}`, evidence: { file: "durable/lanes.json" }, model });
		}, context);
		return this.lanesView();
	}

	/** A ticket's models: Jev's routing, your choices, and the model each role starts on. */
	async ticketModels(ref: string) {
		const ticket = await this.ticket(await this.deps.tracker.resolve(ref));
		if (ticket === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		const planned = await plannedModels({ lanes: this.deps.lanes, models: this.deps.models, overrides: ticket.models, start: ticket.route?.start ?? 0 });
		return { route: ticket.route ?? null, overrides: ticket.models ?? {}, pickModels: ticket.pickModels === true, chosen: ticket.modelsChosen === true, planned };
	}

	/** Your model for one role of a ticket (null: back to the default), or confirm the models so the run goes on. */
	async setTicketModels(ref: string, change: { role?: string; model?: string | null; confirm?: boolean }, actor = "local") {
		const ticketId = await this.deps.tracker.resolve(ref);
		if ((await this.ticket(ticketId)) === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		const { role, model, confirm } = change;
		if (role !== undefined && !roles(this.deps.lanes).includes(role)) throw new Error(`no role "${role}"`);
		if (typeof model === "string") this.knownModel(model);
		await this.edit(ticketId, (t) => {
			if (role !== undefined) {
				const own = { ...(t.models ?? {}) };
				if (typeof model === "string") own[role] = model;
				else delete own[role];
				t.models = own;
				addEvent(t, { kind: "models", actor, text: typeof model === "string" ? `${actor} set ${role} to ${model}` : `${actor} put ${role} back on its default model` });
			}
			if (confirm === true && t.modelsChosen !== true) {
				t.modelsChosen = true;
				addEvent(t, { kind: "models", text: "Models confirmed" });
			}
		}, role !== undefined
			? { actor: "you", kind: "model", step: null, decision: typeof model === "string" ? `${role}=${model}` : `${role}=default`, summary: typeof model === "string" ? `Ticket model for ${role}: ${model}` : `${role} back to its default model`, evidence: {}, model: typeof model === "string" ? model : null }
			: { actor: "you", kind: "model", step: null, decision: "confirmed", summary: "Ticket models confirmed", evidence: {} });
		this.wake(ticketId);
		return this.ticketModels(ticketId);
	}

	private knownModel(model: string) {
		const ref = parseModel(model);
		if (ref === null || this.deps.models.getModel(ref.provider, ref.modelId) === undefined) throw new Error(`unknown model "${model}"`);
	}

	/** Stop a ticket: its pipeline and its running step are aborted; the worktree and branch stay. */
	async stop(ref: string, actor = "local"): Promise<void> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket?.taskId == null) throw new Error(`ticket ${ref} is not running`);
		await this.harness.abortTask(ticket.taskId as TaskId, context);
		await this.edit(ticketId, (t) => {
			if (t.pair) addEvent(t, { kind: "pair", actor, text: `Pair mode closed by ${actor} (stop)` });
			t.pair = null;
			addEvent(t, { kind: "control", actor, text: `Stopped by ${actor}` });
		});
		await this.recordAudit(actor, "ticket.stop", ticketId);
	}

	/** A message from you into the ticket's running agent step, placed after its current tool round. */
	async steer(ref: string, text: string, actor = "local"): Promise<{ step: string }> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		const step = ticket?.steps.findLast((s) => s.status === "running");
		if (step === undefined) throw new Error(`no agent step of ${ref} is running`);
		const conversation = await this.harness.conversation(step.conversationId as ConversationId, context);
		if (conversation === undefined) throw new Error(`the conversation of ${step.name} is gone`);
		await conversation.submit({ type: "input", content: `${STEER_PREFIX}\n\n${text.trim()}`, whenBusy: "steer" }, context);
		await this.edit(ticketId, (t) => {
			addEvent(t, { kind: "control", step: step.name, actor, text: `Steer from ${actor} sent to ${step.name}: ${text.trim().slice(0, 300)}` });
			if (t.route) {
				const r = escalateRoute({ tier: t.route.tier ?? "low", taskType: (t.route.taskType ?? "coding") as TaskType, complexity: t.route.complexity ?? 1, start: t.route.start, reason: "" }, "steer");
				t.route = { ...t.route, start: r.start, tier: r.tier, reason: r.reason };
				addEvent(t, { kind: "models", text: `Route re-escalated on steer: ${r.tier} tier` });
			}
		}, { actor: actor === "local" ? "you" : actor, kind: "steer", step: step.name, decision: step.name, summary: text.trim().slice(0, 1000), evidence: {} });
		await this.recordAudit(actor, "ticket.steer", `${ticketId}: ${text.trim().slice(0, 200)}`);
		return { step: step.name };
	}

	/**
	 * Ask for a change to the spec or the plan while the ticket waits for your approval. The agent that
	 * wrote the file makes it (a spec change then goes to the planner); the gate takes them in order.
	 */
	async revise(ref: string, input: { file: string; quote: string; comment: string }): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket?.state !== "waiting_approval" || !(await this.live(ticket))) throw new Error(`ticket ${ref} is not waiting for your approval`);
		if (input.file !== "spec.md" && input.file !== "plan.md") throw new Error("only spec.md and plan.md can be changed this way");
		const comment = input.comment.trim();
		if (comment === "") throw new Error("say what to change");
		await this.edit(ticketId, (t) => {
			t.revisions ??= [];
			const revisions = t.revisions;
			revisions.push({ id: String(revisions.length + 1), file: input.file as "spec.md" | "plan.md", quote: input.quote.slice(0, 4000), comment: comment.slice(0, 4000), status: "queued", at: Date.now(), ended: null, error: null });
			addEvent(t, { kind: "gate", text: `Change asked on ${input.file}: ${comment.slice(0, 200)}` });
			if (t.route) {
				const r = escalateRoute({ tier: t.route.tier ?? "low", taskType: (t.route.taskType ?? "coding") as TaskType, complexity: t.route.complexity ?? 1, start: t.route.start, reason: "" }, "revision");
				t.route = { ...t.route, start: r.start, tier: r.tier, reason: r.reason };
				addEvent(t, { kind: "models", text: `Route re-escalated on a revision: ${r.tier} tier` });
			}
		}, { actor: "you", kind: "revise", step: null, phase: "gate", decision: input.file, summary: comment.slice(0, 1000), evidence: { file: input.file } });
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
	}

	/**
	 * Take a ticket that is not running off the runs list, and delete the worktree the factory made for
	 * it (and its sandbox container). Nothing else: the tracker's ticket, the branch (with its commits)
	 * and the run folder stay, so running it again attaches the branch to a new worktree.
	 */
	async forget(ref: string): Promise<{ worktree: string | null }> {
		const ticketId = await this.deps.tracker.resolve(ref).catch(() => ref);
		const ticket = await this.ticket(ticketId);
		if (await this.live(ticket)) throw new Error(`ticket ${ref} is running: stop it first`);
		const { config } = this.deps;
		// Only a worktree the factory made: inside its worktrees folder.
		const worktree = ticket?.worktree && ticket.worktree.startsWith(config.treesDir + sep) && (await stat(ticket.worktree).then(() => true, () => false)) ? ticket.worktree : null;
		if (worktree !== null) await this.removeTicketTrees(worktree);
		const name = ticket ? containerName(config, ticket.cid) : null;
		if (name !== null) await removeContainer(name);
		if (ticket !== undefined) await removeEgress(config, ticket.cid);
		await this.root.commit(async (tx) => {
			releaseClaims(tx, await tx.doc(ClaimsDoc), ticketId);
			const index = await tx.doc(TicketIndex);
			index.ids = index.ids.filter((x) => x !== ticketId);
			if (ticket === undefined) return;
			const doc = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			addEvent(doc, { kind: "control", text: `Removed from the runs list${worktree ? `; its worktree was deleted (branch ${doc.branch} kept)` : ""}` });
		}, context);
		return { worktree };
	}

	/** A ticket's worktree and its backend worktrees (BACKEND_REPOS). */
	private async removeTicketTrees(worktree: string): Promise<void> {
		const { config } = this.deps;
		await removeWorktree(config.repo, worktree);
		for (const b of config.backends) await removeBackendTree(backendCache(config.dataDir, b.name), backendTree(worktree, b.name));
		await rm(backendsDir(worktree), { recursive: true, force: true });
	}

	/** Change a ticket's document (from outside its pipeline), optionally with a decision in the same commit. */
	private edit(ticketId: string, change: (ticket: Ticket) => void, decision?: Omit<DecisionInput, "ticket" | "run" | "phase" | "at" | "id"> & { run?: string | null; phase?: string | null }): Promise<void> {
		return this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			change(ticket);
			ticket.updated = Date.now();
			if (decision !== undefined) {
				const { run, phase, ...rest } = decision;
				await addDecision(tx, { ticket: ticketId, run: run ?? ticket.run, phase: phase ?? ticket.phase, ...rest });
			}
		}, context);
	}

	private async live(ticket: Ticket | undefined): Promise<boolean> {
		return ticket?.taskId != null && (await this.harness.getTask(ticket.taskId as TaskId, context))?.state.status !== "terminal";
	}

	/**
	 * Pause a running ticket: its pipeline holds before its next phase, and its running step's next
	 * model request waits (the step's current request and tool call finish). Nothing is lost; continue
	 * with resume().
	 */
	async pause(ref: string, reason = "you", actor = "you"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (!(await this.live(ticket))) throw new Error(`ticket ${ref} is not running`);
		if (ticket!.paused === null || ticket!.paused === undefined) {
			await this.edit(ticketId, (t) => {
				t.paused = { at: Date.now(), reason };
				const step = t.steps.findLast((s) => s.status === "running");
				const where = step ? `; ${step.name} finishes its current request, then waits` : "";
				addEvent(t, { kind: reason === BUDGET ? "budget" : "control", level: "warn", actor, text: reason === BUDGET ? `Paused: ${this.throttle.budgetText()}${where}` : `Paused by ${reason}${where}` });
			}, { actor: reason === "you" ? "you" : "factory", kind: "pause", step: ticket!.steps.findLast((s) => s.status === "running")?.name ?? null, decision: reason, summary: `Paused by ${reason}${reason === BUDGET ? `: ${this.throttle.budgetText()}` : ""}`, evidence: {} });
		}
		return (await this.ticket(ticketId))!;
	}

	/** Continue a paused ticket where it held. A ticket paused for the budget waits for the budget. */
	async resume(ref: string, by = "you", actor?: string): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (!ticket?.paused) throw new Error(`ticket ${ref} is not paused`);
		if (this.throttle.budgetReached()) throw new Error(`${this.throttle.budgetText()}: raise DAILY_BUDGET_USD (and restart) or wait until tomorrow`);
		await this.edit(ticketId, (t) => {
			if (!t.paused) return;
			const held = Date.now() - t.paused.at;
			const step = t.steps.findLast((s) => s.status === "running");
			if (step) step.pausedMs = (step.pausedMs ?? 0) + held;
			addEvent(t, { kind: t.paused.reason === BUDGET ? "budget" : "control", actor: actor ?? by, text: `Continued by ${by} after ${duration(held)}` });
			t.paused = null;
		}, { actor: by === "you" ? "you" : "factory", kind: "resume", step: null, decision: "resumed", summary: `Continued by ${by}`, evidence: {} });
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
	}

	/** Append one json line to state/audit.jsonl (who did what, for multiplayer review). */
	async recordAudit(actor: string, action: string, detail: string): Promise<void> {
		await mkdir(this.deps.config.stateDir, { recursive: true });
		await appendFile(join(this.deps.config.stateDir, "audit.jsonl"), `${JSON.stringify({ at: Date.now(), actor, action, detail })}\n`);
	}

	/**
	 * Answer structured questions on a blocked or waiting ticket. Validates against questions, writes
	 * RUN_DIR/answers.json and answers.md, records the answers on the ticket (locked after submit),
	 * audits who answered, and wakes the waiting ticket so the answers reach the next prompt.
	 */
	async answer(ref: string, input: readonly AnswerInput[], actor = "local"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		const questions = ticket.questions ?? [];
		if (questions.length === 0) throw new Error(`ticket ${ref} has no structured questions`);
		const result = validateAnswers(questions, input, ticket.answers ?? [], actor);
		if (!result.ok) throw new Error(result.faults.join("; "));
		if (ticket.run === null) throw new Error(`ticket ${ref} has no run folder`);
		await mkdir(ticket.run, { recursive: true });
		const answers = [...(ticket.answers ?? []), ...result.answers];
		await writeFile(join(ticket.run, "answers.json"), `${JSON.stringify(answers, null, "\t")}\n`);
		await writeFile(join(ticket.run, "answers.md"), answersMarkdown(questions, answers));
		await this.edit(ticketId, (t) => {
			t.answers = answers;
			addEvent(t, { kind: "answer", actor, text: `${actor} answered ${result.answers.map((a) => `${a.id}=${a.key ?? a.text ?? ""}`).join(", ")}` });
		});
		await this.recordAudit(actor, "ticket.answer", `${ticketId}: ${result.answers.map((a) => `${a.id}=${a.key ?? a.text ?? ""}`).join(", ")}`);
		const after = (await this.ticket(ticketId))!;
		// Wake the waiting ticket: resume when paused, otherwise run the spec again with the answers in the prompt.
		if (after.paused) await this.resume(ticketId, `answer from ${actor}`, actor);
		else if (after.state === "blocked" && after.phase === "spec" && after.taskId !== null && (await this.harness.getTask(after.taskId as TaskId, context))?.state.status === "terminal") {
			await this.start(ticketId, { gate: true });
		}
		return (await this.ticket(ticketId))!;
	}

	/** Pair mode view: the ticket's worktree and run folder only, with the visitor and expiry time. */
	async pairWorkspace(ref: string): Promise<{ ticketId: string; worktree: string; run: string; by: string; at: number; expiresAt: number; note: string }> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket?.pair == null || ticket.worktree === null || ticket.run === null) throw new Error(`ticket ${ref} has no open pair workspace`);
		return {
			ticketId, worktree: ticket.worktree, run: ticket.run, by: ticket.pair.by, at: ticket.pair.at,
			expiresAt: ticket.pair.lastSeen + this.deps.config.pairTimeoutMin * 60_000,
			note: "Workspace is this ticket's worktree and run folder only. No factory keys or state files. One visitor.",
		};
	}

	/** Start pair mode: pause the ticket at the next safe point, keep the step conversation, open the workspace. */
	async pairStart(ref: string, actor = "local"): Promise<ReturnType<Factory["pairWorkspace"]> extends Promise<infer T> ? T : never> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		if (ticket.worktree === null || ticket.run === null) throw new Error(`ticket ${ref} has no worktree yet`);
		if (ticket.pair) throw new Error(`ticket ${ref} already has a pair visitor (${ticket.pair.by})`);
		if (ticket.paused === null && (await this.live(ticket))) await this.pause(ticketId, "pair mode", actor);
		const now = Date.now();
		await this.edit(ticketId, (t) => {
			t.pair = { at: now, by: actor, lastSeen: now };
			addEvent(t, { kind: "pair", actor, text: `${actor} opened pair mode on ${ticket.worktree} (run ${ticket.run}); timeout ${this.deps.config.pairTimeoutMin}m` });
		});
		await this.recordAudit(actor, "pair.start", ticketId);
		return this.pairWorkspace(ticketId);
	}

	/** Touch the pair workspace so an active visitor is not timed out. */
	async pairTouch(ref: string): Promise<void> {
		const ticketId = await this.deps.tracker.resolve(ref);
		await this.edit(ticketId, (t) => { if (t.pair) t.pair.lastSeen = Date.now(); });
	}

	/** Hand back from pair mode: write RUN_DIR/handoff-N.md with diff, files and note, push safely, resume and tell the agent. */
	async pairHandback(ref: string, input: { note?: string }, actor = "local"): Promise<{ handoff: string; files: string[]; resumed: boolean }> {
		const { config } = this.deps;
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket?.pair == null) throw new Error(`ticket ${ref} has no open pair workspace`);
		if (ticket.pair.by !== actor) throw new Error(`ticket ${ref} pair workspace belongs to ${ticket.pair.by}`);
		if (ticket.worktree === null || ticket.run === null) throw new Error(`ticket ${ref} has no worktree`);
		const worktree = ticket.worktree;
		const run = ticket.run;
		const branch = ticket.branch;
		const files = (await git(worktree, "status", "--porcelain")).stdout.split("\n").map((l) => l.slice(3).trim()).filter((l) => l !== "");
		const diff = redact((await git(worktree, "diff", "HEAD")).stdout).text.slice(0, 100_000);
		const n = (ticket.pairHandoffs ?? 0) + 1;
		const file = join(run, `handoff-${n}.md`);
		const note = (input.note ?? "").trim();
		await writeFile(file, `# Handoff ${n}\n\nBy: ${actor}\nAt: ${new Date().toISOString()}\n\n## Note\n${note === "" ? "(no note)" : note}\n\n## Files changed\n${files.length === 0 ? "(none)" : files.map((f) => `- ${f}`).join("\n")}\n\n## Diff\n\`\`\`diff\n${diff}\n\`\`\`\n`);
		// If the person committed, verify the branch before the factory pushes it (no force).
		let pushed = false;
		if (branch !== null) {
			await git(worktree, "fetch", "-q", "origin", branch).catch(() => undefined);
			const ahead = Number((await git(worktree, "rev-list", "--count", `origin/${branch}..HEAD`)).stdout.trim() || "0");
			if (ahead > 0) {
				let verifyOk = true;
				if (config.verifyCmd !== "") {
					const env = (this.deps.envFor ?? (config.sandbox === "docker" ? dockerEnv : nodeEnvWith(config.indexDir)))({
						worktree, run, cell: cellEnv({ cid: ticket.cid, slot: ticket.slot ?? 0, hooksDir: join(run, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity: await gitIdentity(config.repo) }),
						container: containerName(config, ticket.cid),
					});
					const out = await env.exec(config.verifyCmd, { cwd: worktree, timeout: Math.max(1, Math.round(config.agentTimeoutMs / 1000)) }, context).catch(() => null);
					verifyOk = out !== null && out.ok && out.value.exitCode === 0;
				}
				if (verifyOk) {
					await git(worktree, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
					pushed = true;
				} else await this.edit(ticketId, (t) => addEvent(t, { kind: "pair", level: "error", actor, text: "Human commits were not pushed: VERIFY_CMD failed after pair handback" }));
			}
		}
		let resumed = false;
		if (ticket.paused !== null && !this.throttle.budgetReached()) {
			await this.resume(ticketId, `handback by ${actor}`, actor).then(() => { resumed = true; }, () => undefined);
		}
		// Send the handoff into the step conversation so the agent continues with the human changes.
		const step = ticket.steps.findLast((s) => s.conversationId !== undefined);
		if (step !== undefined) {
			const handle = await this.harness.conversation(step.conversationId as ConversationId, context).catch(() => undefined);
			if (handle !== undefined) {
				await handle.submit({ type: "input", whenBusy: "steer", content: `Pair handback from ${actor}. Read RUN_DIR/handoff-${n}.md and continue with the human's changes.${note === "" ? "" : ` Note: ${note}`}${pushed ? " Their commits were verified and pushed." : ""}`, requestId: `handback:${ticketId}:${n}` }, context).catch(() => undefined);
			}
		}
		await this.edit(ticketId, (t) => {
			const old = t.pair;
			t.pair = null;
			t.pairHandoffs = n;
			addEvent(t, { kind: "pair", actor, text: `${actor} handed back pair mode after ${duration(Date.now() - (old?.at ?? Date.now()))}: ${files.length} file(s), handoff-${n}.md${pushed ? ", commits pushed" : ""}${resumed ? ", ticket resumed" : ""}` });
		});
		await this.recordAudit(actor, "pair.handback", `${ticketId}: ${files.length} file(s), handoff-${n}.md`);
		return { handoff: file, files, resumed };
	}

	/** End pair mode without handback (visitor leaves or admin closes). */
	async pairEnd(ref: string, actor = "local"): Promise<void> {
		const ticketId = await this.deps.tracker.resolve(ref);
		await this.edit(ticketId, (t) => {
			if (!t.pair) return;
			addEvent(t, { kind: "pair", actor, text: `${actor} ended pair mode (${t.pair.by}) after ${duration(Date.now() - t.pair.at)}` });
			t.pair = null;
		});
		await this.recordAudit(actor, "pair.end", ticketId);
	}

	/** Close pair workspaces idle past PAIR_TIMEOUT_MIN. Returns the ticket ids closed. */
	async checkPairTimeouts(now = Date.now()): Promise<string[]> {
		const limit = this.deps.config.pairTimeoutMin * 60_000;
		const closed: string[] = [];
		for (const ticket of await this.tickets()) {
			if (!ticket.pair || now - ticket.pair.lastSeen <= limit) continue;
			await this.edit(ticket.id, (t) => {
				if (!t.pair || now - t.pair.lastSeen <= limit) return;
				addEvent(t, { kind: "pair", level: "warn", text: `Pair mode closed after ${this.deps.config.pairTimeoutMin}m idle (${t.pair.by})` });
				t.pair = null;
			});
			await this.recordAudit("factory", "pair.timeout", ticket.id);
			closed.push(ticket.id);
		}
		return closed;
	}

	/**
	 * Build and store the factory digest for a period and audience. Only merged/closed work (plus
	 * blocked/needs-decision items) in the period is included; empty periods write nothing; a repeated
	 * run for the same period returns the stored message id (idempotent).
	 */
	async runDigest(input: { from: string; to: string; audience?: Audience; includeHighlights?: boolean; now?: number }): Promise<{ created: boolean; empty: boolean; duplicate: boolean; path: string | null; messageId: string | null; digest: Digest }> {
		const { config } = this.deps;
		const audience = input.audience ?? "engineering";
		const now = input.now ?? Date.now();
		const fromMs = Number.isFinite(Date.parse(input.from)) ? Date.parse(input.from) : now - 86_400_000;
		const toMs = Number.isFinite(Date.parse(input.to)) ? Date.parse(input.to) + 86_400_000 - 1 : now;
		const tickets = await this.tickets();
		const rows: DigestTicket[] = [];
		for (const t of tickets) {
			if (t.run === null) continue;
			const merged = t.human?.state === "MERGED" || t.human?.state === "CLOSED";
			const inPeriod = merged ? (t.human!.at >= fromMs && t.human!.at <= toMs) : (t.updated >= fromMs && t.updated <= toMs);
			if (!inPeriod) continue;
			const needsDecision = t.state === "waiting_approval" || (t.state === "blocked" && (t.specStatus === "NEEDS_INPUT" || (t.questions ?? []).length > 0));
			const blocked = t.state === "blocked" && !needsDecision;
			if (!merged && !needsDecision && !blocked && !(input.includeHighlights === true && t.state === "in_review")) continue;
			const body = await readFile(join(t.run, "pr-body.md"), "utf8").catch(() => "");
			const docs = await readFile(join(t.run, "docs.md"), "utf8").catch(() => "");
			const summary = body.split(/(?:^|\n)## Summary\r?\n/)[1]?.split(/\n## /)[0]?.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")) ?? [];
			const docsLines = docs.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")).slice(0, 5);
			const lastStep = t.steps.at(-1);
			rows.push({
				id: t.id, cid: t.cid, title: redact(t.title).text, url: t.url, pr: t.pr, state: t.state,
				humanState: t.human?.state ?? null, at: t.updated,
				risk: null, summary: summary.map((l) => redact(l).text), docs: docsLines.map((l) => redact(l).text),
				judgeScore: t.judge?.score ?? null, reviewPass: t.reviews.length > 0 && t.reviews.at(-1)?.verdict === "PASS",
				blocked: t.blocked === null ? null : redact(t.blocked).text, needsDecision, spendUsd: lastStep?.usage?.cost ?? 0,
			});
		}
		const digest = buildDigest({ from: input.from, to: input.to, audience, tickets: rows, now });
		const empty = digest.sections.shipped.length === 0 && digest.sections.docs.length === 0 && digest.sections.needsDecision.length === 0 && digest.sections.blocked.length === 0;
		const dir = join(config.stateDir, "digests");
		if (empty) return { created: false, empty: true, duplicate: false, path: null, messageId: null, digest };
		await mkdir(dir, { recursive: true });
		const base = join(dir, digest.periodKey);
		const metaFile = `${base}.json`;
		const existing = await readFile(metaFile, "utf8").then((t) => JSON.parse(t) as { messageId: string; hash: string }, () => null);
		if (existing !== null) return { created: false, empty: false, duplicate: true, path: `${base}.md`, messageId: existing.messageId, digest };
		await writeFile(`${base}.md`, digest.markdown);
		const messageId = `${digest.periodKey}-${digest.hash}`;
		await writeFile(metaFile, `${JSON.stringify({ messageId, hash: digest.hash, from: input.from, to: input.to, audience, createdAt: now, message: `Digest ${input.from} to ${input.to} (${audience})` }, null, "\t")}\n`);
		await this.recordAudit("factory", "digest.create", digest.periodKey);
		return { created: true, empty: false, duplicate: false, path: `${base}.md`, messageId, digest };

	}
	/** The Work board payload: grouped columns from pipeline phases plus PR review cards. */
	async board(): Promise<BoardPayload> {
		const tickets = await this.tickets();
		const prs = Object.values((await this.harness.snapshot(BoardPrsDoc, context))?.items ?? {});
		return buildBoard({ tickets, prs, phases: PHASES });
	}

	/**
	 * Sync open PRs for REPO and backend repos into BoardPrsDoc; upsert one review card per PR keyed
	 * by repo and number, link it to the ticket whose PR URL or branch matches, keep review state on a
	 * new head SHA (needs re-review), and mark merged/closed cards and their linked tickets.
	 */
	async syncBoardPrs(): Promise<{ upserted: number; prs: number }> {
		const { config, gitHost } = this.deps;
		if (gitHost.listOpen === undefined) return { upserted: 0, prs: 0 };
		const targets: (string | undefined)[] = [undefined];
		for (const b of config.backends) {
			const slug = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(b.url)?.[1];
			if (slug && !targets.includes(slug)) targets.push(slug);
		}
		const open: OpenPull[] = [];
		for (const repo of targets) {
			for (const pr of await gitHost.listOpen(config.repo, repo ? { repo } : {}).catch(() => [] as OpenPull[])) {
				if (!open.some((p) => p.url === pr.url)) open.push(pr);
			}
		}
		const tickets = await this.tickets();
		const seen = new Set<string>();
		let upserted = 0;
		await this.root.commit(async (tx) => {
			const doc = await tx.doc(BoardPrsDoc);
			const now = Date.now();
			for (const pr of open) {
				const repo = pr.repo || (/github\.com[/:]([^/]+\/[^/]+?)\/pull\//.exec(pr.url)?.[1] ?? "repo");
				const key = `${repo}#${pr.number}`;
				seen.add(key);
				const checks = await gitHost.checks?.(config.repo, pr.url).catch(() => []) ?? [];
				const counts = { pass: 0, fail: 0, pending: 0, skipping: 0 };
				for (const c of checks) counts[c.bucket] += 1;
				const linked = tickets.find((t) => t.pr === pr.url || (t.branch !== null && t.branch === pr.branch)) ?? null;
				const old = doc.items[key];
				const headChanged = old !== undefined && old.reviewedSha !== null && old.headSha !== pr.headSha;
				const reviewState: BoardPr["reviewState"] = old === undefined
					? pr.reviewDecision === "APPROVED" ? "approved" : pr.reviewDecision === "CHANGES_REQUESTED" ? "changes_requested" : "needs_review"
					: headChanged ? "needs_review"
					: old.reviewState === "reviewing" && old.headSha === pr.headSha ? "reviewing"
					: old.reviewState === "needs_review" && pr.reviewDecision === "APPROVED" ? "approved"
					: old.reviewState;
				const item: BoardPr = {
					key, repo, number: pr.number, url: pr.url, title: pr.title, author: pr.author ?? "unknown", branch: pr.branch, base: pr.base,
					headSha: pr.headSha ?? "", linkedTicket: linked?.id ?? old?.linkedTicket ?? null, age: pr.age ?? Date.now(), state: "open",
					reviewState, reviewedSha: old?.reviewedSha ?? null, lastVerdict: old?.lastVerdict ?? null, rounds: old?.rounds ?? 0,
					spentUsd: old?.spentUsd ?? 0, checks: counts, conversationId: old?.conversationId ?? null, updated: now,
				};
				if (old === undefined || JSON.stringify(old) !== JSON.stringify(item)) {
					doc.items[key] = item;
					upserted += 1;
				}
			}
			// Known items no longer open: merged or closed (poll their feedback), and update the linked ticket.
			for (const [key, item] of Object.entries(doc.items)) {
				if (seen.has(key) || item.state !== "open") continue;
				const fb = await gitHost.feedback(config.repo, item.url).catch(() => null);
				if (fb === null || fb.state === "OPEN") continue;
				item.state = fb.state === "MERGED" ? "merged" : "closed";
				item.reviewState = item.state;
				item.updated = now;
				upserted += 1;
				const linkedId = item.linkedTicket ?? tickets.find((t) => t.pr === item.url || t.branch === item.branch)?.id ?? null;
				if (linkedId !== null) {
					const ticket = (await tx.doc(TicketDoc, linkedId, linkedId)) as Ticket;
					const prevHuman = ticket.human;
					ticket.human = { at: now, state: fb.state, comments: prevHuman?.comments ?? [] };
					if (prevHuman?.reworked !== undefined) ticket.human.reworked = prevHuman.reworked;
					addEvent(ticket, { kind: "pr", text: `PR ${item.state === "merged" ? "merged" : "closed"}: ${item.url}` });
					ticket.updated = now;
				}
			}
		}, context);
		return { upserted, prs: open.length };
	}

	/**
	 * Review one PR card: a read-only reviewer step (agents/review.md contract) with its own
	 * conversation stored on the item, posting findings as a PR review/comment (never an approval,
	 * never pushing). A comment line outside the diff falls back into the review body. Capped rounds.
	 */
	async reviewBoardPr(key: string): Promise<BoardPr> {
		const { config, gitHost } = this.deps;
		const snapshot = await this.harness.snapshot(BoardPrsDoc, context);
		const item = snapshot?.items[key];
		if (item === undefined) throw new Error(`no PR review card for ${key}`);
		if (item.state !== "open") throw new Error(`PR ${key} is ${item.state}`);
		if (item.rounds >= config.maxReviewRounds) throw new Error(`PR ${key} reached MAX_REVIEW_ROUNDS=${config.maxReviewRounds}`);
		if (item.reviewState === "reviewing") throw new Error(`PR ${key} is already being reviewed`);
		await this.root.commit(async (tx) => {
			const doc = await tx.doc(BoardPrsDoc);
			if (doc.items[key] !== undefined) doc.items[key]!.reviewState = "reviewing";
		}, context);
		const round = item.rounds + 1;
		const safe = key.replace(/[^A-Za-z0-9._-]+/g, "-");
		const run = join(config.stateDir, "pr-reviews", safe);
		await mkdir(run, { recursive: true });
		const linked = item.linkedTicket === null ? null : await this.ticket(item.linkedTicket);
		if (linked?.run !== null && linked?.run !== undefined) {
			for (const file of ["spec.md", "plan.md"]) await copyFile(join(linked.run, file), join(run, file)).catch(() => undefined);
		}
		const picked = await pickModel({ lanes: this.deps.lanes, models: this.deps.models, role: "review", attempt: 1, avoidFamily: null, skip: () => null });
		if (picked.model === null) {
			await this.root.commit(async (tx) => { const doc = await tx.doc(BoardPrsDoc); if (doc.items[key]) doc.items[key]!.reviewState = "needs_review"; }, context);
			throw new Error("no usable model for the review agent");
		}
		let conversationId = 0;
		await this.root.commit(async (tx) => {
			const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, conv.id, { model: picked.model!, cwd: config.repo, extensions: STEP_EXTENSIONS, tools: null, modelTools: null });
			Object.assign(await tx.doc(StepDoc, conv.id), { ticketId: key, name: `pr-review-${item.number}-${round}`, role: "review", worktree: config.repo, run, slot: 0 });
			conversationId = conv.id;
		}, context);
		const built = await buildPrompt({
			here: config.here, role: "review", round, cid: key, branch: item.branch, base: item.base, run, worktree: config.repo, pr: item.url,
			verifyCmd: config.verifyCmd, portBase: config.cellPortStart, portSpan: config.cellPortSpan,
			repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath, lessons: await readLessons(config.stateDir, "review"),
			index: config.indexAuto, log: () => undefined,
		});
		const content = `${built.prompt}\n\nPR review card: ${item.repo}#${item.number} (${item.url}), branch ${item.branch} -> ${item.base}, head ${item.headSha}. Read-only: do not push or approve. Write RUN_DIR/review-${round}.md and RUN_DIR/review-${round}.comments.json.${linked ? ` The linked ticket is ${linked.cid}: spec.md and plan.md are in RUN_DIR.` : ""}`;
		const handle = await this.harness.conversation(conversationId as ConversationId, context);
		if (handle === undefined) throw new Error("the PR review conversation is gone");
		const submission = await handle.submit({ type: "input", content, requestId: `pr-review:${key}:${round}:${item.headSha}` }, context);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
		const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
		if (settled === "timeout") await handle.abort(context).catch(() => undefined);
		const ok = settled !== "timeout" && settled.status === "done";
		const usage = sumUsage(await this.harness.snapshot(UsageDoc, conversationId as ConversationId, context).catch(() => undefined));
		let verdict: "PASS" | "FIX" = "FIX";
		let lastVerdict: "PASS" | "FIX" | null = null;
		if (ok) {
			const review = await readFile(join(run, `review-${round}.md`), "utf8").catch(() => "");
			const lastLine = review.split("\n").map((l) => l.trim()).filter((l) => l !== "").at(-1) ?? "";
			const declared = /^VERDICT: (PASS|FIX)$/.exec(lastLine)?.[1] ?? null;
			const blocking = review.split("\n").some((l) => /P1|P2|🔴|\bblocking\b/i.test(l));
			verdict = declared === "PASS" && !blocking ? "PASS" : "FIX";
			lastVerdict = verdict;
			const body = redact(review.trim() === "" ? `Review ran but wrote no review-${round}.md.` : review).text;
			let comments: { path: string; line: number; start_line?: number; body: string }[] = [];
			try {
				const raw = JSON.parse(await readFile(join(run, `review-${round}.comments.json`), "utf8")) as unknown;
				if (Array.isArray(raw)) comments = raw.filter((c): c is { path: string; line: number; start_line?: number; body: string } => typeof c === "object" && c !== null && typeof (c as { path?: unknown }).path === "string" && typeof (c as { line?: unknown }).line === "number" && typeof (c as { body?: unknown }).body === "string").slice(0, 5).map((c) => ({ ...c, body: redact(c.body).text }));
			} catch {
				comments = [];
			}
			if (gitHost.review !== undefined) {
				const refused = await gitHost.review(config.repo, item.url, item.headSha || "HEAD", body, comments).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
				if (refused !== null && comments.length > 0) {
					const listed = comments.map((c) => `**\`${c.path}:${c.start_line !== undefined ? `${c.start_line}-` : ""}${c.line}\`**\n\n${c.body}`).join("\n\n---\n\n");
					await gitHost.comment(config.repo, item.url, `${body}\n\n## Inline comments\n\n${listed}`).catch(() => undefined);
				}
			} else await gitHost.comment(config.repo, item.url, body).catch(() => undefined);
		}
		let updated: BoardPr = { ...item, conversationId, rounds: round, lastVerdict, updated: Date.now() };
		await this.root.commit(async (tx) => {
			const doc = await tx.doc(BoardPrsDoc);
			const old = doc.items[key] ?? item;
			updated = {
				...old, conversationId, rounds: round, lastVerdict, updated: Date.now(), spentUsd: old.spentUsd + (usage?.cost ?? 0),
				reviewedSha: ok ? old.headSha : old.reviewedSha,
				reviewState: ok ? (verdict === "PASS" ? "approved" : "changes_requested") : "needs_review",
			};
			doc.items[key] = updated;
		}, context);
		return updated;

	}
	/** Runtime switch for AUTO_MERGE: off at once without a restart. */
	autoMergeStatus(): { enabled: boolean; method: "merge" | "squash" } {
		return { enabled: this.autoMergeOn, method: this.deps.config.autoMergeMethod };
	}

	setAutoMerge(on: boolean): { enabled: boolean; method: "merge" | "squash" } {
		this.autoMergeOn = on;
		return this.autoMergeStatus();
	}

	/**
	 * Post-PR follow-up: new human comments/reviews go to the fixer (or the coordinator for a base
	 * conflict) with spec, plan, reviews and diff; fixes run VERIFY_CMD, commit, push (no force), and
	 * reply on the PR. Idempotent through ticket.followUp (handled comments, head, rounds, spend).
	 */
	private async followUpTicket(ticket: Ticket, feedback: { state: string; comments: string[]; head: string | null; mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" }, comments: string[]): Promise<void> {
		const { config, gitHost } = this.deps;
		if (!config.followUp || feedback.state !== "OPEN" || ticket.pr === null || ticket.worktree === null || ticket.branch === null || ticket.run === null) return;
		if (ticket.state !== "in_review" || ticket.paused !== null || ticket.blocked !== null) return;
		const state = ticket.followUp ?? { handled: [], head: null, rounds: 0, spentUsd: 0, lastAt: 0 };
		const day = new Date().toISOString().slice(0, 10);
		const spent = (state as { day?: string }).day === day ? state.spentUsd : 0;
		if (state.rounds >= config.followUpMaxRounds) return;
		if (spent >= config.followUpBudgetUsd) {
			await this.edit(ticket.id, (t) => addEvent(t, { kind: "follow-up", level: "warn", text: `Follow-up stopped: daily budget reached ($${spent.toFixed(2)} of $${config.followUpBudgetUsd})` }));
			return;
		}
		const conflictKey = feedback.mergeable === "CONFLICTING" ? `conflict:${feedback.head ?? ""}` : null;
		const fresh = comments.filter((c) => !state.handled.includes(c));
		const needConflict = conflictKey !== null && !state.handled.includes(conflictKey);
		if (fresh.length === 0 && !needConflict) return;
		// A dirty worktree is never touched.
		if ((await git(ticket.worktree, "status", "--porcelain")).stdout.trim() !== "") {
			await this.edit(ticket.id, (t) => addEvent(t, { kind: "follow-up", level: "warn", text: "Follow-up skipped: the worktree has uncommitted changes" }));
			return;
		}
		const role = needConflict ? "coordinate" : "fix";
		const requestId = `followup:${ticket.id}:${state.rounds + 1}:${role}`;
		let conversationId = 0;
		let modelNameUsed = "";
		try {
			if (config.sandbox === "docker") {
				const name = containerName(config, ticket.cid);
				if (name !== null) {
					await ensureContainer({
						name, image: config.sandboxImage, worktree: ticket.worktree, run: ticket.run,
						gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
						cacheVolume: config.cacheVolume, extraArgs: config.sandboxArgs,
						index: { dir: config.indexDir, scope: indexScope(ticket.cid) },
					});
				}
			}
			const picked = await pickModel({ lanes: withOverrides(this.deps.lanes, ticket.models), models: this.deps.models, role, attempt: 1, avoidFamily: null, skip: () => null });
			if (picked.model === null) throw new Error(`no usable model for follow-up (${role})`);
			modelNameUsed = modelName(picked.model);
			const model = picked.model;
			const stepName = `followup-${state.rounds + 1}-1`;
			const started = Date.now();
			const headBefore = await head(ticket.worktree).catch(() => undefined);
			await this.root.commit(async (tx) => {
				const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
				await configure(tx, conv.id, { model, cwd: ticket.worktree!, extensions: STEP_EXTENSIONS, tools: null, modelTools: null });
				Object.assign(await tx.doc(StepDoc, conv.id), { ticketId: ticket.id, name: stepName, role, worktree: ticket.worktree!, run: ticket.run!, slot: ticket.slot ?? 0 });
				const doc = (await tx.doc(TicketDoc, ticket.id, ticket.id)) as Ticket;
				const record: StepRecord = {
					name: stepName, role, round: state.rounds + 1, attempt: 1, model: modelNameUsed, conversationId: conv.id, taskId: ticket.taskId ?? 0,
					status: "running", started, ended: null, error: null, pausedMs: 0, usage: null, ...(headBefore ? { headBefore } : {}),
				};
				doc.steps.push(record);
				doc.updated = Date.now();
				addEvent(doc, { kind: "follow-up", step: stepName, text: needConflict ? `Follow-up (${modelNameUsed}): base conflict goes to the coordinator` : `Follow-up (${modelNameUsed}): ${fresh.length} new human comment(s)` });
				conversationId = conv.id;
			}, context);
			const built = await buildPrompt({
				here: config.here, role, round: state.rounds + 1, cid: ticket.cid, branch: ticket.branch, base: config.base, run: ticket.run,
				worktree: ticket.worktree, pr: ticket.pr, verifyCmd: config.verifyCmd,
				portBase: config.cellPortStart + (ticket.slot ?? 0) * config.cellPortSpan, portSpan: config.cellPortSpan,
				repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath,
				lessons: await readLessons(config.stateDir, role), index: config.indexAuto,
				log: () => undefined,
			});
			const instruction = needConflict
				? `\n\nFollow-up: origin/${config.base} conflicts with this PR branch (${ticket.branch}). Resolve the conflict in the worktree, keep the ticket's intent, commit the merge, and reply with one short line.`
				: `\n\nFollow-up: people commented on the open PR. Address these comments in the worktree, run the checks, commit, and reply with one short line:\n${fresh.map((c) => `- ${c}`).join("\n")}`;
			const content = `${built.prompt}${instruction}`;
			const handle = await this.harness.conversation(conversationId as ConversationId, context);
			if (handle === undefined) throw new Error("the follow-up conversation is gone");
			const submission = await handle.submit({ type: "input", content, requestId }, context);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
			const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
			if (settled === "timeout") await handle.abort(context).catch(() => undefined);
			const ok = settled !== "timeout" && settled.status === "done";
			const usage = sumUsage(await this.harness.snapshot(UsageDoc, conversationId as ConversationId, context).catch(() => undefined));
			const spentNow = spent + (usage?.cost ?? 0);
			// Verify the fix before pushing.
			let verifyOk = true;
			if (ok && config.verifyCmd !== "") {
				const env = (this.deps.envFor ?? (config.sandbox === "docker" ? dockerEnv : nodeEnvWith(config.indexDir)))({
					worktree: ticket.worktree, run: ticket.run, cell: cellEnv({ cid: ticket.cid, slot: ticket.slot ?? 0, hooksDir: join(ticket.run, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity: await gitIdentity(config.repo) }),
					container: containerName(config, ticket.cid),
				});
				let pending = Promise.resolve();
				const file = join(ticket.run, "followup-verify.log");
				await writeFile(file, "");
				const out = await env.exec(config.verifyCmd, {
					cwd: ticket.worktree, timeout: Math.max(1, Math.round(config.agentTimeoutMs / 1000)),
					onOutput: (text) => { pending = pending.then(() => appendFile(file, text)); },
				}, context).catch(() => null);
				await pending;
				verifyOk = out !== null && out.ok && out.value.exitCode === 0;
			}
			let pushed = false;
			let newHead: string | null = null;
			if (ok && verifyOk) {
				await git(ticket.worktree, "fetch", "-q", "origin", ticket.branch).catch(() => undefined);
				const ahead = Number((await git(ticket.worktree, "rev-list", "--count", `origin/${ticket.branch}..HEAD`)).stdout.trim() || "0");
				if (ahead > 0 && (await currentBranch(ticket.worktree)) === ticket.branch) {
					const stat = (await gitOk(ticket.worktree, "diff", "--stat", `origin/${ticket.branch}..HEAD`)).slice(0, 1200);
					await push(ticket.worktree, ticket.branch, { verify: false });
					pushed = true;
					newHead = await head(ticket.worktree);
					await gitHost.comment(ticket.worktree, ticket.pr, redact(`Follow-up addressed the PR comment(s) in ${newHead.slice(0, 12)}:\n\n\`\`\`\n${stat}\n\`\`\``).text).catch(() => undefined);
				}
			}
			const headAfter = await head(ticket.worktree).catch(() => undefined);
			const handled = [...state.handled, ...fresh, ...(needConflict && conflictKey !== null ? [conflictKey] : [])];
			await this.edit(ticket.id, (t) => {
				const old = t.followUp ?? { handled: [], head: null, rounds: 0, spentUsd: 0, lastAt: 0 };
				t.followUp = { handled: handled.slice(-50), head: newHead ?? feedback.head, rounds: old.rounds + 1, spentUsd: spentNow, lastAt: Date.now(), day };
				const record = t.steps.find((s) => s.conversationId === conversationId);
				if (record !== undefined) Object.assign(record, { status: ok ? "done" : "failed", ended: Date.now(), error: ok ? null : settled === "timeout" ? "timed out" : "failed", usage, ...(headAfter ? { headAfter } : {}) });
				addEvent(t, { kind: "follow-up", level: ok && verifyOk ? "info" : "warn", text: `${needConflict ? "Coordinator" : "Fixer"} follow-up ${ok ? (verifyOk ? (pushed ? "pushed" : "left no new commit") : "failed VERIFY_CMD") : "failed"} (${modelNameUsed}, $${(usage?.cost ?? 0).toFixed(2)})` });
			});
			if (ok && !verifyOk) await gitHost.comment(ticket.worktree, ticket.pr, "Follow-up fix failed VERIFY_CMD; this PR needs a human.").catch(() => undefined);
		} catch (error) {
			await this.edit(ticket.id, (t) => addEvent(t, { kind: "follow-up", level: "warn", text: `Follow-up failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }));
		}


	}

	/**
	 * Read the PR's review and comment bodies once it is merged or closed, and turn what people said
	 * into lessons for the agents that change code. One sweep per POLL_INTERVAL; an open PR waits.
	 */
	async checkHumanFeedback(): Promise<void> {
		const { config } = this.deps;
		const now = Date.now();
		if (now - this.feedbackAt < config.pollSeconds * 1000) return;
		this.feedbackAt = now;
		const factoryBody = /^(?:PR ready for human review|PR \(draft\):|Judge:)/;
		const noise = /^(?:lgtm|looks good|approved|thanks|nice|great)\b/i;
		for (const ticket of await this.tickets()) {
			if (ticket.state !== "in_review" || ticket.pr === null || ticket.worktree === null) continue;
			if (ticket.human?.state === "MERGED" || ticket.human?.state === "CLOSED") continue;
			if (ticket.human?.at !== undefined && now - ticket.human.at < config.pollSeconds * 1000) continue;
			const feedback = await this.deps.gitHost.feedback(ticket.worktree, ticket.pr).catch(() => null);
			if (feedback === null) continue;
			// The factory's own bodies (the report, the judge, each review file) are not people.
			const comments = feedback.comments
				.map((body) => body.replace(/\s+/g, " ").trim())
				.filter((body) => body.length >= 12 && !factoryBody.test(body) && !noise.test(body) && !/^VERDICT: (?:PASS|FIX)$/m.test(body))
				.map((body) => body.slice(0, 240))
				.slice(0, 5);
			// The factory's HEAD against the branch's head after the merge: did people change the code?
			const factoryHead = ticket.steps.findLast((s) => s.headAfter !== undefined)?.headAfter ?? null;
			const reworked = feedback.head !== null && factoryHead !== null && feedback.head !== factoryHead;
			const changedFiles = (await git(ticket.worktree, "diff", "--name-only", `refs/remotes/origin/${config.base}...HEAD`)).stdout.split("\n").filter(Boolean);
			const mergedAt = feedback.state === "MERGED" ? Date.now() : null;
			await this.edit(ticket.id, (t) => {
				t.human = { at: Date.now(), state: feedback.state, comments, reworked, mergeCommit: feedback.mergeCommit ?? null, prUrl: ticket.pr, branch: ticket.branch, mergedAt, changedFiles };
				addEvent(t, { kind: "lesson", text: feedback.state === "OPEN" ? "PR still open: human feedback is not read yet" : `Human feedback read from the ${feedback.state} PR: ${comments.length === 0 ? "no comments" : `${comments.length} comment(s)`}${reworked ? ", and people changed the branch after the factory" : ""}` });
			}, { actor: "factory", kind: "merge", step: null, decision: feedback.state, summary: `PR ${feedback.state}: ${comments.length} comment(s)${reworked ? ", human rework" : ""}`, evidence: { pr: ticket.pr, commit: feedback.mergeCommit ?? null, file: ticket.run ?? null } });
			if (reworked) {
				await this.root.commit(async (tx) => {
					await addDecision(tx, { ticket: ticket.id, run: ticket.run, step: null, phase: "report", actor: "you", kind: "rule", decision: "human-rework", summary: `A person changed the branch after the factory (${ticket.cid})`, evidence: { pr: ticket.pr, commit: feedback.head ?? null } });
				}, context);
			}
			if (feedback.state === "OPEN") await this.followUpTicket(ticket, feedback, comments);
			for (const comment of comments) await learn(config.stateDir, `Human review: ${comment}`, ticket.cid);
			if (feedback.state === "MERGED" || feedback.state === "CLOSED") {
				const current = await this.ticket(ticket.id);
				if (current !== undefined) await this.applyEventRules(feedback.state === "MERGED" ? "pr.merged" : "pr.closed", current, { labels: [], assignee: null });
			}
			if (feedback.state === "MERGED" && ticket.source?.kind === "github" && config.githubIssues.closeOnMerge && this.deps.tracker.closeIssue !== undefined) {
				const failed = await this.deps.tracker.closeIssue(ticket.id).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
				await this.edit(ticket.id, (t) => addEvent(t, failed === null ? { kind: "tracker", text: `Closed GitHub issue ${ticket.id} on merge` } : { kind: "tracker", level: "warn", text: `Could not close GitHub issue ${ticket.id}: ${failed}` }));

			}
		}
	}

	/** Every 15 s: pause running tickets when the budget runs out; continue them when it is back. */
	private async watchBudget(): Promise<void> {
		await this.checkPairTimeouts().catch(() => undefined);
		const reached = this.throttle.budgetReached();
		for (const ticket of await this.tickets()) {
			if (reached && !ticket.paused && (await this.live(ticket)) && ticket.state !== "waiting_approval") await this.pause(ticket.id, BUDGET);
			if (!reached && ticket.paused?.reason === BUDGET) await this.resume(ticket.id, "the factory (the budget is back)");
		}
	}

	/** For the throttle: a request of a paused ticket's step waits. */
	async holdReason(sessionId: string | undefined): Promise<string | null> {
		if (sessionId === undefined) return null;
		let ticketId = this.sessions.get(sessionId);
		if (ticketId === undefined) {
			for (const t of await this.tickets()) for (const s of t.steps) if (s.sessionId) this.sessions.set(s.sessionId, t.id);
			ticketId = this.sessions.get(sessionId);
		}
		if (ticketId === undefined) return null;
		const ticket = await this.ticket(ticketId);
		if (ticket?.paused) return `${ticketId} is paused (${ticket.paused.reason === BUDGET ? this.throttle.budgetText() : `by ${ticket.paused.reason}`})`;
		if (ticket !== undefined) {
			const limit = ticket.budgetUsd ?? this.deps.config.ticketBudgetUsd;
			if (limit > 0) {
				let spent = ticketUsage(ticket).cost;
				for (const step of ticket.steps) if (step.status === "running") spent += (await this.stepUsage(step.conversationId))?.cost ?? 0;
				if (spent >= limit) {
					if (ticket.paused === null) await this.pause(ticketId, "ticket budget").catch(() => undefined);
					return `${ticketId} is paused (ticket budget reached: ${usd(spent)} of ${usd(limit)}; raise it with ff budget ${ticket.cid} <usd>)`;
				}
			}
		}
		return null;
	}

	/** Model use: today's spend and limits, and what is waiting. */
	usage(): ThrottleStatus {
		return this.throttle.status();
	}

	/** The factory's quality numbers: judge scores, criteria, review rounds, repairs, checks, cost and time. */
	async scoreboard(): Promise<Scoreboard> {
		const tickets = await this.tickets();
		const incidents = Object.values((await this.inbox()).issues).map((i) => i.incident).filter((i): i is IncidentLink => i !== undefined && i !== null && i.status === "confirmed");
		const incidentsByTicket = new Map<string, number>();
		const incidentsByModel: Record<string, number> = {};
		const incidentsBySkill: Record<string, number> = {};
		for (const inc of incidents) {
			incidentsByTicket.set(inc.ticketId, (incidentsByTicket.get(inc.ticketId) ?? 0) + 1);
			if (inc.report.model) incidentsByModel[inc.report.model] = (incidentsByModel[inc.report.model] ?? 0) + 1;
			for (const skill of inc.report.skills) incidentsBySkill[skill] = (incidentsBySkill[skill] ?? 0) + 1;
		}
		const rows = tickets.filter((t) => t.steps.length > 0).map((t) => {
			// The full report lands with the judge's own output (issue #26); an older ticket has only the score.
			const judged = t.judge as { score: number; summary: string; criteria?: { status: string }[] } | null;
			const criteria = judged?.criteria ?? [];
			const met = criteria.filter((c) => c.status === "met").length;
			const cost = t.steps.reduce((sum, s) => sum + (s.usage?.cost ?? 0), 0);
			const ms = t.steps.reduce((sum, s) => sum + Math.max(0, (s.ended ?? Date.now()) - s.started - (s.pausedMs ?? 0)), 0);
			return {
				cid: t.cid, title: t.title, state: t.state,
				judge: judged?.score ?? null, met, criteria: criteria.length,
				reviews: t.reviews.length, pass: t.reviews.at(-1)?.verdict === "PASS",
				repairs: t.events.filter((e) => e.kind === "repair").length,
				verifies: t.verify.filter((v) => !v.ok).length,
				human: t.human?.comments.length ?? 0,
				rework: t.human?.reworked === true,
				incidents: incidentsByTicket.get(t.id) ?? 0,
				cost, ms,
			};
		});
		const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
		const judged = rows.filter((r) => r.judge !== null);
		const passed = rows.filter((r) => r.pass && r.reviews > 0);
		return {
			tickets: rows.length,
			judged: judged.length,
			avgScore: judged.length === 0 ? null : sum(judged.map((r) => r.judge!)) / judged.length,
			criteriaMet: sum(rows.map((r) => r.met)),
			criteriaTotal: sum(rows.map((r) => r.criteria)),
			reviewRounds: passed.length === 0 ? null : sum(passed.map((r) => r.reviews)) / passed.length,
			repairs: sum(rows.map((r) => r.repairs)),
			verifyFailures: sum(rows.map((r) => r.verifies)),
			humanComments: sum(rows.map((r) => r.human)),
			humanRework: rows.filter((r) => r.rework).length,
			incidents: incidents.length,
			incidentsByModel,
			incidentsBySkill,
			cost: sum(rows.map((r) => r.cost)),
			ms: sum(rows.map((r) => r.ms)),
			rows,
		};
	}

	/** What a step's model requests used so far (its conversation's pi.usage). */
	async stepUsage(conversationId: number): Promise<StepUsage | null> {
		return sumUsage(await this.harness.snapshot(UsageDoc, conversationId as ConversationId, context).catch(() => undefined));
	}

	ticket(id: string): Promise<Ticket | undefined> {
		return this.harness.snapshot(TicketDoc, id, context) as Promise<Ticket | undefined>;
	}

	async tickets(): Promise<Ticket[]> {
		const index = await this.harness.snapshot(TicketIndex, context);
		const out: Ticket[] = [];
		for (const id of index?.ids ?? []) {
			const t = await this.ticket(id);
			if (t !== undefined) out.push(t);
		}
		return out;
	}

	async inbox() {
		return (await this.harness.snapshot(SentryInbox, context)) ?? { issues: {}, environment: "", lastSync: null, lastError: null };
	}

	/** Read the decision ledger with filters (newest first). */
	async decisions(filter: DecisionFilter = {}): Promise<{ records: DecisionRecord[]; total: number }> {
		const doc = (await this.harness.snapshot(DecisionsDoc, context)) ?? { next: 1, decisions: [] };
		return filterDecisions(doc.decisions, filter);
	}

	/** Export decisions as JSONL for a date range or the same filters. */
	async decisionsJsonl(filter: DecisionFilter = {}): Promise<string> {
		const all = await this.decisions({ ...filter, limit: 500, offset: 0 });
		const records = all.total > 500 ? (await this.decisions({ ...filter, limit: 500, offset: 500 })).records : [];
		return decisionsJsonl([...all.records, ...records]);
	}

	/** Build incident candidates from merged tickets (merge commit, PR, model/skills/review/judge, changed files). */
	private async incidentCandidates(): Promise<IncidentCandidate[]> {
		const out: IncidentCandidate[] = [];
		for (const t of await this.tickets()) {
			if (t.human?.state !== "MERGED") continue;
			if ((t.human.mergeCommit ?? "") === "" && (t.human.prUrl ?? t.pr ?? "") === "") continue;
			const lastStep = t.steps.at(-1);
			const lastReview = t.reviews.at(-1);
			out.push({
				ticketId: t.id, cid: t.cid, pr: t.pr ?? t.human.prUrl ?? null, branch: t.branch ?? t.human.branch ?? null,
				mergeCommit: t.human.mergeCommit ?? null, mergedAt: t.human.mergedAt ?? t.human.at ?? null,
				model: lastStep?.model ?? null, skills: lastStep?.skills ?? [], promptHash: lastStep?.promptHash ?? null, lane: lastStep?.lane ?? [],
				reviewVerdict: lastReview?.verdict ?? null, judgeScore: t.judge?.score ?? null,
				changedFiles: t.human.changedFiles ?? [], reworked: t.human.reworked === true, specGaps: t.judge?.specGaps ?? [],
			});
		}
		return out;
	}

	/** During Sentry sync: suggest incident links for new/regressed issues, never auto-blame. */
	async matchSentryIncidents(): Promise<number> {
		if (this.deps.sentry === null) return 0;
		const inbox = await this.inbox();
		const candidates = await this.incidentCandidates();
		if (candidates.length === 0) return 0;
		let matched = 0;
		for (const issue of Object.values(inbox.issues)) {
			if (issue.gone || issue.incident !== undefined && issue.incident !== null) continue;
			if (issue.triage !== "new" && issue.substatus !== "regressed") continue;
			const event = await this.deps.sentry.latestEvent(issue.id).catch(() => null);
			const found = matchIncident({ title: issue.title, culprit: issue.culprit, release: issue.release ?? null, shortId: issue.shortId, permalink: issue.permalink }, event, candidates);
			if (found === null) continue;
			const summary = incidentSummary(found.candidate, found.match);
			const link: IncidentLink = {
				ticketId: found.candidate.ticketId, cid: found.candidate.cid, pr: found.candidate.pr,
				confidence: found.match.confidence, matcher: found.match.matcher, files: found.match.files, matched: found.match.matched,
				summary, report: found.candidate, at: Date.now(), status: "suggested",
			};
			await this.root.commit(async (tx) => {
				const row = (await tx.doc(SentryInbox)).issues[issue.id];
				if (row === undefined || (row.incident !== undefined && row.incident !== null)) return;
				row.incident = link;
			}, context);
			matched++;
		}
		return matched;
	}

	/** A person confirms a suggested incident link: store who/when, turn it into a lesson and a ledger entry. */
	async confirmIncident(issueId: string, by = "you"): Promise<Issue> {
		return this.decideIncident(issueId, "confirmed", by);
	}

	/** A person dismisses a suggested incident link: record who/when and a ledger entry, no lesson. */
	async dismissIncident(issueId: string, by = "you"): Promise<Issue> {
		return this.decideIncident(issueId, "dismissed", by);
	}

	private async decideIncident(issueId: string, status: "confirmed" | "dismissed", by: string): Promise<Issue> {
		let updated: Issue | null = null;
		await this.root.commit(async (tx) => {
			const row = (await tx.doc(SentryInbox)).issues[issueId];
			if (row === undefined) throw new Error(`no Sentry issue ${issueId}`);
			if (row.incident === undefined || row.incident === null) throw new Error(`Sentry issue ${row.shortId} has no suggested incident link`);
			if (row.incident.status !== "suggested" && row.incident.status !== status) throw new Error(`incident link for ${row.shortId} is already ${row.incident.status}`);
			Object.assign(row.incident, { status, decidedBy: by, decidedAt: Date.now() });
			updated = JSON.parse(JSON.stringify(row)) as Issue;
			await addDecision(tx, {
				ticket: row.incident.ticketId, run: null, step: null, phase: null, actor: by, kind: "incident",
				decision: status, summary: `${row.shortId} ${status}: ${row.incident.summary}`,
				evidence: { pr: row.incident.pr, commit: row.incident.report.mergeCommit, file: row.permalink || null },
				model: row.incident.report.model, promptHash: row.incident.report.promptHash, skills: row.incident.report.skills, lane: row.incident.report.lane,
			});
		}, context);
		const row = updated as Issue | null;
		if (row === null) throw new Error(`no Sentry issue ${issueId}`);
		if (status === "confirmed" && row.incident !== null && row.incident !== undefined) {
			await learn(this.deps.config.stateDir, `Incident ${row.shortId} (${row.incident.confidence}): ${row.incident.summary}`, row.incident.ticketId);
		}
		return row;
	}

	/** Retro state metrics for before/after comparisons. */
	private async retroMetrics(): Promise<RetroMetrics> {
		const board = await this.scoreboard();
		return { tickets: board.tickets, avgJudge: board.avgScore, reviewRounds: board.reviewRounds, repairs: board.repairs, incidents: board.incidents };
	}

	/**
	 * The retro loop: with RETRO=1, read the runs since the last retro with a signal (low score,
	 * repairs, human feedback/rework, confirmed incident, blocked), run a read-only-or-writer retro
	 * agent in a fresh factory worktree, scan for secrets, push one retro branch and open one draft PR
	 * against the factory repo. Never edits live skills; a human merges. Skipped when nothing changed.
	 */
	async runRetro(): Promise<{ skipped: boolean; reason?: string; pr?: string; branch?: string; tickets?: string[]; changedFiles?: string[] }> {
		const { config } = this.deps;
		if (!config.retro) return { skipped: true, reason: "RETRO=0 (set RETRO=1 to allow retro PRs)" };
		const state = await loadRetroState(config.stateDir);
		if (state.last !== null && state.last !== undefined && (state.last.after === undefined || state.last.after === null)) {
			const prState = await this.deps.gitHost.state(config.repo, state.last.branch).catch(() => null);
			if (prState === "MERGED") {
				const after = await this.retroMetrics();
				state.last.after = after;
				state.last.afterAt = Date.now();
				await saveRetroState(config.stateDir, state);
				await this.root.commit(async (tx) => {
					await addDecision(tx, { ticket: null, run: null, step: null, phase: null, actor: "factory", kind: "retro", decision: "metrics-after", summary: `Retro PR ${state.last!.pr} merged; after metrics ${JSON.stringify(after)}`, evidence: { pr: state.last!.pr } });
				}, context);
			}
		}
		const tickets = await this.tickets();
		const inbox = await this.inbox();
		const runs = qualifyingRuns(tickets, Object.values(inbox.issues), state.lastRunAt, { judgeMinScore: config.judgeMinScore, max: config.retroMaxRuns });
		if (runs.length === 0) return { skipped: true, reason: "no new failure, low score, incident or human feedback to learn from" };
		if (!(await hasRole(config.here, "retro"))) return { skipped: true, reason: "no retro agent (agents/retro.md)" };
		const before = await this.retroMetrics();
		const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
		const slug = `retro-${stamp}`;
		const branch = `retro/${stamp}`;
		const cid = slug;
		const worktree = join(config.treesDir, slug);
		const logDir = join(config.runsDir, "_retro", slug);
		await mkdir(logDir, { recursive: true });
		await repoLocked(async () => {
			const fetched = await git(config.repo, "fetch", "-q", "origin", config.base);
			if (fetched.code !== 0) throw new Error(`git fetch origin ${config.base}: ${fetched.stderr.trim()}`);
			await git(config.repo, "worktree", "remove", "--force", worktree);
			await rm(worktree, { recursive: true, force: true });
			await git(config.repo, "worktree", "prune");
			await mkdir(join(worktree, ".."), { recursive: true });
			const added = await git(config.repo, "worktree", "add", "-q", "--no-track", "-B", branch, worktree, `refs/remotes/origin/${config.base}`);
			if (added.code !== 0) throw new Error(`git worktree add ${worktree}: ${added.stderr.trim()}`);
		});
		await writeGuardHooks(config.repo, logDir, cid, branch);
		const container = containerName(config, cid);
		let created = false;
		try {
			if (container !== null) {
				await ensureContainer({
					name: container, image: config.sandboxImage, worktree, run: logDir,
					gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
					cacheVolume: config.cacheVolume, extraArgs: config.sandboxArgs, index: { dir: config.indexDir, scope: "" },
				});
				created = true;
			}
			const evidence = [
				"# Retro evidence",
				"",
				`Before metrics: ${JSON.stringify(before)}`,
				"",
				"## Runs with a signal since the last retro",
				...runs.map(runEvidence),
				"",
				"## Confirmed incidents",
				...Object.values(inbox.issues).filter((i) => i.incident?.status === "confirmed").map((i) => `- ${i.shortId}: ${i.incident!.summary}`),
				"",
				"## Current lessons",
				...(await (await import("./lessons.ts")).lessons(config.stateDir)).map((l) => `- ${l}`),
				"",
			].join("\n");
			await writeFile(join(logDir, "retro-evidence.md"), evidence);
			const ledger = await this.decisions({ limit: 50 });
			await writeFile(join(logDir, "decisions.jsonl"), decisionsJsonl(ledger.records));
			const picked = await pickModel({ lanes: this.deps.lanes, models: this.deps.models, role: "retro", attempt: 1, avoidFamily: null, skip: () => null });
			const model = picked.model;
			if (model === null) throw new Error(`no model left for the retro agent: ${picked.skipped.join("; ") || "no login"}`);
			const built = await buildPrompt({
				here: config.here, role: "retro", round: 1, cid, branch, base: config.base, run: logDir, worktree, pr: null,
				verifyCmd: "", portBase: config.cellPortStart, portSpan: config.cellPortSpan, repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath, index: config.indexAuto, log: (line) => this.deps.log?.(line),
			});
			const prompt = `${built.prompt}\n\nRead RUN_DIR/retro-evidence.md and RUN_DIR/decisions.jsonl. Runs since the last retro: ${runs.map((r) => r.cid).join(", ")}.`;
			const conversationId = await this.root.commit(async (tx) => {
				const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
				await configure(tx, conversation.id, { model, cwd: worktree, extensions: STEP_EXTENSIONS, tools: null, modelTools: null });
				Object.assign(await tx.doc(StepDoc, conversation.id), { ticketId: cid, name: "retro-1", role: "retro", worktree, run: logDir, slot: 0 });
				return conversation.id;
			}, context);
			const handle = await this.harness.conversation(conversationId as ConversationId, context);
			if (handle === undefined) throw new Error("the retro agent conversation is missing");
			const submission = await handle.submit({ type: "input", content: prompt, requestId: `retro:${stamp}` }, context);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
			const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
			if (settled === "timeout") { await handle.abort(context).catch(() => undefined); throw new Error("retro agent timed out"); }
			if (settled.status !== "done") throw new Error(`retro agent failed: ${settled.reason ?? "failed"}`);
			const usage = sumUsage(await this.harness.snapshot(UsageDoc, conversationId as ConversationId, context).catch(() => undefined));
			if (usage !== null && usage.cost > config.retroBudgetUsd) return { skipped: true, reason: `retro over budget: $${usage.cost.toFixed(2)} > RETRO_BUDGET_USD ${config.retroBudgetUsd} (no PR opened)` };
			const ahead = Number((await git(worktree, "rev-list", "--count", `refs/remotes/origin/${config.base}..HEAD`)).stdout.trim()) || 0;
			if (ahead === 0) return { skipped: true, reason: "the retro agent proposed no changes" };
			const changedFiles = (await git(worktree, "diff", "--name-only", `refs/remotes/origin/${config.base}...HEAD`)).stdout.split("\n").filter(Boolean);
			const findings = await scanBranch(worktree, `refs/remotes/origin/${config.base}`);
			if (findings.length > 0) {
				await writeFile(join(logDir, "secrets.log"), `${formatFindings(findings)}\n`);
				return { skipped: true, reason: `retro branch stopped by the secret scan (${findings.length} finding(s), secrets.log)` };
			}
			await push(worktree, branch);
			const title = (await readFile(join(logDir, "retro-title.txt"), "utf8").catch(() => "")).trim() || `Retro: learning loop ${stamp}`;
			const body = (await readFile(join(logDir, "retro-body.md"), "utf8").catch(() => "")).trim() || [
				`Retro pass over ${runs.length} run(s): ${runs.map((r) => r.cid).join(", ")}.`, "",
				`Before metrics: ${JSON.stringify(before)}`, "",
				"Evidence: `runs/_retro/" + slug + "/retro-evidence.md` and `decisions.jsonl`.", "",
				"This PR only edits agents/ and skills/; a human reviews and merges it.",
			].join("\n");
			const pr = await this.deps.gitHost.createDraft(worktree, config.base, branch, title, body);
			if (config.prLabel) await this.deps.gitHost.addLabel(worktree, pr, config.prLabel).catch(() => undefined);
			const next: RetroState = { lastRunAt: Date.now(), lastTicketIds: runs.map((r) => r.id), last: { at: Date.now(), branch, pr, before } };
			await saveRetroState(config.stateDir, next);
			await this.root.commit(async (tx) => {
				await addDecision(tx, { ticket: null, run: null, step: null, phase: null, actor: "agent:retro", kind: "retro", decision: "pr-opened", summary: `${title} (${changedFiles.length} file(s): ${changedFiles.join(", ")})`, evidence: { pr, file: `runs/_retro/${slug}/retro-evidence.md` }, model: modelName(model), skills: built.skills, lane: chain(this.deps.lanes, "retro").map(modelName) });
			}, context);
			return { skipped: false, pr, branch, tickets: runs.map((r) => r.cid), changedFiles };
		} finally {
			if (container !== null && created) await removeContainer(container);
			await repoLocked(async () => {
				await git(config.repo, "worktree", "remove", "--force", worktree);
				await rm(worktree, { recursive: true, force: true });
				await git(config.repo, "worktree", "prune");
			});
		}
	}

	/**
	 * Sentry "Fix this": a ClickUp ticket with the issue and its latest stack, then its pipeline. When
	 * the issue's ticket was deleted in ClickUp, a new one replaces it (the old one leaves the runs list).
	 */
	async fixIssue(issueId: string): Promise<{ ticketId: string }> {
		const inbox = await this.inbox();
		const issue = inbox.issues[issueId];
		if (issue === undefined) throw new Error(`no Sentry issue ${issueId} in the inbox`);
		let ticketId = issue.ticketId;
		const replaced = ticketId;
		if (ticketId !== null) {
			const old = await this.ticket(ticketId);
			const gone = !(await this.live(old)) && (old?.gone === true || (await this.deps.tracker.info(ticketId).then(() => false, (e: unknown) => e instanceof TicketGone)));
			if (gone) ticketId = null;
		}
		if (ticketId === null) {
			const event = await this.deps.sentry?.latestEvent(issueId).catch(() => null);
			const { name, markdown } = ticketFor(issue, inbox.environment, event ?? null);
			const created = await this.deps.tracker.create(this.deps.config.clickup.sentryListId, name, markdown, ["sentry"]);
			ticketId = created.id;
			const id = ticketId;
			await this.root.commit(async (tx) => {
				const doc = await tx.doc(SentryInbox);
				const row = doc.issues[issueId];
				if (row) Object.assign(row, { triage: "ticketed", ticketId: id, triaged: Date.now() } satisfies Partial<Issue>);
				const ticket = (await tx.doc(TicketDoc, id, id)) as Ticket;
				ticket.source = { kind: "sentry", issueId, shortId: issue.shortId, permalink: issue.permalink };
				if (replaced !== null) {
					addEvent(ticket, { kind: "tracker", text: `New ClickUp ticket for ${issue.shortId}: the last one was deleted` });
					const old = (await tx.doc(TicketDoc, replaced, replaced)) as Ticket;
					addEvent(old, { kind: "tracker", level: "warn", text: `Replaced by a new ClickUp ticket (${id}): this one was deleted` });
					const index = await tx.doc(TicketIndex);
					index.ids = index.ids.filter((x) => x !== replaced);
				}
			}, context);
		}
		await this.start(ticketId);
		return { ticketId };
	}

	async triage(issueId: string, triage: "new" | "dismissed"): Promise<void> {
		await this.root.commit(async (tx) => {
			const row = (await tx.doc(SentryInbox)).issues[issueId];
			if (row === undefined) throw new Error(`no Sentry issue ${issueId}`);
			if (row.triage === "ticketed") throw new Error(`${row.shortId} already has a ticket`);
			Object.assign(row, { triage, triaged: triage === "new" ? null : Date.now() });
		}, context);
	}

	/** Sync Sentry now (the loop also syncs every SENTRY_POLL_INTERVAL). */
	async syncSentry(): Promise<{ issues: number; complete: boolean }> {
		if (this.deps.sentry === null) throw new Error("Sentry is not set up: set SENTRY_AUTH_TOKEN and SENTRY_ORG");
		const synced = await this.deps.sentry.issues().catch(async (error) => {
			const message = error instanceof Error ? error.message : String(error);
			await this.root.commit(async (tx) => {
				(await tx.doc(SentryInbox)).lastError = message;
			}, context);
			throw error;
		});
		await this.root.commit(async (tx) => {
			const inbox = await tx.doc(SentryInbox);
			mergeSync(inbox, synced.issues, synced.complete);
			Object.assign(inbox, { environment: this.deps.config.sentry.environment, lastSync: Date.now(), lastError: null });
		}, context);
		await this.matchSentryIncidents();
		return { issues: synced.issues.length, complete: synced.complete };
	}

	private sprintCache: { at: number; value: Awaited<ReturnType<Tracker["sprint"]>> } | null = null;
	/** Your tasks in the current sprint (cached 30 s), each with what the factory did with it. */
	async sprint(refresh = false) {
		if (refresh || this.sprintCache === null || Date.now() - this.sprintCache.at > 30_000) {
			this.sprintCache = { at: Date.now(), value: await this.deps.tracker.sprint() };
		}
		const { sprint, tasks } = this.sprintCache.value;
		const withFactory = [];
		for (const task of tasks) withFactory.push({ ...task, factory: (await this.ticket(task.id)) ?? null });
		return { sprint, tasks: withFactory };
	}

	/** Every live task: pipelines, their steps' generations and tools, the loops (example 24). */
	async graph() {
		const state = await this.harness.taskGraph(context);
		try {
			return state.value;
		} finally {
			state.dispose();
		}
	}


	/** Set a ticket's budget in USD (0 = no per-ticket limit); raising it resumes a paused ticket. */
	async setBudget(ref: string, budgetUsd: number): Promise<Ticket> {
		if (!Number.isFinite(budgetUsd) || budgetUsd < 0) throw new Error("budget must be a number >= 0");
		const ticketId = await this.deps.tracker.resolve(ref);
		if ((await this.ticket(ticketId)) === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		await this.edit(ticketId, (t) => {
			t.budgetUsd = budgetUsd;
			addEvent(t, { kind: "budget", text: budgetUsd > 0 ? `Ticket budget set to ${usd(budgetUsd)}` : "Ticket budget cleared" });
			if (t.paused?.reason === "ticket budget") {
				const spent = ticketUsage(t).cost;
				if (budgetUsd === 0 || budgetUsd > spent) {
					const held = Date.now() - t.paused.at;
					const step = t.steps.findLast((s) => s.status === "running");
					if (step) step.pausedMs = (step.pausedMs ?? 0) + held;
					t.paused = null;
					addEvent(t, { kind: "budget", text: `Continued: ticket budget raised to ${budgetUsd > 0 ? usd(budgetUsd) : "none"} after ${duration(held)}` });
				}
			}
		});
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
	}

	/** Per-ticket claim policy override (wait or warn). */
	async setClaimsMode(ref: string, mode: "wait" | "warn"): Promise<Ticket> {
		if (mode !== "wait" && mode !== "warn") throw new Error("claims mode must be wait or warn");
		const ticketId = await this.deps.tracker.resolve(ref);
		if ((await this.ticket(ticketId)) === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		await this.edit(ticketId, (t) => {
			t.claimsMode = mode;
			addEvent(t, { kind: "claim", text: `Claim policy set to ${mode}` });
		});
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
	}

	/** Active file claims across tickets (for the API and ticket detail). */
	async claims() {
		return Object.values((await this.harness.snapshot(ClaimsDoc, context))?.entries ?? {});
	}

	/** A short container/env pairing for running commands or an agent on a finished ticket worktree. */
	private async ticketEnv(ticket: Ticket) {
		const { config } = this.deps;
		const container = containerName(config, ticket.cid);
		if (container !== null) {
			const caches: string[] = [];
			for (const b of config.backends) {
				const tree = backendTree(ticket.worktree!, b.name);
				if (await stat(tree).then(() => true, () => false)) caches.push(backendCache(config.dataDir, b.name));
			}
			const backendMounts = caches.length === 0 ? [] : [backendsDir(ticket.worktree!), ...caches].flatMap((dir) => ["-v", `${dir}:${dir}`]);
			await removeContainer(container);
			await ensureContainer({
				name: container, image: config.sandboxImage, worktree: ticket.worktree!, run: ticket.run!,
				gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
				cacheVolume: config.cacheVolume, extraArgs: [...backendMounts, ...config.sandboxArgs],
				index: { dir: config.indexDir, scope: indexScope(ticket.cid) },
			});
		}
		const identity = await gitIdentity(config.repo);
		const cell = cellEnv({ cid: ticket.cid, slot: ticket.slot ?? 0, hooksDir: join(ticket.run!, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity });
		const envFor = this.deps.envFor ?? (config.sandbox === "docker" ? dockerEnv : nodeEnvWith(config.indexDir));
		return { env: envFor({ worktree: ticket.worktree!, run: ticket.run!, cell, container }), container };
	}

	/** Run one verifier command in the ticket's environment, output in RUN_DIR/<logName>. */
	private async execTicket(ticket: Ticket, command: string, logName: string): Promise<{ code: number; tail: string }> {
		const { env, container } = await this.ticketEnv(ticket);
		try {
			const file = join(ticket.run!, logName);
			await writeFile(file, "");
			let pending = Promise.resolve();
			const result = await env.exec(command, {
				cwd: ticket.worktree!,
				timeout: Math.max(1, Math.round(this.deps.config.agentTimeoutMs / 1000)),
				onOutput: (text) => {
					pending = pending.then(() => import("node:fs/promises").then((fs) => fs.appendFile(file, text)));
				},
			}, context);
			await pending;
			if (!result.ok) {
				const tail = `[factory] ${result.error.code}: ${result.error.message}`;
				await writeFile(file, `${tail}\n`);
				return { code: 124, tail };
			}
			const text = await readFile(file, "utf8").catch(() => "");
			return { code: result.value.exitCode, tail: text.split("\n").slice(-80).join("\n") };
		} finally {
			if (container !== null) await removeContainer(container);
		}
	}

	/** Run a read-only agent (intent or runtime) on a ticket in its worktree; returns the agent failure or null. */
	private async runTicketAgent(ticket: Ticket, role: "intent" | "runtime", round: number, extra: string): Promise<string | null> {
		const { config } = this.deps;
		const coder = ticket.steps.findLast((s) => s.role === "code" && s.status === "done");
		const avoid = coder === undefined ? null : family(parseModel(coder.model)!);
		const picked = await pickModel({ lanes: this.deps.lanes, models: this.deps.models, role, attempt: 1, avoidFamily: avoid, skip: () => null });
		const model = picked.model ?? (avoid === null ? null : (await pickModel({ lanes: this.deps.lanes, models: this.deps.models, role, attempt: 1, avoidFamily: null, skip: () => null })).model);
		if (model === null) return `no model left for the ${role} agent`;
		const built = await buildPrompt({
			here: config.here, role, round, cid: ticket.cid, branch: ticket.branch!, base: config.base, run: ticket.run!, worktree: ticket.worktree!,
			pr: ticket.pr, verifyCmd: config.verifyCmd, portBase: config.cellPortStart + (ticket.slot ?? 0) * config.cellPortSpan,
			portSpan: config.cellPortSpan, repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath,
			lessons: await readLessons(config.stateDir, role), index: config.indexAuto, log: (line) => this.deps.log?.(`${ticket.cid} ${line}`),
		});
		const prompt = `${built.prompt}${extra}`;
		const name = `${role}-${round}-revalidate`;
		const conversationId = await this.root.commit(async (tx) => {
			const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, conversation.id, { model, cwd: ticket.worktree!, extensions: STEP_EXTENSIONS, tools: null, modelTools: null });
			Object.assign(await tx.doc(StepDoc, conversation.id), { ticketId: ticket.id, name, role, worktree: ticket.worktree!, run: ticket.run!, slot: ticket.slot ?? 0 });
			return conversation.id;
		}, context);
		const handle = await this.harness.conversation(conversationId as ConversationId, context);
		if (handle === undefined) return "the agent conversation is gone";
		const submission = await handle.submit({ type: "input", content: prompt, requestId: `${name}:${ticket.checkedBaseSha ?? ""}` }, context);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
		const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
		if (settled === "timeout") {
			await handle.abort(context).catch(() => undefined);
			return `timed out after ${Math.round(config.agentTimeoutMs / 1000)}s`;
		}
		return settled.status === "done" ? null : (settled.reason ?? "failed");
	}

	/**
	 * Revalidate open tickets after origin/<BASE> moves: only tickets whose claims, branch diff or
	 * spec/plan mention a changed file (or any ticket when a manifest/lockfile changed) are merged,
	 * verified and checked by the intent agent. HOLDS updates checkedBaseSha and pushes quietly;
	 * STALE or a failed check blocks the ticket with a dashboard notice and no push. BASE itself is
	 * never changed and nothing is force-pushed.
	 */
	async revalidateBase(): Promise<{ baseSha: string | null; changed: number; checked: string[]; stale: string[]; skipped: string[] }> {
		const { config } = this.deps;
		const log = (line: string) => this.deps.log?.(line);
		const out = { baseSha: null as string | null, changed: 0, checked: [] as string[], stale: [] as string[], skipped: [] as string[] };
		const fetched = await repoLocked(() => git(config.repo, "fetch", "-q", "origin", config.base));
		if (fetched.code !== 0) {
			log(`base revalidation: git fetch origin ${config.base}: ${fetched.stderr.trim().slice(0, 200)}`);
			return out;
		}
		const baseSha = (await git(config.repo, "rev-parse", "--verify", `refs/remotes/origin/${config.base}`)).stdout.trim();
		if (baseSha === "") return out;
		out.baseSha = baseSha;
		const tickets = await this.tickets();
		const affected: Ticket[] = [];
		for (const ticket of tickets) {
			if (ticket.worktree === null || ticket.run === null || !ticket.checkedBaseSha || ticket.checkedBaseSha === baseSha) continue;
			if (ticket.state === "stopped" || ticket.state === "blocked") continue;
			if (!(await stat(ticket.worktree).then(() => true, () => false))) continue;
			const diff = await git(ticket.worktree, "diff", "--name-only", `${ticket.checkedBaseSha}..refs/remotes/origin/${config.base}`);
			let changed = diff.code === 0 ? diff.stdout.split("\n").filter(Boolean) : [];
			if (diff.code !== 0) {
				const fallback = await git(config.repo, "diff", "--name-only", `${baseSha}~1..${baseSha}`);
				changed = fallback.code === 0 ? fallback.stdout.split("\n").filter(Boolean) : ["*"];
			}
			if (changed.length === 0) {
				await this.edit(ticket.id, (t) => { t.checkedBaseSha = baseSha; });
				continue;
			}
			const claims = ticket.claims?.claims ?? [];
			const branchFiles = ticket.baseSha ? (await git(ticket.worktree, "diff", "--name-only", `${ticket.baseSha}...HEAD`)).stdout.split("\n").filter(Boolean) : [];
			const files = [...claims.flatMap((c) => c.paths), ...branchFiles];
			const specPlan = `${await readFile(join(ticket.run, "spec.md"), "utf8").catch(() => "")}\n${await readFile(join(ticket.run, "plan.md"), "utf8").catch(() => "")}`;
			const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const hit = changed.some((file) => {
				if (file === "*" || isSharedPath(file)) return true;
				if (files.some((claimed) => pathConflict(file, claimed))) return true;
				const base = file.split("/").at(-1) ?? file;
				const stem = base.replace(/\.[^.]+$/, "");
				return (base.length >= 4 && new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(base)}([^A-Za-z0-9_]|$)`).test(specPlan))
					|| (stem.length >= 4 && new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(stem)}([^A-Za-z0-9_]|$)`).test(specPlan));
			});
			if (!hit) {
				await this.edit(ticket.id, (t) => { t.checkedBaseSha = baseSha; });
				continue;
			}
			const live = ticket.taskId !== null && (await this.harness.getTask(ticket.taskId as TaskId, context))?.state.status !== "terminal";
			if (live) {
				out.skipped.push(ticket.id);
				continue;
			}
			affected.push(ticket);
		}
		out.changed = affected.length;
		for (const ticket of affected.slice(0, config.baseRevalidateMax)) {
			const stale = await this.revalidateTicket(ticket, baseSha);
			if (stale === null) out.checked.push(ticket.id);
			else out.stale.push(ticket.id);
		}
		if (affected.length > config.baseRevalidateMax) log(`base revalidation: ${affected.length - config.baseRevalidateMax} ticket(s) over BASE_REVALIDATE_MAX=${config.baseRevalidateMax} wait for the next pass`);
		return out;
	}

	/** One ticket's base-move revalidation; returns null on HOLDS, or the stale reason string. */
	private async revalidateTicket(ticket: Ticket, baseSha: string): Promise<string | null> {
		const { config } = this.deps;
		const intentN = (ticket.intentChecks ?? 0) + 1;
		const fromSha = ticket.checkedBaseSha ?? ticket.baseSha ?? baseSha;
		const changed = (await git(ticket.worktree!, "diff", "--name-only", `${fromSha}..${baseSha}`)).stdout.split("\n").filter(Boolean);
		const block = async (reason: string) => {
			const text = `base moved to ${baseSha.slice(0, 7)}: ${reason}; merge origin/${config.base} into ${ticket.branch} and fix, then Run again`;
			const cleanReason = redact(text).text;
			await this.edit(ticket.id, (t) => {
				t.state = "blocked";
				t.blocked = cleanReason;
				t.intentChecks = intentN;
				t.baseMoved = { sha: baseSha, stale: true, files: changed.slice(0, 50), reason: redact(reason).text, at: Date.now() };
				addEvent(t, { kind: "base", level: "error", text: cleanReason });
			});
			if (ticket.pr !== null && ticket.worktree !== null) {
				await this.deps.gitHost.comment(ticket.worktree, ticket.pr, cleanReason).catch(() => undefined);
			}
			this.deps.log?.(`${ticket.cid} base moved to ${baseSha.slice(0, 7)}: ${reason}`);
			return reason;
		};
		const merged = await git(ticket.worktree!, "merge", "--no-edit", `refs/remotes/origin/${config.base}`);
		if (merged.code !== 0) {
			const conflicts = (await gitOk(ticket.worktree!, "status", "--porcelain")).split("\n").filter((l) => /^(?:UU|AA|DD|AU|UA|DU|UD)/.test(l)).map((l) => l.slice(3).trim());
			await git(ticket.worktree!, "merge", "--abort");
			return await block(`origin/${config.base} conflicts with ${ticket.branch}: ${conflicts.join(", ") || "unknown files"}`);
		}
		if (config.verifyCmd) {
			const verified = await this.execTicket(ticket, config.verifyCmd, `verify-base-${baseSha.slice(0, 7)}.log`);
			if (verified.code !== 0) {
				await this.edit(ticket.id, (t) => addEvent(t, { kind: "verify", level: "error", text: `VERIFY_CMD fails after base move to ${baseSha.slice(0, 7)} (verify-base-${baseSha.slice(0, 7)}.log)` }));
				return await block(`VERIFY_CMD failed after merging the base (exit ${verified.code}, verify-base-${baseSha.slice(0, 7)}.log): ${verified.tail.split("\n").slice(-3).join(" ").slice(0, 200)}`);
			}
		}
		if (config.runtimeCheck && changed.some((f) => /\.(?:tsx|jsx|css|scss|html)$/i.test(f)) && (await hasRole(config.here, "runtime"))) {
			const failed = await this.runTicketAgent(ticket, "runtime", intentN, `\n\nBase move re-check: origin/${config.base} moved to ${baseSha}. Changed files: ${changed.join(", ") || "(none listed)"}. Re-check the UI behavior affected by this merge and write RUN_DIR/runtime.md with VERDICT: PASS or FAIL.`);
			const check = await readFile(join(ticket.run!, "runtime.md"), "utf8").catch(() => "");
			if (failed !== null || /^VERDICT: FAIL$/m.test(check) || !/^VERDICT: PASS$/m.test(check)) {
				return await block(`browser check after base move did not pass${failed ? ` (${failed})` : ""} (runtime.md)`);
			}
		}
		if (await hasRole(config.here, "intent")) {
			const failed = await this.runTicketAgent(ticket, "intent", intentN, `\n\nBase move details: origin/${config.base} moved from ${fromSha.slice(0, 12)} to ${baseSha.slice(0, 12)}. Changed files: ${changed.join(", ") || "(none listed)"}. Read RUN_DIR/spec.md and RUN_DIR/plan.md, run \`git diff ${fromSha}..${baseSha}\` and inspect the merged HEAD, then write RUN_DIR/intent-${intentN}.md with a short reason and the last line exactly VERDICT: HOLDS or VERDICT: STALE.`);
			const verdictText = await readFile(join(ticket.run!, `intent-${intentN}.md`), "utf8").catch(() => "");
			const verdict = /^VERDICT: (HOLDS|STALE)\s*$/mi.exec(verdictText)?.[1]?.toUpperCase() ?? null;
			if (failed !== null || verdict === null) return await block(`intent check failed${failed ? ` (${failed})` : ""} (intent-${intentN}.md)`);
			if (verdict === "STALE") return await block(`intent STALE after base move (intent-${intentN}.md): the spec's assumptions may no longer hold`);
		}
		try {
			await push(ticket.worktree!, ticket.branch!);
		} catch (error) {
			return await block(`git push origin ${ticket.branch}: ${error instanceof Error ? error.message : String(error)}`);
		}
		const intentAvailable = await hasRole(config.here, "intent");
		await this.edit(ticket.id, (t) => {
			t.checkedBaseSha = baseSha;
			t.intentChecks = intentN;
			t.baseMoved = null;
			addEvent(t, { kind: "base", text: `Base moved to ${baseSha.slice(0, 7)} (${changed.length} changed file(s)): merged and verified${intentAvailable ? `, intent HOLDS (intent-${intentN}.md)` : ""}` });
		});
		return null;
	}


	/**
	 * Free disk: a worktree is removed when its PR is merged or closed (a merged PR's local branch
	 * goes too), or when its ticket has been idle for `days`. Running tickets are never touched.
	 */
	async gc(days = this.deps.config.gcDays): Promise<string[]> {
		const done: string[] = [];
		for (const ticket of await this.tickets()) {
			if (ticket.worktree === null || ticket.branch === null) continue;
			if (ticket.taskId !== null && (await this.harness.getTask(ticket.taskId as TaskId, context))?.state.status !== "terminal") continue;
			if (!(await stat(ticket.worktree).then(() => true, () => false))) continue;
			const pr = ticket.pr === null ? null : await this.deps.gitHost.state(ticket.worktree, ticket.branch).catch(() => null);
			const idle = Date.now() - ticket.updated > days * 86_400_000;
			if (pr !== "MERGED" && pr !== "CLOSED" && !idle) continue;
			await this.removeTicketTrees(ticket.worktree);
			let why = pr === "MERGED" || pr === "CLOSED" ? `PR ${pr.toLowerCase()}` : `idle more than ${days} days`;
			if (pr === "MERGED" && (await git(this.deps.config.repo, "branch", "-q", "-D", ticket.branch)).code === 0) why += ", local branch deleted";
			if ((pr === "MERGED" || pr === "CLOSED") && this.deps.gitHost.deleteAssets !== undefined) {
				const m = /\/pull\/(\d+)/.exec(ticket.pr ?? "");
				if (m !== null) await this.deps.gitHost.deleteAssets(this.deps.config.repo, `factory-assets/${m[1]}`).catch(() => undefined);
			}
			const name = containerName(this.deps.config, ticket.cid);
			if (name !== null) await removeContainer(name);
			await removeEgress(this.deps.config, ticket.cid);
			done.push(`removed worktree ${ticket.cid} (${why})`);
		}
		done.push(...(await gcWarm(this.deps.config, days)));
		await git(this.deps.config.repo, "worktree", "prune");
		await git(this.deps.config.repo, "gc", "--auto", "--quiet");
		return done;
	}

	async close(): Promise<void> {
		if (this.budgetTimer !== null) clearInterval(this.budgetTimer);
		if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
		if (this.feedbackTimer !== null) clearInterval(this.feedbackTimer);
		if (this.prTimer !== null) clearInterval(this.prTimer);
		if (this.knowledgeTimer !== null) clearInterval(this.knowledgeTimer);
		await this.harness.close(context);
		await this.throttle.flush();
		if (this.lock !== null) await rm(this.lock, { force: true });
	}
}

/** AUTO_PICKUP=1: every POLL_INTERVAL, start the pipelines of tickets assigned to you (a durable loop). */
function createPickup(config: Config, tracker: Tracker, log: (line: string) => void) {
	return defineTask<null, { phase: "poll"; n: number } | { phase: "wait"; n: number; until: number }, null>({
		name: "factory.pickup",
		version: 1,
		initial: () => ({ phase: "poll", n: 0 }),
		phases: {
			poll: async (task, runtime, ctx) => {
				const found = await tracker.pickup().catch((e) => {
					log(`pickup: tracker failed: ${e instanceof Error ? e.message : e}`);
					return [];
				});
				const until = Date.now() + config.pollSeconds * 1000;
				await runtime.commit(async (tx) => {
					// Start what is not running or blocked; the pipeline itself waits for a free slot.
					for (const { id, status } of found) {
						const ticket = (await tx.doc(TicketDoc, id, id)) as Ticket;
						if (ticket.state === "blocked" || ticket.state === "in_review") continue;
						if (ticket.taskId !== null && (await tx.task(ticket.taskId as TaskId))?.state.status !== "terminal") continue;
						const build = status.toLowerCase() === config.statuses.approved.toLowerCase();
						const Pipeline = runtime.registry.task("factory.pipeline");
						if (Pipeline === undefined) break;
						ticket.taskId = await tx.createTask(Pipeline as never, { ticketId: id, gate: config.specGate, build, fresh: false } as never, { ownership: { kind: "conversation" }, background: true });
						Object.assign(ticket, { state: "queued", phase: "queued", created: ticket.created || Date.now(), updated: Date.now() });
						const index = await tx.doc(TicketIndex);
						if (!index.ids.includes(id)) index.ids.unshift(id);
					}
					return { status: "running", checkpoint: { phase: "wait", n: task.state.checkpoint.n + 1, until } };
				}, ctx);
			},
			wait: async (task, runtime, ctx) => {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, Math.max(0, task.state.checkpoint.until - Date.now()));
					runtime.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
				});
				if (runtime.signal.aborted) return;
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "poll", n: task.state.checkpoint.n } }), ctx);
			},
		},
		abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
}

/** Durable base watcher: wakes once per BASE_WATCH_INTERVAL and revalidates open tickets when BASE moved. */
function createBaseWatch(config: Config, log: (line: string) => void, tick: () => Promise<unknown>) {
	return defineTask<null, { phase: "wait"; until: number; n: number } | { phase: "poll"; n: number }, null>({
		name: "factory.base-watch",
		version: 1,
		initial: () => ({ phase: "wait", until: Date.now() + config.baseWatchSeconds * 1000, n: 0 }),
		phases: {
			wait: async (task, runtime, ctx) => {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, Math.max(0, task.state.checkpoint.until - Date.now()));
					runtime.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
				});
				if (runtime.signal.aborted) return;
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "poll", n: task.state.checkpoint.n } }), ctx);
			},
			poll: async (task, runtime, ctx) => {
				const error = await tick().then(() => null, (e) => (e instanceof Error ? e.message : String(e)));
				if (error !== null) log(`base watch: ${error}`);
				const until = Date.now() + config.baseWatchSeconds * 1000;
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", until, n: task.state.checkpoint.n + 1 } }), ctx);
			},
		},
		abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
}

/** The durable scheduled-trigger loop (like the Sentry loop): the next wake time is in the checkpoint. */
function createTriggerSync(config: Config, log: (line: string) => void, tick: () => Promise<void>) {
	const intervals = config.triggers.triggers.filter((t) => t.enabled && t.intervalSeconds > 0).map((t) => t.intervalSeconds * 1000);
	const every = Math.max(1000, Math.min(30_000, ...intervals));
	return defineTask<null, { phase: "poll"; n: number } | { phase: "wait"; n: number; until: number }, null>({
		name: "factory.triggers",
		version: 1,
		initial: () => ({ phase: "poll", n: 0 }),
		phases: {
			poll: async (task, runtime, ctx) => {
				const error = await tick().then(() => null, (e) => (e instanceof Error ? e.message : String(e)));
				if (error !== null) log(`triggers: ${error}`);
				const until = Date.now() + every;
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", n: task.state.checkpoint.n + 1, until } }), ctx);
			},
			wait: async (task, runtime, ctx) => {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, Math.max(0, task.state.checkpoint.until - Date.now()));
					runtime.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
				});
				if (runtime.signal.aborted) return;
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "poll", n: task.state.checkpoint.n } }), ctx);
			},
		},
		abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process is there, it belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/**
 * state/factory.pid: one process owns the session. The whole file is written under a temporary name
 * and linked into place: the link is atomic and fails when another owner linked first, so two starts
 * cannot both pass a check and then both write. A pid from a dead process is taken over.
 */
async function takeLock(path: string): Promise<string> {
	const tmp = `${path}.${process.pid}`;
	await writeFile(tmp, String(process.pid));
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				await link(tmp, path);
				return path;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const pid = Number((await readFile(path, "utf8").catch(() => "")).trim());
			if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) {
				throw new Error(`another factory (pid ${pid}) owns ${path.replace(/factory\.pid$/, "factory.sqlite")}: talk to it (ff status), or stop it first`);
			}
			// It looks stale. Claim it with an atomic rename, so only one process removes it.
			const claimed = `${path}.stale.${process.pid}.${attempt}`;
			try {
				await rename(path, claimed);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			const now = Number((await readFile(claimed, "utf8").catch(() => "")).trim());
			if (now !== pid) {
				// A live owner linked between the read and the rename: give its file back and look again.
				await link(claimed, path).catch(() => undefined);
				await rm(claimed, { force: true });
				continue;
			}
			// No live owner: a crash left the file, or its owner died. Take it over.
			await rm(claimed, { force: true });
		}
		throw new Error(`could not take ${path}: another process keeps taking it`);
	} finally {
		await rm(tmp, { force: true });
	}
}

export const _test = { takeLock, writeFile, BUDGET };
