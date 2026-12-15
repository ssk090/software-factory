// The integrator stage: merge open factory PRs one by one into an integration branch (never BASE),
// resolve conflicts with a fresh read-write integrate agent in the same Docker sandbox, verify after
// every merged PR, scan for secrets and push each success. A failure stops the run without pushing
// the failed merge and leaves the worktree and logs for inspection; a rerun resumes from
// origin/<into> and skips PRs already integrated.
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type ConversationId, configure, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Config } from "./config.ts";
import { StepDoc } from "./docs.ts";
import { dockerEnv, ensureContainer, type EnvFactory, nodeEnvWith, removeContainer } from "./env.ts";
import { branchElsewhere, cellEnv, currentBranch, git, gitIdentity, gitOk, type GitIdentity, push, removeWorktree, repoLocked, writeGuardHooks } from "./git.ts";
import type { GitHost, OpenPull } from "./github.ts";
import { type Lanes, pickModel } from "./lanes.ts";
import { buildPrompt, FactoryAgent, STEP_EXTENSIONS } from "./roles.ts";
import { formatFindings, scanBranch } from "./secrets.ts";

export type IntegrateOptions = {
	/** The integration branch; default integration/factory. Never BASE. */
	into?: string;
	/** Label the factory's PRs have; default PR_LABEL. */
	label?: string;
	includeDrafts?: boolean;
	fresh?: boolean;
	/** Only these PR numbers. */
	prs?: number[];
};

export type IntegrateReport = {
	ok: boolean;
	into: string;
	merged: { pr: number; branch: string }[];
	skipped: { pr: number; branch: string; reason: string }[];
	blocked: { pr: number; branch: string; reason: string }[];
	worktree: string;
	logs: string;
};

