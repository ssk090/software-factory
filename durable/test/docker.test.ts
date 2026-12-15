// SANDBOX=docker: an agent's commands run in its ticket's container, at the same paths, with only the
// cell's variables. Skipped when Docker is not running.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { egressProxyName, prepareEgress, removeEgress } from "../src/egress.ts";
import { dockerEnv, ensureContainer, reapOrphans, removeContainer } from "../src/env.ts";
import { Factory } from "../src/host.ts";
import { loadIndexOptions } from "../src/index/options.ts";
import { updateIndex } from "../src/index/sync.ts";
import { FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig } from "./support.ts";

const IMAGE = process.env.SANDBOX_TEST_IMAGE || "node:22-bookworm-slim";
const docker = (() => {
	try {
		execFileSync("docker", ["info"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

describe("docker sandbox", { skip: !docker && "Docker is not running", timeout: 300_000 }, () => {
	let root: string;
	let worktree: string;
	let run: string;
	const name = `factory-test-${process.pid}`;

	before(async () => {
		// Under $HOME, so Docker Desktop can mount it.
		root = await mkdtemp(join(homedir(), ".sf-docker-test-"));
		worktree = join(root, "worktree");
		run = join(root, "run");
		await mkdir(worktree, { recursive: true });
		await mkdir(run, { recursive: true });
		await ensureContainer({ name, image: IMAGE, worktree, run, gitDir: join(root, "git"), cacheVolume: "", extraArgs: [] });
	});
	after(async () => {
		await removeContainer(name);
		await rm(root, { recursive: true, force: true });
	});

	const env = () => dockerEnv({ worktree, run, cell: { FACTORY_TICKET: "T-1", PORT_BASE: "20100" }, container: name });

	it("runs at the worktree's path with the cell's variables, and none of this machine's secrets", async () => {
		process.env.ANTHROPIC_API_KEY = "must-not-leak";
		await writeFile(join(worktree, "hello.txt"), "from the host\n");
		let out = "";
		const result = await env().exec('pwd; cat hello.txt; echo "$FACTORY_TICKET $PORT_BASE ${ANTHROPIC_API_KEY:-nokey} $PATH"', { onOutput: (t) => (out += t) }, BACKGROUND_CONTEXT);
		delete process.env.ANTHROPIC_API_KEY;
		assert.ok(result.ok && result.value.exitCode === 0, out);
		const [pwd, hello, vars] = out.trim().split("\n");
		assert.equal(pwd, worktree);
		assert.equal(hello, "from the host");
		assert.match(vars!, /^T-1 20100 nokey \/usr\/local\/sbin:/, "the container's own PATH, not the host's");
	});

	it("an aborted command dies with its whole process group inside the container", async () => {
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		setTimeout(() => cancel(), 500);
		const started = Date.now();
		await env().exec("sleep 41 & sleep 42; echo never", {}, context);
		assert.ok(Date.now() - started < 10_000);
		await new Promise((r) => setTimeout(r, 300));
		const ps = execFileSync("docker", ["exec", name, "sh", "-c", "ls /proc | grep -E '^[0-9]+$' | while read p; do cat /proc/$p/cmdline 2>/dev/null | tr '\\0' ' '; echo; done"]).toString();
		assert.doesNotMatch(ps, /sleep 4[12]/, ps);
	});

	it("reaps commands a dead factory left running in the container", async () => {
		// A command started as a crashed factory would have left it: recorded, still running.
		execFileSync("docker", ["exec", "-d", name, "setsid", "bash", "-c", 'echo $$ > /tmp/factory-exec-dead-1; exec sleep 43']);
		await new Promise((r) => setTimeout(r, 500));
		const killed = await reapOrphans(run, name);
		assert.equal(killed, 1);
		await new Promise((r) => setTimeout(r, 300));
		const ps = execFileSync("docker", ["exec", name, "sh", "-c", "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '"]).toString();
		assert.doesNotMatch(ps, /sleep 43/);
	});

	it("allowlist egress reaches an allowlisted host through the proxy, and blocks other hosts, metadata and direct egress", { skip: !process.env.SANDBOX_TEST_IMAGE && "needs the software-factory image (SANDBOX_TEST_IMAGE)" }, async () => {
		const w = await scratchRepo(homedir());
		const cid = `EG-${process.pid}`;
		const config = testConfig(w.repo, w.data, { SANDBOX: "docker", SANDBOX_IMAGE: IMAGE, SANDBOX_NETWORK: "allowlist", SANDBOX_ALLOWED_DOMAINS: "example.com", CACHE_VOLUME: "" });
		const name = `factory-egress-${process.pid}`;
		await mkdir(join(w.root, "run"), { recursive: true });
		await mkdir(join(w.root, "git"), { recursive: true });
		const egress = await prepareEgress(config, cid);
		assert.ok(egress !== null);
		try {
			await ensureContainer({
				name, image: IMAGE, worktree: w.repo, run: join(w.root, "run"), gitDir: join(w.root, "git"),
				cacheVolume: "", extraArgs: [], network: egress.network, env: egress.env,
			});
			const exec = (command: string) => {
				try {
					return { code: 0, out: execFileSync("docker", ["exec", name, "bash", "-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
				} catch (error) {
					const e = error as { status?: number; stdout?: string; stderr?: string };
					return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
				}
			};
			const allowed = exec("curl -fsS --max-time 20 https://example.com -o /dev/null && echo allowed");
			assert.equal(allowed.code, 0, allowed.out);
			assert.match(allowed.out, /allowed/);
			const otherDomain = exec("curl -sS --max-time 10 http://example.org/ >/dev/null");
			assert.notEqual(otherDomain.code, 0, "a domain outside the allowlist is blocked");
			const metadata = exec("curl -sS --max-time 5 http://169.254.169.254/latest/meta-data/ >/dev/null");
			assert.notEqual(metadata.code, 0, "the cloud metadata IP is blocked");
			const direct = exec("env -u HTTP_PROXY -u http_proxy -u HTTPS_PROXY -u https_proxy curl -sS --max-time 5 https://example.com -o /dev/null");
			assert.notEqual(direct.code, 0, "the internal network has no direct egress without the proxy");
			const directIp = exec("env -u HTTP_PROXY -u http_proxy -u HTTPS_PROXY -u https_proxy curl -sS --max-time 5 http://93.184.216.34/ -o /dev/null");
			assert.notEqual(directIp.code, 0, "a direct public IP is unreachable");
			const proxyLogs = execFileSync("docker", ["logs", egressProxyName(config.dataDir)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			assert.match(proxyLogs, /BLOCK CONNECT example\.org:443|BLOCK GET example\.org/);
		} finally {
			await removeContainer(name);
			await removeEgress(config, cid);
			await removeContainer(egressProxyName(config.dataDir));
			await rm(w.root, { recursive: true, force: true });
		}
	});
});

// The whole pipeline in the docker sandbox: needs the factory's image (git, bash), so CI's docker job
// builds it and sets SF_DOCKER_PIPELINE=1 (locally: docker build -t software-factory . first).
describe("pipeline in the docker sandbox", { skip: (!docker || process.env.SF_DOCKER_PIPELINE !== "1") && "set SF_DOCKER_PIPELINE=1 with the software-factory image", timeout: 600_000 }, () => {
	it("takes a ticket to a reviewed PR with every agent command in the ticket's container", async () => {
		const w = await scratchRepo(homedir());
		// The repo's pre-push hook passes only on Linux: it must run in the sandbox, where the dependencies are.
		await writeFile(join(w.repo, ".git", "hooks", "pre-push"), '#!/bin/sh\n[ "$(uname)" = Linux ] || { echo "pre-push ran outside the sandbox" >&2; exit 1; }\nread line; echo "pre-push in the sandbox for $line"\n');
		await chmod(join(w.repo, ".git", "hooks", "pre-push"), 0o755);
		const config = testConfig(w.repo, w.data, { SANDBOX: "docker", SANDBOX_IMAGE: process.env.SANDBOX_TEST_IMAGE || "software-factory", CACHE_VOLUME: "" });
		const { models } = fauxAgents();
		const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, admitPollMs: 50 });
		try {
			await factory.start("T-D", { gate: false });
			const id = (await factory.ticket("T-D"))!.taskId as TaskId;
			await factory.harness.waitForTask(id, BACKGROUND_CONTEXT);
			const t = (await factory.ticket("T-D"))!;
			assert.equal(t.state, "in_review", t.blocked ?? "");
			const escape = await readFile(join(t.run!, "escape.log"), "utf8");
			assert.match(escape, /refused to change refs\/heads\/main/, "the guard hook works inside the container");
			assert.match(await readFile(join(t.run!, "cell.txt"), "utf8"), /^port 20000 token none container$/m, "the coder's commands ran in a container");
			assert.match(await readFile(join(t.run!, "pre-push.log"), "utf8"), /pre-push in the sandbox for refs\/heads\/feature\/T-D\//, "the repo's pre-push hook ran in the sandbox, with the refs on its stdin");
			const hook = t.events.filter((e) => e.kind === "hook").map((e) => e.text);
			// Every push (the PR, then the review fixes) is a start and an end on the timeline.
			assert.ok(hook.length >= 2 && hook.length % 2 === 0, hook.join("\n"));
			hook.forEach((text, i) => assert.match(text, i % 2 === 0 ? /^Pre-push hook running in the sandbox/ : /^Pre-push hook passed in \d+s$/));
			assert.throws(() => execFileSync("docker", ["inspect", "factory-t-d"], { stdio: "ignore" }), "the container went with the run");
		} finally {
			await factory.close();
			await removeContainer("factory-t-d");
			// Agent commands run as root inside the container, so the git objects and files they wrote
			// under the mount are root-owned and the runner cannot unlink them. Docker Desktop maps
			// ownership to the host user; a Linux runner does not, so clear those with a container
			// (its parent is mounted, or the folder itself would be busy as a mount point).
			await rm(w.root, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
				console.error(`cleanup: ${error.code} removing ${w.root}; cleaning with a container`);
				const parent = dirname(w.root);
				execFileSync("docker", ["run", "--rm", "--entrypoint", "rm", "-v", `${parent}:${parent}`, process.env.SANDBOX_TEST_IMAGE || "software-factory", "-rf", w.root]);
			});
		}
	});

	it("the ticket container searches the code index, and cannot write it", async () => {
		const w = await scratchRepo(homedir());
		const name = `factory-index-${process.pid}`;
		try {
			await writeFile(join(w.repo, "zephyr.txt"), "the zephyr marshmallow protocol retries safely\n");
			w.git(w.repo, "add", ".");
			w.git(w.repo, "commit", "-q", "-m", "zephyr");
			const indexDir = join(w.root, "index");
			const options = loadIndexOptions({ INDEX_DIR: indexDir }, indexDir);
			assert.equal((await updateIndex(options, w.repo, () => {})).status, "built");
			await ensureContainer({
				name, image: process.env.SANDBOX_TEST_IMAGE || "software-factory", worktree: w.repo, run: join(w.root, "run"),
				gitDir: join(w.root, "git"), cacheVolume: "", extraArgs: [], index: { dir: indexDir, scope: "" },
			});
			// What an agent shell has (git.ts cellEnv): git may read the mount that is owned by the host user.
			const git = ["-e", "GIT_CONFIG_COUNT=1", "-e", "GIT_CONFIG_KEY_0=safe.directory", "-e", "GIT_CONFIG_VALUE_0=*"];
			const out = execFileSync("docker", ["exec", "-w", w.repo, ...git, name, "ff", "index", "search", "zephyr marshmallow"], { encoding: "utf8" });
			assert.match(out, /zephyr\.txt:1-\d+\s+keyword #1/, out);
			assert.match(out, /\d+ hit\(s\) in \d+ ms/, out);
			assert.throws(
				() => execFileSync("docker", ["exec", "-w", w.repo, ...git, name, "sh", "-c", 'touch "$INDEX_DIR/probe"'], { stdio: "ignore" }),
				"the index folder is mounted read-only",
			);
		} finally {
			await removeContainer(name);
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("prepares the warm base once in Docker and seeds a ticket worktree from it", async () => {
		const w = await scratchRepo(homedir());
		await writeFile(join(w.repo, ".gitignore"), "node_modules\n");
		w.git(w.repo, "add", ".gitignore");
		w.git(w.repo, "commit", "-qn", "ignore node_modules");
		w.git(w.repo, "push", "-q", "origin", "main");
		const config = testConfig(w.repo, w.data, {
			SANDBOX: "docker", SANDBOX_IMAGE: process.env.SANDBOX_TEST_IMAGE || "software-factory", CACHE_VOLUME: "",
			WARM_SETUP: "1", SETUP_CMD: "mkdir -p node_modules && echo warm > node_modules/dep.txt", VERIFY_CMD: "test -f node_modules/dep.txt",
		});
		const { models } = fauxAgents();
		const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, admitPollMs: 50 });
		try {
			await factory.start("T-WARMD", { gate: false });
			const id = (await factory.ticket("T-WARMD"))!.taskId as TaskId;
			await factory.harness.waitForTask(id, BACKGROUND_CONTEXT);
			const t = (await factory.ticket("T-WARMD"))!;
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.ok(t.events.some((e) => e.kind === "setup" && /Warm base .* seeded this worktree: SETUP_CMD will be skipped/.test(e.text)));
			assert.match(await readFile(join(t.worktree!, "node_modules", "dep.txt"), "utf8"), /warm/);
			const state = JSON.parse(await readFile(join(config.stateDir, "warm.json"), "utf8")) as { entries: Record<string, unknown> };
			assert.equal(Object.keys(state.entries).length, 1);
		} finally {
			await factory.close();
			await removeContainer("factory-t-warmd");

			await rm(w.root, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
				const parent = dirname(w.root);
				execFileSync("docker", ["run", "--rm", "--entrypoint", "rm", "-v", `${parent}:${parent}`, process.env.SANDBOX_TEST_IMAGE || "software-factory", "-rf", w.root]);
			});
		}
	});

	it("verifies the branch in a fresh verifier container and removes it and the temporary worktree", async () => {
		const w = await scratchRepo(homedir());
		const config = testConfig(w.repo, w.data, { SANDBOX: "docker", SANDBOX_IMAGE: process.env.SANDBOX_TEST_IMAGE || "software-factory", CACHE_VOLUME: "", VERIFY_CMD: "test -f README.md" });
		const { models } = fauxAgents();
		const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, admitPollMs: 50 });
		try {
			await factory.start("T-FVD", { gate: false });
			const id = (await factory.ticket("T-FVD"))!.taskId as TaskId;
			await factory.harness.waitForTask(id, BACKGROUND_CONTEXT);
			const t = (await factory.ticket("T-FVD"))!;
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.match(await readFile(join(t.run!, "verify-fresh-2.log"), "utf8"), /^$/);
			assert.ok(t.events.some((e) => /Fresh verifier passed in .*verify-fresh-2\.log/.test(e.text)));
			assert.throws(() => execFileSync("docker", ["inspect", "factory-verify-t-fvd-2"], { stdio: "ignore" }), "the fresh verifier container was removed");
		} finally {
			await factory.close();
			await removeContainer("factory-t-fvd");

			await rm(w.root, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
				const parent = dirname(w.root);
				execFileSync("docker", ["run", "--rm", "--entrypoint", "rm", "-v", `${parent}:${parent}`, process.env.SANDBOX_TEST_IMAGE || "software-factory", "-rf", w.root]);
			});
		}
	});
});
