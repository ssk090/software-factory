// The warm base: run SETUP_CMD once for the base commit in a clean worktree/container, snapshot the
// resulting tree (including installed dependencies) under state/warm/<key>, and seed new ticket
// worktrees from that snapshot with copy-on-write/hardlink-friendly cp instead of installing again.
// The key includes the base commit, SETUP_CMD and the manifests/lockfiles, so a change invalidates it
// and the next ticket rebuilds it; a failed or missing seed falls back to the normal SETUP_CMD. One
// snapshot is kept per repo (state/warm.json); ff gc removes old or idle ones.
import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Config } from "./config.ts";
import { AgentExecutionEnv, agentShellEnv, DockerExecutionEnv, ensureContainer, removeContainer } from "./env.ts";
import { cellEnv, git, gitIdentity, gitOk, repoLocked, run } from "./git.ts";
import { indexScope } from "./index/options.ts";

type WarmEntry = {
	key: string;
	repo: string;
	dir: string;
	baseCommit: string;
	setupCmd: string;
	manifestHash: string;
	createdAt: number;
	lastUsedAt: number;
};
type WarmState = { version: 1; entries: Record<string, WarmEntry> };
export type WarmSeed = { key: string; dir: string; baseCommit: string };

const stateFile = (config: Pick<Config, "stateDir">) => join(config.stateDir, "warm.json");
const emptyState = (): WarmState => ({ version: 1, entries: {} });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const exists = (path: string) => stat(path).then(() => true, () => false);
const MANIFEST = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|\.npmrc|pyproject\.toml|requirements[^/]*\.txt|uv\.lock|poetry\.lock|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum)$/;

async function readState(config: Pick<Config, "stateDir">): Promise<WarmState> {
	try {
		const raw = JSON.parse(await readFile(stateFile(config), "utf8")) as Partial<WarmState>;
		if (raw === null || typeof raw !== "object" || typeof raw.entries !== "object" || raw.entries === null) return emptyState();
		return { version: 1, entries: raw.entries as Record<string, WarmEntry> };
	} catch {
		return emptyState();
	}
}

async function writeState(config: Pick<Config, "stateDir">, state: WarmState): Promise<void> {
	await mkdir(config.stateDir, { recursive: true });
	const file = stateFile(config);
	await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, "\t")}\n`);
	await rename(`${file}.tmp`, file);
}

/** Hash of the lockfiles and package manifests at a commit: a change invalidates the warm seed. */
export async function manifestHash(repo: string, commit: string): Promise<string> {
	const tree = await git(repo, "ls-tree", "-r", "--full-tree", commit);
	if (tree.code !== 0) return sha("");
	const lines = tree.stdout.split("\n").map((line) => {
		const [meta, ...rest] = line.split("\t");
		const path = rest.join("\t");
		return { meta, path };
	}).filter((row) => row.path !== "" && MANIFEST.test(row.path));
	lines.sort((a, b) => a.path.localeCompare(b.path));
	return sha(lines.map((row) => `${row.meta}\t${row.path}`).join("\n"));
}

export async function warmKeyFor(config: Pick<Config, "repo" | "base" | "setupCmd">, commit: string): Promise<string> {
	const hash = await manifestHash(config.repo, commit);
	return sha(`warm\n${config.repo}\n${config.base}\n${commit}\n${config.setupCmd}\n${hash}`).slice(0, 24);
}

/** Copy the entries of src into dst with copy-on-write/hardlink-friendly flags where supported. */
async function copyEntries(src: string, dst: string, skip: readonly string[], log: (line: string) => void): Promise<boolean> {
	await mkdir(dst, { recursive: true });
	const variants: string[][] = process.platform === "darwin" ? [["-cR"], ["-R"]] : [["-a", "--reflink=auto"], ["-a"]];
	const entries = await readdir(src, { withFileTypes: true });
	for (const entry of entries) {
		if (skip.includes(entry.name)) continue;
		let copied: boolean = false;
		for (const flags of variants) {
			const result = await run("cp", [...flags, join(src, entry.name), join(dst, entry.name)]);
			if (result.code === 0) {
				copied = true;
				break;
			}
			log(`warm base: cp ${flags.join(" ")} failed: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
		}
		if (!copied) return false;
	}
	return true;
}

/**
 * Ensure the warm seed for the current origin/<base> exists. Returns null on any failure so the
 * caller falls back to the normal SETUP_CMD (a warm seed is an optimisation, never a gate).
 */
