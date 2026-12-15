// Context7 live docs: the host-side client, the docs_search tool through a full pipeline, privacy
// (redaction, per-ticket cap, no key in the sandbox or logs) and the doctor line.
import assert from "node:assert/strict";
import { readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import { loadConfig } from "../src/config.ts";
import { context7Doctor, searchContext7 } from "../src/context7.ts";
import { agentShellEnv } from "../src/env.ts";
import { Factory } from "../src/host.ts";
import { here, FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig, type Behaviour } from "./support.ts";

type Request = { url: URL; method: string; headers: IncomingMessage["headers"] };

async function fakeServer(handler: (req: IncomingMessage, res: ServerResponse, url: URL) => void) {
	const requests: Request[] = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		requests.push({ url, method: req.method ?? "GET", headers: req.headers });
		handler(req, res, url);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}/api/v3/search`,
		origin: `http://127.0.0.1:${port}`,
		requests,
		close: () => new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		}),
	};
}

const messageText = (message: Message) => (typeof message.content === "string" ? message.content : message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));

describe("context7", () => {
	it("sends the redacted query, optional hints and the key only in the host request header", async () => {
		const server = await fakeServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("React docs: useEffect runs after render. https://react.dev/reference/react/useEffect");
		});
		try {
			const token = "ghp_123456789012345678901234567890123456";
			const result = await searchContext7(
				{ query: `react hooks ${token} guide`, library: "react", language: "typescript", version: "19" },
				{ key: "ctx7-host-key", url: server.url },
			);
			assert.equal(result.ok, true, result.error);
			assert.match(result.text, /React docs: useEffect/);
			assert.equal(result.source, server.url, "the source URL has no query or key");
			assert.equal(server.requests.length, 1);
			const request = server.requests[0]!;
			assert.equal(request.headers.authorization, "Bearer ctx7-host-key", "the key goes to Context7 from the host");
			assert.match(request.url.searchParams.get("query") ?? "", /react hooks \[redacted\] guide/);
			assert.ok(!(request.url.searchParams.get("query") ?? "").includes(token));
			assert.equal(request.url.searchParams.get("library"), "react");
			assert.equal(request.url.searchParams.get("language"), "typescript");
			assert.equal(request.url.searchParams.get("version"), "19");
			assert.equal(request.url.searchParams.get("type"), "txt");
			assert.ok(!JSON.stringify(result).includes("ctx7-host-key"), "the result never carries the key");
		} finally {
			await server.close();
		}
	});

	it("degrades on HTTP errors and timeouts without throwing", async () => {
		const failing = await fakeServer((_req, res) => {
			res.writeHead(503, { "Content-Type": "text/plain" });
			res.end("overloaded");
		});
		const slow = await fakeServer((_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "Content-Type": "text/plain" });
				res.end("late");
			}, 500);
		});
		try {
			const error = await searchContext7({ query: "react" }, { url: failing.url });
			assert.equal(error.ok, false);
			assert.match(error.error ?? "", /HTTP 503/);
			const timeout = await searchContext7({ query: "react" }, { url: slow.url, timeoutMs: 50 });
			assert.equal(timeout.ok, false);
			assert.match(timeout.error ?? "", /timeout|abort/i);
		} finally {
			await failing.close();
			await slow.close();
		}
	});

	it("reports the doctor line without querying, and loadConfig refuses a bad CONTEXT7_URL", () => {
		const off = context7Doctor({ context7: false, context7Key: "", context7Url: "https://context7.com/api/v3/search" });
		assert.equal(off.ok, false);
		assert.match(off.text, /CONTEXT7=0/);
		const on = context7Doctor({ context7: true, context7Key: "key", context7Url: "https://context7.com/api/v3/search?old=1" });
		assert.equal(on.ok, true);
		assert.match(on.text, /enabled \(CONTEXT7_API_KEY on the host\)/);
		assert.match(on.text, /https:\/\/context7\.com\/api\/v3\/search/);
		assert.match(on.text, /does not query it/);
		const keyless = context7Doctor({ context7: true, context7Key: "", context7Url: "https://context7.com/api/v3/search" });
		assert.match(keyless.text, /keyless, rate-limited by IP/);
		const bad = context7Doctor({ context7: true, context7Key: "", context7Url: "not a url" });
		assert.equal(bad.ok, false);
		assert.throws(
			() => loadConfig({ PATH: process.env.PATH, HOME: process.env.HOME, CONTEXT7_URL: "not a url" }, here),
			/CONTEXT7_URL=not a url is not a URL/,
		);
		assert.ok(!("CONTEXT7_API_KEY" in agentShellEnv({ PATH: "/bin", CONTEXT7_API_KEY: "secret-key-value" }, { FACTORY_TICKET: "T-1" })), "the sandbox env never gets the Context7 key");
	});

	it("runs docs_search on the host, caps queries per ticket, and keeps the key and raw secret out of logs and files", async () => {
		const secret = "ctx7-secret-key-1234567890";
		const token = "ghp_123456789012345678901234567890123456";
		const server = await fakeServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("React docs: useEffect runs after render.");
		});
		const scratch = await scratchRepo();
		const config = testConfig(scratch.repo, scratch.data, {
			CONTEXT7: "1",
			CONTEXT7_API_KEY: secret,
			CONTEXT7_URL: server.url,
			CONTEXT7_MAX_QUERIES: "1",
			VERIFY_CMD: "test -f README.md",
		});
		let seenDocs = "";
		let specPrompt = "";
		const behaviour: Behaviour = {
			docsSearch: { query: `react hooks ${token}`, library: "react", language: "typescript", times: 2 },
			onSpec: (messages) => {
				const first = messages.find((m) => m.role === "user");
				if (first !== undefined) specPrompt = messageText(first);
				for (const m of messages) if (m.role === "toolResult") {
					const text = messageText(m);
					if (text.includes("React docs")) seenDocs = text;
				}
			},
		};
		const { models } = fauxAgents(behaviour);
		const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
		try {
			await factory.start("T-C7", { gate: false });
			const taskId = (await factory.ticket("T-C7"))!.taskId as TaskId;
			await factory.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
			const t = (await factory.ticket("T-C7"))!;
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.match(specPrompt, /docs_search tool/, "the step prompt names the docs lookup");
			assert.match(seenDocs, /React docs: useEffect runs after render/);
			assert.match(seenDocs, new RegExp(`Source: ${server.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\/api\/v3\/search`));
			assert.equal(server.requests.length, 1, "the second query hit the per-ticket cap");
			const request = server.requests[0]!;
			assert.equal(request.headers.authorization, `Bearer ${secret}`);
			assert.match(request.url.searchParams.get("query") ?? "", /\[redacted\]/);
			assert.equal(request.url.searchParams.get("library"), "react");
			assert.equal(request.url.searchParams.get("language"), "typescript");
			assert.equal(t.docsQueries, 1);
			const events = t.events.filter((e) => e.kind === "docs");
			assert.equal(events.length, 2, events.map((e) => e.text).join("\n"));
			assert.ok(events.some((e) => /docs_search ok \(1\/1\)/.test(e.text)));
			assert.ok(events.some((e) => e.level === "warn" && /limit reached \(1 per ticket\)/.test(e.text)));
			const log = await readFile(join(t.run!, "docs-queries.log"), "utf8");
			assert.match(log, /^.*ok query="react hooks \[redacted\]" library="react" language="typescript"/m);
			assert.match(log, /limit query="react hooks \[redacted\]"/);
			assert.ok(!log.includes(secret) && !log.includes(token), "the query log has no key and no raw token");
			assert.ok(!JSON.stringify(t.events).includes(secret) && !JSON.stringify(t.events).includes(token));
			for (const name of await readdir(t.run!)) {
				const content = await readFile(join(t.run!, name), "utf8").catch(() => "");
				assert.ok(!content.includes(secret), `${name} must not contain CONTEXT7_API_KEY`);
				assert.ok(!content.includes(token), `${name} must not contain the raw query secret`);
			}
		} finally {
			await factory.close();
			await server.close();
			await rm(scratch.root, { recursive: true, force: true });
		}
	});

	it("keeps the ticket running when Context7 fails or is switched off", async () => {
		const server = await fakeServer((_req, res) => {
			res.writeHead(500, { "Content-Type": "text/plain" });
			res.end("boom");
		});
		const scratch = await scratchRepo();
		try {
			const config = testConfig(scratch.repo, scratch.data, { CONTEXT7: "1", CONTEXT7_URL: server.url, VERIFY_CMD: "test -f README.md" });
			const { models } = fauxAgents({ docsSearch: { query: "react hooks" } });
			const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
			try {
				await factory.start("T-C7B", { gate: false });
				const taskId = (await factory.ticket("T-C7B"))!.taskId as TaskId;
				await factory.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
				const t = (await factory.ticket("T-C7B"))!;
				assert.equal(t.state, "in_review", t.blocked ?? "");
				assert.ok(t.events.some((e) => e.kind === "docs" && e.level === "warn" && /docs_search failed: HTTP 500/.test(e.text)), t.events.map((e) => e.text).join("\n"));
				assert.match(await readFile(join(t.run!, "docs-queries.log"), "utf8"), /error query="react hooks".*HTTP 500/);
			} finally {
				await factory.close();
			}
		} finally {
			await server.close();
			await rm(scratch.root, { recursive: true, force: true });
		}
	});

	it("tells the agent Context7 is off without calling the server when CONTEXT7=0", async () => {
		const server = await fakeServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("should not be requested");
		});
		const scratch = await scratchRepo();
		let offMessage = "";
		const { models } = fauxAgents({
			docsSearch: { query: "react hooks" },
			onSpec: (messages) => {
				for (const m of messages) if (m.role === "toolResult") {
					const text = messageText(m);
					if (text.includes("CONTEXT7=0")) offMessage = text;
				}
			},
		});
		const config = testConfig(scratch.repo, scratch.data, { CONTEXT7_URL: server.url, VERIFY_CMD: "test -f README.md" });
		const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
		try {
			await factory.start("T-C7C", { gate: false });
			const taskId = (await factory.ticket("T-C7C"))!.taskId as TaskId;
			await factory.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
			const t = (await factory.ticket("T-C7C"))!;
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.match(offMessage, /Context7 docs lookup is off \(CONTEXT7=0\)/);
			assert.equal(server.requests.length, 0, "no request when CONTEXT7=0");
			assert.equal(t.docsQueries, undefined);
		} finally {
			await factory.close();
			await server.close();
			await rm(scratch.root, { recursive: true, force: true });
		}
	});
});