export type IntegrateDeps = {
	readonly config: Config;
	readonly gitHost: GitHost;
	readonly models: Models;
	readonly lanes: Lanes;
	readonly envFor?: EnvFactory;
	readonly identity?: GitIdentity;
	readonly log?: (line: string) => void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function integrate(deps: IntegrateDeps, options: IntegrateOptions = {}): Promise<IntegrateReport> {
	const { config, gitHost, models, lanes } = deps;
	const context = BACKGROUND_CONTEXT;
	const log = (line: string) => deps.log?.(line);
	const into = (options.into ?? "integration/factory").trim();
	if (into === config.base) throw new Error(`--into cannot be BASE (${config.base})`);
	const slug = into.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "integration";
	const worktree = join(config.treesDir, `integration-${slug}`);
	const logDir = join(config.runsDir, "_integration", slug);
	await mkdir(logDir, { recursive: true });
	const logFile = join(logDir, "integrate.log");
	const say = async (line: string) => {
		log(line);
		await appendFile(logFile, `${new Date().toISOString()} ${line}\n`);
	};
	await writeFile(logFile, `# integrate ${into} (${new Date().toISOString()})\n`);

	const report: IntegrateReport = { ok: true, into, merged: [], skipped: [], blocked: [], worktree, logs: logDir };
	if (gitHost.listOpen === undefined) throw new Error("the git host cannot list open PRs (listOpen is missing)");
	const listed = (await gitHost.listOpen(config.repo, { label: options.label ?? config.prLabel, includeDrafts: options.includeDrafts === true }))
		.slice().sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.number - b.number);
	let prs: OpenPull[] = listed;
	if (options.prs !== undefined && options.prs.length > 0) {
		const wanted = new Set(options.prs);
		prs = listed.filter((pr) => wanted.has(pr.number));
		const missing = options.prs.filter((n) => !listed.some((pr) => pr.number === n));
		if (missing.length > 0) throw new Error(`not open factory PR(s): ${missing.map((n) => `#${n}`).join(", ")}`);
	}
	if (prs.length === 0) {
		await say("nothing to integrate");
		await writeFile(join(logDir, "report.json"), `${JSON.stringify(report, null, "\t")}\n`);
		return report;
	}

	const other = await branchElsewhere(config.repo, into, worktree);
	if (other !== null) throw new Error(`branch ${into} is checked out in ${other}: remove that worktree first`);
	await repoLocked(async () => {
		const fetchedBase = await git(config.repo, "fetch", "-q", "origin", config.base);
		if (fetchedBase.code !== 0) throw new Error(`git fetch origin ${config.base}: ${fetchedBase.stderr.trim()}`);
		const remoteInto = await git(config.repo, "ls-remote", "--heads", "origin", into);
		const hasRemote = remoteInto.code === 0 && remoteInto.stdout.trim() !== "";
		if (hasRemote) {
			const fetchedInto = await git(config.repo, "fetch", "-q", "origin", into);
			if (fetchedInto.code !== 0) throw new Error(`git fetch origin ${into}: ${fetchedInto.stderr.trim()}`);
		}
		await git(config.repo, "worktree", "remove", "--force", worktree);
		await rm(worktree, { recursive: true, force: true });
		await git(config.repo, "worktree", "prune");
		await mkdir(join(worktree, ".."), { recursive: true });
		const startRef = !options.fresh && hasRemote ? `refs/remotes/origin/${into}` : `refs/remotes/origin/${config.base}`;
		const added = await git(config.repo, "worktree", "add", "-q", "--no-track", "-B", into, worktree, startRef);
		if (added.code !== 0) throw new Error(`git worktree add ${worktree}: ${added.stderr.trim()}`);
		await say(`worktree ${worktree} on ${into} from ${startRef}`);
	});
	await writeGuardHooks(config.repo, logDir, "integration", into);

	const identity = deps.identity ?? (await gitIdentity(config.repo));
	const cell = cellEnv({ cid: "integration", slot: 0, hooksDir: join(logDir, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity });
	const envFor = deps.envFor ?? (config.sandbox === "docker" ? dockerEnv : nodeEnvWith(config.indexDir));
	const container = config.sandbox === "docker" ? `factory-integrate-${slug}` : null;
	let harness = null as Harness | null;
	let harnessRoot = null as Awaited<ReturnType<Harness["root"]>> | null;
	try {
		if (container !== null) {
			await ensureContainer({
				name: container, image: config.sandboxImage, worktree, run: logDir,
				gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
				cacheVolume: config.cacheVolume, extraArgs: [...config.sandboxArgs],
				index: { dir: config.indexDir, scope: "" },
			});
		}
		const exec = async (command: string, logName: string): Promise<number> => {
			const env = envFor({ worktree, run: logDir, cell, container });
			const file = join(logDir, logName);
			await writeFile(file, "");
			let pending = Promise.resolve();
			const result = await env.exec(command, {
				cwd: worktree,
				timeout: Math.max(1, Math.round(config.agentTimeoutMs / 1000)),
				onOutput: (text) => {
					pending = pending.then(() => appendFile(file, text));
				},
			}, context);
			await pending;
			if (!result.ok) {
				await appendFile(file, `\n[factory] ${result.error.code}: ${result.error.message}\n`);
				return 124;
			}
			return result.value.exitCode;
		};

		if (config.setupCmd) {
			const code = await exec(config.setupCmd, "setup.log");
			if (code !== 0) {
				report.ok = false;
				report.blocked.push({ pr: 0, branch: into, reason: `SETUP_CMD failed (exit ${code}, setup.log)` });
				await say(`BLOCKED setup: SETUP_CMD failed (exit ${code}, setup.log)`);
				return report;
			}
		}

		const agentFor = async (pr: OpenPull, conflicts: string[]) => {
			if (harness === null) {
				const registry = createRegistry();
				registry.install(CodingTools);
				registry.install(FactoryAgent);
				harness = await Harness.open(new MemoryStorage(), {
					models,
					registry,
					settings: { extensions: [], retry: { maxRetries: 2 } },
					env: async ({ conversationId, read }, envContext) => {
						const step = await read.snapshot(StepDoc, conversationId, envContext);
						if (step === undefined || step.worktree === "") return undefined;
						return envFor({ worktree: step.worktree, run: step.run, cell, container });
					},
				}, context);
				harnessRoot = await harness.root(context);
			}
			const picked = await pickModel({ lanes, models, role: "integrate", attempt: 1, avoidFamily: null, skip: () => null });
			if (picked.model === null) throw new Error(`no model left for the integrate agent: ${picked.skipped.join("; ")}`);
			const built = await buildPrompt({
				here: config.here, role: "integrate", round: 1, cid: "integration", branch: into, base: config.base, run: logDir, worktree,
				pr: `#${pr.number}`, verifyCmd: config.verifyCmd, portBase: config.cellPortStart, portSpan: config.cellPortSpan,
				repoSkillDirs: config.repoSkillDirs, skillsPath: config.skillsPath, index: false, log: (line) => log(line),
			});
			const prompt = `${built.prompt}\n\nConflict details: PR #${pr.number} (${pr.title}), branch ${pr.branch}, conflicting files: ${conflicts.join(", ")}. The merge is in progress in your worktree.`;
			const conversationId = await harnessRoot!.commit(async (tx) => {
				const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
				await configure(tx, conversation.id, { model: picked.model!, cwd: worktree, extensions: STEP_EXTENSIONS, tools: null, modelTools: null });
				Object.assign(await tx.doc(StepDoc, conversation.id), { ticketId: "integration", name: "integrate", role: "integrate", worktree, run: logDir, slot: 0 });
				return conversation.id;
			}, context);
			const handle = await harness.conversation(conversationId as ConversationId, context);
			if (handle === undefined) throw new Error("the integrate agent conversation is missing");
			const submission = await handle.submit({ type: "input", content: prompt, requestId: `integrate:${pr.number}:${conflicts.join(",")}` }, context);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), config.agentTimeoutMs)));
			const settled = await Promise.race([submission.wait(context), timeout]).finally(() => clearTimeout(timer));
			if (settled === "timeout") {
				await handle.abort(context).catch(() => undefined);
				throw new Error(`integrator agent timed out after ${Math.round(config.agentTimeoutMs / 1000)}s`);
			}
			if (settled.status !== "done") throw new Error(`integrator agent failed: ${settled.reason ?? "failed"}`);
		};

		for (const pr of prs) {
			await say(`Integrating PR #${pr.number} ${pr.branch}`);
			const fetched = await git(worktree, "fetch", "-q", "origin", pr.branch);
			if (fetched.code !== 0) {
				report.ok = false;
				report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `git fetch origin ${pr.branch}: ${fetched.stderr.trim()}` });
				await say(`BLOCKED #${pr.number}: git fetch origin ${pr.branch} failed`);
				break;
			}
			const already = await git(worktree, "merge-base", "--is-ancestor", `refs/remotes/origin/${pr.branch}`, "HEAD");
			if (already.code === 0) {
				report.skipped.push({ pr: pr.number, branch: pr.branch, reason: "already integrated" });
				await say(`SKIP #${pr.number}: already in ${into}`);
				continue;
			}
			const merged = await git(worktree, "merge", "--no-ff", "--no-edit", `refs/remotes/origin/${pr.branch}`);
			if (merged.code !== 0) {
				const conflicts = (await gitOk(worktree, "diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean);
				if (conflicts.length === 0) {
					await git(worktree, "merge", "--abort");
					report.ok = false;
					report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `git merge failed: ${(merged.stderr || merged.stdout).trim().slice(0, 500)}` });
					await say(`BLOCKED #${pr.number}: git merge failed`);
					break;
				}
				await writeFile(join(logDir, `conflict-${pr.number}.log`), `${merged.stdout}\n${merged.stderr}\nConflicting files:\n${conflicts.join("\n")}\n`);
				await say(`CONFLICT #${pr.number}: ${conflicts.join(", ")}: calling the integrate agent`);
				try {
					await agentFor(pr, conflicts);
				} catch (error) {
					report.ok = false;
					report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `integrator agent: ${message(error)}` });
					await say(`BLOCKED #${pr.number}: integrator agent: ${message(error)}`);
					break;
				}
				const unmerged = (await gitOk(worktree, "diff", "--name-only", "--diff-filter=U")).trim();
				if (unmerged !== "") {
					report.ok = false;
					report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `unmerged files remain after the integrate agent: ${unmerged.replace(/\n/g, ", ")}` });
					await say(`BLOCKED #${pr.number}: unmerged files remain`);
					break;
				}
				const dirty = (await gitOk(worktree, "status", "--porcelain")).trim();
				if (dirty !== "") {
					report.ok = false;
					report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `worktree is not clean after the integrate agent: ${dirty.split("\n").slice(0, 5).join(", ")}` });
					await say(`BLOCKED #${pr.number}: worktree is not clean after the integrate agent`);
					break;
				}
			}
			if (config.verifyCmd) {
				const code = await exec(config.verifyCmd, `verify-${pr.number}.log`);
				if (code !== 0) {
					report.ok = false;
					report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `VERIFY_CMD failed after #${pr.number} (exit ${code}, verify-${pr.number}.log): merge not pushed` });
					await say(`BLOCKED #${pr.number}: VERIFY_CMD failed (exit ${code}, verify-${pr.number}.log), merge not pushed`);
					break;
				}
				await say(`VERIFY_CMD passed after #${pr.number} (verify-${pr.number}.log)`);
			}
			const findings = await scanBranch(worktree, `refs/remotes/origin/${config.base}`);
			if (findings.length > 0) {
				await writeFile(join(logDir, `secrets-${pr.number}.log`), `${formatFindings(findings)}\n`);
				report.ok = false;
				report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `secret scan found ${findings.length} possible secret(s) after #${pr.number}: merge not pushed (secrets-${pr.number}.log)` });
				await say(`BLOCKED #${pr.number}: secret scan found ${findings.length} finding(s), merge not pushed`);
				break;
			}
			try {
				await push(worktree, into);
			} catch (error) {
				report.ok = false;
				report.blocked.push({ pr: pr.number, branch: pr.branch, reason: `git push origin ${into}: ${message(error)}` });
				await say(`BLOCKED #${pr.number}: git push origin ${into}: ${message(error)}`);
				break;
			}
			report.merged.push({ pr: pr.number, branch: pr.branch });
			await say(`MERGED #${pr.number} ${pr.branch} -> ${into} (${(await currentBranch(worktree)) || into})`);
		}
		return report;
	} finally {
		if (harness !== null) await harness.close(context).catch(() => undefined);
		if (container !== null) await removeContainer(container);
		if (report.ok) await removeWorktree(config.repo, worktree).catch(() => undefined);
		await writeFile(join(logDir, "report.json"), `${JSON.stringify(report, null, "\t")}\n`);
		await say(report.ok ? `Done: ${report.merged.length} merged, ${report.skipped.length} skipped, 0 blocked` : `Stopped: ${report.merged.length} merged, ${report.skipped.length} skipped, ${report.blocked.length} blocked: ${report.blocked[0]?.reason ?? ""}`);
	}
}