export async function ensureWarmBase(config: Config, log: (line: string) => void = () => {}): Promise<WarmSeed | null> {
	try {
		const fetched = await git(config.repo, "fetch", "-q", "origin", config.base);
		if (fetched.code !== 0) {
			log(`warm base: git fetch origin ${config.base} failed: ${fetched.stderr.trim().slice(0, 200)}`);
			return null;
		}
		const remoteRef = `refs/remotes/origin/${config.base}`;
		const commitRun = await git(config.repo, "rev-parse", "--verify", remoteRef);
		const commit = commitRun.stdout.trim();
		if (commitRun.code !== 0 || commit === "") return null;
		const key = await warmKeyFor(config, commit);
		const manifest = await manifestHash(config.repo, commit);
		const state = await readState(config);
		const existing = state.entries[key];
		if (existing !== undefined && (await exists(existing.dir)) && (await exists(join(existing.dir, ".warm-ready")))) {
			existing.lastUsedAt = Date.now();
			await writeState(config, state);
			return { key, dir: existing.dir, baseCommit: commit };
		}
		const short = key.slice(0, 10);
		const tempTree = join(config.treesDir, `_warm-${short}`);
		const tempRun = join(config.runsDir, "_warm", short);
		const seedDir = join(config.stateDir, "warm", key);
		const container = config.sandbox === "docker" ? `factory-warm-${short}` : null;
		let created = false;
		let containerReady = false;
		try {
			await mkdir(tempRun, { recursive: true });
			await repoLocked(async () => {
				await git(config.repo, "worktree", "remove", "--force", tempTree);
				await rm(tempTree, { recursive: true, force: true });
				await git(config.repo, "worktree", "prune");
				await mkdir(join(tempTree, ".."), { recursive: true });
				const added = await git(config.repo, "worktree", "add", "-q", "--detach", tempTree, commit);
				if (added.code !== 0) throw new Error(`worktree add: ${added.stderr.trim()}`);
			});
			created = true;
			const identity = await gitIdentity(config.repo);
			const cell = cellEnv({ cid: "warm", slot: 0, hooksDir: join(tempRun, "git-hooks"), portStart: config.cellPortStart, portSpan: config.cellPortSpan, identity });
			let env: InstanceType<typeof DockerExecutionEnv> | InstanceType<typeof AgentExecutionEnv>;
			if (container !== null) {
				await removeContainer(container);
				await ensureContainer({
					name: container, image: config.sandboxImage, worktree: tempTree, run: tempRun,
					gitDir: await gitOk(config.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
					cacheVolume: config.cacheVolume, extraArgs: config.sandboxArgs,
					index: { dir: config.indexDir, scope: "" },
				});
				containerReady = true;
				env = new DockerExecutionEnv(container, { cwd: tempTree, env: { ...cell, IS_SANDBOX: "1" } });
			} else {
				env = new AgentExecutionEnv({
					cwd: tempTree,
					env: { ...agentShellEnv(process.env, cell), INDEX_DIR: config.indexDir },
					pidFile: join(tempRun, "exec.pids"),
				});
			}
			const setupFile = join(tempRun, "setup.log");
			await writeFile(setupFile, "");
			let pending = Promise.resolve();
			const result = await env.exec(config.setupCmd, {
				cwd: tempTree,
				timeout: Math.max(1, Math.round(config.agentTimeoutMs / 1000)),
				onOutput: (text) => {
					pending = pending.then(() => appendFile(setupFile, text));
				},
			}, BACKGROUND_CONTEXT).catch((error: unknown) => ({ ok: false as const, error: { code: "ENV", message: error instanceof Error ? error.message : String(error) } }));
			await pending;
			if (!result.ok) {
				log(`warm base: SETUP_CMD failed in the base worktree (${result.error.message}); normal SETUP_CMD will run per ticket`);
				return null;
			}
			if (result.value.exitCode !== 0) {
				log(`warm base: SETUP_CMD failed (exit ${result.value.exitCode}, ${join(tempRun, "setup.log")}); normal SETUP_CMD will run per ticket`);
				return null;
			}
			await rm(seedDir, { recursive: true, force: true });
			await mkdir(seedDir, { recursive: true });
			if (!(await copyEntries(tempTree, seedDir, [".git"], log))) {
				await rm(seedDir, { recursive: true, force: true });
				log("warm base: could not copy the prepared base; normal SETUP_CMD will run per ticket");
				return null;
			}
			await writeFile(join(seedDir, ".warm-ready"), `${commit}\n`);
			// One warm seed per repo: remove older snapshots for this repo.
			for (const [oldKey, entry] of Object.entries(state.entries)) {
				if (entry.repo !== config.repo || oldKey === key) continue;
				await rm(entry.dir, { recursive: true, force: true });
				delete state.entries[oldKey];
			}
			state.entries[key] = { key, repo: config.repo, dir: seedDir, baseCommit: commit, setupCmd: config.setupCmd, manifestHash: manifest, createdAt: Date.now(), lastUsedAt: Date.now() };
			await writeState(config, state);
			log(`warm base: prepared ${key} from ${commit.slice(0, 12)} (snapshot ${seedDir})`);
			return { key, dir: seedDir, baseCommit: commit };
		} catch (error) {
			log(`warm base: preparation failed (${error instanceof Error ? error.message : String(error)}); normal SETUP_CMD will run per ticket`);
			return null;
		} finally {
			if (container !== null && containerReady) await removeContainer(container);
			if (created) {
				await repoLocked(async () => {
					await git(config.repo, "worktree", "remove", "--force", tempTree);
					await rm(tempTree, { recursive: true, force: true });
					await git(config.repo, "worktree", "prune");
				});
			}
		}
	} catch (error) {
		log(`warm base: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
}

/** Seed a newly cut ticket worktree from the warm base (never overwrites the worktree's .git). */
export async function seedWorktreeFromWarm(config: Config, worktree: string, log: (line: string) => void = () => {}): Promise<WarmSeed | null> {
	if (!config.warmSetup || config.setupCmd.trim() === "") return null;
	const seed = await ensureWarmBase(config, log);
	if (seed === null) return null;
	if (!(await exists(join(seed.dir, ".warm-ready")))) {
		log("warm base: seed directory is incomplete; normal SETUP_CMD will run");
		return null;
	}
	if (!(await copyEntries(seed.dir, worktree, [".warm-ready", ".git"], log))) {
		log("warm base: seeding the ticket worktree failed; normal SETUP_CMD will run");
		return null;
	}
	return seed;
}

/** ff doctor: whether the base is warm and fresh for the current origin/<base> commit. */
export async function warmStatus(config: Pick<Config, "warmSetup" | "repo" | "base" | "setupCmd" | "stateDir">): Promise<{ ok: boolean; text: string }> {
	const state = await readState(config);
	const ref = await git(config.repo, "rev-parse", "--verify", `refs/remotes/origin/${config.base}`);
	const commit = ref.code === 0 ? ref.stdout.trim() : "";
	if (commit === "") {
		return { ok: false, text: `warm base: origin/${config.base} is not fetched yet (WARM_SETUP=${config.warmSetup ? "1" : "0"})` };
	}
	if (!config.warmSetup) return { ok: false, text: `warm base off (WARM_SETUP=0; set 1 to run SETUP_CMD once and seed every ticket)` };
	const key = await warmKeyFor(config, commit);
	const entry = state.entries[key];
	const ready = entry !== undefined && (await exists(entry.dir)) && (await exists(join(entry.dir, ".warm-ready")));
	if (ready) return { ok: true, text: `warm base: ready for ${config.base} @ ${commit.slice(0, 12)} (${entry.dir})` };
	const stale = Object.values(state.entries).some((e) => e.repo === config.repo);
	return { ok: false, text: stale ? `warm base: stale for ${config.base} @ ${commit.slice(0, 12)} (base, lockfile or SETUP_CMD changed; the next ticket rebuilds it)` : `warm base: not prepared yet (the first ticket runs SETUP_CMD once and snapshots it)` };
}

/** ff gc: remove warm snapshots that are stale or idle, and their manifest entries. */
export async function gcWarm(config: Pick<Config, "repo" | "base" | "setupCmd" | "stateDir" | "gcDays">, days = config.gcDays): Promise<string[]> {
	const state = await readState(config);
	const removed: string[] = [];
	const ref = await git(config.repo, "rev-parse", "--verify", `refs/remotes/origin/${config.base}`);
	const commit = ref.code === 0 ? ref.stdout.trim() : "";
	const currentKey = commit === "" ? null : await warmKeyFor(config, commit);
	for (const [key, entry] of Object.entries(state.entries)) {
		const missing = !(await exists(entry.dir));
		const idle = Date.now() - entry.lastUsedAt > days * 86_400_000;
		const stale = currentKey !== null && entry.repo === config.repo && key !== currentKey;
		if (!missing && !idle && !stale) continue;
		await rm(entry.dir, { recursive: true, force: true });
		delete state.entries[key];
		const why = missing ? "missing seed" : stale ? "stale base or lockfile" : `idle more than ${days} days`;
		removed.push(`removed warm base ${key.slice(0, 10)} (${why})`);
	}
	if (removed.length > 0) await writeState(config, state);
	return removed;
}
