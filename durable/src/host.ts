// The factory host: one process owns the factory's Pi Durable session (state/factory.sqlite) and runs
// everything in it (examples 06-harness, 13-recovery, 31-reload-and-restart): the ticket pipelines,
// their agent steps, the Sentry sync and the tracker pickup. Opening it resumes all of them where the
// last process stopped. Other clients (the CLI, the dashboard) talk to this process, never to the file.
import { copyFile, link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
import { addEvent, type Issue, SentryInbox, StepDoc, type StepUsage, type Ticket, TicketDoc, TicketIndex } from "./docs.ts";
import { containerName, dockerEnv, type EnvFactory, nodeEnvWith, reapOrphans, removeContainer } from "./env.ts";
import { cellEnv, git, gitIdentity, removeWorktree, useOriginUrl } from "./git.ts";
import type { GitHost, OpenPull } from "./github.ts";
import { chain, type Lanes, modelName, parseModel, pickModel, plannedModels, roles, saveLanes, setModel } from "./lanes.ts";
import { learn, readLessons } from "./lessons.ts";
import { createPipeline, duration, type PipelineInput, PHASES, sumUsage } from "./pipeline.ts";
import { buildPrompt, FactoryAgent, STEP_EXTENSIONS } from "./roles.ts";
import { createSentrySync, mergeSync, type SentryApi, ticketFor } from "./sentry.ts";
import { Throttle, type ThrottleStatus } from "./throttle.ts";
import { redact } from "./secrets.ts";
import { TicketGone, type Tracker } from "./tracker.ts";

const context = BACKGROUND_CONTEXT;
export const STEER_PREFIX = "Steer from the person watching this run (follow it; where it conflicts with earlier instructions, it wins):";

/** The background loops this factory runs, so a restart does not start a second one. */
const Loops = defineDoc<{ sentry: number | null; pickup: number | null }>({
	kind: "factory.loops",
	version: 1,
	scope: "session",
	initial: () => ({ sentry: null, pickup: null }),
});

export type HostDeps = {
	readonly config: Config;
	readonly models: Models;
	/** Changed in place when you save a model in Settings: the next step uses it. */
	readonly lanes: Lanes;
	/** Where Settings saves the lanes (LANES_FILE). None: the change lasts until a restart. */
	readonly lanesFile?: string;
	readonly tracker: Tracker;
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

export type StartOptions = { gate?: boolean; build?: boolean; fresh?: boolean; autoApprove?: boolean; pickModels?: boolean };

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
	cost: number;
	ms: number;
	rows: {
		cid: string; title: string; state: string;
		judge: number | null; met: number; criteria: number;
		reviews: number; pass: boolean; repairs: number; verifies: number; human: number; rework: boolean;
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
	/** When the last human-feedback sweep ran (POLL_INTERVAL between sweeps). */
	private feedbackAt = 0;	/** Provider session id -> ticket id, for the throttle (filled as steps are looked up). */
	private readonly sessions = new Map<string, string>();

	private constructor(harness: Harness, root: Conversation, deps: HostDeps, Pipeline: Factory["Pipeline"], lock: string | null, throttle: Throttle, wake: (ticketId?: string) => void) {
		this.wake = wake;
		this.harness = harness;
		this.root = root;
		this.deps = deps;
		this.Pipeline = Pipeline;
		this.lock = lock;
		this.throttle = throttle;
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
		// Every model request goes through the throttle: rate limits, the daily budget, paused tickets.
		let factory: Factory | undefined;
		const throttle = await Throttle.open(config.limits, {
			file: deps.memory ? null : join(config.stateDir, "usage.json"),
			hold: (sessionId) => factory?.holdReason(sessionId) ?? Promise.resolve(null),
		});
		const models = throttle.wrap(deps.models);
		const { Pipeline, extension, wake } = createPipeline({
			config, tracker: deps.tracker, gitHost: deps.gitHost, lanes: deps.lanes, models, envFor, identity, log,
			gatePollMs: deps.gatePollMs, admitPollMs: deps.admitPollMs,
		});
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(FactoryAgent);
		registry.install(extension);
		const SentrySync = deps.sentry === null ? null : createSentrySync({ config, api: deps.sentry, log });
		if (SentrySync !== null) registry.install(defineExtension({ name: "factory-sentry", tasks: [SentrySync] }));
		const Pickup = createPickup(config, deps.tracker, log);
		registry.install(defineExtension({ name: "factory-pickup", tasks: [Pickup] }));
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
					return envFor({ worktree: step.worktree, run: step.run, cell, container: containerName(config, cid) });
				},
				onReport: (error) => log(`pi-durable: ${error instanceof Error ? error.message : String(error)}`),
			},
			context,
		);
		const root = await harness.root(context);
		factory = new Factory(harness, root, deps, Pipeline, lock, throttle, wake);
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
			await factory.ensureLoops(config.sentry.token !== "" && config.sentry.org !== "" ? SentrySync : null, config.autoPickup ? Pickup : null);
			harness.resume(); // every pipeline, step and loop continues where the last process stopped
			const watched = factory;
			watched.budgetTimer = setInterval(() => void watched.watchBudget().catch((e) => log(`budget: ${e instanceof Error ? e.message : e}`)), 15_000);
			watched.budgetTimer.unref();
			// Once a minute: if a served PR merged or closed, read what people said and learn from it.
			watched.feedbackTimer = setInterval(() => void watched.checkHumanFeedback().catch((e) => log(`feedback: ${e instanceof Error ? e.message : e}`)), 60_000);
			watched.prTimer = setInterval(() => void watched.syncBoardPrs().catch((e) => log(`board pr sync: ${e instanceof Error ? e.message : e}`)), config.pollSeconds * 1000);
			watched.feedbackTimer.unref();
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
	private async ensureLoops(sentry: ReturnType<typeof createSentrySync> | null, pickup: ReturnType<typeof createPickup> | null) {
		await this.root.commit(async (tx) => {
			const loops = await tx.doc(Loops);
			const live = async (id: number | null) => id !== null && (await tx.task(id as TaskId))?.state.status !== "terminal";
			const background = { ownership: { kind: "conversation" }, background: true } as const;
			if (sentry !== null && !(await live(loops.sentry))) loops.sentry = await tx.createTask(sentry, null, background);
			if (pickup !== null && !(await live(loops.pickup))) loops.pickup = await tx.createTask(pickup, null, background);
		}, context);
	}

	/** Start a ticket's pipeline, or return the one already running for it. */
	async start(ref: string, options: StartOptions = {}): Promise<{ ticketId: string; taskId: number; started: boolean }> {
		const ticketId = await this.deps.tracker.resolve(ref);
		// A ticket the factory has not run yet must exist in the tracker: no row for a typo.
		const known = await this.ticket(ticketId);
		if (!known || known.created === 0) await this.deps.tracker.info(ticketId);
		const input: PipelineInput = {
			ticketId,
			gate: options.gate ?? this.deps.config.specGate,
			build: options.build ?? false,
			fresh: options.fresh ?? false,
		};
		const Pipeline = this.Pipeline;
		return this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			if (ticket.taskId !== null && (await tx.task(ticket.taskId as TaskId))?.state.status !== "terminal") {
				return { ticketId, taskId: ticket.taskId, started: false };
			}
			// A ticket whose last run finished (its PR is in review) starts over.
			const run = ticket.state === "in_review" ? { ...input, fresh: true } : input;
			const taskId = await tx.createTask(Pipeline, run, { ownership: { kind: "conversation" }, background: true });
			const autoApprove = options.autoApprove ?? false;
			Object.assign(ticket, { taskId, state: "queued", phase: "queued", blocked: null, paused: null, gone: false, mode: input.build ? "build" : "full", autoApprove, pickModels: options.pickModels ?? false, modelsChosen: false });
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
	}

	/** Approve the spec of a ticket waiting at the gate. A note goes to the coder (and to the ticket). */
	async approve(ref: string, note = ""): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const before = await this.ticket(ticketId);
		if (before === undefined) throw new Error(`the factory has not seen ticket ${ref}`);
		if (note.trim() !== "") await this.deps.tracker.comment(ticketId, `Approved: ${note.trim()}`);
		await this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			ticket.approved = { at: Date.now(), note: note.trim() };
			ticket.updated = Date.now();
			addEvent(ticket, { kind: "gate", text: `Spec approved${note.trim() ? `, with a note for the coder: ${note.trim().slice(0, 200)}` : ""}` });
		}, context);
		this.wake(ticketId); // the gate sees it now, not at its next poll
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
	async setAutoApprove(ref: string, on: boolean): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (!(await this.live(ticket))) throw new Error(`ticket ${ref} is not running`);
		await this.edit(ticketId, (t) => {
			t.autoApprove = on;
			addEvent(t, { kind: "gate", text: on ? "Auto-approve on: the spec and plan are approved without you" : "Auto-approve off: the build waits for your approval" });
		});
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
			catalog.push({ id: `${m.provider}/${m.id}`, name: m.name, login: login.get(m.provider)! });
		}
		return { lanes: lanes.lanes, aliases: lanes.aliases, roles: roles(lanes), catalog };
	}

	/**
	 * Settings: put `model` first in the role's chain for every ticket, from the next step on. `model`
	 * null: the role goes back to `resetTo`'s lane. Saved to LANES_FILE.
	 */
	async setLaneModel(role: string, model: string | null, resetTo?: string) {
		const { lanes } = this.deps;
		if (!roles(lanes).includes(role)) throw new Error(`no role "${role}"`);
		if (model !== null) this.knownModel(model);
		const before = chain(lanes, role).map(modelName)[0] ?? "none";
		const next = setModel(lanes, role, model, resetTo);
		if (this.deps.lanesFile) await saveLanes(this.deps.lanesFile, next);
		Object.assign(lanes, next);
		this.deps.log?.(`settings: ${role} ${before} -> ${model ?? `same as ${resetTo}`}`);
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
	async setTicketModels(ref: string, change: { role?: string; model?: string | null; confirm?: boolean }) {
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
				addEvent(t, { kind: "models", text: typeof model === "string" ? `You set ${role} to ${model}` : `${role} is back on its default model` });
			}
			if (confirm === true && t.modelsChosen !== true) {
				t.modelsChosen = true;
				addEvent(t, { kind: "models", text: "Models confirmed" });
			}
		});
		this.wake(ticketId);
		return this.ticketModels(ticketId);
	}

	private knownModel(model: string) {
		const ref = parseModel(model);
		if (ref === null || this.deps.models.getModel(ref.provider, ref.modelId) === undefined) throw new Error(`unknown model "${model}"`);
	}

	/** Stop a ticket: its pipeline and its running step are aborted; the worktree and branch stay. */
	async stop(ref: string): Promise<void> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (ticket?.taskId == null) throw new Error(`ticket ${ref} is not running`);
		await this.harness.abortTask(ticket.taskId as TaskId, context);
	}

	/** A message from you into the ticket's running agent step, placed after its current tool round. */
	async steer(ref: string, text: string): Promise<{ step: string }> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		const step = ticket?.steps.findLast((s) => s.status === "running");
		if (step === undefined) throw new Error(`no agent step of ${ref} is running`);
		const conversation = await this.harness.conversation(step.conversationId as ConversationId, context);
		if (conversation === undefined) throw new Error(`the conversation of ${step.name} is gone`);
		await conversation.submit({ type: "input", content: `${STEER_PREFIX}\n\n${text.trim()}`, whenBusy: "steer" }, context);
		await this.edit(ticketId, (t) => addEvent(t, { kind: "control", step: step.name, text: `Steer sent to ${step.name}: ${text.trim().slice(0, 300)}` }));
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
		});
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
		await this.root.commit(async (tx) => {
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

	/** Change a ticket's document (from outside its pipeline). */
	private edit(ticketId: string, change: (ticket: Ticket) => void): Promise<void> {
		return this.root.commit(async (tx) => {
			const ticket = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
			change(ticket);
			ticket.updated = Date.now();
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
	async pause(ref: string, reason = "you"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (!(await this.live(ticket))) throw new Error(`ticket ${ref} is not running`);
		if (ticket!.paused === null || ticket!.paused === undefined) {
			await this.edit(ticketId, (t) => {
				t.paused = { at: Date.now(), reason };
				const step = t.steps.findLast((s) => s.status === "running");
				const where = step ? `; ${step.name} finishes its current request, then waits` : "";
				addEvent(t, { kind: reason === BUDGET ? "budget" : "control", level: "warn", text: reason === BUDGET ? `Paused: ${this.throttle.budgetText()}${where}` : `Paused by ${reason}${where}` });
			});
		}
		return (await this.ticket(ticketId))!;
	}

	/** Continue a paused ticket where it held. A ticket paused for the budget waits for the budget. */
	async resume(ref: string, by = "you"): Promise<Ticket> {
		const ticketId = await this.deps.tracker.resolve(ref);
		const ticket = await this.ticket(ticketId);
		if (!ticket?.paused) throw new Error(`ticket ${ref} is not paused`);
		if (this.throttle.budgetReached()) throw new Error(`${this.throttle.budgetText()}: raise DAILY_BUDGET_USD (and restart) or wait until tomorrow`);
		await this.edit(ticketId, (t) => {
			if (!t.paused) return;
			const held = Date.now() - t.paused.at;
			const step = t.steps.findLast((s) => s.status === "running");
			if (step) step.pausedMs = (step.pausedMs ?? 0) + held;
			addEvent(t, { kind: t.paused.reason === BUDGET ? "budget" : "control", text: `Continued by ${by} after ${duration(held)}` });
			t.paused = null;
		});
		this.wake(ticketId);
		return (await this.ticket(ticketId))!;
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
					key, repo, number: pr.number, url: pr.url, title: pr.title, author: pr.author, branch: pr.branch, base: pr.base,
					headSha: pr.headSha, linkedTicket: linked?.id ?? old?.linkedTicket ?? null, age: pr.age, state: "open",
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
			await this.edit(ticket.id, (t) => {
				t.human = { at: Date.now(), state: feedback.state, comments, reworked };
				addEvent(t, { kind: "lesson", text: feedback.state === "OPEN" ? "PR still open: human feedback is not read yet" : `Human feedback read from the ${feedback.state} PR: ${comments.length === 0 ? "no comments" : `${comments.length} comment(s)`}${reworked ? ", and people changed the branch after the factory" : ""}` });
			});
			for (const comment of comments) await learn(config.stateDir, `Human review: ${comment}`, ticket.cid);
		}
	}

	/** Every 15 s: pause running tickets when the budget runs out; continue them when it is back. */
	private async watchBudget(): Promise<void> {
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
		const paused = (await this.ticket(ticketId))?.paused;
		return paused ? `${ticketId} is paused (${paused.reason === BUDGET ? this.throttle.budgetText() : `by ${paused.reason}`})` : null;
	}

	/** Model use: today's spend and limits, and what is waiting. */
	usage(): ThrottleStatus {
		return this.throttle.status();
	}

	/** The factory's quality numbers: judge scores, criteria, review rounds, repairs, checks, cost and time. */
	async scoreboard(): Promise<Scoreboard> {
		const tickets = await this.tickets();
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
			const name = containerName(this.deps.config, ticket.cid);
			if (name !== null) await removeContainer(name);
			done.push(`removed worktree ${ticket.cid} (${why})`);
		}
		await git(this.deps.config.repo, "worktree", "prune");
		await git(this.deps.config.repo, "gc", "--auto", "--quiet");
		return done;
	}

	async close(): Promise<void> {
		if (this.budgetTimer !== null) clearInterval(this.budgetTimer);
		if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
		if (this.feedbackTimer !== null) clearInterval(this.feedbackTimer);
		if (this.prTimer !== null) clearInterval(this.prTimer);		await this.harness.close(context);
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
