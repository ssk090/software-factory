// The fresh verifier: a clean temporary worktree at the branch's HEAD, a new Docker container (or a
// clean host folder with SANDBOX=none), a clean SETUP_CMD and the read-only index. It never reuses
// the worker's container, node_modules, caches or uncommitted files, so a coder cannot make VERIFY_CMD
// pass by changing the environment. The temporary worktree and container are removed afterwards.
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import type { Config } from "./config.ts";
import type { Ticket } from "./docs.ts";
import { AgentExecutionEnv, agentShellEnv, DockerExecutionEnv, ensureContainer, removeContainer } from "./env.ts";
import { cellEnv, git, gitOk, type GitIdentity, head, repoLocked } from "./git.ts";
import { indexScope } from "./index/options.ts";

export type FreshVerifyResult = {
	ok: boolean;
	code: number;
	killed: boolean;
	tail: string;
	ms: number;
	setupFailed: boolean;
	setupLog: string | null;
	logFile: string;
};

const KILLED = /\bSIGKILL\b|\bKilled\b|JavaScript heap out of memory|\bENOMEM\b|out of memory|exit code 137\b/i;

/** Run one command in the fresh verifier environment and capture its output. */
async function runIn(env: { exec: (command: string, options: { cwd: string; timeout: number; onOutput?: (text: string) => void }, context: Context) => Promise<{ ok: true; value: { exitCode: number } } | { ok: false; error: { code: string; message: string } }> }, command: string, cwd: string, file: string, timeoutSeconds: number, context: Context): Promise<number> {
	await writeFile(file, "");
	let pending = Promise.resolve();
	const result = await env.exec(command, {
		cwd,
		timeout: timeoutSeconds,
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
}

/**
 * Verify the branch commit in a fresh environment. The caller removes nothing: this function
 * removes its temporary worktree and container in a finally block.
 */
export async function runFreshVerify(options: {
	config: Config;
	ticket: Ticket;
	round: number;
	command: string;
	context: Context;
	identity: GitIdentity;
	logName: string;
}): Promise<FreshVerifyResult> {
	const { config, ticket, round, command, context, identity } = options;
	const started = Date.now();
	const safeCid = ticket.cid.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "ticket";
	const freshTree = join(config.treesDir, `${safeCid}-fresh-${round}`);
	const container = config.sandbox === "docker" ? `factory-verify-${safeCid}-${round}` : null;
	const setupLog = `verify-fresh-${round}-setup.log`;
	let created = false;
	const finish = async (result: Omit<FreshVerifyResult, "ms" | "logFile" | "setupLog"> & { setupLog?: string | null }): Promise<FreshVerifyResult> => {
		return { ...result, setupLog: result.setupLog ?? null, ms: Date.now() - started, logFile: options.logName };
	};
	try {
		const sha = await head(ticket.worktree!);
		await repoLocked(async () => {
			await git(config.repo, "worktree", "remove", "--force", freshTree);
			await rm(freshTree, { recursive: true, force: true });
			await git(config.repo, "worktree", "prune");
			await mkdir(join(freshTree, ".."), { recursive: true });
			// A detached worktree at the branch commit: the worker's uncommitted files, node_modules and
			// container are not part of it.
			const added = await git(config.repo, "worktree", "add", "-q", "--detach", freshTree, sha);
			if (added.code !== 0) throw new Error(`fresh verifier worktree add: ${added.stderr.trim()}`);
		});
		let env: InstanceType<typeof DockerExecutionEnv> | InstanceType<typeof AgentExecutionEnv>;
		const cell = cellEnv({ cid: ticket.cid, slot: ticket.slot ?? 0, hooksDir: join(ticket.run!, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity });
		if (container !== null) {
			await removeContainer(container);
			await ensureContainer({
				name: container, image: config.sandboxImage, worktree: freshTree, run: ticket.run!,
				gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
				cacheVolume: config.cacheVolume, extraArgs: config.sandboxArgs,
				index: { dir: config.indexDir, scope: indexScope(ticket.cid) },
			});
			created = true;
			env = new DockerExecutionEnv(container, { cwd: freshTree, env: { ...cell, IS_SANDBOX: "1" } });
		} else {
			env = new AgentExecutionEnv({
				cwd: freshTree,
				env: { ...agentShellEnv(process.env, cell), INDEX_DIR: config.indexDir, ...(ticket.cid ? { INDEX_SCOPE: indexScope(ticket.cid) } : {}) },
				pidFile: join(ticket.run!, `verify-${round}.pids`),
			});
		}
		const timeout = Math.max(1, Math.round(config.agentTimeoutMs / 1000));
		if (config.setupCmd) {
			const setupCode = await runIn(env, config.setupCmd, freshTree, join(ticket.run!, setupLog), timeout, context);
			if (setupCode !== 0) {
				const text = await readFile(join(ticket.run!, setupLog), "utf8").catch(() => "");
				return finish({ ok: false, code: setupCode, killed: false, tail: text.split("\n").slice(-120).join("\n"), setupFailed: true, setupLog });
			}
		}
		const code = await runIn(env, command, freshTree, join(ticket.run!, options.logName), timeout, context);
		const text = await readFile(join(ticket.run!, options.logName), "utf8").catch(() => "");
		const tail = text.split("\n").slice(-120).join("\n");
		const killed = code !== 0 && KILLED.test(tail);
		return finish({ ok: code === 0, code, killed, tail, setupFailed: false });
	} finally {
		if (container !== null && created) await removeContainer(container);
		await repoLocked(async () => {
			await git(config.repo, "worktree", "remove", "--force", freshTree);
			await rm(freshTree, { recursive: true, force: true });
			await git(config.repo, "worktree", "prune");
		});
	}
}
